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
  let holdCreate;
  const credentials = { key: "private-test-key", secret: "private-test-secret" };
  const client = {
    async demoTradingIdentity(received) { assert.equal(received, credentials); return account; },
    async spotOrderRules() {
      return { tickSize: "0.1", basePrecision: "0.000001", minOrderAmt: "5", maxOrderAmt: "500000" };
    },
    async demoCreateOrder(_, details) {
      sent.push(["create", details]);
      if (holdCreate) await holdCreate;
      if (createError) throw new Error("private diagnostics");
      return { orderId: "bybit-test-order" };
    },
    async demoCancelOrder(_, linkId) {
      sent.push(["cancel", linkId]);
      return { orderId: "bybit-test-order" };
    },
    async demoFindOrder(_, linkId) { sent.push(["read", linkId]); return remote.get(linkId) ?? null; }
  };
  const open = () => new DemoOrders(root, {
    bybit: () => client, now: () => now, monotonicNow: () => time, language: () => "pl",
    readCredentials: async profile => { assert.equal(profile, "demo-trading"); return credentials; },
    manageCredentials: async profile => { assert.equal(profile, "demo-trading"); return { configured: true }; }
  });
  let manager = open();
  t.after(() => { manager.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    remote, sent, get now() { return now; }, failCreate() { createError = true; },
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
