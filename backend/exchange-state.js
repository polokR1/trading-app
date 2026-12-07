"use strict";

const { SYMBOL, UID, LINK, ORDER_ID, ORDER_SIDES, SEQUENCE, BAR_MS, fields, isPlain, number, nonnegative, positive,
  timestamp, dayAt, approxEqual, decimal, validConfig, exchangeTrailingCost } = require("./exchange-order-policy");
const { initialProtection, validProtection } = require("./exchange-protection");
const { DEFAULT_HOLD_MINUTES, holdMinutes, validSavedHold } = require("./hold-duration");
const { validScalpMinutes } = require("./scalp-signal");

const TERMINAL = new Set(["Filled", "Cancelled", "Rejected", "PartiallyFilledCanceled", "Deactivated"]);
const OUTSTANDING = new Set(["sending", "acknowledged", "unknown", "awaiting-fills", "New", "PartiallyFilled", "Untriggered", "Triggered"]);
const MAX_ORDERS = 300;
const DAY_COUNT = 32;
const DAY_MS = 86_400_000;
const DIRECTION = ["long", "short"];
const AUTOMATIC_EXITS = new Set(["stop-loss", "trailing-stop", "trailing-take-profit", "time-limit", "daily-loss", "exposure", "funding", "scalp-target"]);
const REASONS = new Set(["signal", "manual", ...AUTOMATIC_EXITS]);
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);

function initialState(environment) {
  return { environment, config: null, position: null, pending: null, orders: [], days: {}, attempts: null, fundingReview: null };
}

function validPositionIndex(item, market, direction) {
  return item.positionIdx === undefined || market === "futures" && item.positionIdx === (direction === "long" ? 1 : 2);
}

function validPending(order, market, statuses = OUTSTANDING) {
  return isPlain(order) && matches(order.uid, UID) && matches(order.linkId, LINK)
    && (order.orderId === null || matches(order.orderId, ORDER_ID)) && matches(order.symbol, SYMBOL) && order.symbol === order.base + "USDT"
    && ["open", "close"].includes(order.kind) && DIRECTION.includes(order.direction) && ORDER_SIDES.includes(order.side)
    && (market === "futures" || order.direction === "long") && order.side === expectedSide(order.kind, order.direction)
    && validPositionIndex(order, market, order.direction)
    && REASONS.has(order.reason) && (order.kind === "open") === (order.reason === "signal")
    && decimal(order.qty) && Number(order.qty) > 0 && decimal(order.price) && Number(order.price) > 0
    && decimal(order.qtyStep) && Number(order.qtyStep) > 0 && decimal(order.priceStep) && Number(order.priceStep) > 0
    && (order.filledQty === undefined || (nonnegative(order.filledQty)
      && (order.filledQty <= Number(order.qty) || approxEqual(order.filledQty, Number(order.qty)))))
    && (order.status !== "awaiting-fills" || (TERMINAL.has(order.terminalStatus) && order.filledQty !== undefined))
    && nonnegative(order.balanceBefore)
    && (order.kind === "open" ? validConfig(order.config, market) : order.config === null)
    && (!Object.hasOwn(order, "scalpMinutes") || validScalpMinutes(order.scalpMinutes))
    && timestamp(order.time) && (market === "futures" ? timestamp(order.fundingDue) : order.fundingDue === null) && statuses.has(order.status);
}

function validPosition(position, market) {
  return isPlain(position) && matches(position.uid, UID) && matches(position.symbol, SYMBOL) && position.symbol === position.base + "USDT"
    && DIRECTION.includes(position.side) && (market === "futures" || position.side === "long")
    && validPositionIndex(position, market, position.side)
    && positive(position.qty) && positive(position.entryPrice) && positive(position.basis) && validSavedHold(position, market)
    && (!Object.hasOwn(position, "scalpMinutes") || validScalpMinutes(position.scalpMinutes))
    && decimal(position.priceStep) && positive(Number(position.priceStep))
    && number(position.entryFee) && nonnegative(position.balanceBefore) && timestamp(position.openedAt)
    && validProtection(position.protection, position.side) && position.protection.updatedAt >= position.openedAt
    && (market === "futures" || (position.protection.trailingTakeProfitPct === undefined && position.exitReason !== "trailing-take-profit"))
    && (position.exitReason === null || AUTOMATIC_EXITS.has(position.exitReason))
    && (market === "futures" ? timestamp(position.fundingDue) && matches(position.seq, SEQUENCE)
      : position.fundingDue === null && position.seq === null);
}

function validHistory(order, market) {
  return validPending(order, market, TERMINAL) && nonnegative(order.filledQty) && (order.filledQty <= Number(order.qty)
    || approxEqual(order.filledQty, Number(order.qty))) && (order.averagePrice === null || positive(order.averagePrice))
    && number(order.feeUsdt) && (order.netPnl === null || number(order.netPnl)) && number(order.funding)
    && nonnegative(order.dustQty) && timestamp(order.settledAt);
}

function validFundingReview(review, market) {
  return isPlain(review) && market === "futures" && matches(review.uid, UID) && matches(review.symbol, SYMBOL)
    && matches(review.linkId, LINK) && timestamp(review.startTime) && timestamp(review.endTime)
    && review.startTime <= review.endTime && timestamp(review.readyAt) && review.readyAt >= review.endTime;
}

function validateState(state, environment, market) {
  const keys = Object.keys(initialState(environment));
  if (!fields(state, keys) || state.environment !== environment || (state.config !== null && !validConfig(state.config, market))
      || (state.position !== null && !validPosition(state.position, market))
      || (state.pending !== null && !validPending(state.pending, market))
      || !Array.isArray(state.orders) || state.orders.length > MAX_ORDERS || !state.orders.every(order => validHistory(order, market))
      || !isPlain(state.days) || Object.entries(state.days).length > 4096
      || !Object.entries(state.days).every(([key, value]) => {
        const [day, uid] = key.split(":");
        return key === day + ":" + uid && matches(uid, UID) && String(dayAt(Number(day))) === day && timestamp(Number(day))
          && fields(value, ["net", "locked"]) && number(value.net) && typeof value.locked === "boolean";
      })
      || (state.attempts !== null && (!fields(state.attempts, ["bar", "symbols"]) || !timestamp(state.attempts.bar)
        || state.attempts.bar % BAR_MS !== 0 || !Array.isArray(state.attempts.symbols)
        || state.attempts.symbols.length > 2000 || !state.attempts.symbols.every(symbol => SYMBOL.test(symbol))))
      || (state.fundingReview !== null && !validFundingReview(state.fundingReview, market))) {
    throw Object.assign(new Error("Zapis automatu Bybit jest nieprawidłowy."), { code: "STORE_INVALID" });
  }
  const { pending, position, fundingReview, orders } = state;
  if (!environment.startsWith("exchange-demo-") && [pending, position, ...orders].some(item => item &&
    (Object.hasOwn(item, "scalpMinutes") || item.reason === "scalp-target" || item.exitReason === "scalp-target"))) {
    throw Object.assign(new Error("Scalping jest dostępny wyłącznie w Bybit Demo."), { code: "STORE_INVALID" });
  }
  if ((pending?.kind === "open" && position) || (pending?.kind === "close"
      && (!position || pending.uid !== position.uid || pending.symbol !== position.symbol || pending.direction !== position.side
        || (pending.positionIdx ?? 0) !== (position.positionIdx ?? 0)))
      || (fundingReview && (position || pending || !orders.some(order => order.linkId === fundingReview.linkId)))
      || new Set(orders.map(order => order.linkId)).size !== orders.length
      || (pending && orders.some(order => order.linkId === pending.linkId))) {
    throw Object.assign(new Error("Stan pozycji i zleceń Bybit jest niespójny."), { code: "STORE_INVALID" });
  }
}

function expectedSide(kind, direction) {
  return (kind === "open") === (direction === "long") ? "Buy" : "Sell";
}

function dayKey(time, uid) {
  return dayAt(time) + ":" + uid;
}

function addDay(days, time, uid, delta = 0, lock = false) {
  const day = dayAt(time);
  const key = dayKey(time, uid);
  const current = days[key] ?? { net: 0, locked: false };
  const next = { ...days, [key]: { net: current.net + delta, locked: current.locked || lock } };
  const cutoff = Math.max(day, ...Object.keys(days).map(item => Number(item.split(":")[0]))) - (DAY_COUNT - 1) * DAY_MS;
  return Object.fromEntries(Object.entries(next).filter(([item]) => Number(item.split(":")[0]) >= cutoff));
}

function bookFill(order, remote, now) {
  const qty = Number(order.qty), limit = Number(order.price);
  if (!matches(remote.orderId, ORDER_ID) || (order.orderId && remote.orderId !== order.orderId)
      || !nonnegative(remote.filledQty) || (remote.filledQty > qty && !approxEqual(remote.filledQty, qty))
      || !Array.isArray(remote.fills) || remote.fills.length > 2000) return null;
  const rollup = { qty: 0, value: 0, baseFee: 0, quoteFee: 0, feeUsdt: 0, time: 0, seq: null };
  const ids = new Set();
  for (const fill of remote.fills) {
    if (typeof fill.id !== "string" || !fill.id.length || ids.has(fill.id) || !positive(fill.qty) || !positive(fill.price)
        || !number(fill.fee) || !timestamp(fill.time) || fill.time < order.time - 30_000 || fill.time > now + 30_000
        || (!approxEqual(fill.price, limit) && (order.side === "Buy" ? fill.price > limit : fill.price < limit))) return null;
    ids.add(fill.id);
    const inBase = fill.feeCurrency === order.base;
    if (!(inBase || fill.feeCurrency === "USDT") || (inBase && order.fundingDue !== null)) return null;
    if (order.fundingDue !== null) {
      if (!matches(fill.seq, SEQUENCE)) return null;
      if (rollup.seq === null || BigInt(fill.seq) > BigInt(rollup.seq)) rollup.seq = fill.seq;
    }
    const value = fill.qty * fill.price;
    const fee = inBase ? fill.fee * fill.price : fill.fee;
    if (!positive(value) || !number(fee) || Math.abs(fee) >= value) return null;
    rollup.qty += fill.qty;
    rollup.value += value;
    rollup.baseFee += inBase ? fill.fee : 0;
    rollup.quoteFee += inBase ? 0 : fee;
    rollup.feeUsdt += fee;
    rollup.time = Math.max(rollup.time, fill.time);
  }
  return approxEqual(rollup.qty, remote.filledQty)
    && (remote.status !== "Filled" || approxEqual(rollup.qty, qty)) ? rollup : null;
}

function settleOrder(state, remote, now) {
  const order = state.pending;
  const fill = bookFill(order, remote, now);
  if (!fill) return null;
  const summary = { ...order, orderId: remote.orderId, status: remote.status, settledAt: fill.time || now,
    filledQty: fill.qty, averagePrice: fill.qty ? fill.value / fill.qty : null, feeUsdt: fill.feeUsdt,
    netPnl: null, funding: 0, dustQty: 0 };
  const next = { ...state, pending: null, orders: [summary, ...state.orders].slice(0, MAX_ORDERS) };
  if (!fill.qty) return next;
  if (order.kind === "open") {
    const qty = fill.qty - fill.baseFee;
    if (!positive(qty)) return null;
    const maxHoldMinutes = holdMinutes(order.config);
    next.position = { uid: order.uid, symbol: order.symbol, base: order.base, side: order.direction, qty,
      entryPrice: summary.averagePrice, basis: fill.value, entryFee: fill.quoteFee, balanceBefore: order.balanceBefore,
      openedAt: fill.time, fundingDue: order.fundingDue, priceStep: order.priceStep, seq: fill.seq,
      ...(order.positionIdx === undefined ? {} : { positionIdx: order.positionIdx }),
      ...(maxHoldMinutes === DEFAULT_HOLD_MINUTES ? {} : { maxHoldMinutes }),
      ...(order.scalpMinutes === undefined ? {} : { scalpMinutes: order.scalpMinutes }),
      protection: initialProtection(order.direction, summary.averagePrice, fill.time, order.config,
        order.config.trailingTakeProfitPct ? exchangeTrailingCost(order.config) : 0), exitReason: null };
    return next;
  }
  const position = state.position;
  if (fill.seq !== null && BigInt(fill.seq) <= BigInt(position.seq)) return null;
  const consumed = fill.qty + fill.baseFee;
  const remaining = position.qty - consumed;
  if (!positive(consumed) || (remaining < 0 && !approxEqual(consumed, position.qty))) return null;
  const settled = approxEqual(consumed, position.qty);
  const dust = !settled && position.fundingDue === null && remaining < Number(order.qtyStep);
  const fraction = settled || dust ? 1 : consumed / position.qty;
  const basis = position.basis * fraction, entryFee = position.entryFee * fraction;
  const direction = position.side === "long" ? 1 : -1;
  summary.dustQty = dust ? remaining : 0;
  summary.netPnl = direction * (fill.value - basis) - entryFee - fill.quoteFee;
  next.days = addDay(state.days, summary.settledAt, order.uid, summary.netPnl);
  next.position = settled || dust ? null : { ...position, qty: remaining,
    basis: position.basis - basis, entryFee: position.entryFee - entryFee, seq: fill.seq };
  if (!next.position && position.fundingDue !== null && summary.settledAt >= position.fundingDue) {
    next.fundingReview = { uid: order.uid, symbol: order.symbol, linkId: order.linkId,
      startTime: position.openedAt, endTime: summary.settledAt, readyAt: summary.settledAt + 120_000 };
  }
  return next;
}

function retainSpotDust(state, now) {
  const { position } = state;
  const orderIndex = state.orders.findIndex(order => order.uid === position.uid && order.symbol === position.symbol
    && order.settledAt >= position.openedAt && order.filledQty > 0);
  if (orderIndex < 0) return null;
  const delta = -position.basis - position.entryFee;
  const orders = state.orders.map((order, index) => index === orderIndex
    ? { ...order, dustQty: order.dustQty + position.qty, netPnl: (order.netPnl ?? 0) + delta } : order);
  return { ...state, position: null, orders, days: addDay(state.days, now, position.uid, delta) };
}

function settleFunding(state, entries) {
  const review = state.fundingReview;
  let days = state.days;
  let paid = 0;
  const ids = new Set();
  if (!Array.isArray(entries) || entries.length > 1000) return null;
  for (const { id, time, amount } of entries) {
    if (typeof id !== "string" || !id.length || ids.has(id) || !timestamp(time) || !number(amount)
        || time < review.startTime || time > review.endTime) return null;
    ids.add(id);
    days = addDay(days, time, review.uid, amount);
    paid += amount;
  }
  const orders = state.orders.map(order => order.linkId === review.linkId
    ? { ...order, netPnl: order.netPnl + paid, funding: paid } : order);
  return { ...state, days, orders, fundingReview: null };
}

module.exports = { TERMINAL, OUTSTANDING, initialState, validateState, expectedSide, dayAt, dayKey, addDay, settleOrder,
  retainSpotDust, settleFunding };
