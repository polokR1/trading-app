"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const spotModel = require("../backend/auto-model");
const futuresModel = require("../backend/futures-model");
const { getCandles, measureBook } = require("../scripts/paper-backtest-data");
const { replayMarket } = require("../scripts/paper-backtest");

const { BAR_MS } = spotModel;
const from = Date.UTC(2026, 8, 1);
const symbol = "BTCUSDT";

function dataset(count, market = "spot") {
  const instrument = { symbol, base: "BTC", quote: "USDT", settle: "USDT",
    fundingIntervalMinutes: 60, qtyStep: 0.001, minOrderQty: 0.001, minNotional: 5 };
  const candles = Array.from({ length: 399 + count }, (_, i) => ({
    time: from + (i - 399) * BAR_MS, open: 100, high: 100.1, low: 99.9, close: 100, turnover: 200_000
  }));
  const funding = market === "spot" ? [] : [
    { time: from - 60 * 60_000, rate: 0.0002 }, { time: from + BAR_MS, rate: 0.001 }
  ];
  return [{ instrument, candles, funding, interest: [] }];
}

const options = { from, to: from + 2 * BAR_MS, risk: "low", maxHoldMinutes: 60, variants: [{ name: "baseline", spreadBps: 6 }] };
const ready = { grossPct: 1, netPct: 0.6, validationTrades: 10, validationNetPct: 0.3, ready: true };

test("download uses non-overlapping closed-candle ranges and detects missing bars", async () => {
  const requests = [];
  async function request(method, params) {
    requests.push({ method, ...params });
    const count = Math.floor((params.end - params.start) / BAR_MS) + 1;
    return { symbol, list: Array.from({ length: count }, (_, i) => (
      [String(params.start + (count - 1 - i) * BAR_MS), "100", "102", "98", "101", "500", "50000"]
    )) };
  }
  const to = from + 1_001 * BAR_MS;
  const candles = await getCandles(request, "spot", symbol, from, to);
  assert.equal(candles.length, 1_001);
  assert.equal(candles[0].time, from);
  assert.equal(candles.at(-1).time + BAR_MS, to);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].end + 1, requests[1].start);
  const missing = async (...args) => { const result = await request(...args); result.list.pop(); return result; };
  await assert.rejects(getCandles(missing, "spot", symbol, from, to), /Nieciągłe świece/);
});

test("book depth sweeps prices for the same quantity and reports partial fills", () => {
  const book = { b: [["99.9", "1"], ["99.8", "2"]], a: [["100.1", "1"], ["100.2", "1"]] };
  const full = measureBook(book, 150);
  assert.equal(full.mid, 100);
  assert.equal(full.qty, 1.5);
  assert.ok(Math.abs(full.roundTripBps - (150.2 - 149.8) / 150 * 10_000) < 1e-8);
  const partial = measureBook(book, 250);
  assert.equal(partial.buy.filled, 2);
  assert.equal(partial.sell.filled, 2.5);
  assert.equal(partial.roundTripBps, null);
});

test("Spot uses only prior closes for signals and resolves a two-sided candle against the position", async () => {
  const data = dataset(2);
  Object.assign(data[0].candles[399], { high: 108, low: 94 });
  const histories = [];
  const report = await replayMarket(data, "spot", options, {
    analyze: candles => { histories.push(candles.at(-1).time); return histories.length === 1 ? ready : { ...ready, ready: false }; }
  });
  assert.deepEqual(histories, [from - BAR_MS, from]);
  const result = report.baseline;
  assert.equal(result.closed, 1);
  assert.equal(result.wins, 0);
  assert.equal(result.trades[0].reason, "Stop loss");
  assert.equal(result.trades[0].openedAt, from);
  assert.ok(result.trades[0].fees > 0);
  assert.ok(result.trades[0].pnl < 0);
  assert.equal(result.open, 0);
});

test("Futures accounts for actual funding held through settlement without treating that rate as a prior signal", async () => {
  const costs = [];
  const data = dataset(2, "linear");
  const report = await replayMarket(data, "linear", options, {
    analyze: (_candles, { costPct }) => {
      costs.push(costPct);
      return { long: ready, short: { ...ready, ready: false } };
    }
  });
  const result = report.baseline;
  assert.equal(result.open, 1);
  assert.equal(result.closed, 0);
  assert.ok(result.funding < 0);
  assert.equal(costs[0], costs[1], "current settlement is excluded from signal cost at that boundary");
  assert.ok(result.net < result.funding, "marked equity includes costs of both sides");
});

test("separate filter experiments share the same causal scan and do not change the baseline", async () => {
  const data = dataset(2, "linear");
  const variants = [...options.variants, { name: "growth", spreadBps: 6, filter: "interest" }];
  let scores = 0;
  const report = await replayMarket(data, "linear", { ...options, variants }, {
    analyze: () => { scores++; return { long: ready, short: { ...ready, ready: false } }; }
  });
  assert.equal(scores, 2);
  assert.equal(report.baseline.open, 1);
  assert.equal(report.growth.open, 0);
  assert.equal(report.growth.filteredSignals, 2);
});

test("breakout uses the last closed candle and news blocks entries only during the pause", async () => {
  const data = dataset(2);
  for (const candle of data[0].candles) Object.assign(candle, { high: 100.25, low: 99.75 });
  Object.assign(data[0].candles[399], { high: 100.4, close: 100.3 });
  Object.assign(data[0].candles[400], { open: 100.3, high: 100.4, close: 100.3 });
  const variants = [
    { name: "breakout", spreadBps: 6, entryRule: "breakout" },
    { name: "news", spreadBps: 6, newsPause: true }
  ];
  const report = await replayMarket(data, "spot", { ...options, variants, newsAt: time => time === from },
    { analyze: () => ready });
  const firstBar = await replayMarket(data, "spot", { ...options, to: from + BAR_MS, variants: [variants[0]] });
  assert.equal(firstBar.breakout.opened, 0);
  assert.equal(report.breakout.opened, 1);
  assert.equal(report.breakout.signalBars, 1);
  assert.equal(report.news.opened, 1);
  assert.equal(report.news.filteredSignals, 1);
});

test("the open-interest filter accepts prior growth and ignores a point at the decision timestamp", async () => {
  const hour = 60 * 60_000;
  const data = dataset(2, "linear");
  data[0].interest = [
    { time: from - 5 * hour, value: 100 }, { time: from - hour, value: 120 }, { time: from, value: 50 }
  ];
  const variants = [{ name: "growth", spreadBps: 6, filter: "interest" }];
  const report = await replayMarket(data, "linear", { ...options, variants }, {
    analyze: () => ({ long: ready, short: { ...ready, ready: false } })
  });
  assert.equal(report.growth.opened, 1);
  assert.equal(report.growth.signalBars, 1);
  assert.equal(report.growth.filteredSignals, 1);
});

test("a lower expected return threshold affects both the validation and the current signal", () => {
  const candles = dataset(0)[0].candles.map((bar, i) => {
    const open = 100 * 1.001 ** i;
    const close = open * 1.001;
    return { ...bar, open, low: open, close, high: close };
  });
  const options = { costPct: 0.37 };
  const rules = { minNetPct: 0, stopLossPct: 2, minValidationTrades: 5 };
  assert.equal(spotModel.analyzePair(candles, options).ready, false);
  assert.equal(spotModel.analyzePair(candles, { ...options, rules }).ready, true);
  assert.equal(futuresModel.analyzePair(candles, options).long.ready, false);
  assert.equal(futuresModel.analyzePair(candles, { ...options, rules }).long.ready, true);
  for (const candle of candles.slice(-79)) candle.low *= 0.983;
  const tight = { ...rules, stopLossPct: 1.5 };
  assert.ok(spotModel.analyzePair(candles, { ...options, rules: tight }).validationNetPct < 0);
  assert.ok(futuresModel.analyzePair(candles, { ...options, rules: tight }).long.validationNetPct < 0);
  assert.ok(spotModel.analyzePair(candles, { ...options, rules }).validationNetPct > 0);
});

test("changing the minimum validation count still requires a profitable majority", () => {
  const candles = dataset(0)[0].candles.map((bar, i) => {
    const open = 100 * 1.002 ** i;
    const close = open * 1.002;
    return { ...bar, open, low: open, close, high: close };
  });
  const scoringIndices = new Set([319, 323, 327, 398]);
  const fit = { holdoutStart: 319, predictAt: index => scoringIndices.has(index) ? 1 : 0 };
  const options = { costPct: 0.37 };
  const rules = { minNetPct: 0.08, stopLossPct: 2, minValidationTrades: 3 };
  assert.equal(spotModel.analyzePair(candles, options, fit).validationTrades, 3);
  assert.equal(spotModel.analyzePair(candles, options, fit).ready, false);
  assert.equal(spotModel.analyzePair(candles, { ...options, rules }, fit).ready, true);
  assert.equal(futuresModel.analyzePair(candles, { ...options, rules }, fit).long.ready, true);
  for (const candle of [candles[320], candles[324]]) candle.low *= 0.975;
  assert.equal(spotModel.analyzePair(candles, { ...options, rules }, fit).ready, false);
  assert.equal(futuresModel.analyzePair(candles, { ...options, rules }, fit).long.ready, false);
});

test("replay applies the entry threshold again after repricing the candidate", async () => {
  const variants = [...options.variants, { name: "easier", spreadBps: 6, rules: { minNetPct: 0.04 } }];
  const result = await replayMarket(dataset(2), "spot", { ...options, variants }, {
    analyze: (_candles, { costPct }) => ({ ...ready, grossPct: (100 + 0.05) / (1 - costPct / 100) - 100, netPct: 0.05 })
  });
  assert.equal(result.baseline.opened, 0);
  assert.equal(result.easier.opened, 1);
});

test("a tighter research stop closes a Spot long and a Futures short at their own levels", async () => {
  const variants = [...options.variants, { name: "tight", spreadBps: 6, rules: { stopLossPct: 1.5 } }];
  for (const market of ["spot", "linear"]) {
    const data = dataset(1, market);
    Object.assign(data[0].candles[399], { low: 98.25, high: 101.75 });
    const result = await replayMarket(data, market, { ...options, to: from + BAR_MS, variants }, {
      analyze: () => market === "spot" ? ready : { long: { ...ready, ready: false }, short: ready }
    });
    assert.equal(result.baseline.open, 1);
    assert.equal(result.tight.closed, 1);
    const trade = result.tight.trades[0];
    assert.equal(trade.reason, "Stop loss");
    assert.ok(Math.abs(trade.exit / trade.entry - (market === "spot" ? 0.985 : 1.015)) < 1e-9);
  }
});

test("the replay blocks re-entry on the stopped symbol until the variant's cooldown expires", async () => {
  const data = dataset(6);
  Object.assign(data[0].candles[399], { low: 97 });
  const variants = [...options.variants, { name: "cooldown", spreadBps: 6, cooldownMinutes: 60 }];
  const result = await replayMarket(data, "spot", { ...options, to: from + 6 * BAR_MS, variants }, {
    analyze: () => ready
  });
  assert.equal(result.baseline.trades[1].openedAt, from + BAR_MS);
  assert.equal(result.cooldown.closed, 1);
  assert.equal(result.cooldown.open, 1);
  assert.equal(result.cooldown.opened, 2);
  assert.equal(result.cooldown.cooldownRejections, 4);
});

test("forecast horizons are scored separately, while expiry and entry cadence are applied per portfolio", async () => {
  const variants = [...options.variants,
    { name: "slower", spreadBps: 6, horizonBars: 8, maxHoldMinutes: 120, entryCadenceBars: 2 }];
  const horizons = [];
  const result = await replayMarket(dataset(9), "spot", { ...options, to: from + 9 * BAR_MS, variants }, {
    analyze: (_candles, { horizonBars }) => { horizons.push(horizonBars); return ready; }
  });
  assert.equal(horizons.filter(value => value === 4).length, 9);
  assert.equal(horizons.filter(value => value === 8).length, 5);
  assert.equal(result.baseline.trades[0].closedAt - from, 60 * 60_000);
  assert.equal(result.slower.trades[0].closedAt - from, 120 * 60_000);
});
