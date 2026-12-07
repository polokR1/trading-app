"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const bridge = window.poloqp;
  const i18n = window.poloqpI18n;
  const t = value => i18n?.text(value) ?? value;
  const panels = new Map();
  const supported = typeof bridge?.strategySnapshot === "function"
    && typeof bridge?.saveStrategySelection === "function";
  const learningModes = { off: "Wyłączone", observe: "Obserwuj", adaptive: "Dostosuj skan Paper" };
  const learningStatuses = {
    off: "Wyłączone", insufficient: "Za mało rozliczonych prób", review: "Powtarzalna strata po kosztach",
    retain: "Brak podstaw do ograniczenia", suppressed: "Tymczasowo pomijana w Paper",
    "retained-last": "Sygnał pozostaje włączony"
  };
  const nf = () => new Intl.NumberFormat(i18n?.locale ?? "pl-PL", { maximumFractionDigits: 4 });
  const val = (value, currency = "") => Number.isFinite(value) ? nf().format(value) + currency : "—";

  function byId(panel, suffix) { return $(panel.prefix + "-strategy-" + suffix); }
  function same(a, b) { return [...a].sort().join(",") === [...b].sort().join(","); }
  function editable(panel) {
    return supported && panel.ready && panel.running === false && panel.mode?.snapshot && !panel.mode.busy;
  }
  function render(panel) {
    if (!panel.mode) return;
    const mode = panel.mode, data = mode.snapshot;
    const options = byId(panel, "options");
    if (data && mode.drawn !== data.available) {
      mode.drawn = data.available;
      options.replaceChildren();
      for (const strategy of data.available) {
        const label = document.createElement("label");
        label.className = "toggle strategy-option";
        const box = document.createElement("input");
        box.type = "checkbox"; box.value = strategy.id;
        const span = document.createElement("span");
        span.textContent = t(strategy.label);
        box.addEventListener("change", () => {
          if (!editable(panel)) { box.checked = mode.selected.has(strategy.id); return; }
          if (box.checked) mode.selected.add(strategy.id);
          else mode.selected.delete(strategy.id);
          mode.message = mode.selected.size ? "Wybór strategii wymaga zapisania." : "Wybierz przynajmniej jedną strategię.";
          render(panel);
        });
        label.append(box, span);
        options.append(label);
      }
    }
    for (const box of options.querySelectorAll('input[type="checkbox"]')) {
      box.checked = mode.selected.has(box.value);
      box.disabled = !editable(panel);
    }
    const hasSignal = ["model", "trend", "breakout", "poloq"].some(id => mode.selected.has(id));
    byId(panel, "save").disabled = !editable(panel) || !hasSignal
      || same(mode.selected, data?.selection ?? []);
    byId(panel, "refresh").disabled = !supported || !panel.ready || mode.busy;
    const message = mode.busy ? "Odczyt lub zapis danych strategii…"
      : mode.error ? mode.error
        : data?.learningError ? "Zapisywanie historii nauki nie działa. Sprawdź lokalną bazę."
          : !hasSignal ? "Wybierz strategię tworzącą sygnały: Poloq strategy, Model, Trend albo Wybicie."
            : data?.environment === "live-trading" && mode.selected.has("poloq")
              ? "Zlecenia Poloq na Live wymagają osobnego potwierdzenia przy każdym ręcznym uruchomieniu automatu."
              : mode.message || "Zapisz wybrane strategie — będą używane do wyznaczania nowych sygnałów wejścia.";
    const status = byId(panel, "status");
    status.textContent = t(message);
    status.classList.toggle("negative", Boolean(mode.error || data?.learningError));
    renderLearning(panel, data?.learning);
    const analysis = byId(panel, "analysis");
    const results = byId(panel, "results");
    const groups = data?.summary?.bySelection ?? [];
    const scope = data?.environment === "paper-auto" || data?.environment === "paper-futures";
    analysis.textContent = t(!data ? "Brak danych strategii."
      : !scope ? "Tryb obserwacji Demo i Live korzysta z analogicznego rynku Paper."
        : !groups.length ? "Brak jeszcze zapisanych zamknięć Paper z przypisanym zestawem strategii. Dane zapiszą się automatycznie po transakcji."
          : "Zapisanych rozliczonych transakcji: " + data.recorded
            + ". Wyniki są netto po opłatach; opłat nie odejmuj ponownie. Zestawy bez wystarczających prób nie mogą być uznane za skuteczniejsze.");
    const signature = JSON.stringify([i18n?.locale, groups]);
    if (mode.renderedEvidence !== signature) {
      mode.renderedEvidence = signature;
      const body = results.tBodies[0];
      body.replaceChildren();
      for (const item of groups) {
        const row = body.insertRow();
        for (const text of [
          item.selection.join(" + "), val(item.trades), val(item.wins),
          val(item.netUsdt), val(item.feesUsdt)
        ]) row.insertCell().textContent = text;
        row.cells[3].className = item.netUsdt < 0 ? "negative" : item.netUsdt > 0 ? "positive" : "";
        row.cells[4].className = item.feesUsdt > 0 ? "negative" : "";
      }
    }
    results.hidden = !groups.length;
    const sources = byId(panel, "sources");
    const actual = data?.summary?.byStrategy ?? [];
    const signatureActual = JSON.stringify([i18n?.locale, actual]);
    if (mode.renderedSource !== signatureActual) {
      mode.renderedSource = signatureActual;
      sources.tBodies[0].replaceChildren();
      for (const item of actual) {
        const row = sources.tBodies[0].insertRow();
        for (const value of [
          item.strategy, val(item.trades), val(item.wins), val(item.netUsdt), val(item.feesUsdt)
        ]) row.insertCell().textContent = value;
        row.cells[3].className = item.netUsdt < 0 ? "negative" : item.netUsdt > 0 ? "positive" : "";
        row.cells[4].className = item.feesUsdt > 0 ? "negative" : "";
      }
    }
    sources.hidden = !actual.length;
    const recommendation = data?.recommendation;
    byId(panel, "use-memory").disabled = !editable(panel) || !recommendation
      || !Array.isArray(recommendation.selection);
    byId(panel, "recommendation").textContent = recommendation
      ? "Wstępna propozycja z pamięci: " + recommendation.selection.join(" + ")
        + " · zamknięcia: " + val(recommendation.trades) + " · wynik: " + val(recommendation.netUsdt)
        + " USDT · udział zyskownych: " + val(100 * recommendation.winRate) + "%"
        + ". Nie stosować na Live bez niezależnej weryfikacji."
      : "Brak propozycji: potrzeba co najmniej 30 rozliczonych transakcji Paper w jednym zestawie, dodatniego wyniku i >52% zyskownych zamknięć.";
    const hourly = byId(panel, "hours");
    const slots = (data?.summary?.byUtcHour ?? []).slice().sort((a, b) => b.trades - a.trades).slice(0, 40);
    const signatureHours = JSON.stringify([i18n?.locale, slots]);
    if (mode.renderedHours !== signatureHours) {
      mode.renderedHours = signatureHours;
      hourly.tBodies[0].replaceChildren();
      for (const slot of slots) {
        const row = hourly.tBodies[0].insertRow();
        for (const label of [
          ["Pon", "Wt", "Śr", "Czw", "Pt", "Sob", "Nd"][slot.dayUtc] ?? "—",
          String(slot.hourUtc).padStart(2, "0") + ":00", val(slot.trades),
          val(slot.netUsdt), val(slot.winRate * 100) + "%"
        ]) row.insertCell().textContent = label;
        row.cells[3].className = slot.netUsdt < 0 ? "negative" : slot.netUsdt > 0 ? "positive" : "";
      }
    }
    hourly.hidden = !slots.length;
    const poloq = data?.poloqResearch;
    const observations = Array.isArray(poloq?.byUtcTime)
      ? poloq.byUtcTime.filter(row => Number.isInteger(row.samples) && row.samples > 0) : [];
    const researchStatus = $(panel.prefix + "-poloq-status");
    researchStatus.textContent = data?.poloqStorageError
      ? "Błąd zapisu badania Poloq strategy. Nowe wejścia tej strategii są zablokowane."
      : "Poloq strategy · zapisane obserwacje: " + val(poloq?.observations)
        + " · rozliczone: " + val(poloq?.settled)
        + ". Kolumna pokazuje wyłącznie warunkowy wynik historyczny po kosztach."
        + " Puste okna i niewystarczająca historia nie są sygnałami do handlu.";
    researchStatus.classList.toggle("negative", Boolean(data?.poloqStorageError));
    const flowTable = $(panel.prefix + "-poloq-hours");
    const signatureFlow = JSON.stringify([i18n?.locale, observations]);
    if (mode.renderedFlow !== signatureFlow) {
      mode.renderedFlow = signatureFlow;
      flowTable.tBodies[0].replaceChildren();
      for (const item of observations) {
        const row = flowTable.tBodies[0].insertRow();
        for (const value of [
          ["Pon", "Wt", "Śr", "Czw", "Pt", "Sob", "Nd"][item.dayUtc] ?? "—",
          String(item.hourUtc).padStart(2, "0") + ":00",
          val(item.samples), val(item.avgNetPct)
        ]) row.insertCell().textContent = value;
        row.cells[3].className = item.avgNetPct < 0 ? "negative" : item.avgNetPct > 0 ? "positive" : "";
      }
    }
    flowTable.hidden = observations.length === 0;
  }

  function renderLearning(panel, report) {
    panel.learning.hidden = !report;
    if (!report) return;
    const signature = JSON.stringify([report, i18n?.locale, Boolean(editable(panel))]);
    if (signature === panel.learningSignature) return;
    panel.learningSignature = signature;
    const heading = document.createElement("h4");
    heading.textContent = t("Samouczenie strategii");
    const help = document.createElement("p");
    help.className = "muted";
    help.textContent = t(report.adaptiveAvailable
      ? "Źródło: rozliczone transakcje Paper tego rynku. Tryb adaptacyjny może czasowo pomijać jedną słabą strategię."
      : "Źródło: rozliczone transakcje Paper tego rynku. W Demo i Live dostępna jest obserwacja.");
    const list = document.createElement("ul");
    for (const item of report.strategies) {
      const row = list.appendChild(document.createElement("li"));
      const label = row.appendChild(document.createElement("label"));
      const title = panel.mode.snapshot.available.find(option => option.id === item.strategy)?.label ?? item.strategy;
      label.append(t(title) + " ");
      const select = label.appendChild(document.createElement("select"));
      select.dataset.strategyLearning = item.strategy;
      for (const name of report.adaptiveAvailable ? Object.keys(learningModes) : ["off", "observe"]) {
        select.add(new Option(t(learningModes[name]), name));
      }
      select.value = item.mode;
      select.disabled = !editable(panel) || typeof bridge.saveStrategyLearning !== "function";
      select.addEventListener("change", () => void saveLearning(panel, panel.mode, item.strategy, select.value));
      const note = row.appendChild(document.createElement("p"));
      const latest = item.validation;
      note.textContent = t(learningStatuses[item.status] ?? item.status) + " · "
        + t("Ocena na późniejszej próbie") + " " + val(latest?.trades) + " · " + val(latest?.netUsdt, " USDT");
      if (item.mistakes?.length) {
        const mistakes = row.appendChild(document.createElement("small"));
        mistakes.textContent = t("Powody strat") + " · " + item.mistakes.map(entry =>
          t(entry.reason) + " " + val(entry.trades)).join(" · ");
      }
    }
    panel.learning.replaceChildren(heading, help, list);
  }

  async function saveLearning(panel, mode, strategy, choice) {
    if (!editable(panel) || typeof bridge.saveStrategyLearning !== "function") return;
    mode.busy = true;
    mode.error = null;
    render(panel);
    try {
      const result = await bridge.saveStrategyLearning(mode.environment, mode.market, strategy, choice);
      const data = result?.snapshot;
      if (result?.ok !== true || data?.environment !== mode.environment || data.market !== mode.market || !data.learning) {
        throw new Error(result?.error?.message);
      }
      mode.snapshot = data;
      mode.message = "Zapisano tryb samouczenia.";
    } catch (error) {
      mode.error = error.message || "Nie udało się zapisać trybu samouczenia.";
    } finally {
      mode.busy = false;
      if (panel.mode === mode) render(panel);
    }
  }

  async function load(panel, mode) {
    if (!supported || mode.busy) return;
    mode.busy = true; mode.error = null; mode.message = null;
    if (panel.mode === mode) render(panel);
    try {
      const result = await bridge.strategySnapshot(mode.environment, mode.market);
      const data = result?.snapshot;
      if (result?.ok !== true || data?.environment !== mode.environment || data?.market !== mode.market
        || !Array.isArray(data.selection) || !Array.isArray(data.available) || !data.summary) throw new Error();
      mode.snapshot = data;
      mode.selected = new Set(data.selection);
      mode.error = null;
    } catch { mode.error = "Nie udało się odczytać danych strategii z lokalnego silnika."; }
    finally { mode.busy = false; if (panel.mode === mode) render(panel); }
  }

  async function save(panel, mode) {
    if (!editable(panel) || !["model", "trend", "breakout", "poloq"].some(id => mode.selected.has(id))) return;
    mode.busy = true; mode.error = null;
    render(panel);
    try {
      const response = await bridge.saveStrategySelection(mode.environment, mode.market, [...mode.selected]);
      const data = response?.snapshot;
      if (response?.ok !== true || data?.environment !== mode.environment || data.market !== mode.market
        || !same(data.selection, mode.selected)) throw new Error();
      mode.snapshot = data;
      mode.selected = new Set(data.selection);
      mode.message = "Strategie zapisano. Zmiana obowiązuje przy kolejnych skanach automatu.";
    } catch { mode.error = "Nie zapisano wyboru. Zatrzymaj automat i sprawdź bazę danych."; }
    finally { mode.busy = false; if (panel.mode === mode) render(panel); }
  }

  for (const prefix of ["paper-spot-model", "paper-futures-model", "exchange-model"]) {
    const panel = { prefix, ready: false, running: null, mode: null, modes: new Map() };
    panel.learning = document.createElement("section");
    panel.learning.hidden = true;
    byId(panel, "analysis").before(panel.learning);
    panels.set(prefix, panel);
    byId(panel, "save").addEventListener("click", () => {
      if (panel.mode) void save(panel, panel.mode);
    });
    byId(panel, "refresh").addEventListener("click", () => {
      if (panel.mode) void load(panel, panel.mode);
    });
    byId(panel, "use-memory").addEventListener("click", () => {
      if (!editable(panel) || !panel.mode.snapshot?.recommendation) return;
      panel.mode.selected = new Set(panel.mode.snapshot.recommendation.selection);
      panel.mode.message = "Wczytano zestaw z lokalnej pamięci. Sprawdź strategię i zapisz ją przed użyciem.";
      render(panel);
    });
  }

  window.poloqpStrategySettings = Object.freeze({
    update(prefix, context) {
      const panel = panels.get(prefix);
      if (!panel) return;
      panel.ready = context?.ready === true;
      panel.running = context?.running;
      window.poloqpPoloqTraining?.update(prefix, context);
      if (!context) { panel.mode = null; return; }
      const key = context.environment + "/" + context.market;
      if (!panel.modes.has(key)) panel.modes.set(key, {
        environment: context.environment, market: context.market,
        snapshot: null, selected: new Set(), drawn: null, busy: false, error: null, message: null
      });
      panel.mode = panel.modes.get(key);
      render(panel);
      if (panel.ready && supported && !panel.mode.snapshot && !panel.mode.busy && !panel.mode.error) {
        void load(panel, panel.mode);
      }
    }
  });
  window.addEventListener("poloqp-language", () => {
    for (const panel of panels.values()) { if (panel.mode) { panel.mode.drawn = null; render(panel); } }
  });
})();
