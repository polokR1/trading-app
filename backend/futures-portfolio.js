"use strict";

const { FEE, PRICE_BUFFER } = require("./futures-scan");
const { TAKE_PCT, DEFAULT_PAPER_RULES, validStopLossPct } = require("./auto-model");
const { DEFAULT_HOLD_MINUTES, validHoldMinutes, validSavedHold, holdDeadline } = require("./hold-duration");
const { USDT_SYMBOL } = require("./bybit");
const { validTrailingTakeProfitPct } = require("./trailing-take-profit");
const { initialProtection, validProtection, advanceProtection, stopTriggered, protectionView } = require("./exchange-protection");

const ENVIRONMENT = "paper-futures";
const STARTING_CASH = 10_000;
const HISTORY_LIMIT = 250;
const MAINTENANCE_RATE = 0.005;
const MAX_PAPER_LEVERAGE = 10;
const LIMITS = Object.freeze({
  low: Object.freeze({ riskPct: 0.5, maxPositions: 1, exposurePct: 15, drawdownPct: 3 }),
  medium: Object.freeze({ riskPct: 1, maxPositions: 2, exposurePct: 35, drawdownPct: 5 }),
  high: Object.freeze({ riskPct: 2, maxPositions: 3, exposurePct: 55, drawdownPct: 8 })
});
const EXIT_REASONS = Object.freeze({ stop: "Stop loss", take: "Take profit", trailingTake: "Kroczący take profit", time: "Limit czasu",
  drawdown: "Limit obsunięcia", liquidation: "Likwidacja izolowana (symulacja)" });
const finite = value => Number.isFinite(value) && Math.abs(value) < 1e15;
const positive = value => finite(value) && value > 0;
const nonnegative = value => finite(value) && value >= 0;
const timestamp = value => Number.isSafeInteger(value) && value > 0;
const sideValid = side => side === "long" || side === "short";
const direction = side => side === "long" ? 1 : -1;
const isRisk = risk => typeof risk === "string" && Object.hasOwn(LIMITS, risk);
const isLeverage = value => Number.isSafeInteger(value) && value >= 1 && value <= MAX_PAPER_LEVERAGE;
const near = (a, b) => Math.abs(a - b) <= 1e-8 * Math.max(1, Math.abs(a), Math.abs(b));
const shape = (object, keys) => object && typeof object === "object" && !Array.isArray(object)
  && Reflect.ownKeys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key));
const executable = ticker => ticker && [ticker.bid, ticker.ask].every(positive) && ticker.ask >= ticker.bid;
const exitPrice = (position, ticker) => position.side === "long" ? ticker.bid : ticker.ask;
const grossPnl = (position, price) => direction(position.side) * position.qty * (price - position.entry);

function initialize() {
  return { environment: ENVIRONMENT, risk: "low", cash: STARTING_CASH, peak: STARTING_CASH,
    realized: 0, fees: 0, funding: 0, liquidationShortfall: 0, halt: null, lastEntryBar: null, positions: [], trades: [] };
}
function invalid() {
  throw Object.assign(new Error("Nieprawidłowy zapis rachunku Futures Paper."), { code: "STORE_INVALID" });
}
const POSITION_KEYS = ["symbol", "side", "qty", "entry", "stop", "take", "openedAt", "margin", "entryFee",
  "funding", "fundingCheckedAt", "nextFundingAt", "fundingShortfall"];
const TRADE_KEYS = ["symbol", "side", "qty", "entry", "exit", "openedAt", "closedAt", "fees", "pnl", "grossPnl",
  "funding", "fundingCheckedAt", "nextFundingAt", "settlementReserve", "liquidationShortfall", "reason"];
const validNextFunding = p => p.nextFundingAt === null || (timestamp(p.nextFundingAt) && p.nextFundingAt > p.fundingCheckedAt);
function validPosition(p) {
  const hasTrail = p && Object.hasOwn(p, "takeProfitTrail");
  const keys = [...POSITION_KEYS, ...(p && Object.hasOwn(p, "maxHoldMinutes") ? ["maxHoldMinutes"] : []),
    ...(p && Object.hasOwn(p, "leverage") ? ["leverage"] : []), ...(hasTrail ? ["takeProfitTrail"] : [])];
  return shape(p, keys) && validSavedHold(p) && typeof p.symbol === "string" && USDT_SYMBOL.test(p.symbol) && sideValid(p.side)
    && isLeverage(p.leverage ?? 1)
    && [p.qty, p.entry, p.stop, p.take, p.entryFee].every(positive)
    && [p.margin, p.fundingShortfall].every(nonnegative) && finite(p.funding)
    && (!hasTrail || (p.leverage > 1 && validProtection(p.takeProfitTrail, p.side)
      && p.takeProfitTrail.trailingTakeProfitPct > 0 && p.takeProfitTrail.updatedAt >= p.openedAt))
    && timestamp(p.openedAt) && timestamp(p.fundingCheckedAt) && p.fundingCheckedAt >= p.openedAt && validNextFunding(p)
    && near(p.entryFee, p.entry * p.qty * FEE) && near(p.margin, p.entry * p.qty / (p.leverage ?? 1) + p.funding + p.fundingShortfall)
    && (p.side === "long" ? p.stop < p.entry && p.entry < p.take : p.take < p.entry && p.entry < p.stop);
}
function validTrade(p) {
  return shape(p, [...TRADE_KEYS, ...(p && Object.hasOwn(p, "leverage") ? ["leverage"] : [])])
    && isLeverage(p.leverage ?? 1) && typeof p.symbol === "string" && USDT_SYMBOL.test(p.symbol) && sideValid(p.side)
    && [p.qty, p.entry, p.exit, p.fees].every(positive) && [p.pnl, p.grossPnl, p.funding].every(finite)
    && [p.settlementReserve, p.liquidationShortfall].every(nonnegative)
    && timestamp(p.openedAt) && timestamp(p.closedAt) && p.closedAt >= p.openedAt
    && timestamp(p.fundingCheckedAt) && p.fundingCheckedAt >= p.openedAt && p.fundingCheckedAt <= p.closedAt
    && validNextFunding(p) && (p.fundingCheckedAt < p.closedAt || (p.settlementReserve === 0 && p.nextFundingAt === null))
    && near(p.grossPnl, direction(p.side) * p.qty * (p.exit - p.entry))
    && near(p.fees, p.qty * (p.entry + p.exit) * FEE)
    && near(p.pnl, p.grossPnl - p.fees + p.funding + p.liquidationShortfall)
    && Object.values(EXIT_REASONS).includes(p.reason);
}
function validate(state) {
  if (!shape(state, [...Object.keys(initialize()), ...(state && Object.hasOwn(state, "leverage") ? ["leverage"] : [])])
    || state.environment !== ENVIRONMENT || !isRisk(state.risk) || !isLeverage(state.leverage ?? 1)
    || ![state.cash, state.peak, state.fees, state.liquidationShortfall].every(nonnegative)
    || ![state.realized, state.funding].every(finite) || ![null, "drawdown", "emergency"].includes(state.halt)
    || !(state.lastEntryBar === null || timestamp(state.lastEntryBar))
    || !Array.isArray(state.positions) || state.positions.length > LIMITS.high.maxPositions || !state.positions.every(validPosition)
    || new Set(state.positions.map(item => item.symbol)).size !== state.positions.length
    || !Array.isArray(state.trades) || state.trades.length > HISTORY_LIMIT || !state.trades.every(validTrade)) invalid();
  const collateral = state.positions.reduce((sum, p) => sum + p.margin, 0);
  const reserved = state.trades.reduce((sum, p) => sum + p.settlementReserve, 0);
  if (!near(state.cash + collateral + reserved, STARTING_CASH + state.realized)) invalid();
}
function figures(state, tickers, time = null) {
  let fundingComplete = state.trades.every(p => p.fundingCheckedAt >= p.closedAt);
  const positions = state.positions.map(p => {
    const ticker = tickers?.get(p.symbol), quoted = executable(ticker) && positive(ticker.mark);
    const complete = p.fundingCheckedAt >= (time ?? p.openedAt);
    fundingComplete &&= complete;
    const mark = quoted ? ticker.mark : null, exit = quoted ? exitPrice(p, ticker) : null;
    const unrealized = quoted ? grossPnl(p, mark) : null;
    const closeValue = quoted ? Math.max(0, p.margin + grossPnl(p, exit) - p.qty * exit * FEE) : null;
    // Simplified isolated Paper liquidation: maintenance 0.5% plus estimated closing commission.
    const d = direction(p.side), denominator = p.qty * (MAINTENANCE_RATE + FEE - d);
    const calculated = (p.margin - d * p.qty * p.entry) / denominator;
    const liquidationPrice = calculated > 0 ? calculated : 0;
    const leverage = p.leverage ?? 1;
    const { takeProfitTrail, ...position } = p;
    return { ...position, ...(takeProfitTrail ? protectionView({ side: p.side, protection: takeProfitTrail }) : {}),
      leverage, mark, exit, unrealized, collateral: p.margin, liquidationPrice,
      fundingComplete: complete, closeValue, net: complete && quoted ? closeValue - p.qty * p.entry / leverage - p.entryFee : null };
  });
  const quoted = positions.every(p => p.mark !== null);
  const exposure = quoted ? positions.reduce((sum, p) => sum + p.qty * p.mark, 0) : null;
  const equity = quoted && fundingComplete ? state.cash + positions.reduce((sum, p) => sum + p.closeValue, 0) : null;
  return { positions, exposure, equity, fundingComplete,
    collateral: state.positions.reduce((sum, p) => sum + p.margin, 0),
    settlementReserve: state.trades.reduce((sum, p) => sum + p.settlementReserve, 0),
    drawdownPct: equity === null ? null : state.peak > 0 ? Math.max(0, 100 * (1 - equity / state.peak)) : 0 };
}
function openPosition(state, ticker, view, bar, time, side, instrument, maxHoldMinutes = DEFAULT_HOLD_MINUTES,
  stopLossPct = DEFAULT_PAPER_RULES.stopLossPct, trailingTakeProfitPct = 0) {
  const limit = LIMITS[state.risk];
  const leverage = state.leverage ?? 1;
  if (!validHoldMinutes(maxHoldMinutes) || !validStopLossPct(stopLossPct) || !validTrailingTakeProfitPct(trailingTakeProfitPct)
    || !sideValid(side) || !executable(ticker)
    || !positive(ticker.mark) || !view.fundingComplete || view.equity === null
    || state.halt || state.positions.length >= limit.maxPositions || state.positions.some(p => p.symbol === ticker.symbol)
    || state.lastEntryBar !== null && state.lastEntryBar >= bar
    || !instrument || ![instrument.qtyStep, instrument.minOrderQty, instrument.minNotional].every(positive)) return false;
  const entry = side === "long" ? ticker.ask : ticker.bid;
  const stop = entry * (1 - direction(side) * (stopLossPct / 100));
  const stopExit = stop * (1 - direction(side) * PRICE_BUFFER);
  const fundingAllowance = Math.max(0.0001, Math.abs(ticker.fundingRate ?? 0));
  // Stop must precede the simulated isolated maintenance boundary, even with
  // the existing execution buffer and estimated adverse funding allowance.
  if (entry / leverage + direction(side) * (stopExit - entry) - entry * fundingAllowance
      <= stopExit * (MAINTENANCE_RATE + FEE)) return false;
  const lossPerUnit = Math.abs(entry - stopExit) + (entry + stopExit) * FEE + entry * fundingAllowance;
  const existingRisk = view.positions.reduce((sum, p) => sum + Math.max(0,
    direction(p.side) * p.qty * (p.exit - p.stop * (1 - direction(p.side) * PRICE_BUFFER))) + p.qty * p.stop * FEE, 0);
  const budget = Math.min(view.equity * limit.riskPct / 100,
    view.equity - state.peak * (1 - limit.drawdownPct / 100) - existingRisk);
  const maxExposure = limit.exposurePct / 100;
  const immediateLoss = entry * FEE + Math.abs(entry - exitPrice({ side }, ticker)) + exitPrice({ side }, ticker) * FEE;
  const capacity = maxExposure * view.equity - view.exposure;
  const rawQty = Math.min(budget / lossPerUnit, state.cash / (entry * (1 / leverage + FEE)),
    capacity / (Math.max(entry, ticker.mark) + maxExposure * immediateLoss));
  const qty = Number((Math.floor(rawQty / instrument.qtyStep) * instrument.qtyStep).toPrecision(14));
  if (!positive(qty) || qty < instrument.minOrderQty || qty * entry < Math.max(10, instrument.minNotional)) return false;
  const margin = qty * entry / leverage, entryFee = qty * entry * FEE;
  if (!positive(margin) || margin + entryFee > state.cash) return false;
  const takeProfitTrail = leverage > 1 && trailingTakeProfitPct ? initialProtection(side, entry, time, {
    stopLossPct, trailingTakeProfitPct, trailActivationPct: 0
  }, FEE) : null;
  state.cash -= margin + entryFee;
  state.fees += entryFee;
  state.realized -= entryFee;
  state.lastEntryBar = bar;
  state.positions.push({ symbol: ticker.symbol, side, qty, entry, stop, take: entry * (1 + direction(side) * TAKE_PCT),
    openedAt: time, margin, entryFee, funding: 0, fundingCheckedAt: time,
    ...(leverage === 1 ? {} : { leverage }),
    ...(maxHoldMinutes === DEFAULT_HOLD_MINUTES ? {} : { maxHoldMinutes }),
    ...(takeProfitTrail ? { takeProfitTrail } : {}),
    nextFundingAt: timestamp(ticker.nextFundingAt) && ticker.nextFundingAt > time ? ticker.nextFundingAt : null,
    fundingShortfall: 0 });
  return true;
}
function closePositions(state, tickers, time) {
  let count = 0;
  state.positions = state.positions.filter(p => {
    const ticker = tickers.get(p.symbol);
    if (!executable(ticker) || time < (p.takeProfitTrail?.updatedAt ?? p.openedAt)) return true;
    const exit = exitPrice(p, ticker), d = direction(p.side);
    const quote = { bid: ticker.bid, ask: ticker.ask, time };
    if (p.takeProfitTrail) p.takeProfitTrail = advanceProtection(p.takeProfitTrail, p.side, quote);
    let reason = null;
    if (positive(ticker.mark) && p.margin + grossPnl(p, ticker.mark) <= ticker.mark * p.qty * (MAINTENANCE_RATE + FEE)) reason = EXIT_REASONS.liquidation;
    else if (state.halt === "drawdown") reason = EXIT_REASONS.drawdown;
    else if (d * (exit - p.stop) <= 0) reason = EXIT_REASONS.stop;
    else if (p.takeProfitTrail?.trailActive && stopTriggered(p.takeProfitTrail, p.side, quote)) reason = EXIT_REASONS.trailingTake;
    else if (!p.takeProfitTrail && d * (exit - p.take) >= 0) reason = EXIT_REASONS.take;
    else if (time >= holdDeadline(p)) reason = EXIT_REASONS.time;
    if (!reason) return true;
    const gross = grossPnl(p, exit), exitFee = p.qty * exit * FEE;
    const rawReleased = p.margin + gross - exitFee;
    const shortfall = Math.max(0, -rawReleased), released = Math.max(0, rawReleased);
    if (shortfall > 0) reason = EXIT_REASONS.liquidation;
    const fundingCheckedAt = Math.min(time, p.fundingCheckedAt), pending = fundingCheckedAt < time;
    if (!pending) state.cash += released;
    state.realized += released - p.margin;
    state.fees += exitFee;
    state.liquidationShortfall += shortfall;
    const fees = p.entryFee + exitFee;
    state.trades.unshift({ symbol: p.symbol, side: p.side, qty: p.qty, entry: p.entry, exit, openedAt: p.openedAt,
      closedAt: time, fees, grossPnl: gross, funding: p.funding, fundingCheckedAt, nextFundingAt: pending ? p.nextFundingAt : null,
      ...((p.leverage ?? 1) === 1 ? {} : { leverage: p.leverage }),
      settlementReserve: pending ? released : 0, liquidationShortfall: p.fundingShortfall + shortfall,
      pnl: gross - fees + p.funding + p.fundingShortfall + shortfall, reason });
    count++;
    return false;
  });
  if (state.trades.length > HISTORY_LIMIT) state.trades.length = HISTORY_LIMIT;
  return count;
}
function settleFunding(state, symbol, history, through, reportedNextFundingAt) {
  if (!history || history.complete !== true || !timestamp(through) || history.time < through || !Array.isArray(history.events)
    || !history.events.every(e => timestamp(e.time) && finite(e.rate) && Math.abs(e.rate) <= 1)) return false;
  const rates = new Map();
  for (const event of history.events) {
    if (rates.has(event.time) && rates.get(event.time) !== event.rate) return false;
    rates.set(event.time, event.rate);
  }
  let changed = false;
  const records = [...state.positions.filter(p => p.symbol === symbol),
    ...state.trades.filter(p => p.symbol === symbol && p.fundingCheckedAt < p.closedAt)];
  // A response can arrive after a scheduled settlement but before its rate is published.
  // Keep the previous watermark until the announced event appears in history.
  if (records.some(p => p.nextFundingAt !== null && p.nextFundingAt <= Math.min(through, p.closedAt ?? through)
      && !rates.has(p.nextFundingAt))) return false;
  for (const p of records) {
    const end = Math.min(through, p.closedAt ?? through);
    if (end <= p.fundingCheckedAt) continue;
    let payment = 0;
    for (const [time, rate] of rates) {
      if (time > p.fundingCheckedAt && time <= end) payment += -direction(p.side) * p.qty * p.entry * rate;
    }
    // Funding uses confirmed public rates and simulated entry notional, not unavailable historical settlement marks.
    const closed = Object.hasOwn(p, "closedAt"), balance = closed ? p.settlementReserve : p.margin;
    const shortfall = Math.max(0, -(balance + payment)), applied = payment + shortfall;
    p.funding += payment;
    state.funding += payment;
    state.realized += applied;
    state.liquidationShortfall += shortfall;
    p.fundingCheckedAt = end;
    const knownNext = p.nextFundingAt !== null && p.nextFundingAt > end ? p.nextFundingAt : null;
    const reportedNext = timestamp(reportedNextFundingAt) && reportedNextFundingAt > end ? reportedNextFundingAt : null;
    p.nextFundingAt = end === p.closedAt ? null : (knownNext === null ? reportedNext
      : reportedNext === null ? knownNext : Math.min(knownNext, reportedNext));
    if (closed) {
      p.pnl += applied;
      p.liquidationShortfall += shortfall;
      // Unpayable amounts are separately disclosed; they never consume unrelated collateral.
      p.settlementReserve = Math.max(0, balance + applied);
      if (end === p.closedAt) { state.cash += p.settlementReserve; p.settlementReserve = 0; }
    } else {
      p.margin = Math.max(0, balance + applied);
      p.fundingShortfall += shortfall;
    }
    changed = true;
  }
  return changed;
}

module.exports = { ENVIRONMENT, LIMITS, EXIT_REASONS, FEE, MAINTENANCE_RATE, MAX_PAPER_LEVERAGE, isRisk, isLeverage, initialize, validate,
  figures, openPosition, closePositions, settleFunding };
