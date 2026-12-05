"use strict";

// Local public-market diagnostics. Nothing in this module has any ability to
// place an order or access account credentials. A research result is not a fill.
const { Store } = require("./store");
const { USDT_SYMBOL } = require("./bybit");
const { modelId, describeModel } = require("./poloq-trainer");
const ENV = "poloq-insights";
const MARKETS = ["spot", "futures"];
const MODES = ["auto", "pinned", "realtime"];
const DEFAULT_FIXED = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"];
const MAX_RECORDS = 1200;
// Keep active measurements for the full horizon even when scanners produce
// dozens of new candidates every minute. Only completed history may rotate.
const MAX_PENDING_OUTCOMES = 4096;
const MAX_COMPLETED_OUTCOMES = 300;
const MAX_OUTCOMES = MAX_PENDING_OUTCOMES + MAX_COMPLETED_OUTCOMES;
const SAVE_INTERVAL = 60_000;
const MAX_ROTATING = 3;
const ROTATE_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const HORIZONS = [15, 30, 60];
const ENVS = ["paper-auto", "paper-futures", "demo-trading", "live-trading"];
const num = value => Number.isFinite(value) && Math.abs(value) <= 1e14 ? value : null;
const validSymbol = value => typeof value === "string" && USDT_SYMBOL.test(value);
const validId = id => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
const plain = object => object && typeof object === "object" && !Array.isArray(object)
  && [Object.prototype, null].includes(Object.getPrototypeOf(object));
const failure = message => Object.assign(new Error(message), { code: "VALIDATION_ERROR" });
const clean = (value, length = 240) => typeof value === "string" ? value.slice(0, length) : null;
const uniqueSymbols = symbols => [...new Set(symbols.filter(validSymbol))];
const hasPending = sample => sample.returns.some(result => result.state === "pending");
const hasMeasured = sample => sample.returns.some(result => result.state === "measured");
const outcomeKey = sample => [sample.environment, sample.market, sample.symbol, sample.side].join("/");
const defaults = () => ({ fixed: [...DEFAULT_FIXED], mode: "auto", modelId: null });
const empty = () => ({ environment: ENV, monitors: Object.fromEntries(MARKETS.map(m => [m, defaults()])), decisions: [], rejectedOutcomes: [] });

function validMonitor(config) {
  return plain(config) && Array.isArray(config.fixed) && config.fixed.length <= 5
    && config.fixed.every(validSymbol) && new Set(config.fixed).size === config.fixed.length
    && MODES.includes(config.mode) && (config.mode === "pinned" ? validId(config.modelId) : config.modelId === null);
}

function metricGate(id, label, value, threshold, passed) {
  return { id, label, value, threshold, passed: passed === true ? true : passed === false ? false : null };
}

function summarize(rows) {
  const reasons = new Map();
  let eligible = 0, orderBlocked = 0, orderOpened = 0, orderSent = 0;
  for (const d of rows) {
    if (d.eligible) eligible++;
    else reasons.set(d.reason, (reasons.get(d.reason) ?? 0) + 1);
    if (d.orderStatus === "blocked") orderBlocked++;
    if (d.orderStatus === "opened") orderOpened++;
    if (d.orderStatus === "sent") orderSent++;
  }
  return { evaluated: rows.length, eligible, rejected: rows.length - eligible, orderBlocked, orderOpened, orderSent,
    reasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count) };
}

class PoloqInsights {
  constructor(root, { now = Date.now, trainer = null, log = () => {} } = {}) {
    this.now = now;
    this.trainer = trainer;
    this.log = log;
    this.store = new Store(root, ENV);
    this.dirty = false;
    this.failed = false;
    this.lastSaved = 0;
    this.lastSaveAttempt = 0;
    this.runtime = Object.fromEntries(MARKETS.map(m => [m, { rotating: [], rotatedAt: null, known: null, liquid: null, positions: [] }]));
    try {
      const loaded = this.store.load();
      this.state = loaded?.snapshot ?? empty();
      if (this.state.environment !== ENV || !MARKETS.every(m => validMonitor(this.state.monitors?.[m]))
          || !Array.isArray(this.state.decisions) || this.state.decisions.length > MAX_RECORDS
          || !Array.isArray(this.state.rejectedOutcomes) || this.state.rejectedOutcomes.length > MAX_OUTCOMES
          || this.state.decisions.some(d => !plain(d) || !validSymbol(d.symbol) || !MARKETS.includes(d.market) || !ENVS.includes(d.environment)
            || !Number.isSafeInteger(d.time) || !["long", "short"].includes(d.side) || typeof d.reason !== "string" || typeof d.eligible !== "boolean")
          || this.state.rejectedOutcomes.some(o => !plain(o) || !validSymbol(o.symbol) || !MARKETS.includes(o.market)
            || !Number.isSafeInteger(o.time) || !Array.isArray(o.returns))) throw failure("Uszkodzona baza obserwacji Poloq.");
      if (this.state.exchangeModels !== undefined && (!plain(this.state.exchangeModels) ||
          Object.entries(this.state.exchangeModels).some(([key, policy]) =>
            !/^(?:demo|live)-trading\/(?:spot|futures)$/.test(key) || !validMonitor({...policy, fixed:[]})))) {
        throw failure("Nieprawidłowe ustawienie modelu Bybit.");
      }
      this.revision = loaded?.revision ?? this.store.save(this.state, 0, { type: "initialize" });
    } catch (cause) { this.store.close(); throw cause; }
  }

  policy(environment, market) {
    if (environment === "demo-trading" || environment === "live-trading")
      return this.state.exchangeModels?.[environment + "/" + market] ?? {mode:"auto", modelId:null};
    const {mode, modelId} = this.config(market);
    return {mode, modelId};
  }

  configure(patch) {
    if (plain(patch) && Object.hasOwn(patch, "environment")) {
      const {environment, market, mode, modelId: id} = patch;
      if (Object.keys(patch).length !== 4 || !["demo-trading","live-trading"].includes(environment) ||
          !MARKETS.includes(market) || !validMonitor({fixed:[], mode, modelId:id})) throw failure("Nieprawidłowy profil modelu Bybit.");
      if (mode === "pinned" && !this.trainer?.state.models.some(m => m.market === market && m.horizonMinutes >= 15 &&
          modelId(m) === id && (environment !== "live-trading" || m.origin !== "imported"))) throw failure("Model niedostępny dla tego rynku. Live wymaga lokalnego treningu.");
      const next = {...this.state, exchangeModels: {...this.state.exchangeModels, [environment + "/" + market]: {mode, modelId:id}}};
      this.revision = this.store.save(next, this.revision, {type:"configure-model", market});
      this.state = next;
      return this.policy(environment, market);
    }
    if (!plain(patch) || !MARKETS.includes(patch.market) || Object.keys(patch).length < 2
      || Object.keys(patch).some(k => !["market", "fixed", "mode", "modelId"].includes(k))) throw failure("Nieprawidłowe ustawienie monitorowania.");
    const old = this.state.monitors[patch.market], next = { ...old };
    if (Object.hasOwn(patch, "fixed")) next.fixed = patch.fixed;
    if (Object.hasOwn(patch, "mode")) next.mode = patch.mode;
    if (Object.hasOwn(patch, "modelId")) next.modelId = patch.modelId;
    else if (next.mode !== "pinned") next.modelId = null;
    if (!validMonitor(next)) throw failure("Wybierz do pięciu unikalnych par USDT i poprawny tryb modelu.");
    if (next.mode === "pinned" && !this.trainer?.state.models.some(m => m.market === patch.market && !(m.horizonMinutes < 15) && modelId(m) === next.modelId)) {
      throw failure("Wybrany model nie istnieje na tym rynku.");
    }
    const state = { ...this.state, monitors: { ...this.state.monitors, [patch.market]: structuredClone(next) } };
    this.revision = this.store.save(state, this.revision, { type: "monitor-config", market: patch.market });
    this.state = state;
    this.runtime[patch.market].rotatedAt = null;
    this.runtime[patch.market].rotating = [];
    this.dirty = false;
    this.saved();
    return structuredClone(next);
  }

  config(market) { return this.state.monitors[market]; }

  // Preserve the fixed list even when a symbol does not currently qualify for
  // orders. A separately ranked eligible list controls which pairs are analyzed.
  plan(market, eligible, activeSymbols, at = this.now()) {
    const config = this.config(market), runtime = this.runtime[market];
    const liquid = uniqueSymbols(eligible.map(item => item.ticker.symbol));
    runtime.known = new Set(activeSymbols);
    runtime.liquid = new Set(liquid);
    const fixedKnown = config.fixed.filter(symbol => runtime.known.has(symbol));
    const available = liquid.filter(s => !config.fixed.includes(s) && !runtime.positions.includes(s));
    const previous = runtime.rotating.filter(s => available.includes(s));
    if (runtime.rotatedAt === null || at - runtime.rotatedAt >= ROTATE_MS) {
      runtime.rotatedAt = at;
      runtime.rotating = available.slice(0, MAX_ROTATING);
    } else runtime.rotating = [...previous, ...available.filter(s => !previous.includes(s))].slice(0, MAX_ROTATING);
    return uniqueSymbols([...fixedKnown, ...runtime.rotating]);
  }

  setPositions(market, positions) { this.runtime[market].positions = uniqueSymbols(positions).slice(0, 16); }
  fixedForWatch(market) {
    const fixed = this.config(market).fixed, known = this.runtime[market].known;
    return known === null ? fixed : fixed.filter(s => known.has(s));
  }

  record(environment, market, ranked, at, tickers, settings) {
    if (!ENVS.includes(environment) || !MARKETS.includes(market) || !Number.isSafeInteger(at)) return;
    // Outcomes are hypothetical midpoint returns, not exchange fills. Settle
    // only from an actual quote around the requested horizon, never extrapolate.
    for (const sample of this.state.rejectedOutcomes) {
      const quote = sample.market === market ? tickers?.get(sample.symbol) : null;
      for (const result of sample.returns) {
        if (result.state !== "pending") continue;
        const due = sample.time + result.minutes * 60_000;
        if (at < due) continue;
        if (at > due + 120_000) { result.state = "missing"; this.dirty = true; continue; }
        if (num(quote?.bid) > 0 && num(quote?.ask) > 0) {
          const exit = (quote.bid + quote.ask) / 2;
          result.netPct = (sample.side === "long" ? 1 : -1) * 100 * (exit / sample.entry - 1) - sample.costPct;
          result.state = "measured";
          result.observedAt = at;
          this.dirty = true;
        }
      }
    }
    let pendingCount = 0;
    const lastOutcome = new Map();
    for (const sample of this.state.rejectedOutcomes) {
      if (hasPending(sample)) pendingCount++;
      const key = outcomeKey(sample);
      lastOutcome.set(key, Math.max(lastOutcome.get(key) ?? 0, sample.time));
    }
    for (const candidate of ranked.slice(0, 64)) {
      if (!validSymbol(candidate.symbol)) continue;
      const side = candidate.side ?? "long", quote = tickers?.get(candidate.symbol);
      if (!["long", "short"].includes(side)) continue;
      const details = candidate.poloqAssessment?.diagnostics ?? candidate.flow?.diagnostics ?? {};
      const gates = Array.isArray(details.gates) ? details.gates.map(g => ({ ...g })) : [];
      if (quote && settings) {
        const turnover = num(quote.turnover), spread = quote.ask > 0 ? num(100 * (quote.ask - quote.bid) / quote.ask) : null;
        gates.unshift(metricGate("turnover", "Obrót 24h (USDT)", turnover, settings.minTurnover,
          turnover === null ? null : turnover >= settings.minTurnover),
        metricGate("spread", "Spread (%)", spread, settings.maxSpreadPct,
          spread === null ? null : spread <= settings.maxSpreadPct));
      }
      gates.push(metricGate("candidate", "Wynik skanera (nie zlecenie)", candidate.eligible === true, true, candidate.eligible === true));
      const row = { time: at, environment, market, symbol: candidate.symbol, side,
        strategy: clean(candidate.strategy, 20), eligible: candidate.eligible === true,
        reason: clean(candidate.reason) || "Brak szczegółowego powodu skanera.", source: candidate.strategy === "poloq" ? details.source ?? "none" : "none",
        modelId: candidate.strategy === "poloq" && validId(details.modelId) ? details.modelId : null,
        candidateModelId: validId(details.candidateModelId) ? details.candidateModelId : null,
        profile: details.profile ?? null, modelReason: clean(details.modelReason),
        poloqEvaluated: Boolean(candidate.poloqAssessment || candidate.flow?.diagnostics),
        poloqReason: clean(candidate.poloqAssessment?.reason),
        poloqReady: candidate.poloqAssessment?.ready ?? null,
        netPct: num(candidate.netPct), costPct: num(candidate.costPct), gates };
      this.state.decisions.push(row);
      // Sample each rejected direction at most once per quarter-hour per
      // environment to avoid overweighting dozens of repeated evaluations.
      const key = outcomeKey(row);
      const lastSample = lastOutcome.get(key);
      if (pendingCount < MAX_PENDING_OUTCOMES && !row.eligible && quote && num(quote.bid) > 0 && num(quote.ask) > 0 && row.costPct !== null
          && (lastSample === undefined || at - lastSample >= 15 * 60_000)) {
        this.state.rejectedOutcomes.push({ time: at, market, environment, symbol: row.symbol, side,
          reason: row.reason, entry: (quote.bid + quote.ask) / 2, costPct: row.costPct,
          returns: HORIZONS.map(minutes => ({ minutes, state: "pending", netPct: null })) });
        pendingCount++;
        lastOutcome.set(key, at);
      }
    }
    this.state.decisions = this.state.decisions.slice(-MAX_RECORDS);
    const completed = this.state.rejectedOutcomes.filter(sample => !hasPending(sample));
    if (completed.length > MAX_COMPLETED_OUTCOMES) {
      const retained = new Set(completed.slice(-MAX_COMPLETED_OUTCOMES));
      this.state.rejectedOutcomes = this.state.rejectedOutcomes.filter(sample => hasPending(sample) || retained.has(sample));
      this.dirty = true;
    }
    if (ranked.length) this.dirty = true;
  }

  recordEntry(environment, market, symbol, side, at, status, reason) {
    if (!ENVS.includes(environment) || !MARKETS.includes(market) || !validSymbol(symbol)
      || !["long", "short"].includes(side) || !["blocked", "opened", "sent", "accepted"].includes(status)) return;
    const row = this.state.decisions.findLast(d => d.environment === environment && d.market === market
      && d.symbol === symbol && d.side === side && d.time <= at && at - d.time <= 5 * 60_000);
    if (!row || !row.eligible || ["opened", "sent"].includes(row.orderStatus)) return;
    row.orderStatus = status;
    row.orderReason = clean(reason) || "Brak szczegółów końcowej kontroli.";
    row.orderCheckedAt = at;
    row.gates = row.gates.filter(g => g.id !== "order");
    row.gates.push(metricGate("order", "Końcowa kontrola wejścia", row.orderReason, "Limit ryzyka i warunki wykonania", status !== "blocked"));
    this.dirty = true;
  }

  flush(force = false) {
    if (!this.dirty || (!force && this.now() - Math.max(this.lastSaved, this.lastSaveAttempt) < SAVE_INTERVAL)) return;
    this.lastSaveAttempt = this.now();
    try {
      this.revision = this.store.save(this.state, this.revision, { type: "market-observations" });
      this.dirty = false;
      this.saved();
    } catch (error) {
      this.failed = true;
      const errorCode = error?.code === "STORE_CONFLICT" || error?.code === "STORE_INVALID" ? error.code : "STORAGE_ERROR";
      try { this.log("operation-error", { operation: "poloq-insights", errorCode, status: "error" }); }
      catch { /* An unavailable diagnostic destination must not affect the book. */ }
    }
  }

  saved() {
    this.lastSaved = this.now();
    const recovered = this.failed;
    this.failed = false;
    if (recovered) {
      try { this.log("operation-complete", { operation: "poloq-insights", status: "ready" }); }
      catch { /* Storage recovery is independent of diagnostics. */ }
    }
  }

  snapshot(flow) {
    const models = this.trainer?.state.models.map(m => describeModel(m, this.now())) ?? [];
    const monitors = Object.fromEntries(MARKETS.map(m => {
      const config = this.config(m), runtime = this.runtime[m], watching = flow.watching(m);
      const symbols = uniqueSymbols([...runtime.positions, ...config.fixed, ...runtime.rotating, ...watching]);
      const items = symbols.map(symbol => {
        const data = flow.snapshot(m, symbol, this.now());
        return { symbol, kind: runtime.positions.includes(symbol) ? "position" : config.fixed.includes(symbol) ? "fixed" : "dynamic",
          liquidityEligible: runtime.liquid === null ? null : runtime.liquid.has(symbol),
          watching: watching.includes(symbol), ready: data.ready, reason: watching.includes(symbol) ? data.reason
            : runtime.known && !runtime.known.has(symbol) ? "Brak pary w aktualnym katalogu Bybit." : "Brak aktywnej subskrypcji.",
          trades: data.trades, buyUsdt: data.buyUsdt, sellUsdt: data.sellUsdt, deltaUsdt: data.deltaUsdt,
          imbalance: data.imbalance, ageMs: data.ageMs, warmupMs: data.warmupMs };
      });
      return [m, { ...config, watching, rotating: runtime.rotating, positions: runtime.positions, items }];
    }));
    const all = this.state.decisions;
    const outcomes = this.state.rejectedOutcomes;
    const measured = outcomes.filter(hasMeasured).slice(-90).reverse();
    const displayed = new Set(measured);
    const recent = outcomes.filter(sample => !displayed.has(sample)).slice(-(120 - measured.length)).reverse();
    return structuredClone({ status: this.failed ? "unavailable" : "ready", monitors, models,
      decisions: all.slice(-160).reverse(), counts: summarize(all),
      periods: Object.fromEntries([["hour", 3_600_000], ["day", DAY_MS], ["week", 7 * DAY_MS], ["month", 30 * DAY_MS]]
        .map(([name, age]) => [name, summarize(all.filter(row => row.time >= this.now() - age))])),
      historyLimit: MAX_RECORDS, historyOldestAt: all[0]?.time ?? null,
      rejectedOutcomes: [...measured, ...recent] });
  }
  close() { this.flush(true); this.store.close(); }
}

module.exports = { PoloqInsights, metricGate, MAX_RECORDS, DEFAULT_FIXED };
