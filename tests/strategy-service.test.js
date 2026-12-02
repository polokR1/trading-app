"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { TradingService } = require("../backend/service");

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
