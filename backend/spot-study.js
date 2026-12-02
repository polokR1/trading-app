"use strict";

const { Store } = require("./store");
const { RequestSlot } = require("./request-slot");
const { SCAN_DEFAULTS } = require("./app-settings");
const { scan, rankCandidates, recent, latestClosedBar, FEED_MAX_AGE_MS } = require("./auto-scan");
const { initialize, validate, figures, openPosition, closePositions, LIMITS, EXIT_REASONS } = require("./auto-portfolio");

const ENVIRONMENT = "paper-spot-study";
const COOLDOWN_MINUTES = 240;
const COOLDOWN_MS = COOLDOWN_MINUTES * 60_000;
const STARTING_CASH = initialize().cash;
const QUOTE_MAX_AGE_MS = 15_000;
const variants = ["control", "cooldown"];
const initialBook = () => ({ portfolio: initialize(), closed: 0, maxDrawdownPct: 0, lastBlockedBar: null, blockedBars: 0 });
const initialState = () => ({ environment: ENVIRONMENT, startedAt: null, control: initialBook(), cooldown: initialBook() });
const safeCount = value => Number.isSafeInteger(value) && value >= 0;
const validTime = value => Number.isSafeInteger(value) && value > 0;
const equalKeys = (value, shape) => value && typeof value === "object" && Object.keys(value).length === Object.keys(shape).length
  && Object.keys(shape).every(key => Object.hasOwn(value, key));

function validateState(state) {
  if (!equalKeys(state, initialState()) || state.environment !== ENVIRONMENT
      || (state.startedAt !== null && !validTime(state.startedAt))) throw new Error("Nieprawidłowy zapis porównania Spot Paper.");
  for (const name of variants) {
    const book = state[name];
    if (!equalKeys(book, initialBook()) || !safeCount(book.closed) || !safeCount(book.blockedBars)
        || (book.lastBlockedBar !== null && !validTime(book.lastBlockedBar))
        || !Number.isFinite(book.maxDrawdownPct) || book.maxDrawdownPct < 0 || book.maxDrawdownPct > 100) {
      throw new Error("Nieprawidłowy zapis portfela porównania Spot Paper.");
    }
    validate(book.portfolio);
    if (book.portfolio.risk !== "low" || book.closed < book.portfolio.trades.length) {
      throw new Error("Nieprawidłowy profil porównania Spot Paper.");
    }
  }
}

function applyMarket(book, useCooldown, market, analysis, candidates) {
  const state = book.portfolio;
  if (state.halt && state.positions.length === 0) return false;
  const view = figures(state, market.tickers);
  const { peak, halt } = state;
  const drawdown = book.maxDrawdownPct;
  if (view.equity !== null) {
    book.maxDrawdownPct = Math.max(drawdown, view.drawdownPct);
    state.peak = Math.max(peak, Math.floor(view.equity * 100) / 100);
    if (view.drawdownPct >= LIMITS.low.drawdownPct) state.halt = "drawdown";
  }
  const closed = closePositions(state, market.tickers, market.time);
  book.closed += closed;
  if (closed || state.halt || !analysis || (state.lastEntryBar !== null && state.lastEntryBar >= analysis.bar)) {
    return Boolean(closed) || peak !== state.peak || halt !== state.halt || drawdown !== book.maxDrawdownPct;
  }
  const blockedBars = book.blockedBars;
  const candidate = candidates.find(({ symbol }) => {
    if (state.positions.some(position => position.symbol === symbol)) return false;
    const blocked = useCooldown && state.trades.some(trade => trade.symbol === symbol && trade.reason === EXIT_REASONS.stop
      && market.time < trade.closedAt + COOLDOWN_MS);
    if (blocked && book.lastBlockedBar !== analysis.bar && state.positions.length < LIMITS.low.maxPositions) {
      book.lastBlockedBar = analysis.bar;
      book.blockedBars++;
    }
    return !blocked;
  });
  const opened = candidate && openPosition(state, market.tickers.get(candidate.symbol), view, analysis.bar, market.time);
  return Boolean(opened) || peak !== state.peak || drawdown !== book.maxDrawdownPct || blockedBars !== book.blockedBars;
}

class SpotStudy {
  constructor(root, { bybit, now, monotonicNow, analyze }) {
    Object.assign(this, { root, bybit, now, monotonicNow, analyze });
    this.quotes = new RequestSlot();
    this.scanner = new RequestSlot();
    this.state = initialState();
    this.store = null;
    this.running = false;
    this.market = this.analysis = null;
    this.lastQuoteTime = this.rateLimitedUntil = 0;
  }

  load() {
    if (this.store || this.fault) return;
    let store;
    try {
      store = new Store(this.root, ENVIRONMENT);
      const loaded = store.load();
      const state = loaded?.snapshot ?? initialState();
      validateState(state);
      this.state = state;
      this.revision = loaded?.revision ?? 0;
      this.lastQuoteTime = Math.max(0, ...variants.flatMap(name => [
        ...state[name].portfolio.positions.map(position => position.openedAt),
        ...state[name].portfolio.trades.map(trade => trade.closedAt)
      ]));
      this.store = store;
    } catch {
      store?.close();
      this.fault = true;
    }
  }

  commit(next, type) {
    try {
      validateState(next);
      this.revision = this.store.save(next, this.revision, { type, market: "spot" });
      this.state = next;
      return true;
    } catch {
      this.stop();
      this.fault = true;
      return false;
    }
  }

  halted() {
    return variants.every(name => {
      const { portfolio } = this.state[name];
      return portfolio.halt && portfolio.positions.length === 0;
    });
  }

  start() {
    this.load();
    if (this.fault) return this.snapshot();
    if (!this.running && !this.halted()) {
      if (this.state.startedAt === null && !this.commit({ ...this.state, startedAt: this.now() }, "study-start")) {
        return this.snapshot();
      }
      this.quotes.nextAt = this.scanner.nextAt = 0;
      this.visitedSymbols = new Set();
      this.running = true;
    }
    return this.snapshot();
  }

  stop() {
    this.running = false;
    this.quotes.cancel();
    this.scanner.cancel();
    this.market = this.analysis = null;
  }

  snapshot() {
    this.load();
    const market = this.freshMarket();
    const snapshot = { running: this.running, status: this.fault ? "error" : this.halted() ? "halted" : !this.running ? "stopped"
      : market ? "running" : "waiting", startedAt: this.state.startedAt, quoteAt: market?.time ?? null,
      scanAt: this.analysis?.time ?? null, cooldownMinutes: COOLDOWN_MINUTES };
    for (const name of variants) {
      const { portfolio, closed, maxDrawdownPct, blockedBars } = this.state[name];
      const { equity } = figures(portfolio, market?.tickers);
      snapshot[name] = { net: this.fault || equity === null ? null : equity - STARTING_CASH, realized: portfolio.realized,
        closed, positions: portfolio.positions.length, maxDrawdownPct, blockedBars };
    }
    return snapshot;
  }

  freshMarket() {
    return this.market && recent(this.market.time, this.now(), QUOTE_MAX_AGE_MS) ? this.market : null;
  }

  tick() {
    if (!this.running) return;
    const quotes = this.quotes.take(), analysis = this.scanner.take();
    const now = this.now(), monotonicNow = this.monotonicNow();
    if (quotes) {
      const feed = quotes.value;
      const valid = quotes.ok && recent(feed?.time, now, QUOTE_MAX_AGE_MS) && feed.time > this.lastQuoteTime;
      this.market = valid ? { time: feed.time, tickers: new Map(feed.tickers.map(ticker => [ticker.symbol, ticker])) } : null;
      if (valid) this.lastQuoteTime = feed.time;
    }
    if (analysis) {
      this.analysis = analysis.ok ? analysis.value : null;
      if (analysis.ok) this.visitedSymbols = analysis.value.nextVisitedSymbols;
    }
    if (quotes?.error?.code === "BYBIT_RATE_LIMITED" || analysis?.error?.code === "BYBIT_RATE_LIMITED") {
      this.rateLimitedUntil = monotonicNow + 60_000;
    }
    const market = this.freshMarket();
    if (market && (quotes || analysis)) {
      const current = this.analysis?.bar === latestClosedBar(market.time) && recent(this.analysis.time, now, FEED_MAX_AGE_MS)
        ? this.analysis : null;
      const candidates = current ? rankCandidates(current, market, now).filter(item => item.eligible) : [];
      const next = structuredClone(this.state);
      const changes = variants.map(name => applyMarket(next[name], name === "cooldown", market, current, candidates));
      if (changes.some(Boolean)) this.commit(next, "study-market");
      if (this.halted()) this.stop();
    }
    if (!this.running || monotonicNow < this.rateLimitedUntil) return;
    this.quotes.start(monotonicNow, 8_000, signal => this.bybit().spotTickers({ signal }));
    if (market && variants.some(name => !this.state[name].portfolio.halt)) {
      this.scanner.start(monotonicNow, 60_000, signal =>
        scan(this.bybit(), market, signal, this.now, this.analyze, SCAN_DEFAULTS, this.visitedSymbols));
    }
  }

  close() {
    this.stop();
    this.store?.close();
  }
}

module.exports = { SpotStudy };
