"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DemoOrders } = require("../backend/demo-orders");

const command = (type, extra = {}) => ({ type, ...extra });
const ticket = { side: "Buy", qty: "0.0002", price: "50000" };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-demo-orders-"));
  const sent = [];
  const remote = new Map();
  let account = "456";
  let now = 1800000000000;
  let time = 0;
  let createError = false;
  let identityError = null;
  let findError = null;
  let cancelError = null;
  let configured = true;
  let holdCreate;
  const credentials = { key: "private-test-key", secret: "private-test-secret" };
  const client = {
    async demoTradingIdentity(received) {
      assert.equal(received, credentials);
      if (identityError) throw Object.assign(new Error("private diagnostics"), { code: identityError });
      return account;
    },
    async spotOrderRules() {
      return { tickSize: "0.1", basePrecision: "0.000001", minOrderAmt: "5", maxLimitOrderQty: "230" };
    },
    async demoCreateOrder(_, details) {
      sent.push(["create", details]);
      if (holdCreate) await holdCreate;
      if (createError) throw Object.assign(new Error("private diagnostics"), { code: createError });
      return { orderId: "bybit-test-order" };
    },
    async demoCancelOrder(_, linkId) {
      sent.push(["cancel", linkId]);
      if (cancelError) throw Object.assign(new Error("private diagnostics"), { code: cancelError });
      return { orderId: "bybit-test-order" };
    },
    async demoFindOrder(_, linkId) {
      sent.push(["read", linkId]);
      if (findError) throw Object.assign(new Error("private diagnostics"), { code: findError });
      return remote.get(linkId) ?? null;
    }
  };
  const open = () => new DemoOrders(root, {
    bybit: () => client, now: () => now, monotonicNow: () => time, language: () => "pl",
    readCredentials: async profile => { assert.equal(profile, "demo-trading"); return credentials; },
    manageCredentials: async (profile, action) => {
      assert.equal(profile, "demo-trading");
      if (action === "save") configured = true;
      if (action === "remove") configured = false;
      return action === "status" ? { configured } : { configured, saved: action === "save", removed: action === "remove" };
    }
  });
  let manager = open();
  t.after(() => { manager.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    remote, sent, get now() { return now; }, failCreate(code = "NETWORK_ERROR") { createError = code; },
    failIdentity(code) { identityError = code; }, failFind(code) { findError = code; }, failCancel(code) { cancelError = code; },
    setAccount(value) { account = value; },
    hold(promise) { holdCreate = promise; },
    restart() { manager.close(); manager = open(); },
    dispatch: (type, extra) => manager.dispatch(command(type, extra)),
    async drain(milliseconds = 0) {
      now += milliseconds;
      time += milliseconds;
      for (let step = 0; step < 6; step++) { await new Promise(resolve => setImmediate(resolve)); manager.tick(); }
      return manager.snapshot();
    }
  };
}

test("a saved Demo key stays unverified until a successful read-only refresh, including zero orders", async t => {
  const f = fixture(t);
  assert.equal(f.dispatch("demoOrdersSnapshot").connection.verified, false);
  let state = await f.drain();
  assert.equal(state.connection.configured, true);
  assert.equal(state.connection.verified, false);
  assert.notEqual(state.connection.status, "ready");
  assert.match(state.connection.message, /Odśwież zlecenia/);
  f.dispatch("demoRefreshOrders");
  state = await f.drain();
  assert.equal(state.connection.verified, true);
  assert.equal(state.connection.status, "ready");
  assert.match(state.connection.message, /potwierdzone/);
  assert.equal(state.orders.length, 0);
  assert.equal(state.lastSyncAt, f.now);
  assert.deepEqual(f.sent, [], "verifying an empty book must not mutate the exchange");
});

test("auth, environment and permission failures clear verified state and a read-only retry recovers", async t => {
  const f = fixture(t);
  for (const code of ["DEMO_AUTH", "DEMO_KEY_ENVIRONMENT", "DEMO_TRADE_PERMISSION_REQUIRED",
    "DEMO_TRADING_CREDENTIALS_INVALID", "DEMO_TRADING_CREDENTIALS_UNAVAILABLE", "DEMO_TRADING_CREDENTIALS_MISSING"]) {
    f.dispatch("demoRefreshOrders");
    assert.equal((await f.drain()).connection.verified, true);
    f.failIdentity(code);
    f.dispatch("demoRefreshOrders");
    const state = await f.drain();
    assert.equal(state.connection.verified, false, code);
    assert.equal(state.connection.status, "error", code);
    assert.equal(state.connection.message, state.message, code);
    assert.ok(!JSON.stringify(state).includes("private"));
    f.failIdentity(null);
  }
  f.dispatch("demoRefreshOrders");
  assert.equal((await f.drain()).connection.verified, true);
  assert.deepEqual(f.sent, []);
});

test("saving, removing and restarting never reuse an earlier connection verification", async t => {
  const f = fixture(t);
  for (const action of ["save", "remove", "save"]) {
    f.dispatch("demoRefreshOrders");
    assert.equal((await f.drain()).connection.verified, true);
    assert.equal(f.dispatch("demoOrderConnection", { action }).connection.verified, false);
    const state = await f.drain();
    assert.equal(state.connection.verified, false);
    assert.equal(state.connection.configured, action !== "remove");
    assert.notEqual(state.connection.status, "ready");
  }
  f.dispatch("demoRefreshOrders");
  assert.equal((await f.drain()).connection.verified, true);
  f.restart();
  assert.equal(f.dispatch("demoOrdersSnapshot").connection.verified, false);
});

test("auth failure during create retains an unknown intent and invalidates the connection without retry", async t => {
  const f = fixture(t);
  f.failCreate("DEMO_KEY_ENVIRONMENT");
  f.dispatch("demoPlaceOrder", { order: ticket });
  const state = await f.drain();
  assert.equal(state.orders[0].status, "unknown");
  assert.equal(state.connection.verified, false);
  assert.equal(state.connection.status, "error");
  assert.equal(state.connection.message, state.message);
  assert.deepEqual(f.sent.map(([method]) => method), ["create"]);
  f.restart();
  assert.equal(f.dispatch("demoOrdersSnapshot").orders[0].status, "unknown");
});

test("a definitive clock failure settles a create or clears an unaccepted cancel intent", async t => {
  const f = fixture(t);
  f.failCreate("BYBIT_TIME_SYNC");
  f.dispatch("demoPlaceOrder", { order: ticket });
  const rejected = await f.drain();
  assert.equal(rejected.orders[0].status, "Rejected");
  assert.match(rejected.message, /uzgodnić czasu/);
  assert.deepEqual(f.sent.map(([method]) => method), ["create"]);
  f.failCreate(null);
  f.dispatch("demoPlaceOrder", { order: ticket });
  const { linkId } = (await f.drain()).orders[0];
  f.remote.set(linkId, { orderId: "bybit-test-order", status: "New", filledQty: "0", avgPrice: null, updatedAt: f.now });
  f.dispatch("demoRefreshOrders");
  await f.drain();
  f.failCancel("BYBIT_TIME_SYNC");
  f.dispatch("demoCancelOrder", { linkId });
  const cancel = await f.drain();
  assert.equal(cancel.orders[0].status, "New");
  assert.equal(cancel.orders[0].cancelRequested, false);
  assert.equal(cancel.orders[0].canCancel, true);
  assert.match(cancel.message, /uzgodnić czasu/);
  assert.equal(f.sent.filter(([method]) => method === "cancel").length, 1);
});

test("auth failure in an order read or cancellation cannot leave a green connection", async t => {
  const f = fixture(t);
  f.dispatch("demoPlaceOrder", { order: ticket });
  const { linkId } = (await f.drain()).orders[0];
  f.failFind("DEMO_AUTH");
  f.dispatch("demoRefreshOrders");
  let state = await f.drain();
  assert.equal(state.connection.status, "error");
  assert.equal(state.connection.verified, false);
  assert.equal(state.orders[0].status, "acknowledged");
  f.failFind(null);
  f.remote.set(linkId, { orderId: "bybit-test-order", status: "New", filledQty: "0", avgPrice: null, updatedAt: f.now });
  f.dispatch("demoRefreshOrders");
  assert.equal((await f.drain()).connection.verified, true);
  f.failCancel("DEMO_TRADE_PERMISSION_REQUIRED");
  f.dispatch("demoCancelOrder", { linkId });
  state = await f.drain();
  assert.equal(state.connection.status, "error");
  assert.equal(state.connection.verified, false);
  assert.equal(state.orders[0].status, "New");
  assert.equal(state.orders[0].cancelRequested, true);
  assert.deepEqual(f.sent.map(([method]) => method), ["create", "read", "read", "cancel"]);
});

test("rejects invalid order increments and notional without attempting an exchange mutation", async t => {
  const f = fixture(t);
  for (const invalid of [
    { ...ticket, qty: "0.0000001" }, { ...ticket, price: "50000.01" },
    { ...ticket, qty: "0.00001" }, { ...ticket, qty: "0.2" }
  ]) {
    f.dispatch("demoPlaceOrder", { order: invalid });
    const result = await f.drain();
    assert.equal(result.orders.length, 0);
    assert.match(result.message, /(?:ceny|ilości|wartość|minimum|limit)/i);
  }
  assert.throws(() => f.dispatch("demoPlaceOrder", { order: { ...ticket, environment: "live" } }), { code: "VALIDATION_ERROR" });
  assert.throws(() => f.dispatch("demoPlaceOrder", { order: { ...ticket, qty: 0.0002 } }), { code: "VALIDATION_ERROR" });
  assert.deepEqual(f.sent, []);
});

test("tracks acknowledgement separately from fills and waits for confirmed cancel", async t => {
  const f = fixture(t);
  assert.equal(f.dispatch("demoPlaceOrder", { order: ticket }).busy, true);
  assert.throws(() => f.dispatch("demoPlaceOrder", { order: ticket }), { code: "QUOTE_WAIT" });
  let state = await f.drain();
  const { linkId } = state.orders[0];
  assert.equal(state.orders[0].status, "acknowledged");
  assert.equal(state.orders[0].filledQty, "0");
  assert.equal(state.orders[0].canCancel, false);
  f.remote.set(linkId, { orderId: "bybit-test-order", status: "PartiallyFilled", filledQty: "0.0001", avgPrice: "49990.123456789", updatedAt: f.now });
  f.dispatch("demoRefreshOrders");
  state = await f.drain();
  assert.equal(state.orders[0].canCancel, true);
  assert.equal(state.orders[0].filledQty, "0.0001");
  f.dispatch("demoCancelOrder", { linkId });
  state = await f.drain();
  assert.equal(state.orders[0].status, "PartiallyFilled");
  assert.equal(state.orders[0].cancelRequested, true);
  f.remote.set(linkId, { ...f.remote.get(linkId), status: "PartiallyFilledCanceled", updatedAt: f.now + 500 });
  f.dispatch("demoRefreshOrders");
  state = await f.drain(1000);
  assert.equal(state.orders[0].status, "PartiallyFilledCanceled");
  assert.equal(state.orders[0].cancelRequested, false);
  assert.equal(f.sent.filter(([operation]) => operation === "create").length, 1);
  assert.equal(f.sent.filter(([operation]) => operation === "cancel").length, 1);
});

test("uncertain create survives restart and never resubmits; a different Demo account cannot reconcile it", async t => {
  const f = fixture(t);
  f.failCreate();
  f.dispatch("demoPlaceOrder", { order: ticket });
  const failure = await f.drain();
  const { linkId } = failure.orders[0];
  assert.equal(failure.orders[0].status, "unknown");
  assert.ok(!JSON.stringify(failure).includes("private"));
  f.restart();
  assert.equal(f.dispatch("demoOrdersSnapshot").orders[0].status, "unknown");
  assert.throws(() => f.dispatch("demoPlaceOrder", { order: ticket }), { code: "QUOTE_WAIT" });
  f.setAccount("999");
  f.dispatch("demoRefreshOrders");
  assert.match((await f.drain()).message, /innym rachunku/);
  assert.deepEqual(f.sent.map(item => item[0]), ["create"]);
  f.setAccount("456");
  f.remote.set(linkId, { orderId: "bybit-test-order", status: "Filled", filledQty: ticket.qty, avgPrice: "49990", updatedAt: f.now });
  f.dispatch("demoRefreshOrders");
  assert.equal((await f.drain()).orders[0].status, "Filled");
  assert.deepEqual(f.sent.map(item => item[0]), ["create", "read"]);
});

test("restart during an in-flight create retains a single durable unknown order", async t => {
  const f = fixture(t);
  let finish;
  f.hold(new Promise(resolve => { finish = resolve; }));
  f.dispatch("demoPlaceOrder", { order: ticket });
  assert.equal((await f.drain()).orders[0].status, "sending");
  f.restart();
  finish();
  assert.equal((await f.drain()).orders[0].status, "unknown");
  assert.deepEqual(f.sent.map(item => item[0]), ["create"]);
});

test("unresolved recovery checks the exchange again and records uncertainty without another POST", async t => {
  const f = fixture(t);
  f.failCreate();
  f.dispatch("demoPlaceOrder", { order: ticket });
  const { linkId } = (await f.drain()).orders[0];
  assert.throws(() => f.dispatch("demoResolveUnknown", { linkId }), { code: "QUOTE_WAIT" });
  let state = await f.drain(121000);
  assert.equal(state.orders[0].canResolve, true);
  f.dispatch("demoResolveUnknown", { linkId });
  state = await f.drain();
  assert.equal(state.orders[0].status, "Unresolved");
  assert.deepEqual(f.sent.map(([method]) => method), ["create", "read", "read"]);
  f.restart();
  assert.equal(f.dispatch("demoOrdersSnapshot").orders[0].status, "Unresolved");
});

test("an acknowledged GTC cannot be archived or lose its key when Bybit history is temporarily empty", async t => {
  const f = fixture(t);
  f.dispatch("demoPlaceOrder", { order: ticket });
  const { linkId } = (await f.drain()).orders[0];
  const state = await f.drain(121000);
  assert.equal(state.orders[0].canResolve, false);
  assert.throws(() => f.dispatch("demoResolveUnknown", { linkId }), { code: "QUOTE_WAIT" });
  assert.throws(() => f.dispatch("demoOrderConnection", { action: "remove" }), { code: "QUOTE_WAIT" });
  assert.equal(f.sent.filter(([op]) => op === "create").length, 1);
});

test("Demo checks the venue maximum quantity even below the local notional cap", async t => {
  const f = fixture(t);
  f.dispatch("demoPlaceOrder", { order: { side: "Buy", qty: "231", price: "0.1" } });
  const state = await f.drain();
  assert.equal(state.orders.length, 0);
  assert.match(state.message, /iloś/i);
  assert.equal(f.sent.length, 0);
});

test("an unknown order cannot be archived on an empty history outside Bybit's cancellation retention", async t => {
  const f = fixture(t);
  f.failCreate();
  f.dispatch("demoPlaceOrder", { order: ticket });
  const { linkId } = (await f.drain()).orders[0];
  const state = await f.drain(2 * 86400000);
  assert.equal(state.orders[0].canResolve, false);
  assert.throws(() => f.dispatch("demoResolveUnknown", { linkId }), { code: "QUOTE_WAIT" });
});
