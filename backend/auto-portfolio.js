"use strict";

const { FEE, PRICE_BUFFER } = require("./auto-scan");
const { USDT_SYMBOL } = require("./bybit");
const { TAKE_PCT, DEFAULT_PAPER_RULES, validStopLossPct } = require("./auto-model");
const { DEFAULT_HOLD_MINUTES, validHoldMinutes, validSavedHold, holdDeadline } = require("./hold-duration");

const ENVIRONMENT = "paper-auto";
const STARTING_CASH = 10_000;
const HISTORY_LIMIT = 250;
const MIN_NOTIONAL = 10;
const DAILY_PERIOD_MS = 24 * 60 * 60_000;
const LIMITS = Object.freeze({
  low: Object.freeze({ riskPct: 0.5, maxPositions: 1, exposurePct: 15, drawdownPct: 3 }),
  medium: Object.freeze({ riskPct: 1, maxPositions: 2, exposurePct: 35, drawdownPct: 5 }),
  high: Object.freeze({ riskPct: 2, maxPositions: 3, exposurePct: 55, drawdownPct: 8 })
});
const EXIT_REASONS = Object.freeze({ stop: "Stop loss", take: "Take profit", time: "Limit czasu", drawdown: "Limit obsunięcia", dailyGoal: "Dzienny cel zysku" });
const isRisk = value => typeof value === "string" && Object.hasOwn(LIMITS, value);

function initializeDailyGoal(targetPct = 0, action = "pause") {
  return { targetPct, action, startedAt: null, endsAt: null, openingEquity: null, reachedAt: null };
}

function initialize() {
  return {
    environment: ENVIRONMENT, risk: "low", cash: STARTING_CASH, peak: STARTING_CASH,
    realized: 0, fees: 0, halt: null, lastEntryBar: null, positions: [], trades: [], dailyGoal: initializeDailyGoal()
  };
}

function invalidState() {
  throw Object.assign(new Error("Nieprawidłowy zapis rachunku Auto Paper."), { code: "STORE_INVALID" });
}

const shape = (value, keys) => value && typeof value === "object" && !Array.isArray(value)
  && Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const finite = value => Number.isFinite(value) && Math.abs(value) < 1e15;
const positive = value => finite(value) && value > 0;
const timestamp = value => Number.isSafeInteger(value) && value > 0;
const symbol = value => typeof value === "string" && USDT_SYMBOL.test(value);
const near = (left, right) => Math.abs(left - right) <= 1e-7 * Math.max(1, Math.abs(left), Math.abs(right));

function validPosition(item) {
  const keys = ["symbol", "qty", "entry", "stop", "take", "openedAt"];
  if (item && Object.hasOwn(item, "maxHoldMinutes")) keys.push("maxHoldMinutes");
  return shape(item, keys) && validSavedHold(item, "spot")
    && symbol(item.symbol) && [item.qty, item.entry, item.stop, item.take].every(positive)
    && item.stop < item.entry && item.entry < item.take && timestamp(item.openedAt);
}

function validTrade(item) {
  return shape(item, ["symbol", "entry", "exit", "openedAt", "closedAt", "fees", "pnl", "reason"])
    && symbol(item.symbol) && [item.entry, item.exit, item.fees].every(positive) && finite(item.pnl)
    && timestamp(item.openedAt) && timestamp(item.closedAt) && item.closedAt >= item.openedAt
    && Object.values(EXIT_REASONS).includes(item.reason);
}

function validDailySettings(value) {
  return value && typeof value.targetPct === "number" && Number.isFinite(value.targetPct)
    && (value.targetPct === 0 || (value.targetPct >= 0.1 && value.targetPct <= 100))
    && ["pause", "observe"].includes(value.action);
}

function validDailyGoal(goal) {
  if (!shape(goal, Object.keys(initializeDailyGoal())) || !validDailySettings(goal)) return false;
  if (goal.startedAt === null) return goal.endsAt === null && goal.openingEquity === null && goal.reachedAt === null;
  return goal.targetPct > 0 && timestamp(goal.startedAt) && timestamp(goal.endsAt)
    && goal.endsAt === goal.startedAt + DAILY_PERIOD_MS && finite(goal.openingEquity) && goal.openingEquity >= 0
    && (goal.reachedAt === null || (timestamp(goal.reachedAt) && goal.reachedAt >= goal.startedAt && goal.reachedAt < goal.endsAt));
}

function validateAccount(state, keys) {
  if (!shape(state, keys) || state.environment !== ENVIRONMENT || !isRisk(state.risk)
      || !finite(state.cash) || state.cash < 0 || !finite(state.peak) || state.peak < 0
      || !finite(state.realized) || !finite(state.fees) || state.fees < 0
      || ![null, "drawdown", "emergency"].includes(state.halt)
      || !(state.lastEntryBar === null || timestamp(state.lastEntryBar))
      || !Array.isArray(state.positions) || state.positions.length > LIMITS.high.maxPositions
      || !state.positions.every(validPosition)
      || new Set(state.positions.map(item => item.symbol)).size !== state.positions.length
      || !Array.isArray(state.trades) || state.trades.length > HISTORY_LIMIT || !state.trades.every(validTrade)) invalidState();
  const invested = state.positions.reduce((sum, item) => sum + costBasis(item), 0);
  if (!near(state.cash + invested, STARTING_CASH + state.realized)) invalidState();
}

function validate(state) {
  validateAccount(state, Object.keys(initialize()));
  if (!validDailyGoal(state.dailyGoal)) invalidState();
}

function restore(state) {
  const legacyKeys = Object.keys(initialize()).filter(key => key !== "dailyGoal");
  if (shape(state, legacyKeys)) {
    validateAccount(state, legacyKeys);
    // The old schema never produced daily-goal exits. Do not accept partially upgraded or unknown data.
    if (state.trades.some(trade => trade.reason === EXIT_REASONS.dailyGoal)) invalidState();
    return { ...state, dailyGoal: initializeDailyGoal() };
  }
  validate(state);
  return state;
}

const costBasis = position => position.qty * position.entry * (1 + FEE);
const netSale = (position, bid) => position.qty * bid * (1 - FEE);

function figures(state, tickers) {
  const positions = state.positions.map(position => {
    const mark = tickers?.get(position.symbol)?.bid ?? null;
    return { ...position, mark, net: mark === null ? null : netSale(position, mark) - costBasis(position) };
  });
  const complete = positions.every(position => position.mark !== null);
  const exposure = complete ? positions.reduce((sum, position) => sum + position.mark * position.qty, 0) : null;
  const equity = exposure === null ? null : state.cash + exposure * (1 - FEE);
  const drawdownPct = equity === null ? null : state.peak > 0 ? Math.max(0, 100 * (1 - equity / state.peak)) : 0;
  return { positions, exposure, equity, drawdownPct };
}

function openPosition(state, ticker, snapshot, bar, time, maxHoldMinutes = DEFAULT_HOLD_MINUTES,
  stopLossPct = DEFAULT_PAPER_RULES.stopLossPct) {
  const limit = LIMITS[state.risk];
  if (!validHoldMinutes(maxHoldMinutes, "spot") || !validStopLossPct(stopLossPct) || snapshot.equity === null
    || state.positions.length >= limit.maxPositions) return false;
  const entry = ticker.ask;
  const stop = entry * (1 - stopLossPct / 100);
  const entryUnitCost = entry * (1 + FEE);
  const exposureLimit = limit.exposurePct / 100;
  const immediateLoss = entryUnitCost - ticker.bid * (1 - FEE);
  const lossPerUnit = entryUnitCost - stop * (1 - PRICE_BUFFER) * (1 - FEE);
  const existingRisk = snapshot.positions.reduce((sum, position) => {
    const exitUnitValue = position.stop * (1 - PRICE_BUFFER) * (1 - FEE);
    return sum + position.qty * Math.max(0, position.mark * (1 - FEE) - exitUnitValue);
  }, 0);
  const budget = Math.min(snapshot.equity * limit.riskPct / 100,
    snapshot.equity - state.peak * (1 - limit.drawdownPct / 100) - existingRisk);
  // The purchase itself reduces equity by the spread and both sides' fees.
  const capacity = exposureLimit * snapshot.equity - snapshot.exposure;
  const qty = Math.min(budget / lossPerUnit, state.cash / entryUnitCost,
    capacity / (entryUnitCost + exposureLimit * immediateLoss));
  if (!positive(qty) || qty * entry < MIN_NOTIONAL) return false;
  const position = { symbol: ticker.symbol, qty, entry, stop, take: entry * (1 + TAKE_PCT), openedAt: time };
  if (maxHoldMinutes !== DEFAULT_HOLD_MINUTES) position.maxHoldMinutes = maxHoldMinutes;
  const paid = costBasis(position);
  if (paid > state.cash) return false;
  state.cash -= paid;
  state.fees += qty * entry * FEE;
  state.lastEntryBar = bar;
  state.positions.push(position);
  return true;
}

function closePositions(state, tickers, time, forcedReason = null) {
  let closed = 0;
  state.positions = state.positions.filter(position => {
    const ticker = tickers.get(position.symbol);
    if (!ticker || time < position.openedAt) return true;
    const exit = ticker.bid;
    let reason = null;
    if (state.halt === "drawdown") reason = EXIT_REASONS.drawdown;
    else if (forcedReason === EXIT_REASONS.dailyGoal) reason = forcedReason;
    else if (exit <= position.stop) reason = EXIT_REASONS.stop;
    else if (exit >= position.take) reason = EXIT_REASONS.take;
    else if (time >= holdDeadline(position)) reason = EXIT_REASONS.time;
    if (!reason) return true;
    const proceeds = netSale(position, exit);
    const fees = position.qty * (position.entry + exit) * FEE;
    const pnl = proceeds - costBasis(position);
    state.cash += proceeds;
    state.realized += pnl;
    state.fees += position.qty * exit * FEE;
    state.trades.unshift({ symbol: position.symbol, entry: position.entry, exit, openedAt: position.openedAt, closedAt: time, fees, pnl, reason });
    closed++;
    return false;
  });
  if (state.trades.length > HISTORY_LIMIT) state.trades.length = HISTORY_LIMIT;
  return closed;
}

module.exports = {
  ENVIRONMENT, LIMITS, DAILY_PERIOD_MS, EXIT_REASONS, isRisk, initialize, initializeDailyGoal,
  validDailySettings, validate, restore, figures, openPosition, closePositions
};
