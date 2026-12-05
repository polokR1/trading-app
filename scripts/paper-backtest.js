"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const spot = require("../backend/auto-portfolio");
const futures = require("../backend/futures-portfolio");
const spotScanner = require("../backend/auto-scan");
const futuresScanner = require("../backend/futures-scan");
const spotModel = require("../backend/auto-model");
const futuresModel = require("../backend/futures-model");
const { DEFAULT_PAPER_RULES, validPaperRules } = spotModel;
const { SCAN_DEFAULTS } = require("../backend/app-settings");
const { validHoldMinutes } = require("../backend/hold-duration");
const { calendarAllows, validCalendarFilter } = require("../backend/market-calendar");
const { BAR_MS, HOUR, DAY, HISTORY_BARS, createRequester, downloadDataset, measureBook } = require("./paper-backtest-data");

const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "LINKUSDT"];
const BASELINE = { name: "baseline", spreadBps: 6 };
const VARIANTS = [BASELINE, { name: "higherCosts", spreadBps: 16 }, { name: "marketTrend", spreadBps: 6, filter: "trend" }];
const FUTURES_VARIANTS = [...VARIANTS, { name: "openInterest", spreadBps: 6, filter: "interest" }];

function before(rows, time) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (rows[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function tickerAt(open, halfSpread, details) {
  return { ...details, price: open, mark: open, bid: open * (1 - halfSpread), ask: open * (1 + halfSpread) };
}

function buildTapes(series) {
  const turnover = [0];
  for (const candle of series.candles) turnover.push(turnover.at(-1) + candle.turnover);
  return { ...series, turnover };
}

function marketAt(tapes, i, time, halfSpread, point) {
  const tickers = new Map();
  for (const [symbol, tape] of tapes) {
    const funding = tape.funding[before(tape.funding, time) - 1];
    const interval = tape.instrument.fundingIntervalMinutes * 60_000;
    const nextFundingAt = funding ? funding.time + (Math.floor((time - funding.time) / interval) + 1) * interval : null;
    tickers.set(symbol, tickerAt(tape.candles[i][point], halfSpread, {
      symbol, turnover: tape.turnover[i] - tape.turnover[i - 96], fundingRate: funding?.rate, nextFundingAt
    }));
  }
  return { time, tickers };
}

async function availableSignals(scanner, tapes, market, history, analyze, settings, signal, minNetPct) {
  const instruments = [...tapes.values()].map(tape => tape.instrument);
  const quotes = async () => ({ time: market.time, instruments });
  const candles = async symbol => ({ time: market.time, candles: history(symbol) });
  const news = async () => ({ time: market.time, news: [] });
  const data = { spotInstruments: quotes, linearInstruments: quotes, spotCandles: candles, linearCandles: candles, spotNews: news };
  const analysis = await scanner.scan(data, market, signal, () => market.time, analyze, settings);
  return scanner.rankCandidates(analysis, market, market.time, minNetPct).filter(candidate => candidate.eligible);
}

function fitForWindow(candles, fits, horizonBars) {
  if (!fits.has(candles)) {
    const fit = spotModel.fitClosedCandles(candles, horizonBars);
    if (!fit) fits.set(candles, null);
    else {
      const predictions = [];
      fits.set(candles, { holdoutStart: fit.holdoutStart, horizonBars,
        predictAt: index => predictions[index] ??= fit.predictAt(index) });
    }
  }
  return fits.get(candles);
}

function marketDirection(tapes, i) {
  const returns = [];
  for (const symbol of ["BTCUSDT", "ETHUSDT"]) {
    const bars = tapes.get(symbol)?.candles;
    if (!bars) return null;
    for (const period of [16, 96]) returns.push(bars[i - 1].close / bars[i - 1 - period].close - 1);
  }
  if (returns.every(value => value > 0)) return "long";
  if (returns.every(value => value < 0)) return "short";
  return null;
}

function interestIncreased(points, time) {
  const current = points[before(points, time) - 1];
  if (!current || time - current.time > 2 * HOUR) return false;
  const earlierTime = current.time - 4 * HOUR;
  const earlier = points[before(points, earlierTime)];
  return earlier?.time === earlierTime && earlier.value > 0 && current.value > earlier.value;
}

function breaksOut(candles, index, side) {
  const close = candles[index].close;
  for (let offset = 1; offset <= 20; offset++) {
    const previous = candles[index - offset];
    if (side === "short" ? close >= previous.low : close <= previous.high) return false;
  }
  return true;
}

function technicalSignals(candles, { costPct, rules }, model, entryRule, isFutures) {
  const index = candles.length - 1;
  const close = candles[index].close;
  const recent = candles.slice(-16);
  const averageClose = bars => bars.reduce((sum, bar) => sum + bar.close / bars.length, 0);
  const fast = averageClose(recent), slow = averageClose(candles.slice(-48));
  const averageRange = recent.reduce((sum, bar, offset) => {
    const previous = candles[index - recent.length + offset].close;
    return sum + (Math.max(bar.high, previous) - Math.min(bar.low, previous)) / recent.length;
  }, 0);
  // The range projects a move over four bars for the common cost screen.
  const grossPct = Math.min(100 * spotModel.TAKE_PCT, 100 * averageRange * 2 / close);
  const netPct = model.netReturn(grossPct, costPct);

  function candidate(side) {
    const signal = entryRule === "breakout" ? breaksOut(candles, index, side)
      : side === "long" ? close > fast && fast > slow : close < fast && fast < slow;
    return { side, grossPct, netPct, validationTrades: 0, validationNetPct: null,
      ready: signal && netPct >= rules.minNetPct };
  }
  const long = candidate("long");
  return isFutures ? { long, short: candidate("short") } : long;
}

function settleFunding(state, tapes, time) {
  for (const { symbol, fundingCheckedAt } of state.positions) {
    const history = tapes.get(symbol).funding;
    const events = history.slice(before(history, fundingCheckedAt + 1), before(history, time + 1));
    futures.settleFunding(state, symbol, { time, events, complete: true }, time, null);
  }
}

function bookView(portfolio, record, tickers, time, monitor) {
  const view = portfolio.figures(record.state, tickers, time);
  if (view.equity === null) throw new Error("Brak pełnej wyceny portfela.");
  record.maxDrawdownPct = Math.max(record.maxDrawdownPct, view.drawdownPct);
  if (monitor) {
    record.state.peak = Math.max(record.state.peak, Math.floor(view.equity * 100) / 100);
    if (!record.state.halt && view.drawdownPct >= portfolio.LIMITS[record.state.risk].drawdownPct) {
      record.state.halt = "drawdown";
      record.haltAt = time;
    }
  }
  return view;
}

function close(portfolio, record, tickers, time) {
  const count = portfolio.closePositions(record.state, tickers, time);
  const closed = record.state.trades.slice(0, count);
  record.trades.push(...closed);
  if (record.cooldownMinutes > 0) {
    for (const trade of closed) {
      if (trade.reason === "Stop loss") record.reentryAt.set(trade.symbol, trade.closedAt + record.cooldownMinutes * 60_000);
    }
  }
  return count;
}

function rangeQuotes(state, tapes, i, halfSpread, tickers) {
  const result = new Map();
  for (const position of state.positions) {
    const bar = tapes.get(position.symbol).candles[i];
    const short = position.side === "short";
    const factor = 1 + (short ? halfSpread : -halfSpread);
    const stopTouched = short ? bar.high * factor >= position.stop : bar.low * factor <= position.stop;
    const takeTouched = short ? bar.low * factor <= position.take : bar.high * factor >= position.take;
    // Without trade sequence, resolve a bar that crosses both levels against the position.
    if (!stopTouched && !takeTouched) continue;
    const target = stopTouched ? position.stop : position.take;
    const quote = tickerAt(target / factor, halfSpread, tickers.get(position.symbol));
    quote[short ? "ask" : "bid"] = target;
    result.set(position.symbol, quote);
  }
  return result;
}

function createVariant(portfolio, risk, specification) {
  const state = portfolio.initialize();
  state.risk = risk;
  return { ...specification, state, startedWith: state.cash, trades: [], opened: 0, maxDrawdownPct: 0,
    haltAt: null, signalBars: 0, filteredSignals: 0, cooldownRejections: 0, reentryAt: new Map(), dailyEquity: [] };
}

async function replayMarket(data, market, options, { analyze, onProgress = () => {} } = {}) {
  if (!["spot", "linear"].includes(market)) throw new Error("Wybierz Spot lub Futures Paper.");
  const isFutures = market === "linear";
  const portfolio = isFutures ? futures : spot;
  const scanner = isFutures ? futuresScanner : spotScanner;
  const model = isFutures ? futuresModel : spotModel;
  const { from, to, risk, maxHoldMinutes, variants, settings = SCAN_DEFAULTS, newsAt } = options;
  const firstBar = data[0]?.candles[0]?.time;
  const start = (from - firstBar) / BAR_MS, end = (to - firstBar) / BAR_MS;
  if (!Number.isInteger(start) || start < HISTORY_BARS || !Number.isInteger(end) || end <= start
      || !portfolio.isRisk(risk) || !validHoldMinutes(maxHoldMinutes, market)
      || data.some(series => series.candles[0].time !== firstBar || series.candles.length < end)) {
    throw new Error("Nieprawidłowy zakres symulacji lub ustawienia ryzyka.");
  }
  const tapes = new Map(data.map(series => [series.instrument.symbol, buildTapes(series)]));
  if (tapes.size !== data.length || !variants.length || new Set(variants.map(item => item.name)).size !== variants.length
      || variants.some(item => !Number.isFinite(item.spreadBps) || item.spreadBps < 0 || item.spreadBps > 1_000
        || ![undefined, "trend", "interest"].includes(item.filter) || item.filter === "interest" && !isFutures
        || ![undefined, "trend", "breakout"].includes(item.entryRule)
        || item.newsPause !== undefined && (item.newsPause !== true || typeof newsAt !== "function")
        || item.calendarFilter !== undefined && !validCalendarFilter(item.calendarFilter)
        || (item.horizonBars !== undefined && !spotModel.validHorizonBars(item.horizonBars))
        || (item.entryRule !== undefined && item.horizonBars !== undefined && item.horizonBars !== spotModel.HORIZON)
        || (item.maxHoldMinutes !== undefined && !validHoldMinutes(item.maxHoldMinutes, market))
        || ![undefined, 0, 60, 120, 240].includes(item.cooldownMinutes)
        || ![undefined, 1, 2, 4].includes(item.entryCadenceBars)
        || !(isFutures ? [undefined, "long", "short"] : [undefined, "long"]).includes(item.side))) {
    throw new Error("Nieprawidłowe warianty lub powtórzone pary.");
  }
  const groups = new Map();
  for (const variant of variants) {
    const rules = { ...DEFAULT_PAPER_RULES, ...variant.rules };
    if (!validPaperRules(rules)) throw new Error("Nieprawidłowe progi wariantu " + variant.name);
    const { spreadBps, horizonBars = spotModel.HORIZON, entryRule } = variant;
    const key = JSON.stringify([spreadBps, horizonBars, rules.minNetPct, rules.stopLossPct, rules.minValidationTrades, entryRule]);
    if (!groups.has(key)) groups.set(key, { rules, spreadBps, horizonBars, entryRule, records: [] });
    groups.get(key).records.push(createVariant(portfolio, risk, { maxHoldMinutes, cooldownMinutes: 0, entryCadenceBars: 1,
      ...variant, horizonBars, rules }));
  }
  const signal = new AbortController().signal;
  // A scan selects the same latest closed bar as the application. Quotes read at the next open
  // are reconstructed with a fixed spread. OHLC extremes are applied only after entries.
  for (let i = start; i < end; i++) {
    const time = firstBar + i * BAR_MS;
    const closeTime = time + BAR_MS - 1;
    const direction = marketDirection(tapes, i);
    const newsPause = newsAt?.(time) === true;
    const windows = new Map();
    const fitsByHorizon = new Map();
    const quotes = new Map();
    const history = symbol => {
      if (!windows.has(symbol)) windows.set(symbol, tapes.get(symbol).candles.slice(i - HISTORY_BARS, i));
      return windows.get(symbol);
    };
    for (const { spreadBps, horizonBars, rules, entryRule, records } of groups.values()) {
      const halfSpread = spreadBps / 20_000;
      if (!quotes.has(spreadBps)) quotes.set(spreadBps, {
        opening: marketAt(tapes, i, time, halfSpread, "open"),
        closing: marketAt(tapes, i, closeTime, halfSpread, "close")
      });
      const { opening, closing } = quotes.get(spreadBps);
      if (!fitsByHorizon.has(horizonBars)) fitsByHorizon.set(horizonBars, new WeakMap());
      const fits = fitsByHorizon.get(horizonBars);
      const score = (candles, args) => {
        const parameters = { ...args, rules, horizonBars };
        if (entryRule) return technicalSignals(candles, parameters, model, entryRule, isFutures);
        if (analyze) return analyze(candles, parameters);
        return model.analyzePair(candles, parameters, fitForWindow(candles, fits, horizonBars));
      };
      const entryDue = record => time / BAR_MS % record.entryCadenceBars === 0;
      const signals = records.some(item => !item.state.halt && entryDue(item))
        ? await availableSignals(scanner, tapes, opening, history, score, settings, signal, rules.minNetPct) : [];

      for (const record of records) {
        const { state } = record;
        if (isFutures) settleFunding(state, tapes, time);
        const view = bookView(portfolio, record, opening.tickers, time, true);
        const closedAtOpen = close(portfolio, record, opening.tickers, time);
        if (!state.halt && entryDue(record)) {
          const allowed = signals.filter(candidate => {
            if (record.newsPause && newsPause) return false;
            if (record.calendarFilter && !calendarAllows(time, record.calendarFilter)) return false;
            const side = candidate.side ?? "long";
            if (record.side && side !== record.side) return false;
            if (time < (record.reentryAt.get(candidate.symbol) ?? 0)) {
              record.cooldownRejections++;
              return false;
            }
            if (record.filter === "trend") return direction === side;
            if (record.filter === "interest") return interestIncreased(tapes.get(candidate.symbol).interest, time);
            return true;
          });
          record.filteredSignals += signals.length - allowed.length;
          if (allowed.length) record.signalBars++;
          const candidate = allowed.find(item => !state.positions.some(p => p.symbol === item.symbol));
          if (!closedAtOpen && candidate) {
            const ticker = opening.tickers.get(candidate.symbol);
            const opened = isFutures
              ? futures.openPosition(state, { ...ticker, nextFundingAt: null }, view, time - BAR_MS,
                time, candidate.side, tapes.get(ticker.symbol).instrument, record.maxHoldMinutes, rules.stopLossPct)
              : spot.openPosition(state, ticker, view, time - BAR_MS, time, record.maxHoldMinutes, rules.stopLossPct);
            if (opened) record.opened++;
          }
        }
        if (isFutures) settleFunding(state, tapes, closeTime);
        close(portfolio, record, rangeQuotes(state, tapes, i, halfSpread, closing.tickers), closeTime);
        bookView(portfolio, record, closing.tickers, closeTime, true);
        if (state.halt && state.positions.length) close(portfolio, record, closing.tickers, closeTime);
        record.endEquity = bookView(portfolio, record, closing.tickers, closeTime, false).equity;
        if ((closeTime + 1) % DAY === 0 || i === end - 1) {
          record.dailyEquity.push({ time: closeTime, equity: record.endEquity });
        }
      }
    }
    if ((i - start + 1) % (10 * DAY / BAR_MS) === 0 || i === end - 1) {
      onProgress(i - start + 1, end - start);
    }
  }
  const results = {};
  for (const record of [...groups.values()].flatMap(group => group.records)) {
    const { state, startedWith, endEquity, trades } = record;
    portfolio.validate(state);
    if (record.opened !== trades.length + state.positions.length) throw new Error("Niespójna liczba pozycji.");
    results[record.name] = {
      spreadBps: record.spreadBps, rules: record.rules, filter: record.filter ?? null, startingEquity: startedWith, endEquity,
      net: endEquity - startedWith, returnPct: 100 * (endEquity / startedWith - 1), realized: state.realized,
      fees: state.fees, funding: state.funding ?? 0, maxDrawdownPct: record.maxDrawdownPct, haltAt: record.haltAt,
      opened: record.opened, closed: trades.length, open: state.positions.length, wins: trades.filter(item => item.pnl > 0).length,
      signalBars: record.signalBars, filteredSignals: record.filteredSignals, trades, dailyEquity: record.dailyEquity,
      // Preserve the established baseline format for saved runs and tuning comparisons.
      ...(record.horizonBars === spotModel.HORIZON ? {} : { horizonBars: record.horizonBars }),
      ...(record.maxHoldMinutes === maxHoldMinutes ? {} : { maxHoldMinutes: record.maxHoldMinutes }),
      ...(record.entryCadenceBars === 1 ? {} : { entryCadenceBars: record.entryCadenceBars }),
      ...(record.side ? { side: record.side } : {}),
      ...(record.cooldownMinutes ? { cooldownMinutes: record.cooldownMinutes, cooldownRejections: record.cooldownRejections } : {})
    };
    if (record.newsPause) results[record.name].newsPause = true;
    if (record.calendarFilter) results[record.name].calendarFilter = record.calendarFilter;
    if (record.entryRule) results[record.name].entryRule = record.entryRule;
  }
  return results;
}

function dayAt(text) {
  const time = Date.parse(text + "T00:00:00Z");
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== text) throw new Error("Podaj daty jako RRRR-MM-DD.");
  return time;
}

async function main([start, split, end, output, ...extra]) {
  if (!start || !split || !end || !output || extra.length) {
    throw new Error("node scripts/paper-backtest.js RRRR-MM-DD RRRR-MM-DD RRRR-MM-DD KATALOG_WYNIKU");
  }
  const from = dayAt(start), boundary = dayAt(split), to = dayAt(end);
  if (from >= boundary || boundary >= to || to > Date.now()) throw new Error("Daty początku, podziału i końca muszą rosnąć.");
  const directory = path.resolve(output);
  const request = createRequester();
  const data = await downloadDataset({ request, directory: path.join(directory, "data"), symbols: SYMBOLS, from, to,
    onProgress: (market, symbol, series) => console.log(market, symbol, series.candles.length, "świec", series.funding.length, "funding", series.interest.length, "OI") });
  const risk = "low", maxHoldMinutes = 60;
  const report = { from, boundary, to, symbols: SYMBOLS, risk, maxHoldMinutes, settings: SCAN_DEFAULTS,
    source: "Bybit Global V5", intervals: ["15m OHLC", "1h open interest", "funding history"], sample: {} };
  for (const [name, periodStart, periodEnd] of [["reference", from, boundary], ["evaluation", boundary, to]]) {
    const sample = report.sample[name] = {};
    for (const [market, variants] of [["spot", VARIANTS], ["linear", FUTURES_VARIANTS]]) {
      sample[market] = await replayMarket(data[market], market, { from: periodStart, to: periodEnd, risk, maxHoldMinutes, variants },
        { onProgress: (done, total) => console.log(name, market, done + "/" + total) });
      for (const [variant, result] of Object.entries(sample[market])) {
        console.log(name, market, variant, result.closed, "zamknięte", result.net.toFixed(2), "USDT netto");
      }
    }
  }
  const reportPath = path.join(directory, "results.json");
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.log(reportPath);
  const books = [];
  for (const market of ["spot", "linear"]) {
    for (const symbol of SYMBOLS) {
      const book = await request("orderbook", { category: market, symbol, limit: 50 });
      books.push({ market, symbol, time: book.ts, ...measureBook(book, 1_500) });
    }
  }
  await fs.writeFile(path.join(directory, "book-sample.json"), JSON.stringify(books, null, 2) + "\n", { flag: "wx" });
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { replayMarket, SYMBOLS, dayAt };
