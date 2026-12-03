"use strict";

(() => {
  const bridge = window.poloqp;
  const $ = id => document.getElementById(id);
  const prefixes = ["paper-spot-model", "paper-futures-model", "exchange-model"];
  const panels = new Map(prefixes.map(prefix => [prefix, {
    prefix, ready: false, market: "spot", environment: "paper-auto"
  }]));
  let state = null, polling = false, submitting = false, started = false, lastPoll = 0, error = "";
  const number = value => Number.isFinite(value)
    ? new Intl.NumberFormat("pl-PL", { maximumFractionDigits: 3 }).format(value) : "—";
  const yesterday = () => new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 - 86_400_000)
    .toISOString().slice(0, 10);
  const id = (panel, suffix) => $(panel.prefix + "-train-" + suffix);
  const parseSymbols = value => value.toUpperCase().split(/[\s,;]+/).filter(Boolean);

  function render(panel) {
    const working = state?.state === "running";
    const unavailable = state?.state === "unavailable";
    const ready = panel.ready && !polling && !submitting;
    id(panel, "start").disabled = !ready || working || unavailable;
    id(panel, "stop").disabled = !ready || !working;
    id(panel, "refresh").disabled = !ready;
    const message = state?.message ?? "Nie uruchomiono treningu na archiwalnych transakcjach.";
    const progress = state?.progress;
    const queue = state?.queue;
    id(panel, "status").textContent = error || message
      + (working && progress ? " · dni: " + number(progress.finished)
        + "/" + number(progress.total) + " · transakcje: " + number(progress.rows) : "")
      + (queue ? " · kolejka " + queue.completed + "/" + queue.total + (queue.current ? " · " + queue.current : "")
        + (queue.failures?.length ? " · " + queue.failures.map(item => item.symbol + " — " + item.message).join(" | ") : "") : "");
    id(panel, "status").classList.toggle("negative", Boolean(error || ["error", "partial"].includes(state?.state) || unavailable));
    const [symbol = ""] = parseSymbols(id(panel, "symbol").value);
    const saved = (state?.models ?? []).filter(row => row.market === panel.market && row.symbol === symbol)
      .sort((a, b) => b.days - a.days || b.horizonMinutes - a.horizonMinutes);
    const model = saved.find(row => row.days === Number(id(panel, "days").value)
      && row.horizonMinutes === Number(id(panel, "horizon").value));
    const archivedReport = model?.version === 1;
    const scalpReport = model?.horizonMinutes < 15;
    const analysisOnly = archivedReport || model?.days === 1 || scalpReport;
    id(panel, "summary").textContent = model
      ? "Ostatni zapisany model " + panel.market.toUpperCase() + " " + symbol
        + " · " + model.days + " dni do " + model.endDate + " UTC · ruch po "
        + model.horizonMinutes + " min · przetworzone transakcje: " + number(model.historicalTrades)
        + " · obserwacje: " + number(model.totalSamples)
        + " · uczenie: " + number(model.trainSamples) + " próbek"
        + " · test późniejszy: " + number(model.testSamples) + " próbek"
        + " · średni wynik testu: " + number(model.testNetPct)
        + "% po kosztach"
        + (analysisOnly ? scalpReport ? ". Scalping — raport obserwacyjny, nie aktywuje wejść." : ". Raport obserwacyjny."
          : " · profile spełniające progi: " + number(model.validatedGroups) + ".")
        + (archivedReport ? " Ruch ceny obejmuje wyłącznie próbę testową." : "")
      : "Brak zapisanego modelu dla wybranej pary, okresu i horyzontu. Możesz uruchomić trening.";
    const modelsTable = id(panel, "models");
    const modelsSignature = JSON.stringify([symbol, panel.market, saved]);
    if (modelsSignature !== panel.drawnModels) {
      panel.drawnModels = modelsSignature;
      const body = modelsTable.tBodies[0];
      body.replaceChildren();
      for (const entry of saved) {
        const row = body.insertRow();
        for (const value of [
          entry.days + " dni", entry.horizonMinutes + " min", entry.endDate,
          number(entry.trainSamples), number(entry.testSamples),
          number(entry.testNetPct),
          entry.horizonMinutes < 15 ? "Scalping · obserwacja" : entry.version === 1 || entry.days === 1 ? "Tylko obserwacja" : number(entry.validatedGroups)
        ]) row.insertCell().textContent = value;
        row.cells[5].className = entry.testNetPct < 0 ? "negative" : entry.testNetPct > 0 ? "positive" : "";
      }
    }
    modelsTable.hidden = !saved.length;
    const table = id(panel, "results");
    const view = id(panel, "view").value;
    const selectedDay = id(panel, "weekday").value;
    id(panel, "weekday").disabled = view !== "week-hour";
    const values = (view === "week-hour" ? model?.byWeekHour
      : view === "period" ? model?.byTime : model?.byHour ?? [])
      ?.filter(row => (row.movementSamples || row.trainSamples || row.testSamples)
        && (view !== "week-hour" || selectedDay === "all" || row.kind === "day-" + selectedDay)) ?? [];
    const signature = JSON.stringify([symbol, panel.market, view, selectedDay, model?.generatedAt, values]);
    if (signature !== panel.drawn) {
      panel.drawn = signature;
      const body = table.tBodies[0];
      body.replaceChildren();
      for (const item of values.slice(0, 800)) {
        const row = body.insertRow();
        for (const value of [
          item.kind.startsWith("day-")
            ? ["Niedz.", "Pon.", "Wt.", "Śr.", "Czw.", "Pt.", "Sob."][Number(item.kind.slice(4))]
            : item.kind === "weekday" ? "Pon.–pt." : "Weekend",
          String(item.hour).padStart(2, "0") + ":00",
          item.side === "long" ? "Kupujący" : "Sprzedający",
          item.strength === "high" ? "Duża" : "Umiarkowana",
          number(item.trainSamples), number(item.trainNetPct),
          number(item.testSamples), number(item.testNetPct),
          number(item.movementSamples ?? item.testSamples), number(item.priceChangePct),
          number(Number.isFinite(item.priceUpRate) ? item.priceUpRate * 100 : null),
          analysisOnly ? "Tylko obserwacja" : item.ready ? "Warunkowo dodatni" : "Brak potwierdzenia"
        ]) row.insertCell().textContent = value;
        row.cells[7].className = item.testNetPct < 0 ? "negative" : item.testNetPct > 0 ? "positive" : "";
        row.cells[9].className = item.priceChangePct < 0 ? "negative" : item.priceChangePct > 0 ? "positive" : "";
        row.cells[11].className = item.ready && !analysisOnly ? "positive" : "muted";
      }
    }
    table.hidden = values.length === 0;
  }
  function all() { for (const panel of panels.values()) render(panel); }
  async function poll(force = false) {
    if (polling || submitting || !started || typeof bridge?.poloqTrainStatus !== "function"
        || ![...panels.values()].some(p => p.ready)) return;
    if (!force && Date.now() - lastPoll < 2200) return;
    lastPoll = Date.now();
    polling = true;
    try {
      const result = await bridge.poloqTrainStatus();
      if (result?.ok !== true || !Array.isArray(result.snapshot?.models)) throw new Error();
      state = result.snapshot;
      error = "";
    } catch { error = "Nie można odczytać stanu treningu historycznego."; }
    finally { polling = false; all(); }
  }
  async function action(panel, type) {
    if (!panel.ready || polling || submitting || state?.state === "running" && type === "start") return;
    let input;
    if (type === "start") {
      const symbols = parseSymbols(id(panel, "symbol").value);
      const days = Number(id(panel, "days").value);
      const endDate = id(panel, "end").value;
      const horizonMinutes = Number(id(panel, "horizon").value);
      const costPct = Number(id(panel, "cost").value);
      if (!symbols.length || symbols.length > 5 || new Set(symbols).size !== symbols.length
        || symbols.some(symbol => !/^[A-Z0-9]{1,32}USDT$/.test(symbol))
        || ![1, 3, 7, 30].includes(days) || ![1, 3, 5, 15, 30, 60].includes(horizonMinutes)
        || !Number.isFinite(costPct) || costPct < .05 || costPct > 3
        || !/^\d{4}-\d\d-\d\d$/.test(endDate) || endDate > yesterday()) {
        error = "Wpisz do pięciu różnych par USDT i sprawdź datę UTC, okres oraz koszty.";
        all(); return;
      }
      input = { market: panel.market, ...(symbols.length === 1 ? { symbol: symbols[0] } : { symbols }), days, endDate, horizonMinutes, costPct };
    }
    error = "";
    submitting = true;
    all();
    try {
      const response = type === "start" ? await bridge.poloqTrainStart(input)
        : await bridge.poloqTrainCancel();
      if (response?.ok !== true || !response.snapshot) {
        error = response?.error?.message || "Nie udało się wykonać operacji treningu.";
      } else state = response.snapshot;
    } catch { error = "Brak odpowiedzi silnika treningowego."; }
    finally { submitting = false; all(); }
    if (!error) void poll(true);
  }

  for (const panel of panels.values()) {
    const end = id(panel, "end");
    end.max = yesterday();
    end.value = yesterday();
    id(panel, "start").addEventListener("click", () => { void action(panel, "start"); });
    id(panel, "stop").addEventListener("click", () => { void action(panel, "cancel"); });
    id(panel, "refresh").addEventListener("click", () => { void poll(true); });
    id(panel, "symbol").addEventListener("change", () => render(panel));
    id(panel, "days").addEventListener("change", () => render(panel));
    id(panel, "horizon").addEventListener("change", () => render(panel));
    id(panel, "view").addEventListener("change", () => render(panel));
    id(panel, "weekday").addEventListener("change", () => render(panel));
  }
  window.poloqpPoloqTraining = Object.freeze({
    update(prefix, context) {
      const panel = panels.get(prefix);
      if (!panel) return;
      panel.ready = context?.ready === true;
      panel.market = context?.market ?? "spot";
      panel.environment = context?.environment ?? "paper-auto";
      started = started || panel.ready;
      if (panel.ready && !state && !polling) void poll(true);
      render(panel);
    }
  });
  setInterval(() => { if (!document.hidden && state?.state === "running") void poll(); }, 2300);
  window.addEventListener("poloqp-language", all);
})();
