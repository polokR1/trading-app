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

function fixture(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "poloqp-auto-"));
  let now = first;
  let monotonic = 0;
  let bid = 99.98;
  let delayedTickers;
  let quoteAge = 0;
  let missingTicker = false;
  let announcements = [];
  let ready = true;
  const bybit = {
    async spotTickers() {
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

test("fresh data without model evidence does not open a position", async t => {
  const f = fixture(t);
  f.insufficientEdge();
  f.auto.start();
  const s = await f.cycle();
  assert.equal(s.market.analyzed, 1);
  assert.equal(s.candidates[0].eligible, false);
  assert.equal(s.positions.length, 0);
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
