"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, readFileSync, readdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { ExchangeBook } = require("../backend/exchange-trading");
const { ExchangeScanner } = require("../backend/exchange-scan");
const { Store } = require("../backend/store");
const { DiagnosticLog } = require("../backend/diagnostic-log");
const { buildTicket, riskAdvice } = require("../backend/exchange-order-policy");
const { initialProtection, advanceProtection, validProtection } = require("../backend/exchange-protection");

const config = { orderLimit: 100, exposureLimit: 120, dailyLossLimit: 15, slippageBps: 10, stopLossPct: 2,
  trailActivationPct: 4, trailDistancePct: 1 };

test("Bybit advice sizes an order from the configured loss budget, exposure and current stop", () => {
  const advice = riskAdvice("spot", { ...config, dailyLossLimit: 1 });
  assert.equal(advice.orderLimit, 100);
  assert.equal(advice.suggestedOrderLimit, 38.46);
  assert.deepEqual(advice.scenarios.map(row => [row.stopLossPct, row.orderLimit]), [[1.5, 47.61], [2, 38.46], [2.5, 32.25]]);
  assert.ok(Math.abs(advice.scenarios[1].lossUsdt - 2.6) < 1e-10);
  assert.equal(riskAdvice("futures", { ...config, exposureLimit: 100 }).suggestedOrderLimit, 94.33);
  assert.equal(riskAdvice("futures", { ...config, orderLimit: 10 }).suggestedOrderLimit, 10);
  assert.equal(riskAdvice("futures", { ...config, stopLossPct: 0 }), null);
  assert.equal(riskAdvice("other", config), null);
});

test("exact IOC sizing remains usable when subtracting a base-coin fee creates binary decimal noise", () => {
  const rules = { tickSize: "0.1", qtyStep: "0.000001", minQty: "0.000001", maxQty: "100",
    minNotional: "1", maxNotional: null, minPrice: null, maxPrice: null };
  const price = { bid: 100_000, ask: 100_000.1, mark: 100_000 };
  const netQuantity = 0.00008 - 0.00000008;
  assert.equal(buildTicket(rules, price, "Sell", { ownedQty: netQuantity, slippageBps: 10 }).qty, "0.000079");
  assert.equal(buildTicket(rules, price, "Buy", { cap: 7, slippageBps: 0 }).price, "100000.1");
});

test("a quote exactly at a decimal target activates the trailing stop", () => {
  const time = Date.UTC(2026, 10, 27, 1);
  const protection = initialProtection("long", 3, time, { ...config, trailActivationPct: 10 });
  const next = advanceProtection(protection, "long", { time: time + 1_000, bid: 3.3 });
  assert.equal(next.trailActive, true);
  assert.ok(validProtection(next, "long"));
});

test("a leveraged exchange trail uses the configured retracement and waits for fees before arming", () => {
  const { validConfig, exchangeTrailingCost } = require("../backend/exchange-order-policy");
  assert.equal(validConfig({ ...config, trailingTakeProfitPct: 0.3 }, "futures"), false);
  assert.equal(validConfig({ ...config, trailingTakeProfitPct: 0 }, "spot"), false);
  const selected = { ...config, leverage: 5, maxHoldMinutes: 2880, trailActivationPct: 0.3, trailingTakeProfitPct: 3 };
  assert.equal(validConfig(selected, "futures"), true);
  assert.equal(validConfig({ ...selected, trailingTakeProfitPct: 3.01 }, "futures"), false);
  assert.equal(validConfig({ ...selected, maxHoldMinutes: 2895 }, "futures"), false);
  const time = Date.UTC(2026, 10, 27, 1);
  for (const side of ["long", "short"]) {
    const sign = side === "long" ? 1 : -1;
    const init = initialProtection(side, 100, time, selected, exchangeTrailingCost(selected));
    const marginal = advanceProtection(init, side, { time: time + 1000, ask: 100 + 3 * sign, bid: 100 + 3 * sign });
    assert.equal(marginal.trailActive, false);
    const ready = advanceProtection(marginal, side, { time: time + 2000, ask: 100 + 4 * sign, bid: 100 + 4 * sign });
    assert.equal(ready.trailActive, true);
    assert.equal(ready.stopPrice, (100 + 4 * sign) * (1 - 0.03 * sign));
    assert.equal(validProtection(ready, side), true);
  }
});

function setup(t, { market = "spot", environment = "live-trading", strategy, poloqFlow,
  symbol = "EXAMPLEUSDT", patch = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "poloqp-exchange-"));
  const books = [];
  let now = Date.UTC(2026, 10, 26, 10);
  let price = 25;
  let uid = "123";
  let hold = null;
  let baseBalance = 0;
  let remote = null;
  const sent = [];
  const profiles = [];
  const scanner = { scan: async () => ({ time: now, checked: 1, candidates: [
    { symbol, side: market === "futures" ? "short" : "long", score: 2, costPct: 0.25, bid: price, ask: price, strategy }
  ] }) };
  const bybit = {
    tradingIdentity: async () => ({ uid }),
    tradingInstrument: async () => ({ base: symbol.slice(0, -4), tickSize: "0.01", qtyStep: "0.001", minQty: "0.001",
      maxQty: "10000", minNotional: "5", maxNotional: null, minPrice: null, maxPrice: null }),
    tradingQuote: async () => ({ symbol, bid: price, ask: price, mark: price, time: now,
      nextFundingAt: market === "futures" ? now + 7_200_000 : null }),
    tradingAccount: async () => ({ availableQuote: 1000, baseBalance, hasOpenOrders: false, marginMode: "ISOLATED_MARGIN",
      position: market === "spot" ? null : { qty: 0, side: null, positionIdx: 0, leverage: 1, autoAddMargin: false, ...hold } }),
    tradingSubmit: async (target, category, _credentials, order) => {
      const state = new Store(root, `exchange-${target === "live-trading" ? "live" : "demo"}-${category}`);
      try { assert.equal(state.load().snapshot.pending.linkId, order.linkId); }
      finally { state.close(); }
      sent.push({ target, category, ...order });
      if (patch.submitError) throw Object.assign(new Error(), { code: patch.submitError });
      return { orderId: `order-${sent.length}` };
    },
    tradingFind: async () => remote,
    tradingFunding: async () => []
  };
  const dependencies = { environment, market, bybit: () => bybit, now: () => now, monotonicNow: () => now, scanner, poloqFlow,
    strategySelection: () => [strategy ?? "model"],
    readCredentials: async profile => { profiles.push(profile); return { key: "mock-key", secret: "mock-secret" }; } };
  const create = () => { const book = new ExchangeBook(root, dependencies); books.push(book); return book; };
  const book = create();
  t.after(() => { for (const item of books) item.close(); rmSync(root, { recursive: true, force: true }); });
  return { book, sent, profiles, create, bybit, now: () => now, step: async (book = books.at(-1), wait = 60_000) => {
    now += wait;
    await book.tick();
    return book.snapshot();
  }, setPrice: value => { price = value; }, setUid: value => { uid = value; },
  setFunds: ({ spot = 0, futures = null }) => {
    baseBalance = spot;
    hold = futures ? { averagePrice: price, seq: String(sent.length || 1), ...futures } : null;
  },
  fill: ({ status = "Filled", qty, fee = 0, feeCurrency = "USDT" }) => {
    const last = sent.at(-1);
    remote = { orderId: `order-${sent.length}`, status, filledQty: qty,
      fills: qty ? [{ id: `fill-${sent.length}`, qty, price, fee, feeCurrency, time: now, seq: String(sent.length) }] : [] };
    return last;
  }, setRemote: value => { remote = value; } };
}

function deferSubmission(f) {
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const submit = f.bybit.tradingSubmit;
  f.bybit.tradingSubmit = async (...args) => {
    const acknowledgement = await submit(...args);
    f.bybit.tradingSubmit = submit;
    started.resolve(args[4].signal);
    await response.promise;
    return acknowledgement;
  };
  return { started: started.promise, response };
}

test("a definitive clock failure clears the submit intent and defers the next attempt", async t => {
  const patch = { submitError: "BYBIT_TIME_SYNC" };
  const f = setup(t, { patch });
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  const waiting = f.book.snapshot();
  assert.equal(waiting.status, "waiting");
  assert.match(waiting.message, /uzgodnić czasu/);
  assert.equal(waiting.pending, null);
  assert.equal(f.sent.length, 1);
  patch.submitError = null;
  assert.equal((await f.step(f.book, 5000)).pending, null);
  assert.equal(f.sent.length, 1);
  assert.equal((await f.step()).pending.linkId, f.sent[1].linkId);
  assert.notEqual(f.sent[0].linkId, f.sent[1].linkId);
});

test("a definitive clock failure keeps the protective exit after pausing an open position", async t => {
  const patch = {};
  const f = setup(t, { patch });
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  const qty = Number(f.sent[0].qty);
  f.fill({ qty });
  f.setFunds({ spot: qty });
  await f.step();
  assert.equal(f.book.stop().protecting, true);
  patch.submitError = "BYBIT_TIME_SYNC";
  f.setPrice(24);
  const failed = await f.step();
  assert.equal(failed.reasonCode, "clock-sync");
  assert.equal(failed.protecting, true);
  assert.equal(failed.running, false);
  assert.equal(failed.pending, null);
  assert.equal(failed.position.qty, qty);
  const rejected = f.sent[1].linkId;
  patch.submitError = null;
  assert.equal((await f.step(f.book, 5000)).pending, null);
  assert.equal(f.sent.length, 2);
  f.setPrice(25);
  const retry = await f.step();
  assert.equal(retry.pending.kind, "close");
  assert.equal(retry.pending.reason, "stop-loss");
  assert.equal(retry.protecting, true);
  assert.notEqual(f.sent[2].linkId, rejected);
});

test("the saved IOC ticket is sent to reconciliation and partial progress survives restart and older snapshots", async t => {
  const f = setup(t, { market: "futures" });
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  const sent = f.sent[0];
  const find = f.bybit.tradingFind;
  let lookup;
  f.bybit.tradingFind = (...args) => { lookup = args[3]; return find(...args); };
  f.fill({ status: "PartiallyFilled", qty: 1 });
  let state = await f.step();
  assert.equal(state.pending.filledQty, 1);
  for (const field of ["side", "qty", "price", "reduceOnly"]) assert.equal(lookup.expected[field], sent[field]);
  assert.equal(lookup.expected.orderId, "order-1");
  f.book.close();
  const book = f.create();
  assert.equal(book.snapshot().pending.filledQty, 1);
  for (const [status, qty] of [["New", 0], ["Cancelled", 0.5], ["Rejected", 1]]) {
    f.fill({ status, qty });
    state = await f.step(book);
    assert.equal(state.pending?.status, "PartiallyFilled");
    assert.equal(state.pending.filledQty, 1);
  }
  f.fill({ status: "Cancelled", qty: 1.5 });
  state = await f.step(book);
  assert.equal(state.orders[0].filledQty, 1.5);
  assert.equal(state.position.qty, 1.5);
  assert.equal(f.sent.length, 1);
});

test("refresh cannot defer an armed protective exit on either side", async t => {
  for (const market of ["spot", "futures"]) {
    const f = setup(t, { market });
    f.book.configure({ ...config, slippageBps: 0 });
    f.book.start(true);
    await f.book.tick();
    const qty = Number(f.sent[0].qty);
    f.fill({ qty });
    f.setFunds(market === "spot" ? { spot: qty } : { futures: { qty, side: "short" } });
    await f.step();
    assert.equal(f.book.stop().protecting, true);
    f.setPrice(market === "spot" ? 24 : 26);
    f.book.refresh();
    const state = await f.step();
    assert.equal(state.pending?.kind, "close");
    assert.equal(f.sent[1].reduceOnly, market === "futures");
    assert.equal(f.sent[1].side, market === "spot" ? "Sell" : "Buy");
  }
});

test("a terminal report survives restart while individual executions and fees are still missing", async t => {
  const f = setup(t);
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  const qty = Number(f.sent[0].qty);
  f.setRemote({ orderId: "order-1", status: "Filled", filledQty: qty, fills: null });
  let state = await f.step();
  assert.equal(state.pending.filledQty, qty);
  assert.equal(state.position, null);
  f.book.close();
  const book = f.create();
  f.fill({ status: "Cancelled", qty: 0 });
  state = await f.step(book);
  assert.equal(state.pending.filledQty, qty);
  assert.equal(state.orders.length, 0);
  f.fill({ qty, fee: 0.02 });
  state = await f.step(book);
  assert.equal(state.orders[0].feeUsdt, 0.02);
  assert.equal(state.position.qty, qty);
  assert.equal(f.sent.length, 1);
});

test("a fresh quote after slow account reads cannot revive an expired scan", async t => {
  const f = setup(t);
  f.book.configure(config);
  f.book.start(true);
  const quote = f.bybit.tradingQuote;
  f.bybit.tradingQuote = async (...args) => {
    f.book.now = () => f.now() + 60_000;
    return { ...await quote(...args), time: f.book.now() };
  };
  await f.book.tick();
  assert.equal(f.sent.length, 0);
  assert.equal(f.book.snapshot().reasonCode, "quote-stale");
});

test("a definite create rejection stays visible as the reason and ends the current scan", async t => {
  const entries = [];
  const f = setup(t, { poloqFlow: { recordEntry: (...args) => entries.push(args) } });
  f.book.configure(config);
  f.book.start(true);
  const scan = f.book.scanner.scan;
  f.book.scanner.scan = async options => {
    const result = await scan(options);
    return { ...result, candidates: [...result.candidates, ...result.candidates], reviewed: [{ ...result.candidates[0], eligible: true }] };
  };
  f.bybit.tradingSubmit = async () => { throw Object.assign(new Error(), { code: "BYBIT_ORDER_REJECTED", exchangeCode: 110007 }); };
  await f.book.tick();
  const state = f.book.snapshot();
  assert.equal(entries.length, 1);
  assert.equal(entries[0][5], "blocked");
  assert.equal(state.lastScan.reviewed[0].eligible, false);
  assert.match(state.lastScan.reviewed[0].reason, /110007/);
  assert.equal(state.reasonCode, "order-rejected");
});

function demoScalpFixture(t, market) {
  let imbalance = market === "spot" ? .5 : -.5;
  const symbol = "EXAMPLEUSDT", subscriptions = [];
  const poloqFlow = {
    watchCandidates: (_market, eligible, _symbols, owner) => { subscriptions.push(owner); return eligible; },
    flow: { shortSnapshot: () => ({ ready: true, trades: 50, imbalance, lastPrice: 25, buyUsdt: 3000, sellUsdt: 1000 }) }
  };
  const f = setup(t, { market, environment: "demo-trading", poloqFlow });
  const quotes = async () => ({ time: f.now(), tickers: [{ symbol, bid: 25, ask: 25, mark: 25, turnover: 20_000_000 }] });
  const instruments = async () => ({ time: f.now(), instruments: [{ symbol, base: "EXAMPLE", quote: "USDT", settle: "USDT" }] });
  Object.assign(f.bybit, {
    spotTickers: quotes, linearTickers: quotes, spotInstruments: instruments, linearInstruments: instruments,
    spotNews: async () => ({ time: f.now(), news: [] }),
    publicOrderbook: async () => ({ market, symbol, time: f.now(), bid: 25, ask: 25, spreadPct: 0,
      imbalance: market === "spot" ? .5 : -.5, bidTopUsdt: 10000, askTopUsdt: 10000 })
  });
  return { ...f, subscriptions, changeImbalance: value => { imbalance = value; } };
}

test("Demo scalping accepts the 48-hour holding limit only on the Demo book", t => {
  const demo = demoScalpFixture(t, "futures");
  demo.book.configure(config);
  assert.throws(() => demo.book.start(true, false, 241), { code: "VALIDATION_ERROR" });
  assert.equal(demo.book.start(true, false, 2880).scalpMinutes, 2880);
  demo.book.stop();
  const live = setup(t);
  live.book.configure(config);
  assert.throws(() => live.book.start(true, false, 2880), { code: "VALIDATION_ERROR" });
  assert.deepEqual(live.sent, []);
});

test("Scalping can start only in Demo after explicit consent, submits Spot only to Demo and retains a one-minute exit while paused", async t => {
  const live = setup(t); live.book.configure(config);
  assert.throws(() => live.book.start(true, false, 1), { code: "VALIDATION_ERROR" });
  assert.equal(live.sent.length, 0);
  const f = demoScalpFixture(t, "spot"); f.book.configure({ ...config, slippageBps: 0 });
  assert.throws(() => f.book.start(false, false, 1), { code: "VALIDATION_ERROR" });
  assert.throws(() => f.book.start(true, false, 2), { code: "VALIDATION_ERROR" });
  assert.equal(f.book.start(true, false, 1).scalpMinutes, 1);
  assert.throws(() => f.book.start(true), { code: "VALIDATION_ERROR" });
  await f.book.tick();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.profiles, ["demo-trading"]);
  assert.deepEqual(f.subscriptions, ["scalp-demo/spot"]);
  assert.equal(f.sent[0].target, "demo-trading");
  assert.equal(f.sent[0].side, "Buy");
  const qty = Number(f.sent[0].qty);
  f.fill({ qty }); f.setFunds({ spot: qty });
  const opened = await f.step(f.book, 5000);
  assert.equal(opened.position.maxHoldMinutes, 1);
  assert.equal(opened.orders[0].scalpMinutes, 1);
  assert.equal(f.book.stop().protecting, true);
  await f.step(f.book, 60_000);
  assert.equal(f.sent[1].target, "demo-trading");
  assert.equal(f.sent[1].side, "Sell");
  assert.equal(f.book.snapshot().pending.reason, "time-limit");
  f.fill({ qty }); f.setFunds({ spot: 0 });
  const settled = await f.step(f.book, 5000);
  assert.equal(settled.position, null);
  assert.equal(settled.running, false);
  f.book.close();
  assert.equal(f.create().snapshot().running, false);
});

test("Scalping Futures blocks stale flow on the final check and may short only the Demo book when flow returns", async t => {
  const f = demoScalpFixture(t, "futures"); f.book.configure({ ...config, slippageBps: 0 });
  const quote = f.bybit.tradingQuote;
  f.bybit.tradingQuote = async (...args) => { f.changeImbalance(.5); return quote(...args); };
  f.book.start(true, false, 3);
  await f.book.tick();
  assert.equal(f.sent.length, 0);
  assert.equal(f.book.snapshot().reasonCode, "scalp-flow-stale");
  f.changeImbalance(-.5); f.bybit.tradingQuote = quote;
  await f.step(f.book, 10_000);
  assert.equal(f.sent[0].target, "demo-trading");
  assert.equal(f.sent[0].side, "Sell");
  assert.equal(f.sent[0].reduceOnly, false);
  assert.equal(f.book.snapshot().pending.scalpMinutes, 3);
});

test("Live Spot persists its intent, observes fills and reconciles a fee paid in the base coin", async t => {
  const f = setup(t);
  assert.equal(f.book.snapshot().config, null);
  assert.throws(() => f.book.configure({ ...config, orderLimit: 121 }), { code: "VALIDATION_ERROR" });
  f.book.configure(config);
  assert.throws(() => f.book.start(false), { code: "VALIDATION_ERROR" });
  f.book.start(true);
  await f.book.tick();
  const entry = f.sent[0];
  assert.equal(entry.target, "live-trading");
  assert.equal(entry.side, "Buy");
  assert.equal(entry.reduceOnly, false);
  assert.ok(Number(entry.qty) * Number(entry.price) <= config.orderLimit);
  assert.equal(f.book.snapshot().position, null);
  f.fill({ status: "Cancelled", qty: 3, fee: 0.003, feeCurrency: "EXAMPLE" });
  f.setFunds({ spot: 2.997 });
  let view = await f.step();
  assert.equal(view.position.qty, 2.997);
  assert.equal(view.orders[0].feeUsdt, 0.075);
  assert.equal(view.pending, null);
  f.setPrice(28);
  await f.step();
  f.setPrice(27);
  await f.step();
  assert.equal(f.sent[1].side, "Sell");
  assert.equal(f.sent[1].qty, "2.997");
  f.fill({ qty: 2.997, fee: 0.08 });
  f.setFunds({});
  view = await f.step();
  assert.equal(view.position, null);
  assert.ok(Math.abs(view.netToday - (2.997 * 27 - 75 - 0.08)) < 1e-10);
  assert.deepEqual(new Set(f.profiles), new Set(["live-trading"]));
  await f.step();
  assert.equal(f.sent.length, 2, "does not re-enter the same symbol during the same bar");
});

test("unarmed Live order handling refuses Poloq even if the scanner passes it as an entry candidate", async t => {
  for (const market of ["spot", "futures"]) {
    const f = setup(t, { market, strategy: "poloq" });
    const instrument = t.mock.method(f.bybit, "tradingInstrument");
    f.book.configure(config);
    f.book.start(true);
    await f.book.tick();
    const view = f.book.snapshot();
    assert.equal(view.pending, null, market);
    assert.deepEqual(f.sent, [], market);
    assert.equal(instrument.mock.callCount(), 0, market);
    assert.match(view.lastScan.reason, /Live tylko do podglądu/);
  }
});

test("manually armed Live Poloq submits only in that session and never re-arms after restart", async t => {
  for (const market of ["spot", "futures"]) {
    const f = setup(t, { market, strategy: "poloq", poloqFlow: { isFresh: () => true } });
    f.book.configure(config);
    assert.equal(f.book.snapshot().poloqSelected, true);
    assert.equal(f.book.snapshot().poloqArmed, false);
    f.book.start(true);
    assert.equal(f.book.start(true, true).poloqArmed, false, "another start cannot upgrade a running session");
    await f.book.tick();
    assert.equal(f.sent.length, 0, "legacy start remains observational");
    f.book.stop();
    assert.equal(f.book.start(true, true).poloqArmed, true, market);
    await f.book.tick();
    assert.equal(f.sent.length, 1, market);
    assert.equal(f.sent[0].target, "live-trading");
    assert.equal(f.sent[0].category, market);
    assert.equal(f.book.stop().poloqArmed, false);
    f.book.close();
    const reopened = f.create();
    assert.equal(reopened.snapshot().poloqArmed, false);
    assert.equal(reopened.snapshot().running, false);
    assert.equal(reopened.snapshot().pending.linkId, f.sent[0].linkId);
    await f.step(reopened);
    assert.equal(f.sent.length, 1, "restart reconciles without resending");
  }
});

test("armed Live Poloq journals and reconciles OUSDT before applying protective exits", async t => {
  for (const market of ["spot", "futures"]) {
    const f = setup(t, { market, symbol: "OUSDT", strategy: "poloq", poloqFlow: { isFresh: () => true } });
    f.book.configure(config);
    f.book.start(true, true);
    await f.book.tick();
    const entry = f.sent[0];
    assert.equal(entry.symbol, "OUSDT");
    assert.equal(entry.side, market === "spot" ? "Buy" : "Sell");
    const qty = Number(entry.qty);
    const entryFee = market === "spot" ? .001 : .05;
    f.fill({ qty, fee: entryFee, feeCurrency: market === "spot" ? "O" : "USDT" });
    f.setFunds(market === "spot" ? { spot: qty - entryFee } : { futures: { qty, side: "short" } });
    const entered = await f.step();
    assert.equal(entered.position.symbol, "OUSDT");
    assert.equal(entered.pending, null);
    assert.equal(entered.orders[0].symbol, "OUSDT");
    f.book.stop();
    assert.equal(f.book.snapshot().poloqArmed, false);
    f.setPrice(market === "spot" ? 24 : 26);
    await f.step();
    const closing = f.sent[1];
    assert.equal(closing.symbol, "OUSDT");
    assert.equal(closing.side, market === "spot" ? "Sell" : "Buy");
    assert.equal(closing.reduceOnly, market === "futures");
    f.fill({ qty: Number(closing.qty), fee: .05 });
    f.setFunds({});
    const closed = await f.step();
    assert.equal(closed.position, null);
    assert.equal(closed.pending, null);
    assert.equal(closed.orders[0].symbol, "OUSDT");
    assert.ok(closed.orders[0].netPnl < 0);
    assert.equal(f.sent.length, 2);
    f.book.close();
    const reopened = f.create();
    assert.equal(reopened.snapshot().poloqArmed, false);
    assert.equal(reopened.snapshot().orders[0].symbol, "OUSDT");
    assert.equal(reopened.snapshot().position, null);
  }
});

test("armed Live Poloq blocks a signal that expires during preflight", async t => {
  let fresh = true;
  const f = setup(t, { strategy: "poloq", poloqFlow: { isFresh: () => fresh } });
  const quote = f.bybit.tradingQuote;
  f.bybit.tradingQuote = async (...args) => {
    fresh = false;
    return quote(...args);
  };
  f.book.configure(config);
  f.book.start(true, true);
  await f.book.tick();
  assert.deepEqual(f.sent, []);
  assert.equal(f.book.snapshot().pending, null);
  assert.equal(f.book.snapshot().reasonCode, "poloq-flow-stale");
});

test("Demo rechecks Poloq flow after refreshing the execution quote", async t => {
  let fresh = true;
  const poloqFlow = { isFresh: () => fresh };
  const f = setup(t, { environment: "demo-trading", market: "futures", strategy: "poloq", poloqFlow });
  const quote = f.bybit.tradingQuote;
  f.bybit.tradingQuote = async (...args) => {
    fresh = false;
    return quote(...args);
  };
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  assert.equal(f.book.snapshot().pending, null);
  assert.deepEqual(f.sent, []);
  f.bybit.tradingQuote = quote;
  fresh = true;
  await f.step();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].target, "demo-trading");
});

test("a lost POST response is reconciled after restarting without replaying or automatically arming", async t => {
  const f = setup(t, { environment: "demo-trading", patch: { submitError: "BYBIT_UNAVAILABLE" } });
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  const linkId = f.sent[0].linkId;
  f.book.close();
  const reopened = f.create();
  assert.equal(reopened.snapshot().running, false);
  assert.equal(reopened.snapshot().pending.linkId, linkId);
  await f.step();
  assert.equal(f.sent.length, 1);
  f.fill({ status: "Cancelled", qty: 0 });
  const view = await f.step();
  assert.equal(view.pending, null);
  assert.equal(view.orders[0].status, "Cancelled");
  assert.equal(view.running, false);
  assert.equal(f.sent.length, 1);
});

test("linear Futures sends a 1× short, triggers its daily loss limit, and submits a reduce-only Buy", async t => {
  const f = setup(t, { market: "futures", environment: "demo-trading" });
  f.book.configure({ ...config, dailyLossLimit: 3, stopLossPct: 2, slippageBps: 0 });
  f.book.start(true);
  await f.book.tick();
  assert.equal(f.sent[0].side, "Sell");
  f.fill({ qty: 4, fee: 0.05 });
  f.setFunds({ futures: { qty: 4, side: "short" } });
  await f.step();
  f.setPrice(26);
  await f.step();
  assert.equal(f.sent[1].side, "Buy");
  assert.equal(f.sent[1].reduceOnly, true);
  f.fill({ qty: 4, fee: 0.05 });
  f.setFunds({});
  const view = await f.step();
  assert.equal(view.position, null);
  assert.ok(Math.abs(view.netToday + 4.10) < 1e-10);
  assert.equal(view.status, "day-limit");
  await f.step();
  assert.equal(f.sent.length, 2);
});

test("stop during an asynchronous preflight prevents all new orders", async t => {
  const f = setup(t);
  let resolve;
  let entered;
  const reached = new Promise(done => { entered = done; });
  f.bybit.tradingAccount = () => { entered(); return new Promise(done => { resolve = done; }); };
  f.book.configure(config);
  f.book.start(true);
  const task = f.book.tick();
  await reached;
  assert.equal(f.book.stop().running, false);
  resolve({ availableQuote: 1000, baseBalance: 0, hasOpenOrders: false });
  await task;
  assert.equal(f.sent.length, 0);
  assert.equal(f.book.snapshot().pending, null);
});

test("external Futures exposure prevents placing an order on the same symbol", async t => {
  const f = setup(t, { market: "futures" });
  f.setFunds({ futures: { qty: 1, side: "long" } });
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  assert.equal(f.sent.length, 0);
  assert.equal(f.book.snapshot().status, "waiting");
});

test("a same-sized Futures replacement cannot be closed as owned exposure", async t => {
  const f = setup(t, { market: "futures" });
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  f.fill({ status: "Cancelled", qty: 3 });
  f.setFunds({ futures: { qty: 3, side: "short" } });
  await f.step();
  f.setPrice(28);
  f.setFunds({ futures: { qty: 3, side: "short", averagePrice: 25, seq: "9" } });
  await f.step();
  assert.equal(f.sent.length, 1);
  const view = f.book.snapshot();
  assert.equal(view.reasonCode, "position-mismatch");
  assert.equal(view.performance.unrealizedPnl, null);
  assert.equal(view.performance.estimatedNetPnl, null);
});

test("a sub-minimum Spot fill stays visible as unsold dust and books its conservative cost", async t => {
  const f = setup(t);
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  f.fill({ status: "Cancelled", qty: 0.05, fee: 0.001 });
  f.setFunds({ spot: 0.05 });
  await f.step();
  const book = await f.step();
  assert.equal(book.position, null);
  assert.equal(book.orders[0].dustQty, 0.05);
  assert.equal(book.netToday, -1.251);
  assert.equal(book.performance.realizedPnl, -1.251);
  assert.equal(book.performance.estimatedNetPnl, -1.251);
  assert.equal(book.reasonCode, "spot-dust");
  assert.equal(f.sent.length, 1);
});

test("Spot entry near the venue minimum is withheld to reserve a sellable quantity at stop loss", async t => {
  const f = setup(t);
  f.book.configure({ ...config, orderLimit: 5.01 });
  f.book.start(true);
  const task = await f.book.tick();
  assert.equal(task, undefined);
  assert.equal(f.book.snapshot().reasonCode, "order-minimum");
  assert.equal(f.sent.length, 0);
});

test("an unmatched UID after a lost POST is blocked before private lookup", async t => {
  const f = setup(t, { patch: { submitError: "BYBIT_UNAVAILABLE" } });
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  f.book.close();
  const reopened = f.create();
  f.setUid("124");
  f.bybit.tradingFind = () => { assert.fail("order lookup must not use a different account"); };
  const view = await f.step(reopened);
  assert.equal(view.reasonCode, "account-mismatch");
  assert.equal(view.pending.linkId, f.sent[0].linkId);
  assert.equal(f.sent.length, 1);
});

test("Spot target activates a persistent upward trailing stop without submitting a take-profit order", async t => {
  const f = setup(t);
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  f.fill({ status: "Cancelled", qty: 3 });
  f.setFunds({ spot: 3 });
  const entry = await f.step();
  assert.equal(entry.position.stopPrice, 24.5);
  assert.equal(entry.position.goalPrice, 26);
  assert.equal(entry.position.trailActive, false);
  f.setPrice(26);
  const atGoal = await f.step();
  assert.equal(f.sent.length, 1);
  assert.ok(atGoal.position.trailActive);
  assert.equal(atGoal.position.goalProtected, false);
  assert.equal(atGoal.position.stopPrice, 25.74);
  f.setPrice(27);
  const ahead = await f.step();
  assert.ok(ahead.position.goalProtected);
  assert.equal(ahead.position.stopPrice, 26.73);
  f.book.close();
  const restarted = f.create();
  assert.equal(restarted.snapshot().position.stopPrice, 26.73);
  assert.equal(restarted.snapshot().running, false);
  restarted.start(true);
  f.setPrice(26.9);
  assert.equal((await f.step()).position.stopPrice, 26.73);
  assert.equal(f.sent.length, 1);
  f.setPrice(26.5);
  const reversal = await f.step();
  assert.equal(f.sent[1].side, "Sell");
  assert.equal(reversal.pending.reason, "trailing-stop");
});

test("Futures short trails downward without relaxing when price rises and closes reduce-only", async t => {
  const f = setup(t, { market: "futures", environment: "demo-trading" });
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  f.fill({ status: "Cancelled", qty: 3 });
  f.setFunds({ futures: { qty: 3, side: "short" } });
  assert.equal((await f.step()).position.stopPrice, 25.5);
  f.setPrice(24);
  const atGoal = await f.step();
  assert.equal(atGoal.position.trailActive, true);
  assert.ok(Math.abs(atGoal.position.stopPrice - 24.24) < 1e-12);
  assert.equal(f.sent.length, 1);
  f.setPrice(23.5);
  const lower = await f.step();
  assert.ok(Math.abs(lower.position.stopPrice - 23.735) < 1e-12);
  assert.equal(lower.position.goalProtected, true);
  f.setPrice(23.6);
  assert.equal((await f.step()).position.stopPrice, lower.position.stopPrice);
  f.setPrice(23.8);
  const reversal = await f.step();
  assert.equal(reversal.pending.reason, "trailing-stop");
  assert.equal(f.sent[1].side, "Buy");
  assert.equal(f.sent[1].reduceOnly, true);
});

test("leveraged Demo Futures persists the trailing take profit and submits a reduce-only close on fallback", async t => {
  const f = setup(t, { market: "futures", environment: "demo-trading" });
  f.bybit.linearRiskSpec = async symbol => ({ symbol, time: f.now(), minLeverage: 1, maxLeverage: 10,
    leverageStep: 1, maintenanceMarginPct: 0.5 });
  f.setFunds({ futures: { qty: 0, leverage: 5 } });
  f.book.configure({ ...config, leverage: 5, maxHoldMinutes: 2880, trailActivationPct: 1, trailingTakeProfitPct: 0.3 });
  f.book.start(true);
  await f.book.tick();
  assert.equal(f.sent.length, 1);
  const qty = Number(f.sent[0].qty);
  f.fill({ qty });
  f.setFunds({ futures: { qty, side: "short", leverage: 5 } });
  assert.equal((await f.step()).position.trailingTakeProfitPrice, null);
  f.setPrice(24.5);
  const armed = await f.step();
  assert.equal(armed.position.trailingTakeProfitPct, 0.3);
  assert.equal(armed.position.maxHoldMinutes, 2880);
  assert.ok(armed.position.trailingTakeProfitPrice < 25);
  f.book.close();
  const reopened = f.create();
  assert.equal(reopened.snapshot().position.trailingTakeProfitPrice, armed.position.trailingTakeProfitPrice);
  reopened.start(true);
  f.setPrice(24.6);
  const reversal = await f.step(reopened);
  assert.equal(reversal.pending.reason, "trailing-take-profit");
  assert.equal(f.sent[1].target, "demo-trading");
  assert.equal(f.sent[1].side, "Buy");
  assert.equal(f.sent[1].reduceOnly, true);
});

test("a protective exit remains requested after a partial or cancelled IOC, even if the quote rebounds", async t => {
  const f = setup(t);
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  f.fill({ status: "Cancelled", qty: 3 });
  f.setFunds({ spot: 3 });
  await f.step();
  f.setPrice(24);
  const trigger = await f.step();
  assert.equal(trigger.pending.reason, "stop-loss");
  f.fill({ status: "Cancelled", qty: 0 });
  await f.step();
  f.setPrice(25);
  const retry = await f.step();
  assert.notEqual(retry.pending.linkId, trigger.pending.linkId);
  assert.equal(retry.pending.reason, "stop-loss");
  f.fill({ status: "Cancelled", qty: 1 });
  f.setFunds({ spot: 2 });
  const partial = await f.step();
  assert.equal(partial.position.qty, 2);
  const next = await f.step();
  assert.equal(next.pending.reason, "stop-loss");
  assert.equal(f.sent[3].qty, "2");
});

test("a small known Spot residue still allows a later signal without selling the residual", async t => {
  const f = setup(t);
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  f.fill({ status: "Cancelled", qty: 3, fee: 0.0005, feeCurrency: "EXAMPLE" });
  f.setFunds({ spot: 2.9995 });
  await f.step();
  f.setPrice(28);
  await f.step();
  f.setPrice(27);
  await f.step();
  assert.equal(f.sent[1].qty, "2.999");
  f.fill({ qty: 2.999 });
  f.setFunds({ spot: 0.0005 });
  const flat = await f.step();
  assert.equal(flat.position, null);
  assert.ok(Math.abs(flat.orders[0].dustQty - 0.0005) < 1e-12);
  for (let minute = 0; minute < 15 && f.sent.length === 2; minute++) await f.step();
  assert.equal(f.sent[2].side, "Buy");
});

test("Bybit holds a confirmed position until its pinned deadline across a config change and restart", async t => {
  const f = setup(t, { environment: "demo-trading" });
  assert.throws(() => f.book.configure({ ...config, maxHoldMinutes: 241 }), { code: "VALIDATION_ERROR" });
  assert.equal(f.book.configure({ ...config, maxHoldMinutes: 120 }).config.maxHoldMinutes, 120);
  f.book.start(true);
  await f.book.tick();
  const opening = f.now();
  f.fill({ status: "Cancelled", qty: 3 });
  f.setFunds({ spot: 3 });
  await f.step();
  f.book.close();
  const restored = f.create();
  assert.equal(restored.snapshot().position.holdDeadline, opening + 120 * 60_000);
  restored.configure(config);
  assert.equal(restored.snapshot().config.maxHoldMinutes, 60);
  restored.start(true);
  await f.step(restored, 59 * 60_000);
  assert.equal(f.sent.length, 1);
  await f.step(restored, 60 * 60_000);
  assert.equal(f.sent.length, 2);
  assert.equal(restored.snapshot().pending.reason, "time-limit");
});

test("Futures explains why an eligible pair in Hedge mode is skipped and submits no order", async t => {
  const f = setup(t, { market: "futures" });
  const events = [];
  f.book.log = (type, details) => events.push({ type, ...details });
  f.bybit.tradingAccount = async () => ({ availableQuote: 0, hasOpenOrders: false,
    marginMode: "ISOLATED_MARGIN", positionMode: "hedge", position: null });
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  const view = f.book.snapshot();
  assert.equal(view.reasonCode, "futures-hedge-mode");
  assert.match(view.lastScan.reason, /Hedge.*One-Way/);
  assert.equal(view.pending, null);
  assert.deepEqual(f.sent, []);
  assert.ok(events.some(event => event.type === "state-transition" && event.reasonCode === "futures-hedge-mode"
    && event.symbol === "EXAMPLEUSDT"));
});

test("isolated Futures Hedge short pins the correct slot through entry, restart and reduce-only exit", async t => {
  const f = setup(t, { market: "futures", environment: "demo-trading" });
  const flat = idx => ({ qty: 0, side: null, positionIdx: idx, leverage: 1, autoAddMargin: false, averagePrice: null, seq: null });
  let positions = [flat(1), flat(2)];
  f.bybit.tradingAccount = async () => ({ availableQuote: 1000, hasOpenOrders: false,
    marginMode: "ISOLATED_MARGIN", positionMode: "hedge", position: null, positions });
  const find = f.bybit.tradingFind, expected = [];
  f.bybit.tradingFind = (...args) => { expected.push(args[3].expected); return find(...args); };
  f.book.configure({ ...config, slippageBps: 0 });
  f.book.start(true);
  await f.book.tick();
  assert.equal(f.sent[0].side, "Sell");
  assert.equal(f.sent[0].positionIdx, 2);
  const qty = Number(f.sent[0].qty);
  f.fill({ qty });
  positions = [flat(1), { ...flat(2), qty, side: "short", averagePrice: 25, seq: "1" }];
  await f.step();
  assert.equal(expected[0].positionIdx, 2);
  assert.equal(f.book.snapshot().position.positionIdx, 2);
  f.book.close();
  const restored = f.create();
  assert.equal(restored.snapshot().position.positionIdx, 2);
  // External exposure in the opposite slot blocks automatic operation.
  positions = [{ ...flat(1), side: "long", qty: 1, averagePrice: 25, seq: "10" }, positions[1]];
  restored.requestClose(true);
  await f.step(restored);
  assert.equal(f.sent.length, 1);
  positions[0] = flat(1);
  await f.step(restored);
  assert.equal(f.sent[1].positionIdx, 2);
  assert.equal(f.sent[1].side, "Buy");
  assert.equal(f.sent[1].reduceOnly, true);
  f.fill({ qty });
  positions = [flat(1), flat(2)];
  const final = await f.step(restored);
  assert.equal(expected.at(-1).positionIdx, 2);
  assert.equal(final.position, null);
});

test("a throttled market scan records the real error and waits before another scan", async t => {
  const f = setup(t, { environment: "demo-trading" });
  const events = [];
  let scans = 0;
  f.book.log = (type, details) => events.push({ type, ...details });
  f.book.scanner.scan = async () => {
    scans++;
    return { time: null, checked: 0, candidates: [], errorCode: "BYBIT_RATE_LIMITED" };
  };
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  const view = await f.step(f.book, 15_000);
  assert.equal(view.reasonCode, "rate-limit");
  assert.equal(scans, 1);
  assert.equal(f.sent.length, 0);
  assert.equal(events.filter(event => event.type === "scan-complete").length, 0);
  assert.ok(events.some(event => event.market === "spot" && event.errorCode === "BYBIT_RATE_LIMITED"));
});

test("failed quote reads are excluded from exchange scan completion logs", async t => {
  const f = setup(t, { environment: "demo-trading" });
  const events = [];
  f.book.log = (type, details) => events.push({ type, ...details });
  f.bybit.spotTickers = async () => { throw Object.assign(new Error("unavailable"), { code: "BYBIT_UNAVAILABLE" }); };
  f.book.scanner = new ExchangeScanner({ market: "spot", bybit: () => f.bybit, now: f.now });
  f.book.configure(config);
  f.book.start(true);
  await f.book.tick();
  await f.step();
  await f.step();
  assert.equal(f.sent.length, 0);
  assert.equal(events.filter(event => event.type === "scan-complete").length, 0);
  assert.equal(events.filter(event => event.type === "scan-error" && event.errorCode === "BYBIT_UNAVAILABLE").length, 3);
  f.book.scanner.scan = async () => ({ time: f.now(), checked: 2, candidates: [], reason: "No signal" });
  await f.step();
  const complete = events.filter(event => event.type === "scan-complete");
  assert.equal(complete.length, 1);
  assert.equal(complete[0].eligible, 0);
  assert.equal(complete[0].complete, true);
});

test("Live scan logs record fixed Poloq rejection reasons without leaking arbitrary response fields", async t => {
  const f = setup(t, { market: "futures", strategy: "poloq" });
  const directory = mkdtempSync(join(tmpdir(), "poloqp-short-symbol-diagnostic-"));
  const log = new DiagnosticLog(directory, { now: f.now });
  t.after(() => { log.close(); rmSync(directory, { recursive: true, force: true }); });
  f.book.log = (type, details) => log.record(type, details);
  f.book.scanner.scan = async () => ({ time: f.now(), checked: 2, candidates: [], reason: "unknown content",
    reviewed: [
      { symbol: "OUSDT", side: "short", eligible: false, costPct: .3, strategy: "poloq",
        reason: "Poloq strategy: zbieranie pełnego 3-minutowego okna transakcji WebSocket.",
        secret: "mock-private-diagnostic-secret" },
      { symbol: "AAAUSDT", side: "long", eligible: false, costPct: .3, strategy: "poloq",
        reason: "Poloq strategy: uczę się skuteczności w tej porze tygodnia (minimum 30 historycznych pomiarów)." }
    ] });
  f.book.configure(config);
  f.book.start(true, true);
  await f.book.tick();
  const text = readFileSync(join(directory, readdirSync(directory).find(name => name.endsWith(".jsonl"))), "utf8");
  assert.doesNotMatch(text, /mock-private-diagnostic-secret|unknown content/);
  const event = text.trim().split("\n").map(line => JSON.parse(line)).find(line => line.type === "scan-complete");
  assert.equal(event.details.analyzed, 2);
  assert.equal(event.details.eligible, 0);
  assert.deepEqual(event.details.candidates?.map(({ symbol, side, eligible, reasonCode }) => ({ symbol, side, eligible, reasonCode })), [
    { symbol: "OUSDT", side: "short", eligible: false, reasonCode: "poloq-window-incomplete" },
    { symbol: "AAAUSDT", side: "long", eligible: false, reasonCode: "poloq-insufficient-research" }
  ]);
  assert.deepEqual(f.sent, []);
});



test("Stop pauses Futures entries but keeps protective reduce-only exits active until flat", async t => {
  const f = setup(t, { market: "futures", environment: "demo-trading" });
  f.book.configure({ ...config, dailyLossLimit: 10, slippageBps: 0 });
  f.book.start(true);
  await f.book.tick();
  f.fill({ qty: 4, fee: 0.05 });
  f.setFunds({ futures: { qty: 4, side: "short" } });
  await f.step();
  assert.ok(f.book.snapshot().position);
  const paused = f.book.stop();
  assert.equal(paused.running, false);
  assert.equal(paused.protecting, true);
  assert.equal(paused.status, "protecting");
  assert.throws(() => f.book.configure(config), { code: "VALIDATION_ERROR" });
  f.setPrice(25.5); // Initial 2% stop for a short opened at 25 USDT
  const exit = await f.step();
  assert.equal(exit.pending.kind, "close");
  assert.equal(exit.pending.reason, "stop-loss");
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].side, "Buy");
  assert.equal(f.sent[1].reduceOnly, true);
  f.fill({ qty: 4, fee: 0.05 });
  f.setFunds({});
  const flat = await f.step();
  assert.equal(flat.position, null);
  assert.equal(flat.protecting, false);
  assert.equal(flat.running, false);
  await f.step();
  assert.equal(f.sent.length, 2, "pausing did not rearm entries after exit");
});

test("Stop during a Spot entry submission keeps the acknowledgement and protects its eventual fill", async t => {
  const f = setup(t, { environment: "demo-trading" });
  f.book.configure({ ...config, slippageBps: 0 });
  const { started, response } = deferSubmission(f);
  f.book.start(true);
  const ticking = f.book.tick();
  const signal = await started;
  const paused = f.book.stop();
  response.resolve();
  await ticking;
  assert.equal(paused.pending.kind, "open");
  assert.equal(paused.protecting, true);
  assert.equal(signal.aborted, false);
  assert.equal(f.book.snapshot().pending.orderId, "order-1");
  f.fill({ qty: 4, fee: 0.004, feeCurrency: "EXAMPLE" });
  f.setFunds({ spot: 3.996 });
  const opened = await f.step();
  assert.equal(opened.position.qty, 3.996);
  assert.equal(opened.protecting, true);
  f.setPrice(24.49);
  const exiting = await f.step();
  assert.equal(exiting.pending.kind, "close");
  assert.equal(exiting.pending.reason, "stop-loss");
  assert.equal(f.sent[1].side, "Sell");
  assert.equal(f.sent[1].qty, "3.996");
  f.fill({ qty: 3.996, fee: 0.07 });
  f.setFunds({});
  const flat = await f.step();
  assert.equal(flat.position, null);
  assert.equal(flat.protecting, false);
  assert.equal(flat.running, false);
});

test("Stop before saving an entry intent cancels the last read and prevents submission", async t => {
  const f = setup(t, { environment: "demo-trading" });
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const quote = f.bybit.tradingQuote;
  f.bybit.tradingQuote = async (...args) => {
    started.resolve(args[2].signal);
    await reply.promise;
    return quote(...args);
  };
  f.book.configure(config);
  f.book.start(true);
  const ticking = f.book.tick();
  const signal = await started.promise;
  f.book.stop();
  reply.resolve();
  await ticking;
  assert.equal(signal.aborted, true);
  assert.equal(f.book.snapshot().pending, null);
  assert.equal(f.sent.length, 0);
});

test("Stop during a protective Futures submit records a definite rejection and retries the exit", async t => {
  const f = setup(t, { market: "futures", environment: "demo-trading" });
  f.book.configure({ ...config, slippageBps: 0 });
  f.book.start(true);
  await f.book.tick();
  f.fill({ qty: 4, fee: 0.05 });
  f.setFunds({ futures: { qty: 4, side: "short" } });
  await f.step();
  f.setPrice(26);
  const { started, response } = deferSubmission(f);
  const submitting = f.step();
  await started;
  f.book.stop();
  response.reject(Object.assign(new Error("Order rejected"), { code: "BYBIT_ORDER_REJECTED", exchangeCode: 110017 }));
  const rejected = await submitting;
  assert.equal(rejected.pending, null);
  assert.equal(rejected.protecting, true);
  assert.equal(rejected.orders[0].status, "Rejected");
  const retried = await f.step();
  assert.equal(retried.pending.reason, "stop-loss");
  assert.equal(f.sent[2].reduceOnly, true);
  assert.notEqual(f.sent[2].linkId, f.sent[1].linkId);
});

test("After restart, Refresh then Stop leaves an outstanding position unarmed", async t => {
  const f = setup(t, { market: "futures", environment: "demo-trading" });
  f.book.configure({ ...config, slippageBps: 0 });
  f.book.start(true);
  await f.book.tick();
  f.fill({ qty: 4, fee: 0.05 });
  f.setFunds({ futures: { qty: 4, side: "short" } });
  await f.step();
  f.book.stop();
  f.book.close();
  const reopened = f.create();
  assert.equal(reopened.snapshot().running, false);
  assert.equal(reopened.snapshot().protecting, false);
  assert.equal(reopened.refresh().status, "checking");
  assert.equal(reopened.stop().protecting, false);
  f.setPrice(26);
  await f.step();
  assert.equal(f.sent.length, 1, "an unarmed restart must not place an order");
  assert.equal(reopened.snapshot().position.qty, 4);
});

test("Futures refresh checks BTCUSDT using reads, reports Hedge and never submits an order", async t => {
  const f = setup(t, { market: "futures" });
  const seen = [];
  for (const [method, symbolIndex] of [["tradingInstrument", 1], ["tradingAccount", 3], ["tradingQuote", 1]]) {
    const original = f.bybit[method];
    f.bybit[method] = async (...args) => {
      const symbol = args[symbolIndex];
      seen.push([method, symbol]);
      const result = await original(...args);
      if (method === "tradingQuote") return { ...result, symbol };
      if (method === "tradingAccount") return { ...result, positionMode: "hedge", position: null };
      return result;
    };
  }
  f.book.refresh();
  const status = await f.step();
  assert.deepEqual(seen, [["tradingInstrument", "BTCUSDT"], ["tradingAccount", "BTCUSDT"], ["tradingQuote", "BTCUSDT"]]);
  assert.equal(status.reasonCode, "futures-hedge-mode");
  assert.equal(status.running, false);
  assert.equal(status.pending, null);
  assert.equal(f.sent.length, 0);
});

test("Refresh shows the bounded read failure until a complete read succeeds", async t => {
  const f = setup(t);
  const readAccount = f.bybit.tradingAccount;
  const readQuote = f.bybit.tradingQuote;
  const events = [];
  f.book.log = (type, details) => events.push({ type, details });
  f.bybit.tradingQuote = async (market, symbol) => ({ ...await readQuote(market, symbol), symbol });
  f.bybit.tradingAccount = async () => {
    throw Object.assign(new Error("private message"), { code: "BYBIT_UNAVAILABLE", readStage: "wallet", exchangeCode: 10001 });
  };
  f.book.refresh();
  const failed = await f.step();
  assert.deepEqual(failed.lastReadFailure, { code: "BYBIT_UNAVAILABLE", readStage: "wallet", exchangeCode: 10001 });
  assert.deepEqual(events.at(-1), { type: "operation-error", details: { environment: "live-trading", market: "spot",
    operation: "tick", errorCode: "BYBIT_UNAVAILABLE", readStage: "wallet", exchangeCode: 10001 } });
  f.bybit.tradingAccount = readAccount;
  f.book.refresh();
  const succeeded = await f.step();
  assert.equal(succeeded.status, "stopped");
  assert.equal(succeeded.reasonCode, "entry-read-ready");
  assert.equal(succeeded.lastReadFailure, null);
  assert.equal(f.sent.length, 0);
});

test("Stop while reconciling an entry after restart does not arm its eventual fill", async t => {
  const f = setup(t, { environment: "demo-trading" });
  f.book.configure({ ...config, slippageBps: 0, maxHoldMinutes: 90 });
  f.book.start(true);
  await f.book.tick();
  f.book.close();
  const reopened = f.create();
  assert.equal(reopened.snapshot().pending.kind, "open");
  assert.equal(reopened.snapshot().config.maxHoldMinutes, 90);
  assert.equal(reopened.stop().protecting, false);
  f.fill({ qty: 4, fee: 0.05 });
  f.setFunds({ spot: 4 });
  const settled = await f.step();
  assert.equal(settled.position.maxHoldMinutes, 90);
  assert.equal(settled.protecting, false);
  f.setPrice(24);
  await f.step();
  assert.equal(f.sent.length, 1);
});


test("lost Live API identity disables claimed protection without sending exits", async t => {
  const f = setup(t, { market: "futures", environment: "live-trading" });
  f.book.configure({ ...config, slippageBps: 0 });
  f.book.start(true);
  await f.book.tick();
  f.fill({ qty: 4, fee: 0.05 });
  f.setFunds({ futures: { qty: 4, side: "short" } });
  const settled = await f.step();
  assert.ok(settled.position);
  assert.equal(f.book.stop().protecting, true);
  f.bybit.tradingIdentity = async () => {
    throw Object.assign(new Error("Unauthorized"), { code: "LIVE_AUTH" });
  };
  const errored = await f.step();
  assert.equal(errored.running, false);
  assert.equal(errored.protecting, false);
  assert.equal(errored.status, "error");
  assert.equal(errored.reasonCode, "key-error");
  assert.equal(f.book.stop().protecting, false);
  assert.equal(f.sent.length, 1);
});

test("a fatal write failure disables local protection and prevents further orders", async t => {
  const f = setup(t, { market: "futures", environment: "demo-trading" });
  f.book.configure({ ...config, slippageBps: 0 });
  f.book.start(true);
  await f.book.tick();
  f.fill({ qty: 4, fee: 0.05 });
  f.setFunds({ futures: { qty: 4, side: "short" } });
  await f.step();
  f.book.stop();
  f.setPrice(26);
  f.book.store.save = () => { throw new Error("Write failed"); };
  const failed = await f.step();
  assert.equal(failed.running, false);
  assert.equal(failed.protecting, false);
  assert.equal(failed.status, "error");
  assert.equal(failed.reasonCode, "storage-error");
  assert.throws(() => f.book.tick(), { code: "STORAGE_ERROR", fatal: true });
  assert.equal(f.sent.length, 1);
});

test("leveraged Futures requires verified isolated slots, risk tier and a second account read before entry", async t => {
  const f = setup(t, {market:"futures"});
  let changed = 0;
  let confirmed = false;
  const account = f.bybit.tradingAccount;
  f.bybit.tradingAccount = async (...args) => {
    const view = await account(...args);
    view.position.leverage = confirmed ? 5 : 1;
    return view;
  };
  f.bybit.linearRiskSpec = async symbol => ({symbol, time:f.now(), minLeverage:1, maxLeverage:10, leverageStep:1, maintenanceMarginPct:0.5});
  f.bybit.tradingLeverage = async (venue, _credentials, symbol, leverage) => {
    assert.equal(venue,"live-trading"); assert.equal(symbol,"EXAMPLEUSDT"); assert.equal(leverage,5); changed++;
  };
  f.book.configure({...config,leverage:5});
  f.book.start(true);
  await f.book.tick();
  assert.equal(changed,1);
  assert.equal(f.sent.length,0);
  confirmed = true;
  await f.step(f.book, 900000);
  assert.equal(f.sent.length,1);
  assert.equal(changed,1);
});
