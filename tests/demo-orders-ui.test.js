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
test("saved unverified and rejected keys block review but allow refresh and key replacement", async () => {
  const f = fixture();
  const { $, state, window, tasks } = f;
  state.connection = { configured: true, verified: false, status: "unverified", message: "Klucz zapisany. Kliknij Odśwież zlecenia, aby sprawdzić połączenie." };
  window.poloqpDemoOrders.update("bybit-demo", { state: "ready" });
  await settle();
  $("demo-order-qty").value = "0.001";
  $("demo-order-price").value = "60000";
  for (const status of ["unverified", "error"]) {
    state.connection.status = status;
    if (status === "error") state.connection.message = "Bybit Demo odrzucił klucz.";
    await tasks[0]();
    assert.equal($("demo-order-fields").disabled, true, status);
    assert.equal($("demo-order-confirm-send").disabled, true, status);
    assert.notEqual($("demo-order-connection-status").dataset.status, "ready", status);
    assert.equal($("demo-order-key-save").disabled, false, status);
    assert.equal($("demo-order-key-remove").disabled, false, status);
    assert.equal($("demo-orders-refresh").disabled, false, status);
    await $("demo-order-form").emit("submit");
    assert.equal($("demo-order-confirmation").open, false, status);
    await $("demo-orders-refresh").emit("click");
    await settle();
  }
  assert.equal(f.refreshed, 2);
  assert.equal(f.placed, 0);
  state.connection = { configured: true, verified: true, status: "ready", message: "Połączenie z Bybit Demo potwierdzone." };
  await $("demo-orders-refresh").emit("click");
  await settle();
  assert.equal($("demo-order-connection-status").dataset.status, "ready");
  assert.equal($("demo-order-fields").disabled, false);
  await $("demo-order-form").emit("submit");
  assert.equal($("demo-order-confirmation").open, true, "a successful retry permits explicit review");
  assert.equal(f.placed, 0);
});

test("losing verified connection invalidates an open review and cannot submit a stale confirmation", async () => {
  const f = fixture();
  const { $, state, window, tasks } = f;
  window.poloqpDemoOrders.update("bybit-demo", { state: "ready" });
  await settle();
  $("demo-order-qty").value = "0.001";
  $("demo-order-price").value = "60000";
  await $("demo-order-form").emit("submit");
  assert.equal($("demo-order-confirmation").open, true);
  state.connection = { configured: true, verified: false, status: "error", message: "Bybit Demo odrzucił klucz." };
  await tasks[0]();
  assert.equal($("demo-order-confirm-send").disabled, true);
  await $("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(f.placed, 0);
});

test("unverified connection disables cancellation and unknown recovery while keeping refresh available", async () => {
  const f = fixture();
  const { $, state, window, tasks } = f;
  state.connection.verified = false;
  state.connection.status = "error";
  const order = { linkId: "uncertain", side: "Buy", qty: "0.001", price: "60000", status: "New", canCancel: true };
  state.orders.push(order);
  let action;
  $("demo-orders-table").tBodies[0].insertRow = () => ({ dataset: {}, insertCell() {
    const cell = new f.Element("cell");
    cell.append = button => { action = button; };
    return cell;
  } });
  window.poloqpDemoOrders.update("bybit-demo", { state: "ready" });
  await settle();
  for (const canResolve of [false, true]) {
    order.canResolve = canResolve;
    await tasks[0]();
    assert.equal(action.disabled, true);
    await action.emit("click");
    assert.equal($("demo-order-confirmation").open, false);
    assert.equal($("demo-orders-refresh").disabled, false);
  }
  assert.equal(f.canceled, 0);
  assert.equal(f.resolved, 0);
});

async function run() {
  const f = fixture();
  const { $, state, tasks, window, Element } = f;
  window.poloqpDemoOrders.update("bybit-demo", { state: "ready" });
  await settle();
  $("demo-order-side").value = "Buy";
  $("demo-order-qty").value = "0.001";
  $("demo-order-price").value = "60000";
  await $("demo-order-form").emit("submit");
  assert.equal($("demo-order-confirmation").open, true);
  assert.equal(f.placed, 0, "review must not send a POST");
  await $("demo-order-confirm-back").emit("click");
  assert.equal(f.placed, 0, "going back must not send");
  await $("demo-order-form").emit("submit");
  await $("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(f.placed, 1);
  assert.equal(state.orders[0].qty, "0.001");
  assert.equal(state.orders[0].status, "acknowledged");
  assert.equal(state.orders[0].filledQty, "0");
  await $("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(f.placed, 1, "double confirm must not repeat POST");
  state.orders[0].status = "unknown";
  await tasks[0]();
  assert.equal($("demo-order-fields").disabled, true);
  await $("demo-order-form").emit("submit");
  assert.equal($("demo-order-confirmation").open, false);
  assert.equal(f.placed, 1);
  state.orders[0].canResolve = true;
  let recoveryButton;
  $("demo-orders-table").tBodies[0].insertRow = () => ({ dataset: {}, insertCell() {
    const cell = new Element("cell");
    cell.append = button => { recoveryButton = button; };
    return cell;
  } });
  await tasks[0]();
  await recoveryButton.emit("click");
  assert.equal(f.resolved, 0, "review cannot archive an unknown outcome");
  assert.equal($("demo-order-confirmation").open, true);
  assert.match($("demo-order-confirmation-note").textContent, /nie anuluje zlecenia/);
  await $("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(f.resolved, 1);
  assert.equal(state.orders[0].status, "Unresolved");
  assert.equal($("demo-order-fields").disabled, false);
  assert.equal(f.placed, 1, "archiving cannot resubmit an order");
  state.orders[0].canResolve = false;
  state.orders[0].status = "New";
  state.orders[0].canCancel = true;
  await tasks[0]();
  assert.equal($("demo-order-fields").disabled, false);
  // Capture the button appended into the last action cell on the following render.
  let cancelButton;
  $("demo-orders-table").tBodies[0].insertRow = () => ({ dataset: {}, insertCell() { const cell = new Element("cell"); cell.append = button => { cancelButton = button; }; return cell; } });
  await tasks[0]();
  await cancelButton.emit("click");
  assert.equal(f.canceled, 0);
  assert.equal($("demo-order-confirmation").open, true);
  await $("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(f.canceled, 1);
  assert.equal(state.orders[0].status, "New", "cancel response cannot pretend terminal exchange state");
  assert.equal($("demo-order-fields").disabled, true);
  state.orders[0].status = "Cancelled";
  state.orders[0].cancelRequested = false;
  state.orders[0].canCancel = false;
  await tasks[0]();
  $("demo-order-qty").value = "1";
  await $("demo-order-form").emit("submit");
  assert.equal($("demo-order-confirmation").open, false, "cap cannot be bypassed by review");
  assert.equal(f.placed, 1);
  i18n.setLanguage("en");
  window.poloqpDemoOrders.update("bybit-demo", { state: "ready" });
  assert.match($("demo-orders-message").textContent, /100 USDT/);
  window.poloqpDemoOrders.update("live", { state: "ready" });
  assert.equal($("demo-orders-panel").hidden, true);
  console.log("PASS Demo order UI: explicit review/send/cancel, preserved decimal strings, no optimistic fills, no duplicate POST, unknown-result lock, 100 USDT cap and Live isolation.");
}
test("Demo orders require explicit confirmation and reconcile uncertain states without duplicate submission", run);
