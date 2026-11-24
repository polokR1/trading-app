"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AppSettings, validatePatch } = require("../backend/app-settings");
const { Store } = require("../backend/store");
const { TradingService } = require("../backend/service");
function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-daily-settings-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
test("daily target is disabled by default and persists its mode without changing scan or risk rules", t => {
  const root = directory(t);
  let settings = new AppSettings(root);
  try {
    assert.equal(settings.snapshot().settings.dailyProfitTargetPct, 0);
    assert.equal(settings.snapshot().settings.dailyGoalAction, "pause");
    const saved = settings.save({ settings: { dailyProfitTargetPct: 10, dailyGoalAction: "observe" } });
    assert.equal(saved.settings.dailyProfitTargetPct, 10);
    assert.equal(saved.settings.dailyGoalAction, "observe");
    assert.equal(saved.settings.analysisSize, 8);
    assert.equal(saved.settings.stopPct, 2);
    settings.close();
    settings = new AppSettings(root);
    assert.equal(settings.snapshot().settings.dailyProfitTargetPct, 10);
    assert.equal(settings.snapshot().settings.dailyGoalAction, "observe");
  } finally { settings.close(); }
});
test("daily settings migrate only the exact validated old schema and preserve its values", t => {
  const root = directory(t);
  const store = new Store(root, "app-settings");
  store.save({ environment: "app-settings", language: "en", settings: { minTurnover: 2_000_000, maxSpreadPct: 0.15, analysisSize: 4 } }, 0, { type: "initialize" });
  store.close();
  const settings = new AppSettings(root);
  try {
    assert.equal(settings.snapshot().language, "en");
    assert.equal(settings.snapshot().settings.minTurnover, 2_000_000);
    assert.equal(settings.snapshot().settings.dailyProfitTargetPct, 0);
    assert.equal(settings.revision, 2);
  } finally { settings.close(); }
});
test("daily settings reject unsafe values and accept disabled and bounded percentages", () => {
  for (const value of [undefined, null, "10", true, NaN, Infinity, -1, 0.05, 100.01]) {
    assert.throws(() => validatePatch({ settings: { dailyProfitTargetPct: value } }), { code: "VALIDATION_ERROR" });
  }
  for (const value of [0, 0.1, 10, 100]) validatePatch({ settings: { dailyProfitTargetPct: value } });
  for (const action of [undefined, null, 1, "force-profit", "Pause"]) {
    assert.throws(() => validatePatch({ settings: { dailyGoalAction: action } }), { code: "VALIDATION_ERROR" });
  }
  for (const action of ["pause", "observe"]) validatePatch({ settings: { dailyGoalAction: action } });
});
test("settings with a partial new schema or invalid legacy values are rejected without replacing data", t => {
  for (const settings of [
    { minTurnover: 2_000_000, maxSpreadPct: 0.15, analysisSize: 4, dailyProfitTargetPct: 10 },
    { minTurnover: 1, maxSpreadPct: 0.15, analysisSize: 4 }
  ]) {
    const root = directory(t);
    const snapshot = { environment: "app-settings", language: "pl", settings };
    let store = new Store(root, "app-settings");
    store.save(snapshot, 0, { type: "initialize" });
    store.close();
    assert.throws(() => new AppSettings(root), { code: "VALIDATION_ERROR" });
    store = new Store(root, "app-settings");
    try { assert.deepEqual(store.load(), { revision: 1, snapshot }); }
    finally { store.close(); }
  }
});
test("daily target changes require a paused Auto Paper while unchanged settings and language remain allowed", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-daily-service-"));
  const service = new TradingService(root);
  t.after(() => { service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  service.dispatch({ type: "autoStart", environment: "paper-auto" });
  assert.throws(() => service.dispatch({ type: "saveAppSettings", patch: { settings: { dailyProfitTargetPct: 10 } } }),
    error => error.code === "VALIDATION_ERROR" && /celu dziennego/.test(error.message));
  assert.equal(service.dispatch({ type: "saveAppSettings", patch: { language: "en", settings: { dailyProfitTargetPct: 0, dailyGoalAction: "pause" } } }).language, "en");
  service.dispatch({ type: "autoStop", environment: "paper-auto" });
  assert.equal(service.dispatch({ type: "saveAppSettings", patch: { settings: { dailyProfitTargetPct: 10, dailyGoalAction: "observe" } } }).settings.dailyGoalAction, "observe");
});
