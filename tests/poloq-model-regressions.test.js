"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { buildModel, FIVE_MIN_MS, validateOptions } = require("../backend/poloq-history");
const { PoloqTrainer } = require("../backend/poloq-trainer");

const START = Date.parse("2026-11-30T00:00:00Z");
const NOW = Date.parse("2026-12-02T09:00:00Z");
const OPTIONS = validateOptions({ market: "futures", symbol: "ETHUSDT",
  days: 1, endDate: "2026-11-30", horizonMinutes: 15, costPct: .05 }, NOW);

function oneDayBuckets(concentrateSignals = false) {
  const buckets = new Map();
  for (let index = 0; index < 288; index++) {
    const time = START + index * FIVE_MIN_MS;
    const active = !concentrateSignals || (index >= 72 && index < 144);
    buckets.set(time, { time, trades: 50, buyUsdt: active ? 85000 : 15000, sellUsdt: 15000,
      flowTrades: 40, flowBuyUsdt: 15000, flowSellUsdt: active ? 85000 : 15000,
      lastAt: time + FIVE_MIN_MS - 1, lastPrice: 100 * Math.exp(-index / 500) });
  }
  return buckets;
}

test("calendar movement includes earliest hours and uses direction from the three-minute trade window", () => {
  const model = buildModel(OPTIONS, oneDayBuckets(), NOW);
  const midnight = model.byWeekHour.find(row => row.kind === "day-1" && row.hour === 0);
  assert.equal(midnight.side, "short");
  assert.equal(midnight.trainSamples, 4);
  assert.equal(midnight.testSamples, 0);
  assert.equal(midnight.movementSamples, 4);
  assert.ok(midnight.priceChangePct < 0);
  assert.equal(midnight.priceUpRate, 0);
});

test("a one-day calendar report cannot approve an entry even when one time band meets sample thresholds", () => {
  const buckets = oneDayBuckets(true);
  for (const bucket of buckets.values()) {
    bucket.lastPrice = 10000 / bucket.lastPrice;
    [bucket.flowBuyUsdt, bucket.flowSellUsdt] = [bucket.flowSellUsdt, bucket.flowBuyUsdt];
  }
  const model = buildModel(OPTIONS, buckets, NOW);
  const band = model.byTime.find(row => row.hour === 6 && row.side === "long");
  assert.ok(band.trainSamples >= 12);
  assert.ok(band.testSamples >= 8);
  assert.ok(band.trainNetPct > 0 && band.testNetPct > 0);
  assert.equal(band.movementSamples, 24);
  assert.equal(model.trainSamples + model.testSamples, 23, "embargo removes one label from fitting and testing");
  assert.equal(band.ready, false);
  assert.equal(model.validatedGroups, 0);
});

test("grading uses available multi-day models with matching trade windows", () => {
  const at = Date.parse("2026-12-02T13:00:00Z");
  const group = { kind: "weekday", hour: 12, side: "long", strength: "high", ready: true,
    edgeNetPct: .5, trainSamples: 24, testSamples: 12, testNetPct: .4, testWinRate: .75 };
  const eligible = { version: 2, market: "futures", symbol: "ETHUSDT", days: 7,
    endAt: START + 86_400_000, generatedAt: at - 1, costPct: .1,
    byTime: [group], byHour: [], byWeekHour: [] };
  const grade = models => PoloqTrainer.prototype.grade.call({ state: { models } },
    "futures", "ETHUSDT", "long", at, .7, .1);
  assert.equal(grade([eligible])?.ready, true);
  assert.equal(grade([{ ...eligible, generatedAt: at + 1 }]), null);
  assert.equal(grade([{ ...eligible, days: 1 }]), null);
  assert.equal(grade([{ ...eligible, version: 1 }]), null);
});
