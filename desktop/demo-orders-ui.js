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

  function connected() {
    return snapshot?.connection?.configured === true && snapshot.connection.verified === true && snapshot.connection.status === "ready";
  }

  function render() {
    $("demo-orders-panel").hidden = !selected || !snapshot?.orders.length;
    if ($("demo-orders-panel").hidden) return;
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

  function reviewCancellation(order) {
    if (!selected || !engineReady || pending || !connected() || !order.canCancel || order.cancelRequested) return;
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
    if (!selected || !engineReady || pending || !connected() || order.canResolve !== true) return;
    review = { type: "resolve", linkId: order.linkId };
    $("demo-order-confirmation-heading").textContent = t("Potwierdź zarchiwizowanie wyniku Demo");
    $("demo-order-confirmation-details").textContent = order.linkId + " · "
      + t(order.side === "Buy" ? "Kup BTC" : "Sprzedaj BTC") + " · " + amount(order.qty, "BTC") + " · " + amount(order.price, "USDT");
    $("demo-order-confirmation-note").textContent = t("Zarchiwizuj nieustalony wynik tylko po sprawdzeniu rachunku Bybit Demo. Zapis pozostaje w historii. Ta operacja nie anuluje zlecenia.");
    $("demo-order-confirm-send").textContent = t("Zarchiwizuj wynik");
    $("demo-order-confirmation").showModal();
    render();
  }

  $("demo-order-key-save").addEventListener("click", () => operate("demoOrderConnection", ["save"], "Otwieranie konfiguracji klucza do zleceń Demo…"));
  $("demo-order-key-remove").addEventListener("click", () => operate("demoOrderConnection", ["remove"], "Usuwanie klucza do zleceń Demo…"));
  $("demo-orders-refresh").addEventListener("click", () => operate("demoRefreshOrders", [], "Synchronizacja zleceń z Bybit Demo…"));
  $("demo-order-confirm-back").addEventListener("click", () => { review = null; $("demo-order-confirmation").close(); });
  $("demo-order-confirmation").addEventListener("cancel", () => { review = null; });
  $("demo-order-confirm-send").addEventListener("click", () => {
    if (!selected || !review || pending || !engineReady || !connected()) return;
    const action = review;
    review = null;
    $("demo-order-confirmation").close();
    if (action.type === "cancel") operate("demoCancelOrder", [action.linkId], "Wysyłanie anulowania na Bybit Demo…");
    else operate("demoResolveUnknown", [action.linkId], "Sprawdzanie nieustalonego wyniku Demo…");
  });
  const timer = window.setInterval(poll, 1000);
  window.addEventListener("beforeunload", () => window.clearInterval(timer));
  window.addEventListener("poloqp-language", render);
  window.poloqpDemoOrders = Object.freeze({
    update(visible, ready) {
      const wasSelected = selected;
      selected = visible;
      engineReady = ready;
      if (!selected && $("demo-order-confirmation").open) {
        review = null;
        $("demo-order-confirmation").close();
      }
      render();
      if (selected && (!wasSelected || !snapshot)) poll();
    }
  });
})();
