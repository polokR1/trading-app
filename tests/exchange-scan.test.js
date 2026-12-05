"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { BybitClient } = require("../backend/bybit");
const { ExchangeScanner } = require("../backend/exchange-scan");
const { PoloqEngine, LOOKBACK } = require("../backend/poloq-flow");

const BAR = 900_000;
const NOW = Date.parse("2026-11-24T10:07:00Z");
const TICKERS = "/v5/market/tickers";
const INSTRUMENTS = "/v5/market/instruments-info";
const KLINE = "/v5/market/kline";
const NEWS = "/v5/announcements/index";
const ASSETS = [
  { symbol: "AAAUSDT", movement: 1.003, turnover: 30_000_000 },
  { symbol: "BBBUSDT", movement: 1.006, turnover: 20_000_000 },
  { symbol: "CCCUSDT", movement: 0.994, turnover: 10_000_000 }
];

function candles(time, movement) {
  const forming = Math.floor(time / BAR) * BAR;
  return Array.from({ length: 360 }, (_, index) => {
    const close = 100 / movement ** index;
    const open = close / movement;
    return [String(forming - (index + 1) * BAR), open.toFixed(12), Math.max(open, close).toFixed(12),
      Math.min(open, close).toFixed(12), close.toFixed(12), "10000", "1000000"];
  });
}

function fixture({ market = "spot", assets = ASSETS, analysisSize = 8, now = NOW,
  environment, selection, poloqFlow, allowLivePoloq } = {}) {
  const category = market === "spot" ? "spot" : "linear";
  const requests = [];
  const state = { time: now, quotes: {}, news: [], beforeCandles: () => {}, failure: null };
  const bybit = new BybitClient({ now: () => state.time, fetch: async (input, request) => {
    const url = new URL(input);
    const path = url.pathname;
    const symbol = url.searchParams.get("symbol");
    requests.push({ path, symbol });
    assert.equal(url.origin, "https://api.bybit.com");
    assert.equal(request.method, "GET");
    assert.equal(request.credentials, "omit");
    assert.equal(request.body, undefined);
    assert.deepEqual([...new Headers(request.headers).keys()], ["accept"]);
    if (path !== NEWS) assert.equal(url.searchParams.get("category"), category);

    const time = state.time;
    if (state.failure?.(path, symbol)) {
      return Response.json({ retCode: 10000, retMsg: "PRIVATE upstream detail" });
    }
    let list;
    if (path === TICKERS) {
      list = assets.map(asset => ({ symbol: asset.symbol, bid1Price: "99.99", ask1Price: "100.01", lastPrice: "100",
        markPrice: "100", fundingRate: "0.0001", nextFundingTime: String(time + 3_600_000),
        turnover24h: String(asset.turnover), ...state.quotes[asset.symbol] }));
    } else if (path === INSTRUMENTS) {
      list = assets.map(asset => ({ symbol: asset.symbol, baseCoin: asset.symbol.slice(0, -4), quoteCoin: "USDT",
        settleCoin: "USDT", status: "Trading", symbolType: "", fundingInterval: 480, priceFilter: { tickSize: "0.01" },
        lotSizeFilter: { minOrderQty: "0.001", qtyStep: "0.001", minNotionalValue: "5" },
        contractType: asset.contractType ?? "LinearPerpetual" }));
    } else if (path === KLINE) {
      assert.equal(url.searchParams.get("interval"), "15");
      await state.beforeCandles(symbol);
      list = candles(time, assets.find(item => item.symbol === symbol).movement);
    } else {
      assert.equal(path, NEWS);
      list = state.news;
    }
    return Response.json({ retCode: 0, time, result: { category, list, symbol, nextPageCursor: "" } });
  } });
  return { scanner: new ExchangeScanner({ environment, market, bybit: () => bybit, now: () => state.time,
    scanSettings: () => ({ analysisSize, minTurnover: 1_000_000, maxSpreadPct: 0.2 }),
    strategySelection: () => selection, poloqFlow, allowLivePoloq }), state, requests };
}

test("Spot returns validated long candidates in net score order using only public reads", async () => {
  const thin = { symbol: "THINUSDT", movement: 1.006, turnover: 500_000 };
  const { scanner, requests } = fixture({ assets: [...ASSETS, thin] });
  const result = await scanner.scan();

  assert.equal(result.time, NOW);
  assert.equal(result.checked, 3);
  assert.equal(result.reason, null);
  assert.equal(result.reviewed.length, 3, "includes analyzed but rejected symbols");
  assert.ok(result.reviewed.some(item => item.symbol === "CCCUSDT" && !item.eligible && item.reason));
  assert.ok(result.reviewed.some(item => item.symbol === "BBBUSDT" && item.eligible && Number.isFinite(item.score)));
  assert.ok(result.reviewed.every(item => Object.keys(item).sort().join(",") ===
    ["symbol", "side", "score", "costPct", "eligible", "reason"].sort().join(",")));
  assert.deepEqual(result.candidates.map(({ score, ...details }) => details), [
    { symbol: "BBBUSDT", side: "long", costPct: 0.35, bid: 99.99, ask: 100.01 },
    { symbol: "AAAUSDT", side: "long", costPct: 0.35, bid: 99.99, ask: 100.01 }
  ]);
  assert.ok(Math.abs(result.candidates[0].score - (100 * 1.006 ** 4 * 0.9965 - 100)) < 1e-9);
  assert.deepEqual(requests.filter(request => request.path === KLINE).map(request => request.symbol),
    ["AAAUSDT", "BBBUSDT", "CCCUSDT"]);
});

test("Futures returns both directions for USDT perpetuals and charges the ranked funding and spread allowance", async () => {
  const delivery = { symbol: "DATEDUSDT", movement: 1.006, turnover: 40_000_000, contractType: "LinearFutures" };
  const { scanner } = fixture({ market: "futures", assets: [ASSETS[0], ASSETS[2], delivery] });
  const result = await scanner.scan();

  assert.equal(result.checked, 2);
  assert.equal(result.reviewed.length, 4, "Futures scans both long and short for each pair");
  assert.deepEqual(new Set(result.reviewed.map(item => item.side)), new Set(["long", "short"]));
  assert.deepEqual(result.candidates.map(({ score, ...details }) => details), [
    { symbol: "CCCUSDT", side: "short", costPct: 0.3, bid: 99.99, ask: 100.01 },
    { symbol: "AAAUSDT", side: "long", costPct: 0.3, bid: 99.99, ask: 100.01 }
  ]);
  assert.ok(Math.abs(result.candidates[0].score - (100 * (1 - 0.994 ** 4) - 0.3)) < 1e-9);
});

test("a current maintenance announcement excludes an otherwise eligible symbol", async () => {
  const { scanner, state } = fixture({ assets: [ASSETS[0]] });
  state.news = [{ title: "AAA maintenance", publishTime: NOW - 500, type: { key: "maintenance_updates" } }];

  const result = await scanner.scan();
  assert.deepEqual(result.candidates, []);
  assert.match(result.reason, /ostrzeżenie.*Bybit/i);
});

test("refreshes an expired quote and reranks on the new bid and ask", async () => {
  const { scanner, state } = fixture({ assets: ASSETS.slice(0, 2) });
  state.beforeCandles = () => {
    state.time = NOW + 16_000;
    state.quotes.AAAUSDT = { bid1Price: "100.09", ask1Price: "100.11" };
    state.quotes.BBBUSDT = { bid1Price: "100.69", ask1Price: "100.71" };
  };

  const result = await scanner.scan();
  assert.equal(result.time, NOW + 16_000);
  assert.deepEqual(result.candidates.map(({ score, ...details }) => details), [
    { symbol: "AAAUSDT", side: "long", costPct: 0.35, bid: 100.09, ask: 100.11 }
  ]);
  const expectedScore = 100 * ((100 * 1.003 ** 4) / 100.1) * 0.9965 - 100;
  assert.ok(Math.abs(result.candidates[0].score - expectedScore) < 1e-9);
});

test("a new closed candle invalidates the previous analysis even within the quote age limit", async () => {
  const boundary = Date.parse("2026-11-24T10:15:00Z");
  const { scanner, state } = fixture({ now: boundary - 500, assets: [ASSETS[0]] });
  state.beforeCandles = () => { state.time = boundary + 500; };

  const result = await scanner.scan();
  assert.equal(result.time, boundary + 500);
  assert.deepEqual(result.candidates, []);
  assert.match(result.reason, /aktualn.*analiz.*(?:świec|sygnałów rynkowych)/i);
});

test("a temporary candle read failure retries the same part of the rotation", async () => {
  const { scanner, state } = fixture({ analysisSize: 1 });
  assert.equal((await scanner.scan()).candidates[0].symbol, "AAAUSDT");

  state.failure = (path, symbol) => path === KLINE && symbol === "BBBUSDT";
  const failure = await scanner.scan();
  assert.deepEqual(failure.candidates, []);
  assert.match(failure.reason, /historii.*świec/i);
  assert.doesNotMatch(failure.reason, /PRIVATE/);

  state.failure = null;
  assert.equal((await scanner.scan()).candidates[0].symbol, "BBBUSDT");
});

test("missing announcements block trading and keep the pending symbols in the rotation", async () => {
  const { scanner, state } = fixture({ analysisSize: 1 });
  assert.equal((await scanner.scan()).candidates[0].symbol, "AAAUSDT");

  state.failure = path => path === NEWS;
  const failure = await scanner.scan();
  assert.deepEqual(failure.candidates, []);
  assert.match(failure.reason, /komunikatów Bybit/i);
  assert.doesNotMatch(failure.reason, /PRIVATE/);

  state.failure = null;
  assert.equal((await scanner.scan()).candidates[0].symbol, "BBBUSDT");
});

test("cancellation discards the result and preserves the next symbols", async () => {
  const { scanner, state } = fixture({ analysisSize: 1 });
  assert.equal((await scanner.scan()).candidates[0].symbol, "AAAUSDT");

  const controller = new AbortController();
  state.beforeCandles = () => { controller.abort(new Error("PRIVATE abort reason")); };
  const result = await scanner.scan({ signal: controller.signal });
  assert.equal(result.time, null);
  assert.deepEqual(result.candidates, []);
  assert.match(result.reason, /przerwane/i);
  assert.doesNotMatch(result.reason, /PRIVATE/);

  state.beforeCandles = () => {};
  assert.equal((await scanner.scan()).candidates[0].symbol, "BBBUSDT");
});


test("Poloq signals require session permission to become eligible in Live", async () => {
  const flow = { watch() {}, isFresh() { return true; }, evaluate(market, symbol, side, mid, costPct, time) {
    return { strategy: "poloq", ready: true, grossPct: 1,
      netPct: 1 - costPct, validationTrades: 40, validationNetPct: .5,
      reason: "Dodatnia historyczna próbka przepływu.",
      flow: { buyUsdt: 30000, sellUsdt: 10000, imbalance: .5, trades: 100, time } };
  } };
  const assets = [ASSETS[0]];
  const demo = fixture({ assets, environment: "demo-trading", selection: ["poloq"], poloqFlow: flow });
  let allowed = false;
  const live = fixture({ assets, environment: "live-trading", selection: ["poloq"], poloqFlow: flow,
    allowLivePoloq: () => allowed });
  const approved = await demo.scanner.scan();
  assert.equal(approved.candidates.length, 1);
  assert.equal(approved.candidates[0].strategy, "poloq");
  assert.equal(approved.reviewed[0].strategy, "poloq");
  const blocked = await live.scanner.scan();
  assert.equal(blocked.candidates.length, 0);
  assert.equal(blocked.reviewed[0].eligible, false);
  assert.equal(blocked.reviewed[0].strategy, "poloq");
  assert.match(blocked.reviewed[0].reason, /Live tylko do podglądu/);
  allowed = true;
  const armed = await live.scanner.scan();
  assert.equal(armed.candidates.length, 1);
  assert.equal(armed.candidates[0].strategy, "poloq");
});

test("mixed Live selection displays Poloq flow without displacing other strategies", async () => {
  const poloqFlow = { watch() {}, isFresh() { return true; }, evaluate(market, symbol, side, mid, costPct, time) {
    return { strategy: "poloq", ready: true, grossPct: 8, netPct: 8 - costPct,
      validationTrades: 40, validationNetPct: 4, reason: "Dodatnia historyczna próbka przepływu.",
      flow: { buyUsdt: 30000, sellUsdt: 10000, imbalance: .5, trades: 100, time } };
  } };
  for (const market of ["spot", "futures"]) {
    const options = { market, environment: "live-trading", assets: [ASSETS[0]] };
    const baseline = await fixture({ ...options, selection: ["model"] }).scanner.scan();
    assert.equal(baseline.candidates.length, 1, market);
    const mixed = await fixture({ ...options, selection: ["model", "poloq"], poloqFlow }).scanner.scan();
    assert.deepEqual(mixed.candidates, baseline.candidates, market);
    const review = mixed.reviewed.find(row => row.eligible);
    assert.equal(review.strategy, "model", market);
    assert.equal(review.flow.buyUsdt, 30000, market);
  }
});

test("one-letter OUSDT and normal pairs share a working Poloq scan for Live Spot and Futures", async t => {
  for (const market of ["spot", "futures"]) {
    const root = mkdtempSync(join(tmpdir(), "poloqp-short-symbol-scan-"));
    let socket, state;
    class Socket extends EventTarget {
      constructor() {
        super();
        this.readyState = 0;
        this.sent = [];
        socket = this;
      }
      send(body) { this.sent.push(JSON.parse(body)); }
      close() { this.readyState = 3; }
      message(body) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(body) })); }
    }
    const engine = new PoloqEngine(root, { now: () => state.time, WebSocketImpl: Socket,
      trainer: { grade: (_market, _symbol, side) => side === "long"
        ? { ready: true, edgeNetPct: .8, samples: 40, evaluationTrades: 20, evaluationNet: .8 } : null } });
    t.after(() => { engine.close(); rmSync(root, { recursive: true, force: true }); });
    const example = { symbol: "OUSDT", movement: 1.003, turnover: 45_000_000 };
    const f = fixture({ market, assets: [example, ASSETS[0]], environment: "live-trading",
      selection: ["poloq"], poloqFlow: engine, allowLivePoloq: () => true });
    state = f.state;
    const cold = await f.scanner.scan();
    assert.equal(cold.checked, 2, market);
    assert.deepEqual(cold.candidates, []);
    assert.equal(cold.errorCode, undefined);
    socket.readyState = 1;
    socket.dispatchEvent(new Event("open"));
    const subscription = socket.sent.find(message => message.op === "subscribe");
    assert.deepEqual(subscription.args, ["publicTrade.OUSDT", "publicTrade.AAAUSDT"]);
    socket.message({ op: "subscribe", req_id: subscription.req_id, success: true });
    state.time += LOOKBACK + 1000;
    for (const symbol of [example.symbol, ASSETS[0].symbol]) {
      socket.message({ topic: "publicTrade." + symbol, type: "snapshot", ts: state.time,
        data: Array.from({ length: 40 }, (_, index) => ({
          s: symbol, S: "Buy", T: state.time, p: "100", v: "15", i: symbol + "-" + index, BT: false
        })) });
    }
    const ready = await f.scanner.scan();
    assert.equal(ready.errorCode, undefined);
    assert.deepEqual(ready.candidates.map(candidate => candidate.symbol).sort(), ["AAAUSDT", "OUSDT"]);
    assert.ok(ready.candidates.every(candidate => candidate.strategy === "poloq" && candidate.side === "long"));
    assert.ok(ready.reviewed.filter(row => row.eligible).every(row => row.flow.buyUsdt === 60_000));
    assert.equal(f.requests.some(request => request.path === KLINE), false);
    assert.equal(engine.storageFailed, false);
  }
});
