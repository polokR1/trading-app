"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { TradingService } = require("../backend/service");
const tickAsync = () => new Promise(resolve => setImmediate(resolve));

test("intelligence is opt-in, records public market status independently, and cannot route orders", async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "poloq-intelligence-service-"));
  let time = Date.parse("2026-12-03T12:00:00Z"), monotonic = 0, feedCalls = 0;
  const marketCalls = [];
  const quotes = market => ({ time, tickers: [{ symbol: "BTCUSDT", bid: 100, ask: 102, price: 101, turnover: 1000000,
    ...(market === "futures" ? { fundingRate: 0.0001 } : {}) }] });
  const bybit = {
    spotTickers() { marketCalls.push("spot"); return Promise.resolve(quotes("spot")); },
    linearTickers() { marketCalls.push("futures"); return Promise.resolve(quotes("futures")); },
    tradingSubmit() { assert.fail("Research must not submit an order"); },
    tradingIdentity() { assert.fail("Research must not access private API"); }
  };
  let service = new TradingService(root, { bybit, now: () => time, monotonicNow: () => monotonic, WebSocketImpl: null,
    intelligenceFetch: async () => { feedCalls++; throw new Error("fixture source unavailable"); },
    readAccountCredentials: () => assert.fail("Research must not read account credentials") });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  const dispatch = (type, options) => service.dispatch(options === undefined ? { type } : { type, options });
  assert.equal(dispatch("intelligenceSnapshot").config.enabled, false);
  service.tick(); await tickAsync(); service.tick();
  assert.equal(feedCalls, 0);
  assert.deepEqual(marketCalls, []);
  assert.throws(() => service.dispatch({ type: "intelligenceRefresh", environment: "live-trading" }), { code: "VALIDATION_ERROR" });
  assert.throws(() => dispatch("intelligenceConfigure", { enabled: true, apiKey: "fake" }), { code: "VALIDATION_ERROR" });
  const enabled = dispatch("intelligenceConfigure", { enabled: true, symbols: ["BTCUSDT"] });
  assert.equal(enabled.config.enabled, true);
  service.tick(); await tickAsync(); service.tick(); await tickAsync();
  const snapshot = dispatch("intelligenceSnapshot");
  assert.equal(snapshot.marketData.spot.status, "ready");
  assert.equal(snapshot.marketData.futures.status, "ready");
  assert.deepEqual(marketCalls, ["spot", "futures"]);
  assert.ok(feedCalls > 0);
  assert.equal(dispatch("intelligenceStudy", { days: 30, horizonMinutes: 15 }).totalMeasurements, 0);
  dispatch("intelligenceConfigure", { enabled: false });
  time += 60_000; monotonic += 60_000;
  service.tick(); await tickAsync(); service.tick();
  assert.equal(dispatch("intelligenceSnapshot").marketData.spot.status, "idle");
  assert.deepEqual(marketCalls, ["spot", "futures"]);
  service.close();
  service = new TradingService(root, { bybit, now: () => time, monotonicNow: () => monotonic });
  assert.equal(dispatch("intelligenceSnapshot").config.enabled, false);
  assert.deepEqual(dispatch("intelligenceSnapshot").config.symbols, ["BTCUSDT"]);
});
