"use strict";

const { utcSlot } = require("./market-calendar");
const { BAR_MS, HORIZON, MIN_NET_PCT, MIN_VALIDATION_TRADES, TAKE_PCT, STOP_PCT } = require("./auto-model");

// Model, trend and breakout independently create trade signals. Calendar entries
// are optional filters and cannot create an order without a signal strategy.
const STRATEGIES = Object.freeze([
  { id: "model", label: "Model regresyjny · własny sygnał", kind: "signal" },
  { id: "trend", label: "Trend SMA 16/48 · własny sygnał", kind: "signal" },
  { id: "breakout", label: "Wybicie 20 świec · własny sygnał", kind: "signal" },
  { id: "poloq", label: "Poloq strategy · przepływ kapitału, agresja i cykle tygodnia", kind: "signal" },
  { id: "weekday", label: "Filtr: pon.–pt. (UTC)", kind: "filter" },
  { id: "weekend", label: "Filtr: sob.–niedz. (UTC)", kind: "filter" },
  { id: "us-hours", label: "Filtr: 13:00–19:00 UTC", kind: "filter" }
]);
const IDS = STRATEGIES.map(s => s.id);
const SIGNALS = Object.freeze(["model", "trend", "breakout", "poloq"]);
const DEFAULT_SELECTION = Object.freeze(["model"]);
const MIN_CANDLES = 280, MAX_CANDLES = 400, HOLDOUT = 80;
const STOP_PCT_POINTS = STOP_PCT * 100;
const TAKE_PCT_POINTS = TAKE_PCT * 100;
const plain = value => Boolean(value) && typeof value === "object" && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function validSelection(ids) {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= IDS.length
    && ids.every(id => typeof id === "string" && IDS.includes(id))
    && new Set(ids).size === ids.length && ids.some(id => SIGNALS.includes(id));
}

function calendarAllows(time, selected) {
  const { dayUtc, hourUtc } = utcSlot(time);
  if (selected.includes("weekday") || selected.includes("weekend")) {
    if (!(selected.includes("weekday") && dayUtc <= 4
        || selected.includes("weekend") && dayUtc >= 5)) return false;
  }
  return !selected.includes("us-hours") || hourUtc >= 13 && hourUtc < 19;
}

function seriesValid(candles) {
  if (!Array.isArray(candles) || candles.length < MIN_CANDLES || candles.length > MAX_CANDLES) return false;
  for (let i = 0; i < candles.length; i++) {
    const row = candles[i];
    if (!plain(row) || !Number.isSafeInteger(row.time) || row.time <= 0
        || i && row.time - candles[i - 1].time !== BAR_MS
        || ![row.open, row.close, row.high, row.low].every(n => Number.isFinite(n) && n > 0)
        || row.high < Math.max(row.open, row.close) || row.low > Math.min(row.open, row.close)
        || !Number.isFinite(row.turnover) || row.turnover < 0) return false;
  }
  return true;
}

function average(candles, start, end) {
  let total = 0;
  for (let i = start; i < end; i++) total += candles[i].close;
  return total / (end - start);
}

function ruleMatches(candles, index, rule, side) {
  const last = candles[index], direction = side === "long" ? 1 : -1;
  if (rule === "trend") {
    if (index < 47) return false;
    const fast = average(candles, index - 15, index + 1);
    const slow = average(candles, index - 47, index + 1);
    const previous = candles[index - 4].close;
    return direction * (fast - slow) > 0
      && direction * (last.close - fast) > 0
      && direction * (last.close - previous) > 0;
  }
  if (rule === "breakout") {
    if (index < 20) return false;
    const window = candles.slice(index - 20, index);
    return side === "long" ? last.close > Math.max(...window.map(c => c.high))
      : last.close < Math.min(...window.map(c => c.low));
  }
  return false;
}

function realisedGross(candles, index, side) {
  const entry = candles[index + 1].open, direction = side === "long" ? 1 : -1;
  const stop = entry * (1 - direction * STOP_PCT), take = entry * (1 + direction * TAKE_PCT);
  for (let j = index + 1; j <= index + HORIZON; j++) {
    const bar = candles[j];
    if (side === "long" && bar.low <= stop) return 100 * (Math.min(stop, bar.open) / entry - 1);
    if (side === "short" && bar.high >= stop) return 100 * (1 - Math.max(stop, bar.open) / entry);
    if (side === "long" && bar.high >= take || side === "short" && bar.low <= take) {
      return TAKE_PCT_POINTS;
    }
  }
  return direction * 100 * (candles[index + HORIZON].close / entry - 1);
}

function resultFromRule(candles, time, rule, side, costPct, market, selected) {
  if (!seriesValid(candles)) return null;
  const grossOutcomes = [];
  for (let index = candles.length - HOLDOUT; index + HORIZON < candles.length; index++) {
    if (!calendarAllows(candles[index].time + BAR_MS, selected)
        || !ruleMatches(candles, index, rule, side)) continue;
    grossOutcomes.push(realisedGross(candles, index, side));
    index += HORIZON - 1; // No overlapping simulated positions.
  }
  const net = gross => market === "spot" ? (100 + gross) * (1 - costPct / 100) - 100 : gross - costPct;
  const count = grossOutcomes.length;
  const avgGross = count ? grossOutcomes.reduce((sum, n) => sum + n, 0) / count : 0;
  const outcomes = grossOutcomes.map(net);
  const meanNet = count ? outcomes.reduce((sum, n) => sum + n, 0) / count : null;
  const wins = outcomes.filter(n => n > 0).length;
  const current = ruleMatches(candles, candles.length - 1, rule, side);
  // Historic outcomes estimate a net edge; they do not prove future profitability.
  const grossPct = Math.max(0, Math.min(TAKE_PCT_POINTS, avgGross));
  const netPct = net(grossPct);
  const ready = current && count >= MIN_VALIDATION_TRADES && meanNet > 0
    && wins * 2 > count && netPct >= MIN_NET_PCT;
  return { strategy: rule, grossPct, netPct, ready, validationTrades: count,
    validationNetPct: meanNet, reason: ready ? "Sygnał strategii " + rule + " przeszedł historyczne sprawdzenie."
      : current ? "Za mało skutecznych prób historycznych dla " + rule + "."
        : "Brak sygnału strategii " + rule + "." };
}

// Each selected signal strategy runs independently. Multiple strategies mean
// OR across ready signals (best validated net estimate), not AND with the model.
// All selections are still subject to the existing price, cost, news and risk checks.
function selectSignal(candles, time, side, selected, costPct, market, modelResult, poloqResult = null) {
  if (!validSelection(selected) || !Number.isSafeInteger(time) || time <= 0
      || !["long", "short"].includes(side) || !["spot", "futures"].includes(market)
      || market === "spot" && side !== "long" || !Number.isFinite(costPct)
      || costPct < 0 || costPct >= 100) throw new RangeError("Invalid strategy selection input.");
  if (!calendarAllows(time, selected)) return { ready: false, grossPct: 0, netPct: null,
    validationTrades: 0, validationNetPct: null, strategy: null,
    reason: "Godzina lub dzień poza wybranym filtrem czasu." };
  const evaluated = [];
  if (selected.includes("model") && modelResult && Number.isFinite(modelResult.grossPct)
      && Number.isFinite(modelResult.netPct)) {
    evaluated.push({ ...modelResult, strategy: "model",
      reason: modelResult.ready ? "Sygnał modelu regresyjnego." : "Model regresyjny nie spełnia warunków." });
  }
  if (selected.includes("poloq") && poloqResult && poloqResult.strategy === "poloq") {
    evaluated.push(poloqResult);
  }
  for (const id of ["trend", "breakout"]) {
    if (!selected.includes(id)) continue;
    const result = resultFromRule(candles, time, id, side, costPct, market, selected);
    if (result) evaluated.push(result);
  }
  const ranked = evaluated.sort((a, b) => Number(b.ready) - Number(a.ready)
    || (b.netPct ?? -Infinity) - (a.netPct ?? -Infinity));
  return ranked[0] ?? { ready: false, grossPct: 0, netPct: null,
    validationTrades: 0, validationNetPct: null, strategy: null,
    reason: "Brak danych do obliczenia sygnału wybranej strategii." };
}

module.exports = { STRATEGIES, DEFAULT_SELECTION, SIGNALS, validSelection, calendarAllows,
  seriesValid, ruleMatches, selectSignal };
