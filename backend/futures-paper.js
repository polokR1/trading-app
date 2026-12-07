"use strict";

const { Store } = require("./store");
const { RequestSlot } = require("./request-slot");
const { FEED_MAX_AGE_MS, recent, latestClosedBar, scan, rankCandidates } = require("./futures-scan");
const { ENVIRONMENT, LIMITS, isRisk, isLeverage, initialize, validate, figures, openPosition, closePositions, settleFunding } = require("./futures-portfolio");
const { diagnosticReason } = require("./diagnostic-log");

const QUOTE_INTERVAL_MS = 8000;
const QUOTE_MAX_AGE_MS = 15000;
const SCAN_INTERVAL_MS = 60000;
const FUNDING_RETRY_MS = 60000;
const MAX_FUNDING_WINDOW_MS = 7 * 86400000;
const REQUEST_TIMEOUT_MS = 20000;
const FIXED_CODES = new Set(["BYBIT_UNAVAILABLE", "BYBIT_RATE_LIMITED", "BYBIT_REJECTED", "BYBIT_INVALID_RESPONSE",
  "FUTURES_DATA_STALE", "FUTURES_QUOTE_INVALID", "FUTURES_FUNDING_UNAVAILABLE", "FUTURES_FUNDING_INCOMPLETE",
  "FUTURES_FUNDING_GAP", "FUTURES_REQUEST_TIMEOUT"]);
const errorCode = (error, fallback) => FIXED_CODES.has(error?.code) ? error.code : fallback;
const commandError = message => Object.assign(new Error(message), { code: "VALIDATION_ERROR" });

class FuturesPaper {
  constructor(root, { bybit, now, monotonicNow, scanSettings, analyze, strategySelection, poloqFlow, log = () => {} }) {
    Object.assign(this, { bybit, now, monotonicNow, scanSettings, analyze, strategySelection, poloqFlow, log });
    this.quotes = new RequestSlot();
    this.scanner = new RequestSlot();
    this.fundingReader = new RequestSlot();
    this.started = new Map();
    this.running = false;
    this.market = null;
    this.analysis = null;
    this.quoteProblem = null;
    this.scanProblem = null;
    this.fundingProblem = null;
    this.rateLimitedUntil = 0;
    this.store = new Store(root, ENVIRONMENT);
    try {
      const loaded = this.store.load();
      this.state = loaded?.snapshot ?? initialize();
      validate(this.state);
      this.revision = loaded?.revision ?? this.store.save(this.state, 0, { type: "initialize", market: "futures" });
      this.lastQuoteTime = Math.max(0, ...this.state.positions.flatMap(p => [p.openedAt, p.fundingCheckedAt, p.takeProfitTrail?.updatedAt ?? 0]),
        ...this.state.trades.flatMap(p => [p.closedAt, p.fundingCheckedAt]));
    } catch (error) { this.store.close(); throw error; }
  }
  emit(type, details = {}) {
    // Logging is observational and must never prevent protective exits or durable accounting.
    try { this.log(type, { environment: ENVIRONMENT, ...details }); } catch { /* No trading side effect. */ }
  }
  commit(next, type) {
    try {
      validate(next);
      this.revision = this.store.save(next, this.revision, { type, market: "futures" });
      this.state = next;
    } catch {
      this.stop();
      this.emit("operation-error", { errorCode: "STORAGE_ERROR" });
      throw Object.assign(new Error("Nie zapisano operacji Futures Paper. Sprawdź lokalne dane przed restartem."),
        { code: "STORAGE_ERROR", fatal: true });
    }
  }
  configure(risk) {
    if (!isRisk(risk)) throw commandError("Wybierz dostępny poziom ryzyka Futures Paper.");
    if (this.running) throw commandError("Wstrzymaj automat, aby zmienić poziom ryzyka.");
    if (risk !== this.state.risk) this.commit({ ...this.state, risk }, "risk-profile");
    return this.snapshot();
  }
  configureLeverage(leverage) {
    if (!isLeverage(leverage)) throw commandError("Dźwignia Futures Paper musi być liczbą całkowitą 1–10×.");
    if (this.running || this.state.positions.length || this.state.trades.some(t => t.fundingCheckedAt < t.closedAt)) {
      throw commandError("Dźwignię Paper zmienisz po zatrzymaniu automatu, zamknięciu pozycji i rozliczeniu fundingu.");
    }
    if ((this.state.leverage ?? 1) !== leverage) this.commit({ ...this.state, leverage }, "paper-leverage");
    return this.snapshot();
  }
  start() {
    if (this.running) return this.snapshot();
    const { halt } = this.state;
    // Ordinary Start may reconcile or protect a halted book, but cannot reset its loss limit.
    if (this.canStartNewRiskSession()) return this.snapshot();
    if (halt === "emergency") this.commit({ ...this.state, halt: null }, "resume");
    this.market = null;
    this.analysis = null;
    this.visitedSymbols = new Set();
    this.quoteProblem = null;
    this.scanProblem = null;
    this.fundingProblem = null;
    this.quotes.nextAt = this.scanner.nextAt = this.fundingReader.nextAt = 0;
    this.quotes.noteSuccess();
    this.running = true;
    this.emit("engine-start", { risk: this.state.risk });
    return this.snapshot();
  }
  canStartNewRiskSession() {
    return !this.running && this.state.halt === "drawdown" && this.state.positions.length === 0
      && this.state.trades.every(trade => trade.fundingCheckedAt >= trade.closedAt);
  }
  newRiskSession(confirmed) {
    if (confirmed !== true || !this.canStartNewRiskSession()) {
      throw commandError("Nowa sesja ryzyka Futures Paper wymaga potwierdzenia, zatrzymanego automatu, zamkniętych pozycji i rozliczonego fundingu.");
    }
    this.commit({ ...this.state, halt: null, peak: this.state.cash }, "new-risk-session");
    this.emit("state-transition", { reasonCode: "new-risk-session", risk: this.state.risk, halted: false });
    return this.start();
  }
  stop() {
    const wasRunning = this.running;
    this.running = false;
    this.poloqFlow?.unwatch?.("futures", "paper-futures/futures");
    this.quotes.cancel(); this.scanner.cancel(); this.fundingReader.cancel();
    this.started.clear();
    this.market = null;
    if (wasRunning) this.emit("engine-stop", { risk: this.state.risk });
    return this.snapshot();
  }
  emergencyStop() {
    this.stop();
    if (!this.state.halt) this.commit({ ...this.state, halt: "emergency" }, "emergency-stop");
    return this.snapshot();
  }
  close() { this.stop(); this.store.close(); }
  freshMarket() {
    if (this.market && (this.monotonicNow() >= this.market.expires || !recent(this.market.time, this.now(), QUOTE_MAX_AGE_MS))) this.market = null;
    return this.market;
  }
  freshAnalysis(market) {
    return market && this.analysis?.bar === latestClosedBar(market.time) && this.monotonicNow() < this.analysis.expires
      && recent(this.analysis.time, this.now(), FEED_MAX_AGE_MS) ? this.analysis : null;
  }
  snapshot() {
    const market = this.freshMarket(), view = figures(this.state, market?.tickers, market?.time ?? this.now());
    const current = this.freshAnalysis(market), analysis = this.analysis;
    const candidates = analysis ? rankCandidates(analysis, current ? market : null, this.now(), undefined, this.poloqFlow) : [];
    let status = "stopped", message = "Futures Paper wstrzymany. Pozycje i rozliczenia pozostają zapisane.";
    if (this.state.halt) {
      status = "halted";
      message = this.state.halt === "emergency" ? "Zatrzymano awaryjnie Futures Paper."
        : "Przekroczono limit obsunięcia Futures Paper. Nowa sesja ryzyka wymaga osobnego potwierdzenia.";
    } else if (this.running && !view.fundingComplete) {
      status = "waiting";
      message = this.fundingProblem ?? "Rozliczanie potwierdzonych stawek funding. Wycena i nowe wejścia czekają; wyjścia ochronne pozostają aktywne.";
    } else if (this.running && market && view.positions.some(p => p.mark === null)) {
      status = "waiting";
      message = "Brak pełnych notowań otwartych pozycji Futures Paper. Wycena i nowe wejścia są wstrzymane.";
    } else if (this.running && (!market || !current || !recent(current.newsTime, this.now(), FEED_MAX_AGE_MS))) {
      status = "waiting";
      message = !market ? this.quoteProblem ?? "Pobieranie świeżych notowań Futures Bybit…"
        : this.scanProblem ?? "Analiza przepływu rynku Futures, wybranych strategii i komunikatów…";
    } else if (this.running) {
      status = "running";
      message = candidates.some(candidate => candidate.eligible)
        ? "Skanowanie Futures long/short i obsługa izolowanych pozycji Paper " + (this.state.leverage ?? 1) + "x."
        : "Żaden kontrakt Futures nie spełnia warunków wejścia. Automat czeka na kolejne dane.";
    }
    return structuredClone({ environment: ENVIRONMENT, revision: this.revision, running: this.running, status, message,
      halt: this.state.halt, canStartNewRiskSession: this.canStartNewRiskSession(),
      risk: this.state.risk, limits: LIMITS[this.state.risk], leverage: this.state.leverage ?? 1, cash: this.state.cash, equity: view.equity,
      realized: this.state.realized, fees: this.state.fees, funding: this.state.funding,
      fundingComplete: view.fundingComplete, fundingBasis: "entry-notional-simulated", collateral: view.collateral,
      settlementReserve: view.settlementReserve, liquidationShortfall: this.state.liquidationShortfall,
      drawdownPct: view.drawdownPct, positions: view.positions, trades: this.state.trades,
      candidates, news: analysis?.news ?? [],
      market: { time: market?.time ?? null, total: analysis?.total ?? 0, eligible: analysis?.eligible ?? 0,
        scanned: analysis?.scanned ?? 0, analyzed: analysis?.analyzed ?? 0, newsTime: analysis?.newsTime ?? null } });
  }
  acceptQuote(result) {
    if (!result.ok || !recent(result.value?.time, this.now(), QUOTE_MAX_AGE_MS)
      || result.value.time <= this.lastQuoteTime || !Array.isArray(result.value.tickers)) {
      this.market = null;
      this.quoteProblem = "Brak nowych, aktualnych notowań Futures Bybit. Operacje czekają.";
      this.emit("quote-error", { errorCode: errorCode(result.error, "FUTURES_DATA_STALE") });
      if (result.error?.code === "BYBIT_RATE_LIMITED") this.rateLimitedUntil = this.monotonicNow() + 60000;
      else if (!result.ok) this.quotes.noteFailure(this.monotonicNow(), QUOTE_INTERVAL_MS, this.state.positions.length ? 15_000 : 60_000);
      return;
    }
    const { time, tickers } = result.value;
    this.quotes.noteSuccess();
    this.lastQuoteTime = time;
    this.market = { time, tickers: new Map(tickers.map(t => [t.symbol, t])),
      expires: this.monotonicNow() + Math.min(QUOTE_MAX_AGE_MS, time + QUOTE_MAX_AGE_MS - this.now()) };
    this.quoteProblem = null;
  }
  acceptScan(result) {
    if (!result.ok) {
      this.analysis = null;
      this.scanProblem = "Nie udało się odczytać analizy Futures. Nowe wejścia są wstrzymane.";
      this.emit("scan-error", { errorCode: errorCode(result.error, "FUTURES_DATA_STALE") });
      if (result.error?.code === "BYBIT_RATE_LIMITED") this.rateLimitedUntil = this.monotonicNow() + 60000;
      return;
    }
    const { nextVisitedSymbols, ...analysis } = result.value;
    this.visitedSymbols = nextVisitedSymbols;
    this.analysis = { ...analysis, expires: this.monotonicNow() + FEED_MAX_AGE_MS };
    this.scanProblem = null;
    const candidates = rankCandidates(this.analysis, this.freshMarket(), this.now(), undefined, this.poloqFlow);
    const fresh = this.freshMarket();
    if (fresh) this.poloqFlow?.record?.("paper-futures", "futures", candidates, fresh.time, fresh.tickers, this.analysis.settings);
    const qualified = candidates.filter(candidate => candidate.eligible).length;
    this.emit("scan-complete", { total: this.analysis.total, filtered: this.analysis.eligible,
      scanned: this.analysis.scanned, analyzed: this.analysis.analyzed,
      eligible: qualified, bar: this.analysis.bar, newsTime: this.analysis.newsTime,
      ...(qualified === 0 ? { reasonCode: "no-eligible-candidates" } : {}),
      candidates: candidates.map(candidate => ({ ...candidate, reasonCode: diagnosticReason(candidate.reason) })) });
  }
  fundingWindows(market) {
    const windows = new Map();
    for (const p of [...this.state.positions, ...this.state.trades.filter(t => t.fundingCheckedAt < t.closedAt)]) {
      const endTime = Math.min(market.time, p.closedAt ?? market.time);
      if (p.fundingCheckedAt >= endTime) continue;
      const prior = windows.get(p.symbol), startTime = p.fundingCheckedAt + 1;
      windows.set(p.symbol, { symbol: p.symbol, startTime: Math.min(startTime, prior?.startTime ?? startTime),
        endTime: Math.max(endTime, prior?.endTime ?? endTime), nextFundingAt: market.tickers.get(p.symbol)?.nextFundingAt });
    }
    return [...windows.values()];
  }
  acceptFunding(result) {
    if (!result.ok) {
      this.fundingProblem = "Brak potwierdzonej historii funding. Wycena i nowe wejścia są wstrzymane.";
      this.emit("operation-error", { operation: "funding", errorCode: errorCode(result.error, "FUTURES_FUNDING_UNAVAILABLE") });
      this.fundingReader.nextAt = this.monotonicNow() + FUNDING_RETRY_MS;
      return;
    }
    const next = structuredClone(this.state);
    const payments = [];
    let changed = false, complete = true;
    for (const item of result.value) {
      const value = item.result.status === "fulfilled" ? item.result.value : null;
      if (!value || value.complete !== true || !recent(value.time, this.now(), FEED_MAX_AGE_MS) || value.time < item.endTime) {
        complete = false;
        const code = item.result.status === "rejected" ? errorCode(item.result.reason, "FUTURES_FUNDING_UNAVAILABLE") : "FUTURES_FUNDING_INCOMPLETE";
        this.emit("operation-error", { symbol: item.symbol, operation: "funding", errorCode: code });
        if (code === "BYBIT_RATE_LIMITED") this.rateLimitedUntil = this.monotonicNow() + 60000;
        continue;
      }
      const previous = next.funding;
      const settled = settleFunding(next, item.symbol, value, item.endTime, item.nextFundingAt);
      if (!settled) {
        complete = false;
        this.emit("operation-error", { symbol: item.symbol, operation: "funding", errorCode: "FUTURES_FUNDING_INCOMPLETE" });
        continue;
      }
      changed = true;
      payments.push({ symbol: item.symbol, amount: next.funding - previous, complete: true });
    }
    if (changed) {
      const scheduleChanged = next.positions.some((p, i) => p.nextFundingAt !== this.state.positions[i].nextFundingAt);
      const closedSettlement = this.state.trades.some(t => t.fundingCheckedAt < t.closedAt);
      // Only a zero-payment watermark may be replayed after restart. Cash, schedules,
      // closed-trade reconciliation and trading mutations always commit immediately.
      if (closedSettlement || scheduleChanged || payments.some(p => p.amount !== 0) ||
          next.positions.some((p,i) => p.funding !== this.state.positions[i].funding) ||
          this.monotonicNow() - (this.fundingCheckpoint ?? -Infinity) >= 60000) {
        this.commit(next, "funding");
        this.fundingCheckpoint = this.monotonicNow();
      } else this.state = next;
    }
    for (const payment of payments) if (payment.amount !== 0) this.emit("funding", payment);
    this.fundingProblem = complete ? null : "Historia funding jest niedostępna lub niepełna. Wycena i nowe wejścia są wstrzymane.";
    this.fundingReader.nextAt = complete ? 0 : this.monotonicNow() + FUNDING_RETRY_MS;
  }
  advance(market) {
    const next = structuredClone(this.state), view = figures(next, market.tickers, market.time);
    let changed = false, riskStopped = false;
    if (view.equity !== null && Math.floor(view.equity * 100) / 100 > next.peak) {
      next.peak = Math.floor(view.equity * 100) / 100; changed = true;
    }
    if (!next.halt && view.drawdownPct !== null && view.drawdownPct >= LIMITS[next.risk].drawdownPct) {
      next.halt = "drawdown"; changed = true;
      riskStopped = true;
    }
    const previousPositions = next.positions.length;
    const closed = closePositions(next, market.tickers, market.time);
    const trailAdvanced = !closed && next.positions.some((position, index) =>
      position.takeProfitTrail?.bestPrice !== this.state.positions[index].takeProfitTrail?.bestPrice);
    const analysis = this.freshAnalysis(market);
    let opened = false, entrySignal = null;
    if (!closed && !next.halt && view.fundingComplete && analysis && (next.lastEntryBar === null || next.lastEntryBar < analysis.bar)) {
      const candidate = rankCandidates(analysis, market, this.now(), undefined, this.poloqFlow).find(item => item.eligible
        && !next.positions.some(p => p.symbol === item.symbol));
      if (candidate) {
        const raw = analysis.candidates.find(item => item.symbol === candidate.symbol && item.side === candidate.side);
        const settings = this.scanSettings?.();
        opened = openPosition(next, market.tickers.get(candidate.symbol), view, analysis.bar, market.time, candidate.side, raw?.instrument,
          settings?.paperFuturesHoldMinutes, undefined, settings?.trailingTakeProfitPct);
        if (!opened) this.poloqFlow?.recordEntry?.("paper-futures", "futures", candidate.symbol, candidate.side, market.time,
          "blocked", "Nie spełnia limitów lub ryzyka portfela Paper.");
        if (opened) this.poloqFlow?.record?.("paper-futures", "futures", [candidate], market.time, market.tickers, analysis.settings);
        if (opened) this.emit("signal-accepted", { strategy: candidate.strategy ?? "model", symbol: candidate.symbol, lastQuoteAt: market.time, lastScanAt: analysis.time, bar: analysis.bar });
        if (opened) entrySignal = { symbol: candidate.symbol, side: candidate.side,
          openedAt: market.time, strategy: candidate.strategy ?? "model" };
      }
    }
    if (changed || closed || opened || trailAdvanced) {
      this.commit(next, next.halt ? "risk-limit" : closed ? "close-position" : opened ? "open-position"
        : trailAdvanced ? "trailing-take-profit" : "valuation-peak");
      if (opened) {
        this.lastEntryStrategy = entrySignal;
        this.poloqFlow?.recordEntry?.("paper-futures", "futures", entrySignal.symbol, entrySignal.side, market.time,
          "opened", "Pozycja Paper otwarta.");
      }
      if (riskStopped) this.emit("risk-stop", { risk: next.risk, drawdownPct: view.drawdownPct, reasonCode: "drawdown" });
      if (closed) for (const trade of next.trades.slice(0, Math.min(closed, next.trades.length))) this.emit("trade-close", { symbol: trade.symbol, side: trade.side, trade });
      if (opened && next.positions.length > previousPositions) {
        const p = next.positions.at(-1);
        this.emit("trade-open", { symbol: p.symbol, side: p.side, qty: p.qty, entry: p.entry });
      }
    }
    if (this.state.halt === "drawdown" && !this.state.positions.length
      && this.state.trades.every(t => t.fundingCheckedAt >= t.closedAt)) this.stop();
  }
  startRequest(slot, interval, read) {
    if (slot.start(this.monotonicNow(), interval, read)) this.started.set(slot, this.monotonicNow());
  }
  expireRequests() {
    for (const slot of [this.quotes, this.scanner, this.fundingReader]) {
      const began = this.started.get(slot);
      if (slot.pending && began !== undefined && this.monotonicNow() - began >= REQUEST_TIMEOUT_MS) {
        slot.cancel();
        const result = { ok: false, error: { code: "FUTURES_REQUEST_TIMEOUT" } };
        if (slot === this.quotes) this.acceptQuote(result);
        else if (slot === this.scanner) this.acceptScan(result);
        else this.acceptFunding(result);
        this.started.delete(slot);
      }
    }
  }
  tick() {
    if (!this.running) return;
    this.expireRequests();
    const quote = this.quotes.take(), analysis = this.scanner.take(), funding = this.fundingReader.take();
    if (quote) this.acceptQuote(quote);
    if (analysis) this.acceptScan(analysis);
    if (funding) this.acceptFunding(funding);
    const market = this.freshMarket();
    if (market && (quote || analysis || funding)) this.advance(market);
    if (!this.running || this.monotonicNow() < this.rateLimitedUntil) return;
    this.startRequest(this.quotes, QUOTE_INTERVAL_MS, signal => this.bybit().linearTickers({ signal }));
    if (!market) return;
    const windows = this.fundingWindows(market);
    if (windows.some(w => w.endTime - w.startTime > MAX_FUNDING_WINDOW_MS)) {
      this.fundingProblem = "Przerwa w historii funding przekracza 7 dni. Wycena pozostaje niepełna; nowe wejścia są zablokowane.";
    } else if (windows.length) {
      this.startRequest(this.fundingReader, FUNDING_RETRY_MS, async signal => {
        const results = await Promise.allSettled(windows.map(w => this.bybit().linearFundingHistory(w.symbol,
          { startTime: w.startTime, endTime: w.endTime, signal })));
        signal.throwIfAborted();
        return windows.map((window, index) => ({ ...window, result: results[index] }));
      });
    }
    if (!this.state.halt) this.startRequest(this.scanner, SCAN_INTERVAL_MS,
      signal => scan(this.bybit(), market, signal, this.now, this.analyze, this.scanSettings?.(), this.visitedSymbols,
         this.strategySelection?.(), this.poloqFlow));
  }
}

module.exports = { FuturesPaper };
