"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { summarizeCalendarHours } = require("../backend/market-calendar");
const { replayMarket } = require("./paper-backtest");

const WEEKDAYS = [0, 1, 2, 3, 4];
const WEEKENDS = [5, 6];
// Pre-registered UTC windows, not optimized from the evaluation period.
const VARIANTS = Object.freeze([
  { name: "baseline", spreadBps: 6 },
  { name: "weekdayUtc", spreadBps: 6, calendarFilter: { daysUtc: WEEKDAYS } },
  { name: "weekendUtc", spreadBps: 6, calendarFilter: { daysUtc: WEEKENDS } },
  { name: "hours00to07Utc", spreadBps: 6, calendarFilter: { hoursUtc: [0, 1, 2, 3, 4, 5, 6, 7] } },
  { name: "hours08to12Utc", spreadBps: 6, calendarFilter: { hoursUtc: [8, 9, 10, 11, 12] } },
  { name: "hours13to17Utc", spreadBps: 6, calendarFilter: { hoursUtc: [13, 14, 15, 16, 17] } },
  { name: "hours18to23Utc", spreadBps: 6, calendarFilter: { hoursUtc: [18, 19, 20, 21, 22, 23] } }
]);

async function main([directory, ...extra]) {
  if (!directory || extra.length) {
    throw new Error("Usage: node scripts/paper-calendar-study.js DIRECTORY_WITH_results.json");
  }
  const folder = path.resolve(directory);
  const old = JSON.parse(await fs.readFile(path.join(folder, "results.json"), "utf8"));
  const { from, boundary, to, symbols, risk, maxHoldMinutes, settings } = old;
  if (![from, boundary, to].every(Number.isSafeInteger) || from >= boundary || boundary >= to
      || !Array.isArray(symbols) || !symbols.length || !["low", "medium", "high"].includes(risk)) {
    throw new Error("The existing Paper backtest metadata is invalid.");
  }
  const report = {
    project: "PoloqP Trading AI", model: "UTC calendar research", timezone: "UTC", from, boundary, to,
    symbols, variants: VARIANTS, note: "Research only. 168 cells describe historical turnover and range, not a directional forecast.",
    markets: {}
  };
  for (const market of ["spot", "linear"]) {
    const data = [];
    const profiles = {};
    for (const symbol of symbols) {
      const file = path.join(folder, "data", "bybit-v1-" + market + "-" + symbol + "-" + from + "-" + to + ".json");
      const series = JSON.parse(await fs.readFile(file, "utf8"));
      if (series.instrument?.symbol !== symbol || !Array.isArray(series.candles)) {
        throw new Error("Unexpected saved candle series: " + market + " " + symbol);
      }
      data.push(series);
      profiles[symbol] = {
        reference: summarizeCalendarHours(series.candles, { from, to: boundary }),
        evaluation: summarizeCalendarHours(series.candles, { from: boundary, to })
      };
    }
    const results = {};
    for (const [phase, phaseFrom, phaseTo] of [
      ["reference", from, boundary], ["evaluation", boundary, to]
    ]) {
      const backtest = await replayMarket(data, market, {
        from: phaseFrom, to: phaseTo, risk, maxHoldMinutes, settings, variants: VARIANTS
      });
      const original = old.sample?.[phase]?.[market]?.baseline;
      if (original) {
        assert.ok(Math.abs(backtest.baseline.net - original.net) < 1e-6,
          "The original Paper baseline changed; stop this comparison.");
        assert.equal(backtest.baseline.closed, original.closed,
          "The original Paper trade count changed; stop this comparison.");
      }
      results[phase] = Object.fromEntries(Object.entries(backtest).map(([name, value]) => [name, {
        opened: value.opened, closed: value.closed, open: value.open, wins: value.wins,
        netUsdt: value.net, returnPct: value.returnPct, feesUsdt: value.fees,
        fundingUsdt: value.funding, maxDrawdownPct: value.maxDrawdownPct,
        signalBars: value.signalBars, filteredSignals: value.filteredSignals
      }]));
    }
    report.markets[market] = { profiles, results };
  }
  const output = path.join(folder, "market-calendar-report.json");
  await fs.writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.log("Calendar study written to", output);
  for (const [market, row] of Object.entries(report.markets)) {
    for (const [phase, variants] of Object.entries(row.results)) {
      for (const [name, metrics] of Object.entries(variants)) {
        console.log(market, phase, name, metrics.closed, "closed", metrics.netUsdt.toFixed(2), "USDT");
      }
    }
  }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
module.exports = { main, VARIANTS };
