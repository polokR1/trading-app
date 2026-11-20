"use strict";

const { Store } = require("./store");
const { RequestSlot } = require("./request-slot");
const { FEED_MAX_AGE_MS, recent, latestClosedBar, scan, rankCandidates } = require("./auto-scan");
const { ENVIRONMENT, LIMITS, isRisk, initialize, validate, figures, openPosition, closePositions } = require("./auto-portfolio");

const QUOTE_INTERVAL_MS = 8_000;
const QUOTE_MAX_AGE_MS = 15_000;
const SCAN_INTERVAL_MS = 60_000;
const RETRY_RATE_LIMIT_MS = 60_000;

function commandError(message) {
  return Object.assign(new Error(message), { code: "VALIDATION_ERROR" });
}

class AutoPaper {
  constructor(root, { bybit, now, monotonicNow, analyze, scanSettings }) {
    Object.assign(this, { bybit, now, monotonicNow, analyze, scanSettings });
    this.quotes = new RequestSlot();
    this.scanner = new RequestSlot();
    this.running = false;
    this.market = null;
    this.analysis = null;
    this.quoteProblem = null;
    this.scanProblem = null;
    this.rateLimitedUntil = 0;
    this.store = new Store(root, ENVIRONMENT);
    try {
      const loaded = this.store.load();
      this.state = loaded?.snapshot ?? initialize();
      validate(this.state);
      this.lastQuoteTime = Math.max(0, ...this.state.positions.map(position => position.openedAt),
        ...this.state.trades.map(trade => trade.closedAt));
      this.revision = loaded?.revision ?? this.store.save(this.state, 0, { type: "initialize" });
    } catch (error) {
      this.store.close();
      throw error;
    }
  }

  commit(next, type) {
    try {
      validate(next);
      this.revision = this.store.save(next, this.revision, { type });
      this.state = next;
    } catch {
      this.stop();
      throw Object.assign(new Error("Nie zapisano operacji Auto Paper. Sprawdź lokalne dane przed restartem."),
        { code: "STORAGE_ERROR", fatal: true });
    }
  }

  configure(risk) {
    if (!isRisk(risk)) throw commandError("Wybierz dostępny poziom ryzyka.");
    if (this.running) throw commandError("Wstrzymaj automat, aby zmienić poziom ryzyka.");
    if (risk !== this.state.risk) this.commit({ ...this.state, risk }, "risk-profile");
    return this.snapshot();
  }

  start() {
    if (this.running) return this.snapshot();
    const { halt, cash, positions } = this.state;
    if (halt === "emergency") this.commit({ ...this.state, halt: null }, "resume");
    if (halt === "drawdown" && positions.length === 0) {
      this.commit({ ...this.state, halt: null, peak: cash }, "new-risk-session");
    }
    this.analysis = null;
    this.quoteProblem = null;
    this.scanProblem = null;
    this.quotes.nextAt = 0;
    this.scanner.nextAt = 0;
    this.running = true;
    return this.snapshot();
  }

  stop() {
    this.running = false;
    this.quotes.cancel();
    this.scanner.cancel();
    this.market = null;
    return this.snapshot();
  }

  emergencyStop() {
    this.stop();
    if (!this.state.halt) this.commit({ ...this.state, halt: "emergency" }, "emergency-stop");
  }

  close() {
    this.stop();
    this.store.close();
  }

  freshMarket() {
    if (this.market && (this.monotonicNow() >= this.market.expires
        || !recent(this.market.time, this.now(), QUOTE_MAX_AGE_MS))) this.market = null;
    return this.market;
  }

  freshAnalysis(market) {
    return market && this.analysis?.bar === latestClosedBar(market.time)
      && this.monotonicNow() < this.analysis.expires && recent(this.analysis.time, this.now(), FEED_MAX_AGE_MS)
      ? this.analysis : null;
  }

  snapshot() {
    const market = this.freshMarket();
    const view = figures(this.state, market?.tickers);
    const current = this.freshAnalysis(market);
    const analysis = this.analysis;
    const candidates = analysis ? rankCandidates(analysis, current ? market : null, this.now()) : [];
    const unquoted = market ? view.positions.filter(position => position.mark === null).map(position => position.symbol) : [];
    let status = "stopped";
    let message = "Automat wstrzymany. Otwarte pozycje Paper pozostają zapisane.";
    if (this.state.halt) {
      status = "halted";
      message = this.state.halt === "emergency" ? "Zatrzymano awaryjnie."
        : this.state.positions.length ? "Przekroczono limit obsunięcia. Zamknięcie pozycji wymaga świeżych notowań i włączonego automatu."
          : "Przekroczono limit obsunięcia. Wznowienie rozpocznie nową sesję ryzyka z pozostałym saldem.";
    } else if (this.running && unquoted.length) {
      status = "waiting";
      message = "Brak notowań otwartych pozycji (" + unquoted.join(", ") + "). Wycena i nowe zakupy są wstrzymane.";
    } else if (this.running && (!market || !current || !recent(current.newsTime, this.now(), FEED_MAX_AGE_MS))) {
      status = "waiting";
      message = !market ? this.quoteProblem ?? "Pobieranie świeżych notowań Bybit…"
        : this.scanProblem ?? (current ? "Brak aktualnego odczytu komunikatów Bybit." : "Analiza zamkniętych świec i komunikatów…");
    } else if (this.running) {
      status = "running";
      message = candidates.some(candidate => candidate.eligible) ? "Skanowanie rynku i obsługa pozycji Paper."
        : "Brak kandydatów spełniających warunki. Automat czeka na kolejne dane.";
    }
    return structuredClone({
      environment: ENVIRONMENT, revision: this.revision, running: this.running, status, message,
      risk: this.state.risk, limits: LIMITS[this.state.risk], cash: this.state.cash, equity: view.equity,
      realized: this.state.realized, fees: this.state.fees, drawdownPct: view.drawdownPct,
      positions: view.positions, trades: this.state.trades, candidates, news: analysis?.news ?? [],
      market: { time: market?.time ?? null, total: analysis?.total ?? 0, eligible: analysis?.eligible ?? 0,
        analyzed: analysis?.analyzed ?? 0, newsTime: analysis?.newsTime ?? null }
    });
  }

  acceptQuote(result) {
    const now = this.now();
    if (!result.ok || !recent(result.value?.time, now, QUOTE_MAX_AGE_MS) || result.value.time <= this.lastQuoteTime) {
      this.market = null;
      this.quoteProblem = "Bybit nie dostarczył nowych, aktualnych notowań. Operacje Paper czekają.";
      if (result.error?.code === "BYBIT_RATE_LIMITED") this.rateLimitedUntil = this.monotonicNow() + RETRY_RATE_LIMIT_MS;
      return;
    }
    const { time, tickers } = result.value;
    this.lastQuoteTime = time;
    this.market = {
      time, tickers: new Map(tickers.map(ticker => [ticker.symbol, ticker])),
      expires: this.monotonicNow() + Math.min(QUOTE_MAX_AGE_MS, time + QUOTE_MAX_AGE_MS - now)
    };
    this.quoteProblem = null;
  }

  acceptScan(result) {
    if (!result.ok) {
      this.analysis = null;
      this.scanProblem = "Nie udało się odczytać danych do skanowania. Nowe zakupy są wstrzymane.";
      if (result.error?.code === "BYBIT_RATE_LIMITED") this.rateLimitedUntil = this.monotonicNow() + RETRY_RATE_LIMIT_MS;
      return;
    }
    this.analysis = { ...result.value, expires: this.monotonicNow() + FEED_MAX_AGE_MS };
    this.scanProblem = null;
  }

  advance(market) {
    const next = structuredClone(this.state);
    const view = figures(next, market.tickers);
    let changed = false;
    // Persist high-water marks to the nearest full virtual cent so a restart preserves the risk limit.
    if (view.equity !== null && Math.floor(view.equity * 100) / 100 > next.peak) {
      next.peak = Math.floor(view.equity * 100) / 100;
      changed = true;
    }
    if (!next.halt && view.drawdownPct !== null && view.drawdownPct >= LIMITS[next.risk].drawdownPct) {
      next.halt = "drawdown";
      changed = true;
    }
    const closed = closePositions(next, market.tickers, market.time);
    const analysis = this.freshAnalysis(market);
    let opened = false;
    if (!closed && !next.halt && analysis && (next.lastEntryBar === null || next.lastEntryBar < analysis.bar)) {
      const candidate = rankCandidates(analysis, market, this.now())
        .find(item => item.eligible && !next.positions.some(position => position.symbol === item.symbol));
      if (candidate) opened = openPosition(next, market.tickers.get(candidate.symbol), view, analysis.bar, market.time);
    }
    if (changed || closed || opened) this.commit(next, next.halt ? "risk-limit" : closed ? "sell" : opened ? "buy" : "valuation-peak");
    if (this.state.halt === "drawdown" && this.state.positions.length === 0) this.stop();
  }

  tick() {
    if (!this.running) return;
    const quote = this.quotes.take();
    if (quote) this.acceptQuote(quote);
    const analysis = this.scanner.take();
    if (analysis) this.acceptScan(analysis);
    const market = this.freshMarket();
    if (market && (quote || analysis)) this.advance(market);
    if (!this.running) return;

    const time = this.monotonicNow();
    if (time < this.rateLimitedUntil) return;
    this.quotes.start(time, QUOTE_INTERVAL_MS, signal => this.bybit().spotTickers({ signal }));
    if (market && !this.state.halt) {
      this.scanner.start(time, SCAN_INTERVAL_MS, signal =>
        scan(this.bybit(), market, signal, this.now, this.analyze, this.scanSettings?.()));
    }
  }
}

module.exports = { AutoPaper };
