"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const nav = $("section-navigation");
  const center = $("research-center");
  const main = center.closest("main");
  const centerTab = $("research-center-tab");
  const intelligence = $("market-intelligence");
  const intelligenceTab = $("market-intelligence-tab");
  const workspace = $("workspace-dialog");
  const scalp = $("scalp-workspace");
  const cards = [...document.querySelectorAll("[data-profile]")];
  let profile = null;
  const bridge = window.poloqp;
  const mainTabs = [...main.querySelectorAll(".mode-tabs button")];
  const groups = [];
  const remembered = new Map();
  const labels = {
    overview: ["Przegląd", "Overview"], market: ["Rynek i sygnały", "Markets & signals"],
    positions: ["Pozycje i zlecenia", "Positions & orders"], history: ["Historia i wyniki", "History & results"],
    compare: ["Porównanie", "Comparison"], strategies: ["Strategie", "Strategies"], training: ["Trening i dane", "Training & data"],
    settings: ["Ustawienia i ryzyko", "Settings & risk"], account: ["Połączenie API", "API connection"],
    journal: ["Dziennik", "Journal"], activity: ["Bieżąca aktywność", "Current activity"], monitor: ["Monitoring", "Monitoring"], models: ["Modele", "Models"],
    decisions: ["Decyzje", "Decisions"], outcomes: ["Odrzucone okazje", "Rejected signals"],
    scalp: ["Scalping", "Scalping"], risk: ["Kalkulator Futures", "Futures calculator"],
    "intel-news": ["Wiadomości", "News"], "intel-calendar": ["Kalendarz", "Calendar"],
    "intel-reactions": ["Reakcje rynku", "Market reactions"], "intel-study": ["Badania historyczne", "Historical study"],
    "intel-sources": ["Źródła i ustawienia", "Sources & settings"]
  };
  const sections = {
    paper: ["overview", "positions", "history", "journal"],
    "paper-market": ["overview", "positions", "history", "journal"],
    "paper-auto": ["overview", "market", "positions", "history", "scalp", "compare", "strategies", "training", "settings", "journal"],
    "paper-futures": ["overview", "market", "positions", "history", "scalp", "strategies", "training", "settings", "journal"],
    "bybit-demo": ["overview", "positions", "scalp", "journal"],
    live: ["overview", "journal"],
    "exchange-auto": ["overview", "market", "positions", "history", "strategies", "training", "settings", "account", "journal"],
    research: ["monitor", "activity", "models", "decisions", "outcomes", "risk", "journal"],
    intelligence: ["overview", "intel-news", "intel-calendar", "intel-reactions", "intel-study", "intel-sources"]
  };
  const standard = ["paper", "paper-market", "bybit-demo", "live"];
  let environment = "paper-auto", researchOpen = false, intelligenceOpen = false, ready = false, busy = false;
  let signature = "";
  let shortcut = null, shortcutMarket = "spot", shortcutVenue = "paper", routingShortcut = false;
  let homeRows = null, homeRead = null, lastHomeRead = 0;


  function group(owner, tabs, target) {
    const elements = typeof target === "string" ? [...document.querySelectorAll(target)] : [...target];
    for (const element of elements) groups.push({ owner, tabs: tabs.split(" "), element });
  }
  group("standard", "overview", "#metrics, #demo-panel");
  group("standard", "overview positions", "#paper-data");
  group("standard", "positions", "#demo-orders-panel, #strategy-panel");
  group("standard", "history", "#history-panel");
  group("paper-auto", "overview", "#auto-panel > .metrics, #auto-daily-goal");
  group("paper-auto", "market", '[aria-labelledby="market-chart-heading"].market-chart, section[aria-labelledby="auto-market-heading"], section[aria-labelledby="auto-news-heading"]');
  group("paper-auto", "positions", 'section[aria-labelledby="auto-positions-heading"]');
  group("paper-auto", "history", 'section[aria-labelledby="auto-trades-heading"]');
  group("paper-auto", "compare", 'section[aria-labelledby="spot-study-heading"]');
  group("paper-futures", "overview", "#futures-auto-panel > .metrics");
  group("paper-futures", "market", 'section[aria-labelledby="futures-market-heading"], section[aria-labelledby="futures-news-heading"]');
  group("paper-futures", "positions", 'section[aria-labelledby="futures-positions-heading"]');
  group("paper-futures", "history", 'section[aria-labelledby="futures-trades-heading"]');
  group("exchange-auto", "overview", 'section[aria-labelledby="exchange-wallet-heading"]');
  group("exchange-auto", "overview history", 'section[aria-labelledby="exchange-performance-heading"]');
  group("exchange-auto", "market", 'section[aria-labelledby="exchange-scanner-heading"], section[aria-labelledby="exchange-scan-heading"]');
  group("exchange-auto", "positions", 'section[aria-labelledby="exchange-position-heading"]');
  group("exchange-auto", "positions history", 'section[aria-labelledby="exchange-orders-heading"]');
  group("exchange-auto", "settings", 'section[aria-labelledby="exchange-config-heading"]');
  group("exchange-auto", "account", 'section[aria-labelledby="exchange-account-heading"]');
  group("all", "journal", ".activity-panel");
  for (const panel of center.querySelectorAll("[data-research-section]")) {
    group("research", panel.dataset.researchSection, [panel]);
  }
  for (const panel of intelligence.querySelectorAll("[data-intelligence-section]")) {
    group("intelligence", panel.dataset.intelligenceSection, [panel]);
  }

  // The original forms and IDs remain in the DOM: changing tabs neither resets
  // a draft nor initializes a different strategy, account, training or session.
  for (const [owner, prefix] of [["paper-auto", "paper-spot-model"], ["paper-futures", "paper-futures-model"], ["exchange-auto", "exchange-model"]]) {
    const panel = $(prefix + "-settings");
    group(owner, "strategies training settings", [panel]);
    const strategy = $(prefix + "-strategy-panel");
    group(owner, "strategies training", [strategy]);
    for (const child of panel.children) {
      if (child === strategy || child.matches("h3")) continue;
      group(owner, "settings", [child]);
    }
    for (const child of strategy.children) {
      if (!child.classList.contains("strategy-evidence")) group(owner, "strategies", [child]);
      else for (const item of child.children) group(owner, item.classList.contains("poloq-history") ? "training" : "strategies", [item]);
    }
  }

  const current = () => researchOpen ? "research" : intelligenceOpen ? "intelligence" : environment;
  const selected = () => remembered.get(current()) ?? sections[current()][0];
  const title = tab => labels[tab][window.poloqpI18n?.locale === "en-US" ? 1 : 0];

  function render() {
    const owner = current();
    const active = selected();
    const scalpVenue = active === "scalp" ? owner === "bybit-demo" ? "demo" : "paper" : null;
    const nextSignature = owner + ":" + (window.poloqpI18n?.locale ?? "pl-PL");
    if (signature !== nextSignature) {
      signature = nextSignature;
      nav.replaceChildren();
      for (const section of sections[owner]) {
        const button = document.createElement("button");
        button.type = "button";
        button.id = "section-tab-" + section;
        button.dataset.section = section;
        button.textContent = title(section);
        button.addEventListener("click", () => go(owner, section));
        nav.appendChild(button);
      }
    }
    for (const item of nav.children) {
      const isSelected = item.dataset.section === active;
      item.classList.toggle("active", isSelected);
      item.setAttribute("aria-pressed", String(isSelected));
    }
    for (const { owner: groupOwner, tabs, element } of groups) {
      const applies = groupOwner === owner || groupOwner === "all" || (groupOwner === "standard" && standard.includes(owner));
      element.classList.toggle("subtab-filtered", !applies || !(tabs.includes(active) || (profile && active === "overview" && ["strategies", "settings"].some(tab => tabs.includes(tab)))));
    }
    // Pending orders and Live session status remain visible above all exchange subtabs.
    main.classList.toggle("research-open", researchOpen || intelligenceOpen);
    workspace.classList.toggle("scalp-open", Boolean(scalpVenue));
    scalp.hidden = !scalpVenue;
    center.hidden = !researchOpen;
    intelligence.hidden = !intelligenceOpen;
    centerTab.classList.toggle("active", researchOpen);
    centerTab.setAttribute("aria-pressed", String(researchOpen));
    centerTab.disabled = busy;
    intelligenceTab.classList.toggle("active", intelligenceOpen);
    intelligenceTab.setAttribute("aria-pressed", String(intelligenceOpen));
    intelligenceTab.disabled = busy;
    if (researchOpen || intelligenceOpen) for (const button of mainTabs) {
      if (button === (researchOpen ? centerTab : intelligenceTab)) continue;
      button.classList.remove("active");
      button.setAttribute("aria-pressed", "false");
    }
    window.poloqpResearchCenter?.update({ visible: workspace.open && (researchOpen || Boolean(scalpVenue)), section: active, scalpVenue, ready });
    window.poloqpMarketIntelligence?.update({ visible: workspace.open && intelligenceOpen, section: active, ready });
    for (const venue of ["paper", "demo", "live"]) {
      const button = $("workspace-" + venue);
      button.disabled = busy;
      button.setAttribute("aria-pressed", String(shortcutVenue === venue));
    }
    if (!ready) homeRows = null;
    renderHome();
    if (!workspace.open || profile) void refreshHome();
  }

  function renderHome() {
    const amount = n => Number.isFinite(n) ? n.toLocaleString(undefined, {maximumFractionDigits: 2}) + " USDT" : "—";
    for (const card of cards) {
      const row = homeRows?.find(r => r.id === card.dataset.profile);
      card.disabled = !ready || busy;
      const value = row?.results;
      const status = row?.closing ? "Zamykanie pozycji"
        : row?.protecting ? "Nowe wejścia wstrzymane · ochrona pozycji włączona"
        : row?.canStop ? "Działa" : "Wstrzymany";
      const text = label => window.poloqpI18n?.text(label) ?? label;
      card.querySelector(".profile-total").textContent = value
        ? text(status) + " · " + text("dzisiaj") + " " + amount(value.net) : text("Oczekiwanie na dane");
      if (card.dataset.profile !== profile) continue;
      $("profile-totals").textContent = value ? "Zamknięte: " + value.closed + " · Netto: " + amount(value.net)
        + " · Prowizje: " + amount(value.fees) + " · Funding: " + amount(value.funding)
        + " · Otwarte: " + value.positions + " · Niezrealizowane: " + amount(value.unrealized) : "Oczekiwanie na wynik";
      $("profile-status").textContent = row?.error || row?.message || "";
      $("profile-model").textContent = "Strategie: " + (row?.selection?.join(", ") || "—")
        + (row?.decision ? " · Ostatnia ocena " + row.decision.symbol + ": " + (row.decision.strategy || "—") + (row.decision.modelId ? " · " + row.decision.modelId : "") + " · " + row.decision.reason : "")
        + (row?.lastStrategy ? " · Ostatnia zamknięta transakcja: " + row.lastStrategy : "");
    }
    $("scalp-demo-market").disabled = !!profile?.startsWith("demo-");
    $("profile-results").hidden = !profile;
    workspace.classList.toggle("trade-profile", Boolean(profile));
    $("profile-demo-scalp").hidden = !profile?.startsWith("demo-");
    const row = homeRows?.find(r => r.id === profile);
    for (const [start, stop] of [["auto-start","auto-stop"],["futures-start","futures-stop"],
        ["research-scalp-start","research-scalp-stop"],["exchange-start","exchange-stop"]]) {
      $(start).classList.toggle("trade-action-hidden", Boolean(profile && row?.canStop));
      $(stop).classList.toggle("trade-action-hidden", Boolean(profile && row && !row.canStop));
    }
  }

  function refreshHome(force = false) {
    if (homeRead) return homeRead;
    if (!ready || typeof bridge?.activitySnapshot !== "function" || (!force && Date.now() - lastHomeRead < 3000)) return Promise.resolve(null);
    lastHomeRead = Date.now();
    homeRead = Promise.resolve().then(() => bridge.activitySnapshot()).then(response => {
      homeRows = ready && response?.ok === true && Array.isArray(response.snapshot?.rows) ? response.snapshot.rows : null;
      return homeRows;
    }, () => { homeRows = null; return null; }).finally(() => { homeRead = null; renderHome(); });
    return homeRead;
  }

  function go(owner, tab) {
    if (!sections[owner]?.includes(tab)) return;
    remembered.set(owner, tab);
    if (current() === owner) {
      render();
      if (tab === "market") window.dispatchEvent(new Event("resize"));
    }
  }
  function openWorkspace(title) {
    $("workspace-heading").textContent = title;
    if (!workspace.open) workspace.showModal();
    workspace.scrollTop = 0;
    render();
  }

  function openSection(owner, section) {
    go(owner, section);
    routingShortcut = true;
    try {
      $(owner === "research" ? "research-center-tab" : owner === "intelligence" ? "market-intelligence-tab" : owner + "-tab").click();
    } finally { routingShortcut = false; }
  }

  function selectVenue(venue) {
    if (busy) return;
    shortcutVenue = venue;
    const section = shortcut === "models" ? "strategies" : "overview";
    if (venue === "paper") openSection(shortcutMarket === "spot" ? "paper-auto" : "paper-futures", section);
    else {
      $("exchange-environment").value = venue === "demo" ? "demo-trading" : "live-trading";
      $("exchange-market").value = shortcutMarket;
      $("exchange-market").dispatchEvent(new Event("change"));
      openSection("exchange-auto", section);
    }
    render();
  }

  function openShortcut(kind, title) {
    profile = null;
    shortcut = kind;
    const marketShortcut = ["models", "spot", "futures"].includes(kind);
    $("workspace-launch-options").hidden = !marketShortcut;
    $("workspace-model-market-control").hidden = kind !== "models";
    $("workspace-launch-title").textContent = kind === "models" ? "Wybierz model dla środowiska i rynku" : "Wybierz tryb handlu";
    openWorkspace(title);
    if (marketShortcut) {
      shortcutMarket = kind === "models" ? $("workspace-model-market").value : kind;
      selectVenue("paper");
    } else if (kind === "trained") openSection("research", "models");
    else if (kind === "scalp") openSection("paper-auto", "scalp");
    else if (kind === "activity") openSection("research", "activity");
    else if (kind === "details") openSection("paper", "overview");
    window.poloqpI18n?.apply(workspace);
  }

  for (const [id, kind, title] of [
    ["home-models", "models", "Modele aplikacji"], ["home-trained-models", "trained", "Wytrenowane modele"],
    ["home-activity", "activity", "Podgląd działań"],
    ["home-details", "details", "Szczegóły i ustawienia"]
  ]) $(id).addEventListener("click", () => openShortcut(kind, title));
  async function loadPolicy(id) {
    $("profile-policy").hidden = id === "paper-scalp";
    const select = $("profile-model-select");
    select.replaceChildren();
    $("profile-save-policy").disabled = true;
    $("profile-policy-feedback").textContent = "";
    if (id === "paper-scalp") return;
    const [venue, market] = id.split("-");
    const [library, rows] = await Promise.all([bridge.researchSnapshot(), bridge.activitySnapshot()]);
    if (id !== profile) return;
    const row = rows.snapshot?.rows?.find(r => r.id === id);
    if (!library.ok || !row?.policy) { $("profile-policy-feedback").textContent = "Nie można odczytać biblioteki."; return; }
    select.add(new Option("Automatyczny wybór", "auto"));
    select.add(new Option("Bieżący przepływ", "realtime"));
    for (const m of library.snapshot.models.filter(m => m.market === market && m.horizonMinutes >= 15 && (venue !== "live" || m.origin === "local"))) {
      select.add(new Option(m.symbol + " · " + m.days + " dni do " + m.endDate + " · " + m.horizonMinutes + " min · grupy po walidacji " + m.validatedGroups, m.id));
    }
    select.value = row.policy.modelId || row.policy.mode;
    $("profile-save-policy").disabled = row.canStop;
  }
  $("profile-save-policy").addEventListener("click", async () => {
    const id = profile;
    if (!id) return;
    const [venue, market] = id.split("-");
    const value = $("profile-model-select").value;
    if (!value) return;
    const mode = ["realtime","auto"].includes(value) ? value : "pinned";
    const result = await bridge.researchConfigure({market, mode, modelId: mode === "pinned" ? value : null,
      ...(venue === "paper" ? {} : {environment:venue + "-trading"})});
    if (id === profile) $("profile-policy-feedback").textContent = result.ok ? "Zapisano wybór modelu." : result.error?.message || "Błąd zapisu.";
  });
  $("profile-demo-scalp").addEventListener("click", () => {
    if (!profile?.startsWith("demo-")) return;
    $("scalp-demo-market").value = profile.slice(5);
    $("scalp-demo-market").dispatchEvent(new Event("change"));
    openSection("bybit-demo", "scalp");
  });
  for (const card of cards) card.addEventListener("click", () => {
    const [venue, market] = card.dataset.profile.split("-");
    profile = card.dataset.profile;
    shortcut = market;
    shortcutMarket = market;
    $("workspace-launch-options").hidden = true;
    openWorkspace(card.querySelector("strong").textContent);
    void loadPolicy(profile).catch(() => { $("profile-policy-feedback").textContent = "Brak połączenia z biblioteką."; });
    if (market === "scalp") openSection("paper-auto", "scalp");
    else selectVenue(venue);
    $("profile-demo-scalp").hidden = venue !== "demo";
    render();
  });
  for (const venue of ["paper", "demo", "live"]) $("workspace-" + venue).addEventListener("click", () => selectVenue(venue));
  $("workspace-model-market").addEventListener("change", event => { shortcutMarket = event.target.value; selectVenue(shortcutVenue); });
  $("workspace-close").addEventListener("click", () => workspace.close());
  workspace.addEventListener("close", () => render());
  for (const button of mainTabs) button.addEventListener("click", () => {
    if (routingShortcut) return;
    shortcut = null;
    profile = null;
    $("workspace-launch-options").hidden = true;
    $("workspace-heading").textContent = "Szczegóły i ustawienia";
    window.poloqpI18n?.apply(workspace);
  });

  centerTab.addEventListener("click", () => { researchOpen = true; intelligenceOpen = false; render(); });
  intelligenceTab.addEventListener("click", () => { intelligenceOpen = true; researchOpen = false; render(); });
  for (const [button, target, page] of [
    ["research-open-spot", "paper-auto", "overview"], ["research-open-futures", "paper-futures", "overview"],
    ["research-open-exchange", "exchange-auto", "overview"], ["research-train-spot", "paper-auto", "training"],
    ["research-train-futures", "paper-futures", "training"]
  ]) $(button).addEventListener("click", () => {
    go(target, page);
    $(target + "-tab").click();
    $("section-tab-" + page)?.focus();
  });
  $("research-scalp-train").addEventListener("click", () => {
    const futures = $("research-scalp-market").value === "futures";
    const target = futures ? "paper-futures" : "paper-auto";
    const prefix = futures ? "paper-futures-model" : "paper-spot-model";
    const horizon = $(prefix + "-train-horizon");
    horizon.value = "3";
    horizon.dispatchEvent(new Event("change"));
    go(target, "training");
    $(target + "-tab").click();
    $("section-tab-training")?.focus();
  });
  $("scalp-demo-limits").addEventListener("click", () => {
    $("exchange-environment").value = "demo-trading";
    $("exchange-market").value = $("scalp-demo-market").value;
    $("exchange-market").dispatchEvent(new Event("change"));
    go("exchange-auto", "settings");
    $("exchange-auto-tab").click();
    $("section-tab-settings")?.focus();
  });
  window.poloqpNavigation = Object.freeze({
    close() { researchOpen = false; intelligenceOpen = false; },
    update(value, isReady, isBusy) { environment = value; ready = isReady; busy = isBusy; render(); }
  });
})();
