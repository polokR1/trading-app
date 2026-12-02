"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { analyzePair, fitClosedCandles, grossReturn, HORIZON, HOLD_MS, DEFAULT_PAPER_RULES } = require("../backend/auto-model");

const INTERVAL = 15 * 60 * 1000;
const FIRST_OPEN = 1_760_400_000_000;
const COST = 0.25;

function series(movement, count = 360) {
  const candles = [];
  let price = 100;
  for (let index = 0; index < count; index++) {
    const open = price;
    price *= 1 + movement(index);
    candles.push({
      time: FIRST_OPEN + index * INTERVAL,
      open,
      high: Math.max(open, price),
      low: Math.min(open, price),
      close: price,
      turnover: 1_000_000
    });
  }
  return candles;
}

test("the fitted forecast and non-overlapping holdout trades account for both sides' costs", () => {
  const candles = series(() => 0.003);
  const result = analyzePair(candles, { costPct: COST });
  const expectedGross = 100 * (1.003 ** 4 - 1);
  const expectedNet = (100 + expectedGross) * (1 - COST / 100) - 100;

  assert.ok(Math.abs(result.grossPct - expectedGross) < 1e-9);
  assert.ok(Math.abs(result.netPct - expectedNet) < 1e-9);
  assert.ok(Math.abs(result.validationNetPct - expectedNet) < 1e-9);
  assert.equal(result.validationTrades, 19);
  assert.equal(result.ready, true);

  const expensive = analyzePair(candles, { costPct: 2 });
  assert.equal(expensive.grossPct, result.grossPct);
  assert.ok(expensive.netPct < 0);
  assert.equal(expensive.ready, false);
  assert.equal(expensive.validationTrades, 0);
  assert.equal(expensive.validationNetPct, null);
});

test("later losses prevent entry and held-out labels cannot influence the fitted forecast", () => {
  const bullish = series(() => 0.003);
  const failing = series(index => index < 280 || index >= 342 ? 0.003 : -0.003);
  const success = analyzePair(bullish, { costPct: COST });
  const failure = analyzePair(failing, { costPct: COST });

  assert.ok(Math.abs(failure.grossPct - success.grossPct) < 1e-9);
  assert.equal(failure.validationTrades, success.validationTrades);
  assert.ok(failure.validationNetPct < 0);
  assert.equal(failure.ready, false);
});

test("validation charges a stop on an ambiguous bar even if its take profit was also reachable", () => {
  const volatile = series(() => 0.003).map((candle, index) => index < 280 ? candle
    : { ...candle, high: candle.open * 1.05, low: candle.open * 0.97 });
  const result = analyzePair(volatile, { costPct: COST });
  const stopNet = 98 * (1 - COST / 100) - 100;
  assert.ok(result.netPct > 0);
  assert.equal(result.validationTrades, 19);
  assert.ok(Math.abs(result.validationNetPct - stopNet) < 1e-9);
  assert.equal(result.ready, false);
});

test("the learned features distinguish recent upward and downward moves", () => {
  const regime = index => Math.floor(index / 24) % 2 === 0 ? 0.003 : -0.003;
  const bullish = series(index => index < 344 ? regime(index) : 0.003);
  const bearish = series(index => index < 344 ? regime(index) : -0.003);
  const upward = analyzePair(bullish, { costPct: COST });
  const downward = analyzePair(bearish, { costPct: COST });

  assert.ok(upward.grossPct > 0.5);
  assert.ok(downward.grossPct < -0.5);
});

test("short, discontinuous, corrupted, or invalidly priced histories cannot trigger trades", () => {
  const full = series(() => 0.003);
  const gap = full.filter((_, index) => index !== 210);
  const corrupt = full.with(150, { ...full[150], high: 0 });

  for (const candles of [full.slice(0, 279), gap, corrupt, full.toReversed()]) {
    assert.equal(analyzePair(candles, { costPct: COST }), null);
  }
  for (const costPct of [-1, 100, NaN, "0.25"]) {
    assert.equal(analyzePair(full, { costPct }), null);
  }
  assert.equal(analyzePair(series(() => 0), { costPct: COST }).ready, false);
});

test("research horizons change Spot labels and nonoverlapping validation without changing the default", () => {
  const candles = series(() => 0.003);
  assert.equal(HORIZON, 4);
  assert.equal(HOLD_MS, 60 * 60_000);
  assert.deepEqual(Object.keys(DEFAULT_PAPER_RULES).sort(), ["minNetPct", "minValidationTrades", "stopLossPct"]);
  assert.deepEqual(analyzePair(candles, { costPct: COST }), analyzePair(candles, { costPct: COST, horizonBars: 4 }));
  for (const [horizonBars, count] of [[2, 39], [4, 19], [8, 9]]) {
    const fit = fitClosedCandles(candles, horizonBars);
    assert.equal(fit.horizonBars, horizonBars);
    const result = analyzePair(candles, { costPct: COST, horizonBars }, fit);
    const expectedGross = 100 * (1.003 ** horizonBars - 1);
    const expectedNet = (100 + expectedGross) * (1 - COST / 100) - 100;
    assert.ok(Math.abs(grossReturn(candles, 100, horizonBars) - expectedGross) < 1e-9);
    assert.ok(Math.abs(result.grossPct - expectedGross) < 1e-9);
    assert.ok(Math.abs(result.validationNetPct - expectedNet) < 1e-9);
    assert.equal(result.validationTrades, count);
    assert.equal(result.ready, true);
  }
});

test("every research horizon purges held-out labels and rejects incompatible fits", () => {
  const candles = series(() => 0.003);
  const changed = candles.with(280, { ...candles[280], close: candles[280].close * 1.08, high: candles[280].high * 1.08 });
  for (const horizonBars of [2, 4, 8]) {
    const originalFit = fitClosedCandles(candles, horizonBars);
    const changedFit = fitClosedCandles(changed, horizonBars);
    assert.equal(originalFit.holdoutStart, 280);
    assert.ok(Math.abs(originalFit.predictAt(359) - changedFit.predictAt(359)) < 1e-12);
    const mismatched = { ...originalFit, horizonBars: horizonBars === 2 ? 4 : 2 };
    assert.equal(analyzePair(candles, { costPct: COST, horizonBars }, mismatched), null);
  }
  for (const horizonBars of [null, 0, 1, 3, 16, "4", NaN, Infinity]) {
    assert.equal(fitClosedCandles(candles, horizonBars), null);
    assert.equal(analyzePair(candles, { costPct: COST, horizonBars }), null);
  }
  assert.equal(analyzePair(candles, { costPct: COST }, fitClosedCandles(candles, 2)), null);
});
