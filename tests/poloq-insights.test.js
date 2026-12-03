"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PoloqInsights } = require("../backend/poloq-insights");
const { PoloqTrainer, modelId, describeModel } = require("../backend/poloq-trainer");
const { PoloqEngine, PoloqFlow } = require("../backend/poloq-flow");
const { TradingService } = require("../backend/service");

const BASE = Date.parse("2026-12-02T13:00:00Z");
const suite = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloq-insights-"));
  const opened = [];
  t.after(() => { for (const instance of opened.reverse()) instance.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, track: instance => (opened.push(instance), instance), opened };
};
const marketList = symbols => symbols.map(symbol => ({ ticker: { symbol }, instrument: { symbol } }));
const sampleModel = (patch = {}) => ({ version: 2, market: "spot", symbol: "BTCUSDT", days: 7,
  horizonMinutes: 15, endDate: "2026-12-01", startAt: BASE - 7 * 86_400_000, endAt: BASE - 3_600_000,
  generatedAt: BASE - 1000, costPct: .1, byHour: [], byWeekHour: [], validatedGroups: 1,
  byTime: [{ key: "weekday/12/long/high", kind: "weekday", hour: 12, side: "long", strength: "high", ready: true,
    edgeNetPct: .4, trainSamples: 24, testSamples: 12, testNetPct: .3, testWinRate: .75 }], ...patch });

test("fixed watch list and model policy persist, rotating list remains stable and positions retain capacity priority", t => {
  const { root, track, opened } = suite(t);
  let now = BASE;
  const book = track(new PoloqInsights(root, { now: () => now }));
  assert.throws(() => book.configure({ market: "spot", fixed: ["BTCUSDT", "BTCUSDT"] }), { code: "VALIDATION_ERROR" });
  assert.throws(() => book.configure({ market: "spot", fixed: ["/secret"] }), { code: "VALIDATION_ERROR" });
  book.configure({ market: "spot", fixed: ["BTCUSDT", "OUSDT"], mode: "realtime" });
  const catalog = ["BTCUSDT", "OUSDT", "XUSDT", "YUSDT", "ZUSDT", "WUSDT"];
  assert.deepEqual(book.plan("spot", marketList(catalog.slice(2)), catalog), ["BTCUSDT", "OUSDT", "XUSDT", "YUSDT", "ZUSDT"]);
  now += 60_000;
  assert.deepEqual(book.plan("spot", marketList(catalog.slice(2).reverse()), catalog), ["BTCUSDT", "OUSDT", "XUSDT", "YUSDT", "ZUSDT"]);
  now += 300_000;
  assert.deepEqual(book.plan("spot", marketList(catalog.slice(2).reverse()), catalog), ["BTCUSDT", "OUSDT", "WUSDT", "ZUSDT", "YUSDT"]);
  const flow = track(new PoloqFlow({ now: () => now, WebSocketImpl: null }));
  flow.watch("spot", Array.from({ length: 8 }, (_, i) => `A${i}USDT`), "one");
  flow.watch("spot", Array.from({ length: 8 }, (_, i) => `B${i}USDT`), "two");
  flow.protect("spot", ["OUSDT"]);
  assert.equal(flow.watching("spot").length, 16);
  assert.equal(flow.watching("spot")[0], "OUSDT");
  book.close(); opened.splice(opened.indexOf(book), 1);
  const reloaded = track(new PoloqInsights(root, { now: () => now }));
  assert.deepEqual(reloaded.config("spot"), { fixed: ["BTCUSDT", "OUSDT"], mode: "realtime", modelId: null });
});

test("automatic choice is deterministic across models, selected ID is exact, short horizons cannot grade regular Poloq", () => {
  const preferred = sampleModel({ days: 30, byTime: [], validatedGroups: 0 });
  const fallback = sampleModel({ days: 7 });
  const short = sampleModel({ days: 30, horizonMinutes: 3 });
  const models = [preferred, fallback, short];
  const trace = {};
  const evaluate = (policy, details) => PoloqTrainer.prototype.grade.call({ state: { models } }, "spot", "BTCUSDT", "long", BASE, .7, .1, policy, details);
  const auto = evaluate({ mode: "auto" }, trace);
  assert.equal(auto.modelId, modelId(fallback));
  assert.equal(trace.profile.id, modelId(fallback));
  assert.equal(trace.profile.horizonMinutes, 15);
  assert.equal(evaluate({ mode: "pinned", modelId: modelId(preferred) }, {}), null);
  assert.equal(evaluate({ mode: "pinned", modelId: modelId(short) }, {}), null);
  assert.equal(describeModel(short, BASE).eligible, false);
  assert.equal(describeModel(short, BASE).kind, "scalping");
  assert.equal(evaluate({ mode: "realtime" }, {}), null);
  assert.equal(evaluate({ mode: "auto", strictLongest: true }, {}), null, "Live keeps original longest-only archive selection");
});

test("a pinned model never silently falls back to a ready realtime observation", t => {
  const { root, track } = suite(t);
  const model = sampleModel({ byTime: [], validatedGroups: 0 });
  const trainer = { state: { models: [model] }, grade: PoloqTrainer.prototype.grade };
  const insights = track(new PoloqInsights(root, { now: () => BASE, trainer }));
  insights.configure({ market: "spot", mode: "pinned", modelId: modelId(model) });
  const engine = track(new PoloqEngine(root, { now: () => BASE, WebSocketImpl: null, trainer, insights }));
  t.mock.method(engine.flow, "snapshot", () => ({ connected: true, ready: true, warmupMs: 0, ageMs: 10,
    trades: 300, buyUsdt: 90000, sellUsdt: 10000, deltaUsdt: 80000, imbalance: .8, time: BASE }));
  t.mock.method(engine.research, "observe", () => {});
  t.mock.method(engine.research, "grade", () => ({ ready: true, samples: 40, edgeNetPct: .5, reason: "ready" }));
  const result = engine.evaluate("spot", "BTCUSDT", "long", 100, .1);
  assert.equal(result.ready, false);
  assert.equal(result.flow.diagnostics.source, "none");
  assert.equal(result.flow.diagnostics.candidateModelId, modelId(model));
  assert.equal(result.flow.diagnostics.gates.find(g => g.id === "evidence").passed, false);
  assert.equal(result.flow.diagnostics.gates.find(g => g.id === "imbalance").passed, true);
  const live = engine.evaluate("spot", "BTCUSDT", "long", 100, .1, BASE, "live-trading/spot");
  assert.equal(live.ready, true, "Paper override does not modify automatic evidence selection for exchange scanners");
  assert.equal(live.flow.diagnostics.source, "realtime");
});

test("scanner decisions persist and only observed later public prices settle rejection outcomes", t => {
  const { root, track, opened } = suite(t);
  let now = BASE;
  const book = track(new PoloqInsights(root, { now: () => now }));
  const flow = track(new PoloqFlow({ now: () => now, WebSocketImpl: null }));
  const candidate = { symbol: "OUSDT", side: "short", eligible: false, reason: "Brak dowodu", costPct: .2 };
  book.record("paper-futures", "futures", [candidate], now, new Map([["OUSDT", { bid: 100, ask: 100 }]]));
  assert.equal(book.snapshot(flow).rejectedOutcomes[0].returns[0].state, "pending");
  now += 15 * 60_000;
  book.record("paper-futures", "futures", [], now, new Map([["OUSDT", { bid: 99, ask: 99 }]]));
  assert.ok(Math.abs(book.snapshot(flow).rejectedOutcomes[0].returns[0].netPct - .8) < 1e-8);
  now += 16 * 60_000 + 60_001;
  book.record("paper-futures", "futures", [], now, new Map([["OUSDT", { bid: 97, ask: 97 }]]));
  assert.equal(book.snapshot(flow).rejectedOutcomes[0].returns[1].state, "missing");
  book.close(); opened.splice(opened.indexOf(book), 1);
  const reloaded = track(new PoloqInsights(root, { now: () => now }));
  const view = reloaded.snapshot(flow);
  assert.equal(view.counts.rejected, 1);
  assert.equal(view.periods.hour.rejected, 1);
  assert.equal(view.rejectedOutcomes[0].returns[0].state, "measured");
});

test("research commands run standalone public monitoring, never Live, and emergency stop disables scalping", async t => {
  const { root, track } = suite(t);
  let now = BASE;
  const ticker = { symbol: "OUSDT", turnover: 20_000_000, bid: 99.99, ask: 100.01 };
  const bybit = { spotTickers: async () => ({ time: now, tickers: [ticker] }),
    spotInstruments: async () => ({ time: now, instruments: [{ symbol: "OUSDT", base: "O", quote: "USDT" }] }) };
  const service = track(new TradingService(root, { now: () => now, monotonicNow: () => now - BASE,
    WebSocketImpl: null, bybit }));
  assert.equal(service.dispatch({ type: "researchSnapshot" }).scalp.active, false);
  service.dispatch({ type: "researchConfigure", options: { market: "spot", fixed: ["OUSDT"] } });
  assert.equal(service.dispatch({ type: "scalpConfigure", options: { enabled: true, market: "spot" } }).active, true);
  service.tickResearch();
  await new Promise(resolve => setImmediate(resolve));
  now += 2000;
  service.tickResearch();
  assert.deepEqual(service.dispatch({ type: "researchSnapshot" }).monitors.spot.watching, ["OUSDT"]);
  assert.equal(service.dispatch({ type: "exchangeSnapshot", environment: "live-trading", market: "spot" }).running, false);
  assert.throws(() => service.dispatch({ type: "researchConfigure", options: { market: "spot", fixed: ["ETHUSDT"] } }),
    { code: "VALIDATION_ERROR" });
  service.dispatch({ type: "kill", environment: "paper" });
  assert.equal(service.dispatch({ type: "researchSnapshot" }).scalp.active, false);
});
