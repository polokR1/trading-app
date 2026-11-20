"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const bridge = window.poloqp;
  const i18n = window.poloqpI18n;
  const ui = window.poloqpUi;
  const t = value => i18n?.text(value) ?? value;
  const statusNames = {
    sending: "Wysyłanie", unknown: "Wynik nieznany", acknowledged: "Przyjęto żądanie",
    New: "Aktywne", PartiallyFilled: "Częściowo wykonane", Filled: "Wykonane",
    Cancelled: "Anulowane", Rejected: "Odrzucone", PartiallyFilledCanceled: "Częściowo wykonane i anulowane",
    Deactivated: "Nieaktywne", Unresolved: "Wynik nieustalony · zarchiwizowany"
  };
  let selected = false;
  let engineReady = false;
  let snapshot = null;
  let polling = false;
  let pending = false;
  let review = null;
  let localMessage = "";
  let localKind = "";
  let lastStatus = "";
  let previousOrders = new Map();
  let operationGeneration = 0;

  function message(value, kind = "success") {
    localMessage = value;
    localKind = kind;
    ui?.record(value, kind);
    render();
  }

  function time(value) {
    const milliseconds = Number(value);
    return Number.isFinite(milliseconds) && milliseconds > 0
      ? new Intl.DateTimeFormat(i18n?.locale ?? "pl-PL", { dateStyle: "medium", timeStyle: "medium" }).format(milliseconds) : "—";
  }

  function amount(value, currency = "") {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return "—";
    const formatted = new Intl.NumberFormat(i18n?.locale ?? "pl-PL", { maximumFractionDigits: 8 }).format(numeric);
    return formatted + (currency ? " " + currency : "");
  }

  function decimal(id) {
    return $(id).value.trim().replace(",", ".");
  }

  function unresolved() {
    return snapshot?.orders.some(order => order.status === "sending" || order.status === "unknown" || order.cancelRequested);
  }

  function connected() {
    return snapshot?.connection?.configured === true && snapshot.connection.verified === true && snapshot.connection.status === "ready";
  }

  function estimate() {
    const qty = Number(decimal("demo-order-qty"));
    const price = Number(decimal("demo-order-price"));
    $("demo-order-estimate").textContent = qty > 0 && price > 0 && Number.isFinite(qty * price) ? amount(qty * price, "USDT") : "—";
  }

  function render() {
    $("demo-orders-panel").hidden = !selected;
    if (!selected) return;
    const connection = snapshot?.connection;
    const editing = connection?.status === "editing";
    const checking = !connection || connection.status === "checking" || connection.configured === null;
    const locked = !engineReady || pending || snapshot?.busy === true;
    $("demo-order-connection-status").textContent = t(connection?.message || (editing
      ? "Dokończ konfigurację klucza do zleceń w oknie Windows."
      : checking ? "Sprawdzanie klucza do zleceń Demo…"
        : connected() ? "Klucz do zleceń Demo jest zapisany w Windows." : "Dodaj klucz Demo do zleceń, aby rozpocząć."));
    $("demo-order-connection-status").dataset.status = connection?.status === "error" ? "unavailable" : editing || checking ? "loading" : connected() ? "ready" : "idle";
    $("demo-order-key-save").disabled = locked || editing;
    $("demo-order-key-remove").disabled = locked || editing || connection?.configured !== true;
    $("demo-orders-refresh").disabled = locked || editing || connection?.configured !== true;
    $("demo-order-fields").disabled = locked || editing || !connected() || unresolved();
    $("demo-order-confirm-send").disabled = locked || !review || !connected();
    const notice = localMessage || snapshot?.message || "Dodaj klucz Demo do zleceń, aby rozpocząć.";
    $("demo-orders-message").textContent = t(notice);
    $("demo-orders-message").dataset.kind = localKind || (snapshot?.orders.some(order => order.status === "unknown") ? "error" : "");
    $("demo-orders-sync").textContent = snapshot?.lastSyncAt ? t("Ostatnia synchronizacja z giełdą") + " " + time(snapshot.lastSyncAt)
      : t("Zlecenia oczekują na synchronizację z giełdą.");
    const orders = snapshot?.orders ?? [];
    $("demo-orders-empty").hidden = orders.length > 0;
    $("demo-orders-table").hidden = orders.length === 0;
    const body = $("demo-orders-table").tBodies[0];
    body.replaceChildren();
    for (const order of orders) {
      const row = body.insertRow();
      row.dataset.linkId = order.linkId;
      const status = order.cancelRequested ? "Anulowanie w toku" : statusNames[order.status] || order.status;
      const values = [
        t(order.side === "Buy" ? "Kup BTC" : "Sprzedaj BTC"), amount(order.qty), amount(order.price, "USDT"),
        t(status) + (order.status === "unknown" || order.status === "Unresolved" || order.canResolve ? " · " + order.linkId : ""),
        amount(order.filledQty ?? 0), Number(order.avgPrice) > 0 ? amount(order.avgPrice, "USDT") : "—", time(order.updatedAt ?? order.createdAt)
      ];
      for (const value of values) row.insertCell().textContent = value;
      const action = row.insertCell();
      if (order.canResolve === true) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = t("Zarchiwizuj nieustalony wynik");
        button.disabled = locked || !connected();
        button.addEventListener("click", () => reviewResolution(order));
        action.append(button);
      } else if (order.canCancel === true && !order.cancelRequested) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = t("Anuluj zlecenie");
        button.disabled = locked || !connected();
        button.addEventListener("click", () => reviewCancellation(order));
        action.append(button);
      } else if (order.status === "unknown") action.textContent = t("Odśwież, aby ustalić wynik.");
      else action.textContent = "—";
    }
    estimate();
    i18n?.apply(document);
  }

  function accept(value) {
    if (!value || !value.connection || !Array.isArray(value.orders)) throw new Error("Nieprawidłowy stan zleceń Demo.");
    const first = snapshot === null;
    snapshot = value;
    if (!connected() && review) {
      review = null;
      $("demo-order-confirmation").close();
    }
    if (lastStatus === "editing" && value.connection.status !== "editing") {
      localMessage = "";
      localKind = "";
      ui?.record(value.connection.message || "Zakończono konfigurację klucza do zleceń Demo.",
        value.connection.status === "error" ? "error" : "success");
    }
    lastStatus = value.connection.status;
    for (const order of value.orders) {
      if (!first && previousOrders.has(order.linkId) && previousOrders.get(order.linkId) !== order.status) {
        localMessage = "";
        localKind = "";
        ui?.record(t("Status zlecenia Demo") + " · " + t(statusNames[order.status] || order.status), order.status === "unknown" || order.status === "Rejected" ? "error" : "success");
      }
    }
    previousOrders = new Map(value.orders.map(order => [order.linkId, order.status]));
    render();
  }

  async function poll() {
    if (!selected || !engineReady || polling || pending || typeof bridge?.demoOrdersSnapshot !== "function") return;
    polling = true;
    const generation = operationGeneration;
    try {
      const response = await bridge.demoOrdersSnapshot();
      if (!response?.ok) throw response?.error;
      if (generation === operationGeneration) accept(response.snapshot);
    } catch (error) {
      localMessage = error?.message || "Nie udało się odczytać stanu zleceń Demo.";
      localKind = "error";
      render();
    } finally { polling = false; }
  }

  async function operate(method, args, working) {
    if (pending || !engineReady) return;
    pending = true;
    operationGeneration++;
    message(working, "pending");
    try {
      const response = await bridge[method](...args);
      if (!response?.ok) throw response?.error;
      localMessage = "";
      localKind = "";
      accept(response.snapshot);
      if (snapshot.message) ui?.record(snapshot.message, snapshot.orders.some(order => order.status === "unknown") ? "error" : "success");
    } catch (error) {
      message(error?.message || "Nie udało się wykonać operacji zlecenia Demo.", "error");
    } finally {
      pending = false;
      render();
      poll();
    }
  }

  function reviewOrder(event) {
    event.preventDefault();
    if (!engineReady || pending || !connected() || unresolved() || !$("demo-order-form").reportValidity()) return;
    const qty = decimal("demo-order-qty");
    const price = decimal("demo-order-price");
    if (!/^\d+(?:\.\d+)?$/.test(qty) || !/^\d+(?:\.\d+)?$/.test(price) || Number(qty) <= 0 || Number(price) <= 0
        || !Number.isFinite(Number(qty) * Number(price))) {
      message("Podaj dodatnią ilość BTC i cenę Limit.", "error");
      return;
    }
    if (Number(qty) * Number(price) > 100) {
      message("Wartość zlecenia Demo może wynosić najwyżej 100 USDT.", "error");
      return;
    }
    review = { type: "place", order: { side: $("demo-order-side").value, qty, price } };
    $("demo-order-confirmation-heading").textContent = t("Potwierdź zlecenie Demo");
    $("demo-order-confirmation-details").textContent = t(review.order.side === "Buy" ? "Kup BTC" : "Sprzedaj BTC")
      + " · " + amount(qty, "BTC") + " × " + amount(price, "USDT") + " = " + amount(Number(qty) * Number(price), "USDT");
    $("demo-order-confirmation-note").textContent = t("Potwierdzenie wyśle zlecenie Limit BTCUSDT na konto Bybit Demo.");
    $("demo-order-confirm-send").textContent = t("Wyślij zlecenie Demo");
    $("demo-order-confirmation").showModal();
    render();
  }

  function reviewCancellation(order) {
    if (!engineReady || pending || !connected() || !order.canCancel || order.cancelRequested) return;
    review = { type: "cancel", linkId: order.linkId };
    $("demo-order-confirmation-heading").textContent = t("Potwierdź anulowanie zlecenia Demo");
    $("demo-order-confirmation-details").textContent = t(order.side === "Buy" ? "Kup BTC" : "Sprzedaj BTC")
      + " · " + amount(order.qty, "BTC") + " · " + amount(order.price, "USDT");
    $("demo-order-confirmation-note").textContent = t("Anulowanie może dotyczyć wyłącznie niewykonanej części zlecenia. Ostateczny wynik potwierdzi giełda.");
    $("demo-order-confirm-send").textContent = t("Anuluj zlecenie Demo");
    $("demo-order-confirmation").showModal();
    render();
  }

  function reviewResolution(order) {
    if (!engineReady || pending || !connected() || order.canResolve !== true) return;
    review = { type: "resolve", linkId: order.linkId };
    $("demo-order-confirmation-heading").textContent = t("Potwierdź zarchiwizowanie wyniku Demo");
    $("demo-order-confirmation-details").textContent = order.linkId + " · "
      + t(order.side === "Buy" ? "Kup BTC" : "Sprzedaj BTC") + " · " + amount(order.qty, "BTC") + " · " + amount(order.price, "USDT");
    $("demo-order-confirmation-note").textContent = t("Zarchiwizuj nieustalony wynik tylko po sprawdzeniu rachunku Bybit Demo. Zapis pozostaje w historii. Ta operacja nie anuluje zlecenia.");
    $("demo-order-confirm-send").textContent = t("Zarchiwizuj wynik");
    $("demo-order-confirmation").showModal();
    render();
  }

  $("demo-order-form").addEventListener("submit", reviewOrder);
  for (const id of ["demo-order-qty", "demo-order-price"]) $(id).addEventListener("input", estimate);
  $("demo-order-key-save").addEventListener("click", () => operate("demoOrderConnection", ["save"], "Otwieranie konfiguracji klucza do zleceń Demo…"));
  $("demo-order-key-remove").addEventListener("click", () => operate("demoOrderConnection", ["remove"], "Usuwanie klucza do zleceń Demo…"));
  $("demo-orders-refresh").addEventListener("click", () => operate("demoRefreshOrders", [], "Synchronizacja zleceń z Bybit Demo…"));
  $("demo-order-confirm-back").addEventListener("click", () => { review = null; $("demo-order-confirmation").close(); });
  $("demo-order-confirmation").addEventListener("cancel", () => { review = null; });
  $("demo-order-confirm-send").addEventListener("click", () => {
    if (!review || pending || !engineReady || !connected()) return;
    const action = review;
    review = null;
    $("demo-order-confirmation").close();
    if (action.type === "place") operate("demoPlaceOrder", [action.order], "Wysyłanie zlecenia na Bybit Demo…");
    else if (action.type === "cancel") operate("demoCancelOrder", [action.linkId], "Wysyłanie anulowania na Bybit Demo…");
    else operate("demoResolveUnknown", [action.linkId], "Sprawdzanie nieustalonego wyniku Demo…");
  });
  const timer = window.setInterval(poll, 1000);
  window.addEventListener("beforeunload", () => window.clearInterval(timer));
  window.addEventListener("poloqp-language", render);
  window.poloqpDemoOrders = Object.freeze({
    update(environment, engineStatus) {
      const wasSelected = selected;
      selected = environment === "bybit-demo";
      engineReady = engineStatus.state === "ready";
      if (!selected && $("demo-order-confirmation").open) {
        review = null;
        $("demo-order-confirmation").close();
      }
      render();
      if (selected && (!wasSelected || !snapshot)) poll();
    }
  });
})();
