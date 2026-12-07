"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { FuturesPaper } = require("../backend/futures-paper");
const BAR = 900000, FIRST = Date.parse("2026-11-24T10:07:00Z");
function fixture(t, side = "long", realModel = false, scanSettings) {
  const directory = mkdtempSync(path.join(tmpdir(), "poloqp-futures-"));
  let at = FIRST, monotonic = 0, bid = 99.98, ask = 100, mark = 99.99;
  let events = [], fundingFailure = false, fundingComplete = true, missing = false, ready = true, stale = 0;
  let scheduledFundingAt = null;
  let delayed = null, newsFail = false;
  let quoteFailure = false, quoteReads = 0;
  const logs = [];
  const bybit = {
    async linearTickers() {
      quoteReads++;
      if (quoteFailure) throw Object.assign(new Error("connection unavailable"), { code: "BYBIT_UNAVAILABLE" });
      return delayed ?? { time: at - stale, tickers: missing ? [] : [{ symbol: "BTCUSDT",
      price: mark, bid, ask, mark, fundingRate: 0.0001,
      nextFundingAt: scheduledFundingAt !== null && at < scheduledFundingAt ? scheduledFundingAt : at + 100000, turnover: 20000000 }] }; },
    async linearInstruments() { return { time: at, instruments: [{ symbol: "BTCUSDT", base: "BTC", quote: "USDT",
      settle: "USDT", fundingIntervalMinutes: 480, tickSize: 0.01, minOrderQty: 0.001, qtyStep: 0.001, minNotional: 5 }] }; },
    async linearCandles() {
      const lastTime = Math.floor(at / BAR) * BAR - BAR;
      if (!realModel) return { time: at, candles: [{ time: lastTime, close: 100 }] };
      const movement = side === "long" ? 1.003 : 0.997;
      return { time: at, candles: Array.from({ length: 360 }, (_, index) => {
        const open = 100 / movement ** (360 - index), close = open * movement;
        return { time: lastTime - (359 - index) * BAR, open, close,
          high: Math.max(open, close), low: Math.min(open, close), turnover: 1000000 };
      }) };
    },
    async spotNews() { if (newsFail) throw new Error("private token must never appear"); return { time: at, news: [] }; },
    async linearFundingHistory(symbol, { startTime, endTime }) {
      assert.equal(symbol, "BTCUSDT");
      assert.ok(endTime >= startTime && endTime - startTime <= 604800000);
      if (fundingFailure) throw Object.assign(new Error("private token must never appear"), { code: "BYBIT_UNAVAILABLE" });
      return { time: at, events: events.filter(e => e.time >= startTime && e.time <= endTime), complete: fundingComplete };
    }
  };
  const create = () => new FuturesPaper(directory, { bybit: () => bybit, now: () => at,
    monotonicNow: () => monotonic, log: (event, details) => logs.push({ event, details }), scanSettings,
    analyze: realModel ? undefined : (_candles, { costPct }) => Object.fromEntries(["long", "short"].map(s => [s, { side: s,
      grossPct: s === side ? 1 : -1, netPct: s === side ? 1 - costPct : -1 - costPct,
      validationTrades: s === side ? 6 : 0, validationNetPct: s === side ? 0.3 : null, ready: ready && s === side }])) });
  let auto = create();
  t.after(() => { auto.close(); rmSync(directory, { recursive: true, force: true }); });
  return { get auto() { return auto; }, logs, now: () => at,
    restart() { auto.close(); auto = create(); }, price(b, a = b + 0.02, m = (b + a) / 2) { bid = b; ask = a; mark = m; },
    missing(value = true) { missing = value; }, fundingFail(value = true) { fundingFailure = value; },
    events(value) { events = value; }, complete(value) { fundingComplete = value; },
    scheduleFunding(time) { scheduledFundingAt = time; },
    stale(value) { stale = value; }, newsFail(value = true) { newsFail = value; },
    failQuotes(value) { quoteFailure = value; }, quoteReads() { return quoteReads; },
    ready(value) { ready = value; }, delay(value) { delayed = value; },
    async cycle(ms = 0) { at += ms; monotonic += ms;
      for (let index = 0; index < 8; index++) { auto.tick(); await new Promise(resolve => setImmediate(resolve)); }
      return auto.snapshot(); }
  };
}
test("Futures Paper restores a leveraged trailing take profit before the next protective exit", async t => {
  const f = fixture(t, "long", false, () => ({ minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize: 8, paperFuturesHoldMinutes: 2880, trailingTakeProfitPct: 0.3 }));
  f.auto.configureLeverage(5);
  f.auto.start();
  const opened = await f.cycle();
  assert.equal(opened.positions[0].maxHoldMinutes, 2880);
  assert.equal(opened.positions[0].trailingTakeProfitPct, 0.3);
  assert.equal(opened.positions[0].trailActive, false);
  f.price(104.5);
  const armed = await f.cycle(8_000);
  assert.equal(armed.positions[0].trailActive, true);
  const floor = armed.positions[0].trailingTakeProfitPrice;
  f.restart();
  assert.equal(f.auto.snapshot().positions[0].trailingTakeProfitPrice, floor);
  f.auto.start();
  f.price(floor - 0.01);
  const closed = await f.cycle(8_000);
  assert.equal(closed.positions.length, 0);
  assert.equal(closed.trades[0].reason, "Kroczący take profit");
});
test("Paper Futures backs off repeated unavailable quote reads and restores the normal interval after recovery", async t => {
  const f = fixture(t);
  f.failQuotes(true);
  f.auto.start();
  await f.cycle();
  await f.cycle(8_000);
  assert.equal(f.quoteReads(), 2);
  await f.cycle(8_000);
  assert.equal(f.quoteReads(), 2);
  await f.cycle(8_000);
  assert.equal(f.quoteReads(), 3);
  f.failQuotes(false);
  await f.cycle(15_000);
  assert.equal(f.quoteReads(), 3);
  await f.cycle(17_000);
  assert.equal(f.quoteReads(), 4);
  assert.equal(f.auto.snapshot().positions.length, 1);
  await f.cycle(8_000);
  assert.equal(f.quoteReads(), 5);
});
test("independent Futures account opens both directions with isolated collateral and persists without autostart", async t => {
  for (const side of ["long", "short"]) {
    const f = fixture(t, side);
    assert.equal(f.auto.snapshot().cash, 10000);
    f.auto.start();
    const opened = await f.cycle();
    assert.equal(opened.environment, "paper-futures");
    assert.equal(opened.positions.length, 1);
    assert.equal(opened.positions[0].side, side);
    assert.equal(opened.leverage, 1);
    assert.equal(opened.fundingComplete, true);
    f.restart();
    assert.equal(f.auto.snapshot().running, false);
    assert.equal(f.auto.snapshot().positions[0].qty, opened.positions[0].qty);
    f.auto.start();
    f.price(side === "long" ? 105 : 94.98, side === "long" ? 105.02 : 95);
    const closed = await f.cycle(9000);
    assert.equal(closed.positions.length, 0);
    assert.equal(closed.trades.length, 1);
    assert.equal(closed.trades[0].side, side);
    assert.ok(Math.abs(closed.cash - (10000 + closed.realized)) < 1e-8);
    assert.ok(closed.trades[0].pnl > 0);
    assert.ok(f.logs.some(e => e.event === "trade-open"));
    assert.ok(f.logs.some(e => e.event === "trade-close"));
  }
});
test("Paper leverage is durable, bounded and cannot change while running or exposed", async t => {
  const f = fixture(t);
  assert.equal(f.auto.configureLeverage(5).leverage, 5);
  assert.throws(() => f.auto.configureLeverage(11), { code: "VALIDATION_ERROR" });
  f.restart(); assert.equal(f.auto.snapshot().leverage, 5);
  f.auto.start();
  assert.throws(() => f.auto.configureLeverage(1), { code: "VALIDATION_ERROR" });
  assert.equal((await f.cycle()).positions[0].leverage, 5);
  f.auto.stop();
  assert.throws(() => f.auto.configureLeverage(1), { code: "VALIDATION_ERROR" });
});
test("funding settles once, survives restart and uses confirmed rate with directional sign", async t => {
  const f = fixture(t, "short");
  f.auto.start();
  const opened = await f.cycle(), p = opened.positions[0];
  f.events([{ time: f.now() + 1000, rate: 0.001 }]);
  const funded = await f.cycle(9000);
  assert.ok(Math.abs(funded.funding - p.qty * p.entry * 0.001) < 1e-8);
  f.restart();
  f.auto.start();
  const restored = await f.cycle(9000);
  assert.equal(restored.funding, funded.funding);
  assert.equal(restored.positions.length, 1);
});
test("failed/incomplete funding blocks entries and valuation while protective stops still execute and reconcile", async t => {
  const f = fixture(t);
  f.auto.start();
  await f.cycle();
  f.fundingFail();
  f.price(95);
  const pending = await f.cycle(9000);
  assert.equal(pending.positions.length, 0);
  assert.equal(pending.trades.length, 1);
  assert.equal(pending.fundingComplete, false);
  assert.equal(pending.equity, null);
  assert.equal(pending.status, "waiting");
  assert.ok(pending.settlementReserve > 0);
  assert.ok(!JSON.stringify(f.logs).includes("private token"));
  f.restart(); f.auto.start(); f.fundingFail(false);
  const reconciled = await f.cycle(61000);
  assert.equal(reconciled.fundingComplete, true);
  assert.equal(reconciled.settlementReserve, 0);
  assert.ok(Math.abs(reconciled.cash - 10000 - reconciled.realized) < 1e-8);
});
test("missing position quote, absent news, stale quote and model failure never create synthetic trades", async t => {
  const f = fixture(t);
  f.newsFail(); f.auto.start();
  assert.equal((await f.cycle()).positions.length, 0);
  f.newsFail(false);
  assert.equal((await f.cycle(61000)).positions.length, 1);
  f.missing();
  const missing = await f.cycle(9000);
  assert.equal(missing.equity, null);
  assert.equal(missing.trades.length, 0);
  assert.equal(missing.status, "waiting");
});
test("only one entry per closed candle and no late callback after stop", async t => {
  const f = fixture(t);
  f.auto.configure("high"); f.auto.start(); await f.cycle();
  f.price(105);
  const closed = await f.cycle(9000);
  assert.equal(closed.trades.length, 1);
  f.price(99.98, 100);
  assert.equal((await f.cycle(9000)).positions.length, 0);
  f.auto.stop();
  let release;
  f.delay(new Promise(resolve => { release = resolve; }));
  f.auto.start(); await f.cycle(); f.auto.stop();
  release({ time: f.now(), tickers: [] });
  const stopped = await f.cycle();
  assert.equal(stopped.running, false);
  assert.equal(stopped.market.time, null);
});
test("funding gaps beyond the supported window remain explicit and cannot be guessed as zero", async t => {
  const f = fixture(t);
  f.auto.start(); await f.cycle(); f.restart(); f.auto.start();
  const after = await f.cycle(8 * 86400000);
  assert.equal(after.fundingComplete, false);
  assert.equal(after.equity, null);
  assert.equal(after.status, "waiting");
  assert.match(after.message, /7 dni/);
});
test("real closed-candle model drives both directional scans through collateral accounting", async t => {
  for (const side of ["long", "short"]) {
    const f = fixture(t, side, true);
    f.auto.start();
    const state = await f.cycle();
    assert.equal(state.positions.length, 1);
    assert.equal(state.positions[0].side, side);
    assert.ok(state.candidates.find(c => c.side === side).validationTrades >= 5);
    assert.equal(state.candidates.find(c => c.side !== side).eligible, false);
    assert.ok(state.positions[0].qty * state.positions[0].mark <= state.equity * 0.15);
    assert.equal(Object.hasOwn(state, "dailyGoal"), false);
  }
});
test("incomplete history preserves unknown funding until a complete confirmed response", async t => {
  const f = fixture(t);
  f.auto.start(); await f.cycle();
  f.complete(false);
  f.events([{ time: f.now() + 1000, rate: 0.001 }]);
  const incomplete = await f.cycle(9000);
  assert.equal(incomplete.fundingComplete, false);
  assert.equal(incomplete.equity, null);
  assert.equal(incomplete.positions[0].funding, 0);
  assert.equal(incomplete.candidates.filter(c => c.eligible).length, 1);
  f.complete(true);
  const confirmed = await f.cycle(61000);
  assert.equal(confirmed.fundingComplete, true);
  assert.ok(confirmed.funding < 0);
});
test("stale quotes and insufficient fitted evidence block opening", async t => {
  const f = fixture(t);
  f.stale(120000); f.auto.start();
  const stale = await f.cycle();
  assert.equal(stale.market.time, null);
  assert.equal(stale.positions.length, 0);
  f.stale(0); f.ready(false);
  const noEdge = await f.cycle(9000);
  assert.equal(noEdge.market.analyzed, 1);
  assert.equal(noEdge.positions.length, 0);
});
test("timed out quote releases its slot and ignores the late callback", async t => {
  const f = fixture(t);
  let release;
  f.delay(new Promise(resolve => { release = resolve; }));
  f.auto.start(); await f.cycle();
  f.delay(null);
  const recovered = await f.cycle(21000);
  assert.equal(recovered.positions.length, 1);
  const time = recovered.market.time;
  release({ time: time - 20000, tickers: [] });
  const after = await f.cycle();
  assert.equal(after.positions.length, 1);
  assert.equal(after.market.time, time);
  assert.ok(f.logs.some(e => e.details.errorCode === "FUTURES_REQUEST_TIMEOUT"));
});
test("a published funding time remains pending until the delayed rate is available, including across a restart", async t => {
  const f = fixture(t, "short");
  const scheduled = f.now() + 1000;
  f.scheduleFunding(scheduled);
  f.auto.start();
  const opened = await f.cycle(), position = opened.positions[0];
  assert.ok(position);
  f.restart(); f.auto.start();
  f.ready(false);
  const waiting = await f.cycle(9000);
  assert.equal(waiting.fundingComplete, false);
  assert.equal(waiting.equity, null);
  assert.equal(waiting.funding, 0);
  f.events([{ time: scheduled, rate: 0.001 }]);
  const settled = await f.cycle(61000);
  assert.equal(settled.fundingComplete, true);
  assert.ok(Math.abs(settled.funding - position.entry * position.qty * 0.001) < 1e-8);
  assert.equal((await f.cycle(9000)).funding, settled.funding);
});
test("drawdown survives reopening and ordinary Start until a separate confirmed risk session", async t => {
  const f = fixture(t);
  f.auto.start(); await f.cycle();
  f.price(60);
  const breached = await f.cycle(9000);
  assert.equal(breached.status, "halted");
  assert.equal(breached.running, false);
  assert.equal(breached.positions.length, 0);
  assert.equal(breached.trades[0].exit, 60);
  assert.ok(breached.drawdownPct > 3);
  f.restart();
  assert.equal(f.auto.snapshot().status, "halted");
  const saved = structuredClone(f.auto.state);
  const revision = f.auto.snapshot().revision;
  const blocked = f.auto.start();
  assert.equal(blocked.running, false);
  assert.equal(blocked.halt, "drawdown");
  assert.equal(blocked.canStartNewRiskSession, true);
  assert.equal(blocked.revision, revision);
  assert.deepEqual(f.auto.state, saved);
  for (const confirmed of [undefined, false, "true", 1]) {
    assert.throws(() => f.auto.newRiskSession(confirmed), { code: "VALIDATION_ERROR" });
    assert.deepEqual(f.auto.state, saved);
  }
  const resumed = f.auto.newRiskSession(true);
  assert.equal(resumed.running, true);
  assert.equal(resumed.halt, null);
  assert.equal(resumed.canStartNewRiskSession, false);
  assert.equal(f.auto.state.peak, saved.cash);
  assert.equal(f.auto.state.realized, saved.realized);
  assert.equal((await f.cycle(9000)).drawdownPct, 0);
});

test("a new Futures risk session refuses active holdings and unsettled funding without changing the ledger", async t => {
  const f = fixture(t);
  assert.throws(() => f.auto.newRiskSession(true), { code: "VALIDATION_ERROR" });
  f.auto.start();
  await f.cycle();
  const open = structuredClone(f.auto.state);
  assert.throws(() => f.auto.newRiskSession(true), { code: "VALIDATION_ERROR" });
  assert.deepEqual(f.auto.state, open);
  f.auto.commit({ ...f.auto.state, halt: "drawdown" }, "risk-limit");
  f.fundingFail();
  const pending = await f.cycle(9000);
  assert.equal(pending.positions.length, 0);
  assert.equal(pending.fundingComplete, false);
  f.auto.stop();
  const saved = structuredClone(f.auto.state);
  assert.throws(() => f.auto.newRiskSession(true), { code: "VALIDATION_ERROR" });
  assert.deepEqual(f.auto.state, saved);
  assert.equal(f.auto.snapshot().canStartNewRiskSession, false);
  assert.equal(f.auto.start().running, true, "ordinary Start still allows protective funding reconciliation");
  assert.equal(f.auto.state.halt, "drawdown");
  assert.equal(f.auto.state.peak, saved.peak);
  f.fundingFail(false);
  const settled = await f.cycle(61000);
  assert.equal(settled.running, false);
  assert.equal(settled.halt, "drawdown");
  assert.equal(settled.canStartNewRiskSession, true);
});

test("a short restored after three offline days closes at the available ask and keeps its resulting drawdown halt", async t => {
  const f = fixture(t, "short");
  f.auto.start();
  const opened = await f.cycle();
  const position = opened.positions[0];
  f.events([{ time: position.nextFundingAt, rate: 0 }]);
  f.restart();
  assert.equal((await f.cycle(3 * 86400000)).positions.length, 1);
  assert.equal(f.auto.snapshot().running, false);
  f.price(129.98, 130, 129.99);
  f.auto.start();
  const recovered = await f.cycle();
  assert.equal(recovered.positions.length, 0);
  assert.equal(recovered.trades[0].exit, 130);
  assert.equal(recovered.trades[0].closedAt, f.now());
  assert.equal(recovered.trades[0].openedAt, position.openedAt);
  assert.equal(recovered.trades[0].reason, "Stop loss");
  assert.ok(recovered.trades[0].pnl < -position.qty * position.entry * 0.02,
    "an unavailable stop execution must not be invented during the offline gap");
  assert.equal(recovered.fundingComplete, true);
  assert.equal(recovered.halt, "drawdown");
  assert.equal(recovered.running, false);
  assert.equal(f.auto.start().running, false);
  assert.equal(f.auto.state.peak, 10000);
});
