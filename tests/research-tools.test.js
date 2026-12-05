"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { riskQuote, ScalpResearch } = require("../backend/research-tools");

const base = { side: "long", notionalUsdt: 1000, leverage: 1, entry: 100, stop: 99, take: 102,
  feeBps: 6, slippageBps: 3, maintenanceMarginPct: 0.5 };

test("Futures calculator keeps exposure and price risk invariant across leverage", () => {
  const a = riskQuote(base), b = riskQuote({ ...base, leverage: 10 });
  assert.equal(a.quantity, 10);
  assert.equal(a.marginUsdt, 1000);
  assert.equal(b.marginUsdt, 100);
  assert.equal(b.stopLossUsdt, a.stopLossUsdt);
  assert.equal(b.takeProfitUsdt, a.takeProfitUsdt);
  assert.ok(b.stopRiskPctOfMargin > a.stopRiskPctOfMargin);
  assert.ok(b.liquidationEstimate < base.stop && b.stopBeforeLiquidation);
  assert.equal(a.estimateOnly, true);
});

test("calculator handles short and flags margin and liquidation uncertainty", () => {
  const q = riskQuote({ ...base, side: "short", leverage: 5, stop: 101, take: 98 });
  assert.ok(q.liquidationEstimate > 100 && q.stopBeforeLiquidation && q.takeProfitUsdt > 0);
  const risky = riskQuote({ ...base, leverage: 125, stop: 99, maintenanceMarginPct: 1 });
  assert.equal(risky.marginSufficient, false);
  assert.equal(risky.stopBeforeLiquidation, false);
  assert.throws(() => riskQuote({ ...base, leverage: 0 }), { code: "VALIDATION_ERROR" });
  assert.throws(() => riskQuote({ ...base, stop: 101 }), { code: "VALIDATION_ERROR" });
  assert.throws(() => riskQuote({ ...base, notionalUsdt: "1000" }), { code: "VALIDATION_ERROR" });
});

function fakeStore() {
  let saved = null;
  return { load: () => saved, save: (snapshot, revision) => { saved = { snapshot: structuredClone(snapshot), revision: revision + 1 }; return revision + 1; }, close() {} };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
test("standalone monitoring never requests fills or starts a scalp position", () => {
  const scalp = new ScalpResearch("", { store: fakeStore(), bybit: () => { throw new Error("unexpected orderbook request"); },
    flow: { shortSnapshot: () => { throw new Error("unexpected scalp signal"); } } });
  const view = scalp.configure({ enabled: true, observationOnly: true });
  assert.equal(view.observationOnly, true);
  scalp.tick({ futures: ["BTCUSDT"] });
  assert.deepEqual(scalp.snapshot().positions, []);
  assert.throws(() => scalp.configure({ enabled: true }), { code: "VALIDATION_ERROR" });
  scalp.close();
});
test("experimental scalp Paper opens only explicit fresh public flow; settles and persists observed outcomes", async () => {
  const store = fakeStore(); let now = 1_800_000_000_000, price = 100, ready = true, imbalance = .5;
  const flow = { shortSnapshot: () => ({ ready, imbalance, trades: 40, buyUsdt: 10000, sellUsdt: 2000, lastPrice: price }) };
  const bybit = () => ({ tradingQuote: async (_,symbol) => ({symbol, time:now, mark:price, nextFundingAt:now+3600000}), publicOrderbook: async (market, symbol) => ({ market, symbol, time: now,
    bid: price - .01, ask: price, bidTopUsdt: 1000, askTopUsdt: 1000, imbalance: .5, spreadPct: .01 }) });
  const scalp = new ScalpResearch("", { now: () => now, flow, bybit, store });
  const pairs = { futures: ["BTCUSDT"], spot: ["BTCUSDT"] };
  scalp.tick(pairs); assert.equal(scalp.snapshot().positions.length, 0);
  scalp.configure({ enabled: true, horizonMinutes: 1 });
  scalp.tick(pairs); await flush(); now += 2_000; scalp.tick(pairs); assert.equal(scalp.snapshot().positions.length, 1);
  assert.throws(() => scalp.configure({ enabled: true, horizonMinutes: 3 }), { code: "VALIDATION_ERROR" });
  price = 101; now += 2_000; scalp.tick(pairs); await flush(); now += 2_000; scalp.tick(pairs);
  const outcome = scalp.snapshot();
  assert.equal(outcome.positions.length, 0);
  assert.equal(outcome.history[0].reason, "take");
  assert.ok(outcome.stats.netUsdt > 0 && outcome.stats.feesUsdt > 0);
  scalp.close();
  const restarted = new ScalpResearch("", { now: () => now, flow, bybit, store });
  assert.equal(restarted.snapshot().active, false);
  assert.equal(restarted.snapshot().stats.closed, 1);
  restarted.configure({ enabled: true, market: "spot" });
  imbalance = -.5; now += 2_000; restarted.tick(pairs);
  assert.equal(restarted.snapshot().positions.length, 0, "no Spot short");
  ready = false; imbalance = .5; now += 2_000; restarted.tick(pairs);
  assert.equal(restarted.snapshot().positions.length, 0, "no incomplete/stale flow");
  restarted.close();
});

test("scalp never invents a fill when no fresh quote exists after expiry", async () => {
  let at = 1_800_000_000_000, ready = true;
  const scalp = new ScalpResearch("", { now: () => at, store: fakeStore(), bybit: () => ({ tradingQuote: async (_,symbol) => ({symbol, time:at, mark:100, nextFundingAt:at+3600000}), publicOrderbook: async (market, symbol) => ({
    market, symbol, time: at, bid: 99.99, ask: 100, bidTopUsdt: 1000, askTopUsdt: 1000, imbalance: 1, spreadPct: .01 }) }), flow: { shortSnapshot: () => ({
    ready, trades: 50, buyUsdt: 2000, sellUsdt: 0, imbalance: 1, lastPrice: 100 }) } });
  scalp.configure({ enabled: true, horizonMinutes: 1 }); const pairs = { futures: ["ETHUSDT"] };
  scalp.tick(pairs); await flush(); at += 2000; scalp.tick(pairs); assert.equal(scalp.snapshot().positions.length, 1);
  ready = false; at += 80_000; scalp.tick(pairs);
  assert.equal(scalp.snapshot().positions.length, 1);
  assert.equal(scalp.snapshot().discarded, 0);
  assert.equal(scalp.snapshot().history.length, 0);
  scalp.close();
});

test("scalping resumes its isolated position after stop and restart, settles funding once and keeps balance", async () => {
  const store = fakeStore();
  let at = 1800000000000;
  const due = at + 10000;
  const api = {
    publicOrderbook: async (market,symbol) => ({market,symbol,time:at,bid:100,ask:100,imbalance:1,spreadPct:0,bidTopUsdt:2000,askTopUsdt:2000}),
    tradingQuote: async (_,symbol) => ({symbol,time:at,mark:100,nextFundingAt:at < due ? due : due + 3600000}),
    linearFundingHistory: async () => ({time:at,complete:true,events:[{time:due,rate:0.001}]})
  };
  const flow = {shortSnapshot:() => ({ready:true,trades:50,buyUsdt:2000,sellUsdt:0,imbalance:1,lastPrice:100})};
  const open = () => new ScalpResearch("", {store,now:()=>at,bybit:()=>api,flow});
  let book = open();
  book.configure({enabled:true,leverage:5,maxHoldMinutes:1,feeBps:0,slippageBps:0});
  const watch = {futures:["BTCUSDT"]};
  book.tick(watch); await flush(); at += 2000; book.tick(watch);
  assert.equal(book.positions[0].margin,20);
  book.configure({enabled:false}); book.close(); book = open();
  assert.equal(book.active,false); assert.equal(book.positions.length,1);
  book.configure({enabled:true}); at += 65000;
  book.tick(watch); await flush(); at += 2000; book.tick(watch);
  assert.equal(book.positions.length,0);
  assert.equal(book.state.history[0].fundingUsdt,-0.1);
  assert.equal(book.state.balance,9999.9);
  book.close();
});
