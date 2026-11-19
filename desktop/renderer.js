"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const bridge = window.poloqp;
  const environments = ["paper", "bybit-demo", "live"];
  const names = { paper: "Paper", "bybit-demo": "Bybit Demo", live: "Live" };
  const markets = { spot: "Spot", futures: "Futures USDT" };
  const snapshots = new Map();
  const drafts = new Map();
  const messages = new Map();
  const marketSelections = { paper: "spot", "bybit-demo": "spot", live: "spot" };
  const historyPages = { spot: 0, futures: 0 };
  const historyPageSize = 50;
  const pendingSnapshots = new Map();
  const fields = {
    strategy: "strategy", risk: "risk", size: "size", leverage: "leverage",
    sessionLossPct: "session-limit", drawdownPct: "drawdown-limit",
    volatilityPct: "volatility-limit", auto: "auto"
  };
  const moneyFormat = new Intl.NumberFormat("pl-PL", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  let activeEnvironment = "paper";
  let activeMarket = "spot";
  let engineStatus = { state: "starting", message: "Oczekiwanie na silnik…" };
  let busy = false;
  let polling = false;
  let closed = false;
  let pollTimer = null;
  let unsubscribe = null;
  let displayedConfig = null;

  const key = (environment, market) => environment + ":" + market;
  const number = value => Number.isFinite(value) ? moneyFormat.format(value) : "—";
  const money = value => Number.isFinite(value) ? number(value) + " USDT" : "—";
  const percent = value => Number.isFinite(value) ? number(value) + "%" : "—";
  const sideName = (side, market) => market === "spot" ? "Kupno" : side === "long" ? "Long" : "Short";
  const ready = () => engineStatus.state === "ready";
  const terminal = () => ["failed", "stopping"].includes(engineStatus.state);
  const activeSnapshot = () => snapshots.get(activeEnvironment);
  const activeDraft = () => drafts.get(key(activeEnvironment, activeMarket));

  function errorMessage(error) {
    return error && typeof error.message === "string" && error.message
      ? error.message : "Nie udało się wykonać operacji. Sprawdź stan silnika.";
  }

  function recordMessage(environment, market, text, error = false) {
    messages.set(key(environment, market), { text, error });
  }

  function acceptSnapshot(snapshot, environment) {
    if (!snapshot || snapshot.environment !== environment || !snapshot.configs
      || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) {
      throw new Error("Silnik zwrócił nieprawidłowy stan środowiska.");
    }
    const previous = snapshots.get(environment);
    if (previous && snapshot.revision < previous.revision) return;
    snapshots.set(environment, snapshot);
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
      const response = await bridge.snapshot(environment);
      if (!response || !response.ok) throw new Error(errorMessage(response && response.error));
      acceptSnapshot(response.snapshot, environment);
    })();
    pendingSnapshots.set(environment, request);
    try {
      await request;
    } finally {
      pendingSnapshots.delete(environment);
    }
  }

  async function poll() {
    if (polling || closed || !bridge || terminal()) return;
    polling = true;
    const environment = activeEnvironment;
    try {
      acceptStatus(await bridge.status());
      if (ready()) await refreshSnapshot(environment);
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
    busy = true;
    recordMessage(environment, market, "Wykonywanie operacji…");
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

  function renderStatus() {
    const labels = { starting: "Uruchamianie silnika", ready: "Silnik gotowy", failed: "Silnik niedostępny", stopping: "Zatrzymywanie silnika" };
    $("engine-badge").textContent = labels[engineStatus.state];
    $("engine-badge").className = "badge " + engineStatus.state;
    $("engine-status").className = "engine-status " + engineStatus.state;
    $("engine-status").textContent = engineStatus.message || labels[engineStatus.state];
  }

  function renderControls() {
    const snapshot = activeSnapshot();
    const draft = activeDraft();
    const paper = activeEnvironment === "paper";
    const account = snapshot && snapshot.accounts && snapshot.accounts[activeMarket];
    const risk = snapshot && snapshot.risks && snapshot.risks[activeMarket];
    const running = Boolean(snapshot && snapshot.running && snapshot.running[activeMarket]);
    const available = ready() && !busy && Boolean(snapshot);
    const tradeAllowed = available && paper && snapshot.capabilities.canTrade;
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
    $("run").textContent = running ? "Wstrzymaj rynek" : "Uruchom rynek";
    $("run").disabled = !tradeAllowed || (!running && (snapshot.halted || dirty));
    $("step").disabled = !tradeAllowed || running || (dirty && !snapshot.halted);
    $("long").textContent = activeMarket === "spot" ? "Kup" : "Long";
    $("long").disabled = !canEnter;
    $("short").hidden = activeMarket === "spot";
    $("short").disabled = !canEnter || activeMarket === "spot";
    $("close").disabled = !tradeAllowed || !position;
    $("leverage-field").hidden = activeMarket === "spot";
    $("kill").disabled = !available || !paper || (snapshot.halted && !Object.values(snapshot.running).some(Boolean));
    $("arm").disabled = !available || !paper || !snapshot.halted;
    const tradeCount = account && Array.isArray(account.trades) ? account.trades.length : 0;
    $("history-prev").disabled = busy || historyPages[activeMarket] === 0;
    $("history-next").disabled = busy || (historyPages[activeMarket] + 1) * historyPageSize >= tradeCount;
    const message = messages.get(key(activeEnvironment, activeMarket));
    $("action-status").textContent = message ? message.text : "";
    $("action-status").className = "action-status muted" + (message && message.error ? " error" : "");
  }

  function draw(prices) {
    const canvas = $("chart");
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(ratio, ratio);
    const values = Array.isArray(prices) ? prices.filter(Number.isFinite) : [];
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
    canvas.setAttribute("aria-label", "Sztuczna cena BTC: " + number(values.at(-1)) + " USDT. " + values.length + " punktów symulacji.");
  }

  function renderAccount(snapshot) {
    const account = snapshot && snapshot.accounts && snapshot.accounts[activeMarket];
    const figures = snapshot && snapshot.figures && snapshot.figures[activeMarket];
    const risk = snapshot && snapshot.risks && snapshot.risks[activeMarket];
    for (const [id, value] of Object.entries({ cash: account && account.cash, equity: figures && figures.equity,
      realized: figures && figures.realized, unrealized: figures && figures.unrealized,
      fees: figures && figures.fees, price: account && account.price })) $(id).textContent = money(value);
    $("drawdown").textContent = percent(risk && risk.drawdownPct);
    for (const id of ["realized", "unrealized"]) {
      const value = figures && figures[id];
      $(id).className = Number.isFinite(value) && value < 0 ? "negative" : Number.isFinite(value) && value > 0 ? "positive" : "";
    }
    $("tick").textContent = account ? "Krok symulacji: " + account.step : "Oczekiwanie na dane.";
    const position = account && account.position;
    $("position").textContent = position ? [
      sideName(position.side, activeMarket) + (activeMarket === "futures" ? " " + position.multiplier + "×" : ""),
      money(position.size), "Wejście " + number(position.entry), "SL " + number(position.stop), "TP " + number(position.take),
      "P&L netto* " + money(figures && figures.unrealized)
    ].join(" · ") : account ? "Brak otwartej pozycji." : "Oczekiwanie na stan pozycji…";
    const saved = snapshot && snapshot.configs[activeMarket];
    $("risk-report").textContent = risk ? [
      snapshot.halted ? "Awaryjne zatrzymanie: nowe wejścia zablokowane." : risk.allowed ? "Ocena ryzyka: nowe wejścia dozwolone." : "Nowe wejścia wstrzymane.",
      ...(risk.reasons || []),
      "Strata sesji: " + percent(risk.sessionLossPct) + " / " + saved.sessionLossPct + "%",
      "Obsunięcie: " + percent(risk.drawdownPct) + " / " + saved.drawdownPct + "%",
      "Zmienność na krok: " + percent(risk.volatilityPct) + " / " + saved.volatilityPct + "%"
    ].join(" · ") : "Oczekiwanie na ocenę ryzyka silnika…";
    $("risk-report").className = "risk-report" + (risk ? risk.allowed && !snapshot.halted ? " risk-ok" : " risk-blocked" : "");
    const trades = account && Array.isArray(account.trades) ? account.trades : [];
    $("history").hidden = !trades.length;
    $("empty-history").hidden = Boolean(trades.length);
    $("empty-history").textContent = account ? "Brak zamkniętych transakcji dla " + markets[activeMarket] + "." : "Oczekiwanie na historię…";
    const body = $("history").tBodies[0];
    body.replaceChildren();
    const pageCount = Math.max(1, Math.ceil(trades.length / historyPageSize));
    const page = historyPages[activeMarket] = Math.min(historyPages[activeMarket], pageCount - 1);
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
    renderStatus();
    const snapshot = activeSnapshot();
    const paper = activeEnvironment === "paper";
    for (const environment of environments) {
      const selected = environment === activeEnvironment;
      $(environment + "-tab").classList.toggle("active", selected);
      $(environment + "-tab").setAttribute("aria-pressed", String(selected));
    }
    $("market").value = activeMarket;
    $("environment-heading").textContent = names[activeEnvironment] + (paper ? " · symulacja lokalna" : " · wykonanie wyłączone");
    $("market-states").textContent = snapshot ? Object.entries(markets).map(([market, name]) =>
      name + ": " + (paper ? snapshot.running[market] ? "rynek uruchomiony" : "rynek wstrzymany" : "brak połączenia z giełdą")).join(" · ") : "Wczytywanie stanu środowiska…";
    $("environment-notice").textContent = paper
      ? "Paper: ceny są sztuczne, a wszystkie transakcje i środki są lokalną symulacją. Dane nie pochodzą z Bybit."
      : names[activeEnvironment] + ": połączenie z giełdą i wykonanie zleceń są wyłączone. Zapisujesz wyłącznie ustawienia tego środowiska.";
    $("environment-notice").className = "environment-notice" + (paper ? "" : " exchange");
    $("safety-panel").hidden = !paper;
    $("metrics").hidden = !paper;
    $("paper-data").hidden = !paper;
    $("exchange-data").hidden = paper;
    $("history-panel").hidden = !paper;
    $("safety-panel").className = "safety-panel" + (snapshot && snapshot.halted ? " halted" : "");
    $("safety-heading").textContent = !snapshot ? "Wczytywanie blokady Paper…" : snapshot.halted ? "Paper zatrzymany awaryjnie" : "Awaryjna blokada jest wyłączona";
    $("safety-detail").textContent = snapshot && snapshot.halted
      ? "Blokada jest zapisana. Możesz zamknąć pozycję lub wykonać krok dla SL/TP. Odblokowanie nie uruchamia rynku ani automatu."
      : "Zatrzymanie obejmuje Spot i Futures: wstrzymuje rynek oraz blokuje nowe wejścia. Otwarte pozycje pozostają na rachunku.";
    $("exchange-heading").textContent = names[activeEnvironment] + " · brak aktywnego adaptera";
    $("exchange-reason").textContent = snapshot ? snapshot.capabilities.reason : "Wczytywanie ustawień środowiska…";
    $("auto-label").textContent = paper ? "Automatyczne wejścia przy krokach symulacji" : "Automatyczne wejścia · tylko zapis ustawienia";
    $("order-note").textContent = paper
      ? "Silnik ogranicza pozycję według zapisanego ryzyka i środków. Automat może otworzyć pozycję także po użyciu „Następny krok”. Najpierw zapisz zmiany ustawień."
      : "Zlecenia i uruchamianie rynku są niedostępne w tym środowisku.";
    $("revision").textContent = snapshot ? "Rewizja zapisu: " + snapshot.revision : "";
    loadFields();
    if (paper) renderAccount(snapshot);
    renderControls();
  }

  function select(environment, market) {
    activeEnvironment = environment;
    activeMarket = market;
    displayedConfig = null;
    marketSelections[environment] = market;
    render();
    if (ready()) refreshSnapshot(environment).catch(error => {
      recordMessage(environment, market, errorMessage(error), true);
    }).finally(() => { if (!closed) render(); });
  }

  for (const environment of environments) {
    $(environment + "-tab").addEventListener("click", () => select(environment, marketSelections[environment]));
  }
  $("market").addEventListener("change", () => select(activeEnvironment, $("market").value));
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
  $("step").addEventListener("click", () => command("step", [activeMarket], "Wykonano krok symulacji."));
  $("run").addEventListener("click", () => {
    const snapshot = activeSnapshot();
    if (!snapshot) return;
    const enabled = !snapshot.running[activeMarket];
    command("run", [activeMarket, enabled], enabled ? "Uruchomiono rynek. Silnik działa również po zamknięciu okna do zasobnika." : "Wstrzymano rynek.");
  });
  $("long").addEventListener("click", () => command("open", [activeMarket, "long"], "Otwarto pozycję w symulacji Paper."));
  $("short").addEventListener("click", () => command("open", [activeMarket, "short"], "Otwarto pozycję Short w symulacji Paper."));
  $("close").addEventListener("click", () => command("close", [activeMarket], "Zamknięto pozycję w symulacji Paper."));
  $("kill").addEventListener("click", () => command("kill", [], "Paper zatrzymany awaryjnie. Blokada obejmuje Spot i Futures i pozostaje zapisana."));
  $("arm").addEventListener("click", () => command("arm", [], "Awaryjna blokada wyłączona. Limity ryzyka nadal obowiązują; rynek pozostaje wstrzymany."));
  $("history-prev").addEventListener("click", () => { historyPages[activeMarket] = Math.max(0, historyPages[activeMarket] - 1); render(); });
  $("history-next").addEventListener("click", () => { historyPages[activeMarket]++; render(); });
  window.addEventListener("resize", () => {
    const snapshot = activeSnapshot();
    if (activeEnvironment === "paper") draw(snapshot && snapshot.accounts && snapshot.accounts[activeMarket].prices);
  });
  window.addEventListener("beforeunload", () => {
    closed = true;
    window.clearInterval(pollTimer);
    if (typeof unsubscribe === "function") unsubscribe();
  });

  render();
  if (!bridge || ["snapshot", "configure", "open", "close", "step", "run", "kill", "arm", "status", "onStatus"].some(method => typeof bridge[method] !== "function")) {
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
