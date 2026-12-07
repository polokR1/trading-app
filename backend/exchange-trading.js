"use strict";

const { randomBytes } = require("node:crypto");
const { Store } = require("./store");
const { ExchangeScanner } = require("./exchange-scan");
const { MIN_NET_PCT, MIN_VALIDATION_TRADES } = require("./auto-model");
const { EXCHANGE_PROFILES, EXCHANGE_MARKETS, SYMBOL, UID, ORDER_ID, BAR_MS, FUNDING_BUFFER,
  COST_BUFFER, fields, number, nonnegative, positive, timestamp, approxEqual, freshMarketTime, liveQuote,
  validConfig, buildTicket, spotBelowMinimum, entryCapacity, riskAdvice } = require("./exchange-order-policy");
const { TERMINAL, initialState, validateState, expectedSide, dayAt, dayKey, addDay, settleOrder, retainSpotDust,
  settleFunding } = require("./exchange-state");
const { advanceProtection, stopTriggered, protectionView } = require("./exchange-protection");
const { exchangePerformance } = require("./exchange-performance");
const { DEFAULT_HOLD_MINUTES, holdMinutes, holdDeadline } = require("./hold-duration");
const { diagnosticReadFailure } = require("./diagnostic-log");
const { BYBIT_TIME_SYNC_MESSAGE } = require("./bybit-clock");
const { ScalpDemoScanner, DEMO_SCALP_SCAN_MS } = require("./scalp-demo");
const { SCALP_TARGET_PCT, validScalpMinutes } = require("./scalp-signal");

const POLL_MS = 5_000;
const SCAN_MS = 60_000;
const AUTH_MS = 60_000;
const RETRY_MS = 60_000;
const MAX_DRIFT = 0.005;
const MAX_CANDIDATE_CHECKS = 5;
const FUNDING_WINDOW_MS = 7 * 86_400_000 - 1;
const READINESS_SYMBOL = "BTCUSDT";

const STATUS_TEXT = Object.freeze({
  stopped: "Automat zatrzymany.",
  checking: "Sprawdzanie połączenia i stanu rachunku Bybit.",
  connected: "Bybit potwierdził uprawnienia klucza do wybranego rynku.",
  "entry-read-ready": "Sprawdzono uprawnienia, stan rachunku i notowanie BTCUSDT.",
  scanning: "Analiza świec, notowań i komunikatów Bybit.",
  "scalp-scanning": "Scalping Bybit Demo analizuje wykonania transakcji 15/60 s i publiczny arkusz.",
  "no-signal": "Brak sygnału, który przeszedł ocenę modelu.",
  "entry-used": "Automat podjął już próbę wejścia na tej parze w bieżącej świecy.",
  "account-busy": "Na tej parze są środki, pozycja lub zlecenia spoza automatu.",
  "futures-mode": "Sprawdź w Bybit izolowany depozyt, dźwignię wybraną w ustawieniach i wyłączone automatyczne dodawanie depozytu dla wybranej pozycji.",
  "futures-hedge-mode": "Nie można jednoznacznie potwierdzić obu stron Hedge. Wymagany jest pełny odczyt Hedge lub tryb One-Way.",
  "funding-close": "Zbliża się rozliczenie funding. Wejście na tej parze czeka.",
  "funding-pending": "Oczekiwanie na potwierdzenie rozliczenia funding przez Bybit.",
  "no-edge": "Bieżąca cena, koszty i wybrany poślizg przekraczają przewagę sygnału.",
  "poloq-observation-only": "Poloq strategy: Live tylko do podglądu w tej sesji.",
  "poloq-flow-stale": "Poloq strategy: sygnał wygasł lub strumień agresywnych transakcji został przerwany.",
  "scalp-flow-stale": "Scalping Demo: sygnał, arkusz lub cena zmieniły się przed zleceniem.",
  "order-minimum": "Wartość zlecenia po uwzględnieniu środków i limitów nie spełnia wymagań Bybit.",
  "spot-dust": "Pozostałość Spot jest poniżej minimum zlecenia. Ilość pozostaje na koncie, a jej koszt zapisano w historii.",
  "quote-stale": "Oczekiwanie na aktualne notowanie Bybit.",
  "order-pending": "Oczekiwanie na potwierdzenie zlecenia i wykonania przez Bybit.",
  "order-unknown": "Bybit nie potwierdził jeszcze wyniku. Automat sprawdza to samo zlecenie.",
  "order-mismatch": "Dane Bybit nie potwierdzają zapisanego zlecenia. Silnik czeka na zgodne dane o zleceniu i wykonaniach.",
  "order-rejected": "Bybit odrzucił zlecenie. Sprawdź limity, saldo i ustawienia rynku.",
  "order-settled": "Wynik zlecenia potwierdzony w historii Bybit.",
  "position-open": "Automat obserwuje pozycję i kontroluje limity.",
  "trailing-active": "Stop kroczący działa. Przesunie się tylko w korzystnym kierunku.",
  "trailing-take-profit": "Kroczący take profit",
  "trailing-take-profit-active": "Kroczący take profit działa. Próg przesuwa się tylko w kierunku większego zysku.",
  "position-mismatch": "Stan na giełdzie różni się od zapisu automatu. Sprawdź pozycję i zlecenia w Bybit.",
  "day-limit": "Limit dziennej straty osiągnięty. Nowe wejścia czekają do północy UTC.",
  "no-key": "Dodaj klucz handlowy do wybranego środowiska.",
  "account-mismatch": "Zapisana pozycja lub zlecenie należy do innego konta. Przywróć klucz właściwego konta.",
  "key-error": "Sprawdź środowisko klucza, uprawnienia handlowe i zegar Windows.",
  "credentials-error": "Nie udało się odczytać klucza handlowego z Menedżera poświadczeń Windows.",
  "storage-error": "Ochrona zatrzymana z powodu błędu zapisu. Sprawdź zapis i stan rachunku przed ponownym uruchomieniem.",
  "rate-limit": "Bybit ograniczył liczbę połączeń. Kolejna próba nastąpi za chwilę.",
  "clock-sync": BYBIT_TIME_SYNC_MESSAGE,
  "exchange-error": "Bybit nie zwrócił danych wymaganych do bezpiecznej obsługi zleceń. Automat ponowi odczyt.",
  "close-requested": "Sprawdzanie i zamykanie pozycji automatu.",
  "protection-active": "Nowe wejścia wstrzymane. Silnik nadal monitoruje i zamyka otwartą pozycję, dopóki aplikacja działa.",
  "manual-closed": "Potwierdzono zamknięcie pozycji. Automat jest zatrzymany."
});

const commandError = message => Object.assign(new Error(message), { code: "VALIDATION_ERROR" });
const issue = (code, message) => Object.assign(new Error(message ?? STATUS_TEXT[code]), { code });
const match = (value, pattern) => typeof value === "string" && pattern.test(value);
const reasonText = (reason, fallback) => STATUS_TEXT[reason] ?? fallback;

function orderView(order) {
  if (!order) return null;
  const { symbol, side, qty, price, linkId, orderId, status, kind, reason, time,
    filledQty, averagePrice, feeUsdt, netPnl, funding, dustQty, settledAt, exchangeCode, scalpMinutes } = order;
  return { symbol, side, qty, price, linkId, orderId, status, kind, reason, time,
    filledQty: filledQty ?? (status === "PartiallyFilled" ? null : 0),
    averagePrice: averagePrice ?? null, feeUsdt: feeUsdt ?? null, netPnl: netPnl ?? null, funding: funding ?? null,
    dustQty: dustQty ?? 0, settledAt: settledAt ?? null, exchangeCode: exchangeCode ?? null,
    ...(scalpMinutes === undefined ? {} : { scalpMinutes }),
    ...(order.positionIdx === undefined ? {} : { positionIdx: order.positionIdx }) };
}

const exitAt = position => validScalpMinutes(position.scalpMinutes)
  ? position.openedAt + position.scalpMinutes * 60_000 : holdDeadline(position);

function hedgeSlots(account) {
  const list = account.positions;
  return account.positionMode === "hedge" && Array.isArray(list) && list.length === 2
    && list.some(p => p.positionIdx === 1) && list.some(p => p.positionIdx === 2) ? list : null;
}

function futuresSlots(account) {
  if (account.positionMode === "hedge") return hedgeSlots(account);
  return account.position?.positionIdx === 0 ? [account.position] : null;
}

function marketModeOK(account, side, leverage = 1) {
  const slots = futuresSlots(account);
  if (account.marginMode !== "ISOLATED_MARGIN" || !slots) return false;
  const selected = side && account.positionMode === "hedge"
    ? slots.filter(p => p.positionIdx === (side === "long" ? 1 : 2)) : slots;
  return selected.every(p => (leverage === null || p.leverage === leverage) && p.autoAddMargin === false);
}

function marketBalance(account) {
  return account.baseHeld ?? account.baseBalance;
}

function onlyTrackedSpotResidual(account, history, uid, symbol) {
  if (account.baseBorrowed === true || !nonnegative(marketBalance(account))) return false;
  if (marketBalance(account) === 0) return true;
  const last = history.find(order => order.uid === uid && order.symbol === symbol && order.filledQty > 0);
  if (!last) return false;
  const expected = last.balanceBefore + last.dustQty;
  return expected > 0 && Math.abs(marketBalance(account) - expected) <= 64 * Number.EPSILON * Math.max(last.filledQty, expected);
}

function hasMatchingPosition(market, account, position) {
  if (account.hasOpenOrders !== false) return false;
  if (market === "spot") {
    return account.baseBorrowed !== true && approxEqual(marketBalance(account), position.balanceBefore + position.qty)
      && (account.baseBalance >= position.qty || approxEqual(account.baseBalance, position.qty));
  }
  const slots = futuresSlots(account);
  const idx = position.positionIdx ?? 0;
  const remote = slots?.find(p => p.positionIdx === idx);
  return slots?.every(p => p.positionIdx === idx || p.qty === 0)
    && remote?.side === position.side && approxEqual(remote.qty, position.qty)
    && remote.seq === position.seq && positive(remote.averagePrice)
    && Math.abs(remote.averagePrice - position.entryPrice) <= Number(position.priceStep) / 2;
}

function unrealized(position, quote, market) {
  const sell = position.side === "long";
  const value = position.qty * (sell ? quote.bid : quote.ask);
  return (sell ? 1 : -1) * (value - position.basis) - position.entryFee - COST_BUFFER[market] * value;
}

class ExchangeBook {
  constructor(root, { environment, market, bybit, now, monotonicNow, scanner, scanSettings, strategySelection, poloqFlow, readCredentials, log = () => {} }) {
    if (!EXCHANGE_PROFILES.includes(environment) || !EXCHANGE_MARKETS.includes(market)) throw commandError("Nieprawidłowy automat Bybit.");
    Object.assign(this, { environment, market, bybit, now, monotonicNow, poloqFlow, readCredentials, log });
    this.strategySelection = () => strategySelection?.(environment, market);
    this.poloqArmed = false;
    this.scalpMinutes = null;
    this.scanner = scanner ?? new ExchangeScanner({ environment, market, bybit, now, scanSettings: () => scanSettings?.(environment, market),
      strategySelection: this.strategySelection, poloqFlow, allowLivePoloq: () => this.allowsLivePoloq() });
    this.scalpScanner = environment === "demo-trading" ? new ScalpDemoScanner({ market, bybit, now, poloqFlow, scanSettings: () => scanSettings?.(environment, market) }) : null;
    this.running = this.protecting = this.closed = this.closeRequested = this.readRequested = this.submitting = false;
    this.auth = this.account = this.job = this.controller = this.lastScan = this.lastReadFailure = this.mark = this.runUid = this.fatal = null;
    this.nextAt = this.nextScanAt = 0;
    this.transition("stopped", "stopped");
    const book = environment === "live-trading" ? "live" : "demo";
    this.key = `exchange-${book}-${market}`;
    this.store = new Store(root, this.key);
    try {
      const loaded = this.store.load();
      this.state = loaded?.snapshot ?? initialState(this.key);
      validateState(this.state, this.key, this.market);
      this.revision = loaded?.revision ?? this.store.save(this.state, 0, { type: "initialize", market });
      if (this.state.pending) this.transition("waiting", "order-pending");
      else if (this.state.fundingReview) this.transition("waiting", "funding-pending");
    } catch (error) {
      this.store.close();
      throw error;
    }
  }

  emit(type, details = {}) {
    try { this.log(type, { environment: this.environment, market: this.market, ...details }); }
    catch { /* A diagnostics destination is independent from persisted trade state. */ }
  }

  commit(state, type) {
    if (this.fatal) throw this.fatal;
    try {
      validateState(state, this.key, this.market);
      this.revision = this.store.save(state, this.revision, { type, market: this.market });
      this.state = state;
    } catch {
      this.fatal = Object.assign(new Error("Nie zapisano stanu automatu Bybit. Sprawdź zapis i konto przed restartem."),
        { code: "STORAGE_ERROR", fatal: true });
      this.stopActivity();
      this.transition("error", "storage-error");
      throw this.fatal;
    }
  }

  transition(status, reasonCode) {
    this.status = status;
    this.reasonCode = reasonCode;
  }

  daily() {
    const uid = this.auth?.uid ?? this.state.position?.uid ?? this.state.pending?.uid ?? this.state.orders[0]?.uid;
    return this.state.days[dayKey(this.now(), uid)] ?? { net: 0, locked: false };
  }

  poloqSelected() { return this.strategySelection()?.includes("poloq") === true; }

  allowsLivePoloq() { return this.running && this.poloqArmed && this.poloqSelected(); }

  snapshot() {
    const { config, pending, orders, position, fundingReview } = this.state;
    const { net, locked } = this.daily();
    const mark = this.mark;
    const openPnl = position && liveQuote(mark, position.symbol, this.now()) && mark.time >= position.openedAt
      ? unrealized(position, mark, this.market) : null;
    const performance = exchangePerformance(this.state, this.market, openPnl);
    const scalpMinutes = this.scalpMinutes ?? position?.scalpMinutes ?? pending?.scalpMinutes ?? null;
    const viewPosition = position ? { symbol: position.symbol, side: position.side, qty: position.qty,
      ...(position.positionIdx === undefined ? {} : { positionIdx: position.positionIdx }),
      ...protectionView(position),
      maxHoldMinutes: position.scalpMinutes ?? holdMinutes(position), holdDeadline: exitAt(position),
      entryPrice: position.entryPrice, openedAt: position.openedAt, unrealizedPnl: openPnl } : null;
    return structuredClone({ environment: this.environment, market: this.market,
      config: config ? { maxHoldMinutes: DEFAULT_HOLD_MINUTES, ...config } : null,
      running: this.running, protecting: this.protecting, closing: this.closeRequested, status: this.status, reasonCode: this.reasonCode, message: STATUS_TEXT[this.reasonCode],
      scalpDemo: scalpMinutes !== null, scalpMinutes,
      poloqSelected: this.poloqSelected(), poloqArmed: this.poloqArmed,
      account: this.account, performance, position: viewPosition, pending: orderView(pending), orders: orders.slice(0, 100).map(orderView),
      netToday: net, day: new Date(dayAt(this.now())).toISOString().slice(0, 10), dayLocked: locked,
      fundingPending: Boolean(fundingReview), lastScan: this.lastScan, lastReadFailure: this.lastReadFailure });
  }

  configure(config) {
    if (!validConfig(config, this.market)) throw commandError("Sprawdź wartości limitów i minimalny krok ustawień.");
    if (this.running || this.closeRequested || this.protecting) throw commandError("Zakończ ochronę otwartej pozycji przed zmianą limitów.");
    const nextConfig = { ...config };
    if (nextConfig.maxHoldMinutes === DEFAULT_HOLD_MINUTES) delete nextConfig.maxHoldMinutes;
    this.commit({ ...this.state, config: nextConfig }, "exchange-config");
    return this.snapshot();
  }

  start(confirmed, poloqConfirmed = false, scalpMinutes = null) {
    if (this.fatal) throw this.fatal;
    if (confirmed !== true || !this.state.config) throw commandError("Zapisz limity i potwierdź uruchomienie automatu.");
    if (this.closeRequested) throw commandError("Zaczekaj na zakończenie zamykania pozycji.");
    if (scalpMinutes !== null && (this.environment !== "demo-trading" || !validScalpMinutes(scalpMinutes))) {
      throw commandError("Scalping wymaga konta Bybit Demo i wyboru czasu pozycji od 1 do 2880 minut z listy.");
    }
    const trackedHorizon = this.state.position?.scalpMinutes ?? this.state.pending?.scalpMinutes ?? null;
    if (this.running && this.scalpMinutes !== scalpMinutes || this.protecting && trackedHorizon !== scalpMinutes
      || (this.state.position || this.state.pending) && trackedHorizon !== scalpMinutes) {
      throw commandError("Najpierw wstrzymaj bieżący automat i rozlicz jego pozycję lub zlecenie.");
    }
    if (poloqConfirmed === true && (this.environment !== "live-trading" || !this.poloqSelected())) {
      throw commandError("Wybierz Poloq strategy w ustawieniach tego rynku Live przed jej potwierdzeniem.");
    }
    if (!this.running) {
      this.protecting = false;
      this.running = true;
      this.scalpMinutes = scalpMinutes;
      this.poloqArmed = poloqConfirmed === true;
      this.auth = this.account = this.runUid = null;
      this.nextAt = this.nextScanAt = 0;
      this.transition("checking", "checking");
      this.emit("engine-start", { running: true });
    }
    return this.snapshot();
  }

  stop() {
    if (this.closed || this.fatal) return this.snapshot();
    const protecting = (this.running || this.protecting)
      && Boolean(this.state.position || this.state.pending?.kind === "open");
    this.stopActivity({ protecting, finishSubmission: true });
    return this.snapshot();
  }

  stopActivity({ protecting = false, finishSubmission = false } = {}) {
    const wasActive = this.running || this.closeRequested || (this.protecting && !protecting);
    this.running = this.closeRequested = this.readRequested = false;
    this.poloqArmed = false;
    this.scalpMinutes = null;
    this.scanner.poloqFlow?.unwatch?.(this.market);
    this.scalpScanner?.stop();
    this.protecting = protecting;
    this.auth = this.runUid = null;
    if (!protecting) this.mark = null;
    // Keep the response to a journaled POST when pausing. The book serializes jobs,
    // and the POST has its own request timeout and is reconciled by its original ID.
    if (!finishSubmission || !this.submitting) this.controller?.abort();
    this.nextAt = 0;
    this.transition(protecting ? "protecting" : "stopped", protecting ? "protection-active" : "stopped");
    if (wasActive) this.emit("engine-stop", { running: false, protecting });
  }

  refresh() {
    if (this.fatal) throw this.fatal;
    this.readRequested = true;
    this.nextAt = 0;
    if (!this.job) this.transition("checking", "checking");
    return this.snapshot();
  }

  requestClose(confirmed) {
    if (this.fatal) throw this.fatal;
    if (confirmed !== true || !this.state.position || this.state.pending) {
      throw commandError("Potwierdź zamknięcie rozliczonej, otwartej pozycji automatu.");
    }
    this.stopActivity({ protecting: this.running || this.protecting });
    this.closeRequested = true;
    this.transition("checking", "close-requested");
    return this.snapshot();
  }

  close() {
    if (this.closed) return;
    this.stopActivity();
    this.closed = true;
    this.store.close();
  }

  tick() {
    if (this.fatal) throw this.fatal;
    if (this.closed || this.monotonicNow() < this.nextAt || this.job) return this.job;
    if (!(this.running || this.protecting || this.closeRequested || this.readRequested || this.state.pending || this.state.fundingReview)) return null;
    const refresh = this.readRequested;
    this.readRequested = false;
    const controller = this.controller = new AbortController();
    this.nextAt = this.monotonicNow() + POLL_MS;
    this.job = this.process(controller.signal, refresh).catch(error => {
      if (error.fatal) this.fatal = error;
      else if (!controller.signal.aborted) this.handleIssue(error);
    }).finally(() => {
      this.job = this.controller = null;
    });
    return this.job;
  }

  handleIssue(error) {
    const { code } = error;
    this.lastReadFailure = diagnosticReadFailure(error);
    const blocked = new Set(["no-key", "account-mismatch", "key-error", "credentials-error"]);
    let reason = "exchange-error";
    if (code === "BYBIT_RATE_LIMITED") reason = "rate-limit";
    else if (code === "BYBIT_TIME_SYNC") reason = "clock-sync";
    else if (code === "quote-stale" || code === "order-mismatch") reason = code;
    else if (blocked.has(code)) reason = code;
    else if (/^(?:LIVE|DEMO)_(?:AUTH|KEY_ENVIRONMENT)$/.test(code) || /TRADE_PERMISSION_REQUIRED/.test(code)) reason = "key-error";
    else if (/CREDENTIALS_/.test(code)) reason = "credentials-error";
    if (blocked.has(reason)) {
      this.stopActivity();
      this.account = { connected: false, checkedAt: this.now() };
    }
    if (reason !== "quote-stale") this.nextAt = this.monotonicNow() + RETRY_MS;
    this.transition(blocked.has(reason) ? "error" : "waiting", reason);
    const failure = this.lastReadFailure;
    this.emit("operation-error", { operation: "tick", errorCode: failure?.code ?? code,
      readStage: failure?.readStage, ...(failure?.clockDetail ? { clockDetail: failure.clockDetail } : {}), exchangeCode: failure?.exchangeCode });
  }

  async authorize(client, signal, refresh) {
    if (!refresh && this.auth && this.monotonicNow() < this.auth.expires) return this.auth;
    const credentials = await this.readCredentials(this.environment, { signal });
    signal.throwIfAborted();
    if (!credentials) throw issue("no-key");
    const identity = await client.tradingIdentity(this.environment, this.market, credentials, { signal });
    signal.throwIfAborted();
    if (!match(identity?.uid, UID)) throw issue("key-error");
    const uid = identity.uid;
    const owner = this.state.pending?.uid ?? this.state.position?.uid ?? this.state.fundingReview?.uid ?? this.runUid;
    if (owner && owner !== uid) throw issue("account-mismatch");
    if (this.running) this.runUid = uid;
    this.account = { connected: true, checkedAt: this.now() };
    this.auth = { uid, credentials, expires: this.monotonicNow() + AUTH_MS };
    return this.auth;
  }

  async process(signal, refresh) {
    const client = this.bybit();
    const auth = await this.authorize(client, signal, refresh);
    signal.throwIfAborted();
    if (this.state.pending) return this.reconcile(client, auth, signal);
    if (this.state.fundingReview) return this.reviewFunding(client, auth, signal);
    if (this.state.position) return this.monitorPosition(client, auth, signal);
    this.closeRequested = false;
    this.protecting = false;
    if (refresh) return this.readReadiness(client, auth, signal);
    if (!this.running) return this.transition("stopped", "connected");
    if (this.lockLoss(0)) {
      this.transition("day-limit", "day-limit");
      return;
    }
    if (this.monotonicNow() >= this.nextScanAt) await this.scanEntries(client, auth, signal);
  }

  async readReadiness(client, auth, signal) {
    const symbol = READINESS_SYMBOL;
    const [, account, quote] = await Promise.all([
      client.tradingInstrument(this.market, symbol, { signal }),
      client.tradingAccount(this.environment, this.market, auth.credentials, symbol, { signal }),
      client.tradingQuote(this.market, symbol, { signal })
    ]);
    signal.throwIfAborted();
    if (!liveQuote(quote, symbol, this.now())) throw Object.assign(issue("BYBIT_INVALID_RESPONSE"), { readStage: "quote" });
    this.lastReadFailure = null;
    if (this.market === "futures") {
      const reason = account.positionMode === "hedge" && !hedgeSlots(account) ? "futures-hedge-mode" : !marketModeOK(account, null, this.state.config?.leverage ?? 1) ? "futures-mode" : null;
      if (reason) {
        this.emit("state-transition", { status: "waiting", reasonCode: reason, symbol });
        return this.transition("waiting", reason);
      }
    }
    return this.transition(this.running ? "running" : "stopped", "entry-read-ready");
  }

  lockLoss(openPnl) {
    const { net, locked } = this.daily();
    if (locked || net + Math.min(openPnl, 0) > -this.state.config.dailyLossLimit) return locked;
    this.commit({ ...this.state, days: addDay(this.state.days, this.now(), this.auth.uid, 0, true) }, "exchange-loss-limit");
    this.emit("risk-stop", { reasonCode: "risk-limit" });
    return true;
  }

  async scanEntries(client, auth, signal) {
    const scalp = this.environment === "demo-trading" && validScalpMinutes(this.scalpMinutes);
    this.nextScanAt = this.monotonicNow() + (scalp ? DEMO_SCALP_SCAN_MS : SCAN_MS);
    this.transition("running", scalp ? "scalp-scanning" : "scanning");
    const scan = await (scalp ? this.scalpScanner : this.scanner).scan({ signal, config: this.state.config });
    signal.throwIfAborted();
    if (!this.running) return;
    if (scan.errorCode === "BYBIT_RATE_LIMITED") throw issue(scan.errorCode);
    const choices = scan.candidates.slice(0, MAX_CANDIDATE_CHECKS);
    this.lastScan = { time: scan.time, checked: scan.checked, candidate: null, reason: scan.reason,
      errorCode: scan.errorCode ?? null, reviewed: Array.isArray(scan.reviewed) ? scan.reviewed.slice(0, 48) : [] };
    if (scan.errorCode) this.emit("scan-error", { errorCode: scan.errorCode, reasonCode: "scan-unavailable" });
    else this.emit("scan-complete", { time: scan.time, analyzed: scan.checked, eligible: scan.candidates.length, complete: true,
      candidates: this.lastScan.reviewed.map(({ symbol, side, score, costPct, eligible, reason }) => ({
        symbol, side, netPct: score, costPct, eligible, reason
      })) });
    if (!choices.length) return this.transition("waiting", "no-signal");
    for (const candidate of choices) {
      this.lastScan.candidate = { symbol: candidate.symbol, side: candidate.side, score: candidate.score,
        ...(typeof candidate.strategy === "string" ? { strategy: candidate.strategy } : {}) };
      const reason = await this.checkEntry(client, auth, signal, candidate, scan.time);
      signal.throwIfAborted();
      const rejectionCode = reason === "order-rejected" ? this.state.orders[0]?.exchangeCode : null;
      const detail = reason ? reasonText(reason, reason) + (Number.isInteger(rejectionCode) ? " Bybit " + rejectionCode : "") : null;
      this.poloqFlow?.recordEntry?.(this.environment, this.market, candidate.symbol, candidate.side,
        this.now(), reason ? "blocked" : this.state.pending ? "sent" : "accepted",
        reason ? detail : this.state.pending ? "Zlecenie wysłano do sprawdzenia przez Bybit." : "Sygnał przeszedł ocenę. Sprawdź historię zleceń.");
      if (!reason) {
        const row = this.lastScan.reviewed.find(item => item.symbol === candidate.symbol && item.side === candidate.side);
        if (row) row.reason = this.state.pending ? "Zlecenie wysłano do sprawdzenia przez Bybit." : "Sygnał przeszedł ocenę, sprawdź historię zleceń.";
        return;
      }
      this.lastScan.reason = detail;
      const row = this.lastScan.reviewed.find(item => item.symbol === candidate.symbol && item.side === candidate.side);
      if (row) { row.eligible = false; row.reason = detail; }
      if (reason === "order-rejected") return;
      this.transition("waiting", reason);
      if (reason === "futures-hedge-mode" || reason === "futures-mode") {
        this.emit("state-transition", { status: "waiting", reasonCode: reason, symbol: candidate.symbol });
      }
    }
  }

  async checkEntry(client, auth, signal, candidate, time) {
    const scalp = candidate.strategy === "scalp-demo";
    if (scalp && (this.environment !== "demo-trading" || !validScalpMinutes(this.scalpMinutes))) return "scalp-flow-stale";
    if (this.environment === "live-trading" && candidate.strategy === "poloq" && !this.allowsLivePoloq()) {
      return "poloq-observation-only";
    }
    if (!this.running || !freshMarketTime(time, this.now())
        || !match(candidate.symbol, SYMBOL) || !["long", "short"].includes(candidate.side)
        || (this.market === "spot" && candidate.side !== "long")) return "quote-stale";
    const bar = Math.floor(time / BAR_MS) * BAR_MS;
    const prior = this.state.attempts;
    if (prior?.bar > bar || (prior?.bar === bar && prior.symbols.includes(candidate.symbol))) return "entry-used";
    const { symbol, side } = candidate;
    let [rules, account] = await Promise.all([
      client.tradingInstrument(this.market, symbol, { signal }),
      client.tradingAccount(this.environment, this.market, auth.credentials, symbol, { signal })
    ]);
    signal.throwIfAborted();
    this.lastReadFailure = null;
    if (this.market === "futures" && account.positionMode === "hedge" && !hedgeSlots(account)) return "futures-hedge-mode";
    if (account.hasOpenOrders !== false || (this.market === "spot"
      ? !onlyTrackedSpotResidual(account, this.state.orders, auth.uid, symbol)
      : !futuresSlots(account)?.every(p => p.qty === 0))) return "account-busy";
    if (this.market === "futures") {
      const leverage = this.state.config.leverage ?? 1;
      if (!marketModeOK(account, null, null)) return "futures-mode";
      if (leverage > 1) {
        const risk = await client.linearRiskSpec(symbol, this.state.config.orderLimit, { signal });
        signal.throwIfAborted();
        if (!this.running || !freshMarketTime(time, this.now()) || !freshMarketTime(risk.time, this.now()) || risk.symbol !== symbol ||
            leverage < risk.minLeverage || leverage > risk.maxLeverage ||
            Math.abs((leverage - risk.minLeverage) / risk.leverageStep - Math.round((leverage - risk.minLeverage) / risk.leverageStep)) > 1e-8 ||
            100 / leverage - risk.maintenanceMarginPct <= this.state.config.stopLossPct + 2 * this.state.config.slippageBps / 100 + 0.4) return "futures-mode";
        if (!marketModeOK(account, null, leverage)) {
          if (account.hasOpenOrders !== false || !futuresSlots(account)?.every(p => p.qty === 0)) return "account-busy";
          await client.tradingLeverage(this.environment, auth.credentials, symbol, leverage, { signal });
          signal.throwIfAborted();
          account = await client.tradingAccount(this.environment, this.market, auth.credentials, symbol, { signal });
          signal.throwIfAborted();
          if (account.hasOpenOrders !== false || !futuresSlots(account)?.every(p => p.qty === 0)) return "account-busy";
        }
      }
      if (!marketModeOK(account, side, leverage)) return "futures-mode";
    }
    const quote = await client.tradingQuote(this.market, symbol, { signal });
    signal.throwIfAborted();
    if (!liveQuote(quote, symbol, this.now()) || !this.running || Math.floor(quote.time / BAR_MS) * BAR_MS !== bar) return "quote-stale";
    if (this.market === "futures" && (!timestamp(quote.nextFundingAt) || quote.nextFundingAt - this.now() <= FUNDING_BUFFER)) {
      return "funding-close";
    }
    const long = side === "long";
    const reference = long ? candidate.ask : candidate.bid;
    const current = long ? quote.ask : quote.bid;
    const { config } = this.state;
    const drift = Math.abs(current / reference - 1);
    const edge = Math.min(candidate.score, (scalp ? SCALP_TARGET_PCT : config.trailActivationPct) - candidate.costPct)
      - 100 * drift - config.slippageBps / 50;
    if (!positive(reference) || !positive(edge) || drift > MAX_DRIFT) return "no-edge";
    if (!positive(account.availableQuote)) return "order-minimum";
    const cap = entryCapacity(this.market, config, account.availableQuote, this.daily().net, side);
    const ticket = buildTicket(rules, quote, expectedSide("open", side), { cap, slippageBps: config.slippageBps });
    if (!ticket) return "order-minimum";
    if (this.market === "spot" && spotBelowMinimum(rules, Number(ticket.qty) * (1 - COST_BUFFER.spot),
      quote.bid * (1 - config.stopLossPct / 100 - config.slippageBps / 10_000))) return "order-minimum";
    const attempts = { bar, symbols: [...(prior?.bar === bar ? prior.symbols : []), symbol] };
    this.lastScan.reason = null;
    const blocked = await this.submit(client, auth, signal, { kind: "open", direction: side, symbol, base: rules.base, ticket,
      ...(this.market === "futures" && account.positionMode === "hedge" ? { positionIdx: side === "long" ? 1 : 2 } : {}),
      balanceBefore: this.market === "spot" ? marketBalance(account) : 0, fundingDue: this.market === "futures" ? quote.nextFundingAt : null,
      reason: "signal", attempts, strategy: candidate.strategy, quote, signalTime: time });
    return blocked ?? null;
  }

  async monitorPosition(client, auth, signal) {
    let position = this.state.position;
    const { symbol, side } = position;
    const [quote, account] = await Promise.all([
      client.tradingQuote(this.market, symbol, { signal }),
      client.tradingAccount(this.environment, this.market, auth.credentials, symbol, { signal })
    ]);
    signal.throwIfAborted();
    if (!liveQuote(quote, symbol, this.now()) || quote.time < position.protection.updatedAt) throw issue("quote-stale");
    if (!hasMatchingPosition(this.market, account, position)) {
      this.mark = null;
      return this.transition("waiting", "position-mismatch");
    }
    this.mark = quote;
    if (!this.running && !this.closeRequested && !this.protecting) return this.transition("stopped", "connected");
    const protection = (this.running || this.protecting) && !position.exitReason ? advanceProtection(position.protection, side, quote) : position.protection;
    const trailingExit = protection.trailingTakeProfitPct ? "trailing-take-profit" : "trailing-stop";
    const fundingDue = position.fundingDue !== null && timestamp(quote.nextFundingAt)
      ? Math.min(position.fundingDue, quote.nextFundingAt) : position.fundingDue;
    if (protection !== position.protection || fundingDue !== position.fundingDue) {
      const tightened = protection.stopPrice !== position.protection.stopPrice;
      position = { ...position, protection, fundingDue };
      this.commit({ ...this.state, position }, tightened ? "exchange-trail-advance" : "exchange-position-mark");
      if (tightened) this.emit("state-transition", { reasonCode: trailingExit, symbol, stopPrice: protection.stopPrice });
    }
    const { config } = this.state;
    const net = unrealized(position, quote, this.market);
    const dailyHit = (this.running || this.protecting) && this.lockLoss(net);
    const exposure = position.qty * Math.max(quote.ask, quote.mark);
    let reason = position.exitReason;
    if (this.closeRequested) reason = "manual";
    else if (!reason) {
      if (dailyHit) reason = "daily-loss";
      else if (exposure > config.exposureLimit) reason = "exposure";
      else if (stopTriggered(protection, side, quote)) reason = protection.trailActive ? trailingExit : "stop-loss";
      else if (fundingDue !== null && this.now() >= fundingDue - FUNDING_BUFFER) reason = "funding";
      else if (position.scalpMinutes && !protection.trailingTakeProfitPct && (side === "long" ? quote.bid / position.entryPrice - 1
        : 1 - quote.ask / position.entryPrice) * 100 >= SCALP_TARGET_PCT) reason = "scalp-target";
      else if (this.now() >= exitAt(position)) reason = "time-limit";
      if (reason) {
        position = { ...position, exitReason: reason };
        this.commit({ ...this.state, position }, "exchange-protective-exit");
      }
    }
    const status = !protection.trailActive ? "position-open"
      : protection.trailingTakeProfitPct ? "trailing-take-profit-active" : "trailing-active";
    if (!reason && this.market === "futures") return this.transition(this.running ? "running" : "protecting", status);
    const rules = await client.tradingInstrument(this.market, symbol, { signal });
    signal.throwIfAborted();
    if (!liveQuote(quote, symbol, this.now())) throw issue("quote-stale");
    if (this.market === "spot" && spotBelowMinimum(rules, position.qty, quote.bid)) {
      const next = retainSpotDust(this.state, this.now());
      if (!next) throw issue("exchange-error");
      this.commit(next, "exchange-spot-dust");
      this.closeRequested = false;
      this.protecting = false;
      return this.transition(this.running ? "waiting" : "stopped", "spot-dust");
    }
    if (!reason) return this.transition(this.running ? "running" : "protecting", status);
    const ticket = buildTicket(rules, quote, expectedSide("close", side), { ownedQty: position.qty,
      slippageBps: config.slippageBps, reduceOnly: this.market === "futures" });
    if (!ticket) return this.transition("waiting", "order-minimum");
    await this.submit(client, auth, signal, { kind: "close", direction: side, symbol, base: rules.base, ticket,
      ...(position.positionIdx === undefined ? {} : { positionIdx: position.positionIdx }),
      balanceBefore: position.balanceBefore, fundingDue: position.fundingDue, reason });
  }

  async submit(client, auth, signal, intent) {
    signal.throwIfAborted();
    if (!this.running && !(intent.kind === "close" && (this.closeRequested || this.protecting))) return;
    const { kind, direction, symbol, base, reason, ticket, balanceBefore, fundingDue, attempts } = intent;
    if (kind === "open" && intent.strategy === "poloq") {
      if (this.environment === "live-trading" && !this.allowsLivePoloq()) return "poloq-observation-only";
      if (this.poloqFlow?.isFresh?.(this.market, symbol, direction, this.now()) !== true) return "poloq-flow-stale";
    }
    const scalpMinutes = kind === "open" && intent.strategy === "scalp-demo" ? this.scalpMinutes
      : kind === "close" ? this.state.position?.scalpMinutes ?? null : null;
    if (kind === "open" && intent.strategy === "scalp-demo") {
      if (this.environment !== "demo-trading" || !validScalpMinutes(scalpMinutes) || !this.running) return "scalp-flow-stale";
      const current = await this.scalpScanner.assess(client, symbol, Number(ticket.qty) * Number(ticket.price), signal);
      signal.throwIfAborted();
      const quote = intent.quote, entry = direction === "long" ? current.book?.ask : current.book?.bid;
      const reference = direction === "long" ? quote.ask : quote.bid;
      const cost = (current.book?.spreadPct ?? Infinity) + COST_BUFFER[this.market] * 200 + this.state.config.slippageBps / 50;
      if (!this.running || this.scalpMinutes !== scalpMinutes || !liveQuote(quote, symbol, this.now())
          || current.reason || current.side !== direction || !(cost + 100 * Math.abs(entry / reference - 1) < SCALP_TARGET_PCT)
          || (direction === "long" ? entry > Number(ticket.price) : entry < Number(ticket.price))) return "scalp-flow-stale";
    }
    const sentAt = this.now();
    if (kind === "open") {
      if (!freshMarketTime(intent.signalTime, sentAt) || !liveQuote(intent.quote, symbol, sentAt)
          || Math.floor(sentAt / BAR_MS) * BAR_MS !== attempts.bar) return "quote-stale";
      if (this.market === "futures" && fundingDue - sentAt <= FUNDING_BUFFER) return "funding-close";
    }
    const previousAttempts = this.state.attempts;
    const linkId = "px" + randomBytes(16).toString("hex");
    const pending = { uid: auth.uid, kind, direction, side: expectedSide(kind, direction), symbol, base,
      ...ticket, linkId, orderId: null, status: "sending", reason, balanceBefore, fundingDue, time: sentAt,
      ...(intent.positionIdx === undefined ? {} : { positionIdx: intent.positionIdx }),
      config: kind === "open" ? this.state.config : null,
      ...(scalpMinutes === null ? {} : { scalpMinutes }) };
    this.commit({ ...this.state, pending, attempts: attempts ?? this.state.attempts }, "exchange-send-intent");
    this.transition("waiting", "order-pending");
    this.submitting = true;
    try {
      const result = await client.tradingSubmit(this.environment, this.market, auth.credentials,
        { symbol, side: pending.side, qty: pending.qty, price: pending.price, linkId, reduceOnly: this.market === "futures" && kind === "close",
          ...(pending.positionIdx === undefined ? {} : { positionIdx: pending.positionIdx }) },
        { signal });
      signal.throwIfAborted();
      if (!match(result?.orderId, ORDER_ID)) throw issue("order-unknown");
      this.commit({ ...this.state, pending: { ...pending, orderId: result.orderId, status: "acknowledged" } }, "exchange-ack");
    } catch (error) {
      if (signal.aborted || error.fatal) throw error;
      if (error.code === "BYBIT_TIME_SYNC") {
        // The adapter uses this code only before dispatch or on a definite timestamp rejection.
        this.commit({ ...this.state, pending: null, attempts: previousAttempts }, "exchange-time-rejected");
        throw error;
      }
      if (error.code === "BYBIT_ORDER_REJECTED" && Number.isSafeInteger(error.exchangeCode)) {
        const summary = { ...pending, status: "Rejected", filledQty: 0, feeUsdt: 0, netPnl: null, funding: 0, dustQty: 0,
          averagePrice: null, exchangeCode: error.exchangeCode, settledAt: this.now() };
        this.commit({ ...this.state, pending: null, orders: [summary, ...this.state.orders].slice(0, 300) }, "exchange-rejected");
        if (!this.state.position) this.protecting = false;
        const active = this.running || this.protecting || this.closeRequested;
        this.transition(active ? "waiting" : "stopped", "order-rejected");
        return "order-rejected";
      }
      this.commit({ ...this.state, pending: { ...pending, status: "unknown" } }, "exchange-unknown");
      this.transition("waiting", "order-unknown");
      if (error.code === "BYBIT_RATE_LIMITED") this.nextAt = this.monotonicNow() + RETRY_MS;
    } finally {
      this.submitting = false;
    }
  }

  async reconcile(client, auth, signal) {
    const order = this.state.pending;
    const expected = { side: order.side, qty: order.qty, price: order.price, orderId: order.orderId,
      ...(order.positionIdx === undefined ? {} : { positionIdx: order.positionIdx }),
      reduceOnly: this.market === "futures" && order.kind === "close" };
    let result;
    try {
      result = await client.tradingFind(this.environment, this.market, auth.credentials,
        { symbol: order.symbol, linkId: order.linkId, time: order.time, expected }, { signal });
    } catch (error) {
      if (error.code === "BYBIT_INVALID_RESPONSE") throw issue("order-mismatch");
      throw error;
    }
    signal.throwIfAborted();
    const qty = Number(order.qty);
    const filled = result?.filledQty;
    const trustworthy = result && match(result.orderId, ORDER_ID) && (!order.orderId || result.orderId === order.orderId)
      && nonnegative(filled) && filled <= qty && filled >= (order.filledQty ?? 0)
      && (!order.terminalStatus || (result.status === order.terminalStatus && filled === order.filledQty))
      && (order.status !== "PartiallyFilled" || filled > 0)
      && (!["New", "Rejected", "Deactivated"].includes(result.status) || filled === 0)
      && (!["PartiallyFilled", "PartiallyFilledCanceled"].includes(result.status) || (filled > 0 && filled < qty))
      && (result.status !== "Filled" || filled === qty);
    if (!trustworthy) return this.transition("waiting", result ? "order-mismatch" : "order-unknown");
    if (!TERMINAL.has(result.status)) {
      if (!["New", "PartiallyFilled"].includes(result.status)) return this.transition("waiting", "order-unknown");
      if (order.orderId !== result.orderId || order.status !== result.status || order.filledQty !== filled) {
        this.commit({ ...this.state, pending: { ...order, orderId: result.orderId, status: result.status, filledQty: filled } }, "exchange-open-order");
      }
      return this.transition("waiting", "order-pending");
    }
    if (result.fills === null) {
      if (order.status !== "awaiting-fills") this.commit({ ...this.state, pending: { ...order, orderId: result.orderId,
        status: "awaiting-fills", terminalStatus: result.status, filledQty: filled } }, "exchange-awaiting-fills");
      return this.transition("waiting", "order-pending");
    }
    const next = settleOrder(this.state, result, this.now());
    if (!next) return this.transition("waiting", "order-pending");
    this.commit(next, "exchange-settled");
    this.mark = null;
    if (!next.position) this.protecting = false;
    const summary = next.orders[0];
    this.emit("operation-complete", { operation: "exchangeSettle", status: "ready", symbol: order.symbol });
    if (this.closeRequested && !next.position) {
      this.closeRequested = false;
      this.transition("stopped", "manual-closed");
    } else if (!next.position && this.running && this.lockLoss(0)) this.transition("day-limit", "day-limit");
    else this.transition(this.running ? "running" : this.protecting ? "protecting" : "stopped", summary.status === "Rejected" ? "order-rejected" : "order-settled");
  }

  async reviewFunding(client, auth, signal) {
    const { symbol, startTime, endTime, readyAt } = this.state.fundingReview;
    this.transition("waiting", "funding-pending");
    if (this.now() < readyAt) return;
    const entries = [];
    for (let start = startTime; start <= endTime; start += FUNDING_WINDOW_MS + 1) {
      const result = await client.tradingFunding(this.environment, auth.credentials,
        { symbol, startTime: start, endTime: Math.min(endTime, start + FUNDING_WINDOW_MS) }, { signal });
      signal.throwIfAborted();
      entries.push(...result);
    }
    const next = settleFunding(this.state, entries);
    if (!next) throw issue("exchange-error");
    this.commit(next, "exchange-funding");
    this.protecting = false;
    this.emit("funding", { symbol, fundingComplete: true });
    if (this.running && this.lockLoss(0)) this.transition("day-limit", "day-limit");
    else this.transition(this.running ? "running" : "stopped", "order-settled");
  }
}

const COMMAND_FIELDS = Object.freeze({
  exchangeSnapshot: ["market"], exchangeConfigure: ["market", "config"], exchangeRiskAdvice: ["market", "config"],
  exchangeStart: ["market", "confirmed"], scalpDemoStart: ["market", "horizonMinutes", "confirmed"],
  exchangeStop: ["market"], exchangeRefresh: ["market"], exchangeClose: ["market", "confirmed"], exchangeConnection: ["action"]
});
const EXCHANGE_COMMANDS = Object.keys(COMMAND_FIELDS);

class ExchangeTrading {
  constructor(root, dependencies) {
    const { manageCredentials, language } = dependencies;
    this.manageCredentials = manageCredentials;
    this.language = language;
    this.connectionChanges = new Map();
    this.books = new Map();
    try {
      for (const environment of EXCHANGE_PROFILES) {
        for (const market of EXCHANGE_MARKETS) {
          this.books.set(environment + market, new ExchangeBook(root, { ...dependencies, environment, market }));
        }
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  dispatch(command) {
    const { type, environment, market, action } = command;
    const hasPoloqConfirmation = type === "exchangeStart" && Object.hasOwn(command, "poloqConfirmed");
    if (!EXCHANGE_PROFILES.includes(environment) || !Object.hasOwn(COMMAND_FIELDS, type)
        || !fields(command, ["type", "environment", ...COMMAND_FIELDS[type],
          ...(hasPoloqConfirmation ? ["poloqConfirmed"] : [])])
        || (hasPoloqConfirmation && (environment !== "live-trading" || command.confirmed !== true
          || typeof command.poloqConfirmed !== "boolean"))) throw commandError("Nieprawidłowa operacja automatu Bybit.");
    if (type === "exchangeConnection") return this.connection(environment, action);
    const book = this.books.get(environment + market);
    if (!EXCHANGE_MARKETS.includes(market) || !book) throw commandError("Wybierz rynek Spot lub Futures.");
    if (["exchangeStart", "scalpDemoStart", "exchangeClose"].includes(type) && this.connectionChanges.has(environment)) {
      throw commandError("Zakończ zmianę klucza Bybit przed uruchomieniem automatu.");
    }
    switch (type) {
      case "exchangeSnapshot": return book.snapshot();
      case "exchangeRiskAdvice": {
        const advice = riskAdvice(market, command.config);
        if (!advice) throw commandError("Sprawdź wartości limitów i minimalny krok ustawień.");
        return { environment, market, ...advice,
          signalRules: { minNetPct: MIN_NET_PCT, minValidationTrades: MIN_VALIDATION_TRADES } };
      }
      case "exchangeConfigure": return book.configure(command.config);
      case "exchangeStart": return book.start(command.confirmed, hasPoloqConfirmation && command.poloqConfirmed);
      case "scalpDemoStart": {
        if (environment !== "demo-trading" || !validScalpMinutes(command.horizonMinutes)) throw commandError("Wybierz horyzont scalpingu Bybit Demo.");
        return book.start(command.confirmed, false, command.horizonMinutes);
      }
      case "exchangeStop": return book.stop();
      case "exchangeRefresh": return book.refresh();
      case "exchangeClose": return book.requestClose(command.confirmed);
    }
  }

  async changeConnection(environment, action, update) {
    if (this.connectionChanges.has(environment)) throw commandError("Okno ustawień jest już otwarte.");
    const target = EXCHANGE_MARKETS.map(market => this.books.get(environment + market));
    if (target.some(book => book.running || book.protecting || book.closeRequested)) throw commandError("Zakończ pracę i ochronę pozycji przed zmianą klucza Bybit.");
    if (action === "remove" && target.some(book => book.state.pending || book.state.position || book.state.fundingReview)) {
      throw commandError("Zlecenie lub pozycja czeka na rozliczenie. Zachowaj klucz do zakończenia odczytu.");
    }
    const controller = new AbortController();
    this.connectionChanges.set(environment, controller);
    try {
      return await update(controller.signal);
    } finally {
      this.connectionChanges.delete(environment);
      for (const book of target) {
        book.auth = book.account = null;
        book.nextAt = 0;
      }
    }
  }

  async connection(environment, action) {
    if (!["save", "remove", "status"].includes(action)) throw commandError("Nieprawidłowa operacja w ustawieniach klucza.");
    try {
      const language = this.language();
      if (action === "status") return await this.manageCredentials(environment, action, { language });
      return await this.changeConnection(environment, action, async signal => {
        const changed = await this.manageCredentials(environment, action, { signal, language });
        const status = await this.manageCredentials(environment, "status", { signal, language });
        return { ...changed, ...status };
      });
    } catch (error) {
      if (error.code === "VALIDATION_ERROR") throw error;
      throw commandError("Nie udało się otworzyć poświadczeń handlowych Windows.");
    }
  }

  tick() { for (const book of this.books.values()) book.tick(); }

  isActive(environment, market) {
    const book = this.books.get(environment + market);
    return book.running || book.protecting || book.closeRequested;
  }

  managesSpotDemo() {
    const book = this.books.get("demo-tradingspot");
    return Boolean(book.running || book.protecting || book.closeRequested || book.state.pending || book.state.position);
  }

  heartbeat() {
    for (const book of this.books.values()) {
      if (book.running || book.protecting || book.closeRequested || book.state.pending || book.state.position || book.state.fundingReview) {
        book.emit("heartbeat", { running: book.running, protecting: book.protecting, status: book.status, lastScanAt: book.lastScan?.time,
          scanned: book.lastScan?.checked, positions: Number(Boolean(book.state.position)),
          trades: book.state.orders.length });
      }
    }
  }

  close() {
    for (const controller of this.connectionChanges.values()) controller.abort();
    for (const book of this.books.values()) book.close();
  }
}

module.exports = { EXCHANGE_COMMANDS, ExchangeTrading, ExchangeBook };
