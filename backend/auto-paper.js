"use strict";

const { Store } = require("./store");
const { RequestSlot } = require("./request-slot");
const { diagnosticReason, diagnosticErrorCode } = require("./diagnostic-log");
const { FEED_MAX_AGE_MS, recent, latestClosedBar, scan, rankCandidates } = require("./auto-scan");
const { ENVIRONMENT, LIMITS, DAILY_PERIOD_MS, EXIT_REASONS, isRisk, initialize, initializeDailyGoal,
  validDailySettings, validate, restore, figures, openPosition, closePositions } = require("./auto-portfolio");

const QUOTE_INTERVAL_MS = 8_000;
const QUOTE_MAX_AGE_MS = 15_000;
const SCAN_INTERVAL_MS = 60_000;
const RETRY_RATE_LIMIT_MS = 60_000;

function commandError(message) {
  return Object.assign(new Error(message), { code: "VALIDATION_ERROR" });
}

class AutoPaper {
  constructor(root, { bybit, now, monotonicNow, analyze, scanSettings, dailySettings, strategySelection, poloqFlow, log = () => {} }) {
    Object.assign(this, { bybit, now, monotonicNow, analyze, scanSettings, dailySettings, strategySelection, poloqFlow });
    this.log = log;
    this.diagnosticStatus = null;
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
      this.state = loaded ? restore(loaded.snapshot) : initialize();
      validate(this.state);
      this.lastQuoteTime = Math.max(0, ...this.state.positions.map(position => position.openedAt),
        ...this.state.trades.map(trade => trade.closedAt), this.state.dailyGoal.startedAt ?? 0,
        this.state.dailyGoal.reachedAt ?? 0);
      this.revision = !loaded ? this.store.save(this.state, 0, { type: "initialize" })
        : this.state !== loaded.snapshot ? this.store.save(this.state, loaded.revision, { type: "daily-goal-migration" }) : loaded.revision;
    } catch (error) {
      this.store.close();
      throw error;
    }
  }

  commit(next, type) {
    const previous = this.state;
    try {
      validate(next);
      this.revision = this.store.save(next, this.revision, { type });
      this.state = next;
    } catch {
      this.stop();
      throw Object.assign(new Error("Nie zapisano operacji Auto Paper. Sprawdź lokalne dane przed restartem."),
        { code: "STORAGE_ERROR", fatal: true });
    }
    // Diagnostics describe persisted changes; an unavailable log never changes execution or storage results.
    try { this.logCommit(previous, next, type); } catch { /* Diagnostic data is best effort. */ }
  }

  emit(type, details = {}) {
    try { this.log(type, { environment: ENVIRONMENT, risk: this.state.risk, ...details }); }
    catch { /* The diagnostic destination must not interrupt the trading engine. */ }
  }

  logCommit(previous, next, type) {
    for (const position of next.positions) {
      if (previous.positions.some(item => item.symbol === position.symbol && item.openedAt === position.openedAt)) continue;
      this.emit("trade-open", { time: position.openedAt, trade: {
        symbol: position.symbol, side: "long", entry: position.entry, qty: position.qty, openedAt: position.openedAt
      } });
    }
    for (const trade of next.trades) {
      if (previous.trades.some(item => item.symbol === trade.symbol && item.openedAt === trade.openedAt && item.closedAt === trade.closedAt)) continue;
      this.emit("trade-close", { time: trade.closedAt, trade: {
        symbol: trade.symbol, side: "long", entry: trade.entry, exit: trade.exit, fees: trade.fees, pnl: trade.pnl,
        qty: previous.positions.find(item => item.symbol === trade.symbol && item.openedAt === trade.openedAt)?.qty,
        openedAt: trade.openedAt, closedAt: trade.closedAt, reasonCode: diagnosticReason(trade.reason)
      } });
    }
    if (next.halt && next.halt !== previous.halt) this.emit("risk-stop", { reasonCode: next.halt, positions: next.positions.length });
    if (next.dailyGoal.startedAt !== previous.dailyGoal.startedAt || next.dailyGoal.reachedAt !== previous.dailyGoal.reachedAt
      || type === "daily-goal-config") this.emit("daily-goal", {
      reasonCode: type === "daily-goal-config" ? "daily-goal-config" : next.dailyGoal.reachedAt !== null ? "daily-goal-reached" : "daily-goal-start",
      startedAt: next.dailyGoal.startedAt, endsAt: next.dailyGoal.endsAt, reachedAt: next.dailyGoal.reachedAt,
      targetPct: next.dailyGoal.targetPct, openingEquity: next.dailyGoal.openingEquity, action: next.dailyGoal.action
    });
    if (["risk-profile", "resume", "new-risk-session"].includes(type)) this.emit("state-transition", { reasonCode: type });
  }

  configure(risk) {
    if (!isRisk(risk)) throw commandError("Wybierz dostępny poziom ryzyka.");
    if (this.running) throw commandError("Wstrzymaj automat, aby zmienić poziom ryzyka.");
    if (risk !== this.state.risk) this.commit({ ...this.state, risk }, "risk-profile");
    return this.snapshot();
  }

  start() {
    if (this.running) return this.snapshot();
    const settings = this.getDailySettings();
    if (!this.matchesDailySettings(settings)) {
      // A changed target/action starts a new 24h period at the next complete quote; risk limits remain intact.
      this.commit({ ...this.state, dailyGoal: initializeDailyGoal(settings.targetPct, settings.action) }, "daily-goal-config");
    }
    const { halt, cash, positions } = this.state;
    if (halt === "emergency") this.commit({ ...this.state, halt: null }, "resume");
    if (halt === "drawdown" && positions.length === 0) {
      this.commit({ ...this.state, halt: null, peak: cash }, "new-risk-session");
    }
    this.analysis = null;
    this.visitedSymbols = new Set();
    this.quoteProblem = null;
    this.scanProblem = null;
    this.quotes.nextAt = 0;
    this.quotes.noteSuccess();
    this.scanner.nextAt = 0;
    this.running = true;
    this.emit("engine-start", { running: true, positions: this.state.positions.length, trades: this.state.trades.length });
    return this.snapshot();
  }

  stop() {
    const wasRunning = this.running;
    this.running = false;
    this.poloqFlow?.unwatch?.("spot", "paper-auto/spot");
    this.quotes.cancel();
    this.scanner.cancel();
    this.market = null;
    const snapshot = this.snapshot();
    if (wasRunning) this.emit("engine-stop", { running: false, status: snapshot.status, positions: this.state.positions.length });
    return snapshot;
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

  getDailySettings() {
    const settings = this.dailySettings?.() ?? { targetPct: 0, action: "pause" };
    if (!validDailySettings(settings)) throw commandError("Nieprawidłowe ustawienia dziennego celu zysku.");
    return { targetPct: settings.targetPct, action: settings.action };
  }

  matchesDailySettings(settings) {
    return settings.targetPct === this.state.dailyGoal.targetPct && settings.action === this.state.dailyGoal.action;
  }

  dailyPaused(goal = this.state.dailyGoal) {
    return goal.targetPct > 0 && goal.action === "pause" && goal.reachedAt !== null;
  }

  dailySnapshot(market, view) {
    const settings = this.running ? this.state.dailyGoal : this.getDailySettings();
    const goal = this.matchesDailySettings(settings) ? this.state.dailyGoal : initializeDailyGoal(settings.targetPct, settings.action);
    const enabled = goal.targetPct > 0;
    const equity = market ? view.equity : null;
    const gain = goal.openingEquity !== null && equity !== null ? equity - goal.openingEquity : null;
    const targetAmount = goal.openingEquity === null ? null : goal.openingEquity * goal.targetPct / 100;
    return {
      enabled, targetPct: goal.targetPct, action: goal.action, startedAt: goal.startedAt, endsAt: goal.endsAt,
      openingEquity: goal.openingEquity, equity, gain,
      gainPct: gain !== null && goal.openingEquity > 0 ? 100 * gain / goal.openingEquity : null,
      targetAmount, progressPct: gain !== null && targetAmount > 0 ? 100 * gain / targetAmount : null,
      reached: goal.reachedAt !== null, paused: this.dailyPaused(goal),
      waitingForPrice: enabled && (equity === null || goal.startedAt === null)
    };
  }

  snapshot() {
    const market = this.freshMarket();
    const view = figures(this.state, market?.tickers);
    const dailyGoal = this.dailySnapshot(market, view);
    const current = this.freshAnalysis(market);
    const analysis = this.analysis;
    const candidates = analysis ? rankCandidates(analysis, current ? market : null, this.now(), undefined, this.poloqFlow) : [];
    const unquoted = market ? view.positions.filter(position => position.mark === null).map(position => position.symbol) : [];
    let status = "stopped";
    let message = "Automat wstrzymany. Otwarte pozycje Paper pozostają zapisane.";
    if (this.state.halt) {
      status = "halted";
      message = this.state.halt === "emergency" ? "Zatrzymano awaryjnie."
        : this.state.positions.length ? "Przekroczono limit obsunięcia. Zamknięcie pozycji wymaga świeżych notowań i włączonego automatu."
          : "Przekroczono limit obsunięcia. Wznowienie rozpocznie nową sesję ryzyka z pozostałym saldem.";
    } else if (this.running && dailyGoal.paused) {
      status = "daily-goal";
      message = "Dzienny cel zysku osiągnięty. Nowe transakcje wstrzymane do końca 24-godzinnego okresu.";
    } else if (this.running && unquoted.length) {
      status = "waiting";
      message = "Brak notowań otwartych pozycji (" + unquoted.join(", ") + "). Wycena i nowe zakupy są wstrzymane.";
    } else if (this.running && (!market || !current || !recent(current.newsTime, this.now(), FEED_MAX_AGE_MS))) {
      status = "waiting";
      message = !market ? this.quoteProblem ?? "Pobieranie świeżych notowań Bybit…"
        : this.scanProblem ?? (current ? "Brak aktualnego odczytu komunikatów Bybit." : "Analiza przepływu rynku, wybranych strategii i komunikatów…");
    } else if (this.running) {
      status = "running";
      message = candidates.some(candidate => candidate.eligible) ? "Skanowanie rynku i obsługa pozycji Paper."
        : "Brak kandydatów spełniających warunki. Automat czeka na kolejne dane.";
    }
    if (status !== this.diagnosticStatus) {
      const previousStatus = this.diagnosticStatus;
      this.diagnosticStatus = status;
      this.emit("state-transition", { previousStatus, status, running: this.running,
        reasonCode: this.state.halt ?? (dailyGoal.paused ? "daily-goal" : unquoted.length ? "missing-position-quote"
          : !market ? "waiting-for-quote" : !current ? "waiting-for-scan" : candidates.some(item => item.eligible)
            ? "model-ready" : "no-eligible-candidates"),
        lastQuoteAt: market?.time, lastScanAt: analysis?.time, positions: this.state.positions.length, trades: this.state.trades.length });
    }
    return structuredClone({
      environment: ENVIRONMENT, revision: this.revision, running: this.running, status, message,
      risk: this.state.risk, limits: LIMITS[this.state.risk], cash: this.state.cash, equity: view.equity,
      realized: this.state.realized, fees: this.state.fees, drawdownPct: view.drawdownPct,
      positions: view.positions, trades: this.state.trades, candidates, news: analysis?.news ?? [],
      dailyGoal, market: { time: market?.time ?? null, total: analysis?.total ?? 0, eligible: analysis?.eligible ?? 0, scanned: analysis?.scanned ?? 0,
        analyzed: analysis?.analyzed ?? 0, newsTime: analysis?.newsTime ?? null }
    });
  }

  acceptQuote(result) {
    const now = this.now();
    if (!result.ok || !recent(result.value?.time, now, QUOTE_MAX_AGE_MS) || result.value.time <= this.lastQuoteTime) {
      this.market = null;
      this.quoteProblem = "Bybit nie dostarczył nowych, aktualnych notowań. Operacje Paper czekają.";
      if (result.error?.code === "BYBIT_RATE_LIMITED") this.rateLimitedUntil = this.monotonicNow() + RETRY_RATE_LIMIT_MS;
      else if (!result.ok) this.quotes.noteFailure(this.monotonicNow(), QUOTE_INTERVAL_MS, this.state.positions.length ? 15_000 : 60_000);
      this.emit("quote-error", { reasonCode: result.ok ? "stale-quote" : "quote-unavailable",
        ...(result.ok ? {} : { errorCode: diagnosticErrorCode(result.error) }) });
      return;
    }
    const { time, tickers } = result.value;
    this.quotes.noteSuccess();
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
      this.emit("scan-error", { reasonCode: "scan-unavailable", errorCode: diagnosticErrorCode(result.error) });
      return;
    }
    const { nextVisitedSymbols, ...analysis } = result.value;
    this.visitedSymbols = nextVisitedSymbols;
    this.analysis = { ...analysis, expires: this.monotonicNow() + FEED_MAX_AGE_MS };
    this.scanProblem = null;
    const candidates = rankCandidates(this.analysis, this.market, this.now(), undefined, this.poloqFlow);
    if (this.freshMarket()) this.poloqFlow?.record?.("paper-auto", "spot", candidates,
      this.market.time, this.market.tickers, this.analysis.settings);
    const rejectionCounts = new Map();
    for (const candidate of candidates) {
      if (candidate.eligible) continue;
      const reason = diagnosticReason(candidate.reason);
      rejectionCounts.set(reason, (rejectionCounts.get(reason) ?? 0) + 1);
    }
    const eligible = candidates.filter(candidate => candidate.eligible);
    const reasonCode = this.state.halt ?? (this.dailyPaused() ? "daily-goal"
      : this.analysis.eligible === 0 ? "no-liquid-pairs" : !candidates.length ? "no-candidates"
        : !eligible.length ? "no-eligible-candidates" : this.state.positions.length >= LIMITS[this.state.risk].maxPositions
          ? "positions-limit" : this.state.lastEntryBar !== null && this.state.lastEntryBar >= this.analysis.bar ? "entry-bar-used"
            : eligible.every(candidate => this.state.positions.some(position => position.symbol === candidate.symbol))
              ? "already-positioned" : "model-ready");
    this.emit("scan-complete", { time: this.analysis.time, lastScanAt: this.analysis.time,
      lastQuoteAt: this.market?.time, total: this.analysis.total, filtered: this.analysis.eligible,
      scanned: this.analysis.scanned, analyzed: this.analysis.analyzed, eligible: eligible.length, reasonCode,
      candidates: candidates.slice(0, 64).map(candidate => ({
        symbol: candidate.symbol, side: "long", reasonCode: diagnosticReason(candidate.reason),
        netPct: candidate.netPct, costPct: candidate.costPct, validationTrades: candidate.validationTrades,
        validationNetPct: candidate.validationNetPct, eligible: candidate.eligible
      })), rejections: [...rejectionCounts].map(([reasonCode, count]) => ({ reasonCode, count })) });
    if (["positions-limit", "entry-bar-used", "already-positioned", "drawdown", "daily-goal"].includes(reasonCode)) {
      const reasons = { "positions-limit": "Limit jednoczesnych pozycji Paper.", "entry-bar-used": "Okno wejścia zostało już wykorzystane.",
        "already-positioned": "Pozycja na parze jest już otwarta.", drawdown: "Limit straty portfela.", "daily-goal": "Dzienny cel został osiągnięty." };
      for (const candidate of eligible) this.poloqFlow?.recordEntry?.("paper-auto", "spot", candidate.symbol,
        "long", this.now(), "blocked", reasons[reasonCode]);
    }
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
    const goal = next.dailyGoal;
    // A partial quote defers whole-account goals; ordinary protective exits still use available fresh bids.
    if (goal.targetPct > 0 && view.equity !== null) {
      if (goal.startedAt === null || market.time >= goal.endsAt) {
        Object.assign(goal, { startedAt: market.time, endsAt: market.time + DAILY_PERIOD_MS,
          openingEquity: view.equity, reachedAt: null });
        changed = true;
      }
      if (goal.reachedAt === null && view.equity >= goal.openingEquity * (1 + goal.targetPct / 100)) {
        goal.reachedAt = market.time;
        changed = true;
      }
    }
    const dailyPaused = this.dailyPaused(goal);
    const closed = closePositions(next, market.tickers, market.time,
      dailyPaused && view.equity !== null ? EXIT_REASONS.dailyGoal : null);
    const analysis = this.freshAnalysis(market);
    let opened = false, entrySignal = null;
    if (!closed && !next.halt && !dailyPaused && analysis && (next.lastEntryBar === null || next.lastEntryBar < analysis.bar)) {
      const candidate = rankCandidates(analysis, market, this.now(), undefined, this.poloqFlow)
        .find(item => item.eligible && !next.positions.some(position => position.symbol === item.symbol));
      if (candidate) {
        opened = openPosition(next, market.tickers.get(candidate.symbol), view, analysis.bar, market.time,
          this.scanSettings?.()?.paperSpotHoldMinutes);
        if (!opened) this.poloqFlow?.recordEntry?.("paper-auto", "spot", candidate.symbol, "long", market.time,
          "blocked", "Nie spełnia limitów lub minimalnego rozmiaru pozycji Paper.");
        if (opened) this.poloqFlow?.record?.("paper-auto", "spot", [candidate], market.time, market.tickers, analysis.settings);
        if (opened) this.emit("signal-accepted", { strategy: candidate.strategy ?? "model", symbol: candidate.symbol, lastQuoteAt: market.time, lastScanAt: analysis.time, bar: analysis.bar });
        if (opened) entrySignal = { symbol: candidate.symbol, side: "long",
          openedAt: market.time, strategy: candidate.strategy ?? "model" };
      }
    }
    if (changed || closed || opened) this.commit(next, next.halt ? "risk-limit" : dailyPaused ? "daily-goal"
      : closed ? "sell" : opened ? "buy" : "valuation-peak");
    if (opened) {
      this.lastEntryStrategy = entrySignal;
      this.poloqFlow?.recordEntry?.("paper-auto", "spot", entrySignal.symbol, "long", market.time, "opened", "Pozycja Paper otwarta.");
    }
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
    if (market && !this.state.halt && !this.dailyPaused()) {
      this.scanner.start(time, SCAN_INTERVAL_MS, signal =>
        scan(this.bybit(), market, signal, this.now, this.analyze, this.scanSettings?.(), this.visitedSymbols,
          this.strategySelection?.(), this.poloqFlow));
    }
  }
}

module.exports = { AutoPaper };
