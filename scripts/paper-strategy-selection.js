"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { SCAN_DEFAULTS } = require("../backend/app-settings");
const { replayMarket, SYMBOLS, dayAt } = require("./paper-backtest");
const { createRequester, downloadDataset, DAY } = require("./paper-backtest-data");

const SPREADS = [6, 16];
const RISK = "low";
const MIN_CLOSED_TRADES = 10;
const MAX_DRAWDOWN_PCT = 3;
const MAX_HOLD_MINUTES = 60;
const MIN_WINDOW_DAYS = 7;

const TECHNICAL = [
  { id: "baseline", label: "Model bazowy" },
  { id: "trend", label: "Podążanie za trendem", entryRule: "trend", filter: "trend" },
  { id: "breakout", label: "Wybicie z 20 świec", entryRule: "breakout" }
];
const STRATEGIES = [
  ...TECHNICAL,
  ...TECHNICAL.map(strategy => ({ ...strategy,
    id: strategy.id + "-news", label: strategy.label + " i pauzą podczas ważnych wiadomości", newsPause: true }))
];

function utcTime(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) {
    throw new Error("Wiadomości wymagają daty UTC w formacie RRRR-MM-DDTHH:MM:SSZ.");
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value.replace(/Z$/, ".000Z")) {
    throw new Error("Nieprawidłowa data wiadomości.");
  }
  return time;
}

function parseNewsArchive(archive, from, to) {
  if (utcTime(archive?.coverageFrom) > from || utcTime(archive?.coverageTo) < to
      || !Array.isArray(archive.events) || archive.events.length > 10_000) {
    throw new Error("Archiwum wiadomości musi obejmować wszystkie okna testowe (do 10 000 zdarzeń).");
  }
  const intervals = [];
  for (const [index, event] of archive.events.entries()) {
    const knownAt = utcTime(event?.knownAt);
    const startsAt = utcTime(event?.startsAt);
    const endsAt = utcTime(event?.endsAt);
    const activeFrom = Math.max(knownAt, startsAt);
    let source;
    try { source = new URL(event.source); }
    catch { throw new Error("Nieprawidłowe źródło wiadomości " + (index + 1)); }
    if (source.protocol !== "https:" || source.username || source.password || endsAt <= activeFrom) {
      throw new Error("Nieprawidłowe źródło lub czas wiadomości " + (index + 1));
    }
    if (endsAt > from && activeFrom < to) intervals.push({ from: activeFrom, to: endsAt });
  }
  if (!intervals.length) throw new Error("Brak wiadomości obejmujących testowany okres.");
  const windows = [];
  for (const interval of intervals.sort((a, b) => a.from - b.from)) {
    const last = windows.at(-1);
    if (last && interval.from <= last.to) last.to = Math.max(last.to, interval.to);
    else windows.push(interval);
  }
  return {
    eventCount: intervals.length,
    newsAt(time) {
      let first = 0, last = windows.length;
      while (first < last) {
        const mid = Math.floor((first + last) / 2);
        if (windows[mid].from <= time) first = mid + 1;
        else last = mid;
      }
      return first > 0 && time < windows[first - 1].to;
    }
  };
}

function key(strategy, spread) {
  return strategy.id + "-" + spread;
}

function qualify(result) {
  if (result.haltAt !== null || result.maxDrawdownPct >= MAX_DRAWDOWN_PCT) return "drawdown";
  if (result.closed < MIN_CLOSED_TRADES) return "sample-size";
  if (result.returnPct <= 0) return "nonpositive-return";
  return null;
}

function assess(strategy, trials) {
  const results = trials.flatMap(trial => SPREADS.map(spread => {
    const result = trial.results[key(strategy, spread)];
    return { period: trial.name, spreadBps: spread, returnPct: result.returnPct,
      maxDrawdownPct: result.maxDrawdownPct, closed: result.closed, failed: qualify(result) };
  }));
  return {
    id: strategy.id,
    label: strategy.label,
    score: Math.min(...results.map(result => result.returnPct - result.maxDrawdownPct)),
    passed: results.every(result => result.failed === null),
    results
  };
}

function selectStrategy(reference, confirmation) {
  const ranking = STRATEGIES.map(strategy => assess(strategy, reference))
    .sort((a, b) => Number(b.passed) - Number(a.passed) || b.score - a.score);
  const leader = ranking[0];
  if (!leader.passed) return { selected: null, reason: "no-reference-qualifier", ranking, confirmation: null };
  const strategy = STRATEGIES.find(candidate => candidate.id === leader.id);
  const checked = assess(strategy, [confirmation]);
  return { selected: checked.passed ? { id: strategy.id, label: strategy.label } : null,
    reason: checked.passed ? "qualified" : "failed-confirmation", ranking, confirmation: checked };
}

function reportMetrics(result) {
  const { net, returnPct, realized, fees, funding, maxDrawdownPct, haltAt, opened, closed, open, wins, filteredSignals } = result;
  return { net, returnPct, realized, fees, funding, maxDrawdownPct, haltAt, opened, closed, open, wins, filteredSignals };
}

async function main([start, split, validate, end, newsFile, output, ...extra]) {
  const mirror = extra.length === 1 && extra[0] === "--mirror";
  if (!output || extra.length && !mirror) {
    throw new Error("node scripts/paper-strategy-selection.js POCZĄTEK PODZIAŁ WALIDACJA KONIEC WIADOMOŚCI.json KATALOG [--mirror]");
  }
  const dates = [start, split, validate, end].map(dayAt);
  if (dates.at(-1) > Date.now() ||
      dates.some((time, index) => index > 0 && time - dates[index - 1] < MIN_WINDOW_DAYS * DAY)) {
    throw new Error("Podaj cztery rosnące daty historyczne, co najmniej 7 dni między każdą parą kolejnych dat.");
  }
  const rawArchive = await fs.readFile(newsFile, "utf8");
  const news = parseNewsArchive(JSON.parse(rawArchive), dates[0], dates[3]);
  const directory = path.resolve(output);
  const data = await downloadDataset({ request: createRequester({ mirror }), directory: path.join(directory, "data"),
    symbols: SYMBOLS, from: dates[0], to: dates[3],
    onProgress: (market, symbol, series) => console.log(market, symbol, series.candles.length, "świec") });
  const variants = STRATEGIES.flatMap(({ id, filter, entryRule, newsPause }) =>
    SPREADS.map(spreadBps => ({ name: key({ id }, spreadBps), filter, entryRule, newsPause, spreadBps })));
  const report = {
    symbols: SYMBOLS, risk: RISK, maxHoldMinutes: MAX_HOLD_MINUTES, settings: SCAN_DEFAULTS,
    marketSource: mirror ? "https://api.bytick.com" : "https://api.bybit.com",
    criteria: { spreadsBps: SPREADS, minClosedTrades: MIN_CLOSED_TRADES, maxDrawdownPctExclusive: MAX_DRAWDOWN_PCT },
    news: { events: news.eventCount, sha256: createHash("sha256").update(rawArchive).digest("hex") },
    markets: {}
  };
  for (const market of ["spot", "linear"]) {
    const trials = [];
    for (const [index, name] of ["reference-1", "reference-2", "confirmation"].entries()) {
      const from = dates[index], to = dates[index + 1];
      const results = await replayMarket(data[market], market,
        { from, to, risk: RISK, maxHoldMinutes: MAX_HOLD_MINUTES, variants, newsAt: news.newsAt },
        { onProgress: (done, total) => console.log(market, name, done + "/" + total) });
      trials.push({ name, from, to, results: Object.fromEntries(
        Object.entries(results).map(([id, result]) => [id, reportMetrics(result)])) });
    }
    const decision = selectStrategy(trials.slice(0, 2), trials[2]);
    report.markets[market] = { ...decision, trials };
    console.log(market, decision.selected?.label ?? "Brak kwalifikacji");
  }
  const resultFile = path.join(directory, "strategy-selection.json");
  await fs.writeFile(resultFile, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.log(resultFile);
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { parseNewsArchive, selectStrategy, STRATEGIES };
