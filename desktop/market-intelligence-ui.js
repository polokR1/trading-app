"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const bridge = window.poloqp;
  const supported = ["intelligenceSnapshot", "intelligenceConfigure", "intelligenceRefresh", "intelligenceStudy"]
    .every(name => typeof bridge?.[name] === "function");
  const list = value => Array.isArray(value) ? value : [];
  const text = value => typeof value === "string" && value.trim() ? value : "—";
  const number = (value, digits = 6) => Number.isFinite(value) ? new Intl.NumberFormat(window.poloqpI18n?.locale ?? "pl-PL", { maximumFractionDigits: digits }).format(value) : "—";
  const pct = value => Number.isFinite(value) ? number(value, 4) + "%" : "—";
  const time = value => Number.isSafeInteger(value) && value > 0 && value < 8.64e15 ? new Date(value).toLocaleString(window.poloqpI18n?.locale ?? "pl-PL") : "—";
  const market = value => ({ spot: "Spot", futures: "Futures USDT" }[value] || text(value));
  const sourceStatuses = { idle: "Oczekuje", loading: "Pobieranie", ok: "Odczyt poprawny", error: "Błąd odczytu", disabled: "Wyłączone", unavailable: "Niedostępne" };
  const dataStatuses = { idle: "Brak odczytu", loading: "Pobieranie", ready: "Dostępne", unavailable: "Niedostępne", stale: "Nieaktualne" };
  const horizons = [1, 5, 15, 30, 60];
  const signatures = new Map();
  let visible = false, ready = false, section = "overview", state = null, readError = "", pending = false, polling = false, dirty = false, studyPending = false;
  let lastPoll = 0, generation = 0, studyVersion = 0, draftKey = "";
  const responseError = response => response?.error?.message || "Nie udało się odczytać stanu Market Intelligence.";

  function feedback(id, message = "", error = false) {
    $(id).textContent = message;
    $(id).classList.toggle("error", error);
  }
  function enabled() { return state?.config?.enabled === true; }
  function emptyRow(body, colspan, message) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = colspan; cell.textContent = message; cell.className = "muted";
  }
  function table(id, values, colspan, message, draw, context = null) {
    const signature = JSON.stringify([values, context, message]);
    if (signatures.get(id) === signature) return;
    signatures.set(id, signature);
    const body = $(id); body.replaceChildren();
    if (!values.length) emptyRow(body, colspan, message);
    else for (const value of values) draw(body.insertRow(), value);
  }
  function cell(row, value) { const node = row.insertCell(); node.textContent = value; return node; }
  function note(node, value) {
    const item = document.createElement("span"); item.className = "intel-cell-note"; item.textContent = value; node.appendChild(item);
  }
  // Remote data are untrusted: always use text nodes, never HTML or navigation.
  function sourceUrl(cell, url) {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return;
    const item = document.createElement("code"); item.className = "intel-url"; item.textContent = url; cell.appendChild(item);
  }
  function sourceName(id) { return state?.sources?.find(source => source.id === id)?.label || text(id); }
  function eventCell(row, event) {
    const target = row.insertCell(), title = document.createElement("span");
    title.className = "intel-event-title"; title.textContent = text(event.title);
    target.append(title); note(target, sourceName(event.source) + (event.official === true ? " · źródło oficjalne" : event.official === false ? " · agregacja / nieoficjalne" : "")); sourceUrl(target, event.url);
    return target;
  }
  function importanceCell(row, importance) {
    const td = cell(row, importance === "high" ? "Wysokie" : importance === "normal" ? "Zwykłe" : "—");
    if (importance === "high") td.className = "intel-high";
  }
  function overview() {
    const summary = state?.summary;
    for (const [id, field] of [["news-count", "newsCount"], ["calendar-count", "scheduledCount"], ["measured-count", "measuredCount"], ["missing-count", "missingCount"]]) {
      $("intelligence-" + id).textContent = number(summary?.[field], 0);
    }
    const sources = list(state?.sources), ok = sources.filter(s => s.status === "ok").length;
    $("intelligence-coverage").textContent = state ? `Sprawne źródła: ${ok} / ${sources.length} · zapisane zdarzenia: ${number(summary?.eventCount, 0)} · obserwacje zdarzenie/para/rynek: ${number(summary?.reactionCount, 0)} · oczekujące pomiary: ${number(summary?.pendingCount, 0)}` : "Nie odczytano jeszcze stanu modułu.";
    for (const name of ["spot", "futures"]) {
      const data = state?.marketData?.[name];
      $("intelligence-" + name + "-status").textContent = data ? (dataStatuses[data.status] || text(data.status)) + " · ostatni odczyt: " + time(data.lastAt)
        + (Number.isFinite(data.symbols) ? " · par: " + number(data.symbols, 0) : "")
        + (Number.isFinite(data.flowReady) ? " · gotowy przepływ: " + number(data.flowReady, 0) : "")
        + (name === "futures" && Number.isFinite(data.liquidationReady) ? " · gotowe likwidacje: " + number(data.liquidationReady, 0) : "") : "—";
    }
    $("intelligence-symbol-list").textContent = state ? list(state.config?.symbols).join(", ") || "Brak wybranych par" : "—";
    if (typeof state?.disclaimer === "string") $("intelligence-disclaimer").textContent = state.disclaimer;
  }
  function renderNews() {
    const query = $("intelligence-news-filter").value.trim().toLocaleLowerCase(), importance = $("intelligence-news-importance").value;
    const news = list(state?.events).filter(e => e.kind === "news");
    const filtered = news.filter(e => (importance === "all" || e.importance === importance)
      && (!query || [e.title, e.category, sourceName(e.source), ...list(e.assets)].some(x => typeof x === "string" && x.toLocaleLowerCase().includes(query))))
      .sort((a, b) => (b.publishedAt ?? b.receivedAt ?? 0) - (a.publishedAt ?? a.receivedAt ?? 0));
    $("intelligence-news-coverage").textContent = `Widoczne wyniki: ${filtered.length} / ${news.length} z ostatniego widoku danych; łącznie zapisano: ${number(state?.summary?.newsCount, 0)}.`;
    table("intelligence-news-list", filtered, 5, "Brak wiadomości zgodnych z wyborem. Włącz obserwacje i sprawdź stan źródeł.", (row, event) => {
      const dates = cell(row, event.publishedAt == null ? "Publikacja: nieustalona" : time(event.publishedAt));
      if (Number.isFinite(event.indexedAt)) note(dates, "Indeksacja: " + time(event.indexedAt));
      note(dates, "Odebrano: " + time(event.receivedAt));
      eventCell(row, event); cell(row, text(event.category)); importanceCell(row, event.importance);
      cell(row, list(event.assets).join(", ") || "Rynek ogólny / nieustalone");
    }, list(state?.sources).map(s => s.label));
  }
  function renderCalendar() {
    const now = Date.now(), filter = $("intelligence-calendar-filter").value;
    const entries = list(state?.events).filter(e => e.kind === "scheduled");
    const filtered = entries.filter(e => filter === "all" || (Number.isFinite(e.eventAt) && (filter === "past" ? e.eventAt < now : e.eventAt >= now)))
      .sort((a, b) => filter === "past" ? (b.eventAt ?? 0) - (a.eventAt ?? 0) : (a.eventAt ?? 0) - (b.eventAt ?? 0));
    $("intelligence-calendar-coverage").textContent = `Widoczne wydarzenia: ${filtered.length} / ${entries.length} z ostatniego widoku danych; łącznie zapisano: ${number(state?.summary?.scheduledCount, 0)}.`;
    table("intelligence-calendar-list", filtered, 4, "Brak zapisanych terminów zgodnych z wyborem.", (row, event) => {
      note(cell(row, time(event.eventAt)), event.cancelled ? "Odwołane" : !Number.isFinite(event.eventAt) ? "Nieustalony termin" : event.eventAt < now ? "Termin minął" : "Termin planowany");
      eventCell(row, event); cell(row, text(event.category)); importanceCell(row, event.importance);
    }, [filtered.map(e => Number.isFinite(e.eventAt) && e.eventAt < now), list(state?.sources).map(s => s.label)]);
  }
  function metricNotes(td, metrics) {
    if (!metrics || typeof metrics !== "object") return;
    if (Number.isFinite(metrics.price)) note(td, "Mid: " + number(metrics.price));
    if (Number.isFinite(metrics.bid) && Number.isFinite(metrics.ask)) note(td, "Bid / ask: " + number(metrics.bid) + " / " + number(metrics.ask));
    if (Number.isFinite(metrics.turnover)) note(td, "Obrót (24h): " + number(metrics.turnover, 0) + " USDT");
    if (Number.isFinite(metrics.fundingRate)) note(td, "Funding: " + pct(metrics.fundingRate * 100));
    if (Number.isFinite(metrics.openInterest)) note(td, "Open Interest: " + number(metrics.openInterest));
    if (Number.isFinite(metrics.openInterestValue)) note(td, "Open Interest (wartość): " + number(metrics.openInterestValue, 0) + " USDT");
    if (metrics.flow && typeof metrics.flow === "object") {
      note(td, "Kupno / sprzedaż: " + number(metrics.flow.buyUsdt, 0) + " / " + number(metrics.flow.sellUsdt, 0) + " USDT");
      note(td, "Przewaga przepływu: " + pct(Number.isFinite(metrics.flow.imbalance) ? metrics.flow.imbalance * 100 : null) + " · transakcji: " + number(metrics.flow.trades, 0));
    }
    if (metrics.liquidations && typeof metrics.liquidations === "object") {
      const l = metrics.liquidations;
      note(td, "Likwidacje 3 min: long " + number(l.longCount, 0) + " / short " + number(l.shortCount, 0));
      note(td, "Szac. wartość (cena bankructwa): " + number(l.longNotional, 0) + " / " + number(l.shortNotional, 0) + " USDT");
    }
  }
  function renderReactions() {
    const selectedMarket = $("intelligence-reaction-market").value, symbol = $("intelligence-reaction-symbol").value.trim().toUpperCase();
    const entries = list(state?.reactions);
    const filtered = entries.filter(r => (selectedMarket === "all" || r.market === selectedMarket) && (!symbol || String(r.symbol).includes(symbol)));
    const events = new Map(list(state?.events).map(e => [e.id, e]));
    $("intelligence-reaction-coverage").textContent = `Widoczne: ${filtered.length} / ${entries.length} z ostatniego widoku danych. Łącznie zapisano: ${number(state?.summary?.reactionCount, 0)}.`;
    table("intelligence-reaction-list", filtered, 8, "Brak zarejestrowanych obserwacji dla wybranych par i rynków.", (row, reaction) => {
      const event = events.get(reaction.eventId);
      const eventTd = cell(row, event?.title || "Zdarzenie spoza ostatniego widoku");
      note(eventTd, sourceName(event?.source) + " · odniesienie zdarzenia: " + time(reaction.anchorAt ?? event?.eventAt ?? event?.receivedAt));
      cell(row, market(reaction.market) + " · " + text(reaction.symbol));
      const baseline = cell(row, number(reaction.baseline)); note(baseline, time(reaction.baselineAt)); metricNotes(baseline, reaction.baselineMetrics);
      for (const minutes of horizons) {
        const result = list(reaction.returns).find(r => r.minutes === minutes);
        const actual = result?.state === "measured" && Number.isFinite(result.pct);
        const td = cell(row, actual ? pct(result.pct) : result?.state === "pending" ? "Oczekuje" : "Brak danych");
        if (actual) { td.className = result.pct > 0 ? "positive" : result.pct < 0 ? "negative" : ""; note(td, time(result.observedAt)); metricNotes(td, result.metrics); }
      }
    }, [...events.values()].map(e => [e.id, e.title, e.source]));
  }
  function renderSources() {
    const sources = list(state?.sources);
    const config = state?.config;
    if (!dirty && config) {
      const nextKey = JSON.stringify([config.symbols, config.sources, sources.map(s => [s.id, s.label])]);
      if (nextKey !== draftKey) {
        $("intelligence-symbols").value = list(config.symbols).join(", ");
        const container = $("intelligence-source-options"); container.replaceChildren();
        for (const [id, checked] of Object.entries(config.sources ?? {})) {
          if (typeof checked !== "boolean") continue;
          const label = document.createElement("label"), input = document.createElement("input");
          input.type = "checkbox"; input.name = "intelligence-source"; input.dataset.source = id; input.checked = checked;
          label.append(input, document.createTextNode(sourceName(id))); container.append(label);
        }
        draftKey = nextKey;
      }
    }
    table("intelligence-sources-list", sources, 5, "Nie odczytano jeszcze listy źródeł.", (row, source) => {
      sourceUrl(cell(row, text(source.label)), source.url);
      const td = cell(row, sourceStatuses[source.status] || text(source.status));
      if (source.status === "error") td.className = "negative";
      cell(row, time(source.lastSuccess)); cell(row, time(source.nextPoll)); cell(row, text(source.detail));
    });
    const unconnected = list(state?.unconnectedSources), signature = JSON.stringify(unconnected);
    if (signatures.get("intelligence-unconnected-sources") !== signature) {
      signatures.set("intelligence-unconnected-sources", signature);
      const container = $("intelligence-unconnected-sources"); container.replaceChildren();
      for (const item of unconnected) {
        const row = document.createElement("li"); row.textContent = text(item.label) + " · " + text(item.detail); container.append(row);
      }
    }
  }
  function renderStudy(report) {
    const groups = list(report?.groups);
    $("intelligence-study-summary").textContent = report ? `Okno badania: ${time(report.since)} — ${time(report.until)} · zdarzenia: ${number(report.totalEvents, 0)} · pomiary: ${number(report.totalMeasurements, 0)} · horyzont: ${number(report.horizonMinutes, 0)} min` : "Wybierz zakres i uruchom obliczenie na zebranych danych.";
    $("intelligence-study-disclaimer").textContent = report ? text(report.disclaimer) : "";
    table("intelligence-study-list", groups, 7, report ? "Brak grup z pomiarami w tym zakresie." : "Brak obliczonego raportu.", (row, group) => {
      cell(row, text(group.category)); cell(row, market(group.market) + " · " + text(group.symbol));
      const samples = cell(row, number(group.count, 0));
      if (Number.isFinite(group.excludedOverlap)) note(samples, "Wykluczone nakładanie: " + number(group.excludedOverlap, 0));
      const earlier = cell(row, `${number(group.trainCount, 0)} / średnia ${pct(group.trainMeanPct)}`);
      note(earlier, time(group.trainFrom) + " — " + time(group.trainUntil));
      if (group.trainDirection === "up" || group.trainDirection === "down") note(earlier, "Kierunek średniej: " + (group.trainDirection === "up" ? "wzrost" : "spadek"));
      const later = cell(row, `${number(group.validationCount, 0)} / średnia ${pct(group.validationMeanPct)}`);
      note(later, time(group.validationFrom) + " — " + time(group.validationUntil));
      const accuracy = cell(row, pct(group.validationDirectionAccuracyPct));
      if (Number.isFinite(group.validationLower95Pct)) note(accuracy, "Dolna granica Wilsona 95%: " + pct(group.validationLower95Pct));
      cell(row, ({ insufficient: "Za mało próbek", validated: "Zgodność kierunku w późniejszych danych (nie przewaga handlowa)", "not-confirmed": "Brak potwierdzenia" })[group.status] || text(group.status));
    });
  }
  function controls() {
    const can = visible && ready && supported && !!state && state.status !== "unavailable" && !pending;
    $("intelligence-toggle").disabled = !can;
    $("intelligence-refresh").disabled = !can || !enabled() || state?.refreshing === true;
    $("intelligence-save").disabled = !can || !dirty;
    $("intelligence-discard").disabled = !can || !dirty;
    $("intelligence-symbols").disabled = !can;
    for (const field of $("intelligence-source-options").querySelectorAll("input")) field.disabled = !can;
    $("intelligence-study-run").disabled = !can || studyPending;
  }
  function render() {
    if (!visible) return;
    const status = $("intelligence-status");
    status.textContent = readError || (!ready ? "Oczekiwanie na silnik…" : !supported ? "Silnik nie obsługuje Market Intelligence." : !state ? "Pobieranie lokalnego stanu…" : state.status === "unavailable" ? "Market Intelligence niedostępne · sprawdź zapis i uruchom aplikację ponownie" : !enabled() ? "Obserwacje wyłączone · zapisane dane pozostają dostępne" : state.refreshing ? "Włączone · odświeżanie źródeł w tle" : "Obserwacje włączone · odczyty publiczne w tle");
    status.dataset.status = readError || state?.status === "unavailable" ? "unavailable" : !state || !ready ? "loading" : enabled() ? "ready" : "idle";
    $("intelligence-toggle").textContent = enabled() ? "Wstrzymaj obserwacje" : "Włącz obserwacje";
    if (section === "overview") overview();
    if (section === "intel-news") renderNews();
    if (section === "intel-calendar") renderCalendar();
    if (section === "intel-reactions") renderReactions();
    if (section === "intel-sources") renderSources();
    controls();
  }
  function accept(response) {
    if (response?.ok !== true) throw new Error(responseError(response));
    const result = response.snapshot;
    if (typeof result?.config?.enabled !== "boolean" || !Array.isArray(result.sources) || !Array.isArray(result.events) || !Array.isArray(result.reactions)) throw new Error("Silnik zwrócił nieprawidłowy stan Market Intelligence.");
    state = result; readError = "";
  }
  async function poll(force = false) {
    if (!visible || !ready || !supported || polling || pending || (!force && Date.now() - lastPoll < 4000)) return;
    polling = true; lastPoll = Date.now(); const version = generation;
    try { const response = await bridge.intelligenceSnapshot(); if (version === generation) accept(response); }
    catch (error) { if (version === generation) readError = error.message; }
    finally { polling = false; render(); }
  }
  async function action(method, payload, id, success, after) {
    if (!visible || !ready || !supported || !state || pending) return;
    pending = true; generation++; controls(); feedback(id, "Zlecanie operacji…");
    try {
      const response = payload === undefined ? await bridge[method]() : await bridge[method](payload);
      accept(response); after?.(); feedback(id, success);
    } catch (error) { feedback(id, error.message, true); }
    finally { pending = false; lastPoll = 0; render(); void poll(true); }
  }
  $("intelligence-toggle").addEventListener("click", () => {
    const turnOn = !enabled();
    void action("intelligenceConfigure", { enabled: turnOn }, "intelligence-feedback", turnOn ? "Włączono obserwacje publicznych źródeł." : "Wstrzymano obserwacje. Zapisane dane są zachowane.");
  });
  $("intelligence-refresh").addEventListener("click", () => {
    if (enabled()) void action("intelligenceRefresh", undefined, "intelligence-feedback", "Zlecono odświeżanie. Sprawdź czas i stan każdego źródła.");
  });
  $("intelligence-settings-form").addEventListener("input", () => { dirty = true; controls(); });
  $("intelligence-settings-form").addEventListener("submit", event => {
    event.preventDefault();
    const symbols = $("intelligence-symbols").value.toUpperCase().split(/[;,\s]+/).filter(Boolean);
    if (symbols.length < 1 || symbols.length > 5 || new Set(symbols).size !== symbols.length || symbols.some(s => !/^[A-Z0-9]{1,32}USDT$/.test(s))) {
      return feedback("intelligence-settings-feedback", "Podaj od 1 do 5 różnych prawidłowych symboli USDT.", true);
    }
    const sources = Object.fromEntries([...$("intelligence-source-options").querySelectorAll("input[name=intelligence-source]")].map(input => [input.dataset.source, input.checked]));
    void action("intelligenceConfigure", { symbols, sources }, "intelligence-settings-feedback", "Zapisano konfigurację obserwacji.", () => { dirty = false; draftKey = ""; });
  });
  $("intelligence-discard").addEventListener("click", () => { dirty = false; draftKey = ""; feedback("intelligence-settings-feedback"); render(); });
  for (const id of ["intelligence-news-filter", "intelligence-news-importance", "intelligence-calendar-filter", "intelligence-reaction-market", "intelligence-reaction-symbol"]) $(id).addEventListener("input", render);
  $("intelligence-study-form").addEventListener("input", () => { studyVersion++; renderStudy(null); feedback("intelligence-study-status", "Parametry zmienione — przelicz ponownie."); });
  $("intelligence-study-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (!visible || !ready || !supported || studyPending) return;
    const options = { days: Number($("intelligence-study-days").value), horizonMinutes: Number($("intelligence-study-horizon").value) };
    studyPending = true; const version = ++studyVersion; controls(); feedback("intelligence-study-status", "Przeliczanie zapisanych danych…"); renderStudy(null);
    try {
      const response = await bridge.intelligenceStudy(options);
      if (response?.ok !== true || !Array.isArray(response.snapshot?.groups)) throw new Error(responseError(response));
      if (version === studyVersion) { renderStudy(response.snapshot); feedback("intelligence-study-status", "Przeliczono zapisane obserwacje."); }
    } catch (error) { if (version === studyVersion) feedback("intelligence-study-status", error.message, true); }
    finally { studyPending = false; controls(); }
  });
  renderStudy(null);
  window.poloqpMarketIntelligence = Object.freeze({
    update(context) {
      const changed = visible !== context.visible || ready !== context.ready || section !== context.section;
      visible = context.visible; ready = context.ready; section = context.section;
      if (visible && changed) { render(); void poll(true); }
      else if (visible) void poll();
    }
  });
  window.setInterval(() => { if (!document.hidden) void poll(); }, 4000);
})();
