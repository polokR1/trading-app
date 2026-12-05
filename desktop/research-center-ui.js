"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const bridge = window.poloqp;
  const finite = Number.isFinite;
  const format = value => finite(value) ? new Intl.NumberFormat(window.poloqpI18n?.locale ?? "pl-PL", { maximumFractionDigits: 6 }).format(value) : "—";
  const pct = value => finite(value) ? format(value) + "%" : "—";
  const ratio = value => finite(value) ? pct(value * 100) : "—";
  const time = value => Number.isSafeInteger(value) && value > 0 && value < 8.64e15 ? new Date(value).toLocaleString(window.poloqpI18n?.locale ?? "pl-PL") : "—";
  const utc = value => Number.isSafeInteger(value) && value > 0 && value < 8.64e15 ? new Date(value).toISOString().slice(0, 10) : "—";
  const seconds = value => finite(value) ? format(value / 1000) + " s" : "—";
  const side = value => value === "long" ? "Long" : value === "short" ? "Short" : "—";
  const list = value => Array.isArray(value) ? value : [];
  const text = value => typeof value === "string" ? value : typeof value === "number" ? format(value) : value === true ? "Tak" : value === false ? "Nie" : "—";
  const marketLabel = value => value === "spot" ? "Spot" : value === "futures" ? "Futures" : text(value);
  const environmentLabel = value => ({ "paper-auto": "Paper Spot", "paper-futures": "Paper Futures", "demo-trading": "Bybit Demo", "live-trading": "Bybit Live" }[value] ?? text(value));
  const sourceLabel = value => ({ archive: "Archiwum", history: "Archiwum", realtime: "Obserwacje bieżące", none: "Brak", unavailable: "Niedostępny" }[value] ?? text(value));
  const groupLabel = value => ({ fixed: "Stała", rotating: "Dynamiczna", dynamic: "Dynamiczna", position: "Otwarta pozycja" }[value] ?? text(value));
  const modeLabel = value => ({ auto: "Automatycznie", pinned: "Przypięty model", realtime: "Obserwacje bieżące" }[value] ?? text(value));
  const toText = value => value && typeof value === "object" ? JSON.stringify(value) : text(value);
  const modelLabel = model => model.symbol + " / " + model.days + " dni / " + model.horizonMinutes + " min / do " + model.endDate;
  const translate = value => window.poloqpI18n?.text(value) ?? value;
  const activityGroups = Object.freeze({ paper: "Paper", demo: "Bybit Demo", live: "Bybit Live", research: "Badania i monitoring" });
  const activityStates = Object.freeze({
    running: "Działa", scanning: "Skanowanie", refreshing: "Odświeżanie", checking: "Sprawdzanie", waiting: "Oczekiwanie",
    protecting: "Ochrona pozycji", closing: "Zamykanie pozycji", pending: "Oczekujące zlecenie", reconciling: "Rozliczanie zlecenia",
    active: "Działa", enabled: "Włączone", ready: "Gotowe", complete: "Zakończone", partial: "Częściowy wynik",
    halted: "Zablokowane", error: "Błąd", unavailable: "Niedostępne", stopped: "Wstrzymane", idle: "Bezczynne",
    disabled: "Wyłączone", cancelled: "Anulowane", canceled: "Anulowane"
  });
  const tableSignatures = new Map();
  const monitorDrafts = new Map(), modelDrafts = new Map();
  let visible = false, ready = false, activeSection = "monitor", state = null, polling = false, pending = false, epoch = 0;
  let lastPoll = 0, loadedScalp = false, riskPending = false, riskSequence = 0, pollError = "";
  let activity = null, activityFailed = false, activitySignature = "";
  let scalpVenue = null;
  let instrument = null, instrumentPending = false, instrumentSequence = 0;
  const methods = ["researchSnapshot", "researchConfigure", "riskQuote", "scalpConfigure"];
  const supported = methods.every(method => typeof bridge?.[method] === "function");
  const demo = createScalpDemo();

  function feedback(id, message = "", failed = false) {
    $(id).textContent = message;
    $(id).classList.toggle("error", failed);
  }
  function responseError(r) { return r?.error?.message || "Nie udało się wykonać operacji. Sprawdź stan silnika."; }
  function emptyRow(body, message) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = body.closest("table").tHead.rows[0].cells.length;
    cell.className = "muted";
    cell.textContent = message;
  }
  function cells(body, values) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().textContent = value;
    return row;
  }
  function table(id, records, painter, message = "Brak zarejestrowanych danych.") {
    const signature = JSON.stringify([window.poloqpI18n?.locale, records]);
    if (tableSignatures.get(id) === signature) return;
    tableSignatures.set(id, signature);
    const body = $(id);
    body.replaceChildren();
    if (!records.length) emptyRow(body, message);
    else for (const record of records) painter(body, record);
  }
  function itemList(id, values, fallback = "Brak.") {
    $(id).replaceChildren();
    for (const name of values.length ? values : [fallback]) {
      const row = document.createElement("li");
      row.textContent = name;
      $(id).append(row);
    }
  }
  function monitorConfig(market) { return state?.monitors?.[market]; }
  function modelsFor(market) { return list(state?.models).filter(model => model.market === market); }
  function renderMonitor() {
    const market = $("research-monitor-market").value, config = monitorConfig(market);
    const saved = list(config?.fixed).join(", ");
    if (config && !monitorDrafts.has(market)) monitorDrafts.set(market, { value: saved, dirty: false });
    const draft = monitorDrafts.get(market);
    if (draft && !draft.dirty) draft.value = saved;
    if (draft && $("research-fixed").value !== draft.value) $("research-fixed").value = draft.value;
    $("research-monitor-summary").textContent = config ? "Stałe: " + (list(config.fixed).join(", ") || "brak")
      + " · dynamiczne: " + (list(config.rotating).join(", ") || "brak")
      + " · obserwowane: " + (list(config.watching).join(", ") || "brak")
      + " · pozycje: " + (list(config.positions).join(", ") || "brak")
      + (state?.scalp?.observationOnly ? " · sam monitoring: " + marketLabel(state.scalp.settings.market) : "") : "Brak konfiguracji rynku.";
    table("research-monitor-list", list(config?.items), (body, item) => {
      const row = cells(body, [text(item.symbol), groupLabel(item.kind), item.ready ? item.liquidityEligible === false ? "Dane gotowe · poza filtrem" : "Dane gotowe" : !item.watching ? "Nieobserwowana" : "Oczekiwanie",
        format(item.trades), format(item.buyUsdt), format(item.sellUsdt), ratio(item.imbalance), seconds(item.ageMs),
        [finite(item.warmupMs) ? seconds(item.warmupMs) : "", text(item.reason)].filter(Boolean).join(" · ")]);
      row.cells[2].className = item.ready ? "positive" : "muted";
    }, "Brak aktualnych pomiarów. Uruchom obserwację lub automat z Poloq.");
  }
  function renderModels() {
    const market = $("research-model-market").value, config = monitorConfig(market);
    if (config && !modelDrafts.has(market)) modelDrafts.set(market, { mode: config.mode, modelId: config.modelId ?? "", dirty: false });
    const draft = modelDrafts.get(market), models = modelsFor(market);
    if (draft && !draft.dirty) { draft.mode = config?.mode ?? "auto"; draft.modelId = config?.modelId ?? ""; }
    const select = $("research-model-pin");
    const signature = JSON.stringify(models.map(m => [m.id, modelLabel(m)]));
    if (select.dataset.signature !== signature) {
      select.dataset.signature = signature;
      select.replaceChildren();
      const item = document.createElement("option"); item.value = ""; item.textContent = "Wybierz model"; select.append(item);
      for (const m of models.filter(m => m.horizonMinutes >= 15)) {
        const option = document.createElement("option");
        option.value = m.id; option.textContent = modelLabel(m) + (m.eligible ? "" : " · brak gotowości");
        select.append(option);
      }
    }
    if (draft) {
      $("research-model-mode").value = draft.mode;
      select.value = draft.modelId;
    }
    const latest = list(state?.decisions).filter(d => d.market === market).sort((a, b) => b.time - a.time)[0];
    const realSource = latest ? "Ostatnia ocena: " + time(latest.time) + " · " + environmentLabel(latest.environment)
      + " · " + latest.symbol + " · " + sourceLabel(latest.source)
      + (latest.modelId ? " · użyty: " + latest.modelId : " · bez potwierdzonego modelu")
      + (latest.candidateModelId && latest.candidateModelId !== latest.modelId ? " · rozważany: " + latest.candidateModelId : "")
      + (latest.profile ? " · profil: " + toText(latest.profile) : "") + " · " + text(latest.reason) : "Brak zarejestrowanych ocen.";
    $("research-active-model").textContent = "Ustawienie Paper: " + modeLabel(config?.mode) + " · " + realSource;
    table("research-model-list", models, (body, model) => {
      const row = cells(body, [model.symbol + " / " + marketLabel(model.market), utc(model.startAt) + " — "
        + (model.endDate || utc(model.endAt)) + " (" + format(model.days) + " d)", format(model.horizonMinutes) + " min",
        time(model.generatedAt), format(model.totalSamples) + " (uczenie " + format(model.trainSamples) + ", test " + format(model.testSamples) + ")",
        format(model.testNetPct), ratio(model.testWinRate), format(model.validatedGroups), model.eligible ? "Potwierdzone grupy" : "Obserwacja / niegotowy",
        model.origin === "imported" ? "Importowany" : "Lokalny"]);
      row.cells[5].className = model.testNetPct < 0 ? "negative" : model.testNetPct > 0 ? "positive" : "";
      if (model.horizonMinutes < 15) row.cells[8].textContent = "Scalping · raport, bez wejść";
      row.cells[8].className = model.eligible && model.horizonMinutes >= 15 ? "positive" : "muted";
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.modelExportId = model.id;
      button.textContent = window.poloqpI18n?.text("Zapisz plik") ?? "Zapisz plik";
      button.setAttribute("aria-label", button.textContent + " — " + modelLabel(model));
      button.addEventListener("click", () => void transferModel("export", model.id));
      row.insertCell().append(button);
      row.insertCell().textContent = text(model.id);
    }, "Brak modeli dla tego rynku. Najpierw otwórz trening historyczny.");
  }
  function renderDecisions() {
    const period = $("research-decision-period").value;
    const counts = period === "all" ? state?.counts : state?.periods?.[period] ?? state?.counts;
    for (const [id, value] of [["research-evaluated", counts?.evaluated], ["research-eligible", counts?.eligible], ["research-rejected", counts?.rejected]]) $(id).textContent = format(value);
    const market = $("research-decision-market").value, env = $("research-decision-environment").value, filter = $("research-decision-filter").value;
    const decisions = list(state?.decisions).filter(d => (market === "all" || d.market === market)
      && (env === "all" || d.environment === env) && (filter === "all" || d.eligible === (filter === "eligible")))
      .sort((a, b) => b.time - a.time).slice(0, 100);
    $("research-decision-coverage").textContent = state ? "Tabela: do 100 ostatnich ocen z wybranych filtrów. Liczniki i przyczyny obejmują wszystkie środowiska w wybranym okresie. Najstarsza zachowana ocena: "
      + time(state.historyOldestAt) + " · pojemność dziennika " + format(state.historyLimit) + " ocen." : "";
    const opened = new Set([...$("research-decision-list").querySelectorAll("details[open]")].map(x => x.dataset.key));
    table("research-decision-list", decisions, (body, decision) => {
      const source = [sourceLabel(decision.source), decision.modelId, decision.candidateModelId && decision.candidateModelId !== decision.modelId
        ? "Rozważany: " + decision.candidateModelId : null, decision.profile ? "Profil: " + toText(decision.profile) : null,
        decision.modelReason ? "Model: " + decision.modelReason : null].filter(Boolean).join(" · ");
      const row = cells(body, [time(decision.time), environmentLabel(decision.environment) + " / " + marketLabel(decision.market),
        text(decision.symbol), side(decision.side), decision.eligible ? "Zakwalifikowany" : "Odrzucony", source,
        pct(decision.netPct) + " / " + pct(decision.costPct), ""]);
      row.cells[4].className = decision.eligible ? "positive" : "negative";
      const details = document.createElement("details"), summary = document.createElement("summary");
      details.dataset.key = [decision.time, decision.environment, decision.market, decision.symbol, decision.side].join("/");
      details.open = opened.has(details.dataset.key);
      summary.textContent = [text(decision.reason), decision.orderReason].filter(Boolean).join(" · ");
      details.append(summary);
      const gates = document.createElement("ul"); gates.className = "research-reasons";
      for (const gate of list(decision.gates)) {
        const li = document.createElement("li");
        li.textContent = (gate.passed === true ? "✓ " : gate.passed === false ? "✗ " : "— ") + (gate.label || gate.id || "Warunek")
          + " · pomiar: " + toText(gate.value) + " · próg: " + toText(gate.threshold);
        li.className = gate.passed === true ? "positive" : gate.passed === false ? "negative" : "muted";
        gates.append(li);
      }
      if (!gates.children.length) {
        const li = document.createElement("li"); li.textContent = "Brak zarejestrowanych pomiarów dla tej oceny."; gates.append(li);
      }
      details.append(gates); row.cells[7].append(details);
    });
    itemList("research-reasons", list(counts?.reasons).map(r => text(r.reason) + " · " + format(r.count)));
  }
  function renderActivity() {
    const feedback = $("research-activity-feedback");
    const rendered = activity?.rows ?? [];
    const reported = $("research-activity-time");
    const updated = time(activity?.at);
    reported.hidden = updated === "—" || activityFailed;
    if (!reported.hidden) {
      reported.dateTime = new Date(activity.at).toISOString();
      reported.textContent = translate("Ostatni odczyt") + " · " + updated;
    }
    const notice = activityFailed ? "Nie udało się odczytać bieżącej aktywności." : !activity ? "Oczekiwanie na stan funkcji aplikacji…"
      : !rendered.length ? "Brak informacji o funkcjach aplikacji." : "";
    const nextNotice = translate(notice);
    if (feedback.textContent !== nextNotice) feedback.textContent = nextNotice;
    feedback.hidden = !notice;
    feedback.classList.toggle("negative", activityFailed);
    const signature = JSON.stringify([window.poloqpI18n?.locale, activityFailed ? [] : rendered]);
    if (activitySignature === signature) return;
    activitySignature = signature;
    const container = $("research-activity-groups");
    container.replaceChildren();
    if (activityFailed) return;
    for (const [group, label] of Object.entries(activityGroups)) {
      const members = rendered.filter(row => row.group === group);
      if (!members.length) continue;
      const section = document.createElement("section"), heading = document.createElement("h4"), count = document.createElement("span");
      section.className = "research-activity-group";
      section.dataset.activityGroup = group;
      heading.textContent = translate(label);
      count.textContent = members.filter(row => row.active).length + " / " + members.length + " " + translate("aktywnych");
      heading.append(count);
      const items = document.createElement("ul");
      members.sort((a, b) => Number(b.active) - Number(a.active));
      for (const row of members) {
        const item = document.createElement("li"), header = document.createElement("div");
        const name = document.createElement("strong"), status = document.createElement("span");
        item.className = "research-activity-item";
        item.dataset.activityId = row.id;
        item.dataset.active = String(row.active);
        name.textContent = translate(row.label ?? row.id);
        status.textContent = translate(activityStates[row.state] ?? (row.active ? "Działa" : "Bezczynne"));
        status.className = row.error || ["error", "unavailable", "halted"].includes(row.state) ? "negative" : row.active ? "positive" : "muted";
        header.append(name, status);
        item.append(header);
        const message = [row.message, typeof row.error === "string" && row.error !== row.message ? row.error : null]
          .filter(value => typeof value === "string" && value).map(translate).join(" · ");
        if (message) {
          const detail = document.createElement("p");
          detail.className = "muted";
          detail.textContent = message;
          item.append(detail);
        }
        const stamp = time(row.updatedAt);
        if (stamp !== "—") {
          const lastAction = document.createElement("time");
          lastAction.className = "muted";
          lastAction.dateTime = new Date(row.updatedAt).toISOString();
          lastAction.textContent = translate("Ostatnia aktualizacja") + " · " + stamp;
          item.append(lastAction);
        }
        items.append(item);
      }
      section.append(heading, items);
      container.append(section);
    }
  }
  function renderOutcomes() {
    const results = list(state?.rejectedOutcomes).flatMap(sample => list(sample.returns).length
      ? list(sample.returns).map(outcome => ({ ...sample, horizonMinutes: outcome.minutes, netPct: outcome.netPct, status: outcome.state })) : [sample]);
    table("research-outcome-list", results.slice(0, 300), (body, item) => {
      const row = cells(body, [time(item.time ?? item.observedAt ?? item.openedAt), marketLabel(item.market) + " / " + text(item.symbol),
        side(item.side), finite(item.horizonMinutes) ? format(item.horizonMinutes) + " min" : "—", text(item.reason),
        finite(item.netPct) ? pct(item.netPct) : ({ missing: "Brak wiarygodnej późniejszej ceny", pending: "Oczekiwanie" }[item.status] ?? text(item.status ?? item.state ?? "Oczekiwanie"))]);
      if (finite(item.netPct)) row.cells[5].className = item.netPct > 0 ? "positive" : item.netPct < 0 ? "negative" : "";
    }, "Brak zapisanych badań odrzuconych sygnałów.");
  }
  function setScalpFields(settings) {
    if (!settings) return;
    for (const [id, field] of [["research-scalp-market", "market"], ["research-scalp-limit", "maxHoldMinutes"], ["research-scalp-leverage", "leverage"],
      ["research-scalp-notional", "notionalUsdt"], ["research-scalp-fee", "feeBps"], ["research-scalp-slippage", "slippageBps"]]) {
      if (settings[field] != null) $(id).value = String(settings[field]);
    }
    loadedScalp = true;
  }
  function renderScalp() {
    const scalp = state?.scalp, stats = scalp?.stats;
    if (!loadedScalp && scalp?.settings) setScalpFields(scalp.settings);
    $("research-scalp-status").textContent = scalp
      ? (scalp.active ? "Badanie uruchomione" : "Badanie wstrzymane") + " · " + text(scalp.message) : "Stan niedostępny.";
    $("research-scalp-status").dataset.status = scalp?.active ? "running" : "stopped";
    $("research-scalp-closed").textContent = format(stats?.closed);
    $("research-scalp-wins").textContent = ratio(stats?.winRate);
    $("research-scalp-net").textContent = format(stats?.netUsdt);
    $("research-scalp-fees").textContent = format(stats?.feesUsdt);
    $("research-scalp-assumptions").textContent = (scalp?.assumptions ?? "") + (finite(scalp?.discarded) && scalp.discarded > 0 ? " · Niekompletne symulacje odrzucone: " + format(scalp.discarded) : "");
    const v = scalp?.validation;
    $("research-scalp-validation").textContent = v ? "Wcześniejsza próba obejmuje " + format(v.training?.closed)
      + " zamknięć ze średnim wynikiem netto " + pct(v.training?.meanNetPct) + ". Późniejsza obejmuje "
      + format(v.test?.closed) + " zamknięć ze średnim wynikiem netto " + pct(v.test?.meanNetPct) + ". "
      + (!v.sufficient ? "Za mało pomiarów do porównania." : v.validated
        ? "Obie próby mają dodatni wynik po kosztach." : "Próby nie potwierdziły dodatniego wyniku po kosztach.") : "";
    table("research-scalp-candidates", list(scalp?.candidates), (body, item) => {
      const row = cells(body, [text(item.symbol), side(item.side), format(item.price), ratio(item.imbalance15), ratio(item.imbalance60),
        format(item.trades), ratio(item.bookImbalance), pct(item.spreadPct), item.ready ? "Kandydat" : "Oczekiwanie", text(item.reason)]);
      row.cells[8].className = item.ready ? "positive" : "muted";
    });
    table("research-scalp-positions", list(scalp?.positions), (body, item) => cells(body, [text(item.symbol), side(item.side), format(item.entry),
      time(item.openedAt), time(item.expiresAt), pct(item.netPct)]));
    table("research-scalp-history", list(scalp?.history).slice(0, 100), (body, item) => {
      const row = cells(body, [text(item.symbol), side(item.side), format(item.entry), format(item.exit), time(item.closedAt), pct(item.netPct), format(item.pnlUsdt), text(item.reason)]);
      row.cells[6].className = item.pnlUsdt < 0 ? "negative" : item.pnlUsdt > 0 ? "positive" : "";
    });
  }

  function createScalpDemo() {
    const environment = "demo-trading";
    const supported = ["scalpDemoStart", "exchangeSnapshot", "exchangeConnection", "exchangeRefresh", "exchangeStop", "exchangeClose"]
      .every(method => typeof bridge?.[method] === "function");
    const market = () => $("scalp-demo-market").value;
    const horizonOptions = () => Array.from($("scalp-demo-horizon").options, option => Number(option.value));
    const horizon = () => Number($("scalp-demo-horizon").value);
    const dialog = $("scalp-demo-confirmation");
    let active = false, busy = false, reading = false, generation = 0;
    let snapshot = null, configured = null, readError = "", review = null;

    async function request(method, ...args) {
      const result = await bridge[method](...args);
      if (result?.ok !== true || !result.snapshot) throw new Error(responseError(result));
      return result.snapshot;
    }

    function startAllowed() {
      return active && supported && !busy && !readError && configured === true && snapshot?.config
        && !snapshot.running && !snapshot.protecting && !snapshot.closing && !snapshot.pending && !snapshot.position
        && !snapshot.fundingPending && !snapshot.dayLocked && horizonOptions().includes(horizon());
    }

    function closeAllowed() {
      return active && supported && !busy && !readError && configured === true && snapshot?.position
        && !snapshot.closing && !snapshot.pending;
    }

    function positionKey(position) {
      return position ? JSON.stringify([position.symbol, position.side, position.qty, position.openedAt]) : null;
    }

    function draw() {
      const can = active && supported && !busy;
      const running = Boolean(snapshot?.running), protecting = Boolean(snapshot?.protecting || snapshot?.closing);
      $("scalp-demo-market").disabled = busy;
      $("scalp-demo-horizon").disabled = !can || running || protecting;
      if (snapshot?.scalpDemo && (running || protecting) && horizonOptions().includes(snapshot.scalpMinutes)) {
        $("scalp-demo-horizon").value = String(snapshot.scalpMinutes);
      }
      $("scalp-demo-key-save").disabled = !can || running || protecting;
      $("scalp-demo-key-remove").disabled = $("scalp-demo-key-save").disabled || configured !== true
        || Boolean(snapshot?.position || snapshot?.pending || snapshot?.fundingPending);
      $("scalp-demo-limits").disabled = busy;
      $("scalp-demo-start").disabled = !startAllowed();
      $("scalp-demo-stop").disabled = !can || !running || snapshot.scalpDemo !== true;
      $("scalp-demo-refresh").disabled = !can || configured !== true || snapshot?.status === "checking" || snapshot?.closing === true;
      $("scalp-demo-close").disabled = !closeAllowed();
      $("scalp-demo-key").textContent = configured === true ? "Klucz Bybit Demo zapisany w Menedżerze poświadczeń Windows."
          + (snapshot?.account?.connected === true ? " Rachunek zweryfikowany." : "")
        : configured === false ? "Dodaj klucz handlowy utworzony w Bybit Demo Trading." : "Stan klucza Bybit Demo nie został odczytany.";
      const mode = snapshot?.scalpDemo ? "Scalping Demo" + (snapshot.scalpMinutes ? " · " + snapshot.scalpMinutes + " min" : "")
        : running || protecting ? "Inna strategia współdzielonego automatu Demo" : "Bybit Demo · zatrzymany";
      $("scalp-demo-status").textContent = !supported ? "Silnik nie obsługuje scalpingu Demo." : !active ? "Oczekiwanie na silnik…" : readError || (snapshot
        ? [mode, snapshot.message].filter(Boolean).join(" · ") : "Pobieranie stanu automatu Demo…");
      $("scalp-demo-status").dataset.status = readError || !supported ? "unavailable" : running ? "ready" : "idle";
      const config = snapshot?.config;
      $("scalp-demo-config").textContent = config ? "Limit zlecenia " + format(config.orderLimit) + " USDT · ekspozycja "
        + format(config.exposureLimit) + " USDT · dzienny limit straty " + format(config.dailyLossLimit) + " USDT · SL "
        + pct(config.stopLossPct) + " · poślizg " + format(config.slippageBps) + " bps" : "Zapisz limity dla wybranego rynku w Automacie Bybit Demo.";
      const position = snapshot?.position, pending = snapshot?.pending;
      $("scalp-demo-position").textContent = position ? "Pozycja Demo · " + position.symbol + " · " + side(position.side)
        + " · ilość " + format(position.qty) + " · wejście " + format(position.entryPrice) + " · wynik "
        + (finite(position.unrealizedPnl) ? format(position.unrealizedPnl) + " USDT" : "—") : "Brak otwartej pozycji automatu Demo.";
      $("scalp-demo-pending").textContent = pending ? "Zlecenie oczekuje na rozliczenie · " + pending.symbol + " · " + text(pending.status) : "";
      const scan = snapshot?.scalpDemo ? snapshot.lastScan : null;
      $("scalp-demo-scan").textContent = scan ? time(scan.time) + " · sprawdzone pary " + format(scan.checked) : "Brak bieżącego skanu scalpingu Demo.";
      table("scalp-demo-candidates", list(scan?.reviewed), (body, item) => cells(body, [text(item.symbol), side(item.side),
        item.eligible ? "Zakwalifikowano" : "Pominięto", text(item.reason)]));
      table("scalp-demo-orders", list(snapshot?.orders).slice(0, 100), (body, order) => cells(body, [time(order.settledAt ?? order.time),
        text(order.symbol), order.kind === "open" ? "Otwarcie" : "Zamknięcie", text(order.status), format(order.filledQty),
        format(order.averagePrice), format(order.feeUsdt), format(order.netPnl)]));
    }

    async function poll() {
      if (!active || !supported || reading || busy) return;
      const started = generation, selected = market();
      reading = true;
      try {
        const next = await request("exchangeSnapshot", environment, selected);
        if (generation === started) { snapshot = next; readError = ""; }
      } catch (error) {
        if (generation === started) readError = error.message;
      } finally {
        reading = false;
        draw();
        if (generation !== started && !busy) void poll();
      }
    }

    async function run(method, args, isConnection = false) {
      if (!active || !supported || busy) return;
      busy = true;
      generation++;
      feedback("scalp-demo-feedback", "Przetwarzanie…");
      draw();
      try {
        const value = await request(method, ...args);
        if (isConnection) {
          if (typeof value.configured !== "boolean") throw new Error("Nie udało się potwierdzić zapisu klucza Demo.");
          configured = value.configured;
          const action = args[1];
          feedback("scalp-demo-feedback", action === "status" ? "" : value.saved === false || value.removed === false
            ? "Operacja na kluczu anulowana." : "Stan zapisu klucza Demo zaktualizowany.");
        } else {
          snapshot = value;
          readError = "";
          feedback("scalp-demo-feedback", value.message || "Stan Demo zaktualizowany.");
        }
      } catch (error) { feedback("scalp-demo-feedback", error.message, true); }
      finally { busy = false; draw(); void poll(); }
    }

    function cancelReview() {
      review = null;
      if (dialog.open) dialog.close();
    }

    function openReview(action) {
      if (!(action === "start" ? startAllowed() : closeAllowed())) return;
      review = { action, market: market(), minutes: horizon(), config: JSON.stringify(snapshot.config),
        position: positionKey(snapshot.position) };
      $("scalp-demo-confirm-title").textContent = action === "start" ? "Uruchomić Scalping Bybit Demo?" : "Zamknąć pozycję Bybit Demo?";
      $("scalp-demo-confirm-details").textContent = action === "start"
        ? marketLabel(review.market) + " · limit czasu " + review.minutes + " min · limit zlecenia " + format(snapshot.config.orderLimit)
          + " USDT. Automat może składać zlecenia na rachunku demonstracyjnym."
        : snapshot.position.symbol + " · " + side(snapshot.position.side) + ". Aplikacja zleci zamknięcie pozycji automatu na rachunku demonstracyjnym.";
      dialog.showModal();
    }

    $("scalp-demo-market").addEventListener("change", () => {
      cancelReview(); generation++; snapshot = null; readError = "";
      feedback("scalp-demo-feedback"); draw(); void poll();
    });
    $("scalp-demo-horizon").addEventListener("change", cancelReview);
    $("scalp-demo-key-save").addEventListener("click", () => void run("exchangeConnection", [environment, "save"], true));
    $("scalp-demo-key-remove").addEventListener("click", () => void run("exchangeConnection", [environment, "remove"], true));
    $("scalp-demo-refresh").addEventListener("click", () => void run("exchangeRefresh", [environment, market()]));
    $("scalp-demo-stop").addEventListener("click", () => void run("exchangeStop", [environment, market()]));
    $("scalp-demo-start").addEventListener("click", () => openReview("start"));
    $("scalp-demo-close").addEventListener("click", () => openReview("close"));
    $("scalp-demo-confirm-cancel").addEventListener("click", cancelReview);
    dialog.addEventListener("close", () => { if (!dialog.open) review = null; });
    $("scalp-demo-confirm-accept").addEventListener("click", () => {
      const intent = review;
      if (!dialog.open || !intent) return;
      cancelReview();
      if (intent.market !== market() || intent.config !== JSON.stringify(snapshot?.config)
          || intent.position !== positionKey(snapshot?.position) || intent.minutes !== horizon()
          || !(intent.action === "start" ? startAllowed() : closeAllowed())) {
        feedback("scalp-demo-feedback", "Stan Demo się zmienił. Sprawdź aktualne dane i potwierdź ponownie.", true); return;
      }
      if (intent.action === "start") void run("scalpDemoStart", [intent.market, intent.minutes, true]);
      else void run("exchangeClose", [environment, intent.market, true]);
    });
    return {
      setActive(next) {
        if (next === active) return;
        active = next;
        if (!active) { cancelReview(); draw(); return; }
        snapshot = null; configured = null; readError = "";
        draw(); void run("exchangeConnection", [environment, "status"], true);
      },
      poll
    };
  }

  function renderScalpMode() {
    const onDemo = scalpVenue === "demo";
    $("research-scalp-heading").textContent = translate(onDemo ? "Scalping Bybit Demo" : "Scalping Paper");
    $("research-scalp-paper-panel").hidden = onDemo;
    $("research-scalp-demo-panel").hidden = !onDemo;
    demo.setActive(onDemo && activeSection === "scalp" && visible && ready);
  }
  function controls() {
    const can = visible && ready && supported && !pending;
    $("research-refresh").disabled = !can;
    $("research-monitor-save").disabled = !can || !state;
    $("research-monitor-start").disabled = !can || !state?.scalp || state.scalp.active;
    $("research-monitor-stop").disabled = !can || !state?.scalp?.observationOnly;
    $("research-model-mode").disabled = !can || !state;
    $("research-model-pin").disabled = !can || !state || $("research-model-mode").value !== "pinned";
    $("research-model-save").disabled = !can || !state || ($("research-model-mode").value === "pinned" && !$("research-model-pin").value);
    $("research-model-import").disabled = !can || typeof bridge?.poloqModelLoadFile !== "function";
    for (const button of $("research-model-list").querySelectorAll("[data-model-export-id]")) {
      button.disabled = !can || typeof bridge?.poloqModelSaveFile !== "function";
    }
    for (const field of $("research-scalp-form").querySelectorAll("select, input")) field.disabled = !can || !!state?.scalp?.active;
    $("research-scalp-start").disabled = !can || !state?.scalp || !!state.scalp.active;
    $("research-scalp-stop").disabled = !can || !state?.scalp?.active;
    $("research-risk-calculate").disabled = !can || riskPending;
    $("research-risk-instrument").disabled = !can || instrumentPending || typeof bridge?.riskInstrument !== "function";
  }
  function render() {
    if (!visible) return;
    if (activeSection === "activity") {
      $("research-status").textContent = translate(ready ? "Odczyt stanu funkcji aplikacji" : "Oczekiwanie na silnik…");
      $("research-status").dataset.status = activityFailed ? "unavailable" : activity ? "ready" : "loading";
      renderActivity();
      renderScalpMode();
      controls();
      return;
    }
    $("research-status").textContent = pollError || (!ready ? "Oczekiwanie na silnik…" : !supported ? "Silnik nie obsługuje Centrum Poloq."
      : state ? "Aktualny stan · " + text(state.status) : "Pobieranie stanu Centrum Poloq…");
    $("research-status").dataset.status = pollError ? "unavailable" : state ? "ready" : "loading";
    if (activeSection === "monitor") renderMonitor();
    if (activeSection === "models") renderModels();
    if (activeSection === "decisions") renderDecisions();
    if (activeSection === "outcomes") renderOutcomes();
    if (activeSection === "scalp") renderScalp();
    renderScalpMode();
    controls();
  }
  function accept(response) {
    if (response?.ok !== true || !response.snapshot?.monitors || !Array.isArray(response.snapshot.models)) throw new Error(responseError(response));
    state = response.snapshot;
  }
  async function poll(force = false) {
    if (!visible || !ready || !supported || polling || pending || (!force && Date.now() - lastPoll < 2000)) return;
    polling = true; lastPoll = Date.now();
    const generation = epoch;
    const readingActivity = activeSection === "activity";
    try {
      if (readingActivity) {
        const response = await bridge.activitySnapshot?.();
        if (generation === epoch) {
          activityFailed = response?.ok !== true || !Array.isArray(response.snapshot?.rows);
          if (!activityFailed) activity = response.snapshot;
        }
      } else {
        const response = await bridge.researchSnapshot();
        if (generation === epoch) { accept(response); pollError = ""; }
      }
    } catch (error) {
      if (generation === epoch) {
        if (readingActivity) activityFailed = true;
        else pollError = error.message || "Nie udało się pobrać stanu Centrum Poloq.";
      }
    }
    finally { polling = false; render(); }
  }
  async function action(method, patch, id, after) {
    if (pending || !ready || !supported) return;
    pending = true; epoch++; controls(); feedback(id, "Zapisywanie ustawień…");
    try {
      const response = await bridge[method](patch);
      if (response?.ok !== true) throw new Error(responseError(response));
      // Command response is expected to include the updated research snapshot.
      // If it contains only an operation result, the following read refreshes it.
      if (response.snapshot?.monitors && Array.isArray(response.snapshot.models)) accept(response);
      after?.(); feedback(id, "Zapisano.");
    } catch (error) { feedback(id, error.message || "Nie udało się zapisać ustawienia.", true); }
    finally { pending = false; lastPoll = 0; render(); void poll(true); }
  }
  async function transferModel(kind, modelId) {
    const method = kind === "import" ? "poloqModelLoadFile" : "poloqModelSaveFile";
    if (pending || !ready || !visible || typeof bridge?.[method] !== "function") return;
    pending = true; epoch++; controls();
    const target = "research-model-transfer-status";
    const message = value => window.poloqpI18n?.text(value) ?? value;
    feedback(target, message("Otwieranie okna wyboru pliku…"));
    try {
      const response = kind === "import" ? await bridge[method]() : await bridge[method](modelId);
      if (response?.ok !== true) throw new Error(responseError(response));
      if (response.cancelled) feedback(target, message("Anulowano operację na pliku."));
      else feedback(target, message(kind === "import" ? "Model wczytano do lokalnej biblioteki." : "Plik modelu zapisano i można go udostępnić."));
    } catch (error) { feedback(target, error.message || message("Nie udało się wykonać operacji na pliku."), true); }
    finally { pending = false; lastPoll = 0; render(); void poll(true); }
  }
  $("research-refresh").addEventListener("click", () => { void poll(true); });
  $("research-monitor-market").addEventListener("change", () => render());
  $("research-monitor-start").addEventListener("click", () => void action("scalpConfigure",
    { enabled: true, observationOnly: true, market: $("research-monitor-market").value }, "research-monitor-feedback"));
  $("research-monitor-stop").addEventListener("click", () => void action("scalpConfigure", { enabled: false }, "research-monitor-feedback"));
  $("research-fixed").addEventListener("input", () => monitorDrafts.set($("research-monitor-market").value, { value: $("research-fixed").value, dirty: true }));
  $("research-monitor-form").addEventListener("submit", event => {
    event.preventDefault();
    const market = $("research-monitor-market").value;
    const fixed = $("research-fixed").value.toUpperCase().split(/[;,\s]+/).filter(Boolean);
    if (fixed.length > 5 || new Set(fixed).size !== fixed.length || fixed.some(s => !/^[A-Z0-9]{1,32}USDT$/.test(s))) {
      feedback("research-monitor-feedback", "Podaj do 5 różnych, prawidłowych symboli USDT.", true); return;
    }
    void action("researchConfigure", { market, fixed }, "research-monitor-feedback", () => monitorDrafts.delete(market));
  });
  $("research-model-market").addEventListener("change", () => render());
  $("research-model-import").addEventListener("click", () => void transferModel("import"));
  function captureModel() {
    modelDrafts.set($("research-model-market").value, { mode: $("research-model-mode").value, modelId: $("research-model-pin").value, dirty: true });
    controls();
  }
  $("research-model-mode").addEventListener("change", captureModel);
  $("research-model-pin").addEventListener("change", captureModel);
  $("research-model-form").addEventListener("submit", event => {
    event.preventDefault();
    const market = $("research-model-market").value, mode = $("research-model-mode").value;
    const modelId = mode === "pinned" ? $("research-model-pin").value : null;
    if (mode === "pinned" && !modelId) return;
    void action("researchConfigure", { market, mode, modelId }, "research-model-feedback", () => modelDrafts.delete(market));
  });
  for (const id of ["research-decision-market", "research-decision-environment", "research-decision-filter", "research-decision-period"]) $(id).addEventListener("change", render);
  $("research-scalp-form").addEventListener("submit", event => {
    event.preventDefault();
    if (!event.target.reportValidity()) return;
    const patch = { enabled: true, market: $("research-scalp-market").value, maxHoldMinutes: $("research-scalp-limit").valueAsNumber, leverage: $("research-scalp-market").value === "spot" ? 1 : $("research-scalp-leverage").valueAsNumber,
      notionalUsdt: $("research-scalp-notional").valueAsNumber, feeBps: $("research-scalp-fee").valueAsNumber, slippageBps: $("research-scalp-slippage").valueAsNumber };
    void action("scalpConfigure", patch, "research-scalp-feedback", () => { loadedScalp = false; });
  });
  $("research-scalp-stop").addEventListener("click", () => { void action("scalpConfigure", { enabled: false }, "research-scalp-feedback", () => { loadedScalp = false; }); });
  function invalidateInstrument() {
    instrument = null;
    instrumentSequence++;
    $("research-risk-leverage").min = "1";
    $("research-risk-leverage").max = "200";
    $("research-risk-leverage").step = "0.1";
    feedback("research-risk-instrument-status", "Parametry instrumentu zmienione lub niepobrane — ręczny szacunek nie zweryfikowany w Bybit.");
  }
  $("research-risk-symbol").addEventListener("input", invalidateInstrument);
  $("research-risk-notional").addEventListener("input", invalidateInstrument);
  $("research-risk-instrument").addEventListener("click", async () => {
    if (instrumentPending || !ready || typeof bridge?.riskInstrument !== "function") return;
    const symbol = $("research-risk-symbol").value.trim().toUpperCase(), notional = $("research-risk-notional").valueAsNumber;
    if (!/^[A-Z0-9]{1,32}USDT$/.test(symbol) || !finite(notional) || notional <= 0) {
      feedback("research-risk-instrument-status", "Podaj prawidłową parę kontraktu i dodatnią ekspozycję.", true); return;
    }
    instrumentPending = true; const sequence = ++instrumentSequence; controls();
    feedback("research-risk-instrument-status", "Odczyt publicznych limitów instrumentu…");
    try {
      const response = await bridge.riskInstrument(symbol, notional);
      if (response?.ok !== true || !response.snapshot) throw new Error(responseError(response));
      if (sequence !== instrumentSequence) return;
      const value = response.snapshot;
      instrument = value;
      const leverage = $("research-risk-leverage");
      if (finite(value.minLeverage) && value.minLeverage >= 1) leverage.min = String(value.minLeverage);
      if (finite(value.maxLeverage)) leverage.max = String(Math.min(200, value.maxLeverage));
      if (finite(value.leverageStep) && value.leverageStep > 0) leverage.step = String(value.leverageStep);
      if (finite(value.maintenanceMarginPct)) $("research-risk-maintenance").value = String(value.maintenanceMarginPct);
      riskSequence++; $("research-risk-output").replaceChildren(); $("research-risk-warnings").replaceChildren();
      feedback("research-risk-status", "Parametry zaktualizowane — oblicz ponownie.");
      feedback("research-risk-instrument-status", text(value.symbol) + " · odczyt " + time(value.time)
        + " · maks. dźwignia instrumentu " + format(value.instrumentMaxLeverage) + "× · maks. dla wpisanej ekspozycji: " + format(value.maxLeverage) + "×"
        + " · depozyt utrzymania " + pct(value.maintenanceMarginPct) + " · pułap ryzyka " + format(value.riskLimitValue) + " USDT");
    } catch (error) { if (sequence === instrumentSequence) { instrument = null; feedback("research-risk-instrument-status", error.message || "Odczyt niedostępny; wyliczenie pozostaje szacunkowe.", true); } }
    finally { instrumentPending = false; controls(); }
  });
  $("research-risk-form").addEventListener("submit", async event => {
    event.preventDefault();
    if (riskPending || !ready || !supported || !event.target.reportValidity()) return;
    const input = { side: $("research-risk-side").value };
    for (const [field, id] of [["notionalUsdt", "notional"], ["leverage", "leverage"], ["entry", "entry"], ["stop", "stop"], ["take", "take"],
      ["feeBps", "fee"], ["slippageBps", "slippage"], ["maintenanceMarginPct", "maintenance"], ["fundingPct", "funding"]]) input[field] = $("research-risk-" + id).valueAsNumber;
    riskPending = true; controls(); const sequence = ++riskSequence;
    feedback("research-risk-status", "Obliczanie…");
    $("research-risk-output").replaceChildren(); $("research-risk-warnings").replaceChildren();
    try {
      const response = await bridge.riskQuote(input);
      if (response?.ok !== true || !response.snapshot) throw new Error(responseError(response));
      if (sequence !== riskSequence) return;
      const result = response.snapshot;
      const output = $("research-risk-output");
      for (const [title, value] of [["Ilość kontraktu", format(result.quantity)], ["Wymagany depozyt", format(result.marginUsdt) + " USDT"],
        ["Szacowana strata przy SL", format(result.stopLossUsdt) + " USDT"], ["Szacowany wynik przy TP", format(result.takeProfitUsdt) + " USDT"],
        ["Koszt w obie strony", format(result.roundTripCostUsdt) + " USDT"], ["Szacunkowa cena likwidacji", format(result.liquidationEstimate)],
        ["Stop przed szac. likwidacją", text(result.stopBeforeLiquidation)], ["Szacowana strata / depozyt", pct(result.stopRiskPctOfMargin)], ["Zysk / ryzyko przy TP/SL", format(result.rewardRisk)]]) {
        const pair = document.createElement("div"), dt = document.createElement("dt"), dd = document.createElement("dd");
        dt.textContent = title; dd.textContent = value; pair.append(dt, dd); output.append(pair);
      }
      const warnings = list(result.warnings).map(toText);
      const budget = $("research-risk-budget").valueAsNumber;
      if (finite(budget)) warnings.unshift(result.stopLossUsdt > budget
        ? "Szacowana strata przy SL przekracza wpisany budżet " + format(budget) + " USDT."
        : "Szacowana strata przy SL mieści się we wpisanym budżecie; rzeczywista może go przekroczyć.");
      if (!instrument) warnings.unshift("Parametry kontraktu nie zostały potwierdzone publicznym odczytem Bybit dla tej wartości pozycji.");
      else if (finite(instrument.time) && Date.now() - instrument.time > 60_000) warnings.unshift("Limity instrumentu pochodzą ze starszego odczytu; odśwież przed użyciem.");
      itemList("research-risk-warnings", warnings, "Brak dodatkowych ostrzeżeń w tym obliczeniu.");
      feedback("research-risk-status", "Obliczono szacunek; nie jest limitem gwarantowanym przez giełdę.");
    } catch (error) { if (sequence === riskSequence) feedback("research-risk-status", error.message || "Nie udało się obliczyć ryzyka.", true); }
    finally { riskPending = false; controls(); }
  });
  // Changing risk inputs invalidates a previous quotation rather than presenting
  // values based on a different exposure or leverage.
  $("research-risk-form").addEventListener("input", () => {
    riskSequence++; $("research-risk-output").replaceChildren(); $("research-risk-warnings").replaceChildren();
    feedback("research-risk-status", "Parametry zmienione — oblicz ponownie.");
  });
  window.poloqpResearchCenter = Object.freeze({
    update(context) {
      const changed = visible !== context.visible || activeSection !== context.section || ready !== context.ready || scalpVenue !== context.scalpVenue;
      if (changed) { epoch++; lastPoll = 0; }
      visible = context.visible; activeSection = context.section; ready = context.ready; scalpVenue = context.scalpVenue;
      if (!ready) { activity = null; activityFailed = false; }
      if (!visible) { demo.setActive(false); return; }
      if (changed) { render(); void poll(true); }
      else void poll();
    }
  });
  window.setInterval(() => {
    if (document.hidden) return;
    void poll(); void demo.poll();
  }, 2000);
})();
