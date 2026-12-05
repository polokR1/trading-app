"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { BybitClient } = require("../backend/bybit");

const BAR = 900_000;
const OPEN = 1_795_126_500_000;
const NOW = OPEN + 600_000;
const DAY = 86_400_000;
const invalid = { code: "BYBIT_INVALID_RESPONSE" };
const validation = { code: "VALIDATION_ERROR" };
const tick = (symbol = "BTCUSDT", patch = {}) => ({ symbol, lastPrice: "100", bid1Price: "99", ask1Price: "101",
  markPrice: "100.5", turnover24h: "3000000", fundingRate: "-0.0001", nextFundingTime: String(NOW + 3_600_000), ...patch });
const instrument = (symbol = "BTCUSDT", patch = {}) => ({ symbol, baseCoin: symbol.slice(0, -4), quoteCoin: "USDT", settleCoin: "USDT",
  status: "Trading", contractType: "LinearPerpetual", symbolType: "", fundingInterval: 480, priceFilter: { tickSize: "0.1" },
  lotSizeFilter: { minOrderQty: "0.001", qtyStep: "0.001", minNotionalValue: "5" }, ...patch });
const candle = (time, patch = []) => [String(time), "100", "102", "99", "101", "20", "2000", ...patch];
const event = (time, rate = "0.0001", symbol = "BTCUSDT") => ({ symbol, fundingRate: rate, fundingRateTimestamp: String(time) });
const result = list => ({ category: "linear", list });
function clientFor(respond, calls = []) {
  return new BybitClient({ now: () => NOW, fetch: async (input, request) => {
    const url = new URL(input);
    calls.push(url);
    assert.equal(url.origin, "https://api.bybit.com");
    assert.equal(request.method, "GET");
    assert.equal(request.redirect, "error");
    assert.equal(request.credentials, "omit");
    assert.equal(request.body, undefined);
    assert.deepEqual([...new Headers(request.headers).keys()], ["accept"]);
    const response = typeof respond === "function" ? respond(url, calls.length) : respond;
    return Response.json({ retCode: 0, time: NOW, ...response });
  } });
}

test("linear tickers expose finite public perpetual quotes and signed fractional funding only", async () => {
  const calls = [];
  const client = clientFor({ result: result([
    tick(), tick("ETHUSDT", { fundingRate: "0.0002" }), tick("BTCUSDT-27MAR27"), tick("ETHUSDC"),
    tick("SOLUSDT"), tick("SOLUSDT")
  ]) }, calls);
  assert.deepEqual(await client.linearTickers({ key: "never-send", secret: "never-send", host: "https://invalid.test" }), {
    time: NOW, tickers: [
      { symbol: "BTCUSDT", price: 100, bid: 99, ask: 101, mark: 100.5, turnover: 3000000, fundingRate: -0.0001, nextFundingAt: NOW + 3_600_000 },
      { symbol: "ETHUSDT", price: 100, bid: 99, ask: 101, mark: 100.5, turnover: 3000000, fundingRate: 0.0002, nextFundingAt: NOW + 3_600_000 }
    ]
  });
  assert.equal(calls[0].pathname + calls[0].search, "/v5/market/tickers?category=linear");
});

test("linear tickers drop unusable quotes instead of manufacturing missing prices or funding", async () => {
  for (const patch of [
    { fundingRate: undefined }, { fundingRate: "NaN" }, { fundingRate: "1e-4" }, { markPrice: "Infinity" },
    { markPrice: undefined }, { lastPrice: "0" }, { bid1Price: "102" }, { ask1Price: "-1" },
    { nextFundingTime: undefined }, { nextFundingTime: String(NOW - 1) }, { nextFundingTime: String(NOW + DAY + 1) }
  ]) {
    assert.deepEqual((await clientFor({ result: result([tick("BTCUSDT", patch)]) }).linearTickers()).tickers, []);
  }
});

test("optional public Open Interest is included only when finite and nonnegative", async () => {
  const client = clientFor({ result: result([tick("BTCUSDT", { openInterest: "123.4", openInterestValue: "567.8" }),
    tick("ETHUSDT", { openInterest: "NaN", openInterestValue: "-1" })]) });
  const [btc, eth] = (await client.linearTickers()).tickers;
  assert.equal(btc.openInterest, 123.4);
  assert.equal(btc.openInterestValue, 567.8);
  assert.equal(Object.hasOwn(eth, "openInterest"), false);
  assert.equal(Object.hasOwn(eth, "openInterestValue"), false);
});

test("linear feeds reject stale or future exchange envelopes", async () => {
  for (const time of [NOW - 60_001, NOW + 2001, "1795127100000", 0]) {
    await assert.rejects(clientFor({ time, result: result([tick()]) }).linearTickers(), invalid);
  }
  await assert.rejects(clientFor({ result: { category: "spot", list: [] } }).linearTickers(), invalid);
});

test("linear instruments traverse encoded cursors and retain only Trading USDT perpetual contracts", async () => {
  const calls = [];
  const client = clientFor((url, page) => ({ time: NOW - page, result: {
    category: "linear", nextPageCursor: page === 1 ? "next=&symbol=EVIL" : "",
    list: page === 1 ? [instrument(), instrument("ETHUSDC", { quoteCoin: "USDC", settleCoin: "USDC" }),
      instrument("BTCUSDT-27MAR27", { contractType: "LinearFutures" }), instrument("SOLUSDT", { status: "PreLaunch" })]
      : [instrument("ETHUSDT")]
  } }), calls);
  assert.deepEqual(await client.linearInstruments(), { time: NOW - 2, instruments: [
    { symbol: "BTCUSDT", base: "BTC", quote: "USDT", settle: "USDT", fundingIntervalMinutes: 480,
      tickSize: 0.1, minOrderQty: 0.001, qtyStep: 0.001, minNotional: 5 },
    { symbol: "ETHUSDT", base: "ETH", quote: "USDT", settle: "USDT", fundingIntervalMinutes: 480,
      tickSize: 0.1, minOrderQty: 0.001, qtyStep: 0.001, minNotional: 5 }
  ] });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].searchParams.get("cursor"), "next=&symbol=EVIL");
  assert.equal(calls[1].searchParams.has("symbol"), false);
  assert.equal(calls[0].searchParams.get("limit"), "200");
});

test("risk calculator reads only public instrument and selects the applicable risk tier", async () => {
  const calls = [];
  const client = clientFor(url => url.pathname.endsWith("instruments-info")
    ? { result: result([instrument("BTCUSDT", { leverageFilter: { minLeverage: "1", maxLeverage: "100", leverageStep: "0.1" } })]) }
    : { result: { ...result([
      { symbol: "BTCUSDT", riskLimitValue: "10000", maintenanceMargin: .005, initialMargin: .02, maxLeverage: "50", isLowestRisk: 1, mmDeduction: "" },
      { symbol: "BTCUSDT", riskLimitValue: "50000", maintenanceMargin: .01, initialMargin: .05, maxLeverage: "20", mmDeduction: "50" }
    ]), nextPageCursor: "" } }, calls);
  const spec = await client.linearRiskSpec("BTCUSDT", 20000);
  assert.equal(spec.maxLeverage, 20); assert.equal(spec.instrumentMaxLeverage, 100);
  assert.equal(spec.maintenanceMarginPct, 1); assert.equal(spec.riskLimitValue, 50000);
  assert.deepEqual(calls.map(u => u.pathname), ["/v5/market/instruments-info", "/v5/market/risk-limit"]);
  await assert.rejects(client.linearRiskSpec("BTCUSDT", 60000), validation);
  await assert.rejects(client.linearRiskSpec("foo", 1000), validation);
});
test("public orderbook validates fresh ordered top levels and computes spread/depth imbalance", async () => {
  const book = { s: "BTCUSDT", ts: NOW - 1, b: [["100", "2"], ["99", "1"]], a: [["101", "1"], ["102", "1"]] };
  const q = await clientFor({ result: book }).publicOrderbook("futures", "BTCUSDT");
  assert.equal(q.bid, 100); assert.equal(q.ask, 101); assert.equal(q.bidTopUsdt, 200);
  assert.ok(q.imbalance > 0 && q.spreadPct > 0);
  await assert.rejects(clientFor({ result: { ...book, ts: NOW - 10001 } }).publicOrderbook("spot", "BTCUSDT"), invalid);
  await assert.rejects(clientFor({ result: { ...book, b: [["100", "1"], ["102", "1"]] } }).publicOrderbook("spot", "BTCUSDT"), invalid);
});

test("Futures entry catalog excludes TradFi and unknown types while existing positions retain their quotes", async () => {
  const client = clientFor(url => url.pathname.endsWith("/tickers")
    ? { result: result([tick(), tick("SOXLUSDT")]) }
    : { result: { ...result([
      instrument(),
      instrument("1000TAGUSDT", { symbolType: "innovation" }),
      instrument("SOXLUSDT", { symbolType: "ETF" }),
      instrument("NVDAUSDT", { symbolType: "stock" }),
      instrument("XAUUSDT", { symbolType: "commodity" }),
      instrument("EURUSDUSDT", { symbolType: "forex" }),
      instrument("NEWUSDT", { symbolType: "new-type" }),
      instrument("UNCLASSIFIEDUSDT", { symbolType: undefined })
    ]), nextPageCursor: "" } });
  const { instruments } = await client.linearInstruments();
  assert.deepEqual(instruments.map(item => item.symbol), ["BTCUSDT", "1000TAGUSDT"]);
  const { tickers } = await client.linearTickers();
  assert.deepEqual(tickers.map(item => item.symbol), ["BTCUSDT", "SOXLUSDT"]);
});

test("linear catalog fails closed on repeated cursors or bounded catalog exhaustion", async () => {
  for (const repeated of [true, false]) {
    const calls = [];
    const client = clientFor((url, page) => ({ result: { category: "linear", list: [], nextPageCursor: repeated ? "again" : String(page) } }), calls);
    await assert.rejects(client.linearInstruments(), invalid);
    assert.equal(calls.length, repeated ? 2 : 20);
  }
});

test("linear catalog rejects ambiguous or incomplete eligible instrument rules", async () => {
  for (const list of [
    [instrument(), instrument()], [instrument("BTCUSDT", { fundingInterval: "480" })],
    [instrument("BTCUSDT", { fundingInterval: 0 })], [instrument("BTCUSDT", { priceFilter: {} })],
    [instrument("BTCUSDT", { lotSizeFilter: { minOrderQty: "0", qtyStep: "0.001", minNotionalValue: "5" } })],
    [instrument("BTCUSDT", { baseCoin: "ETH" })],
    [instrument("BTCUSDT", { lotSizeFilter: { minOrderQty: "0.001", qtyStep: "0.001" } })]
  ]) {
    await assert.rejects(clientFor({ result: { ...result(list), nextPageCursor: "" } }).linearInstruments(), invalid);
  }
  for (const nextPageCursor of [undefined, null, "a\n", "x".repeat(1025)]) {
    await assert.rejects(clientFor({ result: { ...result([]), nextPageCursor } }).linearInstruments(), invalid);
  }
});

test("linear candles use closed continuous 15m public data with the same shape as Spot", async () => {
  const calls = [];
  const client = clientFor({ result: { ...result([candle(OPEN), candle(OPEN - BAR), candle(OPEN - 2 * BAR)]), symbol: "BTCUSDT" } }, calls);
  assert.deepEqual(await client.linearCandles("BTCUSDT"), { time: NOW, candles: [
    { time: OPEN - 2 * BAR, open: 100, high: 102, low: 99, close: 101, turnover: 2000 },
    { time: OPEN - BAR, open: 100, high: 102, low: 99, close: 101, turnover: 2000 }
  ] });
  assert.equal(calls[0].pathname + calls[0].search, "/v5/market/kline?category=linear&symbol=BTCUSDT&interval=15&limit=400");
});

test("linear candles reject discontinuities and nonfinite or malformed OHLCV", async () => {
  for (const list of [
    [candle(OPEN - BAR), candle(OPEN - 3 * BAR)], [candle(OPEN - BAR), candle(OPEN - BAR)],
    [candle(OPEN + BAR)], [candle(OPEN - BAR + 1)],
    [[String(OPEN - BAR), "100", "102", "99", "101", "NaN", "2000"]],
    [[String(OPEN - BAR), "100", "102", "99", "101", "20", "Infinity"]],
    Array.from({ length: 401 }, (_, i) => candle(OPEN - i * BAR))
  ]) {
    await assert.rejects(clientFor({ result: { ...result(list), symbol: "BTCUSDT" } }).linearCandles("BTCUSDT"), invalid);
  }
});

test("funding history preserves actual positive and negative fractions, sorts and deduplicates", async () => {
  const calls = [];
  const client = clientFor({ result: result([
    event(NOW - 1000, "-0.0002"), event(NOW - 2000), event(NOW - 1000, "-0.0002")
  ]) }, calls);
  assert.deepEqual(await client.linearFundingHistory("BTCUSDT", { startTime: NOW - 3000, endTime: NOW }), {
    time: NOW, complete: true, events: [{ time: NOW - 2000, rate: 0.0001 }, { time: NOW - 1000, rate: -0.0002 }]
  });
  assert.equal(calls[0].pathname, "/v5/market/funding/history");
  assert.equal(calls[0].searchParams.get("category"), "linear");
  assert.equal(calls[0].searchParams.get("limit"), "200");
  assert.equal(calls[0].searchParams.get("startTime"), String(NOW - 3000));
  assert.equal(calls[0].searchParams.get("endTime"), String(NOW));
});

test("funding history declares saturation incomplete without silently treating truncation as zero funding", async () => {
  const history = await clientFor({ result: result(Array.from({ length: 200 }, (_, i) => event(NOW - i))) })
    .linearFundingHistory("BTCUSDT", { startTime: NOW - 1000, endTime: NOW });
  assert.equal(history.complete, false);
  assert.equal(history.events.length, 200);
});

test("funding history rejects wrong symbols, events outside its range, conflicting duplicates and missing rates", async () => {
  for (const list of [
    [event(NOW - 1000, "0.001", "ETHUSDT")], [event(NOW + 1)], [event(NOW - 3001)],
    [event(NOW - 1000), event(NOW - 1000, "-0.001")], [event(NOW - 1000, "")],
    [event(NOW - 1000, "Infinity")], [{ symbol: "BTCUSDT", fundingRateTimestamp: String(NOW) }]
  ]) {
    await assert.rejects(clientFor({ result: result(list) }).linearFundingHistory("BTCUSDT", { startTime: NOW - 3000, endTime: NOW }), invalid);
  }
});

test("linear methods reject injected symbols, unbounded windows and pre-aborted requests before I/O", async () => {
  let count = 0;
  const client = new BybitClient({ now: () => NOW, fetch: async () => { count++; } });
  for (const symbol of ["BTCUSDT-27MAR27", "BTCUSDT&category=spot", "BTCUSDC", "btcusdt", null]) {
    await assert.rejects(client.linearCandles(symbol), validation);
    await assert.rejects(client.linearFundingHistory(symbol, { startTime: NOW - 1000, endTime: NOW }), validation);
  }
  for (const window of [{}, { startTime: NOW, endTime: NOW - 1 }, { startTime: NOW - 7 * DAY - 1, endTime: NOW },
    { startTime: String(NOW - 1000), endTime: NOW }, { startTime: NOW - 1000, endTime: NOW + 2001 }]) {
    await assert.rejects(client.linearFundingHistory("BTCUSDT", window), validation);
  }
  await assert.rejects(client.linearTickers({ signal: AbortSignal.abort() }), { code: "BYBIT_UNAVAILABLE" });
  assert.equal(count, 0);
});
