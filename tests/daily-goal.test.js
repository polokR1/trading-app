"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { AutoPaper } = require("../backend/auto-paper");
const { Store } = require("../backend/store");
const { initialize, validate, closePositions } = require("../backend/auto-portfolio");

const FIRST = Date.parse("2026-11-19T23:53:00Z");
const DAY = 24 * 60 * 60_000;
const BAR = 15 * 60_000;
const FEE = 0.001;

function holding(symbol = "BTCUSDT", qty = 10) {
  return { symbol, qty, entry: 100, stop: 98, take: 104, openedAt: FIRST - 1_000 };
}

function account(positions = []) {
  const state = initialize();
  state.positions = positions;
  state.fees = positions.reduce((sum, p) => sum + p.qty * p.entry * FEE, 0);
  state.cash -= positions.reduce((sum, p) => sum + p.qty * p.entry * (1 + FEE), 0);
  return state;
}

function fixture(t, { seed, settings = { targetPct: 0.1, action: "pause" } } = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "poloqp-daily-"));
  if (seed) {
    const store = new Store(directory, "paper-auto");
    store.save(seed, 0, { type: "fixture" });
    store.close();
  }
  let now = FIRST;
  let monotonic = 0;
  let daily = settings;
  let ready = false;
  let tickers = ["BTCUSDT", "ETHUSDT"].map(symbol => ({ symbol, bid: 100, ask: 100.02, price: 100, turnover: 20_000_000 }));
  let age = 0;
  const bybit = {
    async spotTickers() { return { time: now - age, tickers }; },
    async spotInstruments() { return { time: now, instruments: ["BTC", "ETH"].map(base => ({ symbol: base + "USDT", base, quote: "USDT" })) }; },
    async spotCandles() { return { time: now, candles: [{ time: Math.floor(now / BAR) * BAR - BAR, close: 100 }] }; },
    async spotNews() { return { time: now, news: [] }; }
  };
  const create = () => new AutoPaper(directory, {
    bybit: () => bybit, now: () => now, monotonicNow: () => monotonic,
    dailySettings: () => daily,
    analyze: (_candles, { costPct }) => ({ grossPct: 1, netPct: 1 - costPct, validationTrades: 6, validationNetPct: 0.3, ready })
  });
  let auto = create();
  t.after(() => { auto.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    get auto() { return auto; },
    directory,
    now: () => now,
    settings(value) { daily = value; },
    ready() { ready = true; },
    stale() { age = 20_000; },
    fresh() { age = 0; },
    price(symbol, bid) { tickers = tickers.map(ticker => ticker.symbol === symbol ? { ...ticker, bid, ask: bid + 0.02, price: bid } : ticker); },
    missing(symbol) { tickers = tickers.filter(ticker => ticker.symbol !== symbol); },
    restart() { auto.close(); auto = create(); },
    async cycle(ms = 0) {
      now += ms;
      monotonic += ms;
      for (let index = 0; index < 6; index++) { auto.tick(); await new Promise(resolve => setImmediate(resolve)); }
      return auto.snapshot();
    }
  };
}

test("daily goal uses a persisted rolling 24h baseline including held positions and both fees", async t => {
  const f = fixture(t, { seed: account([holding()]) });
  const waiting = f.auto.start().dailyGoal;
  assert.equal(waiting.enabled, true);
  assert.equal(waiting.waitingForPrice, true);
  assert.equal(waiting.openingEquity, null);
  const { dailyGoal: goal } = await f.cycle();
  assert.equal(goal.startedAt, FIRST);
  assert.equal(goal.endsAt, FIRST + DAY);
  assert.equal(goal.openingEquity, 9_998);
  assert.equal(goal.equity, 9_998);
  assert.equal(goal.gain, 0);
  assert.ok(Math.abs(goal.targetAmount - 9.998) < 1e-10);
  assert.equal(goal.waitingForPrice, false);
  const saved = structuredClone(f.auto.state.dailyGoal);
  f.restart();
  assert.equal(f.auto.snapshot().running, false);
  assert.deepEqual(f.auto.state.dailyGoal, saved);
  assert.equal(f.auto.snapshot().dailyGoal.equity, null);
  f.auto.start();
  assert.equal((await f.cycle(9_000)).dailyGoal.openingEquity, 9_998);
});

test("the optional 10 percent goal starts before the first purchase and reports profit rather than ending equity", async t => {
  const f = fixture(t, { settings: { targetPct: 10, action: "pause" } });
  f.ready();
  f.auto.start();
  const opened = await f.cycle();
  assert.equal(opened.dailyGoal.targetPct, 10);
  assert.equal(opened.dailyGoal.openingEquity, 10_000);
  assert.equal(opened.dailyGoal.targetAmount, 1_000);
  assert.equal(opened.positions.length, 1);
  assert.ok(opened.dailyGoal.gain < 0);
  assert.ok(opened.dailyGoal.progressPct < 0);
  const heldSymbol = opened.positions[0].symbol;
  f.price(heldSymbol, 180);
  const reached = await f.cycle(9_000);
  assert.equal(reached.dailyGoal.reached, true);
  assert.ok(reached.dailyGoal.equity >= 11_000);
  assert.ok(reached.dailyGoal.progressPct >= 100);
  assert.equal(reached.trades[0].reason, "Dzienny cel zysku");
});

test("an entirely unavailable fresh quote leaves the first daily baseline and portfolio untouched", async t => {
  const f = fixture(t, { seed: account([holding()]) });
  f.stale();
  f.auto.start();
  const before = structuredClone(f.auto.state);
  const waiting = await f.cycle();
  assert.equal(waiting.dailyGoal.startedAt, null);
  assert.equal(waiting.dailyGoal.equity, null);
  assert.equal(waiting.dailyGoal.gain, null);
  assert.equal(waiting.dailyGoal.targetAmount, null);
  assert.equal(waiting.dailyGoal.reached, false);
  assert.deepEqual(f.auto.state, before);
  f.fresh();
  const initialized = await f.cycle(9_000);
  assert.equal(initialized.dailyGoal.startedAt, f.now());
  assert.equal(initialized.dailyGoal.openingEquity, 9_998);
});

test("closing fees keep the goal below threshold until net equity reaches it, then all positions close once", async t => {
  const f = fixture(t, { seed: account([holding(), holding("ETHUSDT")]) });
  f.auto.start();
  const baseline = (await f.cycle()).dailyGoal.openingEquity;
  f.price("BTCUSDT", 100.95);
  const below = await f.cycle(9_000);
  assert.equal(below.positions.length, 2);
  assert.equal(below.dailyGoal.reached, false);
  assert.ok(below.dailyGoal.equity < baseline * 1.001);
  f.price("BTCUSDT", 101.1);
  const reached = await f.cycle(9_000);
  assert.equal(reached.running, true);
  assert.equal(reached.dailyGoal.reached, true);
  assert.equal(reached.dailyGoal.paused, true);
  assert.equal(reached.positions.length, 0);
  assert.equal(reached.trades.length, 2);
  assert.ok(reached.trades.every(trade => trade.reason === "Dzienny cel zysku"));
  assert.equal(reached.trades.find(trade => trade.symbol === "BTCUSDT").exit, 101.1);
  const expectedFee = 2 + 10 * 101.1 * FEE + 10 * 100 * FEE;
  assert.ok(Math.abs(reached.fees - expectedFee) < 1e-9);
  assert.ok(Math.abs(reached.cash - (10_000 + reached.realized)) < 1e-9);
  const saved = structuredClone(f.auto.state.dailyGoal);
  f.ready();
  f.price("BTCUSDT", 100);
  const again = await f.cycle(60_000);
  assert.equal(again.positions.length, 0);
  assert.equal(again.trades.length, 2);
  assert.deepEqual(f.auto.state.dailyGoal, saved);
});

test("equality at the exact net-equity target is sufficient to reach the goal", async t => {
  const f = fixture(t, { seed: account([holding()]) });
  f.auto.start();
  const baseline = (await f.cycle()).dailyGoal.openingEquity;
  const threshold = baseline * (1 + 0.1 / 100);
  const bid = (threshold - f.auto.state.cash) / (10 * (1 - FEE));
  f.price("BTCUSDT", bid);
  const reached = await f.cycle(9_000);
  assert.equal(reached.dailyGoal.equity, threshold);
  assert.equal(reached.dailyGoal.reached, true);
  assert.equal(reached.positions.length, 0);
});

test("observe records reaching the target without forcing an exit or blocking later strategy entries", async t => {
  const f = fixture(t, { seed: account([holding()]), settings: { targetPct: 0.1, action: "observe" } });
  f.auto.start();
  await f.cycle();
  f.price("BTCUSDT", 101.1);
  const reached = await f.cycle(9_000);
  assert.equal(reached.dailyGoal.reached, true);
  assert.equal(reached.dailyGoal.paused, false);
  assert.equal(reached.positions.length, 1);
  const reachedAt = f.auto.state.dailyGoal.reachedAt;
  f.price("BTCUSDT", 105);
  assert.equal((await f.cycle(9_000)).trades[0].reason, "Take profit");
  f.ready();
  f.price("BTCUSDT", 100);
  const later = await f.cycle(BAR);
  assert.equal(later.positions.length, 1);
  assert.equal(f.auto.state.dailyGoal.reachedAt, reachedAt);
});

test("a missing position quote defers daily valuation and baseline while preserving ordinary take-profit exits", async t => {
  const f = fixture(t, { seed: account([holding(), holding("ETHUSDT")]) });
  f.missing("ETHUSDT");
  f.price("BTCUSDT", 105);
  f.auto.start();
  const missing = await f.cycle();
  assert.equal(missing.dailyGoal.openingEquity, null);
  assert.equal(missing.dailyGoal.equity, null);
  assert.equal(missing.dailyGoal.waitingForPrice, true);
  assert.equal(missing.positions.length, 1);
  assert.equal(missing.positions[0].symbol, "ETHUSDT");
  assert.equal(missing.trades.length, 1);
  assert.equal(missing.trades[0].reason, "Take profit");
  assert.equal(f.auto.state.dailyGoal.startedAt, null);
});

test("a missing position quote never blocks the existing stop loss on another freshly quoted holding", async t => {
  const f = fixture(t, { seed: account([holding(), holding("ETHUSDT")]) });
  f.auto.start();
  await f.cycle();
  f.missing("ETHUSDT");
  f.price("BTCUSDT", 97);
  const missing = await f.cycle(9_000);
  assert.equal(missing.dailyGoal.equity, null);
  assert.equal(missing.dailyGoal.reached, false);
  assert.equal(missing.dailyGoal.startedAt, FIRST);
  assert.equal(missing.positions.length, 1);
  assert.equal(missing.positions[0].symbol, "ETHUSDT");
  assert.equal(missing.trades[0].symbol, "BTCUSDT");
  assert.equal(missing.trades[0].exit, 97);
  assert.equal(missing.trades[0].reason, "Stop loss");
  assert.equal(f.auto.state.halt, null);
});

test("an unchanged daily pause survives restart and explicit Start until the next fresh 24h period", async t => {
  const f = fixture(t, { seed: account([holding()]) });
  f.auto.start();
  await f.cycle();
  f.price("BTCUSDT", 101.1);
  const reached = await f.cycle(9_000);
  assert.equal(reached.dailyGoal.paused, true);
  f.restart();
  f.ready();
  f.price("BTCUSDT", 100);
  f.auto.start();
  assert.equal((await f.cycle(60_000)).positions.length, 0);
  assert.equal(f.auto.snapshot().dailyGoal.paused, true);
  const rolled = await f.cycle(DAY);
  assert.equal(rolled.dailyGoal.startedAt, f.now());
  assert.equal(rolled.dailyGoal.endsAt, f.now() + DAY);
  assert.equal(rolled.dailyGoal.openingEquity, reached.cash);
  assert.equal(rolled.dailyGoal.reached, false);
  assert.equal(rolled.dailyGoal.paused, false);
  assert.equal(rolled.positions.length, 1);
});

test("stale quotes defer rollover and several missed days produce a single period at the next quote", async t => {
  const f = fixture(t);
  f.auto.start();
  await f.cycle();
  f.stale();
  const stale = await f.cycle(4 * DAY);
  assert.equal(stale.dailyGoal.equity, null);
  assert.equal(stale.dailyGoal.startedAt, FIRST);
  f.fresh();
  const resumed = await f.cycle(60_000);
  assert.equal(resumed.dailyGoal.startedAt, f.now());
  assert.equal(resumed.dailyGoal.endsAt, f.now() + DAY);
  assert.equal(resumed.dailyGoal.gain, 0);
});

test("restart after a missed period still requires manual Start and stopping halts the daily watcher", async t => {
  const f = fixture(t);
  f.auto.start();
  await f.cycle();
  f.auto.stop();
  const stopped = await f.cycle(2 * DAY);
  assert.equal(stopped.dailyGoal.startedAt, FIRST);
  f.restart();
  const before = structuredClone(f.auto.state);
  const restarted = await f.cycle(DAY);
  assert.equal(restarted.running, false);
  assert.equal(restarted.dailyGoal.equity, null);
  assert.deepEqual(f.auto.state, before);
  f.auto.start();
  const resumed = await f.cycle(9_000);
  assert.equal(resumed.dailyGoal.startedAt, f.now());
  assert.equal(resumed.dailyGoal.endsAt, f.now() + DAY);
});

test("disabled goal leaves the strategy active and changing a paused configuration starts a fresh baseline", async t => {
  const f = fixture(t, { settings: { targetPct: 0, action: "pause" } });
  f.ready();
  f.auto.start();
  const disabled = await f.cycle();
  assert.equal(disabled.dailyGoal.enabled, false);
  assert.equal(disabled.dailyGoal.startedAt, null);
  assert.equal(disabled.positions.length, 1);
  f.auto.stop();
  const peak = f.auto.state.peak;
  f.settings({ targetPct: 10, action: "observe" });
  const revision = f.auto.snapshot().revision;
  assert.equal(f.auto.snapshot().dailyGoal.targetPct, 10);
  assert.equal(f.auto.snapshot().revision, revision);
  f.auto.start();
  const enabled = await f.cycle(9_000);
  assert.equal(enabled.dailyGoal.startedAt, f.now());
  assert.ok(enabled.dailyGoal.openingEquity < 10_000);
  assert.equal(f.auto.state.peak, peak);
});

test("explicit disabling clears only a daily pause and preserves the high-water risk limit", async t => {
  const f = fixture(t, { seed: account([holding()]) });
  f.auto.start();
  await f.cycle();
  f.price("BTCUSDT", 101.1);
  const reached = await f.cycle(9_000);
  const peak = f.auto.state.peak;
  assert.equal(reached.dailyGoal.paused, true);
  f.auto.stop();
  f.settings({ targetPct: 0, action: "pause" });
  f.ready();
  f.price("BTCUSDT", 100);
  f.auto.start();
  const resumed = await f.cycle(BAR);
  assert.equal(resumed.dailyGoal.enabled, false);
  assert.equal(resumed.dailyGoal.paused, false);
  assert.equal(resumed.positions.length, 1);
  assert.equal(f.auto.state.peak, peak);
});

test("drawdown closure takes priority over a simultaneously reached daily goal", async t => {
  const seed = account([holding()]);
  const f = fixture(t, { seed });
  f.auto.start();
  await f.cycle();
  f.auto.commit({ ...f.auto.state, peak: 10_500 }, "fixture-peak");
  f.price("BTCUSDT", 101.1);
  const risk = await f.cycle(9_000);
  assert.equal(risk.running, false);
  assert.equal(risk.dailyGoal.reached, true);
  assert.equal(risk.trades[0].reason, "Limit obsunięcia");
  assert.equal(f.auto.state.halt, "drawdown");
  f.settings({ targetPct: 10, action: "observe" });
  const revision = f.auto.state.peak;
  f.auto.snapshot();
  assert.equal(f.auto.state.halt, "drawdown");
  assert.equal(f.auto.state.peak, revision);
});

test("only the exact valid 0.7.3 legacy account is migrated and balances, holdings and history are preserved", async t => {
  const seed = account([holding()]);
  closePositions(seed, new Map([["BTCUSDT", { bid: 105 }]]), FIRST - 500);
  seed.positions.push(holding("ETHUSDT"));
  seed.cash -= 1_001;
  seed.fees += 1;
  delete seed.dailyGoal;
  const f = fixture(t, { seed });
  assert.deepEqual({ ...f.auto.state, dailyGoal: undefined }, { ...seed, dailyGoal: undefined });
  assert.equal(f.auto.state.dailyGoal.targetPct, 0);
  assert.equal(f.auto.state.dailyGoal.startedAt, null);
  const revision = f.auto.snapshot().revision;
  f.restart();
  assert.equal(f.auto.snapshot().revision, revision);
});

test("corrupt, unknown and partially upgraded legacy accounts are rejected without resetting balances", t => {
  for (const mutate of [
    state => { state.unknown = true; },
    state => { state.cash += 1; },
    state => { state.dailyGoal = { targetPct: 10 }; },
    state => { state.trades = [{ symbol: "BTCUSDT", entry: 100, exit: 100, openedAt: FIRST - 1_000, closedAt: FIRST, fees: 1, pnl: 0, reason: "Dzienny cel zysku" }]; }
  ]) {
    const directory = mkdtempSync(path.join(tmpdir(), "poloqp-bad-daily-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const seed = account();
    delete seed.dailyGoal;
    mutate(seed);
    const store = new Store(directory, "paper-auto");
    store.save(seed, 0, { type: "fixture" });
    store.close();
    assert.throws(() => new AutoPaper(directory, { now: () => FIRST, monotonicNow: () => 0 }), { code: "STORE_INVALID" });
    const after = new Store(directory, "paper-auto");
    assert.deepEqual(after.load().snapshot, seed);
    after.close();
  }
});

test("daily ledger validation rejects malformed periods, configuration and reached timestamps", () => {
  for (const mutate of [
    goal => { goal.targetPct = 0.01; },
    goal => { goal.action = "sell"; },
    goal => { goal.startedAt = FIRST; },
    goal => { goal.extra = true; },
    goal => { Object.assign(goal, { targetPct: 10, startedAt: FIRST, endsAt: FIRST + DAY - 1, openingEquity: 10_000, reachedAt: null }); },
    goal => { Object.assign(goal, { targetPct: 10, startedAt: FIRST, endsAt: FIRST + DAY, openingEquity: 10_000, reachedAt: FIRST + DAY }); }
  ]) {
    const state = account();
    assert.ok(state.dailyGoal);
    mutate(state.dailyGoal);
    assert.throws(() => validate(state), { code: "STORE_INVALID" });
  }
});

test("invalid daily settings cannot enable automation", t => {
  const f = fixture(t);
  for (const targetPct of [-1, 0.01, 100.01, NaN, Infinity, "10"]) {
    f.settings({ targetPct, action: "pause" });
    assert.throws(() => f.auto.start(), { code: "VALIDATION_ERROR" });
    assert.equal(f.auto.running, false);
  }
  f.settings({ targetPct: 10, action: "sell" });
  assert.throws(() => f.auto.start(), { code: "VALIDATION_ERROR" });
  f.settings({ targetPct: 0, action: "pause" });
});
