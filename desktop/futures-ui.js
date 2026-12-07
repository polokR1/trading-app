"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const bridge = window.poloqp;
  const i18n = window.poloqpI18n;
  const t = value => i18n?.text(value) ?? value;
  const finite = value => typeof value === "number" && Number.isFinite(value);
  const unavailable = () => t("Niedostępne");
  const format = value => finite(value) ? new Intl.NumberFormat(i18n?.locale ?? "pl-PL", { maximumFractionDigits: 8 }).format(value) : unavailable();
  const amount = value => finite(value) ? format(value) + " USDT" : unavailable();
  const percent = value => finite(value) ? format(value) + "%" : unavailable();
  const symbol = value => typeof value === "string" && /^[A-Z0-9]{1,32}USDT$/.test(value) ? value : unavailable();
  const side = value => value === "long" ? "Long" : value === "short" ? "Short" : unavailable();
  const date = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
    ? new Intl.DateTimeFormat(i18n?.locale ?? "pl-PL", { dateStyle: "medium", timeStyle: "short" }).format(value) : unavailable();
  const reasons = new Set([
    "Kroczący take profit",
    "Spełnia warunki modelu Futures.", "Brak wystarczającej przewagi po kosztach.",
    "Brak ciągłej historii aktualnych świec Futures.", "Brak aktualnego odczytu komunikatów Bybit.",
    "Ostrzeżenie w komunikatach Bybit.", "Oczekuje na aktualną analizę Futures.",
    "Koszty lub płynność zmieniły się po analizie.", "Aktualna cena nie spełnia warunków modelu.",
    "Stop loss", "Take profit", "Limit czasu", "Limit obsunięcia", "Likwidacja izolowana (symulacja)"
  ]);
  const messages = new Set([
    "Futures Paper wstrzymany. Pozycje i rozliczenia pozostają zapisane.", "Zatrzymano awaryjnie Futures Paper.",
    "Przekroczono limit obsunięcia Futures Paper. Nowa sesja ryzyka wymaga osobnego potwierdzenia.",
    "Rozliczanie potwierdzonych stawek funding. Wycena i nowe wejścia czekają; wyjścia ochronne pozostają aktywne.",
    "Brak pełnych notowań otwartych pozycji Futures Paper. Wycena i nowe wejścia są wstrzymane.",
    "Pobieranie świeżych notowań Futures Bybit…", "Analiza zamkniętych świec Futures i komunikatów…",
    "Skanowanie Futures long/short i obsługa izolowanych pozycji Paper 1x.",
    "Żaden kontrakt Futures nie spełnia warunków wejścia. Automat czeka na kolejne dane.",
    "Brak nowych, aktualnych notowań Futures Bybit. Operacje czekają.",
    "Nie udało się odczytać analizy Futures. Nowe wejścia są wstrzymane.",
    "Brak potwierdzonej historii funding. Wycena i nowe wejścia są wstrzymane.",
    "Historia funding jest niedostępna lub niepełna. Wycena i nowe wejścia są wstrzymane.",
    "Przerwa w historii funding przekracza 7 dni. Wycena pozostaje niepełna; nowe wejścia są zablokowane."
  ]);
  const statusText = {
    stopped: "Automat zatrzymany", running: "Skanowanie Futures i nadzór pozycji",
    waiting: "Oczekiwanie na dane lub sygnał wejścia", halted: "Automat wstrzymany przez limit ryzyka"
  };
  let active = false, ready = false, pending = false, last = null, failure = "";
  let displayedLeverage = null;
  const tableValues = new Map();

  function valid(snapshot) {
    return snapshot?.environment === "paper-futures" && typeof snapshot.running === "boolean"
      && Number.isSafeInteger(snapshot.revision) && snapshot.revision >= 0;
  }
  function write(id, value) { $(id).textContent = value; }
  function rows(id, values, cells, limit) {
    const table = $(id), body = table.tBodies[0];
    const records = Array.isArray(values) ? values.filter(value => value && typeof value === "object").slice(0, limit).map(cells) : [];
    table.hidden = records.length === 0;
    $(id + "-empty").hidden = records.length > 0;
    const signature = JSON.stringify(records);
    if (tableValues.get(id) === signature) return;
    tableValues.set(id, signature);
    body.replaceChildren();
    for (const record of records) {
      const row = body.insertRow();
      for (const text of record) row.insertCell().textContent = text;
    }
  }
  function render() {
    $("futures-auto-panel").hidden = !active;
    const canAct = active && ready && valid(last) && !pending;
    $("futures-start").disabled = !canAct || last.running || last.canStartNewRiskSession === true;
    $("futures-stop").disabled = !canAct || !last.running;
    $("futures-new-risk-session").hidden = last?.halt !== "drawdown";
    $("futures-new-risk-session").disabled = !canAct || last.canStartNewRiskSession !== true;
    $("futures-risk").disabled = !canAct || last.running;
    const canLeverage = canAct && !last.running && Array.isArray(last.positions) && last.positions.length === 0
      && last.fundingComplete !== false && typeof bridge?.futuresPaperLeverage === "function";
    const leverage = last?.leverage;
    if (Number.isSafeInteger(leverage) && leverage >= 1 && leverage <= 10 && leverage !== displayedLeverage) {
      $("futures-paper-leverage").value = String(leverage);
      displayedLeverage = leverage;
    }
    $("futures-paper-leverage").disabled = !canLeverage;
    $("futures-paper-leverage-save").disabled = !canLeverage || Number($("futures-paper-leverage").value) === leverage;
    write("futures-paper-leverage-status", Number.isFinite(leverage) ? "Zapisana dźwignia Paper: " + format(leverage) + "×" : unavailable());
    if (!active) return;
    if (last && ["low", "medium", "high"].includes(last.risk)) $("futures-risk").value = last.risk;
    $("futures-error").hidden = !failure;
    write("futures-error", t(failure));
    write("futures-status", pending ? t("Wykonywanie operacji Futures Paper…")
      : t(statusText[last?.status] ?? "Oczekiwanie na stan Futures Paper"));
    $("futures-status").dataset.status = Object.hasOwn(statusText, last?.status) ? last.status : "waiting";
    write("futures-message", messages.has(last?.message) || /^Skanowanie Futures long\/short i obsługa izolowanych pozycji Paper (?:[1-9]|10)x\.$/.test(last?.message || "") ? t(last.message) : "");
    for (const key of ["cash", "equity", "realized", "fees", "funding"]) write("futures-" + key, amount(last?.[key]));
    const openResult = window.poloqpFinancial?.sumOpen(last?.positions);
    write("futures-unrealized", amount(openResult));
    write("futures-drawdown", percent(last?.drawdownPct));
    for (const key of ["realized", "unrealized", "funding"])
      window.poloqpFinancial?.metric("futures-" + key, key === "unrealized" ? openResult : last?.[key]);
    window.poloqpFinancial?.metric("futures-fees", last?.fees, "cost");
    window.poloqpFinancial?.metric("futures-drawdown", last?.drawdownPct, "drawdown");
    write("futures-loss-budget", percent(last?.limits?.riskPct));
    write("futures-position-limit", format(last?.limits?.maxPositions));
    write("futures-exposure-limit", percent(last?.limits?.exposurePct));
    write("futures-drawdown-limit", percent(last?.limits?.drawdownPct));
    const fundingMissing = last && last.fundingComplete !== true;
    $("futures-funding-warning").hidden = !fundingMissing;
    write("futures-funding-warning", t("Brak pełnej historii fundingu. Wycena i nowe wejścia są wstrzymane."));
    const shortfall = last?.liquidationShortfall;
    $("futures-shortfall-warning").hidden = !finite(shortfall) || shortfall <= 0;
    write("futures-shortfall-warning", t("Niedobór w modelu depozytu izolowanego") + " · " + amount(shortfall));
    const marketTime = $("futures-market-time");
    marketTime.textContent = date(last?.market?.time);
    if (Number.isSafeInteger(last?.market?.time) && last.market.time > 0 && last.market.time <= 8.64e15) {
      marketTime.dateTime = new Date(last.market.time).toISOString();
    } else marketTime.removeAttribute("datetime");
    const market = last?.market;
    write("futures-market-total", format(market?.total));
    write("futures-market-eligible", market?.eligible > 0
      ? format(market.scanned) + " / " + format(market.eligible) : "—");
    write("futures-market-analyzed", format(market?.analyzed));
    rows("futures-positions", last?.positions, p => [symbol(p.symbol), side(p.side), format(p.qty), format(p.entry),
      format(p.mark), format(p.stop),
      p.trailingTakeProfitPct > 0 ? (p.trailActive ? format(p.trailingTakeProfitPrice) : t("Czeka na próg")) : format(p.take),
      format(p.liquidationPrice), format(p.net), format(p.funding), date(p.openedAt)], 3);
    rows("futures-candidates", last?.candidates, p => [symbol(p.symbol), side(p.side), p.strategy || "—", format(p.flow?.buyUsdt), format(p.flow?.sellUsdt),
      percent(Number.isFinite(p.flow?.imbalance) ? 100 * p.flow.imbalance : null), percent(p.netPct), percent(p.costPct),
      format(p.validationTrades), percent(p.validationNetPct), reasons.has(p.reason) ? t(p.reason) : unavailable()], 48);
    window.poloqpFinancial?.table("futures-candidates", 5,
      (last?.candidates ?? []).map(candidate =>
        Number.isFinite(candidate.flow?.imbalance) ? candidate.flow.imbalance : null));
    window.poloqpFinancial?.table("futures-candidates", 6,
      (last?.candidates ?? []).map(candidate => candidate.netPct));
    window.poloqpFinancial?.table("futures-candidates", 7,
      (last?.candidates ?? []).map(candidate => candidate.costPct), "cost");
    rows("futures-trades", last?.trades, p => [symbol(p.symbol), side(p.side), format(p.entry), format(p.exit),
      format(p.grossPnl), format(p.fees), format(p.funding),
      format(Number.isSafeInteger(p.fundingCheckedAt) && p.fundingCheckedAt >= p.closedAt ? p.pnl : null),
      reasons.has(p.reason) ? t(p.reason) : unavailable(), date(p.closedAt)], 250);
    window.poloqpFinancial?.table("futures-trades", 7,
      (last?.trades ?? []).slice(0, 250).map(trade =>
        Number.isSafeInteger(trade.fundingCheckedAt) && trade.fundingCheckedAt >= trade.closedAt ? trade.pnl : null));
    window.poloqpFinancial?.table("futures-trades", 5,
      (last?.trades ?? []).slice(0, 250).map(trade => trade.fees), "cost");
    window.poloqpFinancial?.table("futures-trades", 6,
      (last?.trades ?? []).slice(0, 250).map(trade => trade.funding));
    window.poloqpFinancial?.table("futures-positions", 8,
      (last?.positions ?? []).slice(0, 3).map(position => position.net));
    const news = Array.isArray(last?.news) ? last.news.filter(item => item && typeof item.title === "string"
      && item.title.length <= 220 && Number.isSafeInteger(item.time)).slice(0, 20) : [];
    const list = $("futures-news");
    list.replaceChildren();
    list.hidden = news.length === 0;
    $("futures-news-empty").hidden = news.length > 0;
    for (const item of news) {
      const row = document.createElement("li"), title = document.createElement("span"), time = document.createElement("time");
      title.textContent = item.title;
      time.textContent = date(item.time);
      row.append(title, time); list.append(row);
    }
    i18n?.apply($("futures-auto-panel"));
  }
  function accept(snapshot) {
    if (!valid(snapshot) || last && snapshot.revision < last.revision) return false;
    last = snapshot;
    return true;
  }
  async function action(name, argument) {
    if (!active || !ready || pending || !valid(last)) return;
    if (name === "Start" && last.running || name === "Stop" && !last.running || name === "Configure" && last.running) return;
    if (name === "Start" && last.canStartNewRiskSession === true
        || name === "NewRiskSession" && (last.canStartNewRiskSession !== true || argument !== true)) return;
    if (name === "Configure" && !["low", "medium", "high"].includes(argument)) { render(); return; }
    pending = true; failure = ""; render();
    try {
      const response = await (name === "Leverage" ? bridge.futuresPaperLeverage(argument)
        : argument === undefined ? bridge["futuresAuto" + name]() : bridge["futuresAuto" + name](argument));
      if (response?.ok !== true || !accept(response.snapshot)) throw new Error(response?.error?.message || "Invalid operation result");
      window.dispatchEvent(new CustomEvent("poloqp-futures-snapshot", { detail: response.snapshot }));
    } catch (error) {
      failure = name === "Leverage" && error?.message ? error.message
        : "Nie udało się wykonać operacji Futures Paper. Sprawdź stan silnika i spróbuj ponownie.";
    } finally { pending = false; render(); }
  }
  $("futures-start").addEventListener("click", () => action("Start"));
  $("futures-stop").addEventListener("click", () => action("Stop"));
  $("futures-new-risk-session").addEventListener("click", () => {
    if (!active || !ready || pending || !valid(last) || last.canStartNewRiskSession !== true) return;
    if (window.confirm(t("Rozpocząć nową sesję ryzyka Futures Paper? Limit obsunięcia będzie liczony od obecnego salda. Dotychczasowe straty pozostaną w historii."))) {
      return action("NewRiskSession", true);
    }
  });
  $("futures-risk").addEventListener("change", () => action("Configure", $("futures-risk").value));
  $("futures-paper-leverage").addEventListener("change", render);
  $("futures-paper-leverage-save").addEventListener("click", () => {
    const leverage = Number($("futures-paper-leverage").value);
    if (!$("futures-paper-leverage-save").disabled && Number.isSafeInteger(leverage) && leverage >= 1 && leverage <= 10) {
      void action("Leverage", leverage);
    }
  });
  window.addEventListener("poloqp-language", render);
  window.poloqpFutures = Object.freeze({
    update(environment, snapshot, engineStatus) {
      active = environment === "paper-futures";
      ready = engineStatus?.state === "ready";
      if (snapshot != null && !valid(snapshot)) last = null;
      else if (snapshot != null) accept(snapshot);
      render();
    },
    get busy() { return pending; }
  });
  render();
})();
