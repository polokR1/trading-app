"use strict";

const path = require("node:path");
const { createHash } = require("node:crypto");
const { Worker } = require("node:worker_threads");
const { Store } = require("./store");
const { USDT_SYMBOL } = require("./bybit");
const { validateOptions, DAY_MS, MODEL_VERSION } = require("./poloq-history");
const { encodeModel, decodeModel } = require("./poloq-model-transfer");

const ENV = "poloq-history";
const MAX_MODELS = 20;
const MIN_NET_PCT = 0.15;
const valid = n => typeof n === "number" && Number.isFinite(n);
// Stable from persisted metadata; the next successful training run has a new
// generatedAt and cannot silently stand in for a previously selected model.
function modelId(model) {
  return createHash("sha256").update(JSON.stringify([model.version, model.market, model.symbol,
    model.days, model.endDate, model.horizonMinutes, model.generatedAt, model.costPct])).digest("hex").slice(0, 32);
}
function modelAvailable(model, at) {
  return model.version === MODEL_VERSION && !(model.horizonMinutes < 15) && model.days > 1 && valid(model.endAt)
    && model.generatedAt <= at && model.endAt <= at && at - model.endAt <= 14 * DAY_MS;
}
function describeModel(m, at) {
  const eligible = modelAvailable(m, at) && (m.validatedGroups > 0 || [...m.byTime, ...m.byHour, ...m.byWeekHour].some(row => row.ready));
  return { id: modelId(m), kind: m.horizonMinutes < 15 ? "scalping" : "poloq", version: m.version, market: m.market, symbol: m.symbol, days: m.days,
    origin: m.origin === "imported" ? "imported" : "local",
    endDate: m.endDate, startAt: m.startAt ?? null, endAt: m.endAt ?? null,
    horizonMinutes: m.horizonMinutes, costPct: m.costPct, generatedAt: m.generatedAt,
    historicalTrades: m.historicalTrades ?? 0, totalSamples: m.totalSamples, trainSamples: m.trainSamples,
    testSamples: m.testSamples, testNetPct: m.testNetPct, testWinRate: m.testWinRate,
    validatedGroups: m.validatedGroups ?? 0, eligible };
}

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
    this.terminating = null;
    this.batch = null;
    this.currentOutcome = null;
    this.generation = 0;
    this.closed = false;
  }
  snapshot() {
    return { ...this.status, models: this.state.models.map(m => ({
      ...describeModel(m, this.now()),
      byHour: m.byHour, byTime: m.byTime, byWeekHour: m.byWeekHour
    })) };
  }
  exportModel(id) {
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) throw Object.assign(new Error("Wybierz zapisany model."), { code: "VALIDATION_ERROR" });
    const model = this.state.models.find(item => modelId(item) === id);
    if (!model) throw Object.assign(new Error("Wybrany model nie istnieje."), { code: "VALIDATION_ERROR" });
    return encodeModel(model, this.now());
  }
  importModel(bundle) {
    if (this.closed || this.worker || this.batch || this.terminating) {
      throw Object.assign(new Error("Zakończ trening przed zaimportowaniem modelu."), { code: "VALIDATION_ERROR" });
    }
    const model = decodeModel(bundle, this.now());
    const id = modelId(model);
    const existing = this.state.models.find(item => modelId(item) === id);
    if (existing) {
      if (this.exportModel(id).sha256 !== bundle.sha256) {
        throw Object.assign(new Error("Lokalny model o tym identyfikatorze ma inną zawartość."), { code: "VALIDATION_ERROR" });
      }
      return this.snapshot();
    }
    if (this.state.models.length >= MAX_MODELS) {
      throw Object.assign(new Error("Biblioteka ma już 20 modeli i nie przyjmie kolejnego pliku."), { code: "VALIDATION_ERROR" });
    }
    const next = { ...this.state, models: [...this.state.models, { ...model, origin: "imported" }] };
    try { this.revision = this.store.save(next, this.revision, { type: "model-import" }); }
    catch { throw Object.assign(new Error("Nie zapisano importowanego modelu."), { code: "VALIDATION_ERROR" }); }
    this.state = next;
    return this.snapshot();
  }
  start(options) {
    if (this.closed) throw Object.assign(new Error("Trening jest niedostępny."), { code: "VALIDATION_ERROR" });
    if (this.worker || this.batch || this.terminating) throw Object.assign(new Error("Trening historyczny już trwa lub jest zamykany."), { code: "VALIDATION_ERROR" });
    if (options && Object.hasOwn(options, "symbols")) {
      if (!Array.isArray(options.symbols) || options.symbols.length < 1 || options.symbols.length > 5
          || new Set(options.symbols).size !== options.symbols.length || Object.hasOwn(options, "symbol")
          || ![Object.prototype, null].includes(Object.getPrototypeOf(options))) {
        throw Object.assign(new Error("Wybierz od jednej do pięciu różnych par do kolejki treningu."), { code: "VALIDATION_ERROR" });
      }
      const { symbols, ...shared } = options;
      const pending = symbols.map(symbol => validateOptions({ ...shared, symbol }, this.now()));
      this.batch = { pending, total: pending.length, completed: 0, succeeded: 0, current: null, failures: [] };
      this.startNext();
      return this.snapshot();
    }
    const checked = validateOptions(options, this.now());
    this.launch(checked);
    return this.snapshot();
  }

  queueView(batch = this.batch) {
    return batch ? { total: batch.total, completed: batch.completed, succeeded: batch.succeeded,
      current: batch.current, failures: batch.failures.map(item => ({ ...item })) } : undefined;
  }

  completeQueueItem(symbol, result) {
    const batch = this.batch;
    if (!batch) return;
    batch.completed++;
    if (result.ok) batch.succeeded++;
    else batch.failures.push({ symbol, code: result.code ?? "TRAIN_DATA_INVALID", message: result.message });
  }

  startNext() {
    const batch = this.batch;
    if (!batch) return;
    while (batch.pending.length) {
      const checked = batch.pending.shift();
      batch.current = checked.symbol;
      try { this.launch(checked); return; }
      catch { this.completeQueueItem(checked.symbol, { ok: false, code: "WORKER_START", message: "Nie udało się uruchomić procesu treningu." }); }
    }
    batch.current = null;
    this.status = { state: batch.succeeded === batch.total ? "complete" : batch.succeeded > 0 ? "partial" : "error",
      message: "Kolejka zakończona: zapisano " + batch.succeeded + "/" + batch.total + " modeli, błędy: " + batch.failures.length + ".",
      progress: null, queue: this.queueView(batch) };
    this.batch = null;
  }

  launch(checked) {
    const generation = ++this.generation;
    this.currentOutcome = null;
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
      message: "Pobieranie archiwum " + checked.symbol + ": " + checked.days + " zakończonych dni UTC. Żadne zlecenia nie są wysyłane.",
      progress: { finished: 0, total: checked.days, date: null, rows: 0 },
      ...(this.batch ? { queue: this.queueView() } : {}) };
    const result = (ok, message, code) => {
      if (this.currentOutcome) return;
      this.currentOutcome = { ok, message, code };
      if (this.batch) this.status = { ...this.status, message };
      else this.status = { state: ok ? "complete" : "error", progress: this.status.progress, message,
        ...(code ? { code } : {}) };
    };
    worker.on("message", message => {
      if (this.closed || generation !== this.generation || this.currentOutcome) return;
      if (message?.kind === "progress") {
        this.status = { ...this.status, progress: message.value,
          message: "Analiza archiwum " + checked.symbol + " " + message.value.date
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
          result(true, "Model " + checked.symbol + " zapisany. Sprawdź wyniki części treningowej i późniejszego testu.");
        } catch {
          result(false, "Nie zapisano modelu — poprzedni model pozostaje bez zmian.", "STORAGE_ERROR");
        }
      } else if (message?.kind === "error") {
        result(false, message.message || "Trening zakończył się błędem.", message.code ?? "TRAIN_DATA_INVALID");
      }
    });
    worker.on("error", () => {
      if (!this.closed && generation === this.generation) {
        result(false, "Proces treningowy nie mógł wykonać analizy; poprzedni model pozostaje bez zmian.", "WORKER_ERROR");
      }
    });
    worker.on("exit", () => {
      if (generation !== this.generation) return;
      this.worker = null;
      if (this.closed) return;
      if (!this.currentOutcome) result(false, "Proces treningowy zakończył się bez kompletnego wyniku.", "WORKER_EXIT");
      if (this.batch) {
        this.completeQueueItem(checked.symbol, this.currentOutcome);
        this.startNext();
      }
    });
  }
  cancel() {
    if (this.worker || this.batch) {
      this.generation++;
      const worker = this.worker;
      this.worker = null;
      if (this.batch) {
        if (this.batch.current && this.currentOutcome) this.completeQueueItem(this.batch.current, this.currentOutcome);
        this.batch.current = null;
      }
      const queue = this.queueView();
      this.batch = null;
      this.currentOutcome = null;
      if (worker) {
        // Do not launch another worker until termination has actually finished.
        const terminating = Promise.resolve().then(() => worker.terminate());
        this.terminating = terminating;
        void terminating.then(() => { if (this.terminating === terminating) this.terminating = null; }, () => {});
      }
      this.status = { state: "cancelled", progress: null,
        message: "Przerwano trening. Wcześniej zapisane modele pozostały bez zmian.", ...(queue ? { queue } : {}) };
    }
    return this.snapshot();
  }
  grade(market, symbol, side, at, imbalance, currentCost, policy = {}, trace = {}) {
    if (!["long", "short"].includes(side) || !valid(imbalance)
        || !valid(currentCost) || currentCost < 0 || currentCost > 5
        || !Number.isSafeInteger(at)
        || (side === "long" ? imbalance <= 0 : imbalance >= 0)) {
      trace.modelReason = "Brak zgodnego kierunku lub danych do oceny modelu historycznego.";
      return null;
    }
    if (policy.mode === "realtime") {
      trace.modelReason = "Wybrano wyłącznie obserwacje rynku w czasie rzeczywistym.";
      return null;
    }
    // Prefer the broadest recent interval, not whichever small sample looks best.
    // Avoid cherry-picking the strongest apparent edge across training windows.
    const models = this.state.models.filter(m => !(m.horizonMinutes < 15) && m.market === market && m.symbol === symbol)
      .sort((a, b) => b.days - a.days || b.generatedAt - a.generatedAt);
    const matching = policy.mode === "pinned"
      ? models.filter(m => modelId(m) === policy.modelId) : models;
    const available = matching.filter(m => modelAvailable(m, at) && !(policy.localOnly && m.origin === "imported"));
    trace.candidateModelId = (available[0] ?? matching[0]) ? modelId(available[0] ?? matching[0]) : null;
    if (!available.length) {
      if (policy.localOnly && matching.some(m => m.origin === "imported" && modelAvailable(m, at))) {
        trace.modelReason = "Model importowany wymaga lokalnego treningu przed automatem Live.";
        return null;
      }
      trace.modelReason = policy.mode === "pinned" ? "Przypięty model nie jest dostępny dla tej pary lub stracił aktualność."
        : matching.length ? "Brak aktualnego wielodniowego modelu tej pary i rynku." : "Nie wytrenowano modelu dla tej pary i rynku.";
      return null;
    }
    const date = new Date(at);
    const weekend = [0, 6].includes(date.getUTCDay()) ? "weekend" : "weekday";
    const hour = date.getUTCHours();
    const strength = Math.abs(imbalance) >= .6 ? "high" : "medium";
    const matches = row => row.ready && row.kind === weekend && row.side === side && row.strength === strength;
    const weekday = date.getUTCDay();
    for (const model of policy.strictLongest ? available.slice(0, 1) : available) {
      const weekdayProfile = model.byWeekHour.find(row =>
        row.ready && row.kind === "day-" + weekday && row.hour === hour
          && row.side === side && row.strength === strength);
      const hourly = model.byHour.find(row => matches(row) && row.hour === hour);
      const band = model.byTime.find(row => matches(row) && row.hour === Math.floor(hour / 6) * 6);
      const selected = weekdayProfile ?? hourly ?? band;
      if (!selected) continue;
      // Choose the first qualifying profile in deterministic order, never shop
      // among models for a larger edge when current costs invalidate this one.
      const edgeNetPct = selected.edgeNetPct - Math.max(0, currentCost - model.costPct);
      const ready = edgeNetPct >= MIN_NET_PCT;
      trace.candidateModelId = modelId(model);
      trace.profile = { ...describeModel(model, at), group: selected.key ?? `${selected.kind}/${selected.hour}/${selected.side}/${selected.strength}`,
        grouping: weekdayProfile ? "weekday-hour" : hourly ? "hour" : "6h",
        groupTrainSamples: selected.trainSamples, groupTestSamples: selected.testSamples,
        groupTestNetPct: selected.testNetPct, groupTestWinRate: selected.testWinRate, edgeNetPct };
      trace.modelReason = ready ? "Zgodny zwalidowany profil archiwalny." : "Historyczna przewaga nie pokrywa bieżących kosztów.";
      return { ready, edgeNetPct, samples: selected.trainSamples + selected.testSamples,
        evaluationTrades: selected.testSamples, evaluationNet: selected.testNetPct,
        winRate: selected.testWinRate, source: "archive", modelId: trace.candidateModelId,
        reason: ready ? "Wynik Poloq strategy potwierdzony na późniejszej próbie archiwalnej (badanie Paper/Demo)."
          : "Historyczna przewaga nie pokrywa bieżących kosztów." };
    }
    trace.modelReason = "Brak zwalidowanej grupy dla aktualnego dnia, godziny, kierunku i siły przepływu.";
    return null;
  }
  close() {
    if (this.closed) return;
    this.cancel();
    this.closed = true;
    this.store.close();
  }
}

module.exports = { PoloqTrainer, modelId, describeModel };
