"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { setImmediate } = require("node:timers/promises");
const { TradingService } = require("../backend/service");

const quote = (time, values = {}) => ({ price: 49998, bid: 49995, ask: 50000, time, ...values });
const market = (type, fields = {}) => ({ type, environment: "paper-market", market: "spot", ...fields });
const book = (service, environment = "paper-market") => service.dispatch({ type: "snapshot", environment });

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-market-test-"));
  let clock = 1795117200000;
  let elapsed = 0;
  let produceQuote = () => quote(clock);
  const dependencies = {
    now: () => clock,
    monotonicNow: () => elapsed,
    bybit: { quote: async marketName => produceQuote(marketName), demoAccount: async () => assert.fail("Unexpected Demo request") },
    readCredentials: async () => null,
    ...options
  };
  let service = new TradingService(root, dependencies);
  t.after(() => {
    service.close();
    assert.equal(path.dirname(root), os.tmpdir());
    assert.ok(path.basename(root).startsWith("poloqp-market-test-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    get service() { return service; },
    time: () => clock,
    elapse(milliseconds) { clock += milliseconds; elapsed += milliseconds; },
    adjustWall(milliseconds) { clock += milliseconds; },
    answer(getQuote) { produceQuote = getQuote; },
    restart() { service.close(); service = new TradingService(root, dependencies); },
    async finish() { await setImmediate(); service.tick(); },
    async sample(fields) { service.dispatch(market("step", fields)); await this.finish(); }
  };
}

test("market Paper starts without a fabricated price and fills long at ask and bid", async t => {
  const f = fixture(t);
  const initialSynthetic = book(f.service, "paper");
  assert.equal(book(f.service).accounts.spot, null);
  assert.throws(() => f.service.dispatch(market("open", { side: "long" })), { code: "QUOTE_REQUIRED" });
  await f.sample();
  assert.equal(book(f.service).feed.spot.status, "fresh");
  assert.equal(book(f.service).accounts.spot.price, 49998);
  f.service.dispatch(market("open", { side: "long" }));
  assert.equal(book(f.service).accounts.spot.position.entry, 50000);
  assert.equal(book(f.service).figures.spot.unrealized, -2.0999);
  f.service.dispatch(market("close"));
  const trade = book(f.service).accounts.spot.trades[0];
  assert.equal(trade.exit, 49995);
  assert.equal(trade.fees, 1.9999);
  assert.equal(trade.pnl, -2.0999);
  assert.equal(book(f.service).accounts.futures, null);
  assert.deepEqual(book(f.service, "paper"), initialSynthetic);
});

test("cached quotes and positions survive restart, but only a new session quote enables fills", async t => {
  const f = fixture(t);
  await f.sample();
  f.service.dispatch(market("open", { side: "long" }));
  const previous = book(f.service);
  f.restart();
  const restored = book(f.service);
  assert.deepEqual(restored.accounts, previous.accounts);
  assert.deepEqual(restored.quotes, previous.quotes);
  assert.equal(restored.feed.spot.status, "stale");
  assert.equal(restored.running.spot, false);
  assert.throws(() => f.service.dispatch(market("close")), { code: "QUOTE_REQUIRED" });
  // The same server timestamp is not enough to re-arm a session.
  await f.sample();
  assert.equal(book(f.service).accounts.spot.step, previous.accounts.spot.step);
  assert.throws(() => f.service.dispatch(market("close")), { code: "QUOTE_REQUIRED" });
  f.elapse(5000);
  await f.sample();
  assert.equal(f.service.dispatch(market("close")).accounts.spot.position, null);
});

test("stale, future and invalid quotes cannot update a book or permit a fill", async t => {
  const f = fixture(t);
  await f.sample();
  const before = book(f.service);
  f.elapse(16000);
  assert.equal(book(f.service).feed.spot.status, "stale");
  assert.throws(() => f.service.dispatch(market("open", { side: "long" })), { code: "QUOTE_REQUIRED" });
  for (const getQuote of [
    () => quote(f.time() - 16000),
    () => quote(f.time() + 5000),
    () => quote(f.time(), { bid: 50100, ask: 50000 }),
    () => { throw new Error("Private vendor diagnostics must not reach the interface"); }
  ]) {
    f.answer(getQuote);
    await f.sample();
    const after = book(f.service);
    assert.equal(after.feed.spot.status, "unavailable");
    assert.doesNotMatch(after.feed.spot.message, /Private vendor/);
    assert.deepEqual(after.accounts, before.accounts);
    assert.throws(() => f.service.dispatch(market("open", { side: "long" })), { code: "QUOTE_REQUIRED" });
    f.elapse(5000);
  }
});

test("turning the wall clock back cannot revive a quote or stall a new request", async t => {
  const f = fixture(t);
  await f.sample();
  f.elapse(16000);
  f.adjustWall(-15000);
  assert.equal(book(f.service).feed.spot.status, "stale");
  assert.throws(() => f.service.dispatch(market("open", { side: "long" })), { code: "QUOTE_REQUIRED" });
  // More than one poll interval elapsed even though the wall clock is only 1s ahead.
  await f.sample();
  assert.equal(book(f.service).feed.spot.status, "fresh");
});

test("configuring a tighter limit while offline cannot latch risk from a stale quote", async t => {
  const f = fixture(t);
  f.service.dispatch(market("configure", { patch: { risk: "high", size: 8000 } }));
  await f.sample();
  f.service.dispatch(market("open", { side: "long" }));
  f.elapse(5000);
  f.answer(() => quote(f.time(), { price: 49305, bid: 49300, ask: 49315 }));
  await f.sample();
  const loss = book(f.service).risks.spot.sessionLossPct;
  assert.ok(loss > 1 && loss < 2);
  f.elapse(16000);
  f.service.dispatch(market("configure", { patch: { sessionLossPct: 1 } }));
  assert.equal(book(f.service).accounts.spot.haltReason, "");
  f.answer(() => quote(f.time(), { price: 50007, bid: 50005, ask: 50010 }));
  await f.sample();
  assert.equal(book(f.service).risks.spot.allowed, true);
});

test("quote spread and stop use the executable side of the book", async t => {
  const f = fixture(t);
  f.answer(() => quote(f.time(), { bid: 48900 }));
  await f.sample();
  assert.throws(() => f.service.dispatch(market("open", { side: "long" })), { code: "ORDER_REJECTED" });
  f.elapse(5000);
  f.answer(() => quote(f.time()));
  await f.sample();
  f.service.dispatch(market("open", { side: "long" }));
  f.elapse(5000);
  f.answer(() => quote(f.time(), { price: 49200, bid: 48990, ask: 49100 }));
  await f.sample();
  const trade = book(f.service).accounts.spot.trades[0];
  assert.equal(trade.reason, "Stop loss");
  assert.equal(trade.exit, 48990);
});

test("a long gap restarts strategy warmup without losing Paper position protection", async t => {
  const f = fixture(t);
  await f.sample();
  f.service.dispatch(market("open", { side: "long" }));
  f.elapse(5000);
  await f.sample();
  assert.equal(book(f.service).accounts.spot.prices.length, 2);
  f.elapse(20000);
  f.answer(() => quote(f.time(), { price: 49002, bid: 48900, ask: 48902 }));
  await f.sample();
  const account = book(f.service).accounts.spot;
  assert.deepEqual(account.prices, [49002]);
  assert.equal(account.trades[0].exit, 48900);
  assert.equal(account.trades[0].reason, "Stop loss");
});

test("finishing a pending market request after emergency stop cannot change the order book", async t => {
  const f = fixture(t);
  let resolveRequest;
  f.answer(() => new Promise(resolve => { resolveRequest = resolve; }));
  f.service.dispatch(market("run", { enabled: true }));
  f.service.dispatch(market("run", { environment: "paper", enabled: true }));
  await setImmediate();
  f.service.dispatch({ type: "kill", environment: "paper" });
  resolveRequest(quote(f.time()));
  await f.finish();
  assert.equal(book(f.service).accounts.spot, null);
  assert.equal(book(f.service).running.spot, false);
  assert.equal(book(f.service, "paper").running.spot, false);
  f.restart();
  assert.equal(book(f.service).halted, true);
  assert.equal(book(f.service, "paper").halted, true);
  f.service.dispatch({ type: "arm", environment: "paper-market" });
  assert.equal(book(f.service).halted, false);
  assert.equal(book(f.service, "paper").halted, true);
});

test("manual Demo read is isolated and refreshed data does not persist", async t => {
  const account = { time: 1795117200000, equityUsd: "1250", coins: [], positions: [] };
  let reads = 0;
  let calls = 0;
  const f = fixture(t, {
    readCredentials: async () => { reads++; return { key: "unit-test-key", secret: "unit-test-secret" }; },
    bybit: { demoAccount: async () => { calls++; return account; } }
  });
  assert.equal(book(f.service, "bybit-demo").demo.status, "idle");
  assert.throws(() => f.service.dispatch({ type: "refreshDemo", environment: "live" }), { code: "ENVIRONMENT_BLOCKED" });
  assert.equal(reads, 0);
  const command = { type: "refreshDemo", environment: "bybit-demo" };
  assert.equal(f.service.dispatch(command).demo.status, "refreshing");
  await f.finish();
  const s = book(f.service, "bybit-demo");
  assert.equal(reads, 1);
  assert.equal(calls, 1);
  assert.equal(s.capabilities.canTrade, false);
  assert.equal(s.accounts, null);
  assert.deepEqual(s.demo.account, account);
  assert.doesNotMatch(JSON.stringify(s), /unit-test-(key|secret)/);
  f.restart();
  assert.equal(book(f.service, "bybit-demo").demo.account, null);
});

test("missing credentials are reported without attempting a signed Demo call", async t => {
  const f = fixture(t);
  f.service.dispatch({ type: "refreshDemo", environment: "bybit-demo" });
  await f.finish();
  const view = book(f.service, "bybit-demo").demo;
  assert.equal(view.status, "unavailable");
  assert.equal(view.account, null);
  assert.match(view.message, /Menedżerze poświadczeń/);
});
