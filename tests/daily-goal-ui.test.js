"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const i18n = require("../desktop/i18n");

const html = fs.readFileSync(path.join(__dirname, "..", "desktop", "index.html"), "utf8");
const desktopPath = file => path.join(__dirname, "..", "desktop", file);
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture({ running = false, target = 0, action = "pause" } = {}) {
  i18n.setLanguage("pl");
  class Element {
    constructor(id) {
      this.id = id; this.value = ""; this.checked = false; this.disabled = false;
      this.hidden = false; this.open = false; this.dataset = {}; this.children = [];
      this.handlers = {}; this.attributes = new Map(); this.textContent = ""; this.clientWidth = 0;
    }
    get valueAsNumber() { return this.value === "" ? NaN : Number(this.value); }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    async emit(name) { return this.handlers[name]?.({ preventDefault() {} }); }
    replaceChildren(...children) { this.children = children; }
    append(...children) { this.children.push(...children); }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    removeAttribute(name) { this.attributes.delete(name); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    reportValidity() { return true; }
    getContext() { return null; }
  }
  const elements = new Map([...html.matchAll(/id="([^"]+)"/gu)].map(match => [match[1], new Element(match[1])]));
  const $ = id => elements.get(id) ?? null;
  const events = new Map();
  const saves = [];
  const languageSaves = [];
  const state = {
    version: "0.8.0", language: "pl"
  };
  const model = {
    environment: "paper-auto", market: "spot", running,
    rules: { forecastMinutes: 60, stopLossPct: 2, takeProfitPct: 4 },
    settings: {
      minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize: 8,
      maxHoldMinutes: 60,
      dailyProfitTargetPct: target, dailyGoalAction: action
    }
  };
  const auto = { running, dailyGoal: { enabled: target > 0, targetPct: target, action } };
  let snapshotReads = 0;
  const bridge = {
    async appSettings() { return { ok: true, snapshot: structuredClone(state) }; },
    async modelSettings() { snapshotReads++; return { ok: true, snapshot: structuredClone(model) }; },
    async suggestModelSettings() {
      return { ok: true, snapshot: {
        environment: "paper-auto", market: "spot", suggested: { ...model.settings, analysisSize: 4, maxSpreadPct: 0.1 }, basis: "recent",
        evidence: { scans: 12, signalScans: 2, rateLimits: 5, windowMinutes: 60 },
        changes: [{ field: "analysisSize", current: model.settings.analysisSize, suggested: 4, reason: "rate-limited" },
          { field: "maxSpreadPct", current: model.settings.maxSpreadPct, suggested: 0.1, reason: "spread-guard" }]
      } };
    },
    async saveModelSettings(environment, market, settings) {
      saves.push(structuredClone({ environment, market, settings }));
      Object.assign(model.settings, settings);
      return { ok: true, snapshot: structuredClone(model) };
    },
    async saveAppSettings(patch) {
      languageSaves.push(structuredClone(patch));
      state.language = patch.language;
      return { ok: true, snapshot: structuredClone(state) };
    },
    async connectionStatus() { return { ok: true, snapshot: {} }; }
  };
  const window = {
    poloqp: bridge,
    poloqpI18n: {
      text: value => i18n.text(value), get locale() { return i18n.locale; },
      setLanguage: value => i18n.setLanguage(value), apply() {}
    },
    setInterval() { return 1; }, clearInterval() {},
    addEventListener(name, handler) {
      if (!events.has(name)) events.set(name, []);
      events.get(name).push(handler);
    },
    dispatchEvent(event) { for (const handler of events.get(event.type) ?? []) handler(event); }
  };
  class CustomEvent { constructor(type, options = {}) { this.type = type; this.detail = options.detail; } }
  const ctx = vm.createContext({
    window, document: { getElementById: $, createElement: tag => new Element(tag) },
    Intl, Date, Number, Map, Object, Array, Error, CustomEvent, console
  });
  vm.runInContext(fs.readFileSync(desktopPath("ui.js"), "utf8"), ctx);
  if (fs.existsSync(desktopPath("model-settings-ui.js"))) {
    vm.runInContext(fs.readFileSync(desktopPath("model-settings-ui.js"), "utf8"), ctx);
  }
  return {
    $, window, saves, languageSaves, state, model, auto,
    get snapshotReads() { return snapshotReads; },
    async ready() { window.poloqpUi.update("paper", null, { state: "ready" }); await settle(); },
    selectModel({ active = true, ready = true, running = model.running } = {}) {
      window.poloqpModelSettings.update("paper-spot-model", active
        ? { environment: "paper-auto", market: "spot", ready, running } : null);
    },
    emitAuto(snapshot) { window.dispatchEvent(new CustomEvent("poloqp-auto", { detail: snapshot })); }
  };
}

test("goal defaults off, waits for paused Auto Paper, and saves percentage and action", async () => {
  const f = fixture();
  await f.ready();
  const { $ } = f;
  assert.ok($("paper-spot-model-form"), "Auto Paper owns the daily goal settings form");
  f.selectModel();
  assert.equal($("daily-goal-settings").disabled, true, "unknown saved settings must lock goal edits");
  await settle();
  assert.equal($("setting-daily-goal-enabled").checked, false);
  assert.equal(Number($("setting-daily-target").value), 10);
  assert.equal(f.snapshotReads, 1);
  assert.equal($("daily-goal-settings").disabled, false);
  $("setting-daily-goal-enabled").checked = true;
  await $("setting-daily-goal-enabled").emit("change");
  $("setting-daily-target").value = "12.5";
  await $("setting-daily-target").emit("input");
  $("setting-daily-action").value = "observe";
  await $("setting-daily-action").emit("change");
  await $("paper-spot-model-form").emit("submit");
  assert.equal(f.saves[0].environment, "paper-auto");
  assert.equal(f.saves[0].market, "spot");
  assert.equal(f.saves[0].settings.dailyProfitTargetPct, 12.5);
  assert.equal(f.saves[0].settings.dailyGoalAction, "observe");
  assert.equal($("setting-daily-goal-enabled").checked, true);
  assert.equal(Number($("setting-daily-target").value), 12.5);
});

test("disabling sends zero while draft target survives updates, reopen, and saving off", async () => {
  const f = fixture({ target: 8, action: "observe" });
  await f.ready();
  f.selectModel();
  await settle();
  const { $ } = f;
  $("setting-daily-target").value = "15";
  await $("setting-daily-target").emit("input");
  $("setting-daily-goal-enabled").checked = false;
  await $("setting-daily-goal-enabled").emit("change");
  f.selectModel({ active: false });
  f.selectModel();
  await settle();
  assert.equal(Number($("setting-daily-target").value), 15);
  assert.equal($("setting-daily-goal-enabled").checked, false);
  assert.equal($("setting-daily-target").disabled, true);
  await $("paper-spot-model-form").emit("submit");
  assert.equal(f.saves[0].settings.dailyProfitTargetPct, 0);
  assert.equal(f.saves[0].settings.dailyGoalAction, "observe");
  f.selectModel({ active: false });
  f.selectModel();
  await settle();
  assert.equal(Number($("setting-daily-target").value), 15);
});

test("running events lock only the selected model and language saves preserve its goal draft", async () => {
  const f = fixture({ target: 5 });
  await f.ready();
  f.selectModel();
  await settle();
  const { $ } = f;
  $("setting-daily-target").value = "9";
  await $("setting-daily-target").emit("input");
  f.selectModel({ running: true });
  f.window.poloqpUi.update("live", null, { state: "ready" });
  assert.equal($("daily-goal-settings").disabled, true);
  await $("paper-spot-model-form").emit("submit");
  assert.equal(f.saves.length, 0);
  $("app-language").value = "en";
  await $("application-settings-form").emit("submit");
  assert.deepEqual(f.languageSaves[0], { language: "en" }, "global save only changes language");
  assert.equal(Number($("setting-daily-target").value), 9, "unrelated save cannot erase draft");
  f.selectModel({ running: false });
  assert.equal($("daily-goal-settings").disabled, false);
  f.selectModel({ ready: false });
  assert.equal($("daily-goal-settings").disabled, true);
});

test("a failed model read locks goal edits and lets the user retry", async () => {
  const f = fixture({ target: 5 });
  await f.ready();
  const read = f.window.poloqp.modelSettings;
  f.window.poloqp.modelSettings = async () => ({ ok: false, error: { message: "private diagnostic" } });
  f.selectModel();
  await settle();
  assert.equal(f.$("daily-goal-settings").disabled, true);
  assert.match(f.$("paper-spot-model-status").textContent, /odczytać ustawień/u);
  assert.doesNotMatch(f.$("paper-spot-model-status").textContent, /private/u);
  f.window.poloqp.modelSettings = read;
  await f.$("paper-spot-model-reload").emit("click");
  await settle();
  assert.equal(f.$("daily-goal-settings").disabled, false);
});

test("recommendation preview fills only scanner fields and never saves the settings", async () => {
  const f = fixture({ target: 5 });
  await f.ready();
  f.selectModel();
  await settle();
  const { $ } = f;
  $("paper-spot-model-hold").value = "90";
  await $("paper-spot-model-hold").emit("input");
  await $("paper-spot-model-suggest").emit("click");
  await settle();
  assert.match($("paper-spot-model-suggestion-summary").textContent, /12.*2.*5/u);
  assert.equal(Number($("paper-spot-model-batch").value), 8);
  assert.equal(f.saves.length, 0);
  const spreadCheckbox = $("paper-spot-model-suggestion-changes").children[1].children[0].children[0];
  spreadCheckbox.checked = false;
  await spreadCheckbox.emit("change");
  await $("paper-spot-model-preview").emit("click");
  assert.equal(Number($("paper-spot-model-batch").value), 4);
  assert.equal(Number($("paper-spot-model-spread").value), 0.2);
  assert.equal(Number($("paper-spot-model-hold").value), 90);
  assert.equal(Number($("setting-daily-target").value), 5);
  assert.equal(f.saves.length, 0);
  await $("paper-spot-model-form").emit("submit");
  assert.equal(f.saves[0].settings.analysisSize, 4);
  assert.equal(f.saves[0].settings.maxHoldMinutes, 90);
});

test("a late Demo response does not replace Live Futures settings or its run lock", async () => {
  const f = fixture();
  await f.ready();
  const values = (environment, market, running, analysisSize) => ({ ok: true, snapshot: {
    environment, market, running, rules: { forecastMinutes: 60 },
    settings: { minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize }
  } });
  let finishDemo;
  const requests = [];
  f.window.poloqp.modelSettings = (environment, market) => {
    requests.push([environment, market]);
    if (environment === "demo-trading") return new Promise(resolve => { finishDemo = resolve; });
    return Promise.resolve(values(environment, market, true, 12));
  };
  const select = (environment, market) =>
    f.window.poloqpModelSettings.update("exchange-model", { environment, market, ready: true });
  select("demo-trading", "spot");
  select("live-trading", "futures");
  await settle();
  assert.equal(Number(f.$("exchange-model-batch").value), 12);
  assert.equal(f.$("exchange-model-fields").disabled, true);
  finishDemo(values("demo-trading", "spot", false, 5));
  await settle();
  assert.equal(Number(f.$("exchange-model-batch").value), 12);
  assert.equal(f.$("exchange-model-fields").disabled, true);
  select("demo-trading", "spot");
  assert.equal(Number(f.$("exchange-model-batch").value), 5);
  assert.equal(f.$("exchange-model-fields").disabled, false);
  assert.deepEqual(requests, [["demo-trading", "spot"], ["live-trading", "futures"]]);
});

test("goal snapshots render net profit, local end time, status and clamped accessible progress", async () => {
  const f = fixture();
  await f.ready();
  const { $ } = f;
  const endsAt = Date.UTC(2026, 10, 25, 15, 30);
  const goal = {
    enabled: true, targetPct: 10, action: "pause", gain: 125, gainPct: 12.5,
    targetAmount: 100, progressPct: 125, startedAt: endsAt - 86_400_000, endsAt, reached: true, paused: true, waitingForPrice: false
  };
  f.emitAuto({ running: false, dailyGoal: goal });
  assert.match($("auto-goal-gain").textContent, /125.*USDT.*12,5.*%/u);
  assert.match($("auto-goal-target").textContent, /100.*USDT.*10.*%/u);
  assert.match($("auto-goal-progress").textContent, /125.*%/u);
  assert.equal($("auto-goal-progress-bar").value, 100);
  assert.equal($("auto-goal-progress-bar").hidden, false);
  assert.equal($("auto-goal-end").dateTime, new Date(endsAt).toISOString());
  assert.equal($("auto-goal-end").textContent, new Intl.DateTimeFormat("pl-PL", { dateStyle: "medium", timeStyle: "short" }).format(endsAt));
  assert.match($("auto-goal-status").textContent, /osiągnięty.*wstrzymany/u);
  f.emitAuto({ running: true, dailyGoal: { ...goal, gain: -10, gainPct: -1, progressPct: -10, reached: false, paused: false } });
  assert.equal($("auto-goal-progress-bar").value, 0);
  assert.match($("auto-goal-gain").textContent, /-10/u);
  assert.equal($("auto-goal-status").textContent, "Cel w trakcie.");
  f.emitAuto({ running: true, dailyGoal: { ...goal, gain: null, gainPct: null, targetAmount: null, progressPct: null, endsAt: null, waitingForPrice: true } });
  assert.equal($("auto-goal-gain").textContent, "Niedostępne");
  assert.match($("auto-goal-target").textContent, /Niedostępne/u);
  assert.equal($("auto-goal-progress").textContent, "Niedostępne");
  assert.equal($("auto-goal-progress-bar").hidden, true);
  assert.equal($("auto-goal-end").textContent, "Niedostępne");
  assert.equal($("auto-goal-end").getAttribute("datetime"), null);
  assert.match($("auto-goal-status").textContent, /aktualne ceny/u);
});

test("goal UI switches PL and EN and treats untrusted or nonfinite values as unavailable", async () => {
  const f = fixture();
  await f.ready();
  const { $ } = f;
  f.emitAuto({ running: true, dailyGoal: {
    enabled: true, action: "<img src=x onerror=alert(1)>", targetPct: 10,
    targetAmount: 100, gain: NaN, gainPct: Infinity, progressPct: "<b>90</b>", endsAt: Infinity
  } });
  $("app-language").value = "en";
  await $("app-language").emit("change");
  assert.equal($("auto-goal-gain").textContent, "Unavailable");
  assert.equal($("auto-goal-progress").textContent, "Unavailable");
  assert.equal($("auto-goal-end").textContent, "Unavailable");
  assert.equal($("auto-goal-action").textContent, "Close positions and pause");
  for (const source of [
    "Dzienny cel zysku Auto Paper", "Cel zysku (%)", "Działanie po osiągnięciu celu", "Tylko pokazuj postęp",
    "Wynik netto okresu*", "Postęp do celu", "Cel zysku", "Koniec okresu",
    "Dzienny cel osiągnięty", "Dzienny cel zysku", "Nieprawidłowe ustawienia dziennego celu zysku.",
    "Dzienny cel zysku osiągnięty. Nowe transakcje wstrzymane do końca 24-godzinnego okresu.",
    "Okres obejmuje kolejne 24 godziny od pierwszej aktualnej wyceny. Wynik uwzględnia naliczone i szacowane prowizje zamknięcia.",
    "Cel nie gwarantuje zysku i nie zmienia poziomu ryzyka ani warunków wejścia. Dotyczy wyłącznie Auto Paper."
  ]) assert.notEqual(i18n.text(source), source, source);
});
