"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const bridge = window.poloqp;
  const i18n = window.poloqpI18n;
  const t = text => i18n?.text(text) ?? text;
  const demo = "demo-trading";
  const live = "live-trading";

  const environments = {
    [demo]: "Bybit Demo · środki demonstracyjne",
    [live]: "Bybit Live · prawdziwe pieniądze"
  };
  const markets = { spot: "Spot", futures: "Futures USDT" };
  const fields = {
    orderLimit: "exchange-order-limit", exposureLimit: "exchange-exposure-limit", dailyLossLimit: "exchange-daily-loss-limit",
    slippageBps: "exchange-slippage", stopLossPct: "exchange-stop-loss",
    trailActivationPct: "exchange-trail-activation", trailDistancePct: "exchange-trail-distance",
    leverage: "exchange-leverage", trailingTakeProfitPct: "exchange-trailing-take-profit", maxHoldMinutes: "exchange-max-hold"
  };
  const fieldEntries = Object.entries(fields);
  const statuses = {
    stopped: "Automat zatrzymany", checking: "Sprawdzanie giełdy…", running: "Automat działa",
    protecting: "Nowe wejścia wstrzymane · ochrona pozycji aktywna",
    waiting: "Automat czeka na dane lub sygnał", error: "Automat zgłosił błąd", "day-limit": "Osiągnięto dzienny limit straty"
  };
  const readStages = {
    identity: "Weryfikacja klucza handlowego",
    instrument: "Dane instrumentu",
    wallet: "Saldo portfela",
    "open-orders": "Otwarte zlecenia",
    "account-info": "Ustawienia rachunku",
    position: "Dane pozycji",
    quote: "Notowanie rynkowe"
  };
  const orderStatuses = {
    sending: "Wysyłanie", unknown: "Wynik nieznany", acknowledged: "Przyjęto żądanie", New: "Aktywne",
    "awaiting-fills": "Oczekiwanie na wykonania i prowizje",
    PartiallyFilled: "Częściowo wykonane", Filled: "Wykonane", Cancelled: "Anulowane", Rejected: "Odrzucone",
    PartiallyFilledCanceled: "Częściowo wykonane i anulowane", Deactivated: "Nieaktywne"
  };
  const exitReasons = {
    "stop-loss": "Stop loss", "trailing-stop": "Stop kroczący", "trailing-take-profit": "Kroczący take profit", "time-limit": "Limit czasu",
    "daily-loss": "Dzienny limit straty", exposure: "Limit ekspozycji", funding: "Finansowanie kontraktu",
    manual: "Zamknięcie ręczne"
  };
  const operations = {
    configure: ["exchangeConfigure", "Zapisywanie limitów…", "Limity zapisano."],
    start: ["exchangeStart", "Uruchamianie automatu…", "Zlecono uruchomienie automatu."],
    stop: ["exchangeStop", "Zatrzymywanie automatu…", "Automat zatrzymany. Wcześniej wysłane zlecenia mogą się jeszcze wykonać."],
    refresh: ["exchangeRefresh", "Odczytywanie stanu giełdy…", "Zlecono odczyt stanu giełdy."],
    close: ["exchangeClose", "Zlecanie zamknięcia pozycji…", "Zlecono zamknięcie pozycji. Sprawdź status wykonania."]
  };
  const modes = new Map();
  const connections = new Map();
  let current = modeFor(demo, "spot");
  let review = null;
  let active = false;
  let engineState = "starting";
  let accountPreview;
  let rowsSignature = "";
  let scannerSignature = "";
  let renderedAdvice;
  let renderedAdviceLocale;
  const supported = ["exchangeSnapshot", "exchangeConnection", ...Object.values(operations).map(([method]) => method)]
    .every(method => typeof bridge?.[method] === "function");
  const ready = () => active && supported && engineState === "ready";
  const accountEnvironment = () => current.environment === live ? "live" : "bybit-demo";

  function modeFor(environment, market) {
    const key = environment + ":" + market;
    if (!modes.has(key)) {
      modes.set(key, {
        environment, market, snapshot: null, draft: null, feedback: null, readError: "",
        generation: 0, nextPoll: 0, reading: false, refreshing: false, stopping: false, mutation: null, riskAdvice: null
      });
    }
    return modes.get(key);
  }

  function connectionFor(environment) {
    if (!connections.has(environment)) {
      connections.set(environment, { configured: null, action: null, changedAt: 0, feedback: null });
    }
    return connections.get(environment);
  }

  function write(id, value) {
    const element = $(id);
    if (element.textContent !== value) element.textContent = value;
  }

  function showMessage(id, value) {
    write(id, value);
    $(id).hidden = !value;
  }

  function number(value, currency = "") {
    if (typeof value === "string" && value.trim()) value = Number(value);
    if (!Number.isFinite(value)) return "—";
    const formatted = new Intl.NumberFormat(i18n?.locale ?? "pl-PL", { maximumFractionDigits: 10 }).format(value);
    return formatted + (currency ? " " + currency : "");
  }

  function percent(value) {
    return Number.isFinite(value) ? number(value) + "%" : "—";
  }

  function policyText(config) {
    if (!Number.isFinite(config?.trailActivationPct) || !Number.isFinite(config?.trailDistancePct)) return "";
    const parts = [t("Próg aktywacji") + " " + percent(config.trailActivationPct),
      t("Odstęp") + " " + percent(config.trailDistancePct)];
    if (config.trailingTakeProfitPct > 0) parts[1] = t("Kroczący take profit") + " " + percent(config.trailingTakeProfitPct);
    if (Number.isFinite(config.stopLossPct)) parts.unshift("Stop loss " + percent(config.stopLossPct));
    return parts.join(" · ");
  }

  function writeTime(id, value) {
    if (typeof value === "string" && /^\d+$/u.test(value)) value = Number(value);
    const date = typeof value === "number" || typeof value === "string" ? new Date(value) : new Date(NaN);
    if (Number.isFinite(date.getTime())) {
      $(id).dateTime = date.toISOString();
      write(id, new Intl.DateTimeFormat(i18n?.locale ?? "pl-PL", { dateStyle: "medium", timeStyle: "medium" }).format(date));
    } else {
      $(id).removeAttribute("datetime");
      write(id, "—");
    }
  }

  function side(value, market) {
    if (value === "Buy" || value === "long") return market === "futures" ? "Long" : t("Kupno");
    if (value === "Sell" || value === "short") return market === "futures" ? "Short" : t("Sprzedaż");
    return "—";
  }

  function exchangeSide(value) {
    if (value === "Buy") return t("Kupno");
    if (value === "Sell") return t("Sprzedaż");
    return "—";
  }

  function orderKind(value) {
    return value === "open" ? t("Otwarcie") : value === "close" ? t("Zamknięcie") : "—";
  }

  function orderStatus(value) {
    return Object.hasOwn(orderStatuses, value) ? t(orderStatuses[value]) : typeof value === "string" && value ? value : "—";
  }

  function exitReason(value) {
    return Object.hasOwn(exitReasons, value) ? t(exitReasons[value]) : "";
  }

  function errorText(error) {
    return t(typeof error?.message === "string" && error.message ? error.message : "Nie udało się wykonać operacji automatu Bybit.");
  }

  function readFailureText(failure) {
    if (typeof failure?.readStage !== "string" || !Object.hasOwn(readStages, failure.readStage)
        || typeof failure.code !== "string" || !/^[A-Z][A-Z0-9_]{0,47}$/.test(failure.code)) return "";
    const detail = [t("Ostatni błąd odczytu"), t(readStages[failure.readStage]), failure.code];
    if (failure.clockDetail) detail.push(({unavailable:"Brak odpowiedzi serwera czasu", "invalid-time":"Nieprawidłowy czas serwera", "round-trip":"Zbyt długi czas odpowiedzi", "clock-jump":"Zegar zmienił się podczas pomiaru", offset:"Za duża różnica czasu"})[failure.clockDetail]);
    if (Number.isSafeInteger(failure.exchangeCode) && failure.exchangeCode !== 0) {
      detail.push(t("Kod Bybit") + " " + failure.exchangeCode);
    }
    return detail.join(" · ");
  }

  async function request(method, ...args) {
    let response;
    try { response = await bridge[method](...args); }
    catch { throw new Error("Nie udało się połączyć z silnikiem automatu Bybit."); }
    if (response?.ok !== true) throw response?.error ?? new Error("Nie udało się wykonać operacji automatu Bybit.");
    return response.snapshot;
  }

  function configValue(config, field) {
    if (field === "leverage") return config?.leverage ?? 1;
    if (field === "trailingTakeProfitPct") return config?.trailingTakeProfitPct ?? 0;
    return config?.[field] ?? (field === "maxHoldMinutes" ? 2880 : "");
  }

  function loadFields(mode) {
    $("exchange-leverage-field").hidden = mode.market !== "futures";
    $("exchange-leverage").disabled = mode.market !== "futures";
    $("exchange-trailing-take-profit-field").hidden = mode.market !== "futures";
    for (const [field, id] of fieldEntries) $(id).value = mode.draft?.[field] ?? configValue(mode.snapshot?.config, field);
    $("exchange-exposure-limit").setCustomValidity("");
    $("exchange-trailing-take-profit").setCustomValidity("");
  }

  function acceptSnapshot(mode, snapshot, savedConfig = false) {
    if (snapshot?.environment !== mode.environment || snapshot.market !== mode.market || typeof snapshot.running !== "boolean") {
      throw new Error("Silnik zwrócił nieprawidłowy stan automatu Bybit.");
    }
    const configChanged = fieldEntries.some(([field]) => mode.snapshot?.config?.[field] !== snapshot.config?.[field]);
    mode.snapshot = snapshot;
    mode.readError = "";
    if (savedConfig) mode.draft = null;
    if (savedConfig || configChanged) mode.riskAdvice = null;
    if (current === mode && !mode.draft && (savedConfig || configChanged)) loadFields(mode);
  }

  function busy(mode) {
    return Boolean(mode.mutation || mode.refreshing || mode.stopping);
  }

  function canChange(mode) {
    return ready() && Boolean(mode.snapshot) && !mode.readError && !busy(mode);
  }

  function hasKey(mode) {
    const connection = connectionFor(mode.environment);
    return connection.configured === true && !connection.action;
  }

  function canConfigure(mode) {
    return canChange(mode) && !mode.snapshot.running && !mode.snapshot.protecting && !mode.snapshot.closing;
  }

  function limitFields() {
    const config = Object.fromEntries(fieldEntries.map(([field, id]) => [field, $(id).valueAsNumber]));
    const trailing = $("exchange-trailing-take-profit");
    const trailingPct = config.trailingTakeProfitPct;
    trailing.setCustomValidity(current.market === "futures" && trailingPct !== 0 &&
      (config.leverage <= 1 || trailingPct < 0.3)
      ? t("Wybierz dźwignię powyżej 1× i odstęp od 0,3% do 3% albo wpisz 0, aby wyłączyć.") : "");
    if (current.market !== "futures" || config.leverage === 1) delete config.leverage;
    if (current.market !== "futures" || trailingPct === 0) delete config.trailingTakeProfitPct;
    $("exchange-exposure-limit").setCustomValidity(config.orderLimit > config.exposureLimit
      ? t("Limit ekspozycji musi być równy limitowi zlecenia lub większy.") : "");
    return $("exchange-config-form").reportValidity() ? config : null;
  }

  function canCheckRisk(mode) {
    return typeof bridge?.exchangeRiskAdvice === "function" && canChange(mode) && !mode.riskAdvice?.pending
      && (canConfigure(mode) || Boolean(mode.snapshot.config));
  }

  function hasSuggestedAmount(advice) {
    return Number.isFinite(advice?.suggestedOrderLimit) && advice.suggestedOrderLimit < advice.orderLimit;
  }

  async function checkRisk(mode) {
    if (!canCheckRisk(mode)) return;
    const config = canConfigure(mode) ? limitFields() : mode.snapshot.config;
    if (!config) return;
    const state = mode.riskAdvice = { pending: true };
    render();
    try {
      const result = await request("exchangeRiskAdvice", mode.environment, mode.market, config);
      if (result?.environment !== mode.environment || result.market !== mode.market || !Array.isArray(result.scenarios)) {
        throw new Error("Nie udało się przeliczyć limitów ryzyka.");
      }
      state.result = result;
    } catch (error) {
      state.error = error;
    } finally {
      state.pending = false;
      if (current === mode && mode.riskAdvice === state) render();
    }
  }

  function renderRiskAdvice(mode) {
    const state = mode.riskAdvice;
    const result = state?.result;
    $("exchange-risk-check").disabled = !canCheckRisk(mode);
    showMessage("exchange-risk-status", state?.pending ? t("Przeliczanie limitów ryzyka…")
      : state?.error ? errorText(state.error) : "");
    $("exchange-risk-advice").hidden = !result;
    $("exchange-risk-apply").hidden = !hasSuggestedAmount(result);
    $("exchange-risk-apply").disabled = !canConfigure(mode);
    if (!result || (renderedAdvice === result && renderedAdviceLocale === i18n?.locale)) return;
    renderedAdvice = result;
    renderedAdviceLocale = i18n?.locale;
    const amount = value => value === null ? t("Poniżej 0,01 USDT") : number(value, "USDT");
    write("exchange-risk-limit", amount(result.suggestedOrderLimit));
    write("exchange-risk-budget", number(result.dailyLossLimit, "USDT"));
    write("exchange-risk-cost", percent(result.costPerSidePct));
    const rows = result.scenarios.map(scenario => {
      const row = document.createElement("tr");
      const stop = document.createElement("th");
      stop.scope = "row";
      stop.textContent = percent(scenario.stopLossPct)
        + (scenario.stopLossPct === result.stopLossPct ? " · " + t("W formularzu") : "");
      const loss = document.createElement("td");
      loss.textContent = number(Math.round(scenario.lossUsdt * 100) / 100, "USDT");
      const limit = document.createElement("td");
      limit.textContent = amount(scenario.orderLimit);
      row.append(stop, loss, limit);
      return row;
    });
    $("exchange-risk-table").tBodies[0].replaceChildren(...rows);
    write("exchange-risk-model", t("Próg prognozy netto") + " " + percent(result.signalRules?.minNetPct)
      + " · " + t("Minimum transakcji w walidacji") + " " + number(result.signalRules?.minValidationTrades));
  }

  function startBlocker(mode) {
    if (!ready()) return supported && engineState === "starting"
      ? "Poczekaj na uruchomienie silnika." : "Silnik automatu jest niedostępny.";
    const snapshot = mode.snapshot;
    if (mode.readError) return "Poczekaj na ponowny odczyt stanu automatu.";
    if (!snapshot) return "Poczekaj na odczyt stanu automatu.";
    if (snapshot.closing || mode.mutation === "close") return "Poczekaj na zakończenie zamykania pozycji.";
    if (busy(mode) || snapshot.status === "checking") return "Poczekaj na zakończenie bieżącej operacji automatu.";
    if (snapshot.running) return "Automat już działa na wybranym rynku.";
    const connection = connectionFor(mode.environment);
    if (connection.action === "status") return "Trwa sprawdzanie klucza handlowego…";
    if (connection.action) return "Dokończ operację w oknie Windows…";
    if (connection.configured === false) return mode.environment === live
      ? "Dodaj klucz handlowy Live przyciskiem Dodaj lub zmień API do handlu w sekcji Konto automatu. Zakładka Live · podgląd korzysta z osobnego wpisu."
      : "Dodaj klucz handlowy Demo przyciskiem Dodaj lub zmień API do handlu w sekcji Konto automatu.";
    if (connection.configured !== true) return "Stan klucza handlowego jest nieznany. Sprawdź klucz w sekcji Konto automatu.";
    if (snapshot.pending) return "Poprzednie zlecenie czeka na rozliczenie. Wybierz Odśwież stan giełdy.";
    if (!snapshot.config) return "Ustaw i zapisz limity dla wybranego rynku i środowiska.";
    if (mode.draft) return "Zapisz zmiany limitów przed uruchomieniem automatu.";
    return "";
  }

  function canStart(mode) {
    return !startBlocker(mode);
  }

  function canClose(mode) {
    return canChange(mode) && Boolean(mode.snapshot.position) && !mode.snapshot.closing && !mode.snapshot.pending && hasKey(mode);
  }

  function canStop(mode) {
    return ready() && !mode.stopping && (!mode.snapshot || Boolean(mode.readError) || mode.snapshot.running || mode.snapshot.closing
      || mode.mutation === "start" || mode.mutation === "close");
  }

  function canRefresh(mode) {
    return ready() && !busy(mode) && mode.snapshot?.status !== "checking" && !mode.snapshot?.closing && hasKey(mode);
  }

  async function readSnapshot(mode) {
    if (!ready() || mode.reading || busy(mode) || Date.now() < mode.nextPoll) return;
    mode.reading = true;
    mode.nextPoll = Date.now() + 1000;
    const generation = mode.generation;
    try {
      const snapshot = await request("exchangeSnapshot", mode.environment, mode.market);
      if (mode.generation === generation) acceptSnapshot(mode, snapshot);
    } catch (error) {
      if (mode.generation === generation) mode.readError = error;
    } finally {
      mode.reading = false;
      if (active && current === mode) render();
    }
  }

  async function act(mode, action, ...args) {
    const [method, pending, completed] = operations[action];
    const slot = action === "stop" ? "stopping" : action === "refresh" ? "refreshing" : "mutation";
    const generation = ++mode.generation;
    mode[slot] = action;
    mode.feedback = { kind: "pending", text: pending };
    render();
    try {
      const snapshot = await request(method, mode.environment, mode.market, ...args);
      if (mode.generation === generation) {
        acceptSnapshot(mode, snapshot, action === "configure");
        mode.feedback = { kind: "success", text: action === "stop" && snapshot.protecting
          ? "Nowe wejścia wstrzymane. Ochronne zamykanie pozycji nadal działa, gdy aplikacja i internet działają."
          : completed };
      }
    } catch (error) {
      if (mode.generation === generation) mode.feedback = { kind: "error", error };
    } finally {
      mode[slot] = null;
      mode.nextPoll = 0;
      if (active && current === mode) render();
    }
  }

  async function connect(environment, action) {
    const connection = connectionFor(environment);
    if (!ready() || connection.action) return;
    connection.action = action;
    if (action !== "status") connection.feedback = null;
    render();
    try {
      const result = await request("exchangeConnection", environment, action);
      if (typeof result?.configured !== "boolean") throw new Error("Nie udało się odczytać stanu klucza API automatu.");
      connection.configured = result.configured;
      if (result.saved === true || result.removed === true) connection.changedAt = Date.now();
      if (action === "save") connection.feedback = result.saved === false ? "Anulowano zapis klucza API." : "Klucz API zapisano.";
      if (action === "remove") connection.feedback = result.removed === false ? "Anulowano usunięcie klucza API." : "Klucz API usunięto.";
    } catch (error) {
      connection.feedback = { error };
    } finally {
      connection.action = null;
      if (active && current.environment === environment) render();
    }
  }

  function renderAccount(mode) {
    const connection = connectionFor(mode.environment);
    const loading = connection.action === "status";
    const editing = connection.action === "save" || connection.action === "remove";
    const status = connection.configured ? "Klucz API automatu jest zapisany w Windows."
      : connection.configured === false ? "Dodaj klucz API automatu dla tego środowiska." : "Stan klucza API automatu jest nieznany.";
    const keyStatus = editing ? t("Dokończ operację w oknie Windows…")
      : loading ? t("Sprawdzanie konfiguracji…") : t(status);
    const feedback = connection.feedback && !editing && !loading
      ? " · " + (typeof connection.feedback === "string" ? t(connection.feedback) : errorText(connection.feedback.error)) : "";
    write("exchange-key-status", keyStatus + feedback);
    write("exchange-key-scope", t(mode.environment === demo ? "Ręczne zlecenia Demo korzystają z tego samego wpisu."
      : "Zakładka Live · podgląd służy do odczytu. Automat Live korzysta z osobnego wpisu handlowego."));
    $("exchange-key-status").dataset.status = connection.feedback?.error ? "unavailable"
      : connection.action ? "loading" : connection.configured ? "ready" : "idle";
    const inUse = mode.snapshot?.running || mode.snapshot?.protecting || mode.snapshot?.closing;
    $("exchange-key-save").disabled = !ready() || busy(mode) || Boolean(connection.action) || Boolean(inUse);
    $("exchange-key-remove").disabled = $("exchange-key-save").disabled || connection.configured !== true
      || Boolean(mode.snapshot?.pending || mode.snapshot?.position || mode.snapshot?.fundingPending);
    const account = mode.snapshot?.account;
    const accountCurrent = Boolean(account && connection.configured === true
      && (!connection.changedAt || Number(account.checkedAt) >= connection.changedAt));
    write("exchange-account-status", t(!accountCurrent ? "Brak weryfikacji klucza handlowego"
      : account.connected ? "Klucz handlowy zweryfikowany" : "Dane konta niedostępne"));
    writeTime("exchange-account-time", accountCurrent ? account.checkedAt : null);
    write("exchange-net-today", number(mode.snapshot?.netToday));
    write("exchange-day", (mode.snapshot?.day || "—") + (mode.snapshot?.dayLocked ? " · " + t("Nowe wejścia wstrzymane") : ""));
    showMessage("exchange-funding-note", mode.snapshot?.fundingPending
      ? t("Wynik netto jest wstępny do czasu potwierdzenia finansowania (funding).") : "");
  }

  function renderPerformance(mode) {
    const result = mode.snapshot?.performance;
    for (const [id, value] of Object.entries({
      realized: result?.realizedPnl, unrealized: result?.unrealizedPnl,
      total: result?.estimatedNetPnl, fees: result?.fees, funding: result?.funding
    })) {
      write("exchange-performance-" + id, number(value, "USDT"));
      if (["realized", "unrealized", "total"].includes(id)) {
        const element = $("exchange-performance-" + id);
        element.classList.toggle("positive", Number.isFinite(value) && value > 0);
        element.classList.toggle("negative", Number.isFinite(value) && value < 0);
      }
    }
    window.poloqpFinancial?.metric("exchange-performance-fees", result?.fees, "cost");
    window.poloqpFinancial?.metric("exchange-performance-funding", result?.funding);
    write("exchange-performance-trades", number(result?.closedTrades));
    const notes = [];
    if (result?.limitedHistory) notes.push("Starsze zlecenia są poza limitem lokalnej historii. Wynik nie jest sumą od początku konta.");
    if (result?.fundingPending) notes.push("Rozliczenie funding oczekuje na weryfikację. Wynik netto może się zmienić.");
    if (result?.pending) notes.push("Zlecenie jest w toku; wynik może się zmienić po uzgodnieniu z giełdą.");
    if (mode.snapshot?.position && result?.unrealizedPnl === null) {
      notes.push("Brak aktualnego notowania do wyceny otwartej pozycji.");
    }
    if (!result) notes.push("Oczekiwanie na wyniki lokalnego dziennika automatu.");
    write("exchange-performance-note", notes.map(t).join(" "));
  }

  function renderWallet() {
    const environment = accountEnvironment();
    const view = accountPreview?.view(environment);
    const account = view?.account;
    const balance = account?.coins.find(coin => coin.coin === "USDT")?.walletBalance;
    write("exchange-wallet-heading", t(environment === "live" ? "Podgląd portfela Bybit Live" : "Podgląd portfela Bybit Demo"));
    write("exchange-wallet-usdt", number(balance, "USDT"));
    write("exchange-wallet-equity", number(account?.equityUsd, "USD"));
    writeTime("exchange-wallet-time", account?.time);
    showMessage("exchange-wallet-status", view?.status === "ready" ? "" : t(view?.message || "Brak odczytu salda."));
    $("exchange-wallet-refresh").disabled = !ready() || !accountPreview || view?.status === "refreshing";
    $("exchange-wallet-configure").disabled = !ready();
  }

  function renderOrders(snapshot) {
    const pending = snapshot?.pending;
    const orders = Array.isArray(snapshot?.orders) ? snapshot.orders : [];
    const orderIds = order => [order.linkId, order.orderId].filter(Boolean).join(" · ") || "—";
    showMessage("exchange-pending", pending ? [
      t("Zlecenie w toku"), orderKind(pending.kind), pending.symbol, exchangeSide(pending.side),
      exitReason(pending.reason), t("Potwierdzona ilość") + " " + number(pending.filledQty) + " / " + number(pending.qty),
      number(pending.price, "USDT"), orderStatus(pending.status), orderIds(pending)
    ].filter(Boolean).join(" · ") : "");
    $("exchange-orders").hidden = orders.length === 0;
    $("exchange-orders-region").hidden = orders.length === 0;
    $("exchange-orders-empty").hidden = orders.length > 0;
    write("exchange-orders-empty", t(snapshot ? "Brak zapisanych zleceń automatu." : "Oczekiwanie na zlecenia automatu…"));
    const signature = JSON.stringify([current.environment, current.market, i18n?.locale, orders]);
    if (rowsSignature === signature) return;
    rowsSignature = signature;
    const body = $("exchange-orders").tBodies[0];
    body.replaceChildren();
    for (const order of orders) {
      const row = body.insertRow();
      const time = row.insertCell().appendChild(document.createElement("time"));
      const timestamp = Number(order.time);
      time.textContent = Number.isFinite(timestamp) && timestamp > 0 && timestamp <= 8.64e15
        ? new Intl.DateTimeFormat(i18n?.locale ?? "pl-PL", { dateStyle: "medium", timeStyle: "medium" }).format(timestamp) : "—";
      if (time.textContent !== "—") time.dateTime = new Date(timestamp).toISOString();
      const status = orderStatus(order.status) + (Number.isInteger(order.exchangeCode) && order.exchangeCode !== 0
        ? " · Bybit " + order.exchangeCode : "");
      const direction = [orderKind(order.kind), exchangeSide(order.side), exitReason(order.reason)].filter(Boolean).join(" · ");
      for (const value of [
        order.symbol || "—", direction, status,
        number(order.qty), number(order.price), number(order.filledQty), number(order.averagePrice),
        number(order.feeUsdt), number(order.netPnl), orderIds(order)
      ]) row.insertCell().textContent = value;
      window.poloqpFinancial?.tone(row.cells[8], order.feeUsdt, "cost");
      window.poloqpFinancial?.tone(row.cells[9], order.netPnl);
    }
  }

  function renderPosition(mode) {
    const position = mode.snapshot?.position;
    $("exchange-position").hidden = !position;
    $("exchange-position-empty").hidden = Boolean(position);
    write("exchange-position-empty", t(mode.snapshot ? "Brak otwartej pozycji automatu." : "Oczekiwanie na stan pozycji…"));
    write("exchange-position-symbol", position?.symbol || "—");
    write("exchange-position-side", side(position?.side, mode.market));
    write("exchange-position-qty", number(position?.qty));
    write("exchange-position-price", number(position?.entryPrice));
    write("exchange-position-pnl", number(position?.unrealizedPnl));
    window.poloqpFinancial?.metric("exchange-position-pnl", position?.unrealizedPnl);
    writeTime("exchange-position-time", position?.openedAt);
    write("exchange-position-max-hold", number(position?.maxHoldMinutes, "min"));
    writeTime("exchange-position-deadline", position?.holdDeadline);
    write("exchange-position-stop", number(position?.stopPrice));
    write("exchange-position-goal", number(position?.goalPrice));
    write("exchange-position-best", number(position?.bestPrice));
    const canMonitor = ready() && !mode.readError && mode.snapshot?.status !== "error";
    const running = canMonitor && (mode.snapshot?.running || mode.snapshot?.protecting);
    const trailing = position?.trailActive;
    showMessage("exchange-position-hold-state", trailing === true && Number.isFinite(position?.holdDeadline)
      ? " · " + t("Limit czasu pozostaje aktywny") : "");
    let trailingLabel = "—";
    if (typeof trailing === "boolean") {
      if (!canMonitor) trailingLabel = "Stan nadzoru niepotwierdzony";
      else if (running) trailingLabel = trailing ? "Aktywny" : "Czeka na próg";
      else trailingLabel = trailing ? "Aktywowany · nadzór wstrzymany" : "Czeka na próg · nadzór wstrzymany";
    }
    write("exchange-position-trailing", t(trailingLabel));
    $("exchange-position-trailing").classList.toggle("positive", Boolean(running && trailing));
    const goalLabel = position?.goalProtected === true ? "Cel objęty stopem"
      : trailing === true ? "Czeka na przesunięcie stopu" : "—";
    write("exchange-position-goal-state", t(goalLabel));
    write("exchange-position-policy", policyText(position) || "—");
    const closingReason = exitReason(position?.exitReason);
    showMessage("exchange-position-exit", closingReason ? t("Powód próby zamknięcia") + " · " + closingReason : "");
  }

  function renderScanner(mode) {
    const scan = mode.snapshot?.lastScan;
    const reviewed = Array.isArray(scan?.reviewed) ? scan.reviewed : [];
    const accepted = reviewed.filter(row => row.eligible).length;
    const scanned = Number.isSafeInteger(scan?.checked) ? scan.checked : null;
    write("exchange-scanner-summary", scan
      ? number(scanned) + " " + t("par sprawdzonych") + " · " + number(accepted) + " " + t("sygnałów")
      : t("Brak zakończonego skanu"));
    const when = Number.isSafeInteger(scan?.time) ? new Date(scan.time) : null;
    const time = when && Number.isFinite(when.getTime()) ? new Intl.DateTimeFormat(i18n?.locale ?? "pl-PL",
      { dateStyle: "short", timeStyle: "medium" }).format(when) : "—";
    const message = !scan ? "Uruchom automat, aby rozpocząć analizę par." : scan.errorCode
      ? "Ostatni skan był niekompletny. Sprawdź połączenie z Bybit."
      : !reviewed.length ? "Nie znaleziono par z kompletną analizą w tym przebiegu."
      : "Ostatni skan: " + time + " · " + t("Oceny nie są poleceniami handlowymi.");
    write("exchange-scanner-note", t(message));
    $("exchange-scanner-table").hidden = !reviewed.length;
    $("exchange-scanner-empty").hidden = Boolean(reviewed.length);
    const signature = JSON.stringify([mode.environment, mode.market, i18n?.locale, reviewed]);
    if (scannerSignature === signature) return;
    scannerSignature = signature;
    const body = $("exchange-scanner-table").tBodies[0];
    body.replaceChildren();
    for (const item of reviewed) {
      const row = body.insertRow();
      const label = item.eligible ? "Sygnał spełnia warunki" : "Odrzucono";
      for (const value of [item.symbol || "—", side(item.side, mode.market), item.strategy || "—", number(item.flow?.buyUsdt), number(item.flow?.sellUsdt),
         percent(Number.isFinite(item.flow?.imbalance) ? 100 * item.flow.imbalance : null), percent(item.score), percent(item.costPct),
        t(label), t(item.reason || "")]) row.insertCell().textContent = value;
      row.cells[8].className = item.eligible ? "positive" : "muted";
      window.poloqpFinancial?.tone(row.cells[5], item.flow?.imbalance);
      window.poloqpFinancial?.tone(row.cells[6], item.score);
      window.poloqpFinancial?.tone(row.cells[7], item.costPct, "cost");
    }
  }

  function renderMarket(mode) {
    renderPosition(mode);
    const scan = mode.snapshot?.lastScan;
    const candidate = scan?.candidate;
    writeTime("exchange-scan-time", scan?.time);
    write("exchange-scan-count", number(scan?.checked));
    write("exchange-scan-candidate", candidate ? candidate.symbol + " · " + side(candidate.side, mode.market) : "—");
    write("exchange-scan-score", percent(candidate?.score));
    write("exchange-scan-reason", t(scan?.reason || (scan
      ? "Sygnał wejścia. Bieżący stan i wykonanie sprawdzisz w zleceniach."
      : "Brak skanu dla wybranego rynku.")));
    write("exchange-market-note", t(mode.market === "spot"
      ? "Spot kupuje i sprzedaje posiadane kryptowaluty bez pożyczania środków."
      : "Futures USDT obsługuje long i short w trybach One-Way i Hedge, z depozytem izolowanym i dźwignią wybraną dla tego rynku. Automat zarządza jedną własną pozycją na parę."));
    renderOrders(mode.snapshot);
  }

  function matchesReview() {
    if (!review || review.mode !== current) return false;
    if (review.kind === "start") {
      return canStart(current) && Boolean(current.snapshot.poloqSelected) === review.poloqSelected
        && fieldEntries.every(([field]) => current.snapshot.config[field] === review.config[field]);
    }
    const currentPosition = current.snapshot?.position;
    return canClose(current) && ["symbol", "side", "qty", "openedAt"].every(field => currentPosition[field] === review.position[field]);
  }

  function renderReview() {
    if (!review) return;
    const { kind, mode, position, config, poloqSelected } = review;
    const starting = kind === "start";
    const realFunds = mode.environment === live;
    const valid = matchesReview();
    write("exchange-confirm-heading", t(starting ? "Potwierdź start na Bybit Live" : "Potwierdź zamknięcie pozycji automatu"));
    write("exchange-confirm-summary", t(environments[mode.environment]) + " · " + markets[mode.market]);
    $("exchange-confirm-summary").classList.toggle("exchange-live-notice", realFunds);
    $("exchange-confirm-limits").hidden = !starting;
    if (starting) {
      write("exchange-confirm-order", number(config.orderLimit, "USDT"));
      write("exchange-confirm-exposure", number(config.exposureLimit, "USDT"));
      write("exchange-confirm-daily-loss", number(config.dailyLossLimit, "USDT"));
      write("exchange-confirm-hold", number(configValue(config, "maxHoldMinutes")) + (current.market === "futures" ? " · " + (config.leverage ?? 1) + "×" : ""));
    }
    showMessage("exchange-confirm-position", position ? [position.symbol, side(position.side, mode.market), number(position.qty)].join(" · ") : "");
    const newPositionPolicy = starting && policyText(config);
    showMessage("exchange-confirm-policy", newPositionPolicy ? t("Ustawienia nowych pozycji") + " · " + newPositionPolicy : "");
    write("exchange-confirm-note", t(!valid ? "Stan zmienił się. Wróć i sprawdź aktualne dane przed potwierdzeniem."
      : starting ? "Automat może składać zlecenia za rzeczywiste środki. Stop-loss i trailing-stop wykonuje aplikacja podczas pracy i przy dostępie do internetu."
        : "Potwierdzenie zatrzyma automat i zleci zamknięcie tej pozycji. Wykonanie potwierdza giełda."));
    write("exchange-confirm-accept", t(starting ? "Uruchom za prawdziwe pieniądze" : "Zleć zamknięcie pozycji"));
    const poloqConsent = starting && realFunds && poloqSelected;
    $("exchange-confirm-poloq").hidden = !poloqConsent;
    $("exchange-confirm-accept").disabled = !valid || (poloqConsent && !$("exchange-confirm-poloq-accept").checked);
  }

  function render() {
    if (!active) return;
    const mode = current;
    const isLive = mode.environment === live;
    $("exchange-live-notice").hidden = !isLive;
    $("exchange-demo-notice").hidden = isLive;
    write("exchange-start", t(isLive ? "Sprawdź start Live" : "Uruchom automat"));
    write("exchange-stop", t(mode.snapshot?.position ? "Wstrzymaj nowe wejścia" : "Zatrzymaj automat"));
    const engineUnavailable = !supported || engineState === "failed" || engineState === "stopping";
    const status = engineUnavailable || mode.readError ? "error"
      : mode.snapshot && Object.hasOwn(statuses, mode.snapshot.status) ? mode.snapshot.status : "loading";
    const label = engineUnavailable ? "Silnik niedostępny" : mode.readError ? "Nie udało się odczytać stanu automatu."
      : statuses[status] ?? "Oczekiwanie na stan automatu";
    $("exchange-status").dataset.status = status;
    write("exchange-status", t(label));
    const detail = mode.readError ? errorText(mode.readError) : t(mode.snapshot?.message || "");
    const monitoring = mode.snapshot?.protecting && status === "protecting";
    const uncertain = mode.snapshot?.position && (engineUnavailable || mode.readError
      || status === "waiting" || status === "error");
    const unprotectedPosition = mode.snapshot?.position && !mode.snapshot.running
      && !mode.snapshot.protecting && !mode.snapshot.closing;
    const protectionMessage = uncertain
      ? [t("UWAGA: ochrona tej pozycji nie jest potwierdzona."), detail, t("Sprawdź aktualną pozycję i zlecenia bezpośrednio w Bybit.")].filter(Boolean).join(" ")
      : unprotectedPosition
        ? "UWAGA: pozycja na giełdzie jest otwarta, ale silnik nie wykonuje stop-loss. Uruchom automat lub zamknij pozycję po sprawdzeniu stanu rachunku."
        : monitoring
          ? "Nowe transakcje wstrzymane. Ochrona lokalna działa podczas pracy aplikacji i dostępności internetu."
          : detail === t(label) ? "" : detail;
    showMessage("exchange-message", t(protectionMessage));
    showMessage("exchange-read-failure", !engineUnavailable && !mode.readError
      ? readFailureText(mode.snapshot?.lastReadFailure) : "");
    const blocker = startBlocker(mode);
    $("exchange-start").disabled = Boolean(blocker);
    showMessage("exchange-start-note", t(blocker));
    showMessage("exchange-poloq-session", isLive && mode.snapshot?.poloqSelected
      ? t(mode.snapshot.poloqArmed ? "Poloq ma zgodę na zlecenia Live w tej sesji."
        : "Poloq wymaga osobnego potwierdzenia przy uruchomieniu Live.") : "");
    $("exchange-stop").disabled = !canStop(mode);
    $("exchange-refresh").disabled = !canRefresh(mode);
    $("exchange-close").disabled = !canClose(mode);
    $("exchange-config-fields").disabled = !canConfigure(mode);
    $("exchange-config-save").disabled = $("exchange-config-fields").disabled || !mode.draft;
    renderRiskAdvice(mode);
    const configLabel = mode.snapshot?.running || mode.snapshot?.protecting || mode.snapshot?.closing ? "Zakończ ochronę pozycji przed zmianą limitów."
      : mode.draft ? "Niezapisane zmiany" : mode.snapshot?.config ? "Zapisano" : mode.snapshot ? "Limity nieustawione" : "";
    write("exchange-config-state", t(configLabel));
    $("exchange-config-state").classList.toggle("unsaved", Boolean(mode.draft));
    $("exchange-operation").dataset.kind = mode.feedback?.kind || "";
    showMessage("exchange-operation", mode.feedback?.kind === "error" ? errorText(mode.feedback.error) : t(mode.feedback?.text || ""));
    renderAccount(mode);
    renderWallet();
    renderPerformance(mode);
    renderScanner(mode);
    renderMarket(mode);
    renderReview();
    window.poloqpModelSettings?.update("exchange-model",
      { environment: mode.environment, market: mode.market, ready: ready(),
        running: mode.snapshot && (mode.snapshot.running || mode.snapshot.protecting || mode.snapshot.closing === true) });
  }

  function cancelReview() {
    review = null;
    if ($("exchange-confirmation").open) $("exchange-confirmation").close();
  }

  function showReview(kind, mode) {
    review = { kind, mode, config: mode.snapshot.config, poloqSelected: Boolean(mode.snapshot.poloqSelected),
      position: kind === "close" ? mode.snapshot.position : null };
    $("exchange-confirm-poloq-accept").checked = false;
    renderReview();
    $("exchange-confirmation").showModal();
  }

  function selectMode() {
    const environment = $("exchange-environment").value;
    const market = $("exchange-market").value;
    if (!Object.hasOwn(environments, environment) || !Object.hasOwn(markets, market)) return;
    cancelReview();
    const previous = current;
    current = modeFor(environment, market);
    loadFields(current);
    render();
    if (previous.environment !== environment) void connect(environment, "status");
    void readSnapshot(current);
  }

  $("exchange-environment").addEventListener("change", selectMode);
  $("exchange-market").addEventListener("change", selectMode);
  for (const [, id] of fieldEntries) $(id).addEventListener("input", () => {
    if (!canConfigure(current)) return;
    const saved = current.snapshot.config;
    current.draft = saved && fieldEntries.every(([field, id]) => $(id).valueAsNumber === configValue(saved, field)) ? null
      : Object.fromEntries(fieldEntries.map(([field, id]) => [field, $(id).value]));
    $("exchange-exposure-limit").setCustomValidity("");
    $("exchange-trailing-take-profit").setCustomValidity("");
    current.feedback = null;
    current.riskAdvice = null;
    render();
  });
  $("exchange-config-form").addEventListener("submit", event => {
    event.preventDefault();
    if (!canConfigure(current) || !current.draft) return;
    const config = limitFields();
    if (config) void act(current, "configure", config);
  });
  $("exchange-risk-check").addEventListener("click", () => void checkRisk(current));
  $("exchange-risk-apply").addEventListener("click", () => {
    const result = current.riskAdvice?.result;
    if (!canConfigure(current) || !hasSuggestedAmount(result)) return;
    const limit = $("exchange-order-limit");
    limit.value = result.suggestedOrderLimit;
    limit.dispatchEvent(new Event("input", { bubbles: true }));
    current.feedback = { kind: "success", text: "Wpisano proponowaną kwotę. Kliknij Zapisz limity, aby ją zatwierdzić." };
    render();
  });
  $("exchange-start").addEventListener("click", () => {
    if (!canStart(current)) return;
    if (current.environment === live) showReview("start", current);
    else void act(current, "start", true);
  });
  $("exchange-stop").addEventListener("click", () => { if (canStop(current)) void act(current, "stop"); });
  $("exchange-refresh").addEventListener("click", () => { if (canRefresh(current)) void act(current, "refresh"); });
  $("exchange-wallet-refresh").addEventListener("click", () => {
    if (!$("exchange-wallet-refresh").disabled) void accountPreview.refresh(accountEnvironment());
  });
  $("exchange-wallet-configure").addEventListener("click", () => window.poloqpUi?.openSettings(accountEnvironment()));
  $("exchange-close").addEventListener("click", () => { if (canClose(current)) showReview("close", current); });
  $("exchange-key-save").addEventListener("click", () => { if (!$("exchange-key-save").disabled) void connect(current.environment, "save"); });
  $("exchange-key-remove").addEventListener("click", () => { if (!$("exchange-key-remove").disabled) void connect(current.environment, "remove"); });
  $("exchange-confirm-back").addEventListener("click", cancelReview);
  $("exchange-confirmation").addEventListener("close", () => { if (!$("exchange-confirmation").open) review = null; });
  $("exchange-confirm-poloq-accept").addEventListener("change", renderReview);
  $("exchange-confirm-accept").addEventListener("click", () => {
    if (!$("exchange-confirmation").open || $("exchange-confirm-accept").disabled || !matchesReview()) return;
    const { kind, mode, poloqSelected } = review;
    const poloqConsent = kind === "start" && mode.environment === live && poloqSelected;
    cancelReview();
    if (poloqConsent) void act(mode, kind, true, true);
    else void act(mode, kind, true);
  });

  window.poloqpExchange = Object.freeze({
    get accountEnvironment() { return accountEnvironment(); },
    selectEnvironment(environment) {
      if (!Object.hasOwn(environments, environment)) return;
      $("exchange-environment").value = environment;
      selectMode();
    },
    update(visible, status, preview) {
      const entering = visible && (!active || engineState !== "ready");
      active = visible;
      engineState = status.state;
      accountPreview = preview;
      $("exchange-auto-panel").hidden = !visible;
      if (!visible) window.poloqpModelSettings?.update("exchange-model", null);
      if (!ready()) cancelReview();
      render();
      if (entering && ready()) void connect(current.environment, "status");
      void readSnapshot(current);
    }
  });
})();
