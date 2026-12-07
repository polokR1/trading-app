"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { version } = require("../package.json");
const { TRADING_READ_STAGES } = require("./bybit");

const MiB = 1024 * 1024;
const MAX_LINE_BYTES = 32 * 1024;
const MAX_CANDIDATES = 64;
const FILE_PATTERN = /^diagnostics-\d{4}-\d{2}-\d{2}-\d{6}\.jsonl$/;
const EVENTS = new Set(["session-start", "session-end", "engine-start", "engine-stop", "scan-complete",
  "quote-error", "scan-error", "signal-accepted", "trade-open", "trade-close", "daily-goal", "risk-stop", "state-transition",
  "heartbeat", "operation-error", "operation-complete", "worker-start", "worker-stop", "worker-error", "funding", "account-read",
  "renderer-error", "main-error"]);
const REASON_TEXT = Object.freeze({
  "Brak ciągłej historii aktualnych świec.": "history-unavailable",
  "Brak ciągłej historii aktualnych świec Futures.": "history-unavailable",
  "Spełnia warunki modelu.": "model-ready",
  "Spełnia warunki modelu Futures.": "model-ready",
  "Brak wystarczającej przewagi po kosztach.": "insufficient-edge",
  "Brak aktualnego odczytu komunikatów Bybit.": "news-unavailable",
  "Ostrzeżenie w komunikatach Bybit.": "news-warning",
  "Oczekuje na aktualną analizę.": "analysis-unavailable",
  "Oczekuje na aktualną analizę Futures.": "analysis-unavailable",
  "Koszty lub płynność zmieniły się po analizie.": "cost-or-liquidity-changed",
  "Aktualna cena nie spełnia warunków modelu.": "price-outside-model",
  "Poloq strategy: zbieranie pełnego 3-minutowego okna transakcji WebSocket.": "poloq-window-incomplete",
  "Poloq strategy: zbyt wiele transakcji w 3-minutowym oknie. Oczekiwanie na pełne dane.": "poloq-window-overflow",
  "Poloq strategy: brak świeżych wykonanych transakcji.": "poloq-no-fresh-trades",
  "Poloq strategy: zbyt mało transakcji lub wartości obrotu w oknie.": "poloq-low-flow",
  "Poloq strategy: uczę się skuteczności w tej porze tygodnia (minimum 30 historycznych pomiarów).": "poloq-insufficient-research",
  "Poloq strategy: brak wystarczających danych.": "poloq-insufficient-research",
  "Przypięty model nie jest dostępny dla tej pary lub stracił aktualność.": "poloq-model-unavailable",
  "Przypięty model nie kwalifikuje się do wejścia.": "poloq-model-unavailable",
  "Brak zgodnego kierunku lub danych do oceny modelu historycznego.": "poloq-model-unavailable",
  "Brak zwalidowanej grupy dla aktualnego dnia, godziny, kierunku i siły przepływu.": "poloq-model-unavailable",
  "Poloq strategy: brak dodatniego wyniku w późniejszym okresie badania.": "poloq-unprofitable-validation",
  "Poloq strategy: brak wystarczającej agresji kupujących.": "poloq-insufficient-aggression",
  "Poloq strategy: brak wystarczającej agresji sprzedających.": "poloq-insufficient-aggression",
  "Poloq strategy: błąd zapisu wyników badania; wejścia zablokowane.": "poloq-storage-error",
  "Poloq strategy: konfiguracja monitorowania niedostępna; wejścia zablokowane.": "poloq-storage-error",
  "Poloq strategy: nieprawidłowe dane lub koszt badania przekracza 5%.": "poloq-research-input",
  "Poloq strategy: sygnał wygasł lub strumień agresywnych transakcji został przerwany.": "poloq-flow-stale",
  "Poloq strategy: Live tylko do podglądu w tej sesji.": "poloq-observation-only",
  "Wstępnie dodatni wynik badania przepływu dla tej pory tygodnia.": "poloq-research-ready",
  "Wynik Poloq strategy potwierdzony na późniejszej próbie archiwalnej (badanie Paper/Demo).": "poloq-archive-ready",
  "Historyczna przewaga nie pokrywa bieżących kosztów.": "insufficient-edge",
  "Nieprawidłowy lub zbyt wysoki koszt finansowania Futures.": "funding-cost-unavailable",
  "Godzina lub dzień poza wybranym filtrem czasu.": "calendar-filter",
  "Brak sygnału strategii trend.": "trend-signal-missing",
  "Brak sygnału strategii breakout.": "breakout-signal-missing",
  "Za mało skutecznych prób historycznych dla trend.": "trend-validation-insufficient",
  "Za mało skutecznych prób historycznych dla breakout.": "breakout-validation-insufficient",
  "Sygnał strategii trend przeszedł historyczne sprawdzenie.": "trend-ready",
  "Sygnał strategii breakout przeszedł historyczne sprawdzenie.": "breakout-ready",
  "Model regresyjny nie spełnia warunków.": "model-validation-insufficient",
  "Sygnał modelu regresyjnego.": "model-ready",
  "Brak danych do obliczenia sygnału wybranej strategii.": "strategy-data-unavailable",
  "Stop loss": "stop-loss", "Take profit": "take-profit", "Kroczący take profit": "trailing-take-profit", "Limit czasu": "time-limit",
  "Limit obsunięcia": "drawdown", "Dzienny cel zysku": "daily-goal",
  "Likwidacja izolowana (symulacja)": "liquidation"
});
const REASONS = new Set([...Object.values(REASON_TEXT), "unknown", "stale-quote", "quote-unavailable",
  "scan-unavailable", "no-candidates", "no-eligible-candidates", "no-liquid-pairs", "no-analyzed-candidates",
  "positions-limit", "exposure-limit", "risk-budget", "already-positioned", "entry-bar-used", "waiting-for-quote",
  "waiting-for-scan", "missing-position-quote", "emergency", "manual", "storage-error", "daily-goal-start",
  "daily-goal-reached", "daily-goal-reset", "daily-goal-config", "risk-profile", "resume", "new-risk-session",
  "funding-unavailable", "funding-incomplete", "funding-payment", "liquidation", "liquidation-shortfall",
  "shutdown", "restart", "initialize", "daily-goal-migration", "valuation-peak", "buy", "sell", "risk-limit", "clock-sync",
  "daily-goal", "emergency-stop", "market-unavailable", "rate-limited", "trailing-stop", "futures-mode", "futures-hedge-mode"]);
const ERRORS = new Set(["UNEXPECTED_ERROR", "BYBIT_RATE_LIMITED", "BYBIT_INVALID_RESPONSE", "BYBIT_UNAVAILABLE",
  "BYBIT_TIME_SYNC",
  "MARKET_UNAVAILABLE", "VALIDATION_ERROR", "STORAGE_ERROR", "STORE_INVALID", "STORE_CONFLICT", "STORE_LOCKED",
  "ENVIRONMENT_BLOCKED", "HALTED", "QUOTE_REQUIRED", "QUOTE_WAIT", "ORDER_REJECTED", "ORDER_RULES",
  "ACCOUNT_MISMATCH", "DEMO_AUTH", "DEMO_KEY_ENVIRONMENT", "DEMO_READ_ONLY_REQUIRED", "DEMO_ORDER_REJECTED",
  "DEMO_TRADE_PERMISSION_REQUIRED", "DEMO_CREDENTIALS_MISSING", "DEMO_CREDENTIALS_INVALID", "DEMO_CREDENTIALS_UNAVAILABLE",
  "DEMO_TRADING_CREDENTIALS_MISSING", "DEMO_TRADING_CREDENTIALS_INVALID", "DEMO_TRADING_CREDENTIALS_UNAVAILABLE",
  "LIVE_AUTH", "LIVE_KEY_ENVIRONMENT", "LIVE_READ_ONLY_REQUIRED", "LIVE_CREDENTIALS_MISSING",
  "LIVE_CREDENTIALS_INVALID", "LIVE_CREDENTIALS_UNAVAILABLE", "WORKER_ERROR", "WORKER_EXIT", "WORKER_TIMEOUT",
  "FUTURES_DATA_STALE", "FUTURES_QUOTE_INVALID", "FUTURES_FUNDING_UNAVAILABLE", "FUTURES_FUNDING_INCOMPLETE",
  "FUTURES_FUNDING_GAP", "FUTURES_REQUEST_TIMEOUT", "BYBIT_TRADE_PERMISSION_REQUIRED"]);
const OPERATIONS = new Set(["autoStart", "autoStop", "autoConfigure", "autoFuturesStart", "autoFuturesStop",
  "autoFuturesConfigure", "start", "stop", "reset", "configure", "emergencyStop", "updateAppSettings",
  "updateSettings", "restart", "shutdown", "quote", "scan", "commit", "funding", "initialize", "tick",
  "futuresAutoStart", "futuresAutoStop", "futuresAutoConfigure", "futuresAutoNewRiskSession", "run", "open", "close", "step", "kill", "arm",
  "saveAppSettings", "manageConnection", "demoOrderConnection", "demoPlaceOrder", "demoCancelOrder", "demoResolveUnknown",
  "refreshAccount", "refreshDemo", "demoRefreshOrders", "saveModelSettings", "exchangeConfigure", "exchangeStart", "exchangeStop",
  "exchangeRefresh", "exchangeRiskAdvice", "exchangeClose", "exchangeConnection", "exchangeSettle",
  "strategy-memory", "poloq-history", "poloqModelImport", "poloqModelExport", "poloq-orderflow-open", "poloq-orderflow-save", "poloq-insights", "poloq-scalping", "market-intelligence", "intelligenceConfigure", "intelligenceRefresh", "intelligenceStudy"]);
const ENUMS = {
  environment: new Set(["paper-auto", "paper-futures", "paper", "paper-market", "bybit-demo", "live", "demo-trading", "live-trading"]),
  market: new Set(["spot", "futures"]), risk: new Set(["low", "medium", "high"]), side: new Set(["long", "short"]),
  status: new Set(["stopped", "waiting", "running", "protecting", "halted", "daily-goal", "day-limit", "checking", "starting", "ready", "error", "idle"]),
  previousStatus: new Set(["stopped", "waiting", "running", "halted", "daily-goal", "starting", "ready", "error", "idle"]),
  action: new Set(["pause", "observe"]), operation: OPERATIONS, reasonCode: REASONS, errorCode: ERRORS,
  strategy: new Set(["model", "poloq", "trend", "breakout", "scalp-demo"]),
  clockDetail: new Set(["unavailable", "invalid-time", "round-trip", "clock-jump", "offset"]),
  readStage: new Set(TRADING_READ_STAGES)
};
const TIMESTAMPS = new Set(["time", "lastQuoteAt", "lastScanAt", "startedAt", "endsAt", "reachedAt", "openedAt", "closedAt", "bar", "newsTime"]);
const COUNTS = new Set(["total", "filtered", "analyzed", "eligible", "positions", "trades", "count", "validationTrades",
  "revision", "rejected", "scanned", "symbols", "longs", "shorts", "settingsRevision", "heartbeatSeconds"]);
const NONNEGATIVE = new Set(["elapsedMs", "quoteAgeMs", "scanAgeMs", "entry", "exit", "qty", "fees", "cash", "equity",
  "openingEquity", "targetPct", "drawdownPct", "exposure", "liquidationShortfall", "leverage", "maintenanceMargin", "costPct", "stopPrice"]);
const SIGNED = new Set(["netPct", "validationNetPct", "pnl", "funding", "fundingAmount", "amount", "realized", "gain", "gainPct"]);
const BOOLEANS = new Set(["running", "protecting", "halted", "paused", "reached", "enabled", "eligible", "fundingComplete", "complete", "hasQuote", "hasScan"]);
const plain = value => value !== null && typeof value === "object"
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const boundedNumber = value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e14;
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 4_102_444_800_000;
const exchangeCode = value => Number.isSafeInteger(value) && value !== 0 && Math.abs(value) <= 2_147_483_647;

function diagnosticReason(value) {
  return typeof value === "string" && Object.hasOwn(REASON_TEXT, value) ? REASON_TEXT[value]
    : REASONS.has(value) ? value : "unknown";
}
function diagnosticErrorCode(value) {
  const code = typeof value === "string" ? value : value?.code;
  return ERRORS.has(code) ? code : "UNEXPECTED_ERROR";
}
function diagnosticReadFailure(error) {
  if (!ENUMS.readStage.has(error?.readStage)) return null;
  return { readStage: error.readStage, code: diagnosticErrorCode(error),
    ...(ENUMS.clockDetail.has(error.clockDetail) ? { clockDetail: error.clockDetail } : {}),
    exchangeCode: exchangeCode(error.exchangeCode) ? error.exchangeCode : null };
}

// No arbitrary strings, recursively copied objects, raw errors or numeric string coercion.
function sanitize(value, nested = false) {
  if (!plain(value)) return {};
  const out = {};
  for (const [key, allowed] of Object.entries(ENUMS)) if (allowed.has(value[key])) out[key] = value[key];
  if (out.readStage && exchangeCode(value.exchangeCode)) out.exchangeCode = value.exchangeCode;
  if (!out.reasonCode && Object.hasOwn(REASON_TEXT, value.reason)) out.reasonCode = REASON_TEXT[value.reason];
  if (typeof value.symbol === "string" && /^[A-Z0-9]{1,32}USDT(?:-\d{2}[A-Z]{3}\d{2})?$/.test(value.symbol)) out.symbol = value.symbol;
  for (const key of TIMESTAMPS) if (timestamp(value[key])) out[key] = value[key];
  for (const key of COUNTS) if (Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 1_000_000_000) out[key] = value[key];
  for (const key of NONNEGATIVE) if (boundedNumber(value[key]) && value[key] >= 0) out[key] = value[key];
  for (const key of SIGNED) if (boundedNumber(value[key])) out[key] = value[key];
  for (const key of BOOLEANS) if (typeof value[key] === "boolean") out[key] = value[key];
  if (!nested) {
    if (plain(value.trade)) out.trade = sanitize(value.trade, true);
    if (plain(value.counts)) {
      out.counts = {};
      for (const key of COUNTS) if (Number.isSafeInteger(value.counts[key]) && value.counts[key] >= 0
        && value.counts[key] <= 1_000_000_000) out.counts[key] = value.counts[key];
    }
    if (Array.isArray(value.candidates)) out.candidates = value.candidates.slice(0, MAX_CANDIDATES)
      .filter(plain).map(candidate => sanitize(candidate, true));
    if (Array.isArray(value.rejections)) out.rejections = value.rejections.slice(0, 32).filter(plain).map(item => ({
      reasonCode: diagnosticReason(item.reasonCode ?? item.reason),
      count: Number.isSafeInteger(item.count) && item.count >= 0 && item.count <= 1_000_000_000 ? item.count : 0
    }));
  }
  return out;
}

class DiagnosticLog {
  constructor(directory, { now = Date.now, maxBytes = 8 * MiB, maxFiles = 14, io = fs } = {}) {
    this.directory = path.resolve(directory);
    this.now = now;
    this.io = io;
    this.maxBytes = Number.isSafeInteger(maxBytes) ? Math.max(1024, Math.min(64 * MiB, maxBytes)) : 8 * MiB;
    this.maxFiles = Number.isSafeInteger(maxFiles) ? Math.max(1, Math.min(100, maxFiles)) : 14;
    this.sessionId = randomUUID();
    this.lastWriteAt = null;
    this.errorCode = null;
    this.available = false;
    this.closed = false;
    this.record("session-start");
  }

  filePath(name) {
    const target = path.resolve(this.directory, name);
    if (!FILE_PATTERN.test(name) || path.dirname(target) !== this.directory) throw Object.assign(new Error(), { code: "UNSAFE_PATH" });
    return target;
  }

  ownFiles() {
    return this.io.readdirSync(this.directory).filter(name => FILE_PATTERN.test(name)).filter(name => {
      try { return this.io.lstatSync(this.filePath(name)).isFile(); }
      catch (error) { if (error.code === "ENOENT") return false; throw error; }
    }).sort();
  }

  encode(type, details, time) {
    return JSON.stringify({ formatVersion: 1, time, type, sessionId: this.sessionId,
      ...(type === "session-start" ? { appVersion: version, nodeVersion: process.versions.node } : {}), details }) + "\n";
  }

  record(type, details = {}) {
    if (this.closed || !EVENTS.has(type)) return false;
    try {
      const time = this.now();
      if (!timestamp(time)) { this.available = false; this.errorCode = "INVALID_TIME"; return false; }
      const safe = sanitize(details);
      let line = this.encode(type, safe, time);
      // Preserve summary fields if an unusually large but valid candidate collection exceeds the line budget.
      while (Buffer.byteLength(line) > MAX_LINE_BYTES && safe.candidates?.length) {
        safe.candidates.pop();
        line = this.encode(type, safe, time);
      }
      if (Buffer.byteLength(line) > MAX_LINE_BYTES || Buffer.byteLength(line) + 320 > this.maxBytes) {
        this.available = false; this.errorCode = "LOG_EVENT_TOO_LARGE"; return false;
      }
      this.io.mkdirSync(this.directory, { recursive: true });
      if (!this.io.lstatSync(this.directory).isDirectory()) throw Object.assign(new Error(), { code: "UNSAFE_PATH" });
      const names = this.ownFiles();
      const date = new Date(time).toISOString().slice(0, 10);
      const today = names.filter(name => name.startsWith(`diagnostics-${date}-`));
      let name = today.at(-1);
      let size = name ? this.io.lstatSync(this.filePath(name)).size : 0;
      let create = false;
      if (!name || size + Buffer.byteLength(line) > this.maxBytes) {
        let index = name ? Number(name.slice(-12, -6)) + 1 : 1;
        do {
          if (index > 999999) throw Object.assign(new Error(), { code: "LOG_FULL" });
          name = `diagnostics-${date}-${String(index++).padStart(6, "0")}.jsonl`;
        } while (this.io.existsSync(this.filePath(name)));
        size = 0;
        create = true;
      }
      const target = this.filePath(name);
      if (this.io.existsSync(target) && !this.io.lstatSync(target).isFile()) throw Object.assign(new Error(), { code: "UNSAFE_PATH" });
      const header = size === 0 && type !== "session-start" ? this.encode("session-start", {}, time) : "";
      this.io.appendFileSync(target, header + line, { encoding: "utf8", mode: 0o600, flag: create ? "ax" : "a" });
      const retained = this.ownFiles();
      for (const old of retained.filter(item => item !== name).slice(0, Math.max(0, retained.length - this.maxFiles))) {
        this.io.unlinkSync(this.filePath(old));
      }
      this.available = true;
      this.lastWriteAt = time;
      this.errorCode = null;
      return true;
    } catch (error) {
      this.available = false;
      this.errorCode = ["EACCES", "EPERM"].includes(error?.code) ? "LOG_PERMISSION"
        : error?.code === "UNSAFE_PATH" ? "LOG_UNSAFE_PATH" : "LOG_WRITE_FAILED";
      return false;
    }
  }

  status() {
    return { available: this.available, directory: this.directory, lastWriteAt: this.lastWriteAt, errorCode: this.errorCode };
  }

  close() {
    if (this.closed) return;
    this.record("session-end");
    this.closed = true;
  }
}

module.exports = { DiagnosticLog, diagnosticReason, diagnosticErrorCode, diagnosticReadFailure };
