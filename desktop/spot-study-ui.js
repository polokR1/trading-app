"use strict";

(() => {
  const $ = id => document.getElementById("spot-study-" + id);
  const bridge = window.poloqp;
  const i18n = window.poloqpI18n;
  const t = value => i18n?.text(value) ?? value;
  const statuses = {
    stopped: "Porównanie zatrzymane.",
    waiting: "Oczekiwanie na dane rynku…",
    running: "Porównanie działa.",
    halted: "Porównanie wstrzymane przez limit ryzyka.",
    error: "Wystąpił błąd zapisu wyników porównania."
  };
  const supported = ["spotStudySnapshot", "spotStudyStart", "spotStudyStop"].every(method => typeof bridge?.[method] === "function");
  const unavailable = "Stan porównania niedostępny.";
  let visible = false;
  let ready = false;
  let reading = false;
  let changing = false;
  let generation = 0;
  let nextPoll = 0;
  let snapshot;
  let readError = "";
  let actionError = "";

  function write(id, text) {
    if ($(id).textContent !== text) $(id).textContent = text;
  }

  function render() {
    if (!visible) return;
    const enabled = ready && supported && !changing && !readError && snapshot;
    $("start").disabled = !enabled || snapshot.running || snapshot.status === "halted" || snapshot.status === "error";
    $("stop").disabled = !enabled || !snapshot.running;
    const status = !ready || !supported || readError ? "unavailable" : snapshot?.status ?? "loading";
    $("status").dataset.status = status;
    write("status", t(status === "unavailable" ? unavailable : statuses[status] ?? "Odczytywanie stanu porównania…"));
    write("error", t(actionError || readError));
    $("error").hidden = !(actionError || readError);

    const amounts = new Intl.NumberFormat(i18n?.locale ?? "pl-PL", { maximumFractionDigits: 2 });
    const counts = new Intl.NumberFormat(i18n?.locale ?? "pl-PL", { maximumFractionDigits: 0 });
    for (const arm of ["control", "cooldown"]) {
      const metrics = snapshot?.[arm];
      write(arm + "-net", Number.isFinite(metrics?.net) ? amounts.format(metrics.net) : "—");
      write(arm + "-closed", Number.isSafeInteger(metrics?.closed) ? counts.format(metrics.closed) : "—");
      write(arm + "-drawdown", Number.isFinite(metrics?.maxDrawdownPct) ? amounts.format(metrics.maxDrawdownPct) + "%" : "—");
      write(arm + "-blocked", Number.isSafeInteger(metrics?.blockedBars) ? counts.format(metrics.blockedBars) : "—");
      window.poloqpFinancial?.metric("spot-study-" + arm + "-net", metrics?.net);
      window.poloqpFinancial?.metric("spot-study-" + arm + "-drawdown", metrics?.maxDrawdownPct, "drawdown");
    }

    const scan = Number.isSafeInteger(snapshot?.scanAt) && snapshot.scanAt > 0 ? new Date(snapshot.scanAt) : null;
    if (scan && Number.isFinite(scan.getTime())) {
      $("scan").dateTime = scan.toISOString();
      write("scan", new Intl.DateTimeFormat(i18n?.locale ?? "pl-PL", { dateStyle: "short", timeStyle: "medium" }).format(scan));
    } else {
      $("scan").removeAttribute("datetime");
      write("scan", "—");
    }
  }

  async function request(method) {
    const read = method === "spotStudySnapshot";
    if (!visible || !ready || !supported || changing || (read && reading)) return;
    const currentGeneration = read ? generation : ++generation;
    if (read) reading = true;
    else {
      changing = true;
      actionError = "";
      render();
    }
    try {
      const response = await bridge[method]();
      if (currentGeneration !== generation) return;
      if (response?.ok !== true) throw response?.error;
      const state = response.snapshot;
      if (typeof state?.running !== "boolean" || !Object.hasOwn(statuses, state.status)) throw new Error(unavailable);
      snapshot = state;
      readError = "";
    } catch (error) {
      if (currentGeneration !== generation) return;
      const message = typeof error?.message === "string" && error.message
        ? error.message : read ? unavailable : "Nie udało się zmienić stanu porównania.";
      if (read) readError = message;
      else actionError = message;
    } finally {
      if (read) reading = false;
      else changing = false;
      render();
    }
  }

  $("start").addEventListener("click", () => { if (!$("start").disabled) void request("spotStudyStart"); });
  $("stop").addEventListener("click", () => { if (!$("stop").disabled) void request("spotStudyStop"); });

  window.poloqpSpotStudy = Object.freeze({
    update(active, engineReady) {
      if ((active && !visible) || (engineReady && !ready)) nextPoll = 0;
      visible = active;
      ready = engineReady;
      render();
      if (!visible || !ready || !supported || reading || changing || document.hidden || Date.now() < nextPoll) return;
      nextPoll = Date.now() + 1000;
      void request("spotStudySnapshot");
    }
  });
})();
