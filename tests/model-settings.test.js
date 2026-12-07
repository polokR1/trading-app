"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { TradingService } = require("../backend/service");
const { Store } = require("../backend/store");

const day = Date.UTC(2026, 10, 27, 15);
const metadata = (environment, market) => ({ environment, market });
const read = (service, environment, market) => service.dispatch({ type: "modelSettings", ...metadata(environment, market) });
const save = (service, environment, market, settings) => service.dispatch({ type: "saveModelSettings", ...metadata(environment, market), settings });

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), "poloqp-model-settings-"));
  const instances = [];
  t.after(() => {
    for (const service of instances) service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const create = () => {
    const service = new TradingService(root, { now: () => day });
    instances.push(service);
    return service;
  };
  return { root, create };
}

test("existing scan, Paper time and daily goal are visible on the respective model pages and remain isolated after save", t => {
  const { root, create } = fixture(t);
  const legacy = new Store(root, "app-settings");
  legacy.save({ environment: "app-settings", language: "en", settings: {
    minTurnover: 2_000_000, maxSpreadPct: 0.17, analysisSize: 20, paperSpotHoldMinutes: 90,
    paperFuturesHoldMinutes: 120, dailyProfitTargetPct: 3, dailyGoalAction: "observe"
  } }, 0, { type: "initialize" });
  legacy.close();
  const service = create();
  const spot = read(service, "paper-auto", "spot").settings;
  assert.deepEqual(spot, { minTurnover: 2_000_000, maxSpreadPct: 0.17, analysisSize: 20, maxHoldMinutes: 90,
    dailyProfitTargetPct: 3, dailyGoalAction: "observe" });
  const futures = read(service, "paper-futures", "futures").settings;
  assert.deepEqual(futures, { minTurnover: 2_000_000, maxSpreadPct: 0.17, analysisSize: 20, maxHoldMinutes: 120, trailingTakeProfitPct: 0 });
  const liveFuture = read(service, "live-trading", "futures").settings;
  assert.deepEqual(liveFuture, { minTurnover: 2_000_000, maxSpreadPct: 0.17, analysisSize: 20 });
  save(service, "paper-auto", "spot", { ...spot, analysisSize: 6, dailyProfitTargetPct: 5, maxHoldMinutes: 150 });
  save(service, "live-trading", "futures", { ...liveFuture, analysisSize: 4 });
  assert.equal(service.autoPaper.scanSettings().analysisSize, 6);
  assert.deepEqual(service.autoPaper.dailySettings(), { targetPct: 5, action: "observe" });
  assert.equal(service.autoPaper.scanSettings().paperSpotHoldMinutes, 150);
  assert.equal(service.futuresPaper.scanSettings().paperFuturesHoldMinutes, 120);
  assert.equal(service.futuresPaper.scanSettings().analysisSize, 20);
  assert.equal(service.exchangeTrading.books.get("live-tradingfutures").scanner.scanSettings().analysisSize, 4);
  assert.equal(service.exchangeTrading.books.get("demo-tradingfutures").scanner.scanSettings().analysisSize, 20);
  service.close();
  const restarted = create();
  assert.equal(read(restarted, "paper-auto", "spot").settings.analysisSize, 6);
  assert.equal(read(restarted, "paper-auto", "spot").rules.forecastMinutes, 60);
  assert.equal(read(restarted, "live-trading", "futures").settings.analysisSize, 4);
  assert.deepEqual(read(restarted, "paper-futures", "futures").settings, futures);
  assert.equal(restarted.dispatch({ type: "appSettings" }).language, "en");
});

test("only the selected active model blocks editing and request fields stay scoped", t => {
  const service = fixture(t).create();
  const spot = read(service, "paper-auto", "spot").settings;
  const futures = read(service, "paper-futures", "futures").settings;
  const spotChanged = { ...spot, analysisSize: 4 };
  assert.throws(() => read(service, "paper-auto", "futures"), { code: "VALIDATION_ERROR" });
  assert.throws(() => save(service, "demo-trading", "spot", { ...spot, orderLimit: 20 }), { code: "VALIDATION_ERROR" });
  assert.throws(() => save(service, "paper-auto", "spot", { ...spot, maxHoldMinutes: 61 }), { code: "VALIDATION_ERROR" });
  service.dispatch({ type: "autoStart", environment: "paper-auto" });
  assert.equal(read(service, "paper-auto", "spot").running, true);
  assert.throws(() => save(service, "paper-auto", "spot", spotChanged), { code: "VALIDATION_ERROR" });
  assert.equal(save(service, "paper-futures", "futures", { ...futures, analysisSize: 6 }).settings.analysisSize, 6);
  service.dispatch({ type: "autoStop", environment: "paper-auto" });
  assert.equal(save(service, "paper-auto", "spot", spotChanged).settings.analysisSize, 4);
  assert.equal(read(service, "live-trading", "spot").settings.analysisSize, 8);
});

test("requesting a proposal does not alter saved settings or arm any market", t => {
  const service = fixture(t).create();
  const live = read(service, "live-trading", "spot").settings;
  save(service, "live-trading", "spot", { ...live, analysisSize: 20 });
  const recommendation = service.dispatch({ type: "suggestModelSettings", environment: "live-trading", market: "spot" });
  assert.equal(recommendation.suggested.analysisSize, 8);
  assert.equal(read(service, "live-trading", "spot").settings.analysisSize, 20);
  assert.equal(service.dispatch({ type: "exchangeSnapshot", environment: "live-trading", market: "spot" }).running, false);
});

test("exchange risk advice previews unsaved Live limits without configuring or starting the book", t => {
  const service = fixture(t).create();
  const mode = { environment: "live-trading", market: "futures" };
  const draft = { orderLimit: 30, exposureLimit: 35, dailyLossLimit: 0.5, slippageBps: 15,
    stopLossPct: 2, trailActivationPct: 4, trailDistancePct: 1, maxHoldMinutes: 135 };
  const advice = service.dispatch({ type: "exchangeRiskAdvice", ...mode, config: draft });
  assert.equal(advice.suggestedOrderLimit, 18.51);
  assert.equal(advice.environment, mode.environment);
  assert.equal(advice.market, mode.market);
  assert.deepEqual(advice.signalRules, { minNetPct: 0.08, minValidationTrades: 5 });
  const snapshot = service.dispatch({ type: "exchangeSnapshot", ...mode });
  assert.equal(snapshot.config, null);
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.pending, null);
  assert.throws(() => service.dispatch({ type: "exchangeRiskAdvice", ...mode, config: { ...draft, dailyLossLimit: 0 } }),
    { code: "VALIDATION_ERROR" });
  assert.throws(() => service.dispatch({ type: "exchangeRiskAdvice", ...mode, environment: "paper-auto", config: draft }),
    { code: "VALIDATION_ERROR" });
});

test("legacy scan changes cannot alter an active exchange model that inherits its filters", t => {
  const service = fixture(t).create();
  const live = { environment: "live-trading", market: "spot" };
  service.dispatch({ type: "exchangeConfigure", ...live, config: { orderLimit: 20, exposureLimit: 20,
    dailyLossLimit: 5, slippageBps: 0, stopLossPct: 2, trailActivationPct: 4, trailDistancePct: 1 } });
  const changeLegacyFilters = () => service.dispatch({ type: "saveAppSettings", patch: { settings: { analysisSize: 24 } } });
  service.dispatch({ type: "exchangeStart", ...live, confirmed: true });
  assert.throws(changeLegacyFilters, { code: "VALIDATION_ERROR" });
  assert.equal(read(service, live.environment, live.market).settings.analysisSize, 8);

  service.dispatch({ type: "exchangeStop", ...live });
  save(service, live.environment, live.market, { ...read(service, live.environment, live.market).settings, analysisSize: 6 });
  service.dispatch({ type: "exchangeStart", ...live, confirmed: true });
  changeLegacyFilters();
  assert.equal(read(service, live.environment, live.market).settings.analysisSize, 6);
  assert.equal(read(service, "demo-trading", "spot").settings.analysisSize, 24);
});
