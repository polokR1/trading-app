"use strict";

const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { Store } = require("./store");
const { USDT_SYMBOL } = require("./bybit");
const { validateOptions, DAY_MS, MODEL_VERSION } = require("./poloq-history");

const ENV = "poloq-history";
const MAX_MODELS = 20;
const MIN_NET_PCT = 0.15;
const valid = n => typeof n === "number" && Number.isFinite(n);

class PoloqTrainer {
  constructor(root, { now = Date.now, WorkerImpl = Worker } = {}) {
    this.now = now;
    this.WorkerImpl = WorkerImpl;
    this.store = new Store(root, ENV);
    try {
      const loaded = this.store.load();
      this.state = loaded?.snapshot ?? { environment: ENV, models: [] };
      if (this.state.environment !== ENV || !Array.isArray(this.state.models)
          || this.state.models.length > MAX_MODELS
          || this.state.models.some(m => ![1, MODEL_VERSION].includes(m?.version) || !["spot", "futures"].includes(m.market)
            || typeof m.symbol !== "string" || !USDT_SYMBOL.test(m.symbol)
            || !Number.isSafeInteger(m.generatedAt) || !Array.isArray(m.byHour)
            || !Array.isArray(m.byTime) || !Array.isArray(m.byWeekHour))) {
        throw Object.assign(new Error("Uszkodzony zapis modelu Poloq strategy."), { code: "STORE_INVALID" });
      }
      this.revision = loaded?.revision ?? this.store.save(this.state, 0, { type: "initialize" });
    } catch (error) {
      this.store.close();
      throw error;
    }
    this.status = { state: "idle", message: "Wybierz zakres i rozpocznij trening na archiwalnych transakcjach Bybit.",
      progress: null };
    this.worker = null;
    this.generation = 0;
    this.closed = false;
  }
  snapshot() {
    return { ...this.status, models: this.state.models.map(m => ({
      version: m.version, market: m.market, symbol: m.symbol, days: m.days,
      endDate: m.endDate, horizonMinutes: m.horizonMinutes, costPct: m.costPct,
      generatedAt: m.generatedAt, historicalTrades: m.historicalTrades ?? 0,
      totalSamples: m.totalSamples, trainSamples: m.trainSamples,
      testSamples: m.testSamples, testNetPct: m.testNetPct,
      testWinRate: m.testWinRate, validatedGroups: m.validatedGroups,
      byHour: m.byHour, byTime: m.byTime, byWeekHour: m.byWeekHour
    })) };
  }
  start(options) {
    if (this.closed) throw Object.assign(new Error("Trening jest niedostępny."), { code: "VALIDATION_ERROR" });
    if (this.worker) throw Object.assign(new Error("Trening historyczny już trwa."), { code: "VALIDATION_ERROR" });
    const checked = validateOptions(options, this.now());
    const generation = ++this.generation;
    let worker;
    try {
      const safeOptions = {
        market: checked.market, symbol: checked.symbol, days: checked.days,
        endDate: checked.endDate, horizonMinutes: checked.horizonMinutes,
        costPct: checked.costPct
      };
      worker = new this.WorkerImpl(path.join(__dirname, "poloq-train-worker.js"), {
        workerData: { options: safeOptions, now: this.now() }
      });
    } catch { throw Object.assign(new Error("Nie udało się uruchomić izolowanego treningu."),
      { code: "VALIDATION_ERROR" }); }
    this.worker = worker;
    this.status = { state: "running",
      message: "Pobieranie archiwum: " + checked.days + " zakończonych dni UTC. Żadne zlecenia nie są wysyłane.",
      progress: { finished: 0, total: checked.days, date: null, rows: 0 } };
    worker.on("message", message => {
      if (this.closed || generation !== this.generation) return;
      if (message?.kind === "progress") {
        this.status = { ...this.status, progress: message.value,
          message: "Analiza archiwum " + message.value.date
            + " · " + message.value.finished + "/" + message.value.total + " dni" };
      } else if (message?.kind === "complete") {
        try {
          const m = { ...message.model, generatedAt: this.now() };
          if (m.version !== MODEL_VERSION || m.market !== checked.market || m.symbol !== checked.symbol
              || m.days !== checked.days || m.endDate !== checked.endDate
              || m.horizonMinutes !== checked.horizonMinutes || m.costPct !== checked.costPct
              || !Array.isArray(m.byTime) || !Array.isArray(m.byHour)
              || !Array.isArray(m.byWeekHour)) throw new Error();
          const models = [
            ...this.state.models.filter(old => old.market !== m.market || old.symbol !== m.symbol
              || old.days !== m.days || old.horizonMinutes !== m.horizonMinutes),
            m
          ].slice(-MAX_MODELS);
          const next = { environment: ENV, models };
          const revision = this.store.save(next, this.revision, { type: "historical-model" });
          this.state = next;
          this.revision = revision;
          this.status = { state: "complete", progress: this.status.progress,
            message: "Model zapisany. Sprawdź wyniki części treningowej i późniejszego testu." };
        } catch {
          this.status = { state: "error", progress: this.status.progress,
            message: "Nie zapisano modelu — poprzedni model pozostaje bez zmian." };
        }
      } else if (message?.kind === "error") {
        this.status = { state: "error", progress: this.status.progress,
          message: message.message || "Trening zakończył się błędem.",
          code: message.code ?? "TRAIN_DATA_INVALID" };
      }
    });
    worker.on("error", () => {
      if (!this.closed && generation === this.generation) {
        this.status = { state: "error", progress: this.status.progress,
          message: "Proces treningowy nie mógł wykonać analizy; poprzedni model pozostaje bez zmian." };
      }
    });
    worker.on("exit", () => {
      if (generation !== this.generation) return;
      this.worker = null;
      if (!this.closed && this.status.state === "running") {
        this.status = { state: "error", progress: this.status.progress,
          message: "Proces treningowy zakończył się bez kompletnego wyniku." };
      }
    });
    return this.snapshot();
  }
  cancel() {
    if (this.worker) {
      this.generation++;
      const worker = this.worker;
      this.worker = null;
      void worker.terminate().catch(() => {});
      this.status = { state: "cancelled", progress: null,
        message: "Przerwano trening. Wcześniej zapisane modele pozostały bez zmian." };
    }
    return this.snapshot();
  }
  grade(market, symbol, side, at, imbalance, currentCost) {
    if (!["long", "short"].includes(side) || !valid(imbalance)
        || !valid(currentCost) || currentCost < 0 || currentCost > 5
        || !Number.isSafeInteger(at)
        || (side === "long" ? imbalance <= 0 : imbalance >= 0)) return null;
    // Prefer the broadest recent interval, not whichever small sample looks best.
    // Avoid cherry-picking the strongest apparent edge across training windows.
    const model = this.state.models
      .filter(m => m.version === MODEL_VERSION && m.days > 1
        && m.market === market && m.symbol === symbol
        && m.generatedAt <= at && m.endAt <= at && at - m.endAt <= 14 * DAY_MS)
      .sort((a, b) => b.days - a.days || b.generatedAt - a.generatedAt)[0];
    if (!model) return null;
    const date = new Date(at);
    const weekend = [0, 6].includes(date.getUTCDay()) ? "weekend" : "weekday";
    const hour = date.getUTCHours();
    const strength = Math.abs(imbalance) >= .6 ? "high" : "medium";
    const matches = row => row.ready && row.kind === weekend && row.side === side && row.strength === strength;
    const weekday = date.getUTCDay();
    const weekdayProfile = model.byWeekHour.find(row =>
      row.ready && row.kind === "day-" + weekday && row.hour === hour
        && row.side === side && row.strength === strength);
    const hourly = model.byHour.find(row => matches(row) && row.hour === hour);
    const band = model.byTime.find(row => matches(row) && row.hour === Math.floor(hour / 6) * 6);
    const selected = weekdayProfile ?? hourly ?? band;
    if (!selected) return null;
    const edgeNetPct = selected.edgeNetPct - Math.max(0, currentCost - model.costPct);
    return { ready: edgeNetPct >= MIN_NET_PCT, edgeNetPct,
      samples: selected.trainSamples + selected.testSamples,
      evaluationTrades: selected.testSamples, evaluationNet: selected.testNetPct,
      winRate: selected.testWinRate, source: "archive",
      reason: edgeNetPct >= MIN_NET_PCT
        ? "Wynik Poloq strategy potwierdzony na późniejszej próbie archiwalnej (badanie Paper/Demo)."
        : "Historyczna przewaga nie pokrywa bieżących kosztów." };
  }
  close() {
    if (this.closed) return;
    this.cancel();
    this.closed = true;
    this.store.close();
  }
}

module.exports = { PoloqTrainer };
