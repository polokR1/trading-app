"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PoloqFlow, PoloqResearch, PoloqEngine, parseBatch, LOOKBACK } = require("../backend/poloq-flow");
const { validSelection, selectSignal } = require("../backend/strategy-policy");
const { scan: spotScan, rankCandidates: rankSpot } = require("../backend/auto-scan");
const { scan: futuresScan, rankCandidates: rankFuture } = require("../backend/futures-scan");

const BASE = Date.parse("2026-12-01T13:00:00Z");
const BAR = 900_000;
const t = () => ({ time: BASE });
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloq-money-flow-"));
  const books = [];
  t.after(() => {
    for (const book of books) book.close();
    fs.rmSync(root, { force: true, recursive: true });
  });
  const create = () => { const book = new PoloqResearch(root); books.push(book); return book; };
  return { root, create };
}
class FakeSocket {
  static sockets = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.handlers = new Map();
    this.sent = [];
    FakeSocket.sockets.push(this);
  }
  addEventListener(name, fn) {
    const list = this.handlers.get(name) || [];
    list.push(fn);
    this.handlers.set(name, list);
  }
  emit(name, payload) {
    for (const fn of this.handlers.get(name) || []) fn(name === "message"
      ? { data: JSON.stringify(payload) } : {});
  }
  open() { this.readyState = 1; this.emit("open"); }
  send(body) { this.sent.push(JSON.parse(body)); }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
}
function wireBatch(now, symbol = "BTCUSDT", side = "Buy", count = 40, prefix = "t") {
  return { topic: "publicTrade." + symbol, type: "snapshot", ts: now,
    data: Array.from({ length: count }, (_, n) => ({
      s: symbol, S: side, T: now, p: "100", v: "15.0",
      i: prefix + "-" + n, BT: false, seq: n + 1
    })) };
}
test("Poloq strategy is independently selectable; time filters alone never create signals", () => {
  assert.equal(validSelection(["poloq"]), true);
  assert.equal(validSelection(["poloq", "weekday"]), true);
  assert.equal(validSelection(["weekend"]), false);
  assert.equal(validSelection(["poloq", "poloq"]), false);
  const recent = { strategy: "poloq", ready: true, grossPct: 0.9, netPct: 0.6,
    validationTrades: 35, validationNetPct: 0.4 };
  const evaluated = selectSignal(null, BASE, "long", ["poloq"], 0.3, "spot", null, recent);
  assert.equal(evaluated.strategy, "poloq");
  assert.equal(evaluated.ready, true);
  const outOfTime = selectSignal(null, Date.parse("2026-12-05T13:00:00Z"), "long",
    ["poloq", "weekday"], 0.3, "spot", null, recent);
  assert.equal(outOfTime.ready, false);
});

test("strict Bybit parser uses TAKERS Buy/Sell times executed USD notional, excludes special trades", () => {
  const buy = parseBatch(wireBatch(BASE, "BTCUSDT", "Buy", 1), "spot", "BTCUSDT", BASE);
  assert.equal(buy[0].buy, 1500);
  assert.equal(buy[0].sell, 0);
  const sell = parseBatch(wireBatch(BASE, "BTCUSDT", "Sell", 1), "futures", "BTCUSDT", BASE);
  assert.equal(sell[0].sell, 1500);
  assert.equal(sell[0].buy, 0);
  const block = wireBatch(BASE, "BTCUSDT", "Buy", 1);
  block.data[0].BT = true;
  assert.equal(parseBatch(block, "spot", "BTCUSDT", BASE)[0].skip, true);
  for (const patch of [
    { S: "MAKER" }, { T: BASE + 20_000 }, { p: "-1" }, { v: "NaN" },
    { s: "ETHUSDT" }, { i: "" }, { BT: "false" }
  ]) {
    const message = wireBatch(BASE, "BTCUSDT", "Buy", 1);
    Object.assign(message.data[0], patch);
    assert.throws(() => parseBatch(message, "spot", "BTCUSDT", BASE), { code: "VALIDATION_ERROR" });
  }
});
test("public WS subscription needs ACK, a continuous 3m warmup and recent events; disconnect clears samples", t => {
  FakeSocket.sockets.length = 0;
  let now = BASE;
  const flow = new PoloqFlow({ now: () => now, WebSocketImpl: FakeSocket });
  t.after(() => flow.close());
  flow.watch("spot", ["BTCUSDT"]);
  const ws = FakeSocket.sockets.at(-1);
  assert.equal(ws.url, "wss://stream.bybit.com/v5/public/spot");
  assert.equal(flow.snapshot("spot", "BTCUSDT", now).ready, false);
  ws.open();
  const subscribe = ws.sent.find(msg => msg.op === "subscribe");
  assert.deepEqual(subscribe.args, ["publicTrade.BTCUSDT"]);
  ws.emit("message", { op: "subscribe", req_id: subscribe.req_id, success: true });
  ws.emit("message", wireBatch(now, "BTCUSDT", "Buy", 40, "early"));
  assert.equal(flow.snapshot("spot", "BTCUSDT", now).ready, false);
  now += LOOKBACK + 1000;
  ws.emit("message", wireBatch(now, "BTCUSDT", "Buy", 40, "new"));
  const ready = flow.snapshot("spot", "BTCUSDT", now);
  assert.equal(ready.ready, true);
  assert.ok(ready.buyUsdt > ready.sellUsdt);
  assert.equal(ready.trades, 40);
  assert.equal(ready.imbalance, 1);
  ws.emit("message", wireBatch(now, "BTCUSDT", "Buy", 40, "new"));
  assert.equal(flow.snapshot("spot", "BTCUSDT", now).trades, 40, "duplicate IDs are ignored");
  now += 20_000;
  assert.equal(flow.snapshot("spot", "BTCUSDT", now).ready, false, "stale tape never permits entries");
  ws.close();
  assert.equal(flow.snapshot("spot", "BTCUSDT", now).ready, false);
});

test("one- and 32-character base symbols can share the public trade feed", t => {
  FakeSocket.sockets.length = 0;
  let now = BASE;
  const symbols = ["OUSDT", "A".repeat(32) + "USDT"];
  const flow = new PoloqFlow({ now: () => now, WebSocketImpl: FakeSocket });
  t.after(() => flow.close());
  flow.watch("futures", symbols);
  const ws = FakeSocket.sockets.at(-1);
  ws.open();
  const subscribe = ws.sent.find(msg => msg.op === "subscribe");
  assert.deepEqual(subscribe.args, symbols.map(symbol => "publicTrade." + symbol));
  ws.emit("message", { op: "subscribe", req_id: subscribe.req_id, success: true });
  now += LOOKBACK + 1000;
  for (const symbol of symbols) {
    ws.emit("message", wireBatch(now, symbol));
    assert.equal(flow.snapshot("futures", symbol, now).ready, true);
  }
  for (const symbol of ["USDT", "A".repeat(33) + "USDT", "oUSDT", "../OUSDT", ["OUSDT"]]) {
    assert.throws(() => flow.watch("futures", [symbol]), { code: "VALIDATION_ERROR" });
    assert.throws(() => flow.snapshot("futures", symbol, now), { code: "VALIDATION_ERROR" });
  }
});

test("Futures research for a one-letter base persists and settles after restart", t => {
  const { create } = fixture(t);
  const book = create();
  const at = BASE - BASE % (6 * 3_600_000) + (Math.floor(BASE / 86_400_000) % 6) * 3_600_000;
  const symbol = "OUSDT";
  const flow = { ready: true, imbalance: .7 };
  book.observe("futures", symbol, flow, .50, .2, at);
  assert.equal(book.summary("futures").observations, 1);
  book.close();
  const reloaded = create();
  reloaded.observe("futures", symbol, { ready: false }, .51, .2, at + BAR);
  assert.equal(reloaded.summary("futures").settled, 1);
  assert.ok(Math.abs(reloaded.summary("futures").byUtcTime.find(row => row.samples).avgNetPct - 1.8) < 1e-9);
  assert.throws(() => reloaded.observe("futures", [symbol], flow, .50, .2, at), { code: "VALIDATION_ERROR" });
});

test("busy public trade tapes stay ready through a full deduplicated three-minute window", t => {
  FakeSocket.sockets.length = 0;
  let now = BASE;
  const flow = new PoloqFlow({ now: () => now, WebSocketImpl: FakeSocket });
  t.after(() => flow.close());
  flow.watch("futures", ["BTCUSDT"]);
  const ws = FakeSocket.sockets.at(-1);
  ws.open();
  const subscribe = ws.sent.find(msg => msg.op === "subscribe");
  ws.emit("message", { op: "subscribe", req_id: subscribe.req_id, success: true });

  let batch;
  for (let second = 1; second <= 200; second++) {
    now = BASE + second * 1000;
    batch = wireBatch(now, "BTCUSDT", "Buy", 100, "busy-" + second);
    for (const [index, trade] of batch.data.entries()) trade.T = now - 999 + index * 10;
    ws.emit("message", batch);
  }
  ws.emit("message", batch);
  const ready = flow.snapshot("futures", "BTCUSDT", now);
  assert.equal(ready.ready, true);
  assert.equal(ready.trades, 18_000);
  assert.equal(ready.buyUsdt, 18_000 * 1500);
  assert.equal(ready.imbalance, 1);
});

test("dropping still-relevant trades keeps the tape ineligible until a full window is available again", t => {
  FakeSocket.sockets.length = 0;
  let now = BASE;
  const flow = new PoloqFlow({ now: () => now, WebSocketImpl: FakeSocket });
  t.after(() => flow.close());
  flow.watch("futures", ["BTCUSDT"]);
  const ws = FakeSocket.sockets.at(-1);
  ws.open();
  const subscribe = ws.sent.find(msg => msg.op === "subscribe");
  ws.emit("message", { op: "subscribe", req_id: subscribe.req_id, success: true });

  for (let second = 1; second <= 180; second++) {
    now = BASE + second * 1000;
    ws.emit("message", wireBatch(now, "BTCUSDT", "Buy", 300, "saturated-" + second));
  }
  assert.equal(flow.snapshot("futures", "BTCUSDT", now).ready, false);
  now += LOOKBACK + 1000;
  ws.emit("message", wireBatch(now, "BTCUSDT", "Buy", 40, "recovered"));
  const recovered = flow.snapshot("futures", "BTCUSDT", now);
  assert.equal(recovered.ready, true);
  assert.equal(recovered.trades, 40);
});
test("concurrent Paper/Demo/Live scanners share WebSocket without losing warmed subscriptions", t => {
  FakeSocket.sockets.length = 0;
  let now = BASE;
  const flow = new PoloqFlow({ now: () => now, WebSocketImpl: FakeSocket });
  t.after(() => flow.close());
  flow.watch("spot", ["BTCUSDT"], "paper-auto/spot");
  const ws = FakeSocket.sockets.at(-1);
  ws.open();
  const first = ws.sent.find(m => m.op === "subscribe");
  ws.emit("message", { op: "subscribe", req_id: first.req_id, success: true });
  now += LOOKBACK + 1000;
  ws.emit("message", wireBatch(now, "BTCUSDT", "Buy", 40, "warm"));
  assert.equal(flow.snapshot("spot", "BTCUSDT", now).ready, true);
  flow.watch("spot", ["ETHUSDT"], "demo-trading/spot");
  assert.equal(FakeSocket.sockets.length, 1, "same transport and no reconnect");
  assert.equal(flow.snapshot("spot", "BTCUSDT", now).ready, true,
    "Demo scan must not reset Paper evidence");
  const second = ws.sent.filter(m => m.op === "subscribe").at(-1);
  assert.deepEqual(second.args, ["publicTrade.ETHUSDT"]);
  ws.emit("message", { op: "subscribe", req_id: second.req_id, success: true });
  flow.watch("spot", ["ETHUSDT"], "live-trading/spot");
  assert.equal(ws.sent.filter(m => m.op === "subscribe").length, 2, "duplicate owner does not resubscribe");
  flow.unwatch("spot", "paper-auto/spot");
  assert.equal(flow.snapshot("spot", "BTCUSDT", now).ready, false);
  assert.equal(ws.readyState, 1, "Demo and Live still subscribed");
  flow.unwatch("spot", "demo-trading/spot");
  assert.equal(ws.readyState, 1, "Live observations still subscribed");
  flow.unwatch("spot", "live-trading/spot");
  assert.equal(ws.readyState, 3, "all owners stopped, close unused transport");
});

test("unknown subscriptions and bad packets never create an eligible continuous flow", t => {
  FakeSocket.sockets.length = 0;
  let now = BASE;
  const flow = new PoloqFlow({ now: () => now, WebSocketImpl: FakeSocket });
  t.after(() => flow.close());
  flow.watch("futures", ["BTCUSDT"]);
  const ws = FakeSocket.sockets.at(-1);
  ws.open();
  ws.emit("message", wireBatch(now, "BTCUSDT", "Buy", 80));
  assert.equal(flow.snapshot("futures", "BTCUSDT", now).ready, false);
  const request = ws.sent.find(msg => msg.op === "subscribe");
  ws.emit("message", { op: "subscribe", req_id: request.req_id, success: true });
  now += LOOKBACK;
  const corrupt = wireBatch(now, "BTCUSDT", "Buy", 40);
  corrupt.data[1].v = "Infinity";
  ws.emit("message", corrupt);
  assert.equal(flow.snapshot("futures", "BTCUSDT", now).ready, false);
});

test("research learns only from future quotes in stored 15m windows and stays available after restart", t => {
  const { create } = fixture(t);
  const book = create();
  const flow = { ready: true, imbalance: 0.6 };
  const week = 7 * 24 * 3_600_000;
  const dayMs = 24 * 3_600_000;
  for (let n = 0; n < 30; n++) {
    // Thirty separate Tuesdays in the same 12–18 UTC block, with the
    // scheduled observation hour rotating to avoid one-hour selection bias.
    const noon = Date.parse("2026-09-01T12:00:00Z") + n * week;
    const at = noon + (Math.floor(noon / dayMs) % 6) * 3_600_000;
    book.observe("spot", "BTCUSDT", flow, 100, 0.2, at);
    book.observe("spot", "BTCUSDT", { ready: false }, 101, 0.2, at + BAR);
  }
  const checkAt = Date.parse("2027-06-01T14:00:00Z");
  const grade = book.grade("spot", "BTCUSDT", "long", checkAt);
  assert.equal(grade.samples, 30);
  assert.equal(grade.ready, true);
  assert.ok(grade.edgeNetPct > 0);
  assert.ok(grade.evaluationTrades >= 12);
  assert.equal(book.grade("spot", "BTCUSDT", "short", checkAt).ready, false);
  assert.equal(book.summary("spot").settled, 30);
  book.close();
  const reloaded = create();
  assert.equal(reloaded.grade("spot", "BTCUSDT", "long", checkAt).ready, true);
});
test("Poloq engine remains not-ready during cold-start and stores research without secrets", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloq-engine-"));
  const engine = new PoloqEngine(root, { now: () => BASE, WebSocketImpl: FakeSocket });
  t.after(() => { engine.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const result = engine.evaluate("spot", "BTCUSDT", "long", 100, 0.2, BASE);
  assert.equal(result.ready, false);
  assert.equal(result.strategy, "poloq");
  assert.equal(result.flow.buyUsdt, null);
  assert.match(result.reason, /zbieranie/i);
  assert.equal(engine.summary("spot").settled, 0);
});

test("an expensive Futures candidate never disables research for the other pairs", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloq-expensive-candidate-"));
  const engine = new PoloqEngine(root, { now: () => BASE, WebSocketImpl: null });
  t.after(() => { engine.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const expensive = engine.evaluate("futures", "BTCUSDT", "long", 100, 5.1, BASE);
  assert.equal(expensive.ready, false);
  assert.match(expensive.reason, /koszt/i);
  assert.equal(engine.storageFailed, false);
  const following = engine.evaluate("futures", "ETHUSDT", "long", 100, .2, BASE);
  assert.match(following.reason, /zbieranie/i);
  assert.equal(engine.storageFailed, false);
});

test("a temporary research storage failure is diagnosed, then recovered from the durable database", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloq-retry-"));
  let now = BASE;
  const events = [];
  const engine = new PoloqEngine(root, { now: () => now, WebSocketImpl: null, log: (type, details) => events.push({ type, details }) });
  t.after(() => { engine.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const original = engine.research;
  t.mock.method(original, "observe", () => { throw Object.assign(new Error("private path"), { code: "STORE_INVALID" }); });
  assert.equal(engine.evaluate("spot", "BTCUSDT", "long", 100, .2, now).ready, false);
  assert.equal(engine.storageFailed, true);
  assert.equal(events[0].details.operation, "poloq-orderflow-save");
  assert.equal(events[0].details.errorCode, "STORE_INVALID");
  assert.doesNotMatch(JSON.stringify(events), /private path/);
  now += 1_000;
  engine.evaluate("spot", "BTCUSDT", "long", 100, .2, now);
  assert.equal(engine.research, original);
  now += 60_000;
  engine.evaluate("spot", "BTCUSDT", "long", 100, .2, now);
  assert.notEqual(engine.research, original);
  assert.equal(engine.storageFailed, false);
  assert.equal(events.at(-1).details.status, "ready");
});

test("failed research commits do not alter already stored samples", t => {
  const { create } = fixture(t);
  const book = create();
  const at = Date.parse("2026-09-01T12:00:00Z");
  const scheduled = at + Math.floor(at / 86_400_000) % 6 * 3_600_000;
  book.observe("spot", "BTCUSDT", { ready: true, imbalance: .6 }, 100, .2, scheduled);
  assert.equal(book.state.rows[0].netPct, null);
  t.mock.method(book.store, "save", () => { throw Object.assign(new Error(), { code: "STORE_INVALID" }); });
  assert.throws(() => book.observe("spot", "BTCUSDT", { ready: false }, 101, .2, scheduled + BAR), { code: "STORE_INVALID" });
  assert.equal(book.state.rows[0].netPct, null);
});

function market(marketTime, pair, isFuture) {
  return { time: marketTime, tickers: new Map([[pair, {
    symbol: pair, bid: 99.99, ask: 100.01, price: 100, turnover: 20_000_000,
    ...(isFuture ? { mark: 100, fundingRate: 0.0001, nextFundingAt: marketTime + 3_600_000 } : {})
  }]]) };
}
const goodFlow = {
  watch() {},
  isFresh() { return true; },
  evaluate(market, symbol, side, mid, costPct, time) {
    return { strategy: "poloq", ready: true, grossPct: 1.0, netPct: 1 - costPct,
      validationTrades: 35, validationNetPct: 0.4,
      flow: { buyUsdt: 30000, sellUsdt: 10000, imbalance: .5, trades: 120, time },
      reason: "Poloq verified on prior observations." };
  }
};
test("Spot Poloq-only scanner uses NO candles and preserves news/spread filters", async () => {
  let candles = 0;
  const marketTime = Date.parse("2026-12-01T14:07:00Z");
  const bybit = {
    spotInstruments: async () => ({ time: marketTime, instruments: [{ symbol: "ETHUSDT", base: "ETH", quote: "USDT" }] }),
    spotNews: async () => ({ time: marketTime, news: [] }),
    spotCandles: async () => { candles++; throw new Error("no OHLC required"); }
  };
  const quotes = market(marketTime, "ETHUSDT", false);
  const params = [bybit, quotes, new AbortController().signal, () => marketTime,
    undefined, { minTurnover: 1_000_000, maxSpreadPct: .2, analysisSize: 1 },
    undefined, ["poloq"], goodFlow];
  const result = await spotScan(...params);
  assert.equal(candles, 0);
  assert.equal(result.candidates[0].strategy, "poloq");
  assert.equal(result.candidates[0].eligible, true);
  assert.equal(result.candidates[0].flow.buyUsdt, 30000);
  assert.equal(rankSpot(result, quotes, marketTime, undefined, goodFlow)[0].eligible, true);
  assert.equal(rankSpot(result, quotes, marketTime)[0].eligible, false, "missing live flow is never trusted");
  params[8] = { watch() {}, evaluate: () => ({ strategy: "poloq", ready: false,
    netPct: null, grossPct: 0, validationTrades: 0, validationNetPct: null,
    reason: "Brak zebranych danych." }) };
  assert.equal((await spotScan(...params)).candidates[0].eligible, false);
});
test("Futures Poloq-only scanner supports Short with no candle reads", async () => {
  let candles = 0;
  const marketTime = Date.parse("2026-12-01T14:07:00Z");
  const bybit = {
    linearInstruments: async () => ({ time: marketTime, instruments: [{
      symbol: "ETHUSDT", base: "ETH", quote: "USDT", settle: "USDT",
      qtyStep: .01, minOrderQty: .01, minNotional: 5, tickSize: .01, fundingIntervalMinutes: 480
    }] }),
    spotNews: async () => ({ time: marketTime, news: [] }),
    linearCandles: async () => { candles++; throw new Error("no candles"); }
  };
  const quotes = market(marketTime, "ETHUSDT", true);
  const sell = { ...goodFlow, evaluate(market, symbol, side, mid, costPct, time) {
    return { strategy: "poloq", ready: side === "short", grossPct: side === "short" ? 1 : 0,
      netPct: side === "short" ? 1 - costPct : null,
      validationTrades: 35, validationNetPct: .4, reason: "Historical flow verified.",
      flow: { buyUsdt: 10000, sellUsdt: 30000, imbalance: -.5, trades: 120, time } };
  } };
  const result = await futuresScan(bybit, quotes, new AbortController().signal, () => marketTime,
    undefined, { minTurnover: 1_000_000, maxSpreadPct: .2, analysisSize: 1 },
    undefined, ["poloq"], sell);
  assert.equal(candles, 0);
  assert.equal(result.candidates.find(c => c.side === "short").eligible, true);
  assert.equal(rankFuture(result, quotes, marketTime, undefined, sell).find(c => c.side === "short").eligible, true);
  assert.equal(rankFuture(result, quotes, marketTime).find(c => c.side === "short").eligible, false);
});

test("Futures rejects an excessive funding cost without losing other candidates in the same scan", async () => {
  const marketTime = Date.parse("2026-12-01T14:07:00Z");
  const bybit = {
    linearInstruments: async () => ({ time: marketTime, instruments: ["BTC","ETH"].map(base => ({
      symbol: base+"USDT", base, quote: "USDT", settle: "USDT",
      qtyStep: .01, minOrderQty: .01, minNotional: 5, tickSize: .01, fundingIntervalMinutes: 480
    })) }),
    spotNews: async () => ({ time: marketTime, news: [] })
  };
  const quotes = market(marketTime, "BTCUSDT", true);
  quotes.tickers.get("BTCUSDT").fundingRate = 1;
  quotes.tickers.set("ETHUSDT", market(marketTime,"ETHUSDT",true).tickers.get("ETHUSDT"));
  const result = await futuresScan(bybit, quotes, new AbortController().signal, () => marketTime,
    undefined, { minTurnover: 1_000_000, maxSpreadPct: .2, analysisSize: 2 },
    undefined, ["poloq"], goodFlow);
  const ranked = rankFuture(result,quotes,marketTime,undefined,goodFlow);
  assert.equal(ranked.filter(c => c.symbol==="BTCUSDT").length,2);
  assert.ok(ranked.filter(c => c.symbol==="BTCUSDT").every(c => !c.eligible && /finansowania/.test(c.reason)));
  assert.ok(ranked.some(c => c.symbol==="ETHUSDT" && c.eligible));
});
