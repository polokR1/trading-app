"use strict";

const { MARKETS } = require("../engine");
const { analyzePair, netReturn, MIN_NET_PCT, BAR_MS, TAKE_PCT } = require("./auto-model");
const { USDT_SYMBOL } = require("./bybit");
const { SCAN_DEFAULTS } = require("./app-settings");
const { selectScanBatch } = require("./scan-rotation");
const { selectSignal } = require("./strategy-policy");

const FEE = MARKETS.spot.fee;
const PRICE_BUFFER = 0.001;
const MAX_PRICE_DRIFT_PCT = 0.50;
const NEWS_AGE_MS = 7 * 24 * 60 * 60_000;
const FEED_MAX_AGE_MS = 5 * 60_000;

function recent(time, now, maxAge) {
  return Number.isSafeInteger(time) && time > 0 && time <= now + 2_000 && time + maxAge > now;
}

function latestClosedBar(time) {
  return Math.floor(time / BAR_MS) * BAR_MS - BAR_MS;
}

function tradable(ticker, settings) {
  return ticker && ticker.turnover >= settings.minTurnover
    && 100 * (ticker.ask - ticker.bid) / ticker.ask <= settings.maxSpreadPct;
}

function costPct(ticker) {
  // The quote ratio, the two commissions and the price buffer are proportional.
  return 100 * (1 - (ticker.bid / ticker.ask) * (1 - FEE) / (1 + FEE) * (1 - PRICE_BUFFER));
}

function newsBlocks(instrument, news) {
  const asset = new RegExp("\\b(?:" + instrument.base + "|" + instrument.symbol + ")\\b");
  return news.some(item => (["delistings", "suspensions", "maintenance_updates"].includes(item.type)
    || /\b(delist(?:ing|ed)?|suspend(?:ed|s)?|suspension|maintenance)\b/i.test(item.title)) && asset.test(item.title));
}

async function fetchBatch(bybit, signal) {
  const [instruments, news] = await Promise.allSettled([
    bybit.spotInstruments({ signal }), bybit.spotNews({ signal })
  ]);
  signal.throwIfAborted();
  if (instruments.status === "rejected") throw instruments.reason;
  if (news.status === "rejected" && news.reason?.code === "BYBIT_RATE_LIMITED") throw news.reason;
  return [instruments.value, news.status === "fulfilled" ? news.value : null];
}

async function scan(bybit, market, signal, now, analyze = analyzePair, settings = SCAN_DEFAULTS, visitedSymbols, selection, poloqFlow) {
  const [list, newsFeed] = await fetchBatch(bybit, signal);
  const at = now();
  if (!recent(list.time, at, FEED_MAX_AGE_MS)) throw new Error("Instrument list expired.");
  const newsTime = recent(newsFeed?.time, at, FEED_MAX_AGE_MS) ? newsFeed.time : null;
  const news = newsTime === null ? [] : newsFeed.news.filter(item => recent(item.time, at, NEWS_AGE_MS));
  const active = list.instruments.filter(item => USDT_SYMBOL.test(item.symbol)
    && item.quote === "USDT" && item.symbol === item.base + item.quote);
  const eligible = active.flatMap(instrument => {
    const ticker = market.tickers.get(instrument.symbol);
    return tradable(ticker, settings) ? [{ ticker, instrument }] : [];
  }).sort((left, right) => right.ticker.turnover - left.ticker.turnover);

  const poloqOnly = selection?.includes("poloq")
    && !selection.some(id => ["model", "trend", "breakout"].includes(id));
  const observeAlongsideOtherStrategies = poloqFlow?.observationOnly && !poloqOnly;
  let poloqUniverse = eligible.slice(0, 8);
  if (selection?.includes("poloq")) {
    if (poloqFlow?.watchCandidates) poloqUniverse = poloqFlow.watchCandidates("spot", eligible,
      active.map(i => i.symbol), "paper-auto/spot");
    else poloqFlow?.watch("spot", poloqUniverse.map(item => item.ticker.symbol), "paper-auto/spot");
  }
  const candidates = [];
  async function analyzeInstrument({ ticker, instrument }) {
    const candidate = {
      symbol: ticker.symbol, costPct: Math.ceil(costPct(ticker) * 20) / 20, netPct: null,
      validationTrades: 0, validationNetPct: null, eligible: false,
      reason: "Brak ciągłej historii aktualnych świec."
    };
    // Poloq strategy reads only executed market orders, not OHLC candles.
    // The trade stream is independent of historical price-model availability.
    const flowResult = selection?.includes("poloq")
      ? poloqFlow?.evaluate("spot", ticker.symbol, "long",
        (ticker.bid + ticker.ask) / 2, candidate.costPct, market.time, "paper-auto/spot") : null;
    let history = null;
    if (!poloqOnly) {
      try { history = await bybit.spotCandles(ticker.symbol, { signal }); }
      catch (error) {
        signal.throwIfAborted();
        if (error?.code === "BYBIT_RATE_LIMITED") throw error;
      }
    }
    signal.throwIfAborted();
    const last = history?.candles?.at(-1);
    const validHistory = recent(history?.time, now(), FEED_MAX_AGE_MS)
      && last?.time === latestClosedBar(history.time)
      && latestClosedBar(history.time) === latestClosedBar(market.time);
    const candles = validHistory ? history.candles : null;
    const model = (!selection || selection.includes("model")) && candles
      ? analyze(candles, { costPct: candidate.costPct }) : null;
    const signalResult = selection
      ? selectSignal(candles, market.time, "long", selection, candidate.costPct, "spot", model,
        observeAlongsideOtherStrategies ? null : flowResult)
      : model;
    if (!signalResult) return candidate;
    const flow = observeAlongsideOtherStrategies ? flowResult?.flow : signalResult.flow;
    Object.assign(candidate, {
      netPct: signalResult.netPct, validationTrades: signalResult.validationTrades,
      validationNetPct: signalResult.validationNetPct,
      reference: last?.close ?? (ticker.bid + ticker.ask) / 2,
      target: (last?.close ?? (ticker.bid + ticker.ask) / 2)
        * (1 + Math.min((signalResult.grossPct ?? 0) / 100, TAKE_PCT)),
      eligible: signalResult.ready,
      ...(selection ? { strategy: signalResult.strategy } : {}),
      ...(flow ? { flow } : {}),
      ...(flowResult?.flow?.diagnostics ? { poloqAssessment: { ready: flowResult.ready,
        reason: flowResult.reason, diagnostics: flowResult.flow.diagnostics } } : {}),
      reason: signalResult.reason ?? (signalResult.ready
        ? "Spełnia warunki modelu." : "Brak wystarczającej przewagi po kosztach.")
    });
    if (newsTime === null) {
      candidate.eligible = false;
      candidate.reason = "Brak aktualnego odczytu komunikatów Bybit.";
    } else if (newsBlocks(instrument, news)) {
      candidate.eligible = false;
      candidate.reason = "Ostrzeżenie w komunikatach Bybit.";
    }
    return candidate;
  }

  const { batch: shortlist, scanned, nextVisitedSymbols } = selectScanBatch(
    poloqOnly ? poloqUniverse : eligible, settings.analysisSize, visitedSymbols);
  for (let start = 0; start < shortlist.length; start += 3) {
    const batch = await Promise.all(shortlist.slice(start, start + 3).map(analyzeInstrument));
    candidates.push(...batch);
  }
  return {
    bar: latestClosedBar(market.time), time: at, total: active.length, eligible: eligible.length, scanned, nextVisitedSymbols,
    analyzed: candidates.filter(candidate => candidate.netPct !== null).length, newsTime, news, candidates, settings
  };
}

function rankCandidates(analysis, market, now, minNetPct = MIN_NET_PCT, poloqFlow = null) {
  const currentNews = recent(analysis.newsTime, now, FEED_MAX_AGE_MS);
  const candidates = analysis.candidates.map(({ reference, target, ...view }) => {
    const ticker = market?.tickers.get(view.symbol);
    if (view.strategy === "poloq" && view.eligible
        && poloqFlow?.isFresh?.("spot", view.symbol, "long", now) !== true) {
      return { ...view, eligible: false,
        reason: "Poloq strategy: sygnał wygasł lub strumień agresywnych transakcji został przerwany." };
    }
    if (!ticker || !reference) {
      return view.eligible ? { ...view, eligible: false, reason: "Oczekuje na aktualną analizę." } : view;
    }
    const midpoint = ticker.bid + (ticker.ask - ticker.bid) / 2;
    const drift = 100 * (midpoint / reference - 1);
    const conservativeCost = Math.max(view.costPct, costPct(ticker));
    if (view.strategy === "poloq" && view.netPct === null) return { ...view, costPct: conservativeCost };
    const estimate = netReturn(100 * (target / Math.max(reference, midpoint) - 1), conservativeCost);
    const priced = { ...view, costPct: conservativeCost, netPct: estimate };
    if (!view.eligible) return priced;
    if (!currentNews) return { ...priced, eligible: false, reason: "Brak aktualnego odczytu komunikatów Bybit." };
    if (!tradable(ticker, analysis.settings ?? SCAN_DEFAULTS) || conservativeCost > view.costPct) {
      return { ...priced, eligible: false, reason: "Koszty lub płynność zmieniły się po analizie." };
    }
    if (Math.abs(drift) > MAX_PRICE_DRIFT_PCT || estimate < minNetPct) {
      return { ...priced, eligible: false, reason: "Aktualna cena nie spełnia warunków modelu." };
    }
    return priced;
  });
  return candidates.sort((left, right) => Number(right.eligible) - Number(left.eligible)
    || (right.netPct ?? -Infinity) - (left.netPct ?? -Infinity));
}

module.exports = { FEE, PRICE_BUFFER, FEED_MAX_AGE_MS, recent, latestClosedBar, newsBlocks, scan, rankCandidates };
