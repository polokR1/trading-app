"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createRequester, downloadDataset } = require("./paper-backtest-data");
const { replayMarket } = require("./paper-backtest");

const variants = [
  { name: "baseline" },
  { name: "entry004", rules: { minNetPct: 0.04 } },
  { name: "entry000", rules: { minNetPct: 0 } },
  { name: "stop15", rules: { stopLossPct: 1.5 } },
  { name: "stop25", rules: { stopLossPct: 2.5 } },
  { name: "validation3", rules: { minValidationTrades: 3 } }
].map(variant => ({ ...variant, spreadBps: 6 }));

async function main([sourceDirectory, checkDate, outputDirectory, ...extra]) {
  if (!sourceDirectory || !checkDate || !outputDirectory || extra.length) {
    throw new Error("node scripts/paper-tuning.js KATALOG_POPRZEDNIEGO_TESTU RRRR-MM-DD KATALOG_WYNIKU");
  }
  const baseline = JSON.parse(await fs.readFile(path.join(sourceDirectory, "results.json"), "utf8"));
  const checkFrom = Date.parse(checkDate + "T00:00:00Z");
  if (!Number.isFinite(checkFrom) || new Date(checkFrom).toISOString().slice(0, 10) !== checkDate
      || checkFrom >= baseline.from) throw new Error("Początek dodatkowej próby musi przypadać przed poprzednim testem.");
  const { from, boundary, to, symbols, risk, maxHoldMinutes, settings } = baseline;
  const request = createRequester();
  const onProgress = (market, symbol, series) => console.log(market, symbol, series.candles.length, "świec");
  const source = await downloadDataset({ request, directory: path.join(sourceDirectory, "data"), from, to, symbols, onProgress });
  const checked = await downloadDataset({ request, directory: path.join(outputDirectory, "check-data"),
    from: checkFrom, to: from, symbols, onProgress });
  const periods = [
    { name: "reference", from, to: boundary, data: source },
    { name: "evaluation", from: boundary, to, data: source },
    { name: "earlierCheck", from: checkFrom, to: from, data: checked }
  ];
  const report = { symbols, risk, maxHoldMinutes, settings, variants, sample: {} };
  const output = path.resolve(outputDirectory, "tuning-results.json");
  for (const period of periods) {
    const sample = report.sample[period.name] = { from: period.from, to: period.to };
    for (const market of ["spot", "linear"]) {
      sample[market] = await replayMarket(period.data[market], market,
        { from: period.from, to: period.to, risk, maxHoldMinutes, settings, variants },
        { onProgress: (done, total) => console.log(period.name, market, done + "/" + total) });
      if (period.name !== "earlierCheck") {
        const { rules: _currentRules, ...current } = sample[market].baseline;
        const { rules: _previousRules, ...previous } = baseline.sample[period.name][market].baseline;
        assert.deepEqual(current, previous, "Próba bazowa musi odtworzyć pełny poprzedni wynik");
      }
      for (const [variant, result] of Object.entries(sample[market])) {
        console.log(period.name, market, variant, result.closed, "zamknięte",
          result.net.toFixed(2), "USDT netto", result.maxDrawdownPct.toFixed(2), "% obsunięcia");
      }
    }
  }
  await fs.writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.log(output);
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
