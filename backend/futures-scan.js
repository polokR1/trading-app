"use strict";

const { analyzePair, netReturn, MIN_NET_PCT, BAR_MS, HOLD_MS, TAKE_PCT } = require("./futures-model");
const { SCAN_DEFAULTS } = require("./app-settings");
const { USDT_SYMBOL } = require("./bybit");
const { selectScanBatch } = require("./scan-rotation");
const { selectSignal } = require("./strategy-policy");

// Simulation assumptions, not the user's exchange fee tier. 0.06% per execution.
const FEE = 0.0006;
const PRICE_BUFFER = 0.001;
const MIN_FUNDING_ALLOWANCE = 0.0001;
const FEED_MAX_AGE_MS = 5 * 60_000;
const NEWS_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_PRICE_DRIFT_PCT = 0.5;
const invalidFundingCost = "Nieprawidłowy lub zbyt wysoki koszt finansowania Futures.";
const usableCost = cost => Number.isFinite(cost) && cost >= 0 && cost < 100;
const recent = (time, now, age) => Number.isSafeInteger(time) && time > 0 && time <= now + 2000 && time + age > now;
const latestClosedBar = time => Math.floor(time / BAR_MS) * BAR_MS - BAR_MS;
const positive = value => Number.isFinite(value) && value > 0;

function validQuote(ticker) {
  return ticker && [ticker.bid, ticker.ask, ticker.mark].every(positive) && ticker.ask >= ticker.bid
    && Number.isFinite(ticker.turnover) && ticker.turnover >= 0;
}
function tradable(ticker, settings) {
  return validQuote(ticker) && ticker.turnover >= settings.minTurnover
    && 100 * (ticker.ask - ticker.bid) / ticker.ask <= settings.maxSpreadPct
    && Number.isFinite(ticker.fundingRate) && Math.abs(ticker.fundingRate) <= 1
    && Number.isSafeInteger(ticker.nextFundingAt) && ticker.nextFundingAt > 0;
}
function costPct(ticker, instrument) {
  const interval = instrument?.fundingIntervalMinutes;
  if (!positive(interval) || !tradable(ticker, { minTurnover: 0, maxSpreadPct: 100 })) return Infinity;
  const periods = Math.max(1, Math.ceil(HOLD_MS / (interval * 60_000)));
  const funding = periods * Math.max(MIN_FUNDING_ALLOWANCE, Math.abs(ticker.fundingRate));
  // Closing-fee allowance covers the 4% take boundary; ignore prospective funding credits.
  return 100 * (FEE * (2 + TAKE_PCT) + (ticker.ask - ticker.bid) / ticker.bid + PRICE_BUFFER + funding);
}
function newsBlocks(instrument, news) {
  const asset = new RegExp("\\b(?:" + instrument.base + "|" + instrument.symbol + ")\\b", "i");
  return news.some(item => (["delistings", "suspensions", "maintenance_updates"].includes(item.type)
    || /\b(delist(?:ing|ed)?|suspend(?:ed|s)?|suspension|maintenance)\b/i.test(item.title)) && asset.test(item.title));
}
async function scan(bybit, market, signal, now, analyze = analyzePair, settings = SCAN_DEFAULTS, visitedSymbols, selection, poloqFlow) {
  const [listResult, newsResult] = await Promise.allSettled([
    bybit.linearInstruments({ signal }), bybit.spotNews({ signal })
  ]);
  signal.throwIfAborted();
  if (listResult.status === "rejected") throw listResult.reason;
  if (newsResult.status === "rejected" && newsResult.reason?.code === "BYBIT_RATE_LIMITED") throw newsResult.reason;
  const list = listResult.value, at = now(), newsFeed = newsResult.status === "fulfilled" ? newsResult.value : null;
  if (!recent(list.time, at, FEED_MAX_AGE_MS)) throw Object.assign(new Error("Expired futures catalog."), { code: "FUTURES_DATA_STALE" });
  const newsTime = recent(newsFeed?.time, at, FEED_MAX_AGE_MS) ? newsFeed.time : null;
  const news = newsTime === null ? [] : newsFeed.news.filter(item => recent(item.time, at, NEWS_AGE_MS));
  const active = list.instruments.filter(item => USDT_SYMBOL.test(item.symbol) && item.quote === "USDT"
    && item.settle === "USDT" && item.symbol === item.base + item.quote);
  const eligible = active.flatMap(instrument => {
    const ticker = market.tickers.get(instrument.symbol);
    return tradable(ticker, settings) ? [{ ticker, instrument }] : [];
  }).sort((a, b) => b.ticker.turnover - a.ticker.turnover);
  const poloqOnly = selection?.includes("poloq")
    && !selection.some(id => ["model", "trend", "breakout"].includes(id));
  const observeAlongsideOtherStrategies = poloqFlow?.observationOnly && !poloqOnly;
  let poloqUniverse = eligible.slice(0, 8);
  if (selection?.includes("poloq")) {
    if (poloqFlow?.watchCandidates) poloqUniverse = poloqFlow.watchCandidates("futures", eligible,
      active.map(i => i.symbol), "paper-futures/futures");
    else poloqFlow?.watch("futures", poloqUniverse.map(item => item.ticker.symbol), "paper-futures/futures");
  }
  async function analyzeInstrument({ ticker, instrument }) {
    const candidates = ["long", "short"].map(side => ({ symbol: ticker.symbol, side, instrument,
      costPct: Math.ceil(costPct(ticker, instrument) * 20) / 20, netPct: null, validationTrades: 0,
      validationNetPct: null, eligible: false, reason: "Brak ciągłej historii aktualnych świec Futures." }));
    // A single extreme or unavailable funding estimate must not abort the
    // other pairs. The model accepts costs below 100% only.
    if (!usableCost(candidates[0].costPct)) {
      for (const candidate of candidates) candidate.reason = invalidFundingCost;
      return candidates;
    }
    let history = null;
    if (!poloqOnly) {
      try { history = await bybit.linearCandles(ticker.symbol, { signal }); }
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
      ? analyze(candles, { costPct: candidates[0].costPct }) : null;
    for (const candidate of candidates) {
      const flowResult = selection?.includes("poloq")
        ? poloqFlow?.evaluate("futures", ticker.symbol, candidate.side,
          (ticker.bid + ticker.ask) / 2, candidate.costPct, market.time, "paper-futures/futures") : null;
      const result = selection
        ? selectSignal(candles, market.time, candidate.side, selection,
          candidate.costPct, "futures", model?.[candidate.side], observeAlongsideOtherStrategies ? null : flowResult)
        : model?.[candidate.side];
      if (!result) continue;
      const direction = candidate.side === "long" ? 1 : -1;
      const flow = observeAlongsideOtherStrategies ? flowResult?.flow : result.flow;
      Object.assign(candidate, { netPct: result.netPct, validationTrades: result.validationTrades,
        validationNetPct: result.validationNetPct,
        reference: last?.close ?? (ticker.bid + ticker.ask) / 2,
        target: (last?.close ?? (ticker.bid + ticker.ask) / 2)
          * (1 + direction * Math.min((result.grossPct ?? 0) / 100, TAKE_PCT)),
        eligible: result.ready,
        ...(selection ? { strategy: result.strategy } : {}),
        ...(flow ? { flow } : {}),
        ...(flowResult?.flow?.diagnostics ? { poloqAssessment: { ready: flowResult.ready,
          reason: flowResult.reason, diagnostics: flowResult.flow.diagnostics } } : {}),
        reason: result.reason ?? (result.ready
          ? "Spełnia warunki modelu Futures." : "Brak wystarczającej przewagi po kosztach.") });
      if (newsTime === null || newsBlocks(instrument, news)) {
        candidate.eligible = false;
        candidate.reason = newsTime === null ? "Brak aktualnego odczytu komunikatów Bybit." : "Ostrzeżenie w komunikatach Bybit.";
      }
    }
    return candidates;
  }
  const { batch: shortlist, scanned, nextVisitedSymbols } = selectScanBatch(
    poloqOnly ? poloqUniverse : eligible, settings.analysisSize, visitedSymbols);
  const candidates = [];
  for (let start = 0; start < shortlist.length; start += 3) {
    candidates.push(...(await Promise.all(shortlist.slice(start, start + 3).map(analyzeInstrument))).flat());
  }
  return { bar: latestClosedBar(market.time), time: at, total: active.length, eligible: eligible.length, scanned, nextVisitedSymbols,
    analyzed: candidates.filter(item => item.side === "long" && item.netPct !== null).length,
    newsTime, news, candidates, settings };
}
function rankCandidates(analysis, market, now, minNetPct = MIN_NET_PCT, poloqFlow = null) {
  return analysis.candidates.map(({ reference, target, instrument, ...view }) => {
    const ticker = market?.tickers.get(view.symbol);
    if (view.strategy === "poloq" && view.eligible
        && poloqFlow?.isFresh?.("futures", view.symbol, view.side, now) !== true) {
      return { ...view, eligible: false,
        reason: "Poloq strategy: sygnał wygasł lub strumień agresywnych transakcji został przerwany." };
    }
    if (!ticker || !reference) return { ...view, eligible: false,
      reason: view.eligible ? "Oczekuje na aktualną analizę Futures." : view.reason };
    const mid = (ticker.bid + ticker.ask) / 2;
    const currentCost = Math.max(view.costPct, costPct(ticker, instrument));
    if (!usableCost(currentCost)) return { ...view, costPct: Number.isFinite(currentCost) ? currentCost : null,
      netPct: null, eligible: false, reason: invalidFundingCost };
    const basis = view.side === "long" ? Math.max(reference, mid) : Math.min(reference, mid);
    if (view.strategy === "poloq" && view.netPct === null) return { ...view, costPct: currentCost };
    const gross = 100 * (view.side === "long" ? target / basis - 1 : 1 - target / basis);
    const priced = { ...view, costPct: currentCost, netPct: netReturn(gross, currentCost) };
    if (!view.eligible) return priced;
    if (!recent(analysis.newsTime, now, FEED_MAX_AGE_MS)) return { ...priced, eligible: false, reason: "Brak aktualnego odczytu komunikatów Bybit." };
    if (!tradable(ticker, analysis.settings) || currentCost > view.costPct) return { ...priced, eligible: false, reason: "Koszty lub płynność zmieniły się po analizie." };
    if (Math.abs(100 * (mid / reference - 1)) > MAX_PRICE_DRIFT_PCT || priced.netPct < minNetPct) {
      return { ...priced, eligible: false, reason: "Aktualna cena nie spełnia warunków modelu." };
    }
    return priced;
  }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || (b.netPct ?? -Infinity) - (a.netPct ?? -Infinity));
}

module.exports = { FEE, PRICE_BUFFER, FEED_MAX_AGE_MS, recent, latestClosedBar, validQuote, scan, rankCandidates };
