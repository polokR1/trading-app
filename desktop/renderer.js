"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const bridge = window.poloqp;
  const ui = window.poloqpUi;
  const i18n = window.poloqpI18n;
  const autoBook = "paper-auto";
  const futuresBook = "paper-futures";
  const exchangeBook = "exchange-auto";
  const names = { paper: "Paper · syntetyczny", "paper-market": "Paper · notowania Bybit", [autoBook]: "Auto Paper", [futuresBook]: "Auto Futures Paper",
    "bybit-demo": "Bybit Demo", live: "Live", [exchangeBook]: "Automat Bybit" };
  const environments = Object.keys(names);
  const paperBooks = ["paper", "paper-market"];
  const notices = {
    paper: "Ceny są generowane lokalnie. Środki, zlecenia i wyniki są symulowane.",
    "paper-market": "Źródłem cen są publiczne notowania globalnego Bybit. Środki, zlecenia i wyniki są symulowane lokalnie.",
    "bybit-demo": "Konto Bybit Global Demo. Salda, pozycje i ręczne zlecenia korzystają ze środków demonstracyjnych giełdy.",
    live: "Rzeczywisty rachunek Bybit Live. Salda i pozycje pochodzą z giełdy po ręcznym odczycie."
  };
  const markets = { spot: "Spot", futures: "Futures USDT" };
  const snapshots = new Map();
  const exchangeResults = new Map();
  const exchangeResultsRequested = new Map();
  const exchangeResultsPending = new Set();
  const drafts = new Map();
  const messages = new Map();
  const marketSelections = Object.fromEntries(environments.map(environment => [environment, "spot"]));
  const historyPages = new Map();
  const historyPageSize = 50;
  const pendingSnapshots = new Map();
  const accountRequests = {
    "bybit-demo": { pending: false, error: "" },
    live: { pending: false, error: "" }
  };
  const fields = {
    strategy: "strategy", risk: "risk", size: "size", leverage: "leverage",
    sessionLossPct: "session-limit", drawdownPct: "drawdown-limit",
    volatilityPct: "volatility-limit", auto: "auto"
  };
  let moneyFormat;
  let countFormat;
  let priceFormat;
  let dateFormat;
  function updateFormats() {
    const locale = i18n?.locale ?? "pl-PL";
    moneyFormat = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    countFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    priceFormat = new Intl.NumberFormat(locale, { maximumSignificantDigits: 10 });
    dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" });
  }
  updateFormats();
  const quoteLabels = {
    idle: "Brak odczytu notowań", loading: "Pobieranie notowania…", fresh: "Notowanie aktualne",
    stale: "Notowanie nieaktualne", unavailable: "Notowania niedostępne"
  };
  const demoLabels = {
    idle: "Brak odczytu konta", refreshing: "Odświeżanie konta…", ready: "Odczyt konta gotowy",
    stale: "Dane konta wymagają odświeżenia", unavailable: "Dane konta niedostępne"
  };
  const autoLabels = {
    stopped: "Automat wstrzymany", running: "Automat działa",
    waiting: "Automat czeka na dane", halted: "Automat zablokowany", "daily-goal": "Dzienny cel osiągnięty"
  };
  let activeEnvironment = autoBook;
  let activeMarket = "spot";
  let engineStatus = { state: "starting", message: "Oczekiwanie na silnik…" };
  let busy = false;
  let polling = false;
  let closed = false;
  let pollTimer = null;
  let quoteExpiryTimer = null;
  let unsubscribe = null;
  let displayedConfig = null;
  let autoSnapshotError = "";

  const key = (environment, market) => environment + ":" + market;
  const number = value => Number.isFinite(value) ? moneyFormat.format(value) : "—";
  const money = value => Number.isFinite(value) ? number(value) + " USDT" : "—";
  const percent = value => Number.isFinite(value) ? number(value) + "%" : "—";
  const count = value => Number.isSafeInteger(value) ? countFormat.format(value) : "—";
  const price = value => Number.isFinite(value) ? priceFormat.format(value) : "—";
  const date = value => Number.isFinite(value) ? dateFormat.format(value) : "—";
  const sideName = (side, market) => market === "spot" ? "Kupno" : side === "long" ? "Long" : "Short";
  const ready = () => engineStatus.state === "ready";
  const terminal = () => ["failed", "stopping"].includes(engineStatus.state);
  const activeSnapshot = () => snapshots.get(activeEnvironment);
  const activeDraft = () => drafts.get(key(activeEnvironment, activeMarket));
  const historyPage = () => historyPages.get(key(activeEnvironment, activeMarket)) ?? 0;

  function quoteStatus(snapshot) {
    const feed = snapshot?.feed?.[activeMarket];
    if (!feed) return "idle";
    if (feed.status === "fresh" && (!snapshot.quotes?.[activeMarket]
      || !Number.isFinite(feed.expiresAt) || feed.expiresAt <= Date.now())) return "stale";
    return feed.status;
  }

  function errorMessage(error) {
    return error && typeof error.message === "string" && error.message
      ? error.message : "Nie udało się wykonać operacji. Sprawdź stan silnika.";
  }

  function privateAccountView(environment) {
    const snapshot = snapshots.get(environment);
    const view = snapshot?.accountRead ?? snapshot?.demo ?? { status: "idle" };
    const request = accountRequests[environment];
    if (request.pending) return { ...view, status: "refreshing", message: "Pobieranie salda…" };
    if (request.error) return { ...view, status: "unavailable", message: request.error };
    return view;
  }

  const accountPreview = Object.freeze({ view: privateAccountView, refresh: refreshPrivateAccount });

  function recordMessage(environment, market, text, error = false) {
    messages.set(key(environment, market), { text, error });
    ui?.record(text, error ? "error" : "success");
  }

  function acceptSnapshot(snapshot, environment) {
    if (environment === futuresBook) {
      if (snapshot?.environment !== futuresBook || typeof snapshot.running !== "boolean"
          || !Number.isSafeInteger(snapshot.revision) || !["low", "medium", "high"].includes(snapshot.risk)) {
        throw new Error("Silnik zwrócił nieprawidłowy stan Futures Paper.");
      }
      const previous = snapshots.get(futuresBook);
      if (previous && snapshot.revision < previous.revision) return;
      snapshots.set(futuresBook, snapshot);
      if (previous && snapshot.status !== previous.status) ui?.record(snapshot.message, snapshot.status === "halted" ? "error" : "success");
      return;
    }
    if (environment === autoBook) {
      if (snapshot?.environment !== autoBook || !Object.hasOwn(autoLabels, snapshot.status)
        || typeof snapshot.running !== "boolean" || !["low", "medium", "high"].includes(snapshot.risk)) {
        throw new Error("Silnik zwrócił nieprawidłowy stan Auto Paper.");
      }
      const previous = snapshots.get(autoBook);
      if (previous && snapshot.revision < previous.revision) return;
      snapshots.set(autoBook, snapshot);
      window.dispatchEvent(new CustomEvent("poloqp-auto", { detail: snapshot }));
      if (previous && snapshot.status !== previous.status) ui?.record(snapshot.message, snapshot.status === "halted" ? "error" : "success");
      if (previous && snapshot.positions.length > previous.positions.length) ui?.record("Automat otworzył pozycję Paper.");
      if (previous && snapshot.trades.length > previous.trades.length) ui?.record("Automat zamknął pozycję Paper.");
      return;
    }
    if (!snapshot || snapshot.environment !== environment || !snapshot.configs
      || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) {
      throw new Error("Silnik zwrócił nieprawidłowy stan środowiska.");
    }
    const previous = snapshots.get(environment);
    if (previous && snapshot.revision < previous.revision) return;
    snapshots.set(environment, snapshot);
    const previousAccount = previous?.accountRead ?? previous?.demo;
    const currentAccount = snapshot.accountRead ?? snapshot.demo;
    if (currentAccount && previousAccount?.status !== currentAccount.status) {
      ui?.record(currentAccount.message || demoLabels[currentAccount.status], currentAccount.status === "unavailable" ? "error" : "success");
    }
    for (const market of Object.keys(markets)) {
      const draftKey = key(environment, market);
      const draft = drafts.get(draftKey);
      if (!draft || !draft.dirty) {
        drafts.set(draftKey, { config: { ...snapshot.configs[market] }, dirty: false });
      }
    }
  }

  function acceptStatus(status) {
    if (!status || !["starting", "ready", "failed", "stopping"].includes(status.state)) {
      throw new Error("Nie udało się odczytać stanu silnika.");
    }
    engineStatus = { state: status.state, message: typeof status.message === "string" ? status.message : "" };
    if (terminal()) window.clearInterval(pollTimer);
    render();
  }

  async function refreshSnapshot(environment) {
    if (pendingSnapshots.has(environment)) return pendingSnapshots.get(environment);
    const request = (async () => {
      const response = environment === futuresBook ? await bridge.futuresAutoSnapshot()
        : environment === autoBook ? await bridge.autoSnapshot() : await bridge.snapshot(environment);
      if (!response || !response.ok) throw new Error(errorMessage(response && response.error));
      acceptSnapshot(response.snapshot, environment);
      if (environment === autoBook) autoSnapshotError = "";
    })();
    pendingSnapshots.set(environment, request);
    try {
      await request;
    } finally {
      pendingSnapshots.delete(environment);
    }
  }

  async function refreshExchangeResults(environment) {
    if (!["live", "bybit-demo"].includes(environment)
        || typeof bridge?.exchangeSnapshot !== "function"
        || exchangeResultsPending.has(environment)
        || Date.now() - (exchangeResultsRequested.get(environment) ?? 0) < 5000) return;
    exchangeResultsRequested.set(environment, Date.now());
    exchangeResultsPending.add(environment);
    try {
      const venue = environment === "live" ? "live-trading" : "demo-trading";
      const replies = await Promise.all(["spot", "futures"].map(market => bridge.exchangeSnapshot(venue, market)));
      if (replies.some(reply => !reply?.ok || !reply.snapshot?.performance)) {
        throw new Error("Nie udało się odczytać historii automatu.");
      }
      exchangeResults.set(environment, replies.map(reply => reply.snapshot.performance));
    } catch {
      exchangeResults.delete(environment);
    } finally {
      exchangeResultsPending.delete(environment);
    }
  }

  async function poll() {
    if (polling || closed || !bridge || terminal()) return;
    polling = true;
    const environment = activeEnvironment;
    try {
      acceptStatus(await bridge.status());
      if (ready() && environment === exchangeBook) {
        const accountEnvironment = window.poloqpExchange?.accountEnvironment;
        if (accountEnvironment) await refreshSnapshot(accountEnvironment).catch(error => {
          accountRequests[accountEnvironment].error = errorMessage(error);
        });
      } else if (ready() && !(environment === autoBook && busy)
          && !(environment === futuresBook && window.poloqpFutures?.busy)) {
        if (environment === autoBook) {
          await refreshSnapshot(environment).catch(error => { autoSnapshotError = errorMessage(error); });
        } else {
          await refreshSnapshot(environment);
          if (environment === "live" || environment === "bybit-demo") await refreshExchangeResults(environment);
        }
      }
    } catch (error) {
      engineStatus = { state: "failed", message: errorMessage(error) };
      window.clearInterval(pollTimer);
    } finally {
      polling = false;
      if (!closed) render();
    }
  }

  function loadFields() {
    const draft = activeDraft();
    if (!draft) return;
    if (displayedConfig === draft.config) return;
    for (const [field, id] of Object.entries(fields)) {
      if (field === "auto") $(id).checked = draft.config[field] === true;
      else $(id).value = String(draft.config[field]);
    }
    displayedConfig = draft.config;
  }

  function captureDraft() {
    const draft = activeDraft();
    if (!draft) return;
    const config = {};
    for (const [field, id] of Object.entries(fields)) {
      config[field] = field === "auto" ? $(id).checked
        : ["strategy", "risk"].includes(field) ? $(id).value
          : field === "size" ? $(id).valueAsNumber : Number($(id).value);
    }
    draft.config = config;
    displayedConfig = config;
    const saved = activeSnapshot().configs[activeMarket];
    draft.dirty = Object.keys(fields).some(field => saved[field] !== config[field]);
    renderControls();
  }

  async function command(method, args, successMessage, onSuccess) {
    if (busy || !ready()) return;
    const environment = activeEnvironment;
    const market = activeMarket;
    if (environment === "paper-market" && ["open", "close"].includes(method) && quoteStatus(activeSnapshot()) !== "fresh") {
      render();
      return;
    }
    busy = true;
    recordMessage(environment, market, "Wykonywanie operacji…");
    ui?.record("Wykonywanie operacji…", "pending");
    renderControls();
    try {
      const response = await bridge[method](environment, ...args);
      if (!response || !response.ok) throw new Error(errorMessage(response && response.error));
      acceptSnapshot(response.snapshot, environment);
      if (onSuccess) onSuccess(response.snapshot, environment, market);
      recordMessage(environment, market, successMessage);
    } catch (error) {
      recordMessage(environment, market, errorMessage(error), true);
    } finally {
      busy = false;
      render();
    }
  }

  async function refreshPrivateAccount(environment) {
    if (!ready() || !Object.hasOwn(accountRequests, environment) || privateAccountView(environment).status === "refreshing") return;
    const request = accountRequests[environment];
    request.pending = true;
    request.error = "";
    render();
    ui?.record("Odczytywanie sald i pozycji Bybit…", "pending");
    try {
      const response = await bridge.refreshAccount(environment);
      if (!response || !response.ok) throw new Error(errorMessage(response && response.error));
      acceptSnapshot(response.snapshot, environment);
    } catch (error) {
      request.error = errorMessage(error);
      ui?.record(request.error, "error");
    } finally {
      request.pending = false;
      if (!closed) render();
    }
  }

  async function autoCommand(method, ...args) {
    if (busy || !ready() || activeEnvironment !== autoBook) return;
    busy = true;
    messages.delete(key(autoBook, "spot"));
    const pending = { autoStart: "Uruchamianie automatu i pobieranie rynku…", autoStop: "Zatrzymywanie automatu…", autoConfigure: "Zapisywanie poziomu ryzyka…" };
    ui?.record(pending[method], "pending");
    render();
    try {
      const response = await bridge[method](...args);
      if (!response || !response.ok) throw new Error(errorMessage(response && response.error));
      acceptSnapshot(response.snapshot, autoBook);
      const complete = { autoStart: "Automat uruchomiony. Oczekiwanie na analizę rynku.", autoStop: "Automat zatrzymany. Pozycje pozostają zapisane.", autoConfigure: "Poziom ryzyka zapisano." };
      ui?.record(complete[method]);
    } catch (error) {
      recordMessage(autoBook, "spot", errorMessage(error), true);
    } finally {
      busy = false;
      if (!closed) render();
    }
  }

  function renderStatus() {
    const labels = { starting: "Uruchamianie silnika", ready: "Silnik gotowy", failed: "Silnik niedostępny", stopping: "Zatrzymywanie silnika" };
    $("engine-badge").textContent = labels[engineStatus.state];
    $("engine-badge").className = "badge " + engineStatus.state;
    $("engine-status").className = "engine-status " + engineStatus.state;
    $("engine-status").textContent = engineStatus.message || labels[engineStatus.state];
    $("workspace-engine-status").textContent = $("engine-status").textContent;
    $("workspace-engine-status").dataset.state = engineStatus.state;
  }

  function renderControls() {
    const snapshot = activeSnapshot();
    const draft = activeDraft();
    const paper = paperBooks.includes(activeEnvironment);
    const marketPaper = activeEnvironment === "paper-market";
    const account = snapshot?.accounts?.[activeMarket];
    const risk = snapshot?.risks?.[activeMarket];
    const running = Boolean(snapshot?.running?.[activeMarket]);
    const available = ready() && !busy && Boolean(snapshot);
    const paperAvailable = available && paper && snapshot.capabilities.canTrade;
    const status = marketPaper ? quoteStatus(snapshot) : null;
    const tradeAllowed = paperAvailable && (!marketPaper || status === "fresh");
    const dirty = Boolean(draft && draft.dirty);
    const position = Boolean(account && account.position);
    const canEnter = tradeAllowed && !snapshot.halted && !dirty && !position && Boolean(risk && risk.allowed);
    for (const environment of environments) $(environment + "-tab").disabled = busy;
    $("market").disabled = busy;
    $("settings-fields").hidden = !draft;
    $("settings-fields").disabled = !available || !draft;
    $("save").disabled = !available || !dirty;
    $("discard").disabled = !available || !dirty;
    $("config-state").textContent = !draft ? "Wczytywanie" : dirty ? "Niezapisane zmiany" : "Zapisano";
    $("config-state").className = "config-state" + (dirty ? " unsaved" : "");
    $("config-note").textContent = dirty
      ? "Zmiany czekają na zapis. Silnik używa zapisanych ustawień."
      : !draft ? "Wczytywanie ustawień wybranego środowiska i rynku…"
        : "Ustawienia zapisane osobno: " + names[activeEnvironment] + " · " + markets[activeMarket] + ".";
    $("run").textContent = (running ? "Wstrzymaj " : "Uruchom ") + (marketPaper ? "odświeżanie" : "rynek");
    $("run").disabled = !paperAvailable || (!running && (snapshot.halted || dirty));
    $("step").textContent = marketPaper ? "Pobierz notowanie" : "Następny krok";
    $("step").disabled = !paperAvailable || running || (marketPaper ? status === "loading" : dirty && !snapshot.halted);
    $("long").textContent = activeMarket === "spot" ? "Kup" : "Long";
    $("long").disabled = !canEnter;
    $("short").hidden = activeMarket === "spot";
    $("short").disabled = !canEnter || activeMarket === "spot";
    $("close").disabled = !tradeAllowed || !position;
    $("leverage-field").hidden = activeMarket === "spot";
    $("kill").disabled = !available || !paper;
    $("arm").disabled = !available || !paper || !snapshot.halted;
    const tradeCount = Array.isArray(account?.trades) ? account.trades.length : 0;
    const page = historyPage();
    $("history-prev").disabled = busy || !paper || page === 0;
    $("history-next").disabled = busy || !paper || (page + 1) * historyPageSize >= tradeCount;
    const accountRead = snapshot?.accountRead ?? snapshot?.demo;
    $("demo-refresh").disabled = !available || !Object.hasOwn(accountRequests, activeEnvironment)
      || !accountRead || privateAccountView(activeEnvironment).status === "refreshing";
    const message = messages.get(key(activeEnvironment, activeMarket));
    $("action-status").textContent = message ? message.text : "";
    $("action-status").className = "action-status muted" + (message && message.error ? " error" : "");
  }

  function renderConnectionStatus(name, status, label, detail) {
    const element = $(name + "-status");
    element.dataset.status = status;
    if (element.textContent !== label) element.textContent = label;
    const message = $(name + "-message");
    message.textContent = detail;
    message.hidden = !detail;
  }

  function renderTime(id, value) {
    const element = $(id);
    const time = new Date(Number.isFinite(value) ? value : NaN);
    if (Number.isFinite(time.getTime())) {
      element.dateTime = time.toISOString();
      element.textContent = dateFormat.format(time);
    } else {
      element.removeAttribute("datetime");
      element.textContent = "—";
    }
  }

  function renderQuote(snapshot) {
    const quote = snapshot?.quotes?.[activeMarket];
    const feed = snapshot?.feed?.[activeMarket];
    const status = quoteStatus(snapshot);
    let detail = feed?.message || "Pobierz notowanie ręcznie lub uruchom odświeżanie.";
    if (status === "stale" && feed?.status === "fresh") detail = "Upłynął czas ważności ostatniego odczytu.";
    if (quote && status !== "fresh") detail += " Wyświetlany kurs pochodzi z ostatniego odczytu. Zlecenia czekają na aktualne notowanie.";
    renderConnectionStatus("quote", status, quoteLabels[status], detail);
    $("quote-bid").textContent = money(quote?.bid);
    $("quote-ask").textContent = money(quote?.ask);
    renderTime("quote-time", quote?.time);
    if (status === "fresh") quoteExpiryTimer = window.setTimeout(render, Math.max(0, feed.expiresAt - Date.now()));
  }

  const demoDecimal = value => typeof value === "string" && value ? i18n?.language === "en" ? value : value.replace(".", ",") : "—";

  function renderTable(id, rows) {
    const table = $(id);
    table.hidden = !rows.length;
    $(id + "-empty").hidden = Boolean(rows.length);
    const body = table.tBodies[0];
    body.replaceChildren();
    for (const values of rows) {
      const row = body.insertRow();
      for (const value of values) row.insertCell().textContent = value;
    }
  }

  function renderDemo() {
    const view = privateAccountView(activeEnvironment);
    renderConnectionStatus("demo", view.status, demoLabels[view.status], view.message || "");
    const account = view.account;
    $("demo-panel").dataset.environment = activeEnvironment;
    $("demo-heading").textContent = activeEnvironment === "live" ? "Rzeczywiste konto Bybit Live" : "Konto Bybit Demo";
    $("account-configure").textContent = activeEnvironment === "live" ? "Skonfiguruj API Live" : "API do podglądu konta";
    $("demo-positions-heading").textContent = activeEnvironment === "live"
      ? "Otwarte pozycje kontraktów USDT" : "Otwarte pozycje BTCUSDT Futures";
    $("demo-account").hidden = !account;
    const toAmount = value => value === null || value === undefined || value === ""
      || !Number.isFinite(Number(value)) ? null : Number(value);
    const withCurrency = (value, currency) => Number.isFinite(value) ? number(value) + " " + currency : "—";
    const usdt = Array.isArray(account?.coins) ? account.coins.find(coin => coin.coin === "USDT") : null;
    const openPnl = Array.isArray(account?.positions) && account.positions.every(position =>
      toAmount(position.unrealisedPnl) !== null)
      ? account.positions.reduce((sum, position) => sum + Number(position.unrealisedPnl), 0) : null;
    const portfolioEquity = toAmount(account?.equityUsd);
    $("account-summary-equity").textContent = withCurrency(portfolioEquity, "USD");
    $("account-summary-usdt").textContent = withCurrency(toAmount(usdt?.walletBalance), "USDT");
    $("account-summary-unrealized").textContent = withCurrency(openPnl, "USDT");
    const results = exchangeResults.get(activeEnvironment);
    const complete = Array.isArray(results) && results.length === 2
      && results.every(item => Number.isFinite(item.realizedPnl) && Number.isFinite(item.fees) && Number.isFinite(item.funding));
    const sum = field => complete ? results.reduce((total, item) => total + item[field], 0) : null;
    for (const [id, value] of Object.entries({ realized: sum("realizedPnl"), fees: sum("fees"), funding: sum("funding") })) {
      $("account-summary-" + id).textContent = withCurrency(value, "USDT");
      if (id === "realized") $("account-summary-" + id).className =
        value === null ? "" : value < 0 ? "negative" : value > 0 ? "positive" : "";
    }
    window.poloqpFinancial?.metric("account-summary-unrealized", openPnl);
    window.poloqpFinancial?.metric("account-summary-realized", sum("realizedPnl"));
    window.poloqpFinancial?.metric("account-summary-fees", sum("fees"), "cost");
    window.poloqpFinancial?.metric("account-summary-funding", sum("funding"));
    const pending = results?.some(item => item.fundingPending || item.pending || item.limitedHistory);
    $("account-summary-note").textContent =
      "Wartość konta i saldo USDT pochodzą z ostatniego odczytu Bybit. Otwarty P&L dotyczy "
      + (activeEnvironment === "live" ? "odczytanych pozycji Futures USDT." : "wyłącznie odczytanej pozycji Demo BTCUSDT.")
      + " Wynik netto, prowizje i funding dotyczą lokalnej historii automatu Spot i Futures, a nie wszystkich transakcji rachunku."
      + " Dane automatu mogą należeć do innego klucza lub subkonta niż odczyt salda."
      + (pending ? " Historia albo rozliczenie są częściowe lub w toku." : "");
    if (!account) return;
    $("demo-equity").textContent = account.equityUsd == null ? "—" : demoDecimal(account.equityUsd) + " USD";
    renderTime("demo-updated", account.time);
    renderTable("demo-coins", account.coins.map(coin => [
      coin.coin, demoDecimal(coin.walletBalance), demoDecimal(coin.equity)
    ]));
    renderTable("demo-positions", account.positions.map(position => [
      position.symbol, position.side === "Buy" ? "Long" : "Short", demoDecimal(position.size),
      demoDecimal(position.avgPrice), demoDecimal(position.markPrice), demoDecimal(position.unrealisedPnl)
    ]));
  }

  function renderAuto(snapshot) {
    const status = snapshot?.status ?? "stopped";
    const running = snapshot?.running === true;
    const available = ready() && !busy && Boolean(snapshot);
    const operationMessage = messages.get(key(autoBook, "spot"));
    const error = (operationMessage?.error ? operationMessage.text : "") || autoSnapshotError;
    const detail = snapshot?.message || "";
    const label = snapshot ? autoLabels[status] : "Oczekiwanie na stan automatu";
    $("auto-status").dataset.status = status;
    if ($("auto-status").textContent !== label) $("auto-status").textContent = label;
    if ($("auto-message").textContent !== detail) $("auto-message").textContent = detail;
    $("auto-error").hidden = !error;
    if ($("auto-error").textContent !== error) $("auto-error").textContent = error;
    $("auto-risk").disabled = !available || running || Boolean(autoSnapshotError);
    if (snapshot && !busy) $("auto-risk").value = snapshot.risk;
    $("auto-start").disabled = !available || running || Boolean(autoSnapshotError);
    $("auto-start").textContent = status === "halted" ? "Wznów po zatrzymaniu" : "Uruchom automat";
    $("auto-stop").disabled = !available || !running;

    const limits = snapshot?.limits;
    $("auto-loss-budget").textContent = percent(limits?.riskPct);
    $("auto-position-limit").textContent = count(limits?.maxPositions);
    $("auto-exposure-limit").textContent = percent(limits?.exposurePct);
    $("auto-drawdown-limit").textContent = percent(limits?.drawdownPct);
    $("auto-cash").textContent = money(snapshot?.cash);
    $("auto-equity").textContent = money(snapshot?.equity);
    $("auto-realized").textContent = money(snapshot?.realized);
    window.poloqpFinancial?.metric("auto-realized", snapshot?.realized);
    const openResult = window.poloqpFinancial?.sumOpen(snapshot?.positions);
    $("auto-unrealized").textContent = money(openResult);
    window.poloqpFinancial?.metric("auto-unrealized", openResult);
    $("auto-fees").textContent = money(snapshot?.fees);
    $("auto-drawdown").textContent = percent(snapshot?.drawdownPct);
    window.poloqpFinancial?.metric("auto-fees", snapshot?.fees, "cost");
    window.poloqpFinancial?.metric("auto-drawdown", snapshot?.drawdownPct, "drawdown");

    const market = snapshot?.market;
    renderTime("auto-market-time", market?.time);
    $("auto-market-total").textContent = count(market?.total);
    $("auto-market-eligible").textContent = market?.eligible > 0
      ? count(market.scanned) + " / " + count(market.eligible) : "—";
    $("auto-market-analyzed").textContent = count(market?.analyzed);
    renderTable("auto-candidates", (snapshot?.candidates || []).map(candidate => [
      candidate.symbol, candidate.strategy || "—", number(candidate.flow?.buyUsdt), number(candidate.flow?.sellUsdt),
      percent(Number.isFinite(candidate.flow?.imbalance) ? 100 * candidate.flow.imbalance : null),
      percent(candidate.netPct), percent(candidate.costPct), count(candidate.validationTrades),
      percent(candidate.validationNetPct), candidate.reason || (candidate.eligible ? "Spełnia warunki" : "Pominięta")
    ]));
    window.poloqpFinancial?.table("auto-candidates", 4,
      (snapshot?.candidates ?? []).map(candidate =>
        Number.isFinite(candidate.flow?.imbalance) ? candidate.flow.imbalance : null));
    window.poloqpFinancial?.table("auto-candidates", 5,
      (snapshot?.candidates ?? []).map(candidate => candidate.netPct));
    window.poloqpFinancial?.table("auto-candidates", 6,
      (snapshot?.candidates ?? []).map(candidate => candidate.costPct), "cost");
    renderTable("auto-positions", (snapshot?.positions || []).map(position => [
      position.symbol, date(position.openedAt), price(position.qty), price(position.entry), price(position.mark),
      price(position.stop) + " / " + price(position.take), number(position.net)
    ]));
    renderTable("auto-trades", (snapshot?.trades || []).map(trade => [
      trade.symbol, date(trade.closedAt), price(trade.entry), price(trade.exit),
      number(trade.fees), number(trade.pnl), trade.reason
    ]));
    window.poloqpFinancial?.table("auto-trades", 4, (snapshot?.trades ?? []).map(trade => trade.fees), "cost");
    window.poloqpFinancial?.table("auto-trades", 5, (snapshot?.trades ?? []).map(trade => trade.pnl));
    window.poloqpFinancial?.table("auto-positions", 7, (snapshot?.positions ?? []).map(position => position.net));

    renderTime("auto-news-time", market?.newsTime);
    const news = snapshot?.news || [];
    const list = $("auto-news");
    list.hidden = !news.length;
    $("auto-news-empty").hidden = Boolean(news.length);
    list.replaceChildren();
    for (const article of news) {
      const item = document.createElement("li");
      const title = document.createElement("strong");
      title.textContent = article.title;
      const attribution = document.createElement("small");
      attribution.textContent = article.source + " · " + date(article.time);
      item.append(title, attribution);
      list.append(item);
    }
  }

  function draw(prices) {
    const canvas = $("chart");
    const marketPaper = activeEnvironment === "paper-market";
    const values = Array.isArray(prices) ? prices.filter(Number.isFinite) : [];
    const source = marketPaper ? "Kurs ostatniej transakcji z Bybit" : "Sztuczna cena BTC";
    canvas.hidden = marketPaper && !values.length;
    canvas.setAttribute("aria-label", values.length ? source + " · " + money(values.at(-1)) + " · punktów: " + values.length : source);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(ratio, ratio);
    if (!values.length) return;
    const minimum = Math.min(...values);
    const maximum = Math.max(...values);
    const padding = Math.max((maximum - minimum) * .1, 50);
    const low = minimum - padding;
    const high = maximum + padding;
    ctx.strokeStyle = "#283548";
    ctx.beginPath();
    for (let index = 0; index <= 4; index++) {
      const y = 12 + (height - 24) * index / 4;
      ctx.moveTo(8, y);
      ctx.lineTo(width - 8, y);
    }
    ctx.stroke();
    ctx.strokeStyle = "#75ebbb";
    ctx.fillStyle = "#75ebbb";
    ctx.lineWidth = 2;
    ctx.beginPath();
    values.forEach((value, index) => {
      const x = 8 + (width - 16) * index / Math.max(values.length - 1, 1);
      const y = 12 + (height - 24) * (high - value) / (high - low);
      if (index) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
      if (index === values.length - 1) ctx.fillRect(x - 2, y - 2, 4, 4);
    });
    ctx.stroke();
  }

  function renderAccount(snapshot) {
    const marketPaper = activeEnvironment === "paper-market";
    const account = snapshot?.accounts?.[activeMarket];
    const figures = snapshot?.figures?.[activeMarket];
    const risk = snapshot?.risks?.[activeMarket];
    const fresh = !marketPaper || quoteStatus(snapshot) === "fresh";
    const price = marketPaper ? snapshot?.quotes?.[activeMarket]?.price : account?.price;
    for (const [id, value] of Object.entries({ cash: account && account.cash, equity: figures && figures.equity,
      realized: figures && figures.realized, unrealized: figures && figures.unrealized, fees: figures && figures.fees, price })) $(id).textContent = money(value);
    $("drawdown").textContent = percent(risk && risk.drawdownPct);
    window.poloqpFinancial?.metric("fees", figures?.fees, "cost");
    window.poloqpFinancial?.metric("drawdown", risk?.drawdownPct, "drawdown");
    for (const id of ["realized", "unrealized"]) {
      const value = figures && figures[id];
      $(id).className = Number.isFinite(value) && value < 0 ? "negative" : Number.isFinite(value) && value > 0 ? "positive" : "";
    }
    $("tick").hidden = marketPaper;
    $("tick").textContent = account ? "Krok symulacji: " + account.step : "Oczekiwanie na dane.";
    const position = account && account.position;
    $("position").textContent = position ? [
      sideName(position.side, activeMarket) + (activeMarket === "futures" ? " " + position.multiplier + "×" : ""),
      money(position.size), "Wejście " + number(position.entry), "SL " + number(position.stop), "TP " + number(position.take),
      "P&L netto* " + money(figures && figures.unrealized)
    ].join(" · ") : account ? "Brak otwartej pozycji." : "Oczekiwanie na stan pozycji…";
    const canEnter = Boolean(risk?.allowed) && !snapshot.halted && fresh;
    let riskState = "Oczekiwanie na ocenę ryzyka silnika…";
    if (snapshot?.halted) riskState = "Awaryjne zatrzymanie blokuje nowe wejścia.";
    else if (!fresh) riskState = "Nowe wejścia wymagają aktualnego notowania Bybit.";
    else if (risk) riskState = canEnter ? "Ocena ryzyka pozwala na nowe wejścia." : "Nowe wejścia wstrzymane.";
    const riskDetails = [riskState];
    if (risk) {
      const saved = snapshot.configs[activeMarket];
      riskDetails.push(...(risk.reasons || []),
        "Strata sesji: " + percent(risk.sessionLossPct) + " / " + saved.sessionLossPct + "%",
        "Obsunięcie: " + percent(risk.drawdownPct) + " / " + saved.drawdownPct + "%",
        "Zmienność na krok: " + percent(risk.volatilityPct) + " / " + saved.volatilityPct + "%");
    }
    $("risk-report").textContent = riskDetails.join(" · ");
    $("risk-report").className = "risk-report" + (canEnter ? " risk-ok" : risk || !fresh || snapshot?.halted ? " risk-blocked" : "");
    const trades = account && Array.isArray(account.trades) ? account.trades : [];
    $("history").hidden = !trades.length;
    $("empty-history").hidden = Boolean(trades.length);
    $("empty-history").textContent = account ? "Brak zamkniętych transakcji dla " + markets[activeMarket] + "." : "Oczekiwanie na historię…";
    const body = $("history").tBodies[0];
    body.replaceChildren();
    const pageCount = Math.max(1, Math.ceil(trades.length / historyPageSize));
    const page = Math.min(historyPage(), pageCount - 1);
    if (account) historyPages.set(key(activeEnvironment, activeMarket), page);
    $("history-pagination").hidden = trades.length <= historyPageSize;
    $("history-page").textContent = "Strona " + (page + 1) + " z " + pageCount + " · transakcji: " + trades.length;
    for (const trade of trades.slice(page * historyPageSize, (page + 1) * historyPageSize)) {
      const row = body.insertRow();
      [trade.step, sideName(trade.side, activeMarket), number(trade.entry), number(trade.exit),
        number(trade.grossPnl), number(trade.fees), number(trade.pnl), trade.reason]
        .forEach(value => { row.insertCell().textContent = value; });
      row.cells[6].className = trade.pnl < 0 ? "negative" : trade.pnl > 0 ? "positive" : "";
    }
    draw(account && account.prices);
  }

  function render() {
    window.clearTimeout(quoteExpiryTimer);
    renderStatus();
    window.poloqpDemoOrders?.update(activeEnvironment, engineStatus);
    const snapshot = activeSnapshot();
    const paper = paperBooks.includes(activeEnvironment);
    const marketPaper = activeEnvironment === "paper-market";
    const demo = activeEnvironment === "bybit-demo";
    for (const environment of environments) {
      const selected = environment === activeEnvironment;
      $(environment + "-tab").disabled = busy;
      $(environment + "-tab").classList.toggle("active", selected);
      $(environment + "-tab").setAttribute("aria-pressed", String(selected));
    }
    const auto = activeEnvironment === autoBook;
    const exchange = activeEnvironment === exchangeBook;
    $("standard-dashboard").hidden = auto || activeEnvironment === futuresBook || exchange;
    $("auto-panel").hidden = !auto;
    window.poloqpSpotStudy?.update(auto, ready());
    window.poloqpFutures?.update(activeEnvironment, snapshot, engineStatus);
    window.poloqpExchange?.update(exchange, engineStatus, accountPreview);
    window.poloqpModelSettings?.update("paper-spot-model", auto
      ? { environment: autoBook, market: "spot", ready: ready(), running: snapshot?.running } : null);
    window.poloqpModelSettings?.update("paper-futures-model", activeEnvironment === futuresBook
      ? { environment: futuresBook, market: "futures", ready: ready(), running: snapshot?.running } : null);
    window.poloqpNavigation?.update(activeEnvironment, ready(), busy);
    if (activeEnvironment === futuresBook || exchange) { ui?.update(activeEnvironment, snapshot, engineStatus); return; }
    if (auto) {
      renderAuto(snapshot);
      ui?.update(activeEnvironment, snapshot, engineStatus);
      return;
    }
    $("market").value = activeMarket;
    $("standard-market-controls").hidden = !paper;
    $("market-label").textContent = paper ? "Rynek" : "Rynek ustawień";
    $("environment-heading").textContent = names[activeEnvironment];
    $("market-states").hidden = !paper;
    $("environment-notice").textContent = notices[activeEnvironment];
    $("environment-notice").className = "environment-notice" + (activeEnvironment === "live" ? " exchange" : "");
    $("market-actions").hidden = !paper;
    $("safety-panel").hidden = !paper;
    $("metrics").hidden = !paper;
    $("paper-data").hidden = !paper;
    $("quote-panel").hidden = !marketPaper;
    $("demo-panel").hidden = !demo && activeEnvironment !== "live";
    $("exchange-data").hidden = true;
    $("strategy-panel").hidden = !paper;
    $("history-panel").hidden = !paper;
    $("order-note").hidden = !paper;
    $("order-actions").hidden = !paper;
    $("auto-label").textContent = marketPaper ? "Automatyczne wejścia po odczycie notowania"
      : paper ? "Automatyczne wejścia przy krokach symulacji" : "Automatyczne wejścia · tylko zapis ustawienia";
    if (paper) renderPaper(snapshot, marketPaper);
    if (demo || activeEnvironment === "live") renderDemo();
    if (activeEnvironment === "live") $("exchange-reason").textContent = snapshot?.capabilities.reason || "Wczytywanie ustawień środowiska…";
    loadFields();
    renderControls();
    ui?.update(activeEnvironment, snapshot, engineStatus);
  }

  function renderPaper(snapshot, marketPaper) {
    $("market-states").textContent = snapshot ? Object.entries(markets).map(([market, name]) =>
      name + " · " + (snapshot.running[market] ? marketPaper ? "odświeżanie co ok. 5 s" : "rynek uruchomiony" : "wstrzymany")
      + " · " + i18n.text(snapshot.configs[market].auto ? "automatyczne zlecenia włączone" : "automatyczne zlecenia wyłączone")
    ).join("  |  ") : "Wczytywanie stanu rynków…";
    $("safety-panel").className = "safety-panel" + (snapshot?.halted ? " halted" : "");
    $("safety-heading").textContent = !snapshot ? "Wczytywanie blokady Paper…" : snapshot.halted
      ? "Ten rachunek Paper jest zatrzymany awaryjnie" : "Awaryjna blokada jest wyłączona";
    $("safety-detail").textContent = snapshot?.halted
      ? (marketPaper ? "Możesz pobrać aktualne notowanie, aby ręcznie zamknąć pozycję lub sprawdzić SL/TP. "
        : "Możesz ręcznie zamknąć pozycję lub wykonać krok dla SL/TP. ")
        + "Odblokowanie dotyczy wyłącznie tego rachunku Paper i pozostawia oba rynki wstrzymane."
      : "Awaryjne zatrzymanie wstrzymuje wszystkie rachunki Paper, w tym Auto Paper, oraz blokuje nowe wejścia.";
    $("price-source").textContent = marketPaper ? "Ostatnia transakcja · Bybit" : "Sztuczny kurs · lokalna symulacja";
    $("order-note").textContent = marketPaper
      ? "Symulacja kupuje po cenie ask i sprzedaje po cenie bid. Pobranie notowania może otworzyć pozycję przy zapisanym trybie automatycznym."
      : "Silnik ogranicza pozycję według zapisanego ryzyka i środków. Automat może otworzyć pozycję także po użyciu „Następny krok”. Najpierw zapisz zmiany ustawień.";
    if (snapshot && !snapshot.configs[activeMarket].auto) {
      $("order-note").textContent = "Automatyczne zlecenia są wyłączone. Uruchomienie rynku odświeża ceny. Aby włączyć automatyczne wejścia, zaznacz je w ustawieniach strategii i zapisz ustawienia.";
    }
    $("revision").textContent = snapshot ? "Rewizja zapisu " + snapshot.revision : "";
    $("history-note").textContent = "* Niezrealizowany P&L uwzględnia prowizję wejścia i szacowaną prowizję wyjścia. "
      + (marketPaper ? "Model wykonania pomija płynność, poślizg, finansowanie (funding), likwidację i depozyt utrzymania."
        : "Model syntetyczny pomija spread, poślizg, finansowanie (funding), likwidację i depozyt utrzymania.");
    if (marketPaper) renderQuote(snapshot);
    renderAccount(snapshot);
  }

  function select(environment, market) {
    window.poloqpNavigation?.close();
    activeEnvironment = environment;
    activeMarket = market;
    displayedConfig = null;
    marketSelections[environment] = market;
    render();
    if (ready() && environment !== exchangeBook) refreshSnapshot(environment).catch(error => {
      if (environment === autoBook) autoSnapshotError = errorMessage(error);
      else recordMessage(environment, market, errorMessage(error), true);
    }).finally(() => { if (!closed) render(); });
  }

  for (const environment of environments) {
    $(environment + "-tab").addEventListener("click", () => select(environment, marketSelections[environment]));
  }
  $("market").addEventListener("change", () => select(activeEnvironment, $("market").value));
  $("open-exchange-auto").addEventListener("click", () => {
    window.poloqpExchange?.selectEnvironment(activeEnvironment === "live" ? "live-trading" : "demo-trading");
    select(exchangeBook, "spot");
    $(exchangeBook + "-tab").focus();
  });
  for (const id of Object.values(fields)) $(id).addEventListener("input", captureDraft);
  $("settings-form").addEventListener("submit", event => {
    event.preventDefault();
    if (!$("settings-form").reportValidity()) return;
    const draft = activeDraft();
    if (!draft || !draft.dirty || !Number.isFinite(draft.config.size) || draft.config.size < 1) return;
    const config = { ...draft.config };
    command("configure", [activeMarket, config], "Ustawienia zapisano.", (snapshot, environment, market) => {
      drafts.set(key(environment, market), { config: { ...snapshot.configs[market] }, dirty: false });
    });
  });
  $("discard").addEventListener("click", () => {
    const snapshot = activeSnapshot();
    if (!snapshot || busy) return;
    drafts.set(key(activeEnvironment, activeMarket), { config: { ...snapshot.configs[activeMarket] }, dirty: false });
    render();
  });
  $("step").addEventListener("click", () => command("step", [activeMarket], activeEnvironment === "paper-market"
    ? "Zlecono pobranie notowania Bybit." : "Wykonano krok symulacji."));
  $("run").addEventListener("click", () => {
    const snapshot = activeSnapshot();
    if (!snapshot) return;
    const enabled = !snapshot.running[activeMarket];
    const message = activeEnvironment === "paper-market"
      ? enabled ? "Uruchomiono odświeżanie notowań co około 5 s." : "Wstrzymano odświeżanie notowań."
      : enabled ? "Uruchomiono rynek. Silnik działa również po zamknięciu okna do zasobnika." : "Wstrzymano rynek.";
    command("run", [activeMarket, enabled], message);
  });
  $("long").addEventListener("click", () => command("open", [activeMarket, "long"], "Otwarto pozycję w symulacji Paper."));
  $("short").addEventListener("click", () => command("open", [activeMarket, "short"], "Otwarto pozycję Short w symulacji Paper."));
  $("close").addEventListener("click", () => command("close", [activeMarket], "Zamknięto pozycję w symulacji Paper."));
  $("kill").addEventListener("click", () => command("kill", [], "Awaryjnie zatrzymano wszystkie rachunki Paper.", (_snapshot, environment) => {
    snapshots.delete(paperBooks.find(book => book !== environment));
    snapshots.delete(autoBook);
  }));
  $("arm").addEventListener("click", () => command("arm", [], "Odblokowano wybrany rachunek Paper. Rynki pozostają wstrzymane."));
  $("demo-refresh").addEventListener("click", () => {
    if (!$("demo-refresh").disabled) void refreshPrivateAccount(activeEnvironment);
  });
  $("auto-risk").addEventListener("change", () => autoCommand("autoConfigure", $("auto-risk").value));
  $("auto-start").addEventListener("click", () => autoCommand("autoStart"));
  $("auto-stop").addEventListener("click", () => autoCommand("autoStop"));
  for (const [id, offset] of [["history-prev", -1], ["history-next", 1]]) {
    $(id).addEventListener("click", () => {
      historyPages.set(key(activeEnvironment, activeMarket), Math.max(0, historyPage() + offset));
      render();
    });
  }
  window.addEventListener("resize", () => {
    if (paperBooks.includes(activeEnvironment)) draw(activeSnapshot()?.accounts?.[activeMarket]?.prices);
  });
  window.addEventListener("poloqp-language", () => { updateFormats(); render(); });
  window.addEventListener("poloqp-account", event => {
    const { environment, snapshot } = event.detail;
    acceptSnapshot(snapshot, environment);
    if (activeEnvironment === environment || activeEnvironment === exchangeBook) render();
  });
  window.addEventListener("poloqp-futures-snapshot", event => {
    acceptSnapshot(event.detail, futuresBook);
    if (activeEnvironment === futuresBook) render();
  });
  window.addEventListener("beforeunload", () => {
    closed = true;
    window.clearInterval(pollTimer);
    window.clearTimeout(quoteExpiryTimer);
    if (typeof unsubscribe === "function") unsubscribe();
  });

  render();
  const methods = ["snapshot", "configure", "open", "close", "step", "run", "kill", "arm", "refreshDemo",
    "status", "onStatus", "autoSnapshot", "autoConfigure", "autoStart", "autoStop",
    "futuresAutoSnapshot", "futuresAutoConfigure", "futuresAutoStart", "futuresAutoStop", "futuresAutoNewRiskSession"];
  if (!bridge || methods.some(method => typeof bridge[method] !== "function")) {
    engineStatus = { state: "failed", message: "Brak bezpiecznego połączenia z silnikiem aplikacji. Uruchom panel przez aplikację Windows." };
    render();
    return;
  }
  try {
    unsubscribe = bridge.onStatus(status => {
      try { acceptStatus(status); }
      catch (error) { engineStatus = { state: "failed", message: errorMessage(error) }; render(); }
    });
  } catch (error) {
    engineStatus = { state: "failed", message: errorMessage(error) };
    render();
  }
  poll();
  if (!terminal()) pollTimer = window.setInterval(poll, 1000);
})();
