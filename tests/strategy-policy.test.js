"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { validSelection, selectSignal, seriesValid, calendarAllows } = require("../backend/strategy-policy");
const { scan: spotScan, rankCandidates } = require("../backend/auto-scan");

const BAR = 900_000;
const NOW = Date.parse("2026-12-01T14:07:00Z");
const lastBar = Math.floor(NOW / BAR) * BAR - BAR;
function candles(rate = 0.003, size = 360) {
  let price = 100;
  return Array.from({ length: size }, (_, i) => {
    const open = price;
    price *= 1 + rate;
    return { time: lastBar - (size - i - 1) * BAR, open, close: price,
      high: Math.max(open, price), low: Math.min(open, price), turnover: 1_000_000 };
  });
}
test("a chosen trend or breakout creates its own long signal without the regression model", () => {
  const bars = candles();
  const disallowed = { ready: false, grossPct: -2, netPct: -2.3, validationTrades: 0 };
  for (const strategy of ["trend", "breakout"]) {
    const output = selectSignal(bars, NOW, "long", [strategy], 0.3, "spot", disallowed);
    assert.equal(output.strategy, strategy);
    assert.equal(output.ready, true);
    assert.ok(output.validationTrades >= 5);
    assert.ok(output.validationNetPct > 0);
    assert.ok(output.netPct > 0);
  }
  const both = selectSignal(bars, NOW, "long", ["trend", "breakout"], 0.3, "spot", disallowed);
  assert.equal(both.ready, true);
  assert.ok(["trend", "breakout"].includes(both.strategy));
});

test("Futures short signals are independent of bullish regression and confirm historical shorts", () => {
  const bearish = candles(-0.003);
  const signal = selectSignal(bearish, NOW, "short", ["trend"], 0.3, "futures",
    { ready: false, netPct: -3, grossPct: -3 });
  assert.equal(signal.strategy, "trend");
  assert.equal(signal.ready, true);
  assert.ok(signal.netPct > 0);
  assert.equal(selectSignal(bearish, NOW, "long", ["trend"], 0.3, "futures").ready, false);
});

test("model is only an entry strategy when explicitly selected; multi-select chooses an eligible signal", () => {
  const bearishModel = { ready: false, grossPct: -1, netPct: -1.3, validationTrades: 19, validationNetPct: -1 };
  const bullishModel = { ready: true, grossPct: 1.8, netPct: 1.49, validationTrades: 19, validationNetPct: 0.8 };
  assert.equal(selectSignal(candles(), NOW, "long", ["model"], 0.3, "spot", bearishModel).ready, false);
  assert.equal(selectSignal(candles(), NOW, "long", ["model", "trend"], 0.3, "spot", bearishModel).strategy, "trend");
  assert.equal(selectSignal(candles(), NOW, "long", ["model", "trend"], 0.3, "spot", bullishModel).strategy, "model");
  assert.equal(selectSignal(candles(), NOW, "long", ["trend"], 0.3, "spot", bullishModel).strategy, "trend");
});

test("time filters restrict entries but cannot independently create price directions", () => {
  const bars = candles();
  assert.equal(validSelection(["weekday"]), false);
  assert.equal(validSelection(["weekend", "us-hours"]), false);
  assert.equal(validSelection(["trend", "weekday", "us-hours"]), true);
  assert.equal(validSelection(["model", "trend", "trend"]), false);
  assert.equal(calendarAllows(NOW, ["trend", "weekday", "us-hours"]), true);
  const weekend = Date.parse("2026-12-05T14:00:00Z");
  assert.equal(selectSignal(bars, weekend, "long", ["trend", "weekday"], 0.3, "spot").ready, false);
  assert.equal(selectSignal(bars, NOW, "long", ["trend", "weekend"], 0.3, "spot").ready, false);
  assert.equal(selectSignal(bars, Date.parse("2026-12-01T07:00:00Z"), "long",
    ["trend", "us-hours"], 0.3, "spot").ready, false);
});

test("missing and corrupted closed candles do not produce technical signals", () => {
  const bars = candles();
  const incomplete = bars.filter((_, n) => n !== 230);
  assert.equal(seriesValid(incomplete), false);
  assert.equal(selectSignal(incomplete, NOW, "long", ["trend"], 0.3, "spot").ready, false);
  assert.equal(selectSignal(bars.slice(0, 100), NOW, "long", ["trend"], 0.3, "spot").ready, false);
  assert.equal(selectSignal(candles(0), NOW, "long", ["breakout"], 0.3, "spot").ready, false);
  assert.throws(() => selectSignal(bars, NOW, "short", ["trend"], 0.3, "spot"), RangeError);
});

test("Spot scanner uses selected trend even when the regression function must not run", async () => {
  const bars = candles();
  const close = bars.at(-1).close;
  const bybit = {
    spotInstruments: async () => ({ time: NOW, instruments: [{ symbol: "ETHUSDT", base: "ETH", quote: "USDT" }] }),
    spotNews: async () => ({ time: NOW, news: [] }),
    spotCandles: async () => ({ time: NOW, candles: bars })
  };
  const market = { time: NOW, tickers: new Map([["ETHUSDT",
    { symbol: "ETHUSDT", bid: close * 0.9999, ask: close * 1.0001, turnover: 5_000_000 }]]) };
  const data = await spotScan(bybit, market, new AbortController().signal, () => NOW,
    () => { throw new Error("Regression must not run when only Trend is selected"); },
    { minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize: 1 }, undefined, ["trend"]);
  assert.equal(data.candidates.length, 1);
  assert.equal(data.candidates[0].strategy, "trend");
  const ranked = rankCandidates(data, market, NOW);
  assert.equal(ranked[0].eligible, true);
  assert.ok(ranked[0].netPct > 0);
});
