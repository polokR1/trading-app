"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { utcSlot, validCalendarFilter, calendarAllows, summarizeCalendarHours,
  BAR_MS, HOUR_MS, HOURS_PER_WEEK } = require("../backend/market-calendar");
const { replayMarket } = require("../scripts/paper-backtest");

test("UTC calendar assigns Monday=0, Sunday=6 and is independent of local time", () => {
  const monday = Date.parse("2026-11-30T00:00:00Z");
  const sunday = Date.parse("2026-12-06T23:00:00Z");
  assert.deepEqual(utcSlot(monday), { dayUtc: 0, hourUtc: 0, slot: 0, weekend: false });
  assert.deepEqual(utcSlot(sunday), { dayUtc: 6, hourUtc: 23, slot: 167, weekend: true });
  assert.equal(utcSlot(Date.parse("2026-03-29T01:00:00Z")).hourUtc, 1);
  assert.throws(() => utcSlot(NaN), RangeError);
});

test("calendar filters reject bad data and operate only on UTC slots", () => {
  const friday = Date.parse("2026-12-04T15:15:00Z");
  const saturday = Date.parse("2026-12-05T15:15:00Z");
  const filter = { daysUtc: [0, 1, 2, 3, 4], hoursUtc: [14, 15, 16] };
  assert.ok(validCalendarFilter(filter));
  assert.equal(calendarAllows(friday, filter), true);
  assert.equal(calendarAllows(saturday, filter), false);
  assert.equal(calendarAllows(friday - 5 * HOUR_MS, filter), false);
  assert.equal(calendarAllows(friday), true);
  for (const bad of [{}, { daysUtc: [] }, { daysUtc: [1, 1] }, { hoursUtc: [24] },
    { daysUtc: [-1] }, { daysUtc: ["1"] }, { timezone: "Europe/Warsaw" }, []]) {
    assert.equal(validCalendarFilter(bad), false);
    assert.throws(() => calendarAllows(friday, bad), RangeError);
  }
});

test("a full seven-day sample has exactly 168 separate non-overlapping UTC hours", () => {
  const from = Date.parse("2026-11-30T00:00:00Z");
  const candles = Array.from({ length: HOURS_PER_WEEK * 4 }, (_, n) => ({
    time: from + n * BAR_MS,
    open: 100, close: 100.1, high: 100.3, low: 99.7,
    turnover: 500 + Math.floor(n / 4) * 10
  }));
  const result = summarizeCalendarHours(candles, { from, to: from + HOURS_PER_WEEK * HOUR_MS });
  assert.equal(result.hours, 168);
  assert.equal(result.slots.length, 168);
  assert.ok(result.slots.every(row => row.samples === 1));
  assert.equal(result.slots[0].averageTurnoverUsdt, 2000);
  assert.equal(result.slots[167].averageTurnoverUsdt, 2000 + 167 * 40);
  assert.ok(Math.abs(result.slots[0].averageReturnPct - 0.1) < 1e-8);
  assert.equal(result.slots[167].dayUtc, 6);
  assert.equal(result.slots[167].hourUtc, 23);
});

test("research fails closed on missing 15-minute bars and incomplete hours", () => {
  const from = Date.parse("2026-11-30T00:00:00Z");
  const candles = Array.from({ length: 4 }, (_, i) => ({
    time: from + i * BAR_MS, open: 100, high: 101, low: 99, close: 100, turnover: 100
  }));
  assert.equal(summarizeCalendarHours(candles, { from, to: from + HOUR_MS }).slots[0].samples, 1);
  assert.throws(() => summarizeCalendarHours(candles.slice(0, 3), { from, to: from + HOUR_MS }), RangeError);
  assert.throws(() => summarizeCalendarHours([candles[0], ...candles.slice(2)], { from, to: from + HOUR_MS }), RangeError);
  assert.throws(() => summarizeCalendarHours(candles, { from: from + BAR_MS, to: from + HOUR_MS }), RangeError);
});

test("UTC time filter blocks ONLY Paper entries, preserves the baseline and reports filtering", async () => {
  const from = Date.parse("2026-09-01T00:00:00Z"); // Tuesday
  const candles = Array.from({ length: 401 }, (_, n) => ({
    time: from + (n - 399) * BAR_MS, open: 100, high: 100.1, low: 99.9,
    close: 100, turnover: 200_000
  }));
  const data = [{ instrument: { symbol: "BTCUSDT", base: "BTC", quote: "USDT", settle: "USDT",
    fundingIntervalMinutes: 60, qtyStep: 0.001, minOrderQty: 0.001, minNotional: 5 },
    candles, funding: [], interest: [] }];
  const ready = { grossPct: 1, netPct: 0.6, validationTrades: 10, validationNetPct: 0.3, ready: true };
  const report = await replayMarket(data, "spot", { from, to: from + 2 * BAR_MS, risk: "low",
    maxHoldMinutes: 60, variants: [
      { name: "baseline", spreadBps: 6 },
      { name: "tuesday", spreadBps: 6, calendarFilter: { daysUtc: [1] } },
      { name: "weekend", spreadBps: 6, calendarFilter: { daysUtc: [5, 6] } }
    ] }, { analyze: () => ready });
  assert.equal(report.baseline.opened, 1);
  assert.equal(report.tuesday.opened, 1);
  assert.equal(report.weekend.opened, 0);
  assert.equal(report.weekend.filteredSignals, 2);
  assert.deepEqual(report.weekend.calendarFilter, { daysUtc: [5, 6] });
  assert.equal(Object.hasOwn(report.baseline, "calendarFilter"), false);
});

test("Paper replay rejects invalid calendar rules rather than starting an experiment", async () => {
  await assert.rejects(replayMarket([], "spot", {
    from: 0, to: HOUR_MS, risk: "low", maxHoldMinutes: 60,
    variants: [{ name: "invalid", spreadBps: 6, calendarFilter: { hoursUtc: [25] } }]
  }), /Nieprawidłowy zakres|Nieprawidłowe warianty/);
});
