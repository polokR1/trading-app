"use strict";

const { Store } = require("./store");
const { utcSlot } = require("./market-calendar");
const { STRATEGIES, DEFAULT_SELECTION, validSelection, SIGNALS } = require("./strategy-policy");
const { USDT_SYMBOL } = require("./bybit");
const { MODES, strategyLearning } = require("./strategy-learning");

const ENVIRONMENT = "strategy-memory";
const KEYS = Object.freeze([
  "paper-auto/spot", "paper-futures/futures",
  "demo-trading/spot", "demo-trading/futures",
  "live-trading/spot", "live-trading/futures"
]);
const MAX_RECORDS = 1200;
const MAX_VISIBLE = 60;
const validTime = n => Number.isSafeInteger(n) && n > 0 && n <= 8_640_000_000_000_000;
const finite = n => typeof n === "number" && Number.isFinite(n);
const plain = x => Boolean(x) && typeof x === "object" && !Array.isArray(x)
  && [Object.prototype, null].includes(Object.getPrototypeOf(x));
const invalid = () => Object.assign(new Error("Nieprawidłowa konfiguracja lub dane nauki strategii."),
  { code: "VALIDATION_ERROR" });
const keyOf = (environment, market) => {
  const key = String(environment) + "/" + String(market);
  if (!KEYS.includes(key)) throw invalid();
  return key;
};
const tradeId = (key, trade) => key + ":" + trade.symbol + ":" + trade.openedAt + ":" + trade.closedAt;
const positionId = (key, position) => key + ":" + position.symbol + ":" + position.openedAt;

function summary(records) {
  const groups = new Map(), strategies = new Map(), slots = new Map();
  for (const trade of records) {
    const label = trade.selection.join(" + ") || "nieprzypisane";
    const group = groups.get(label) ?? { selection: trade.selection, trades: 0, wins: 0, netUsdt: 0, feesUsdt: 0, fundingUsdt: 0 };
    group.trades++;
    if (trade.netUsdt > 0) group.wins++;
    group.netUsdt += trade.netUsdt;
    group.feesUsdt += trade.feesUsdt;
    group.fundingUsdt += trade.fundingUsdt;
    groups.set(label, group);
    if (SIGNALS.includes(trade.strategy)) {
      const byStrategy = strategies.get(trade.strategy) ?? {
        strategy: trade.strategy, trades: 0, wins: 0, netUsdt: 0, feesUsdt: 0, fundingUsdt: 0
      };
      byStrategy.trades++;
      if (trade.netUsdt > 0) byStrategy.wins++;
      byStrategy.netUsdt += trade.netUsdt;
      byStrategy.feesUsdt += trade.feesUsdt;
      byStrategy.fundingUsdt += trade.fundingUsdt;
      strategies.set(trade.strategy, byStrategy);
    }
    const hour = utcSlot(trade.openedAt).slot;
    const slot = slots.get(hour) ?? { slot: hour, dayUtc: Math.floor(hour / 24), hourUtc: hour % 24, trades: 0, wins: 0, netUsdt: 0 };
    slot.trades++;
    if (trade.netUsdt > 0) slot.wins++;
    slot.netUsdt += trade.netUsdt;
    slots.set(hour, slot);
  }
  const compact = group => ({ ...group, netUsdt: Number(group.netUsdt.toFixed(8)),
    feesUsdt: Number((group.feesUsdt ?? 0).toFixed(8)),
    ...(Object.hasOwn(group, "fundingUsdt") ? { fundingUsdt: Number(group.fundingUsdt.toFixed(8)) } : {}),
    winRate: group.trades ? group.wins / group.trades : null });
  return {
    totalTrades: records.length,
    bySelection: [...groups.values()].map(compact).sort((a, b) => b.trades - a.trades),
    byStrategy: [...strategies.values()].map(compact).sort((a, b) => b.trades - a.trades),
    byUtcHour: [...slots.values()].map(compact).sort((a, b) => a.slot - b.slot),
    note: "Wyniki wyłącznie lokalnych transakcji Paper przypisane do zapisanego zestawu strategii. Nie jest to dowód przewagi ani wynik giełdy Live."
  };
}

function validLearningProfiles(profiles) {
  return plain(profiles) && Object.entries(profiles).every(([key, modes]) =>
    KEYS.includes(key) && plain(modes) && Object.entries(modes).every(([strategy, mode]) =>
      SIGNALS.includes(strategy) && MODES.includes(mode) && (mode !== "adaptive" || key.startsWith("paper-"))));
}

const validReason = value => typeof value === "string" && value.trim().length > 0 && value.length <= 64
  && !/[\x00-\x1f\x7f]/u.test(value);

function checkState(state) {
  const keys = ["active", "environment", "profiles", "records"];
  if (state && Object.hasOwn(state, "learning")) keys.push("learning");
  if (!plain(state) || Object.keys(state).sort().join() !== keys.sort().join()
      || Object.hasOwn(state, "learning") && !validLearningProfiles(state.learning)
      || state.environment !== ENVIRONMENT || !plain(state.profiles) || !plain(state.active)
      || !Array.isArray(state.records) || state.records.length > MAX_RECORDS
      || Object.entries(state.profiles).some(([key, selection]) => !KEYS.includes(key) || !validSelection(selection))
      || Object.entries(state.active).length > 32
      || Object.entries(state.active).some(([id, entry]) => typeof id !== "string" || id.length > 120
        || !plain(entry) || !validSelection(entry.selection) || !validTime(entry.openedAt)
        || entry.strategy != null && !SIGNALS.includes(entry.strategy))
      || state.records.some(row => !plain(row) || typeof row.id !== "string" || row.id.length > 160
        || !KEYS.includes(row.key) || !validTime(row.openedAt) || !validTime(row.closedAt)
        || row.closedAt < row.openedAt || (!validSelection(row.selection)
          && !(Array.isArray(row.selection) && row.selection.length === 1 && row.selection[0] === "unattributed"))
        || row.strategy != null && !SIGNALS.includes(row.strategy)
        || !finite(row.netUsdt) || !finite(row.feesUsdt) || !finite(row.fundingUsdt)
        || Object.hasOwn(row, "reason") && !validReason(row.reason)
        || typeof row.symbol !== "string" || !USDT_SYMBOL.test(row.symbol))) throw invalid();
}

class StrategyMemory {
  constructor(root, { now = Date.now } = {}) {
    this.now = now;
    this.store = new Store(root, ENVIRONMENT);
    this.bootstrapClosed = new Set();
    this.bootstrapOpen = new Set();
    try {
      const loaded = this.store.load();
      this.state = loaded?.snapshot ?? { environment: ENVIRONMENT, profiles: {}, records: [], active: {} };
      checkState(this.state);
      this.revision = loaded?.revision ?? this.store.save(this.state, 0, { type: "initialize" });
    } catch (error) { this.store.close(); throw error; }
  }

  selected(environment, market) {
    const key = keyOf(environment, market);
    return [...(this.state.profiles[key] ?? DEFAULT_SELECTION)];
  }

  learning(environment, market) {
    const key = keyOf(environment, market);
    return strategyLearning(this.state.records, environment, market,
      this.state.learning?.[key] ?? {}, this.selected(environment, market), this.now());
  }

  effectiveSelection(environment, market) {
    const key = keyOf(environment, market);
    if (!key.startsWith("paper-") || !Object.values(this.state.learning?.[key] ?? {}).includes("adaptive")) {
      return this.selected(environment, market);
    }
    return this.learning(environment, market).effectiveSelection;
  }

  saveLearning(environment, market, strategy, mode, running) {
    const key = keyOf(environment, market);
    if (!SIGNALS.includes(strategy) || !MODES.includes(mode)
        || mode === "adaptive" && !key.startsWith("paper-") || running) throw invalid();
    const learning = this.state.learning ?? {};
    if ((learning[key]?.[strategy] ?? "off") !== mode) {
      this.commit({ ...this.state, learning: { ...learning, [key]: { ...learning[key], [strategy]: mode } } },
        "strategy-learning", market);
    }
    return this.snapshot(environment, market, false);
  }

  save(environment, market, selection, running) {
    const key = keyOf(environment, market);
    if (!validSelection(selection) || running) throw invalid();
    const next = { ...this.state, profiles: { ...this.state.profiles, [key]: [...selection] } };
    this.commit(next, "strategy-selection", market);
    return this.snapshot(environment, market, false);
  }

  // Never attribute historical positions to a newly selected strategy after restart.
  excludeExisting(environment, market, state) {
    const key = keyOf(environment, market);
    for (const trade of state?.trades ?? []) {
      if (!Object.hasOwn(this.state.active, positionId(key, trade))) this.bootstrapClosed.add(tradeId(key, trade));
    }
    for (const position of state?.positions ?? []) {
      const id = positionId(key, position);
      if (!Object.hasOwn(this.state.active, id)) this.bootstrapOpen.add(id);
    }
  }

  commit(next, type, market) {
    checkState(next);
    try { this.revision = this.store.save(next, this.revision, { type, market }); }
    catch {
      throw Object.assign(new Error("Nie można zapisać lokalnej pamięci strategii."), { code: "STORAGE_ERROR", fatal: false });
    }
    this.state = next;
  }

  observePaper(environment, market, state, lastEntry = null) {
    const key = keyOf(environment, market);
    if (!["paper-auto/spot", "paper-futures/futures"].includes(key)) throw invalid();
    const active = { ...this.state.active };
    const seen = new Set(this.state.records.map(item => item.id));
    const records = [...this.state.records];
    let changed = false;
    for (const position of state.positions) {
      const id = positionId(key, position);
      if (this.bootstrapOpen.has(id) || Object.hasOwn(active, id)) continue;
      if (!validTime(position.openedAt)) continue;
      const selected = this.selected(environment, market);
      const matching = lastEntry && lastEntry.symbol === position.symbol
        && lastEntry.openedAt === position.openedAt
        && (lastEntry.side ?? "long") === (position.side ?? "long")
        && SIGNALS.includes(lastEntry.strategy) && selected.includes(lastEntry.strategy);
      active[id] = { selection: selected, openedAt: position.openedAt,
        strategy: matching ? lastEntry.strategy : null };
      changed = true;
    }
    const outstanding = new Set(state.positions.map(p => positionId(key, p)));
    for (const trade of state.trades) {
      const id = tradeId(key, trade);
      if (seen.has(id) || this.bootstrapClosed.has(id)) continue;
      const owned = positionId(key, trade);
      if (market === "futures" && (!validTime(trade.fundingCheckedAt)
          || trade.fundingCheckedAt < trade.closedAt)) {
        outstanding.add(owned);
        continue;
      }
      if (!validTime(trade.openedAt) || !validTime(trade.closedAt)
          || !finite(trade.pnl) || !finite(trade.fees)) continue;
      const selection = active[owned]?.selection ?? ["unattributed"];
      const originatingStrategy = active[owned]?.strategy ?? null;
      if (Object.hasOwn(active, owned)) { delete active[owned]; changed = true; }
      records.push({ id, key, symbol: trade.symbol, openedAt: trade.openedAt, closedAt: trade.closedAt,
        selection, strategy: originatingStrategy,
        netUsdt: trade.pnl, feesUsdt: trade.fees, fundingUsdt: trade.funding ?? 0,
        ...(validReason(trade.reason) ? { reason: trade.reason } : {}) });
      seen.add(id);
      changed = true;
    }
    for (const id of Object.keys(active)) {
      if (id.startsWith(key + ":") && !outstanding.has(id)) { delete active[id]; changed = true; }
    }
    if (!changed) return false;
    this.commit({ ...this.state, active, records: records.slice(-MAX_RECORDS) }, "strategy-observe", market);
    return true;
  }

  snapshot(environment, market, running) {
    const key = keyOf(environment, market);
    const rows = this.state.records.filter(row => row.key === key);
    const results = summary(rows);
    // Suggestion is observational and never starts or reconfigures exchange trading.
    // 30+ closes and positive outcomes are prerequisites, not proof of an edge.
    const suggested = key.startsWith("paper-") ? results.bySelection
      .filter(group => validSelection(group.selection) && group.trades >= 30
        && group.netUsdt > 0 && group.winRate > 0.52)
      .sort((a, b) => b.netUsdt / b.trades - a.netUsdt / a.trades)[0] : null;
    const recommendation = suggested ? { selection: [...suggested.selection], trades: suggested.trades,
      winRate: suggested.winRate, netUsdt: suggested.netUsdt,
      caveat: "Propozycja na podstawie historii Paper. Wymaga niezależnego testu poza próbką." } : null;
    return { environment, market, running: Boolean(running), selection: this.selected(environment, market),
      available: STRATEGIES, storage: "local-sqlite", recorded: rows.length, capacity: MAX_RECORDS,
      summary: results, recommendation, recent: rows.slice(-MAX_VISIBLE).reverse(),
      learning: this.learning(environment, market) };
  }

  close() { this.store.close(); }
}

module.exports = { StrategyMemory, summary, KEYS };
