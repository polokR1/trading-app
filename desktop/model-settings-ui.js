"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const bridge = window.poloqp;
  const i18n = window.poloqpI18n;
  const t = value => i18n?.text(value) ?? value;
  const scanner = {
    minTurnover: ["turnover", "Minimalny obrót 24 h (USDT)", " USDT"],
    maxSpreadPct: ["spread", "Maksymalny spread (%)", "%"],
    analysisSize: ["batch", "Liczba analizowanych par", ""]
  };
  const reasons = {
    "rate-limited": "Silnik uwzględnił ograniczenia liczby zapytań.",
    "scan-cap": "Wielkość partii wpływa na liczbę odczytów podczas skanu.",
    "liquidity-guard": "Wyższy próg ogranicza skan do par o większym obrocie.",
    "spread-guard": "Niższy próg ogranicza koszt szerokiego spreadu."
  };
  const operations = {
    read: ["modelSettings", "Odczytywanie ustawień automatu…", "Nie udało się odczytać ustawień automatu."],
    save: ["saveModelSettings", "Zapisywanie ustawień automatu…", "Nie udało się zapisać ustawień automatu. Sprawdź pola i stan wybranego trybu."],
    suggest: ["suggestModelSettings", "Przygotowywanie propozycji…", "Nie udało się przygotować propozycji. Spróbuj ponownie."]
  };
  const supported = typeof bridge?.modelSettings === "function" && typeof bridge?.saveModelSettings === "function";
  const panels = new Map();
  const goalEnabled = () => $("setting-daily-goal-enabled");
  const goalTarget = () => $("setting-daily-target");
  const goalAction = () => $("setting-daily-action");

  function element(panel, suffix) {
    return $(panel.prefix + "-" + suffix);
  }

  function write(target, value) {
    if (target.textContent !== value) target.textContent = value;
  }

  function format(value, unit = "") {
    return Number.isFinite(value) ? new Intl.NumberFormat(i18n?.locale ?? "pl-PL").format(value) + unit : "—";
  }

  function trackedRunning(panel) {
    return panel.running ?? panel.mode?.snapshot?.running;
  }

  function canEdit(panel) {
    return panel.ready && Boolean(panel.mode?.snapshot) && !panel.mode.phase && trackedRunning(panel) === false;
  }

  function canSuggest(panel) {
    return panel.ready && Boolean(panel.mode?.snapshot) && !panel.mode.phase && typeof bridge?.suggestModelSettings === "function";
  }

  function populate(panel) {
    const mode = panel.mode;
    const settings = mode?.snapshot?.settings;
    for (const [field, input] of panel.inputs) input.value = mode?.draft?.values[field] ?? settings?.[field] ?? "";
    if (!panel.goal) return;
    goalEnabled().checked = mode?.draft?.enabled ?? (settings?.dailyProfitTargetPct > 0);
    goalTarget().value = mode?.goalTarget ?? "10";
    goalAction().value = mode?.draft?.action ?? settings?.dailyGoalAction ?? "pause";
  }

  function collect(panel) {
    const values = Object.fromEntries(panel.inputs.map(([field, input]) => [field, input.valueAsNumber]));
    if (panel.goal) {
      values.dailyProfitTargetPct = goalEnabled().checked ? goalTarget().valueAsNumber : 0;
      values.dailyGoalAction = goalAction().value;
    }
    return values;
  }

  function isDirty(panel) {
    if (!panel.mode?.draft || !panel.mode.snapshot) return false;
    const saved = panel.mode.snapshot.settings;
    return Object.entries(collect(panel)).some(([field, value]) => saved[field] !== value);
  }

  function rememberDraft(panel) {
    const mode = panel.mode;
    mode.draft = { values: Object.fromEntries(panel.inputs.map(([field, input]) => [field, input.value])) };
    if (panel.goal) {
      mode.draft.enabled = goalEnabled().checked;
      mode.draft.action = goalAction().value;
      mode.goalTarget = goalTarget().value;
    }
    mode.feedback = null;
  }

  function status(panel) {
    const mode = panel.mode;
    if (!panel.ready) return ["Ustawienia automatu czekają na gotowy silnik.", "waiting"];
    if (!supported) return ["Ustawienia tego automatu są niedostępne.", "error"];
    if (mode.phase) return [operations[mode.phase][1], "waiting"];
    if (!mode.snapshot) return mode.feedback ?? ["Odczytywanie ustawień automatu…", "waiting"];
    if (trackedRunning(panel) !== false) return ["Zatrzymaj wybrany automat, aby zmienić jego ustawienia.", "waiting"];
    if (mode.feedback) return mode.feedback;
    return isDirty(panel) ? ["Ustawienia zawierają niezapisane zmiany.", "waiting"] : ["", ""];
  }

  function renderSuggestion(panel) {
    const mode = panel.mode;
    const suggestion = mode.suggestion;
    element(panel, "suggestion").hidden = !suggestion;
    const preview = element(panel, "preview");
    preview.hidden = !suggestion?.changes.length;
    preview.disabled = !canEdit(panel) || !mode.selected.size;
    if (panel.displayedSuggestion !== suggestion || panel.displayedLocale !== i18n?.locale) {
      panel.displayedSuggestion = suggestion;
      panel.displayedLocale = i18n?.locale;
      const list = element(panel, "suggestion-changes");
      list.replaceChildren();
      if (!suggestion) return;
      const { basis, evidence, changes } = suggestion;
      const hours = evidence.windowMinutes / 60;
      const windowSize = Number.isInteger(hours) ? format(hours, " h") : format(evidence.windowMinutes, " min");
      const summary = [
        t(basis === "recent" ? "Dane z ostatnich skanów" : "Wartości odniesienia"),
        t("Skany") + " " + format(evidence.scans),
        t("Skany z sygnałem") + " " + format(evidence.signalScans),
        t("Ograniczenia zapytań") + " " + format(evidence.rateLimits),
        t("Dostępne wpisy z okresu do") + " " + windowSize
      ];
      if (!changes.length) summary.push(t("Silnik proponuje obecne wartości."));
      write(element(panel, "suggestion-summary"), summary.join(" · "));
      for (const change of changes) {
        const { field, current, suggested, reason } = change;
        const label = document.createElement("label");
        label.className = "toggle";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = mode.selected.has(field);
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) mode.selected.add(field);
          else mode.selected.delete(field);
          if (panel.mode === mode) preview.disabled = !canEdit(panel) || !mode.selected.size;
        });
        const line = document.createElement("span");
        const [, fieldLabel, unit] = scanner[field];
        line.textContent = t(fieldLabel) + " · " + format(current, unit) + " → " + format(suggested, unit);
        const note = document.createElement("small");
        note.textContent = t(reasons[reason]);
        line.append(note);
        label.append(checkbox, line);
        const row = document.createElement("li");
        row.append(label);
        list.append(row);
      }
    }
  }

  function render(panel) {
    if (!panel.mode) return;
    const mode = panel.mode;
    const editable = canEdit(panel);
    element(panel, "fields").disabled = !editable;
    element(panel, "save").disabled = !editable || !isDirty(panel);
    element(panel, "suggest").disabled = !canSuggest(panel);
    element(panel, "reload").hidden = !panel.ready || !supported || Boolean(mode.phase) || !mode.readFailed;
    if (panel.goal) {
      $("daily-goal-settings").disabled = !editable;
      goalEnabled().disabled = !editable;
      goalTarget().disabled = !editable || !goalEnabled().checked;
      goalAction().disabled = !editable || !goalEnabled().checked;
    }
    const [message, kind] = status(panel);
    const feedback = element(panel, "status");
    feedback.hidden = !message;
    feedback.dataset.kind = kind;
    feedback.className = kind === "error" ? "action-status error" : "action-status";
    write(feedback, t(message));
    if (panel.exchange) {
      write(element(panel, "mode"), (mode.environment === "live-trading" ? "Bybit Live" : "Bybit Demo")
        + " · " + (mode.market === "futures" ? "Futures USDT" : "Spot"));
    }
    const rules = mode.snapshot?.rules;
    write(element(panel, "forecast"), format(rules?.forecastMinutes, " min"));
    if (!panel.exchange) {
      write(element(panel, "stop"), format(rules?.stopLossPct, "%"));
      write(element(panel, "take"), format(rules?.takeProfitPct, "%"));
    }
    renderSuggestion(panel);
  }

  function acceptSettings(panel, mode, snapshot) {
    const { rules, settings, running } = snapshot;
    if (typeof running !== "boolean" || !Number.isFinite(rules?.forecastMinutes)
        || panel.inputs.some(([field]) => !Number.isFinite(settings?.[field]))
        || panel.goal && (!Number.isFinite(settings.dailyProfitTargetPct) || !["pause", "observe"].includes(settings.dailyGoalAction))) {
      throw new Error("Invalid model settings");
    }
    mode.snapshot = snapshot;
    mode.draft = null;
    if (panel.goal && settings.dailyProfitTargetPct > 0) mode.goalTarget = String(settings.dailyProfitTargetPct);
    if (panel.mode === mode) populate(panel);
  }

  function acceptSuggestion(mode, snapshot) {
    const { basis, evidence, changes, suggested } = snapshot;
    if (!["recent", "reference"].includes(basis) || !evidence || !Array.isArray(changes) || changes.length > 3
        || changes.some(change => !change || !Object.hasOwn(scanner, change.field) || !Object.hasOwn(reasons, change.reason)
          || !Number.isFinite(change.suggested) || change.suggested === change.current || suggested?.[change.field] !== change.suggested
          || mode.snapshot.settings[change.field] !== change.current)) {
      throw new Error("Invalid scanner recommendation");
    }
    mode.suggestion = { basis, evidence, changes };
    mode.selected = new Set(changes.map(change => change.field));
  }

  async function request(panel, operation, settings) {
    const mode = panel.mode;
    if (!mode || mode.phase) return;
    const [method, , error] = operations[operation];
    mode.phase = operation;
    mode.feedback = null;
    if (operation === "suggest") {
      mode.suggestion = null;
      mode.selected.clear();
    }
    render(panel);
    try {
      const args = operation === "save" ? [mode.environment, mode.market, settings] : [mode.environment, mode.market];
      const response = await bridge[method](...args);
      const snapshot = response?.snapshot;
      if (response?.ok !== true || snapshot?.environment !== mode.environment || snapshot.market !== mode.market) throw new Error();
      if (operation === "suggest") acceptSuggestion(mode, snapshot);
      else {
        acceptSettings(panel, mode, snapshot);
        mode.suggestion = null;
        mode.selected.clear();
        mode.readFailed = false;
        if (operation === "save") mode.feedback = ["Ustawienia automatu zapisano.", "success"];
      }
    } catch {
      if (operation === "read") mode.readFailed = true;
      mode.feedback = [error, "error"];
    } finally {
      mode.phase = null;
      if (panel.mode === mode) render(panel);
    }
  }

  for (const prefix of ["paper-spot-model", "paper-futures-model", "exchange-model"]) {
    const exchange = prefix === "exchange-model";
    const inputs = Object.entries(scanner).map(([field, [suffix]]) => [field, $(prefix + "-" + suffix)]);
    if (!exchange) inputs.push(["maxHoldMinutes", $(prefix + "-hold")]);
    if (prefix === "paper-futures-model") inputs.push(["trailingTakeProfitPct", $(prefix + "-trailing-take-profit")]);
    const panel = { prefix, inputs, exchange, goal: prefix === "paper-spot-model", ready: false, mode: null, modes: new Map() };
    panels.set(prefix, panel);
    function edit() {
      if (!canEdit(panel)) return;
      const trailing = panel.inputs.find(([name]) => name === "trailingTakeProfitPct")?.[1];
      if (trailing) {
        const pct = trailing.valueAsNumber;
        trailing.setCustomValidity(pct > 0 && pct < 0.3 ? t("Wybierz odstęp od 0,3% do 3% albo wpisz 0, aby wyłączyć.") : "");
      }
      rememberDraft(panel);
      render(panel);
    }
    for (const [, input] of inputs) input.addEventListener("input", edit);
    if (panel.goal) {
      goalEnabled().addEventListener("change", edit);
      goalTarget().addEventListener("input", edit);
      goalAction().addEventListener("change", edit);
    }
    const form = element(panel, "form");
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (canEdit(panel) && isDirty(panel) && form.reportValidity()) return request(panel, "save", collect(panel));
    });
    element(panel, "reload").addEventListener("click", () => {
      if (panel.ready && supported && panel.mode?.readFailed) return request(panel, "read");
    });
    element(panel, "suggest").addEventListener("click", () => {
      if (canSuggest(panel)) return request(panel, "suggest");
    });
    element(panel, "preview").addEventListener("click", () => {
      if (!canEdit(panel) || !panel.mode.suggestion || !panel.mode.selected.size) return;
      for (const change of panel.mode.suggestion.changes) {
        if (panel.mode.selected.has(change.field)) element(panel, scanner[change.field][0]).value = change.suggested;
      }
      rememberDraft(panel);
      panel.mode.feedback = ["Wstawiono wybrane propozycje. Sprawdź pola i zapisz ustawienia automatu.", "waiting"];
      render(panel);
    });
  }

  window.poloqpModelSettings = Object.freeze({
    update(prefix, context) {
      const panel = panels.get(prefix);
      if (!panel) return;
      window.poloqpStrategySettings?.update(prefix, context);
      const previous = panel.mode;
      const wasReady = panel.ready;
      panel.ready = context?.ready === true;
      panel.running = context?.running;
      if (!context) { panel.mode = null; return; }
      const key = context.environment + ":" + context.market;
      if (!panel.modes.has(key)) panel.modes.set(key, {
        environment: context.environment, market: context.market, snapshot: null, phase: null, readFailed: false,
        draft: null, feedback: null, suggestion: null, selected: new Set(), goalTarget: "10"
      });
      panel.mode = panel.modes.get(key);
      if (previous !== panel.mode) populate(panel);
      render(panel);
      if (panel.ready && supported && !panel.mode.snapshot && !panel.mode.phase
          && (!panel.mode.readFailed || previous !== panel.mode || !wasReady)) void request(panel, "read");
    }
  });
})();
