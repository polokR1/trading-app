"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { TradingService } = require("../backend/service");
const { Store } = require("../backend/store");
test("Futures Paper has its own persisted book with a fixed identity", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-futures-store-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new Store(root, "paper-futures");
  try {
    store.save({ environment: "paper-futures" }, 0, { type: "initialize" });
    assert.equal(store.load().snapshot.environment, "paper-futures");
    assert.throws(() => store.save({ environment: "live" }, 1, { type: "update" }), { code: "STORE_INVALID" });
  } finally { store.close(); }
});
test("Futures automatic commands are isolated from Spot and cannot target Demo or Live", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-futures-service-"));
  const service = new TradingService(root);
  t.after(() => { service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const command = type => ({ type, environment: "paper-futures" });
  assert.equal(service.dispatch(command("futuresAutoSnapshot")).running, false);
  assert.equal(service.dispatch(command("futuresAutoStart")).running, true);
  assert.equal(service.autoPaper.running, false);
  service.dispatch(command("futuresAutoStop"));
  assert.equal(service.dispatch({ ...command("futuresAutoConfigure"), risk: "medium" }).risk, "medium");
  assert.equal(service.autoPaper.state.risk, "low");
  for (const type of ["futuresAutoSnapshot", "futuresAutoStart", "futuresAutoStop"]) {
    for (const environment of ["live", "bybit-demo", "paper-auto"]) {
      assert.throws(() => service.dispatch({ type, environment }), { code: "VALIDATION_ERROR" });
    }
  }
  assert.throws(() => service.dispatch({ ...command("futuresAutoStart"), host: "https://example.com" }), { code: "VALIDATION_ERROR" });
  assert.equal(service.snapshot("live").capabilities.canTrade, false);
});
