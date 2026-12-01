"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const i18n = require("../desktop/i18n");
const NOW = Date.UTC(2026, 10, 24, 13, 30);

function snapshot(patch = {}) {
  return { environment: "paper-futures", revision: 1, running: false, status: "stopped", risk: "low",
    cash: 10000, equity: 10000, realized: 0, fees: 0, funding: 0, drawdownPct: 0, leverage: 1,
    fundingComplete: true, liquidationShortfall: 0, positions: [], trades: [], candidates: [], news: [],
    limits: { riskPct: 0.5, maxPositions: 1, exposurePct: 15, drawdownPct: 3 },
    market: { time: NOW, total: 834, eligible: 20, analyzed: 8, newsTime: NOW }, ...patch };
}
function fixture() {
  i18n.setLanguage("pl");
  const items = new Map(), events = [], handlers = {}, calls = [];
  class Element {
    constructor(id) {
      this.id = id; this.textContent = ""; this.value = "low"; this.hidden = false; this.disabled = false;
      this.handlers = {}; this.dataset = {}; this.children = []; this.attributes = {};
      this.tBodies = [{ rows: [], replaceChildren() { this.rows = []; }, insertRow() {
        const row = { cells: [], insertCell() { const cell = new Element("td"); this.cells.push(cell); return cell; } };
        this.rows.push(row); return row;
      } }];
    }
    set innerHTML(value) { throw Error("HTML rendering is forbidden"); }
    addEventListener(name, fn) { this.handlers[name] = fn; }
    replaceChildren(...nodes) { this.children = nodes; }
    append(...nodes) { this.children.push(...nodes); }
    setAttribute(key, value) { this.attributes[key] = value; }
    removeAttribute(key) { delete this.attributes[key]; }
    async emit(name) { return this.handlers[name]?.({ preventDefault() {} }); }
  }
  const $ = id => { if (!items.has(id)) items.set(id, new Element(id)); return items.get(id); };
  const bridge = Object.fromEntries(["Snapshot", "Configure", "Start", "Stop", "NewRiskSession"].map(name => ["futuresAuto" + name, async (...args) => {
    calls.push({ name, args }); return { ok: true, snapshot: snapshot({ revision: 2, running: ["Start", "NewRiskSession"].includes(name), risk: name === "Configure" ? args[0] : "low" }) };
  }]));
  const window = { poloqp: bridge, poloqpI18n: { text: v => i18n.text(v), get locale() { return i18n.locale; }, apply() {} },
    addEventListener(name, fn) { handlers[name] = fn; }, dispatchEvent(event) { events.push(event); } };
  class CustomEvent { constructor(type, init) { this.type = type; this.detail = init.detail; } }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "desktop", "futures-ui.js"), "utf8"), {
    window, document: { getElementById: $, createElement: tag => new Element(tag) }, CustomEvent, Intl, Date, Number, Map, Object, Array, Set, Error
  });
  return { $, window, bridge, calls, events, handlers, update: (state = snapshot(), env = "paper-futures", engine = "ready") => window.poloqpFutures.update(env, state, { state: engine }) };
}
const tableText = element => element.tBodies[0].rows.map(row => row.cells.map(cell => cell.textContent).join(" | ")).join("\n");

test("Futures controls require its isolated environment and a ready valid snapshot without auto-starting", async () => {
  const f = fixture();
  f.update(snapshot(), "paper-auto");
  assert.equal(f.$("futures-auto-panel").hidden, true);
  assert.equal(f.$("futures-start").disabled, true);
  await f.$("futures-start").emit("click");
  assert.equal(f.calls.length, 0);
  f.update();
  assert.equal(f.$("futures-auto-panel").hidden, false);
  assert.equal(f.$("futures-start").disabled, false);
  assert.equal(f.$("futures-stop").disabled, true);
  assert.match(f.$("futures-equity").textContent, /10.*000.*USDT/u);
  assert.equal(f.calls.length, 0);
  f.update(snapshot(), "paper-futures", "failed");
  assert.equal(f.$("futures-start").disabled, true);
  f.update({ ...snapshot(), environment: "live" });
  assert.equal(f.$("futures-start").disabled, true);
});

test("Futures start, stop and risk changes call only their narrow bridge methods and publish snapshots", async () => {
  const f = fixture(); f.update();
  f.$("futures-risk").value = "high";
  await f.$("futures-risk").emit("change");
  assert.deepEqual(f.calls.map(item => item.name), ["Configure"]);
  assert.deepEqual(Array.from(f.calls[0].args), ["high"]);
  await f.$("futures-start").emit("click");
  assert.deepEqual(f.calls.map(item => item.name), ["Configure", "Start"]);
  assert.equal(f.calls[1].args.length, 0);
  assert.equal(f.$("futures-start").disabled, true);
  assert.equal(f.$("futures-risk").disabled, true);
  assert.equal(f.$("futures-stop").disabled, false);
  await f.$("futures-stop").emit("click");
  assert.deepEqual(f.calls.map(item => item.name), ["Configure", "Start", "Stop"]);
  assert.equal(f.events.length, 3);
  assert.equal(f.events[0].type, "poloqp-futures-snapshot");
  assert.equal(f.events[0].detail.environment, "paper-futures");
});

test("a halted Futures book requires its separate reset action and a positive confirmation", async () => {
  const f = fixture();
  let confirmations = 0;
  f.window.confirm = () => { confirmations++; return false; };
  f.update(snapshot({ status: "halted", halt: "drawdown", canStartNewRiskSession: true }));
  assert.equal(f.$("futures-start").disabled, true);
  assert.equal(f.$("futures-new-risk-session").hidden, false);
  assert.equal(f.$("futures-new-risk-session").disabled, false);
  await f.$("futures-start").emit("click");
  assert.equal(f.calls.length, 0);
  await f.$("futures-new-risk-session").emit("click");
  assert.equal(confirmations, 1);
  assert.equal(f.calls.length, 0);
  f.window.confirm = () => true;
  await f.$("futures-new-risk-session").emit("click");
  assert.deepEqual(f.calls.map(call => call.name), ["NewRiskSession"]);
  assert.deepEqual(Array.from(f.calls[0].args), [true]);
  assert.equal(f.$("futures-new-risk-session").hidden, true);
});

test("incomplete halted Futures reconciliation allows Start but never the new-risk reset", async () => {
  const f = fixture();
  f.window.confirm = () => { throw Error("must not offer an unavailable reset"); };
  f.update(snapshot({ status: "halted", halt: "drawdown", canStartNewRiskSession: false,
    fundingComplete: false, trades: [{ fundingCheckedAt: NOW - 1, closedAt: NOW }] }));
  assert.equal(f.$("futures-start").disabled, false);
  assert.equal(f.$("futures-new-risk-session").disabled, true);
  await f.$("futures-new-risk-session").emit("click");
  assert.equal(f.calls.length, 0);
});

test("busy Futures actions reject duplicate clicks and preserve inactive environment isolation", async () => {
  const f = fixture(); f.update();
  let complete;
  f.bridge.futuresAutoStart = () => { f.calls.push({ name: "Start" }); return new Promise(resolve => { complete = resolve; }); };
  const pending = f.$("futures-start").emit("click");
  assert.equal(f.window.poloqpFutures.busy, true);
  await f.$("futures-start").emit("click");
  assert.equal(f.calls.length, 1);
  f.update(snapshot(), "live");
  complete({ ok: true, snapshot: snapshot({ revision: 2, running: true, status: "running" }) });
  await pending;
  assert.equal(f.window.poloqpFutures.busy, false);
  assert.equal(f.$("futures-auto-panel").hidden, true);
  assert.equal(f.$("futures-stop").disabled, true);
});

test("missing funding hides valuation and incomplete trade profit while exposing isolated liquidation shortfalls", () => {
  const f = fixture();
  f.update(snapshot({ fundingComplete: false, equity: null, drawdownPct: null, liquidationShortfall: 15.2,
    trades: [{ symbol: "BTCUSDT", side: "short", entry: 100, exit: 110, fees: 0.126, grossPnl: -10,
      funding: 0.02, pnl: 5, openedAt: NOW - 2000, closedAt: NOW, fundingCheckedAt: NOW - 1000, reason: "Likwidacja izolowana (symulacja)" }] }));
  assert.equal(f.$("futures-equity").textContent, "Niedostępne");
  assert.equal(f.$("futures-drawdown").textContent, "Niedostępne");
  assert.equal(f.$("futures-funding-warning").hidden, false);
  assert.match(f.$("futures-funding-warning").textContent, /fundingu.*wycena.*wejścia/iu);
  assert.equal(f.$("futures-shortfall-warning").hidden, false);
  assert.match(f.$("futures-shortfall-warning").textContent, /15,2.*USDT/u);
  assert.match(tableText(f.$("futures-trades")), /Niedostępne/u);
  f.update(snapshot({ revision: 2 }));
  assert.equal(f.$("futures-shortfall-warning").hidden, true);
});

test("long and short rows preserve price, forecast, cost, commission, funding and local timestamps", () => {
  const f = fixture();
  f.update(snapshot({ positions: [{ symbol: "BTCUSDT", side: "short", qty: 1, entry: 100, mark: 98,
    stop: 102, take: 96, liquidationPrice: 198.8, net: 1.8, funding: 0.04, openedAt: NOW }],
    candidates: [{ symbol: "ETHUSDT", side: "long", netPct: 1.25, costPct: 0.35, validationTrades: 6,
      validationNetPct: 2.5, eligible: true, reason: "Spełnia warunki modelu Futures." }],
    trades: [{ symbol: "BTCUSDT", side: "short", entry: 100, exit: 98, fees: 0.1188, grossPnl: 2,
      funding: 0.04, pnl: 1.9212, openedAt: NOW - 2000, closedAt: NOW, fundingCheckedAt: NOW, reason: "Take profit" }] }));
  assert.match(tableText(f.$("futures-positions")), /BTCUSDT.*Short.*98.*198,8.*0,04/u);
  assert.match(tableText(f.$("futures-candidates")), /ETHUSDT.*Long.*1,25%.*0,35%.*6.*2,5%/u);
  assert.match(tableText(f.$("futures-trades")), /BTCUSDT.*Short.*0,1188.*0,04.*1,9212/u);
  assert.match(tableText(f.$("futures-positions")), new RegExp(new Intl.DateTimeFormat("pl-PL", { dateStyle: "medium", timeStyle: "short" }).format(NOW)));
});

test("malformed values stay unavailable and arbitrary status, HTML and error payloads never become UI messages", async () => {
  const f = fixture();
  f.update(snapshot({ cash: null, equity: NaN, fees: "0", funding: Infinity, status: "<b>private-key</b>",
    message: "<img src=x onerror=alert(1)>private-key", positions: [null, { symbol: "<script>secret</script>", side: "Buy", qty: NaN }] }));
  for (const id of ["futures-cash", "futures-equity", "futures-fees", "futures-funding"]) assert.equal(f.$(id).textContent, "Niedostępne");
  assert.doesNotMatch(f.$("futures-status").textContent + f.$("futures-message").textContent + tableText(f.$("futures-positions")), /private-key|secret|<script>|<img>/u);
  f.update(snapshot({ revision: 2 }));
  f.bridge.futuresAutoStart = async () => { throw Error("secret-key\nraw transport"); };
  await f.$("futures-start").emit("click");
  assert.equal(f.$("futures-error").hidden, false);
  assert.doesNotMatch(f.$("futures-error").textContent, /secret-key|transport/u);
  assert.equal(f.window.poloqpFutures.busy, false);
});

test("Futures dynamic rows, status and unavailable values switch between Polish and English", () => {
  const f = fixture();
  f.update(snapshot({ fundingComplete: false, equity: null, running: true, status: "waiting", candidates: [
    { symbol: "BTCUSDT", side: "long", netPct: null, costPct: 0.3, validationTrades: 0, eligible: false,
      reason: "Brak ciągłej historii aktualnych świec Futures." }
  ] }));
  i18n.setLanguage("en"); f.handlers["poloqp-language"]();
  assert.equal(f.$("futures-equity").textContent, "Unavailable");
  assert.equal(f.$("futures-status").textContent, "Waiting for data or an entry signal");
  assert.match(tableText(f.$("futures-candidates")), /No continuous history/u);
  assert.match(f.$("futures-funding-warning").textContent, /funding.*valuation.*entries/u);
});
