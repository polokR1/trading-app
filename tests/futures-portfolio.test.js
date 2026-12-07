"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { initialize, validate, figures, openPosition, closePositions, settleFunding } = require("../backend/futures-portfolio");
const TIME = 1_800_000_000_000;
const quote = (bid = 99.98, ask = 100, mark = (bid + ask) / 2) => ({ symbol: "BTCUSDT", bid, ask, mark,
  price: mark, turnover: 20_000_000, fundingRate: 0.0001, nextFundingAt: TIME + 28_800_000 });
const instrument = { symbol: "BTCUSDT", base: "BTC", quote: "USDT", settle: "USDT", fundingIntervalMinutes: 480,
  tickSize: 0.01, minOrderQty: 0.001, qtyStep: 0.001, minNotional: 5 };
function opened(side = "long") {
  const state = initialize();
  assert.equal(openPosition(state, quote(), figures(state), 1_799_999_100_000, TIME, side, instrument), true);
  validate(state);
  return state;
}
test("variable Paper leverage reserves only isolated margin without multiplying nominal exposure", () => {
  for (const side of ["long", "short"]) {
    const unlevered = opened(side), state = { ...initialize(), leverage: 5 };
    assert.equal(openPosition(state, quote(), figures(state), TIME - 900000, TIME, side, instrument), true);
    const p = state.positions[0];
    assert.equal(p.leverage, 5);
    assert.equal(p.qty, unlevered.positions[0].qty);
    assert.ok(Math.abs(p.margin - p.entry * p.qty / 5) < 1e-9);
    validate(state);
    const closeQuote = side === "long" ? quote(105, 105.02, 105) : quote(94.98, 95, 95);
    settleFunding(state, p.symbol, { time: TIME + 9000, complete: true, events: [] }, TIME + 9000);
    assert.equal(closePositions(state, new Map([[p.symbol, closeQuote]]), TIME + 9000), 1);
    assert.equal(state.trades[0].leverage, 5);
    validate(state);
  }
});
test("Futures Paper persists the best executable quote and exits leveraged longs and shorts on retracement", () => {
  for (const side of ["long", "short"]) {
    const state = { ...initialize(), leverage: 5 };
    const open = percentage => openPosition(state, quote(100, 100), figures(state), TIME - 900000, TIME,
      side, instrument, 2880, 2, percentage);
    assert.equal(open(0.29), false);
    assert.equal(open(3.01), false);
    assert.equal(open(1), true);
    const sign = side === "long" ? 1 : -1;
    const quotes = factor => new Map([["BTCUSDT", quote(100 + factor * sign, 100 + factor * sign)]]);
    assert.equal(closePositions(state, quotes(0.5), TIME + 1000), 0);
    assert.equal(figures(state).positions[0].trailActive, false);
    assert.equal(closePositions(state, quotes(5), TIME + 2000), 0, "fixed take profit gives way to trailing");
    const before = figures(state).positions[0];
    assert.equal(before.trailingTakeProfitPct, 1);
    assert.equal(before.trailActive, true);
    assert.ok(sign * (before.trailingTakeProfitPrice - 100) > 0);
    const saved = structuredClone(state);
    validate(saved);
    assert.equal(closePositions(saved, quotes(3.1), TIME + 1000), 0, "stale quote cannot trigger a persisted trail");
    assert.equal(closePositions(saved, quotes(4.5), TIME + 3000), 0);
    assert.equal(figures(saved).positions[0].trailingTakeProfitPrice, before.trailingTakeProfitPrice);
    assert.equal(closePositions(saved, quotes(3.5), TIME + 4000), 1);
    assert.equal(saved.trades[0].reason, "Kroczący take profit");
    assert.ok(saved.trades[0].pnl > 0);
    validate(saved);
  }
});
test("reserves isolated 1x collateral and closes either direction at executable quotes with both fees", () => {
  for (const side of ["long", "short"]) {
    const state = opened(side);
    const p = structuredClone(state.positions[0]);
    assert.equal(p.entry, side === "long" ? 100 : 99.98);
    assert.equal(p.margin, p.entry * p.qty);
    assert.ok(Math.abs(state.cash + p.margin - (10000 - p.entry * p.qty * 0.0006)) < 1e-8);
    const closeQuote = side === "long" ? quote(105, 105.02, 105) : quote(94.98, 95, 95);
    settleFunding(state, p.symbol, { time: TIME + 9000, events: [], complete: true }, TIME + 9000);
    assert.equal(closePositions(state, new Map([[p.symbol, closeQuote]]), TIME + 9000), 1);
    const trade = state.trades[0];
    const gross = (side === "long" ? 105 - p.entry : p.entry - 95) * p.qty;
    const fees = (p.entry + trade.exit) * p.qty * 0.0006;
    assert.ok(Math.abs(trade.pnl - (gross - fees)) < 1e-8);
    assert.ok(Math.abs(state.cash - (10000 + trade.pnl)) < 1e-8);
    validate(state);
  }
});
test("positive funding is paid by longs and received by shorts once per confirmed timestamp", () => {
  for (const [side, sign] of [["long", -1], ["short", 1]]) {
    const state = opened(side), p = state.positions[0];
    const event = { time: TIME + 1000, rate: 0.001 };
    const history = { time: TIME + 2000, events: [event], complete: true };
    settleFunding(state, p.symbol, history, TIME + 2000);
    const payment = sign * p.qty * p.entry * 0.001;
    assert.ok(Math.abs(state.funding - payment) < 1e-9);
    const after = structuredClone(state);
    settleFunding(state, p.symbol, history, TIME + 2000);
    assert.deepEqual(state, after);
    validate(state);
  }
});
test("extreme short price gaps liquidate only isolated collateral and record contractual shortfall", () => {
  const state = opened("short"), p = structuredClone(state.positions[0]);
  settleFunding(state, p.symbol, { time: TIME + 9000, events: [], complete: true }, TIME + 9000);
  const before = state.cash;
  closePositions(state, new Map([[p.symbol, quote(9999, 10000, 10000)]]), TIME + 9000);
  assert.equal(state.positions.length, 0);
  assert.equal(state.cash, before);
  assert.ok(state.liquidationShortfall > p.margin);
  assert.equal(state.trades[0].reason, "Likwidacja izolowana (symulacja)");
  assert.ok(Math.abs(state.realized + p.margin + p.entryFee) < 1e-8);
  validate(state);
});
test("missing funding still permits a protective exit with collateral reserved until reconciliation", () => {
  const state = opened(), p = structuredClone(state.positions[0]);
  closePositions(state, new Map([[p.symbol, quote(95, 95.02, 95)]]), TIME + 9000);
  assert.equal(state.positions.length, 0);
  assert.ok(state.trades[0].settlementReserve > 0);
  assert.equal(figures(state).equity, null);
  validate(state);
  settleFunding(state, p.symbol, { time: TIME + 10000,
    events: [{ time: TIME + 1000, rate: 0.001 }], complete: true }, TIME + 9000);
  assert.equal(state.trades[0].settlementReserve, 0);
  assert.ok(Math.abs(state.funding + p.entry * p.qty * 0.001) < 1e-8);
  assert.ok(Math.abs(figures(state).equity - state.cash) < 1e-8);
  validate(state);
});
test("unquoted positions make whole-account valuation incomplete and never invent an exit", () => {
  const state = opened("short");
  assert.equal(figures(state, new Map()).equity, null);
  assert.equal(closePositions(state, new Map(), TIME + 7200000), 0);
  assert.equal(state.positions.length, 1);
  assert.throws(() => validate({ ...state, cash: state.cash + 1 }), { code: "STORE_INVALID" });
});
test("unpayable funding is disclosed separately and cannot create account debt", () => {
  const state = opened(), p = structuredClone(state.positions[0]);
  settleFunding(state, p.symbol, { time: TIME + 3000, complete: true,
    events: [{ time: TIME + 1000, rate: 0.75 }, { time: TIME + 2000, rate: 0.75 }] }, TIME + 3000);
  assert.equal(state.positions[0].margin, 0);
  assert.ok(Math.abs(state.funding + p.margin * 1.5) < 1e-8);
  assert.ok(Math.abs(state.liquidationShortfall - p.margin * 0.5) < 1e-8);
  validate(state);
  closePositions(state, new Map([[p.symbol, quote()]]), TIME + 3000);
  validate(state);
});
test("protective executable quotes still close when mark price is unavailable", () => {
  const state = opened();
  assert.equal(closePositions(state, new Map([["BTCUSDT", quote(95, 95.02, null)]]), TIME + 1000), 1);
  assert.equal(state.trades[0].exit, 95);
  assert.equal(state.trades[0].reason, "Stop loss");
  validate(state);
});
test("one-hour expiry and 250-trade history keep cash and realized ledger consistent", () => {
  const state = initialize();
  for (let index = 0; index < 260; index++) {
    const at = TIME + index * 4000000;
    const tick = { ...quote(), nextFundingAt: at + 28_800_000 };
    const side = index % 2 ? "short" : "long";
    assert.equal(openPosition(state, tick, figures(state), at - 900000, at, side, instrument), true);
    settleFunding(state, "BTCUSDT", { time: at + 3600000, events: [], complete: true }, at + 3600000);
    const exit = side === "long" ? quote(101, 101.02) : quote(98.98, 99);
    assert.equal(closePositions(state, new Map([["BTCUSDT", exit]]), at + 3600000), 1);
    assert.equal(state.trades[0].reason, "Limit czasu");
    validate(state);
  }
  assert.equal(state.trades.length, 250);
  assert.ok(Math.abs(state.cash - 10000 - state.realized) < 1e-8);
});
