"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const bridge = window.poloqp;
  const i18n = window.poloqpI18n;
  const settingsFields = {
    minTurnover: "setting-turnover", maxSpreadPct: "setting-spread", analysisSize: "setting-pairs",
    stopPct: "setting-stop", takePct: "setting-take", maxHoldMinutes: "setting-hold"
  };
  const history = [];
  const charts = new Map();
  let appState = null;
  let initialized = false;
  let engineReady = false;
  let settingsBusy = false;
  let connectionBusy = false;
  let connectionCheck = null;
  let chartBusy = false;
  let chartFailure = "";
  let chartPoint = null;
  let lastChartSymbol = "BTCUSDT";
  let displayedChart = null;
  let lastOperation = null;
  let pendingAccountEnvironment = null;
  const accountResults = new Map();

  const locale = () => i18n?.locale ?? "pl-PL";
  const translated = text => i18n?.text(String(text)) ?? String(text);
  const localize = () => i18n?.apply(document);
  const errorText = error => error?.message || "Nie udało się wykonać operacji. Spróbuj ponownie.";
  const formattedDate = time => new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" }).format(time);
  const formattedPrice = value => new Intl.NumberFormat(locale(), { maximumSignificantDigits: 8 }).format(value);
  const symbol = () => $("chart-symbol").value || "BTCUSDT";

  function record(message, kind = "success", detail = "") {
    lastOperation = { message, detail, kind };
    const entry = { message, kind, time: Date.now() };
    if (history[0]?.message !== message || history[0]?.kind !== kind) history.unshift(entry);
    if (history.length > 60) history.length = 60;
    renderActivity();
  }

  function renderActivity() {
    if (lastOperation) {
      $("operation-feedback").hidden = false;
      $("operation-feedback").dataset.kind = lastOperation.kind;
      $("operation-title").textContent = translated(lastOperation.message);
      $("operation-detail").textContent = translated(lastOperation.detail);
    }
    const list = $("activity-list");
    list.replaceChildren();
    for (const entry of history) {
      const row = document.createElement("li");
      row.dataset.kind = entry.kind;
      const time = document.createElement("time");
      time.dateTime = new Date(entry.time).toISOString();
      time.textContent = new Intl.DateTimeFormat(locale(), { timeStyle: "medium" }).format(entry.time);
      const text = document.createElement("span");
      text.textContent = translated(entry.message);
      row.append(time, text);
      list.append(row);
    }
    localize();
  }

  function fillSettings(snapshot) {
    appState = snapshot;
    $("app-version").textContent = snapshot.version ? "v" + snapshot.version : "";
    $("app-language").value = snapshot.language;
    for (const [field, id] of Object.entries(settingsFields)) $(id).value = snapshot.settings[field];
    i18n?.setLanguage(snapshot.language);
    $("application-settings-fields").disabled = !engineReady;
    $("settings-feedback").textContent = "Ustawienia odczytane.";
    window.dispatchEvent(new CustomEvent("poloqp-language", { detail: snapshot.language }));
    renderActivity();
  }

  async function loadSettings() {
    try {
      const response = await bridge.appSettings();
      if (!response?.ok) throw response?.error;
      fillSettings(response.snapshot);
    } catch (error) {
      $("settings-feedback").textContent = errorText(error);
      record("Nie udało się odczytać ustawień.", "error", errorText(error));
    }
  }

  async function saveSettings(event) {
    event.preventDefault();
    if (settingsBusy || !engineReady || !$("application-settings-form").reportValidity()) return;
    settingsBusy = true;
    $("save-application-settings").disabled = true;
    $("settings-feedback").textContent = "Zapisywanie ustawień…";
    record("Zapisywanie ustawień…", "pending");
    try {
      const response = await bridge.saveAppSettings({
        language: $("app-language").value,
        settings: {
          minTurnover: $("setting-turnover").valueAsNumber,
          maxSpreadPct: $("setting-spread").valueAsNumber,
          analysisSize: $("setting-pairs").valueAsNumber
        }
      });
      if (!response?.ok) throw response?.error;
      fillSettings(response.snapshot);
      $("settings-feedback").textContent = "Ustawienia aplikacji zapisano.";
      record("Ustawienia aplikacji zapisano.");
    } catch (error) {
      $("settings-feedback").textContent = errorText(error);
      record("Nie zapisano ustawień aplikacji.", "error", errorText(error));
    } finally {
      settingsBusy = false;
      $("save-application-settings").disabled = !engineReady;
      localize();
    }
  }

  function renderConnection(state) {
    const configured = state?.configured === true;
    const editing = state?.status === "editing";
    const reading = state?.reading === true || state?.status === "refreshing";
    $("connection-status").textContent = editing ? "Oczekiwanie na zapis w oknie Windows…"
      : reading ? "Sprawdzanie połączenia z Bybit…" : configured ? "Klucz API jest zapisany w Windows." : "Klucz API nie został dodany.";
    $("connection-feedback").textContent = state?.message || "";
    $("connection-status").dataset.status = editing || reading ? "refreshing" : configured ? "ready" : "idle";
    $("connection-save").disabled = !engineReady || connectionBusy || editing;
    $("connection-remove").disabled = !engineReady || connectionBusy || editing || !configured;
    $("connection-test").disabled = !engineReady || connectionBusy || editing || reading;
    localize();
  }

  function observeAccount(environment, accountRead) {
    if (!accountRead) return;
    accountResults.set(environment, accountRead);
    if (environment !== pendingAccountEnvironment || accountRead.status === "refreshing") return;
    pendingAccountEnvironment = null;
    record(accountRead.message || (accountRead.status === "ready" ? "Odczyt konta gotowy" : "Dane konta niedostępne"),
      accountRead.status === "ready" ? "success" : "error");
  }

  async function connectionStatus() {
    if (!engineReady || !$("application-settings").open) return;
    const environment = $("connection-environment").value;
    try {
      const response = await bridge.connectionStatus(environment);
      if (!response?.ok) throw response?.error;
      let view = response.snapshot;
      if (environment === pendingAccountEnvironment || accountResults.has(environment)) {
        const accountResponse = await bridge.snapshot(environment);
        if (!accountResponse?.ok) throw accountResponse?.error;
        const accountRead = accountResponse.snapshot.accountRead ?? accountResponse.snapshot.demo;
        observeAccount(environment, accountRead);
        if (accountRead) view = { ...view, message: accountRead.message,
          reading: view.reading || accountRead.status === "refreshing" };
      }
      if ($("connection-environment").value === environment) renderConnection(view);
    } catch (error) {
      $("connection-feedback").textContent = errorText(error);
      localize();
    }
  }

  function openSettings(environment) {
    if (environment === "live" || environment === "bybit-demo") $("connection-environment").value = environment;
    if (!$("application-settings").open) $("application-settings").showModal();
    if (appState && !settingsBusy) fillSettings(appState);
    connectionStatus();
    localize();
  }

  async function manageConnection(action) {
    if (!engineReady || connectionBusy) return;
    const environment = $("connection-environment").value;
    connectionBusy = true;
    accountResults.delete(environment);
    if (pendingAccountEnvironment === environment) pendingAccountEnvironment = null;
    renderConnection({ status: "editing", message: "" });
    record(action === "save" ? "Otwieranie okna konfiguracji API Windows…" : "Usuwanie poświadczenia API…", "pending");
    try {
      const response = await bridge.manageConnection(environment, action);
      if (!response?.ok) throw response?.error;
      renderConnection(response.snapshot);
      if (response.snapshot?.status === "editing") {
        record("Uzupełnij klucz API w oknie Windows.", "pending");
      } else {
        record(action === "save" ? "Zakończono konfigurację API." : "Usunięto poświadczenie API.");
      }
    } catch (error) {
      record("Nie udało się zmienić połączenia API.", "error", errorText(error));
      $("connection-feedback").textContent = errorText(error);
    } finally {
      connectionBusy = false;
      await connectionStatus();
    }
  }

  async function testConnection() {
    if (!engineReady || connectionBusy) return;
    connectionBusy = true;
    $("connection-test").disabled = true;
    record("Sprawdzanie połączenia z Bybit…", "pending");
    try {
      const environment = $("connection-environment").value;
      pendingAccountEnvironment = environment;
      const response = await bridge.refreshAccount(environment);
      if (!response?.ok) throw response?.error;
      window.dispatchEvent(new CustomEvent("poloqp-account", { detail: { environment, snapshot: response.snapshot } }));
      observeAccount(environment, response.snapshot.accountRead ?? response.snapshot.demo);
      if (pendingAccountEnvironment) record("Zlecono odczyt rachunku Bybit.", "pending");
    } catch (error) {
      pendingAccountEnvironment = null;
      record("Nie udało się odczytać konta Bybit.", "error", errorText(error));
      $("connection-feedback").textContent = errorText(error);
    } finally {
      connectionBusy = false;
      await connectionStatus();
    }
  }

  function drawChart() {
    const canvas = $("market-chart");
    const context = canvas.getContext("2d");
    if (!context || canvas.clientWidth < 1) return;
    const ratio = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = 300;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.scale(ratio, ratio);
    context.clearRect(0, 0, width, height);
    const chart = charts.get(symbol());
    const candles = chart?.candles.slice(-96) ?? [];
    displayedChart = null;
    if (candles.length < 2) return;
    const inset = { left: 12, right: 90, top: 18, bottom: 32 };
    const innerWidth = width - inset.left - inset.right;
    const innerHeight = height - inset.top - inset.bottom;
    if (innerWidth <= 0) return;
    const lows = candles.map(item => item.close);
    const min = Math.min(...lows);
    const max = Math.max(...lows);
    const padding = Math.max((max - min) * 0.08, max * 0.0001);
    const bottom = min - padding;
    const top = max + padding;
    const x = index => inset.left + index / (candles.length - 1) * innerWidth;
    const y = value => inset.top + (top - value) / (top - bottom) * innerHeight;
    context.font = "12px system-ui";
    context.textBaseline = "middle";
    for (let row = 0; row <= 4; row++) {
      const value = bottom + (top - bottom) * row / 4;
      const at = y(value);
      context.strokeStyle = "#2c3b50";
      context.beginPath();
      context.moveTo(inset.left, at);
      context.lineTo(width - inset.right, at);
      context.stroke();
      context.fillStyle = "#a6b6c9";
      context.fillText(formattedPrice(value), width - inset.right + 8, at);
    }
    context.strokeStyle = "#75ebbb";
    context.lineWidth = 2;
    context.beginPath();
    candles.forEach((candle, index) => index === 0 ? context.moveTo(x(index), y(candle.close)) : context.lineTo(x(index), y(candle.close)));
    context.stroke();
    context.fillStyle = "#a6b6c9";
    context.textBaseline = "bottom";
    context.textAlign = "left";
    context.fillText(formattedDate(candles[0].time), inset.left, height);
    context.textAlign = "right";
    context.fillText(formattedDate(candles.at(-1).time), width - inset.right, height);
    context.textAlign = "left";
    displayedChart = { candles, inset, innerWidth, width };
    if (chartPoint !== null) {
      const index = Math.max(0, Math.min(candles.length - 1, chartPoint));
      context.fillStyle = "#e7edf5";
      context.beginPath();
      context.arc(x(index), y(candles[index].close), 4, 0, Math.PI * 2);
      context.fill();
    }
  }

  async function loadChart() {
    if (!engineReady || chartBusy) return;
    const requested = symbol();
    chartBusy = true;
    chartFailure = "";
    $("chart-refresh").disabled = true;
    $("chart-status").textContent = "Pobieranie świec Bybit…";
    record("Pobieranie wykresu rynku…", "pending", requested);
    localize();
    try {
      const response = await bridge.marketHistory(requested);
      if (!response?.ok) throw response?.error;
      const data = response.snapshot;
      if (data.symbol !== requested || !Array.isArray(data.candles) || data.candles.length < 2) throw new Error("Brak wystarczających danych do wykresu.");
      charts.set(requested, data);
      record("Wykres rynku odświeżony.", "success", requested);
    } catch (error) {
      chartFailure = errorText(error);
      record("Nie udało się pobrać wykresu.", "error", chartFailure);
    } finally {
      chartBusy = false;
      $("chart-refresh").disabled = !engineReady;
      renderChartStatus();
      drawChart();
    }
  }

  function renderChartStatus() {
    const chart = charts.get(symbol());
    $("chart-status").textContent = chartFailure || (chart
      ? translated("Ostatni odczyt") + " " + formattedDate(chart.time)
      : translated("Wybierz parę i odśwież wykres."));
    $("chart-status").className = "hint " + (chartFailure ? "negative" : "muted");
    localize();
  }

  function updateSymbols(snapshot) {
    const options = [...new Set(["BTCUSDT", ...(snapshot?.positions ?? []).map(item => item.symbol), ...(snapshot?.candidates ?? []).map(item => item.symbol)])];
    const old = symbol();
    const field = $("chart-symbol");
    if (Array.from(field.options).map(option => option.value).join(",") !== options.join(",")) {
      field.replaceChildren();
      for (const name of options) {
        const option = document.createElement("option");
        option.value = name;
        option.textContent = name;
        field.append(option);
      }
      field.value = options.includes(old) ? old : options[0];
    }
  }

  function update(environment, snapshot, status) {
    engineReady = status.state === "ready";
    $("application-settings-fields").disabled = !engineReady || settingsBusy;
    if (!initialized && engineReady && typeof bridge?.appSettings === "function") {
      initialized = true;
      loadSettings();
    }
    if (environment === "paper-auto") {
      updateSymbols(snapshot);
      if (engineReady && !charts.size && !chartBusy && !chartFailure) loadChart();
      else if (engineReady && document.visibilityState === "visible" && !chartBusy && !chartFailure
        && charts.get(symbol())?.time < Date.now() - 60_000) loadChart();
      else if (!chartBusy) { renderChartStatus(); drawChart(); }
    }
    localize();
  }

  $("open-settings").addEventListener("click", () => openSettings());
  $("close-settings").addEventListener("click", () => $("application-settings").close());
  $("open-help").addEventListener("click", () => { $("application-help").showModal(); localize(); });
  $("close-help").addEventListener("click", () => $("application-help").close());
  $("account-help").addEventListener("click", () => { $("application-help").showModal(); localize(); });
  $("account-configure").addEventListener("click", () => openSettings($("demo-panel").dataset.environment));
  $("application-settings-form").addEventListener("submit", saveSettings);
  $("app-language").addEventListener("change", () => {
    i18n?.setLanguage($("app-language").value);
    window.dispatchEvent(new CustomEvent("poloqp-language", { detail: $("app-language").value }));
    renderActivity();
    renderChartStatus();
    drawChart();
  });
  $("connection-environment").addEventListener("change", connectionStatus);
  $("connection-save").addEventListener("click", () => manageConnection("save"));
  $("connection-remove").addEventListener("click", () => manageConnection("remove"));
  $("connection-test").addEventListener("click", testConnection);
  $("chart-refresh").addEventListener("click", loadChart);
  $("chart-symbol").addEventListener("change", () => {
    chartPoint = null;
    chartFailure = "";
    lastChartSymbol = symbol();
    drawChart();
    if (!charts.has(lastChartSymbol)) loadChart();
    else renderChartStatus();
  });
  $("market-chart").addEventListener("mousemove", event => {
    if (!displayedChart) return;
    const x = event.clientX - $("market-chart").getBoundingClientRect().left;
    chartPoint = Math.max(0, Math.min(displayedChart.candles.length - 1,
      Math.round((x - displayedChart.inset.left) / displayedChart.innerWidth * (displayedChart.candles.length - 1))));
    const candle = displayedChart.candles[chartPoint];
    $("chart-point").textContent = formattedDate(candle.time) + " · " + translated("Cena zamknięcia") + " " + formattedPrice(candle.close) + " USDT";
    drawChart();
  });
  $("activity-clear").addEventListener("click", () => { history.length = 0; renderActivity(); });
  window.addEventListener("resize", drawChart);
  window.addEventListener("beforeunload", () => window.clearInterval(connectionCheck));
  connectionCheck = window.setInterval(connectionStatus, 1000);
  window.poloqpUi = Object.freeze({ record, update, localize, openSettings });
})();
