"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const localization = require("../desktop/i18n");

function textNode(value) {
  return { nodeType: 3, nodeValue: value };
}

function element(tag, children = [], attributes = {}) {
  const values = new Map(Object.entries(attributes));
  return {
    nodeType: 1, tagName: tag, childNodes: children,
    hasAttribute: key => values.has(key),
    getAttribute: key => values.get(key),
    setAttribute: (key, value) => values.set(key, value)
  };
}

test("translates action feedback, errors and dynamic portfolio messages without changing external values", () => {
  localization.setLanguage("en");
  assert.equal(localization.locale, "en-US");
  assert.equal(localization.text("Ustawienia zapisano."), "Settings saved.");
  assert.equal(localization.text("Bybit ograniczył liczbę zapytań."), "Bybit rate-limited requests.");
  assert.equal(localization.text("Strona 2 z 3 · transakcji: 120"), "Page 2 of 3 · trades 120");
  assert.equal(localization.text("Brak notowań otwartych pozycji (BTCUSDT, ETHUSDT). Wycena i nowe zakupy są wstrzymane."),
    "Missing quotes for open positions (BTCUSDT, ETHUSDT). Valuation and new purchases are paused.");
  assert.equal(localization.text("BTCUSDT · 62,300.40 USDT"), "BTCUSDT · 62,300.40 USDT");
  assert.equal(localization.text("  Zapisz ustawienia  "), "  Save settings  ");
  assert.equal(localization.text(123), 123);
  localization.setLanguage("pl");
  assert.equal(localization.text("Ustawienia zapisano."), "Ustawienia zapisano.");
});

test("DOM translation switches languages and honors changed status text on the same node", () => {
  const button = textNode("Uruchom automat");
  const status = textNode("Pobieranie notowania…");
  const label = element("BUTTON", [button], { "aria-label": "Uruchom automat" });
  const root = element("SECTION", [label, status]);
  localization.setLanguage("en");
  localization.apply(root);
  assert.equal(button.nodeValue, "Start automation");
  assert.equal(label.getAttribute("aria-label"), "Start automation");
  assert.equal(status.nodeValue, "Fetching quote…");

  status.nodeValue = "Notowanie aktualne";
  localization.apply(root);
  assert.equal(status.nodeValue, "Quote is current");
  localization.setLanguage("pl");
  localization.apply(root);
  assert.equal(button.nodeValue, "Uruchom automat");
  assert.equal(status.nodeValue, "Notowanie aktualne");
  assert.equal(label.getAttribute("aria-label"), "Uruchom automat");
  localization.setLanguage("en");
  localization.apply(root);
  assert.equal(button.nodeValue, "Start automation");
});

test("external announcements, code, input values and skipped text are preserved", () => {
  const announcement = textNode("Zatrzymaj");
  const code = textNode("Uruchom automat");
  const input = element("INPUT", [], { placeholder: "Zapisz ustawienia", value: "Polski" });
  const root = element("SECTION", [
    element("UL", [announcement], { "data-i18n-skip": "" }),
    element("CODE", [code]),
    input
  ]);
  localization.setLanguage("en");
  localization.apply(root);
  assert.equal(announcement.nodeValue, "Zatrzymaj");
  assert.equal(code.nodeValue, "Uruchom automat");
  assert.equal(input.getAttribute("value"), "Polski");
  assert.equal(input.getAttribute("placeholder"), "Save settings");
  localization.setLanguage("pl");
  assert.throws(() => localization.setLanguage("de"), TypeError);
});
