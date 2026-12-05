"use strict";

const { newsBlocks } = require("./auto-scan");
const { SCAN_DEFAULTS } = require("./app-settings");
const { COST_BUFFER, MAX_QUOTE_AGE, SYMBOL, liveQuote, positive, timestamp } = require("./exchange-order-policy");
const { scalpSignal, SCALP_TARGET_PCT } = require("./scalp-signal");

const DEMO_SCALP_SCAN_MS = 10_000;
const BOOK_MAX_AGE = 8_000;
const CACHE_MAX_AGE = 5 * 60_000;
const recent = (time, now, maxAge) => timestamp(time) && time >= now - maxAge && time <= now + 2000;
const issue = code => Object.assign(new Error(code), { code });
const failure = (reason, errorCode = "MARKET_UNAVAILABLE") => ({ time: null, checked: 0, reviewed: [], candidates: [], reason, errorCode });

// Uses only public read methods. Orders and risk controls are handled by the
// existing Demo ExchangeBook, independently of any UI-provided environment.
class ScalpDemoScanner {
  constructor({ market, bybit, now, poloqFlow, scanSettings }) {
    Object.assign(this, { market, bybit, now, poloqFlow, scanSettings });
    this.owner = "scalp-demo/" + market;
    this.catalog = this.news = null;
  }

  stop() { this.poloqFlow?.unwatch?.(this.market, this.owner); }

  async marketData(client, signal) {
    const now = this.now(), futures = this.market === "futures";
    const [quotes, instruments, news] = await Promise.all([
      futures ? client.linearTickers({ signal }) : client.spotTickers({ signal }),
      recent(this.catalog?.time, now, CACHE_MAX_AGE) ? this.catalog
        : futures ? client.linearInstruments({ signal }) : client.spotInstruments({ signal }),
      recent(this.news?.time, now, CACHE_MAX_AGE) ? this.news : client.spotNews({ signal })
    ]);
    signal.throwIfAborted();
    const at = this.now();
    if (!recent(quotes?.time, at, MAX_QUOTE_AGE) || !Array.isArray(quotes.tickers)
      || !recent(instruments?.time, at, CACHE_MAX_AGE) || !Array.isArray(instruments.instruments)
      || !recent(news?.time, at, CACHE_MAX_AGE) || !Array.isArray(news.news)) throw issue("MARKET_UNAVAILABLE");
    this.catalog = instruments;
    this.news = news;
    return { quotes, instruments: instruments.instruments.filter(item => item && typeof item.symbol === "string"
      && SYMBOL.test(item.symbol) && item.quote === "USDT" && item.symbol === item.base + item.quote
      && (!futures || item.settle === "USDT")), news: news.news.filter(item => recent(item?.time, at, 7 * 86_400_000)) };
  }

  async assess(client, symbol, notionalUsdt, signal) {
    const received = await client.publicOrderbook(this.market, symbol, { signal });
    signal.throwIfAborted();
    const now = this.now();
    const book = received?.symbol === symbol && received.market === this.market && recent(received.time, now, BOOK_MAX_AGE)
      && positive(received.bid) && positive(received.ask) && received.ask >= received.bid ? received : null;
    const flow = this.poloqFlow?.flow;
    const short = flow?.shortSnapshot(this.market, symbol, now, 15_000);
    const long = flow?.shortSnapshot(this.market, symbol, now, 60_000);
    const result = scalpSignal(this.market, short, long, book, notionalUsdt);
    return { ...result, book, trades: short?.trades ?? 0 };
  }

  async scan({ signal, config }) {
    try {
      const client = this.bybit();
      const { quotes, instruments, news } = await this.marketData(client, signal);
      const settings = { ...SCAN_DEFAULTS, ...this.scanSettings?.() };
      const prices = new Map(quotes.tickers.map(ticker => [ticker.symbol, ticker]));
      const eligible = instruments.flatMap(instrument => {
        const quote = prices.get(instrument.symbol);
        const marketQuote = quote && { ...quote, mark: quote.mark ?? quote.price, time: quotes.time };
        if (!liveQuote(marketQuote, instrument.symbol, this.now()) || quote.turnover < settings.minTurnover
          || !positive(quote.turnover) || 100 * (quote.ask - quote.bid) / quote.ask > settings.maxSpreadPct) return [];
        return [{ ticker: quote, instrument }];
      }).sort((a, b) => b.ticker.turnover - a.ticker.turnover);
      if (!this.poloqFlow?.watchCandidates) throw issue("MARKET_UNAVAILABLE");
      const selected = this.poloqFlow.watchCandidates(this.market, eligible, instruments.map(item => item.symbol), this.owner);
      const reviewed = await Promise.all(selected.slice(0, settings.analysisSize).map(async ({ ticker, instrument }) => {
        const { symbol } = ticker;
        const entry = { symbol, side: "long", strategy: "scalp-demo", score: null, costPct: null, eligible: false };
        if (newsBlocks(instrument, news)) return { ...entry, reason: "Ostrzeżenie w komunikatach Bybit." };
        try {
          const current = await this.assess(client, symbol, config.orderLimit, signal);
          const { side, book } = current;
          const costPct = book ? book.spreadPct + COST_BUFFER[this.market] * 200 : null;
          const headroom = costPct === null ? null : SCALP_TARGET_PCT - costPct;
          const costBlock = !(headroom > 0) || headroom <= config.slippageBps / 50;
          return { ...entry, side, bid: book?.bid, ask: book?.ask, costPct, score: headroom,
            eligible: !current.reason && !costBlock,
            reason: current.reason ?? (costBlock ? "Koszty i poślizg przekraczają próg testowego scalpingu."
              : "Scalping Demo: spełniono warunki przepływu i arkusza."),
            flow: { imbalance: current.imbalance15, trades: current.trades, time: book?.time ?? null } };
        } catch (error) {
          signal.throwIfAborted();
          if (error?.code === "BYBIT_RATE_LIMITED") throw error;
          return { ...entry, reason: "Bybit nie zweryfikował arkusza lub aktualnego przepływu." };
        }
      }));
      signal.throwIfAborted();
      if (!recent(quotes.time, this.now(), MAX_QUOTE_AGE)) return failure("Skan scalpingu wygasł.");
      this.poloqFlow.record?.("demo-trading", this.market,
        reviewed.map(item => ({ ...item, netPct: item.score })), quotes.time, prices, settings);
      return { time: quotes.time, checked: reviewed.length, reviewed, candidates: reviewed.filter(row => row.eligible)
        .sort((a, b) => b.score - a.score), reason: "Scalping Demo: ocena publicznych transakcji i arkusza." };
    } catch (error) {
      signal.throwIfAborted();
      return failure("Brak aktualnych danych do scalpingu Bybit Demo.",
        error?.code === "BYBIT_RATE_LIMITED" ? error.code : "MARKET_UNAVAILABLE");
    }
  }
}

module.exports = { ScalpDemoScanner, DEMO_SCALP_SCAN_MS };
