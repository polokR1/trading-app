"use strict";

const SOURCES = {
  spot: { model: require("./auto-scan"), tickers: "spotTickers", instruments: "spotInstruments", candles: "spotCandles" },
  futures: { model: require("./futures-scan"), tickers: "linearTickers", instruments: "linearInstruments", candles: "linearCandles" }
};
const QUOTE_MAX_AGE_MS = 15_000;

class ExchangeScanner {
  constructor({ environment, market, bybit, now = Date.now, scanSettings, strategySelection, poloqFlow,
    allowLivePoloq = () => false }) {
    if (!Object.hasOwn(SOURCES, market)) throw new RangeError("Nieprawidłowy rynek do skanowania.");
    this.source = SOURCES[market];
    this.observePoloq = () => environment === "live-trading" && allowLivePoloq() !== true;
    this.bybit = bybit;
    this.now = now;
    this.scanSettings = scanSettings;
    this.strategySelection = strategySelection;
    const observePoloq = this.observePoloq;
    this.poloqFlow = poloqFlow ? {
      get observationOnly() { return observePoloq(); },
      watch: (market, symbols) => poloqFlow.watch(market, symbols, environment + "/" + market),
      ...(poloqFlow.watchCandidates ? { watchCandidates: (market, eligible, activeSymbols) =>
        poloqFlow.watchCandidates(market, eligible, activeSymbols, environment + "/" + market) } : {}),
      unwatch: market => poloqFlow.unwatch?.(market, environment + "/" + market),
      evaluate: (market, symbol, side, mid, cost, at) => poloqFlow.evaluate(market, symbol, side, mid, cost, at, environment + "/" + market),
      isFresh: (...args) => poloqFlow.isFresh(...args),
      record: (...args) => poloqFlow.record?.(...args)
    } : null;
    this.environment = environment;
    this.market = market;
    this.visitedSymbols = new Set();
  }

  async scan({ signal = new AbortController().signal } = {}) {
    const { model, tickers, instruments, candles } = this.source;
    const { recent, latestClosedBar, FEED_MAX_AGE_MS } = model;
    let market = null;
    let checked = 0;
    const empty = (reason, errorCode = "MARKET_UNAVAILABLE") => ({
      time: !signal.aborted && recent(market?.time, this.now(), QUOTE_MAX_AGE_MS) ? market.time : null,
      checked, candidates: [], reason, errorCode
    });

    try {
      signal.throwIfAborted();
      const bybit = this.bybit();
      const readMarket = async () => {
        const quote = await bybit[tickers]({ signal });
        signal.throwIfAborted();
        return { time: quote.time, tickers: new Map(quote.tickers.map(ticker => [ticker.symbol, ticker])) };
      };
      market = await readMarket();
      if (!recent(market.time, this.now(), QUOTE_MAX_AGE_MS)) return empty("Brak aktualnych notowań Bybit.");
      const initialBar = latestClosedBar(market.time);
      const visitedSymbols = this.visitedSymbols;
      let candleReadIncomplete = false;
      const feeds = {
        spotNews: options => bybit.spotNews(options),
        [instruments]: options => bybit[instruments](options),
        [candles]: async (symbol, options) => {
          try {
            const history = await bybit[candles](symbol, options);
            const last = history.candles.at(-1);
            if (!recent(history.time, this.now(), FEED_MAX_AGE_MS) || latestClosedBar(history.time) !== initialBar
              || last?.time !== initialBar) candleReadIncomplete = true;
            return history;
          } catch (error) {
            // The Paper scanners turn individual read failures into rejected candidates.
            candleReadIncomplete = true;
            throw error;
          }
        }
      };
      const analysis = await model.scan(feeds, market, signal, this.now, undefined, this.scanSettings?.(), visitedSymbols,
         this.strategySelection?.(), this.poloqFlow);
      signal.throwIfAborted();
      checked = new Set(analysis.candidates.map(candidate => candidate.symbol)).size;

      let at = this.now();
      if (!recent(market.time, at, QUOTE_MAX_AGE_MS) || initialBar < latestClosedBar(at)) {
        market = null;
        market = await readMarket();
        at = this.now();
      }
      if (!recent(market.time, at, QUOTE_MAX_AGE_MS)) return empty("Brak aktualnych notowań Bybit.");
      if (!recent(analysis.time, at, FEED_MAX_AGE_MS) || analysis.bar !== latestClosedBar(market.time)
        || analysis.bar < latestClosedBar(at)) return empty("Oczekiwanie na aktualną analizę sygnałów rynkowych.");
      if (!recent(analysis.newsTime, at, FEED_MAX_AGE_MS)) return empty("Brak aktualnego odczytu komunikatów Bybit.");

      const rawRanked = model.rankCandidates(analysis, market, at, undefined, this.poloqFlow);
      const ranked = this.observePoloq() ? rawRanked.map(candidate =>
        candidate.strategy === "poloq" && candidate.eligible
          ? { ...candidate, eligible: false,
            reason: "Poloq strategy: Live tylko do podglądu w tej sesji." }
          : candidate) : rawRanked;
      this.poloqFlow?.record?.(this.environment, this.market, ranked, market.time, market.tickers, analysis.settings);
      // These are the pairs actually examined in this scan, not the entire exchange catalog.
      // The UI only receives bounded public assessment fields (no raw feed references).
      const reviewed = ranked.slice(0, 48).map(candidate => ({
        symbol: candidate.symbol, side: candidate.side ?? "long",
        score: Number.isFinite(candidate.netPct) ? candidate.netPct : null,
        ...(typeof candidate.strategy === "string" ? { strategy: candidate.strategy } : {}),
        ...(candidate.flow ? { flow: candidate.flow } : {}),
        costPct: Number.isFinite(candidate.costPct) ? candidate.costPct : null,
        eligible: candidate.eligible === true,
        reason: typeof candidate.reason === "string" ? candidate.reason.slice(0, 240) : ""
      }));
      const candidates = ranked.filter(candidate => candidate.eligible).map(candidate => {
        const { bid, ask } = market.tickers.get(candidate.symbol);
        return { symbol: candidate.symbol, side: candidate.side ?? "long", score: candidate.netPct,
          costPct: candidate.costPct, bid, ask,
          ...(typeof candidate.strategy === "string" ? { strategy: candidate.strategy } : {}) };
      });
      if (!candleReadIncomplete && this.visitedSymbols === visitedSymbols
        && ranked.every(candidate => market.tickers.has(candidate.symbol))) {
        this.visitedSymbols = analysis.nextVisitedSymbols;
      }
      return {
        time: market.time, checked, candidates, reviewed,
        reason: candidates.length ? null : ranked[0]?.reason ?? "Brak par spełniających warunki obrotu i spreadu.",
        ...(candleReadIncomplete ? { errorCode: "MARKET_UNAVAILABLE" } : {})
      };
    } catch (error) {
      if (signal.aborted) return empty("Skanowanie rynku zostało przerwane.");
      if (error?.code === "BYBIT_RATE_LIMITED") {
        return empty("Bybit ograniczył liczbę zapytań. Skan zostanie ponowiony.", error.code);
      }
      const errorCode = ["BYBIT_UNAVAILABLE", "BYBIT_INVALID_RESPONSE"].includes(error?.code) ? error.code : "MARKET_UNAVAILABLE";
      return empty("Nie udało się pobrać danych do skanowania rynku Bybit.", errorCode);
    }
  }
}

module.exports = { ExchangeScanner };
