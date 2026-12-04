"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { AutoPaper } = require("../backend/auto-paper");

const MINUTE = 60_000;
const BAR = 15 * MINUTE;
const first = Date.parse("2026-11-19T10:07:00Z");

function fixture(t, { log } = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "poloqp-auto-"));
  let now = first;
  let monotonic = 0;
  let bid = 99.98;
  let delayedTickers;
  let quoteAge = 0;
  let quoteFailure = false;
  let quoteReads = 0;
  let missingTicker = false;
  let announcements = [];
  let ready = true;
  const bybit = {
    async spotTickers() {
      quoteReads++;
      if (quoteFailure) throw Object.assign(new Error("connection unavailable"), { code: "BYBIT_UNAVAILABLE" });
      if (delayedTickers) return delayedTickers;
      const tickers = [
        { symbol: "BTCUSDT", bid, ask: bid + 0.02, price: bid, turnover: 20_000_000 },
        { symbol: "ETHUSDT", bid: 99, ask: 100, price: 99, turnover: 50_000_000 },
        { symbol: "ABCUSDT", bid: 5, ask: 5.002, price: 5, turnover: 200_000 },
        { symbol: "SUSDT", bid: 5, ask: 5.002, price: 5, turnover: 500_000 }
      ];
      return { time: now - quoteAge, tickers: missingTicker ? tickers.slice(1) : tickers };
    },
    async spotInstruments() {
      return { time: now, instruments: ["BTC", "ETH", "ABC", "S"].map(base => ({ symbol: base + "USDT", base, quote: "USDT" })) };
    },
    async spotCandles() {
      return { time: now, candles: [{ time: Math.floor(now / BAR) * BAR - BAR, close: 100 }] };
    },
    async spotNews() { return { time: now, news: announcements }; }
  };
  const create = () => new AutoPaper(directory, {
    bybit: () => bybit, now: () => now, monotonicNow: () => monotonic,
    log,
    analyze: (_candles, { costPct }) => ({
      grossPct: 1, netPct: 1 - costPct, validationTrades: 6, validationNetPct: 0.3, ready
    })
  });
  let auto = create();
  t.after(() => {
    auto.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    get auto() { return auto; },
    restart() { auto.close(); auto = create(); },
    price(value) { bid = value; },
    now() { return now; },
    stale() { quoteAge = 120_000; },
    ageQuotes(ms) { quoteAge = ms; },
    failQuotes(value) { quoteFailure = value; },
    quoteReads() { return quoteReads; },
    dropTicker() { missingTicker = true; },
    resetClock(value) { now = value; },
    delayQuotes(promise) { delayedTickers = promise; },
    news(value) { announcements = value; },
    insufficientEdge() { ready = false; },
    async cycle(ms = 0) {
      now += ms;
      monotonic += ms;
      for (let index = 0; index < 4; index++) {
        auto.tick();
        await new Promise(resolve => setImmediate(resolve));
      }
      return auto.snapshot();
    }
  };
}

test("uses liquid Spot pairs and accounts for ask, bid and both commissions across a restart", async t => {
  const f = fixture(t);
  f.auto.configure("high");
  f.auto.start();
  const started = await f.cycle();
  assert.equal(started.market.total, 4);
  assert.equal(started.market.eligible, 1);
  assert.equal(started.market.analyzed, 1);
  assert.equal(started.positions.length, 1);
  const [position] = started.positions;
  assert.equal(position.symbol, "BTCUSDT");
  assert.equal(position.entry, 100);
  assert.equal(position.mark, 99.98);
  const entryFee = position.qty * position.entry * 0.001;
  assert.ok(Math.abs(started.fees - entryFee) < 1e-9);
  assert.ok(started.equity < 10_000);
  assert.ok(position.qty * position.mark <= started.equity * started.limits.exposurePct / 100);

  f.restart();
  const restored = f.auto.snapshot();
  assert.equal(restored.running, false);
  assert.equal(restored.risk, "high");
  assert.equal(restored.positions[0].qty, position.qty);
  assert.equal(restored.equity, null);
  f.auto.start();
  f.price(105);
  const closed = await f.cycle(9_000);
  assert.equal(closed.positions.length, 0);
  assert.equal(closed.trades.length, 1);
  const [trade] = closed.trades;
  assert.equal(trade.exit, 105);
  assert.ok(Math.abs(trade.fees - (entryFee + position.qty * trade.exit * 0.001)) < 1e-9);
  assert.ok(Math.abs(trade.pnl - (position.qty * (trade.exit - position.entry) - trade.fees)) < 1e-9);
  assert.ok(Math.abs(closed.cash - (10_000 + trade.pnl)) < 1e-9);
  f.restart();
  assert.deepEqual(f.auto.snapshot().trades, closed.trades);
});

test("Paper Spot backs off repeated unavailable quote reads and restores the normal interval after recovery", async t => {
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

test("fresh data without model evidence does not open a position", async t => {
  const f = fixture(t);
  f.insufficientEdge();
  f.auto.start();
  const s = await f.cycle();
  assert.equal(s.market.analyzed, 1);
  assert.equal(s.candidates[0].eligible, false);
  assert.equal(s.positions.length, 0);
});

test("diagnostics explain no-entry scans using fixed reasons and actual ranked counts", async t => {
  const events = [];
  const f = fixture(t, { log: (type, details) => events.push({ type, details }) });
  f.insufficientEdge();
  f.auto.start();
  await f.cycle();
  const scan = events.find(event => event.type === "scan-complete");
  assert.ok(scan, "a completed market scan is visible in the log");
  assert.equal(scan.details.environment, "paper-auto");
  assert.equal(scan.details.total, 4);
  assert.equal(scan.details.filtered, 1);
  assert.equal(scan.details.analyzed, 1);
  assert.equal(scan.details.eligible, 0);
  assert.equal(scan.details.candidates[0].reasonCode, "insufficient-edge");
  assert.deepEqual(scan.details.rejections, [{ reasonCode: "insufficient-edge", count: 1 }]);
  assert.ok(events.some(event => event.type === "engine-start"));
  assert.ok(!events.some(event => event.type === "trade-open"));
});

test("diagnostics record committed position entry and exit without logging each quote", async t => {
  const events = [];
  const f = fixture(t, { log: (type, details) => events.push({ type, details }) });
  f.auto.start();
  const started = await f.cycle();
  const opened = events.filter(event => event.type === "trade-open");
  assert.equal(opened.length, 1);
  assert.equal(opened[0].details.trade.symbol, "BTCUSDT");
  assert.equal(opened[0].details.trade.qty, started.positions[0].qty);
  f.price(105);
  const ended = await f.cycle(9_000);
  const closed = events.filter(event => event.type === "trade-close");
  assert.equal(closed.length, 1);
  assert.equal(closed[0].details.trade.pnl, ended.trades[0].pnl);
  assert.equal(closed[0].details.trade.reasonCode, "take-profit");
  assert.ok(!events.some(event => event.type === "quote"));
  f.auto.stop();
  assert.equal(events.at(-1).type, "engine-stop");
});

test("a failing diagnostic destination cannot interrupt trading and stale quotes use a fixed reason", async t => {
  const f = fixture(t, { log: () => { throw new Error("SECRET-local-path"); } });
  f.auto.start();
  assert.equal((await f.cycle()).positions.length, 1);
  const events = [];
  const other = fixture(t, { log: (type, details) => events.push({ type, details }) });
  other.stale();
  other.auto.start();
  assert.equal((await other.cycle()).positions.length, 0);
  const error = events.find(event => event.type === "quote-error");
  assert.ok(error);
  assert.equal(error.details.reasonCode, "stale-quote");
  assert.equal(error.details.message, undefined);
});

test("scan diagnostics distinguish a full risk profile from a lack of model candidates", async t => {
  const events = [];
  const f = fixture(t, { log: (type, details) => events.push({ type, details }) });
  f.auto.start();
  assert.equal((await f.cycle()).positions.length, 1);
  await f.cycle(61_000);
  const scan = events.filter(event => event.type === "scan-complete").at(-1);
  assert.equal(scan.details.eligible, 1);
  assert.equal(scan.details.reasonCode, "positions-limit");
});

test("a price gap beyond the forecast target is reflected in the estimate and blocks a purchase", async t => {
  const f = fixture(t);
  f.price(103);
  f.auto.start();
  const s = await f.cycle();
  assert.equal(s.market.analyzed, 1);
  assert.ok(s.candidates[0].netPct < 0);
  assert.equal(s.candidates[0].eligible, false);
  assert.equal(s.positions.length, 0);
});

test("a missing price for an open position blocks valuation and does not invent an exit", async t => {
  const f = fixture(t);
  f.auto.start();
  assert.equal((await f.cycle()).positions.length, 1);
  f.dropTicker();
  const waiting = await f.cycle(9_000);
  assert.equal(waiting.status, "waiting");
  assert.match(waiting.message, /BTCUSDT/);
  assert.equal(waiting.equity, null);
  assert.equal(waiting.positions[0].mark, null);
  assert.equal(waiting.trades.length, 0);
});

test("a timely delisting notice prevents a new position in the affected asset", async t => {
  const f = fixture(t);
  f.news([{ source: "Bybit", title: "Delisting of BTC on Spot", type: "delistings", tags: ["Spot"], time: f.now() }]);
  f.auto.start();
  const s = await f.cycle();
  assert.equal(s.news.length, 1);
  assert.equal(s.candidates[0].eligible, false);
  assert.equal(s.positions.length, 0);
});

test("pause discards a late market response; expired quotes cannot become tradable by rolling time back", async t => {
  const f = fixture(t);
  let release;
  f.delayQuotes(new Promise(resolve => { release = resolve; }));
  f.auto.start();
  await f.cycle();
  f.auto.stop();
  release({ time: f.now(), tickers: [{ symbol: "BTCUSDT", bid: 99.98, ask: 100, price: 100, turnover: 100_000_000 }] });
  const paused = await f.cycle();
  assert.equal(paused.running, false);
  assert.equal(paused.positions.length, 0);
  assert.equal(paused.market.time, null);

  f.delayQuotes(null);
  f.stale();
  f.auto.start();
  const stale = await f.cycle(120_000);
  assert.equal(stale.positions.length, 0);
  assert.equal(stale.market.time, null);
  f.resetClock(stale.market.newsTime ?? first);
  const rollback = await f.cycle();
  assert.equal(rollback.market.time, null);
  assert.equal(rollback.positions.length, 0);
});

test("a quote predating a restored position cannot mark it or trigger a drawdown halt", async t => {
  const f = fixture(t);
  f.auto.start();
  assert.equal((await f.cycle()).positions.length, 1);
  f.restart();
  f.price(60);
  f.ageQuotes(1000);
  f.auto.start();
  const unresolved = await f.cycle(200);
  assert.equal(unresolved.status, "waiting");
  assert.equal(unresolved.market.time, null);
  assert.equal(unresolved.positions[0].mark, null);
  assert.equal(unresolved.trades.length, 0);
});

test("the drawdown limit liquidates at the actual bid, survives restart, and requires an explicit new session", async t => {
  const f = fixture(t);
  f.auto.start();
  const opened = await f.cycle();
  assert.equal(opened.positions.length, 1);
  f.price(60);
  const breached = await f.cycle(9_000);
  assert.equal(breached.status, "halted");
  assert.equal(breached.running, false);
  assert.equal(breached.positions.length, 0);
  assert.equal(breached.trades[0].exit, 60);
  assert.ok(breached.drawdownPct > breached.limits.drawdownPct);
  f.restart();
  assert.equal(f.auto.snapshot().status, "halted");
  f.auto.start();
  assert.equal((await f.cycle(9_000)).drawdownPct, 0);
});
