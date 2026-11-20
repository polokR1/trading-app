"use strict";
const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const path = require("node:path");
const i18n = require("../desktop/i18n");
const test = require("node:test");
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
let state = { connection: { configured: true, status: "ready", message: "ready" }, busy: false, message: "", orders: [], lastSyncAt: null };
let placed = 0;
let canceled = 0;
let resolved = 0;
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
  async demoRefreshOrders() { return { ok: true, snapshot: structuredClone(state) }; }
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
const settle = () => new Promise(resolve => setImmediate(resolve));
async function run() {
  window.poloqpDemoOrders.update("bybit-demo", { state: "ready" });
  await settle();
  $("demo-order-side").value = "Buy";
  $("demo-order-qty").value = "0.001";
  $("demo-order-price").value = "60000";
  await $("demo-order-form").emit("submit");
  assert.equal($("demo-order-confirmation").open, true);
  assert.equal(placed, 0, "review must not send a POST");
  await $("demo-order-confirm-back").emit("click");
  assert.equal(placed, 0, "going back must not send");
  await $("demo-order-form").emit("submit");
  await $("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(placed, 1);
  assert.equal(state.orders[0].qty, "0.001");
  assert.equal(state.orders[0].status, "acknowledged");
  assert.equal(state.orders[0].filledQty, "0");
  await $("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(placed, 1, "double confirm must not repeat POST");
  state.orders[0].status = "unknown";
  await tasks[0]();
  assert.equal($("demo-order-fields").disabled, true);
  await $("demo-order-form").emit("submit");
  assert.equal($("demo-order-confirmation").open, false);
  assert.equal(placed, 1);
  state.orders[0].canResolve = true;
  let recoveryButton;
  $("demo-orders-table").tBodies[0].insertRow = () => ({ dataset: {}, insertCell() {
    const cell = new Element("cell");
    cell.append = button => { recoveryButton = button; };
    return cell;
  } });
  await tasks[0]();
  await recoveryButton.emit("click");
  assert.equal(resolved, 0, "review cannot archive an unknown outcome");
  assert.equal($("demo-order-confirmation").open, true);
  assert.match($("demo-order-confirmation-note").textContent, /nie anuluje zlecenia/);
  await $("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(resolved, 1);
  assert.equal(state.orders[0].status, "Unresolved");
  assert.equal($("demo-order-fields").disabled, false);
  assert.equal(placed, 1, "archiving cannot resubmit an order");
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
  assert.equal(canceled, 0);
  assert.equal($("demo-order-confirmation").open, true);
  await $("demo-order-confirm-send").emit("click");
  await settle();
  assert.equal(canceled, 1);
  assert.equal(state.orders[0].status, "New", "cancel response cannot pretend terminal exchange state");
  assert.equal($("demo-order-fields").disabled, true);
  state.orders[0].status = "Cancelled";
  state.orders[0].cancelRequested = false;
  state.orders[0].canCancel = false;
  await tasks[0]();
  $("demo-order-qty").value = "1";
  await $("demo-order-form").emit("submit");
  assert.equal($("demo-order-confirmation").open, false, "cap cannot be bypassed by review");
  assert.equal(placed, 1);
  i18n.setLanguage("en");
  window.poloqpDemoOrders.update("bybit-demo", { state: "ready" });
  assert.match($("demo-orders-message").textContent, /100 USDT/);
  window.poloqpDemoOrders.update("live", { state: "ready" });
  assert.equal($("demo-orders-panel").hidden, true);
  console.log("PASS Demo order UI: explicit review/send/cancel, preserved decimal strings, no optimistic fills, no duplicate POST, unknown-result lock, 100 USDT cap and Live isolation.");
}
test("Demo orders require explicit confirmation and reconcile uncertain states without duplicate submission", run);
