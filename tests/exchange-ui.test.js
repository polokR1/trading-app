"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");
const i18n = require("../desktop/i18n");

const script = readFileSync(join(__dirname, "../desktop/exchange-ui.js"), "utf8");
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, {
      value: "", hidden: false, textContent: "", dataset: {}, classList: { toggle() {} },
      tBodies: [{ replaceChildren() {} }], removeAttribute() {}, setCustomValidity() {},
      addEventListener(name, callback) { this[name] = callback; }
    });
    return nodes.get(id);
  };
  const snapshot = (environment, market, fields = {}) => ({ ok: true, snapshot: {
    environment, market, running: false, status: "stopped", ...fields
  } });
  let liveFailure = null;
  const refreshes = [];
  const window = {
    poloqpI18n: i18n,
    poloqp: {
      async exchangeSnapshot(environment, market) {
        return snapshot(environment, market, environment === "live-trading" && market === "spot" && liveFailure
          ? { status: "error", message: "Nie udało się odczytać danych.", lastReadFailure: liveFailure } : {});
      },
      async exchangeConnection() { return { ok: true, snapshot: { configured: true } }; },
      async exchangeRefresh(environment, market) {
        refreshes.push([environment, market]);
        liveFailure = null;
        return snapshot(environment, market, { lastReadFailure: null });
      },
      exchangeConfigure() {}, exchangeStart() {}, exchangeStop() {}, exchangeClose() {}
    }
  };
  runInNewContext(script, { document: { getElementById: $ }, window });
  $("exchange-market").value = "spot";
  window.poloqpExchange.update(true, { state: "ready" });
  return { $, window, refreshes, fail: failure => { liveFailure = failure; } };
}

test("the selected Bybit model shows the localized read stage and codes, then clears on refresh", async t => {
  i18n.setLanguage("pl");
  t.after(() => i18n.setLanguage("pl"));
  const { $, window, refreshes, fail } = fixture();
  fail({ readStage: "wallet", code: "LIVE_AUTH", exchangeCode: 10005 });
  window.poloqpExchange.selectEnvironment("live-trading");
  await settle();
  assert.equal($("exchange-message").textContent, "Nie udało się odczytać danych.");
  assert.equal($("exchange-read-failure").hidden, false);
  assert.equal($("exchange-read-failure").textContent, "Ostatni błąd odczytu · Saldo portfela · LIVE_AUTH · Kod Bybit 10005");

  i18n.setLanguage("en");
  window.poloqpExchange.update(true, { state: "ready" });
  assert.equal($("exchange-read-failure").textContent, "Last read error · Wallet balance · LIVE_AUTH · Bybit code 10005");

  window.poloqpExchange.selectEnvironment("demo-trading");
  await settle();
  assert.equal($("exchange-read-failure").hidden, true);
  window.poloqpExchange.selectEnvironment("live-trading");
  $("exchange-market").value = "futures";
  $("exchange-market").change();
  await settle();
  assert.equal($("exchange-read-failure").hidden, true);

  $("exchange-market").value = "spot";
  $("exchange-market").change();
  await settle();
  assert.equal($("exchange-read-failure").hidden, false);
  assert.equal($("exchange-refresh").disabled, false);
  $("exchange-refresh").click();
  await settle();
  assert.deepEqual(refreshes, [["live-trading", "spot"]]);
  assert.equal($("exchange-read-failure").hidden, true);
});

test("Bybit diagnostics show local errors without inventing an exchange code", async () => {
  const { $, window, fail } = fixture();
  fail({ readStage: "quote", code: "BYBIT_UNAVAILABLE", exchangeCode: null, message: "untrusted upstream detail" });
  window.poloqpExchange.selectEnvironment("live-trading");
  await settle();
  assert.equal($("exchange-read-failure").textContent, "Ostatni błąd odczytu · Notowanie rynkowe · BYBIT_UNAVAILABLE");
});

test("the pending panel shows the confirmed quantity and explains missing fill details in both languages", async t => {
  const { $, window } = fixture();
  i18n.setLanguage("pl");
  t.after(() => i18n.setLanguage("pl"));
  window.poloqp.exchangeSnapshot = async (environment, market) => ({ ok: true, snapshot: { environment, market, running: false,
    pending: { symbol: "ETHUSDT", kind: "open", side: "Buy", qty: "2", filledQty: 1, price: "100", status: "awaiting-fills" } } });
  window.poloqpExchange.selectEnvironment("live-trading");
  await settle();
  assert.match($("exchange-pending").textContent, /Potwierdzona ilość.*1.*\/.*2/);
  assert.match($("exchange-pending").textContent, /Oczekiwanie na wykonania i prowizje/);
  i18n.setLanguage("en");
  window.poloqpExchange.update(true, { state: "ready" });
  assert.match($("exchange-pending").textContent, /Confirmed quantity.*1.*\/.*2/);
  assert.match($("exchange-pending").textContent, /Waiting for fills and fees/);
});
