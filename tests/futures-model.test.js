"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { analyzePair } = require("../backend/futures-model");
const { fitClosedCandles } = require("../backend/auto-model");
const BAR = 900_000;
function series(movement, count = 360) {
  let price = 100;
  return Array.from({ length: count }, (_, index) => {
    const open = price;
    price *= 1 + movement(index);
    return { time: 1_760_400_000_000 + index * BAR, open, close: price,
      high: Math.max(open, price), low: Math.min(open, price), turnover: 1_000_000 };
  });
}
test("one purged model evaluates both directional net returns and nonoverlapping validation", () => {
  for (const [movement, side, other] of [[0.003, "long", "short"], [-0.003, "short", "long"]]) {
    const result = analyzePair(series(() => movement), { costPct: 0.3 });
    assert.equal(result[side].ready, true);
    assert.equal(result[other].ready, false);
    assert.equal(result[side].validationTrades, 19);
    assert.ok(result[side].netPct > 0.8);
    assert.equal(result[side].side, side);
  }
});
test("ambiguous high/low candles use adverse stop first for long and short", () => {
  for (const [move, side] of [[0.003, "long"], [-0.003, "short"]]) {
    const candles = series(() => move).map((bar, index) => index < 280 ? bar
      : { ...bar, high: bar.open * 1.05, low: bar.open * 0.95 });
    const result = analyzePair(candles, { costPct: 0.3 })[side];
    assert.equal(result.ready, false);
    assert.ok(Math.abs(result.validationNetPct + 2.3) < 1e-8);
  }
});
test("holdout labels cannot train either direction and corrupt/short histories cannot trade", () => {
  const bullish = series(() => 0.003);
  const failing = series(index => index < 280 || index >= 342 ? 0.003 : -0.003);
  const good = analyzePair(bullish, { costPct: 0.3 });
  const bad = analyzePair(failing, { costPct: 0.3 });
  assert.ok(Math.abs(good.long.grossPct - bad.long.grossPct) < 1e-9);
  assert.equal(bad.long.ready, false);
  for (const history of [bullish.slice(0, 279), bullish.toReversed(), bullish.filter((_, i) => i !== 90),
    bullish.with(20, { ...bullish[20], low: bullish[20].high + 1 })]) {
    assert.equal(analyzePair(history, { costPct: 0.3 }), null);
  }
  assert.equal(analyzePair(bullish, { costPct: 30 }).long.ready, false);
});

test("Futures research horizons use the requested directional target, validation expiry and stride", () => {
  for (const [move, side, other] of [[0.003, "long", "short"], [-0.003, "short", "long"]]) {
    const candles = series(() => move);
    assert.deepEqual(analyzePair(candles, { costPct: 0.3 }), analyzePair(candles, { costPct: 0.3, horizonBars: 4 }));
    for (const [horizonBars, count] of [[2, 39], [4, 19], [8, 9]]) {
      const fit = fitClosedCandles(candles, horizonBars);
      const result = analyzePair(candles, { costPct: 0.3, horizonBars }, fit);
      const expected = (side === "long" ? 1 : -1) * 100 * ((1 + move) ** horizonBars - 1);
      assert.ok(Math.abs(result[side].grossPct - expected) < 1e-9);
      assert.ok(Math.abs(result[side].validationNetPct - (expected - 0.3)) < 1e-9);
      assert.equal(result[side].validationTrades, count);
      assert.equal(result[side].ready, true);
      assert.equal(result[other].ready, false);
      const ambiguous = candles.map((bar, i) => i < 280 ? bar : { ...bar, high: bar.open * 1.05, low: bar.open * 0.95 });
      const stopped = analyzePair(ambiguous, { costPct: 0.3, horizonBars })[side];
      assert.ok(Math.abs(stopped.validationNetPct + 2.3) < 1e-9);
      assert.equal(stopped.validationTrades, count);
      assert.equal(stopped.ready, false);
    }
  }
});

test("Futures refuses unsupported horizons or fitted models trained for another horizon", () => {
  const candles = series(() => 0.003);
  for (const horizonBars of [null, 0, 1, 3, 16, "4", NaN, Infinity]) {
    assert.equal(analyzePair(candles, { costPct: 0.3, horizonBars }), null);
  }
  assert.equal(analyzePair(candles, { costPct: 0.3, horizonBars: 2 }, fitClosedCandles(candles, 4)), null);
  assert.equal(analyzePair(candles, { costPct: 0.3 }, fitClosedCandles(candles, 8)), null);
});
