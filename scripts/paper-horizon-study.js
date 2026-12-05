"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { replayMarket } = require("./paper-backtest");
const { BAR_MS, HISTORY_BARS } = require("./paper-backtest-data");

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "LINKUSDT", "NEARUSDT", "ARBUSDT", "AVAXUSDT"];
const WINDOWS = [
  { name: "selection", from: "2026-10-25", to: "2026-11-15" },
  { name: "comparison", from: "2026-11-15", to: "2026-11-27" },
  { name: "recent", from: "2026-11-27", to: "2026-12-02" }
];
const SETTINGS = Object.freeze({ minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize: 8 });
const STANDARD = {
  baseline: {},
  forecast30: { horizonBars: 2 },
  forecast120: { horizonBars: 8 },
  hold120: { maxHoldMinutes: 120 },
  hold240: { maxHoldMinutes: 240 },
  forecast120Hold120: { horizonBars: 8, maxHoldMinutes: 120 },
  cadence30: { entryCadenceBars: 2 },
  cadence60: { entryCadenceBars: 4 },
  cooldown60: { cooldownMinutes: 60 },
  cooldown240: { cooldownMinutes: 240 },
  trend: { filter: "trend" },
  threshold015: { rules: { minNetPct: 0.15 } },
  stop150: { rules: { stopLossPct: 1.5 } },
  stop250: { rules: { stopLossPct: 2.5 } }
};
const COOLDOWN_CHECK = {
  baseline: STANDARD.baseline, hold120: STANDARD.hold120, hold240: STANDARD.hold240,
  cooldown60: STANDARD.cooldown60, cooldown240: STANDARD.cooldown240
};
const toTime = date => Date.parse(date + "T00:00:00Z");
const INPUT_START = toTime(WINDOWS[0].from);
const INPUT_END = toTime(WINDOWS.at(-1).to);
const SPREADS = [6, 16];

async function loadData(directory, market, symbols) {
  return Promise.all(symbols.map(async symbol => {
    const name = `bybit-v1-${market}-${symbol}-${INPUT_START}-${INPUT_END}.json`;
    const content = await fs.readFile(path.join(directory, name));
    const series = JSON.parse(content);
    const first = INPUT_START - HISTORY_BARS * BAR_MS;
    if (series.instrument?.symbol !== symbol || series.candles?.length !== (INPUT_END - first) / BAR_MS
        || series.candles.some((bar, index) => bar.time !== first + index * BAR_MS)
        || market === "linear" && (!series.funding?.length || series.funding.some((entry, index) =>
          !Number.isSafeInteger(entry.time) || !Number.isFinite(entry.rate)
          || (index > 0 && entry.time <= series.funding[index - 1].time)))) {
      throw new Error("Niespójna historia " + market + " " + symbol);
    }
    return { name, hash: createHash("sha256").update(content).digest("hex"), series };
  }));
}

function measures(result) {
  const concentration = {};
  const directions = {};
  for (const trade of result.trades) {
    concentration[trade.symbol] = (concentration[trade.symbol] ?? 0) + 1;
    const side = trade.side ?? "long";
    const entry = directions[side] ??= { closed: 0, net: 0 };
    entry.closed++;
    entry.net += trade.pnl;
  }
  const top = Object.entries(concentration).sort((a, b) => b[1] - a[1])[0] ?? null;
  const { net, fees, funding, maxDrawdownPct, haltAt, opened, closed, open, wins, signalBars, filteredSignals,
    cooldownRejections = 0 } = result;
  return { net, fees, funding, maxDrawdownPct, haltAt, opened, closed, open, wins, signalBars, filteredSignals,
    cooldownRejections, directions, mostTraded: top };
}

function reports(results, configurations) {
  return Object.fromEntries(Object.keys(configurations).map(name => [name, Object.fromEntries(SPREADS.map(spread =>
    [spread, measures(results[`${name}_${spread}`])]))]));
}

// Pick at most one variant using the first window only. Require a positive result
// under both cost assumptions and six closed trades in each before ranking.
function candidateFrom(period) {
  const candidates = Object.entries(period)
    .filter(([name, costs]) => name !== "baseline" && SPREADS.every(spread => costs[spread].closed >= 6
      && costs[spread].net > Math.max(0, period.baseline[spread].net)
      && costs[spread].maxDrawdownPct <= period.baseline[spread].maxDrawdownPct));
  candidates.sort(([nameA, a], [nameB, b]) => Math.min(...SPREADS.map(spread => b[spread].net))
    - Math.min(...SPREADS.map(spread => a[spread].net)) || nameA.localeCompare(nameB));
  return candidates[0]?.[0] ?? null;
}

async function main([directory, output, market, scope]) {
  if (!directory || !output || !["spot", "linear"].includes(market) || ![undefined, "vana", "expanded", "limits"].includes(scope)) {
    throw new Error("Użycie: node scripts/paper-horizon-study.js <folder danych> <folder wyników> <spot|linear> [vana|expanded|limits]");
  }
  const symbols = scope === "vana" ? ["VANAUSDT"] : scope === "expanded" ? [...SYMBOLS, "VANAUSDT"] : SYMBOLS;
  const namePrefix = scope ? `${market}-${scope}` : market;
  const inputs = await loadData(directory, market, symbols);
  const configurations = scope === "limits" ? { baseline: {}, hold120: STANDARD.hold120, hold240: STANDARD.hold240,
    ...(market === "spot" ? {hold720: {maxHoldMinutes: 720}, hold1440: {maxHoldMinutes: 1440}} : {}) } : scope ? COOLDOWN_CHECK : market === "spot" ? STANDARD : { ...STANDARD,
    onlyLong: { side: "long" }, onlyShort: { side: "short" } };
  const variants = Object.entries(configurations).flatMap(([name, options]) => SPREADS.map(spreadBps => (
    { name: `${name}_${spreadBps}`, spreadBps, ...options }
  )));
  const summaries = {}, series = {};
  let candidate;
  await fs.mkdir(output, { recursive: true });
  for (const { name, from, to } of WINDOWS) {
    const result = await replayMarket(inputs.map(input => input.series), market, {
      from: toTime(from), to: toTime(to), risk: "low", maxHoldMinutes: 60, settings: SETTINGS, variants
    }, { onProgress: (done, total) => console.log(`${market} ${name} ${done}/${total}`) });
    summaries[name] = reports(result, configurations);
    series[name] = result;
    if (name === "selection" && scope === undefined) {
      candidate = candidateFrom(summaries.selection);
      const decision = { market, candidate, window: WINDOWS[0], results: summaries.selection };
      await fs.writeFile(path.join(output, `${market}-selection.json`), JSON.stringify(decision, null, 2) + "\n", { flag: "wx" });
      console.log(`${market} candidate ${candidate ?? "none"}`);
    }
  }
  const report = { market, symbols, windows: WINDOWS, initialRisk: "low", settings: SETTINGS,
    candlesMinutes: BAR_MS / 60_000, baselineHorizonMinutes: 60, baselineHoldMinutes: 60, spreadsBps: SPREADS,
    configurations, candidate: candidate ?? null, inputs: inputs.map(({ name, hash }) => ({ name, hash })), summaries, series };
  await fs.writeFile(path.join(output, `${namePrefix}-results.json`), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
