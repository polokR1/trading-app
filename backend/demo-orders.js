"use strict";

const { BYBIT_TIME_SYNC_MESSAGE } = require("./bybit-clock");

const { randomBytes } = require("node:crypto");
const { Store } = require("./store");
const { RequestSlot } = require("./request-slot");

const PROFILE = "demo-trading";
const BOOK = "demo-orders";
const MAX_ORDERS = 100;
const MAX_PENDING = 5;
const SYNC_INTERVAL = 15_000;
const CANCEL_WAIT = 20_000;
const RECOVERY_WAIT = 120_000;
const ABSENCE_VALIDITY = 60_000;
const CLOSED_HISTORY_WINDOW = 24 * 60 * 60_000;
const UNIT = 100_000_000n;
const MAX_NOTIONAL = 100n * UNIT * UNIT;
const DECIMAL = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,8})?$/;
const AVERAGE = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,32})?$/;
const LINK = /^poloqp-[0-9a-f]{28}$/;
const ORDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ACCOUNT = /^[1-9]\d{0,31}$/;
const OPEN = new Set(["New", "PartiallyFilled"]);
const EXCHANGE_TERMINAL = new Set(["Filled", "Cancelled", "Rejected", "PartiallyFilledCanceled", "Deactivated"]);
const TERMINAL = new Set([...EXCHANGE_TERMINAL, "Unresolved"]);
const LOCAL = new Set(["sending", "unknown", "acknowledged"]);
const CONNECTION_ERRORS = new Set(["DEMO_TRADING_CREDENTIALS_MISSING", "DEMO_TRADING_CREDENTIALS_INVALID",
  "DEMO_TRADING_CREDENTIALS_UNAVAILABLE", "ACCOUNT_MISMATCH", "DEMO_AUTH", "DEMO_KEY_ENVIRONMENT", "DEMO_TRADE_PERMISSION_REQUIRED"]);
const COMMANDS = {
  demoOrdersSnapshot: ["type"],
  demoOrderConnection: ["type", "action"],
  demoPlaceOrder: ["type", "order"],
  demoCancelOrder: ["type", "linkId"],
  demoResolveUnknown: ["type", "linkId"],
  demoRefreshOrders: ["type"]
};
const ORDER_FIELDS = ["linkId", "orderId", "account", "side", "qty", "price", "status",
  "filledQty", "avgPrice", "createdAt", "exchangeUpdatedAt", "cancelRequestedAt"];
const messages = {
  DEMO_TRADING_CREDENTIALS_MISSING: "Dodaj oddzielny klucz do zleceń Bybit Demo.",
  DEMO_TRADING_CREDENTIALS_INVALID: "Zapisany klucz zleceń Demo ma nieprawidłowy format.",
  DEMO_TRADING_CREDENTIALS_UNAVAILABLE: "Nie można odczytać klucza zleceń Demo w Windows.",
  DEMO_TRADE_PERMISSION_REQUIRED: "Wymagany jest klucz Bybit Demo z uprawnieniem Spot Trade.",
  DEMO_AUTH: "Bybit Demo odrzucił klucz. Sprawdź środowisko, uprawnienia i zegar Windows.",
  DEMO_KEY_ENVIRONMENT: "Klucz nie pasuje do Bybit Demo. Utwórz osobny klucz w Bybit → Demo Trading → API. Klucz Live nie działa w Demo.",
  BYBIT_RATE_LIMITED: "Bybit ograniczył połączenia. Zaczekaj i odśwież zlecenia.",
  BYBIT_TIME_SYNC: BYBIT_TIME_SYNC_MESSAGE,
  ACCOUNT_MISMATCH: "Zlecenia oczekują na uzgodnienie na innym rachunku Demo. Przywróć jego klucz.",
  ORDER_REJECTED: "Bybit Demo odrzucił zlecenie. Sprawdź saldo i parametry zlecenia."
};
const timestamp = value => Number.isSafeInteger(value) && value > 0;
const decimal = value => typeof value === "string" && DECIMAL.test(value);
const average = value => typeof value === "string" && AVERAGE.test(value) && Number(value) > 0;
const matching = (value, expression) => typeof value === "string" && expression.test(value);
const active = order => !TERMINAL.has(order.status);
const canCancel = order => OPEN.has(order.status) && order.cancelRequestedAt === null;

function failure(code, message = messages[code]) {
  return Object.assign(new Error(message), { code });
}
function hasFields(value, names) {
  return value && typeof value === "object" && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Reflect.ownKeys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}
function units(value) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * UNIT + BigInt(fraction.padEnd(8, "0"));
}
function validTicket(value) {
  return ["Buy", "Sell"].includes(value.side) && decimal(value.qty) && decimal(value.price)
    && units(value.qty) > 0n && units(value.price) > 0n;
}
function validOrder(order) {
  return hasFields(order, ORDER_FIELDS) && validTicket(order) && matching(order.linkId, LINK)
    && (order.orderId === null || matching(order.orderId, ORDER_ID)) && matching(order.account, ACCOUNT)
    && (OPEN.has(order.status) || TERMINAL.has(order.status) || LOCAL.has(order.status))
    && decimal(order.filledQty) && units(order.filledQty) <= units(order.qty)
    && (order.avgPrice === null || average(order.avgPrice))
    && timestamp(order.createdAt) && (order.exchangeUpdatedAt === null || timestamp(order.exchangeUpdatedAt))
    && (order.cancelRequestedAt === null || timestamp(order.cancelRequestedAt));
}
function validateState(state) {
  if (!hasFields(state, ["environment", "orders"]) || state.environment !== BOOK || !Array.isArray(state.orders)
      || state.orders.length > MAX_ORDERS || !state.orders.every(validOrder)
      || new Set(state.orders.map(order => order.linkId)).size !== state.orders.length) {
    throw failure("STORE_INVALID", "Nieprawidłowy zapis zleceń Demo.");
  }
}
function checkOrderRules(ticket, rules) {
  const fields = [rules?.tickSize, rules?.basePrecision, rules?.minOrderAmt, rules?.maxLimitOrderQty];
  if (!fields.every(value => decimal(value) && units(value) > 0n)) {
    throw failure("ORDER_RULES", "Nie udało się zweryfikować parametrów rynku BTCUSDT.");
  }
  const qty = units(ticket.qty);
  const price = units(ticket.price);
  if (price % units(rules.tickSize) !== 0n || qty % units(rules.basePrecision) !== 0n) {
    throw failure("ORDER_RULES", "Skok ceny lub ilości jest nieprawidłowy dla BTCUSDT.");
  }
  const nominal = qty * price;
  if (qty > units(rules.maxLimitOrderQty)) {
    throw failure("ORDER_RULES", "Ilość przekracza bieżący limit zlecenia BTCUSDT na Bybit.");
  }
  if (nominal < units(rules.minOrderAmt) * UNIT) {
    throw failure("ORDER_RULES", "Wartość zlecenia jest poniżej minimum Bybit.");
  }
  if (nominal > MAX_NOTIONAL) {
    throw failure("ORDER_RULES", "Wartość jednego zlecenia Demo nie może przekroczyć limitu 100 USDT.");
  }
}
function mapRemote(order, remote, now) {
  if (!remote || (!OPEN.has(remote.status) && !EXCHANGE_TERMINAL.has(remote.status))
      || !timestamp(remote.updatedAt) || remote.updatedAt > now + 30_000
      || (order.exchangeUpdatedAt !== null && remote.updatedAt < order.exchangeUpdatedAt)
      || (order.exchangeUpdatedAt === remote.updatedAt && OPEN.has(remote.status) && order.status === "PartiallyFilled"
        && remote.status === "New")
      || !matching(remote.orderId, ORDER_ID) || (order.orderId && order.orderId !== remote.orderId)
      || !decimal(remote.filledQty) || units(remote.filledQty) < units(order.filledQty)
      || units(remote.filledQty) > units(order.qty)) return null;
  if (units(remote.filledQty) > 0n ? !average(remote.avgPrice)
    : remote.avgPrice !== null) return null;
  if ((remote.status === "Filled" && units(remote.filledQty) !== units(order.qty))
      || (remote.status === "New" && units(remote.filledQty) !== 0n)
      || (remote.status === "PartiallyFilled" && (units(remote.filledQty) === 0n || units(remote.filledQty) === units(order.qty)))) return null;
  const cancelRequestedAt = TERMINAL.has(remote.status) || (order.cancelRequestedAt !== null
    && now - order.cancelRequestedAt >= CANCEL_WAIT) ? null : order.cancelRequestedAt;
  return { ...order, orderId: remote.orderId, status: remote.status, filledQty: remote.filledQty, avgPrice: remote.avgPrice,
    exchangeUpdatedAt: remote.updatedAt, cancelRequestedAt };
}

class DemoOrders {
  constructor(root, dependencies) {
    Object.assign(this, dependencies);
    this.operation = new RequestSlot();
    this.credential = new RequestSlot();
    this.connection = { configured: null, verified: false, status: "idle", message: "Sprawdź konfigurację klucza zleceń Demo." };
    this.message = "Sprawdź połączenie i przygotuj zlecenie Demo.";
    this.lastSyncAt = null;
    this.nextSyncAt = 0;
    this.absent = new Map();
    this.watch = false;
    this.closed = false;
    this.store = new Store(root, BOOK);
    try {
      const loaded = this.store.load();
      this.state = loaded?.snapshot ?? { environment: BOOK, orders: [] };
      validateState(this.state);
      this.revision = loaded?.revision ?? this.store.save(this.state, 0, { type: "initialize" });
      this.state.orders = this.state.orders.map(order => order.status === "sending" ? { ...order, status: "unknown" } : order);
    } catch (error) { this.store.close(); throw error; }
  }
  snapshot() {
    return {
      connection: { ...this.connection },
      busy: this.operation.busy, message: this.message, lastSyncAt: this.lastSyncAt,
      orders: this.state.orders.map(({ account: _account, exchangeUpdatedAt, cancelRequestedAt, ...order }) => ({
        ...order, updatedAt: exchangeUpdatedAt ?? order.createdAt,
        cancelRequested: cancelRequestedAt !== null, canCancel: canCancel({ ...order, cancelRequestedAt }),
        canResolve: this.canResolve(order)
      }))
    };
  }
  canResolve(order) {
    const observed = this.absent.get(order.linkId);
    const age = this.now() - order.createdAt;
    return order.status === "unknown" && order.orderId === null && units(order.filledQty) === 0n && observed !== undefined
      && this.monotonicNow() - observed <= ABSENCE_VALIDITY && age >= RECOVERY_WAIT && age < CLOSED_HISTORY_WINDOW;
  }
  hasActiveOrders() { return this.state.orders.some(active); }
  save(orders, type) {
    const next = { environment: BOOK, orders };
    try {
      validateState(next);
      this.revision = this.store.save(next, this.revision, { type, market: "spot" });
      this.state = next;
    } catch { throw Object.assign(failure("STORAGE_ERROR", "Nie zapisano stanu zleceń Demo."), { fatal: true }); }
  }
  update(order, patch, type) {
    this.save(this.state.orders.map(item => item.linkId === order.linkId ? { ...item, ...patch } : item), type);
  }
  launch(message, action) {
    if (this.operation.busy || this.connection.status === "editing") {
      throw failure("QUOTE_WAIT", "Poczekaj na zakończenie bieżącej operacji Demo.");
    }
    this.watch = true;
    this.message = message;
    this.operation.start(this.monotonicNow(), 0, action);
    return this.snapshot();
  }
  async identity(signal) {
    const credentials = await this.readCredentials(PROFILE, { signal });
    signal.throwIfAborted();
    if (!credentials) throw failure("DEMO_TRADING_CREDENTIALS_MISSING");
    const account = await this.bybit().demoTradingIdentity(credentials, { signal });
    signal.throwIfAborted();
    if (!matching(account, ACCOUNT)) throw failure("DEMO_AUTH");
    if (this.state.orders.some(order => active(order) && order.account !== account)) throw failure("ACCOUNT_MISMATCH");
    this.connection = { configured: true, verified: true, status: "ready", message: "Połączenie z Bybit Demo potwierdzone." };
    return { credentials, account };
  }
  async place(ticket, signal) {
    const rules = await this.bybit().spotOrderRules({ signal });
    signal.throwIfAborted();
    checkOrderRules(ticket, rules);
    const { credentials, account } = await this.identity(signal);
    const order = {
      ...ticket, account, linkId: "poloqp-" + randomBytes(14).toString("hex"),
      orderId: null, status: "sending", filledQty: "0", avgPrice: null,
      createdAt: this.now(), exchangeUpdatedAt: null, cancelRequestedAt: null
    };
    const orders = [order, ...this.state.orders];
    if (orders.length > MAX_ORDERS) {
      const index = orders.findLastIndex(item => TERMINAL.has(item.status));
      orders.splice(index, 1);
    }
    this.save(orders, "demo-create-intent");
    let reply;
    try { reply = await this.bybit().demoCreateOrder(credentials, { ...ticket, linkId: order.linkId }, { signal }); }
    catch (error) {
      signal.throwIfAborted();
      if (error.code === "BYBIT_TIME_SYNC") {
        this.update(order, { status: "Rejected" }, "demo-create-rejected");
        throw error;
      }
      if (error.code === "DEMO_ORDER_REJECTED") {
        this.update(order, { status: "Rejected" }, "demo-create-rejected");
        throw failure("ORDER_REJECTED");
      }
      if (CONNECTION_ERRORS.has(error.code)) {
        this.update(order, { status: "unknown" }, "demo-create-uncertain");
        throw error;
      }
    }
    signal.throwIfAborted();
    if (!matching(reply?.orderId, ORDER_ID)) {
      this.update(order, { status: "unknown" }, "demo-create-uncertain");
      return "Bybit Demo nie potwierdził wyniku. Odśwież zlecenia przed następnym zakupem lub sprzedażą.";
    }
    this.update(order, { status: "acknowledged", orderId: reply.orderId }, "demo-create-acknowledged");
    return "Bybit Demo przyjął żądanie. Wykonanie zlecenia zostanie sprawdzone.";
  }
  async cancel(order, signal) {
    const { credentials } = await this.identity(signal);
    this.update(order, { cancelRequestedAt: this.now() }, "demo-cancel-intent");
    let reply;
    try { reply = await this.bybit().demoCancelOrder(credentials, order.linkId, { signal }); }
    catch (error) {
      if (error.code === "BYBIT_TIME_SYNC") {
        signal.throwIfAborted();
        this.update(order, { cancelRequestedAt: null }, "demo-cancel-time-rejected");
        throw error;
      }
      // Keep the durable cancel intent until reconciliation confirms the exchange state.
      if (CONNECTION_ERRORS.has(error.code)) throw error;
    }
    signal.throwIfAborted();
    return reply?.orderId === order.orderId
      ? "Bybit Demo przyjął żądanie anulowania. Czekam na potwierdzenie stanu."
      : "Brak potwierdzenia anulowania. Odśwież zlecenia i sprawdź stan.";
  }
  async refresh(signal) {
    const { credentials } = await this.identity(signal);
    const pending = this.state.orders.filter(active);
    if (!pending.length) {
      this.lastSyncAt = this.now();
      return "Połączenie z rachunkiem Demo działa. Brak zleceń do sprawdzenia.";
    }
    const results = await Promise.allSettled(pending.map(order => this.bybit().demoFindOrder(credentials, order.linkId, { signal, expected: order })));
    signal.throwIfAborted();
    const now = this.now();
    const updates = new Map();
    for (const [index, response] of results.entries()) {
      const pendingOrder = pending[index];
      this.absent.delete(pendingOrder.linkId);
      if (response.status !== "fulfilled") continue;
      if (response.value === null) this.absent.set(pendingOrder.linkId, this.monotonicNow());
      const result = mapRemote(pendingOrder, response.value, now);
      if (result) updates.set(result.linkId, result);
    }
    if (updates.size) {
      const orders = this.state.orders.map(order => updates.get(order.linkId) ?? order);
      if (JSON.stringify(orders) !== JSON.stringify(this.state.orders)) this.save(orders, "demo-reconcile");
      this.lastSyncAt = now;
    }
    const connectionFailure = results.find(result => result.status === "rejected" &&
      (CONNECTION_ERRORS.has(result.reason?.code) || result.reason?.code === "BYBIT_TIME_SYNC"));
    if (connectionFailure) throw connectionFailure.reason;
    return updates.size === pending.length ? "Zaktualizowano stan zleceń Bybit Demo."
      : "Bybit Demo nie potwierdził części stanów. Zapisane zlecenia oczekują na uzgodnienie.";
  }
  async resolveUnknown(order, signal) {
    const { credentials } = await this.identity(signal);
    const result = await this.bybit().demoFindOrder(credentials, order.linkId, { signal, expected: order });
    signal.throwIfAborted();
    const recoverable = this.canResolve(order);
    this.absent.delete(order.linkId);
    if (result === null) {
      if (!recoverable) throw failure("QUOTE_WAIT", "Brakuje aktualnego potwierdzenia historii zlecenia.");
      this.update(order, { status: "Unresolved", cancelRequestedAt: null }, "demo-archive-unresolved");
      return "Zarchiwizowano zlecenie Demo z nieustalonym wynikiem. Sam zapis nie zmienia stanu na Bybit.";
    }
    const matched = mapRemote(order, result, this.now());
    if (!matched) throw failure("BYBIT_INVALID_RESPONSE");
    this.update(order, matched, "demo-reconcile");
    this.lastSyncAt = this.now();
    return "Bybit Demo zwrócił stan zlecenia. Zaktualizowano zapis.";
  }
  manage(action) {
    if (this.operation.busy || this.credential.busy) throw failure("QUOTE_WAIT", "Poczekaj na zakończenie bieżącej operacji Demo.");
    if (action === "remove" && this.hasActiveOrders()) throw failure("QUOTE_WAIT", "Rozlicz ręczne zlecenia Demo przed usunięciem klucza.");
    this.watch = false;
    this.absent.clear();
    this.credential.nextAt = 0;
    this.connection = { ...this.connection, verified: false, status: "editing", message: "Dokończ operację w oknie Windows." };
    this.credential.start(this.monotonicNow(), 0, async signal => {
      const result = await this.manageCredentials(PROFILE, action, { signal, language: this.language() });
      signal.throwIfAborted();
      const status = await this.manageCredentials(PROFILE, "status", { signal });
      return { ...result, ...status };
    });
    return this.snapshot();
  }
  dispatch(command) {
    if (this.closed || !hasFields(command, COMMANDS[command?.type] ?? [])) throw failure("VALIDATION_ERROR", "Nieprawidłowa operacja zleceń Demo.");
    switch (command.type) {
      case "demoOrdersSnapshot":
        if (this.connection.configured === null && !this.credential.busy
            && this.credential.start(this.monotonicNow(), 10000, signal => this.manageCredentials(PROFILE, "status", { signal }))) {
          this.connection = { configured: null, verified: false, status: "checking", message: "Sprawdzanie klucza zleceń Demo…" };
        }
        return this.snapshot();
      case "demoOrderConnection":
        if (["save", "remove"].includes(command.action)) return this.manage(command.action);
        break;
      case "demoPlaceOrder": {
        if (!hasFields(command.order, ["side", "qty", "price"]) || !validTicket(command.order)) break;
        if (this.state.orders.some(order => order.status === "unknown" || order.status === "sending")) {
          throw failure("QUOTE_WAIT", "Przed następnym zleceniem uzgodnij poprzednie zlecenie Demo.");
        }
        if (this.state.orders.filter(active).length >= MAX_PENDING) {
          throw failure("QUOTE_WAIT", "Osiągnięto limit pięciu aktywnych zleceń Demo.");
        }
        const ticket = { ...command.order };
        return this.launch("Sprawdzanie i wysyłanie zlecenia Demo…", signal => this.place(ticket, signal));
      }
      case "demoCancelOrder": {
        if (!matching(command.linkId, LINK)) break;
        const order = this.state.orders.find(item => item.linkId === command.linkId);
        if (!order || !canCancel(order)) throw failure("QUOTE_WAIT", "Odśwież stan zlecenia przed anulowaniem.");
        return this.launch("Wysyłanie anulowania Demo…", signal => this.cancel(order, signal));
      }
      case "demoResolveUnknown": {
        if (!matching(command.linkId, LINK)) break;
        const order = this.state.orders.find(item => item.linkId === command.linkId);
        if (!order || !this.canResolve(order)) throw failure("QUOTE_WAIT", "Odśwież zlecenia i zaczekaj na ponowne sprawdzenie.");
        return this.launch("Ponowne sprawdzanie zlecenia przed archiwizacją…", signal => this.resolveUnknown(order, signal));
      }
      case "demoRefreshOrders": return this.launch("Odczytywanie zleceń Bybit Demo…", signal => this.refresh(signal));
    }
    throw failure("VALIDATION_ERROR", "Nieprawidłowa operacja zleceń Demo.");
  }
  tick() {
    const credential = this.credential.take();
    if (credential) {
      if (credential.ok) {
        const { configured, saved, removed } = credential.value;
        const verified = configured === true && !saved && !removed && this.connection.verified;
        this.connection = { configured, verified, status: verified ? "ready" : configured ? "unverified" : "idle",
          message: verified ? "Połączenie z Bybit Demo potwierdzone." : removed ? "Usunięto klucz zleceń Demo."
            : configured ? "Klucz zapisany. Kliknij Odśwież zlecenia, aby sprawdzić połączenie." : messages.DEMO_TRADING_CREDENTIALS_MISSING };
      } else this.connection = { ...this.connection, verified: false, status: "error", message: "Nie udało się obsłużyć klucza zleceń Demo." };
    }
    const result = this.operation.take();
    const monotonic = this.monotonicNow();
    if (result) {
      if (result.error?.fatal) throw result.error;
      this.message = result.ok ? result.value : (result.error.code === "ORDER_RULES" ? result.error.message
        : messages[result.error.code] ?? "Operacja Bybit Demo nie powiodła się. Sprawdź ustawienia i spróbuj odświeżyć.");
      if (!result.ok && CONNECTION_ERRORS.has(result.error.code)) {
        this.watch = false;
        this.absent.clear();
        this.connection = { ...this.connection, verified: false, status: "error", message: this.message };
      }
      this.nextSyncAt = monotonic + (result.error?.code === "BYBIT_RATE_LIMITED" ? 60_000 : SYNC_INTERVAL);
    }
    if (this.watch && !this.operation.busy && this.connection.status !== "editing" && monotonic >= this.nextSyncAt
        && this.state.orders.some(active)) this.launch("Odczytywanie zleceń Bybit Demo…", signal => this.refresh(signal));
  }
  close() {
    this.closed = true;
    this.watch = false;
    this.operation.cancel();
    this.credential.cancel();
    this.store.close();
  }
}

module.exports = { DemoOrders, DEMO_ORDER_COMMANDS: Object.keys(COMMANDS) };
