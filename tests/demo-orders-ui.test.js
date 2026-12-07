"use strict";
const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const path = require("node:path");
const i18n = require("../desktop/i18n");
const test = require("node:test");
function fixture() {
  i18n.setLanguage("pl");
  const tasks = [];
  const items = new Map();
  class Element {
    constructor(id) { this.id = id; this.value = ""; this.handlers = {}; this.dataset = {}; this.hidden = false; this.open = false; this.children = []; this.tBodies = [{ replaceChildren() {}, insertRow() { return { dataset: {}, insertCell() { return new Element("cell"); } }; } }]; }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    append(item) { this.children.push(item); }
    showModal() { this.open = true; }
    close() { this.open = false; }
    reportValidity() { return true; }
    async emit(name) { return this.handlers[name]?.({ preventDefault() {} }); }
  }
  const $ = id => {
    if (!items.has(id)) items.set(id, new Element(id));
    return items.get(id);
  };
  let state = { connection: { configured: true, verified: true, status: "ready", message: "ready" }, busy: false, message: "", orders: [], lastSyncAt: null };
  let placed = 0;
  let canceled = 0;
  let resolved = 0;
  let refreshed = 0;
  const bridge = {
    async demoOrdersSnapshot() { return { ok: true, snapshot: structuredClone(state) }; },
    async demoOrderConnection() { return { ok: true, snapshot: structuredClone(state) }; },
    async demoPlaceOrder(order) {
      placed++;
      state.orders.push({ linkId: "unique-1", orderId: "order-1", side: order.side, qty: order.qty, price: order.price, status: "acknowledged", filledQty: "0", avgPrice: "", createdAt: Date.now(), updatedAt: Date.now(), canCancel: false });
      return { ok: true, snapshot: structuredClone(state) };
    },
    async demoCancelOrder(linkId) {
      canceled++;
      state.orders.find(order => order.linkId === linkId).cancelRequested = true;
      return { ok: true, snapshot: structuredClone(state) };
    },
    async demoRefreshOrders() { refreshed++; return { ok: true, snapshot: structuredClone(state) }; }
  };
  bridge.demoResolveUnknown = async linkId => {
    resolved++;
    const order = state.orders.find(item => item.linkId === linkId);
    order.status = "Unresolved";
    order.canResolve = false;
    return { ok: true, snapshot: structuredClone(state) };
  };
  const messages = [];
  const window = {
    poloqp: bridge, poloqpI18n: { text: value => i18n.text(value), get locale() { return i18n.locale; }, apply() {} },
    poloqpUi: { record: message => messages.push(message) }, setInterval(fn) { tasks.push(fn); }, clearInterval() {}, addEventListener() {}
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "desktop", "demo-orders-ui.js"), "utf8"), {
    window, document: { getElementById: $, createElement: tag => new Element(tag) }, Intl, Date, Number, Map, Object, Array, Error, console
  });
  return { $, state, tasks, window, messages, Element, get placed() { return placed; }, get canceled() { return canceled; }, get resolved() { return resolved; }, get refreshed() { return refreshed; } };
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const previousOrder = (fields = {}) => ({ linkId: "previous", orderId: "order-1", side: "Buy",
  qty: "0.001", price: "60000", status: "New", filledQty: "0", canCancel: true, ...fields });

function startRecovery(f) {
  let action;
  f.$("demo-orders-table").tBodies[0].insertRow = () => ({ dataset: {}, insertCell() {
    const cell = new f.Element("cell");
    cell.append = button => { action = button; };
    return cell;
  } });
  f.window.poloqpDemoOrders.update(true, true);
  return () => action;
}

test("old Demo orders are recoverable without exposing a new manual order form", async () => {
  const f = fixture();
  f.window.poloqpDemoOrders.update(true, true);
  await settle();
  assert.equal(f.$("demo-orders-panel").hidden, true);
  const order = previousOrder();
  f.state.orders.push(order);
  const action = startRecovery(f);
  await f.tasks[0]();
  assert.equal(f.$("demo-orders-panel").hidden, false);
  assert.equal(f.$("demo-order-form").handlers.submit, undefined);
  assert.equal(f.$("demo-order-fields").handlers.input, undefined);
  await action().emit("click");
  assert.equal(f.$("demo-order-confirmation").open, true);
  assert.equal(f.canceled, 0);
  await f.$("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(f.canceled, 1);
  assert.equal(order.status, "New", "until Bybit reports the terminal status");
  assert.equal(order.cancelRequested, true);
  await f.$("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(f.canceled, 1);
  assert.equal(f.placed, 0);
  f.window.poloqpDemoOrders.update(false, true);
  assert.equal(f.$("demo-orders-panel").hidden, true);
});

test("saved unverified and rejected keys block recovery while allowing refresh", async () => {
  const f = fixture();
  f.state.orders.push(previousOrder());
  f.state.connection.verified = false;
  const action = startRecovery(f);
  for (const status of ["unverified", "error"]) {
    f.state.connection.status = status;
    await f.tasks[0]();
    assert.equal(action().disabled, true, status);
    assert.equal(f.$("demo-order-key-save").disabled, false);
    assert.equal(f.$("demo-orders-refresh").disabled, false);
    await action().emit("click");
    assert.equal(f.$("demo-order-confirmation").open, false);
    await f.$("demo-orders-refresh").emit("click");
    await settle();
  }
  assert.equal(f.refreshed, 2);
  assert.equal(f.canceled, 0);
  assert.equal(f.placed, 0);
});

test("unknown Demo result can be archived after review and a stale review cannot send", async () => {
  const f = fixture();
  f.state.orders.push(previousOrder({ status: "unknown", canResolve: true, canCancel: false }));
  const action = startRecovery(f);
  await settle();
  await action().emit("click");
  assert.equal(f.$("demo-order-confirmation").open, true);
  assert.match(f.$("demo-order-confirmation-note").textContent, /nie anuluje zlecenia/);
  f.state.connection.verified = false;
  await f.tasks[0]();
  assert.equal(f.$("demo-order-confirmation").open, false);
  await f.$("demo-order-confirm-send").emit("click");
  assert.equal(f.resolved, 0);
  f.state.connection.verified = true;
  await f.tasks[0]();
  await action().emit("click");
  await f.$("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(f.resolved, 1);
  assert.equal(f.state.orders[0].status, "Unresolved");
  assert.equal(f.canceled, 0);
  assert.equal(f.placed, 0);
});
