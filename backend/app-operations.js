"use strict";
const { RequestSlot } = require("./request-slot");
const { USDT_SYMBOL } = require("./bybit");
const { BYBIT_TIME_SYNC_MESSAGE } = require("./bybit-clock");
const { recent } = require("./auto-scan");
const { diagnosticErrorCode } = require("./diagnostic-log");

const ENVIRONMENTS = ["bybit-demo", "live"];
const COMMANDS = {
  appSettings: ["type"], saveAppSettings: ["type", "patch"],
  connectionStatus: ["type", "environment"], manageConnection: ["type", "environment", "action"],
  refreshAccount: ["type", "environment"], marketHistory: ["type", "symbol"]
};
const READ_ERRORS = {
  DEMO_AUTH: "Bybit odrzucił klucz. Sprawdź środowisko, uprawnienia oraz zegar Windows.",
  DEMO_KEY_ENVIRONMENT: "Klucz nie pasuje do Bybit Demo. Utwórz osobny klucz w Bybit → Demo Trading → API. Klucz Live nie działa w Demo.",
  DEMO_READ_ONLY_REQUIRED: "Wymagany jest klucz z uprawnieniami tylko do odczytu.",
  LIVE_AUTH: "Bybit odrzucił klucz Live. Sprawdź środowisko, uprawnienia oraz zegar Windows.",
  LIVE_KEY_ENVIRONMENT: "Bybit Live nie zaakceptował klucza. Sprawdź, czy klucz jest poprawny i pochodzi z właściwego środowiska Live oraz regionu konta.",
  LIVE_READ_ONLY_REQUIRED: "Podgląd rachunku wymaga klucza Live tylko do odczytu.",
  BYBIT_RATE_LIMITED: "Bybit ograniczył odczyty. Spróbuj ponownie za minutę.",
  BYBIT_TIME_SYNC: BYBIT_TIME_SYNC_MESSAGE,
  BYBIT_INVALID_RESPONSE: "Bybit zwrócił nieprawidłową odpowiedź.",
  LIVE_CREDENTIALS_INVALID: "Zapisany klucz Live lub sekret ma nieprawidłowy format.",
  LIVE_CREDENTIALS_UNAVAILABLE: "Nie można odczytać klucza z Menedżera poświadczeń Windows."
};
function validation(message = "Nieprawidłowa operacja ustawień lub połączenia.") {
  throw Object.assign(new Error(message), { code: "VALIDATION_ERROR" });
}
function validate(command) {
  const keys = COMMANDS[command?.type];
  if (!keys || !command || Array.isArray(command) || Reflect.ownKeys(command).length !== keys.length
      || !keys.every(key => Object.hasOwn(command, key))) validation();
  if (keys.includes("environment") && !ENVIRONMENTS.includes(command.environment)) validation();
  if (command.type === "manageConnection" && !["save", "remove"].includes(command.action)) validation();
  if (command.type === "marketHistory" && (typeof command.symbol !== "string" || !USDT_SYMBOL.test(command.symbol))) validation();
}

class AppOperations {
  constructor(service, { readAccountCredentials, manageCredentials }) {
    this.service = service;
    this.readCredentials = readAccountCredentials;
    this.manageCredentials = manageCredentials;
    this.managerSlots = Object.fromEntries(ENVIRONMENTS.map(environment => [environment, new RequestSlot()]));
    this.connections = Object.fromEntries(ENVIRONMENTS.map(environment => [environment, {
      environment, configured: null, reading: false, status: "idle", message: "Sprawdź zapisane połączenie API."
    }]));
    this.liveSlot = new RequestSlot();
    this.live = { status: "idle", message: "Podłącz klucz Live, aby pobrać prawdziwe saldo i pozycje.", account: null };
    this.historyCache = new Map();
    this.historyPending = new Map();
    this.closed = false;
  }
  accountView() {
    if (this.live.status === "ready" && !recent(this.live.account?.time, this.liveNow(), 30_000)) {
      return { ...this.live, status: "stale", message: "Dane rachunku wymagają odświeżenia." };
    }
    return this.live;
  }
  liveNow() {
    return this.service.getBybit().accountNow?.("live") ?? this.service.now();
  }
  connectionStatus(environment) {
    const slot = this.managerSlots[environment];
    const view = this.connections[environment];
    if (view.configured === null && !slot.busy) {
      slot.start(this.service.monotonicNow(), 10000, signal => this.manageCredentials(environment, "status", { signal }));
    }
    return { ...view, reading: slot.busy };
  }
  manage(environment, action) {
    const slot = this.managerSlots[environment];
    if (slot.busy) throw Object.assign(new Error("Poczekaj na zakończenie bieżącej operacji połączenia."), { code: "QUOTE_WAIT" });
    // Invalidate an in-flight account read before changing its credential.
    if (environment === "live") {
      this.liveSlot.cancel();
      this.live = { status: "idle", message: "Konfiguracja połączenia Live.", account: null };
    } else {
      this.service.demoSlot.cancel();
      this.service.demo = { status: "idle", message: "Konfiguracja połączenia Demo.", account: null };
    }
    slot.nextAt = 0;
    slot.start(this.service.monotonicNow(), 0, async signal => {
      const result = await this.manageCredentials(environment, action, {
        signal, language: this.service.appSettings.state.language
      });
      signal.throwIfAborted();
      const status = await this.manageCredentials(environment, "status", { signal });
      return { ...result, ...status };
    });
    this.connections[environment] = { ...this.connections[environment], reading: true, status: "editing",
      message: "Dokończ operację w bezpiecznym oknie Windows." };
    return { ...this.connections[environment] };
  }
  refreshLive() {
    if (this.managerSlots.live.busy) throw Object.assign(new Error("Najpierw zakończ konfigurację połączenia."), { code: "QUOTE_WAIT" });
    const started = this.liveSlot.start(this.service.monotonicNow(), 5000, async signal => {
      const credentials = await this.readCredentials("live", { signal });
      signal.throwIfAborted();
      if (!credentials) throw Object.assign(new Error(), { code: "LIVE_CREDENTIALS_MISSING" });
      return this.service.getBybit().liveAccount(credentials, { signal });
    });
    if (!started) throw Object.assign(new Error("Poczekaj na odpowiedź rachunku."), { code: "QUOTE_WAIT" });
    this.live = { status: "refreshing", message: "Pobieranie prawdziwego salda i pozycji Bybit Live…", account: null };
    return this.service.snapshot("live");
  }
  async marketHistory(symbol) {
    const cached = this.historyCache.get(symbol);
    const now = this.service.monotonicNow();
    if (cached && now < cached.until && recent(cached.snapshot.time, this.service.now(), 60000)) return cached.snapshot;
    if (this.historyPending.has(symbol)) return this.historyPending.get(symbol).promise;
    if (this.historyPending.size >= 2) throw Object.assign(new Error("Poczekaj na poprzedni odczyt wykresu."), { code: "QUOTE_WAIT" });
    const controller = new AbortController();
    const promise = (async () => {
      try {
        const result = await this.service.getBybit().spotCandles(symbol, { signal: controller.signal });
        controller.signal.throwIfAborted();
        if (this.closed || !recent(result.time, this.service.now(), 15000)) throw new Error();
        const snapshot = { symbol, ...result };
        this.historyCache.set(symbol, { until: this.service.monotonicNow() + 60000, snapshot });
        if (this.historyCache.size > 8) this.historyCache.delete(this.historyCache.keys().next().value);
        return snapshot;
      } catch (error) {
        throw Object.assign(new Error(READ_ERRORS[error?.code] ?? "Nie udało się pobrać wykresu. Sprawdź połączenie i spróbuj ponownie."),
          { code: error?.code === "BYBIT_RATE_LIMITED" ? "BYBIT_RATE_LIMITED" : "MARKET_UNAVAILABLE" });
      } finally { this.historyPending.delete(symbol); }
    })();
    this.historyPending.set(symbol, { controller, promise });
    return promise;
  }
  dispatch(command) {
    validate(command);
    if (this.closed || this.service.fault || this.service.closed) validation("Silnik jest niedostępny.");
    switch (command.type) {
      case "appSettings": return this.service.appSettings.snapshot();
      case "saveAppSettings": {
        const changingGoal = Object.keys(command.patch?.settings ?? {}).some(key =>
          ["dailyProfitTargetPct", "dailyGoalAction"].includes(key)
          && command.patch.settings[key] !== this.service.appSettings.state.settings[key]);
        if (changingGoal && this.service.autoPaper.running) validation("Wstrzymaj automat przed zmianą celu dziennego.");
        const changingScan = Object.keys(command.patch?.settings ?? {}).some(key =>
          ["minTurnover", "maxSpreadPct", "analysisSize"].includes(key)
          && command.patch.settings[key] !== this.service.appSettings.state.settings[key]);
        if (changingScan && this.service.modelSettings.hasActiveInheritors(
          (environment, market) => this.service.isModelActive(environment, market))) {
          validation("Wstrzymaj automat przed zmianą parametrów skanowania.");
        }
        return this.service.appSettings.save(command.patch);
      }
      case "connectionStatus": return this.connectionStatus(command.environment);
      case "manageConnection": return this.manage(command.environment, command.action);
      case "refreshAccount": return command.environment === "bybit-demo" ? this.service.refreshDemo("bybit-demo") : this.refreshLive();
      case "marketHistory": return this.marketHistory(command.symbol);
    }
  }
  tick() {
    for (const environment of ENVIRONMENTS) {
      const result = this.managerSlots[environment].take();
      if (!result) continue;
      const previous = this.connections[environment];
      this.connections[environment] = { ...previous, reading: false,
        configured: result.ok ? result.value.configured : previous.configured,
        status: result.ok ? "ready" : "error",
        message: result.ok ? result.value.saved ? "Klucz zapisano w Menedżerze poświadczeń Windows."
          : result.value.removed ? "Usunięto zapisany klucz." : previous.status === "editing"
            ? "Zamknięto okno konfiguracji." : result.value.configured ? "Klucz API jest zapisany." : "Brak zapisanego klucza API."
          : "Nie udało się obsłużyć poświadczenia. Spróbuj ponownie w ustawieniach."
      };
    }
    const result = this.liveSlot.take();
    if (!result) return;
    if (result.ok && recent(result.value?.time, this.liveNow(), 30000)) {
      this.live = { status: "ready", message: "Odczyt prawdziwego rachunku Bybit zakończony.", account: result.value };
      this.service.log("account-read", { environment: "live", status: "ready" });
    } else {
      this.service.log("account-read", { environment: "live", status: "error", errorCode: diagnosticErrorCode(result.error) });
      this.live = { status: "unavailable", message: READ_ERRORS[result.error?.code]
        ?? (result.error?.code === "LIVE_CREDENTIALS_MISSING" ? "Dodaj klucz Live w ustawieniach połączeń."
          : "Odczyt rachunku nie powiódł się. Sprawdź połączenie i klucz w ustawieniach."), account: null };
      if (result.error?.code === "BYBIT_RATE_LIMITED") this.liveSlot.nextAt = this.service.monotonicNow() + 60000;
    }
  }
  close() {
    this.closed = true;
    this.liveSlot.cancel();
    Object.values(this.managerSlots).forEach(slot => slot.cancel());
    for (const { controller } of this.historyPending.values()) controller.abort();
    this.historyCache.clear();
  }
}
module.exports = { AppOperations, APP_COMMANDS: Object.keys(COMMANDS) };
