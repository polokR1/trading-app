"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { TradingService } = require("../backend/service");

test("settling an existing OUSDT Futures trade keeps Paper strategy learning available", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-short-symbol-settlement-"));
  const now = Date.parse("2026-12-03T01:00:00Z");
  const service = new TradingService(root, { now: () => now, monotonicNow: () => 0 });
  t.after(() => { service.close(); fs.rmSync(root, { force: true, recursive: true }); });
  service.autoPaper.tick = () => {};
  service.futuresPaper.tick = () => {};
  const openedAt = now - 2 * 3_600_000;
  const oldPosition = { symbol: "OUSDT", side: "short", openedAt };
  const closedAt = now - 900_000;
  service.strategyMemory.excludeExisting("paper-futures", "futures", { positions: [oldPosition], trades: [] });
  service.futuresPaper.state = { ...service.futuresPaper.state, positions: [], trades: [{
    ...oldPosition, closedAt, fundingCheckedAt: closedAt, pnl: -38.09, fees: 1.71, funding: 0 }] };
  service.tick();
  assert.equal(service.strategyLearningFailed, false);
  const result = service.dispatch({ type: "strategySnapshot", environment: "paper-futures", market: "futures" });
  assert.equal(result.recorded, 1);
  assert.equal(result.recent[0].symbol, "OUSDT");
  assert.deepEqual(result.recent[0].selection, ["unattributed"]);
  service.autoPaper.state = { ...service.autoPaper.state, positions: [], trades: [{
    symbol: "XUSDT", openedAt, closedAt, pnl: 2, fees: 0.2 }] };
  service.tick();
  assert.equal(service.dispatch({ type: "strategySnapshot", environment: "paper-auto", market: "spot" }).recorded, 1);
});

test("saved strategy is the actual signal source of Paper and exchange scanners, separately per market", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-selection-routing-"));
  const instances = [];
  t.after(() => {
    for (const service of instances) service.close();
    fs.rmSync(root, { force: true, recursive: true });
  });
  const create = () => {
    const service = new TradingService(root, { now: () => Date.parse("2026-12-01T14:00:00Z") });
    instances.push(service);
    return service;
  };
  const a = create();
  const training = a.dispatch({ type: "poloqTrainStatus" });
  assert.equal(training.state, "idle");
  assert.deepEqual(training.models, []);
  assert.throws(() => a.dispatch({ type: "poloqTrainStart",
    options: { market: "spot", symbol: "../BAD", days: 7,
      endDate: "2026-11-30", horizonMinutes: 15, costPct: .3 } }), { code: "VALIDATION_ERROR" });
  assert.equal(a.dispatch({ type: "poloqTrainCancel" }).state, "idle");
  const mode = (environment, market) => ({ environment, market });
  const read = (environment, market) => a.dispatch({ type: "strategySnapshot", ...mode(environment, market) });
  const save = (environment, market, selection) => a.dispatch({
    type: "saveStrategySelection", ...mode(environment, market), selection
  });
  assert.deepEqual(read("paper-auto", "spot").selection, ["model"]);
  assert.deepEqual(save("paper-auto", "spot", ["trend"]).selection, ["trend"]);
  assert.deepEqual(a.autoPaper.strategySelection(), ["trend"]);
  assert.deepEqual(a.futuresPaper.strategySelection(), ["model"]);
  assert.deepEqual(save("paper-futures", "futures", ["breakout", "us-hours"]).selection,
    ["breakout", "us-hours"]);
  assert.deepEqual(a.futuresPaper.strategySelection(), ["breakout", "us-hours"]);
  assert.deepEqual(save("live-trading", "futures", ["trend", "weekday"]).selection, ["trend", "weekday"]);
  assert.deepEqual(a.exchangeTrading.books.get("live-tradingfutures").scanner.strategySelection(),
    ["trend", "weekday"]);
  assert.deepEqual(a.exchangeTrading.books.get("demo-tradingfutures").scanner.strategySelection(), ["model"]);
  assert.equal(a.exchangeTrading.books.get("live-tradingfutures").running, false);
  assert.throws(() => save("live-trading", "spot", ["weekend"]), { code: "VALIDATION_ERROR" });
  a.dispatch({ type: "autoStart", environment: "paper-auto" });
  assert.throws(() => save("paper-auto", "spot", ["breakout"]), { code: "VALIDATION_ERROR" });
  a.dispatch({ type: "autoStop", environment: "paper-auto" });
  assert.deepEqual(read("paper-auto", "spot").selection, ["trend"]);
  a.close();
  const b = create();
  assert.deepEqual(b.dispatch({ type: "strategySnapshot", ...mode("paper-auto", "spot") }).selection, ["trend"]);
  assert.deepEqual(b.exchangeTrading.books.get("live-tradingfutures").scanner.strategySelection(),
    ["trend", "weekday"]);
  assert.equal(b.exchangeTrading.books.get("live-tradingfutures").running, false);
});

test("historical training and confirmed Live starts are mutually exclusive", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-training-routing-"));
  const now = () => Date.parse("2026-12-01T14:00:00Z");
  const service = new TradingService(root, { now });
  service.poloqTrainer.WorkerImpl = class IdleWorker extends EventEmitter {
    async terminate() {}
  };
  t.after(() => {
    service.close();
    fs.rmSync(root, { force: true, recursive: true });
  });
  const mode = { environment: "live-trading", market: "spot" };
  const train = { type: "poloqTrainStart", options: { market: "spot", symbol: "BTCUSDT", days: 1,
    endDate: "2026-11-30", horizonMinutes: 15, costPct: .3 } };
  service.dispatch({ type: "exchangeConfigure", ...mode, config: {
    orderLimit: 100, exposureLimit: 120, dailyLossLimit: 15, slippageBps: 10, stopLossPct: 2,
    trailActivationPct: 4, trailDistancePct: 1
  } });
  assert.equal(service.dispatch(train).state, "running");
  const start = { type: "exchangeStart", ...mode, confirmed: true };
  assert.throws(() => service.dispatch(start), { code: "VALIDATION_ERROR", message: /trening/i });
  assert.equal(service.dispatch({ type: "exchangeStop", ...mode }).running, false);
  assert.equal(service.dispatch({ type: "poloqTrainCancel" }).state, "cancelled");
  assert.equal(service.dispatch(start).running, true);
  assert.throws(() => service.dispatch(train), { code: "VALIDATION_ERROR", message: /Zatrzymaj automaty Live/i });
});

test("only an explicitly confirmed Live start of the selected strategy can arm Poloq", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-live-session-"));
  const service = new TradingService(root);
  t.after(() => {
    service.close();
    fs.rmSync(root, { force: true, recursive: true });
  });
  const mode = { environment: "live-trading", market: "spot" };
  const start = { type: "exchangeStart", ...mode, confirmed: true, poloqConfirmed: true };
  service.dispatch({ type: "exchangeConfigure", ...mode, config: {
    orderLimit: 100, exposureLimit: 120, dailyLossLimit: 15, slippageBps: 10, stopLossPct: 2,
    trailActivationPct: 4, trailDistancePct: 1
  } });
  assert.equal(service.dispatch({ type: "exchangeSnapshot", ...mode }).poloqSelected, false);
  assert.throws(() => service.dispatch(start), { code: "VALIDATION_ERROR" });
  service.dispatch({ type: "saveStrategySelection", ...mode, selection: ["poloq"] });
  assert.equal(service.dispatch({ type: "exchangeSnapshot", ...mode }).poloqSelected, true);
  assert.throws(() => service.dispatch({ ...start, environment: "demo-trading" }), { code: "VALIDATION_ERROR" });
  assert.throws(() => service.dispatch({ ...start, confirmed: false }), { code: "VALIDATION_ERROR" });
  assert.throws(() => service.dispatch({ ...start, poloqConfirmed: "true" }), { code: "VALIDATION_ERROR" });
  assert.throws(() => service.dispatch({ type: "exchangeStop", ...mode, poloqConfirmed: true }),
    { code: "VALIDATION_ERROR" });
  assert.equal(service.dispatch(start).poloqArmed, true);
  assert.equal(service.dispatch({ type: "exchangeSnapshot", ...mode, market: "futures" }).poloqArmed, false);
  assert.equal(service.dispatch({ type: "exchangeStop", ...mode }).poloqArmed, false);
  assert.equal(service.dispatch({ ...start, poloqConfirmed: false }).poloqArmed, false);
});

test("a corrupt historical training database leaves the existing trading engine available", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-corrupt-training-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const database = path.join(root, "poloq-history");
  fs.mkdirSync(database);
  fs.writeFileSync(path.join(database, "state.sqlite"), "corrupt training database");
  const service = new TradingService(root);
  try {
    const training = service.dispatch({ type: "poloqTrainStatus" });
    assert.equal(training.state, "unavailable");
    assert.match(training.message, /bazy SQLite treningu/i);
    assert.throws(() => service.dispatch({ type: "poloqTrainStart", options: {} }),
      { code: "VALIDATION_ERROR", message: /bazy SQLite treningu/i });
    assert.equal(service.dispatch({ type: "snapshot", environment: "paper" }).environment, "paper");
    const mode = { environment: "live-trading", market: "spot" };
    assert.equal(service.dispatch({ type: "exchangeSnapshot", ...mode }).running, false);
    const strategy = service.dispatch({ type: "strategySnapshot", ...mode });
    assert.equal(strategy.poloqStorageError, false);
    assert.equal(strategy.poloqResearch.observations, 0);
  } finally { service.close(); }
});

test("a corrupt realtime research database blocks Poloq entries and preserves archival training", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-corrupt-orderflow-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const database = path.join(root, "poloq-orderflow");
  fs.mkdirSync(database);
  fs.writeFileSync(path.join(database, "state.sqlite"), "corrupt orderflow database");
  const now = () => Date.parse("2026-12-01T14:00:00Z");
  const service = new TradingService(root, { now });
  try {
    service.poloqTrainer.WorkerImpl = class IdleWorker extends EventEmitter {
      async terminate() {}
    };
    const mode = { environment: "paper-auto", market: "spot" };
    const strategy = service.dispatch({ type: "strategySnapshot", ...mode });
    assert.equal(strategy.poloqStorageError, true);
    assert.equal(strategy.poloqResearch, null);
    t.mock.method(service.poloqEngine.flow, "snapshot", () => ({ ready: true, imbalance: .7 }));
    t.mock.method(service.poloqTrainer, "grade", () => ({ ready: true, edgeNetPct: .5 }));
    assert.equal(service.poloqEngine.evaluate("spot", "BTCUSDT", "long", 80_000, .3, now()).ready, false);
    assert.equal(service.poloqEngine.isFresh("spot", "BTCUSDT", "long", now()), false);
    assert.equal(service.dispatch({ type: "poloqTrainStart", options: { market: "spot", symbol: "BTCUSDT", days: 1,
      endDate: "2026-11-30", horizonMinutes: 15, costPct: .3 } }).state, "running");
    assert.equal(service.dispatch({ type: "poloqTrainCancel" }).state, "cancelled");
    assert.equal(service.dispatch({ type: "autoSnapshot", environment: mode.environment }).running, false);
  } finally { service.close(); }
});


test("strategy learning command is profile scoped and cannot change an active session or execution strategy on Live", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-learning-command-"));
  const service = new TradingService(root);
  t.after(() => { service.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const configure = { type: "saveStrategyLearning", environment: "paper-auto", market: "spot", strategy: "model", mode: "adaptive" };
  const enabled = service.dispatch(configure);
  assert.equal(enabled.learning.strategies.find(row => row.strategy === "model").mode, "adaptive");
  assert.deepEqual(enabled.learning.effectiveSelection, ["model"]);
  assert.throws(() => service.dispatch({ ...configure, extra: true }), { code: "VALIDATION_ERROR" });
  assert.throws(() => service.dispatch({ ...configure, environment: "live-trading" }), { code: "VALIDATION_ERROR" });
  service.dispatch({ type: "autoStart", environment: "paper-auto" });
  assert.throws(() => service.dispatch({ ...configure, mode: "off" }), { code: "VALIDATION_ERROR" });
  assert.equal(service.dispatch({ ...configure, mode: "observe", environment: "live-trading" }).learning.adaptiveAvailable, false);
  const live = service.exchangeTrading.books.get("live-tradingspot");
  assert.deepEqual(live.strategySelection(), ["model"]);
  assert.equal(live.running, false);
});
