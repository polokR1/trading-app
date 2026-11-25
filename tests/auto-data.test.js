"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { BybitClient } = require("../backend/bybit");

const CANDLE_MS = 15 * 60 * 1000;
const OPEN_TIME = 1_795_126_500_000;
const SERVER_TIME = OPEN_TIME + 10 * 60_000;

function publicClient(result, check = () => {}) {
  return new BybitClient({ fetch: async (input, request) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api.bybit.com");
    assert.equal(request.method, "GET");
    assert.equal(request.redirect, "error");
    assert.equal(request.credentials, "omit");
    assert.equal(request.body, undefined);
    assert.deepEqual([...new Headers(request.headers).keys()], ["accept"]);
    check(url, request);
    return Response.json({ retCode: 0, time: SERVER_TIME, result });
  } });
}

function ticker(symbol, overrides = {}) {
  return { symbol, bid1Price: "100", ask1Price: "101", lastPrice: "101", turnover24h: "3020000.50", ...overrides };
}

test("Auto Paper obtains usable unsigned USDT Spot quotes in one request", async () => {
  const client = publicClient({ category: "spot", list: [
    ticker("BTCUSDT"),
    ticker("ETHUSD"),
    ticker("SOLUSDT", { bid1Price: "0" }),
    ticker("HYPEUSDT", { bid1Price: "102" }),
    ticker("DOGEUSDT", { lastPrice: "1e-4" }),
    ticker("XRPUSDT"), ticker("XRPUSDT", { ask1Price: "98" }),
    ticker("PEPEUSDT", { bid1Price: "0.00000321", ask1Price: "0.00000322", lastPrice: "0.00000322" })
  ] }, url => assert.equal(url.pathname + url.search, "/v5/market/tickers?category=spot"));
  assert.deepEqual(await client.spotTickers(), { time: SERVER_TIME, tickers: [
    { symbol: "BTCUSDT", bid: 100, ask: 101, price: 101, turnover: 3020000.5 },
    { symbol: "PEPEUSDT", bid: 0.00000321, ask: 0.00000322, price: 0.00000322, turnover: 3020000.5 }
  ] });
});

test("Auto Paper discovers active crypto pairs and excludes tokenized stocks from the Spot catalog", async () => {
  const client = publicClient({ category: "spot", list: [
    { symbol: "BTCUSDT", baseCoin: "BTC", quoteCoin: "USDT", status: "Trading", symbolType: "" },
    { symbol: "ETHUSDC", baseCoin: "ETH", quoteCoin: "USDC", status: "Trading", symbolType: "" },
    { symbol: "SOLUSDT", baseCoin: "SOL", quoteCoin: "USDT", status: "PreLaunch", symbolType: "" },
    { symbol: "XRPUSDT", baseCoin: "DOGE", quoteCoin: "USDT", status: "Trading", symbolType: "" },
    { symbol: "MCRTUSDT", baseCoin: "MCRT", quoteCoin: "USDT", status: "Trading", symbolType: "adventure" },
    { symbol: "NVDAXUSDT", baseCoin: "NVDAX", quoteCoin: "USDT", status: "Trading", symbolType: "xstocks" },
    { symbol: "TSAUSDT", baseCoin: "TSA", quoteCoin: "USDT", status: "Trading", symbolType: "mstocks" },
    { symbol: "NEWUSDT", baseCoin: "NEW", quoteCoin: "USDT", status: "Trading", symbolType: "new-type" },
    { symbol: "UNCLASSIFIEDUSDT", baseCoin: "UNCLASSIFIED", quoteCoin: "USDT", status: "Trading" }
  ] }, url => assert.equal(url.pathname + url.search, "/v5/market/instruments-info?category=spot"));
  assert.deepEqual(await client.spotInstruments(), { time: SERVER_TIME, instruments: [
    { symbol: "BTCUSDT", base: "BTC", quote: "USDT" },
    { symbol: "MCRTUSDT", base: "MCRT", quote: "USDT" }
  ] });
});

function candle(time, ...rest) {
  return [String(time), ...(rest.length ? rest : ["100", "102", "99", "101", "20", "2000"])];
}

test("Auto Paper orders completed 15-minute candles chronologically and drops the unfinished candle", async () => {
  const result = { category: "spot", symbol: "BTCUSDT", list: [
    candle(OPEN_TIME, "100", "102", "90", "91", "30", "3000"),
    candle(OPEN_TIME - CANDLE_MS, "98", "103", "95", "100", "40", "4000"),
    candle(OPEN_TIME - 2 * CANDLE_MS)
  ] };
  const client = publicClient(result, url => assert.equal(url.pathname + url.search,
    "/v5/market/kline?category=spot&symbol=BTCUSDT&interval=15&limit=400"));
  assert.deepEqual(await client.spotCandles("BTCUSDT"), { time: SERVER_TIME, candles: [
    { time: OPEN_TIME - 2 * CANDLE_MS, open: 100, high: 102, low: 99, close: 101, turnover: 2000 },
    { time: OPEN_TIME - CANDLE_MS, open: 98, high: 103, low: 95, close: 100, turnover: 4000 }
  ] });
});

test("ambiguous candles and malformed Spot envelopes cannot supply model input", async () => {
  const closed = OPEN_TIME - CANDLE_MS;
  for (const result of [
    { category: "linear", symbol: "BTCUSDT", list: [candle(closed)] },
    { category: "spot", symbol: "ETHUSDT", list: [candle(closed)] },
    { category: "spot", symbol: "BTCUSDT", list: [candle(closed), candle(closed)] },
    { category: "spot", symbol: "BTCUSDT", list: [candle(closed + 1)] },
    { category: "spot", symbol: "BTCUSDT", list: [candle(closed, "100", "99", "95", "100", "40", "4000")] }
  ]) {
    await assert.rejects(publicClient(result).spotCandles("BTCUSDT"), { code: "BYBIT_INVALID_RESPONSE" });
  }
  const client = publicClient({ category: "linear", list: [] });
  await assert.rejects(client.spotTickers(), { code: "BYBIT_INVALID_RESPONSE" });
  await assert.rejects(publicClient({ category: "spot", nextPageCursor: "unknown", list: [] }).spotInstruments(),
    { code: "BYBIT_INVALID_RESPONSE" });
});

test("invalid symbols and aborted feeds do not start an outbound request", async () => {
  let requests = 0;
  const client = new BybitClient({ fetch: async () => { requests++; } });
  for (const symbol of ["", "ETHUSDC", "btcusdt", "BTCUSDT&limit=1000", null]) {
    await assert.rejects(client.spotCandles(symbol), { code: "VALIDATION_ERROR" });
  }
  await assert.rejects(client.spotTickers({ signal: AbortSignal.abort() }), { code: "BYBIT_UNAVAILABLE" });
  assert.equal(requests, 0);
});

test("Auto Paper receives published plain Bybit headlines and structured news types, with no URLs or HTML", async () => {
  const announcement = (patch = {}) => ({
    title: "Bybit &amp; <b>Token</b>\r\n maintenance\u200f",
    type: { key: "maintenance_updates", title: "Maintenance Updates" },
    tags: ["Upgrades", "Spot", "Spot", { tag: "broken" }],
    url: "https://example.invalid/news",
    description: "<div>Body excluded</div>",
    publishTime: SERVER_TIME - 5000,
    dateTimestamp: SERVER_TIME + CANDLE_MS,
    ...patch
  });
  const client = publicClient({ total: 3, list: [
    announcement({ title: "Earlier", type: { key: "", title: "" }, publishTime: SERVER_TIME - 40_000 }),
    announcement(),
    announcement({ title: "Future", publishTime: SERVER_TIME + 50 })
  ] }, url => assert.equal(url.pathname + url.search, "/v5/announcements/index?locale=en-US&limit=20"));
  assert.deepEqual(await client.spotNews(), { time: SERVER_TIME, news: [
    { source: "Bybit", title: "Bybit & Token maintenance", time: SERVER_TIME - 5000, type: "maintenance_updates",
      tags: ["Upgrades", "Spot"] },
    { source: "Bybit", title: "Earlier", time: SERVER_TIME - 40_000, type: "", tags: ["Upgrades", "Spot"] }
  ] });
});
