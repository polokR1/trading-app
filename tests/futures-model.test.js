"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { analyzePair } = require("../backend/futures-model");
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
