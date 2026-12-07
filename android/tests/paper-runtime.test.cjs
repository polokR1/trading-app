"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { EventEmitter } = require("node:events");
const { createHmac } = require("node:crypto");
const { createPaperRuntime, publicMarketFetch, publicIntelligenceFetch, liveMarketFetch, demoMarketFetch } = require("../src/main/js/android-paper.cjs");
const { INTELLIGENCE_SOURCES, isIntelligenceUrl } = require("../../backend/market-intelligence");
const { Store } = require("../../backend/store");
const { initialState } = require("../../backend/exchange-state");
const { StrategyMemory } = require("../../backend/strategy-memory");
const { MODEL_VERSION } = require("../../backend/poloq-history");
const { figures, initialize, openPosition, validate } = require("../../backend/futures-portfolio");
const backend = join(__dirname, "../../backend");

test("Android activity reports confirmed Scalping Paper changes without accessing Bybit", t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-activity-"));
  const calls = [];
  const runtime = createPaperRuntime(root, { backend, fetch: async input => {
    calls.push(input);
    throw new Error("Snapshot should use local state");
  } });
  t.after(() => { runtime.close(); rmSync(root, { recursive: true, force: true }); });
  const getActivity = () => Object.fromEntries(runtime.activitySnapshot().rows.map(row => [row.id, row]));
  assert.equal(getActivity()["paper-scalp"].canStop, false);
  runtime.scalpConfigure({ enabled: true, market: "spot" });
  const rows = getActivity();
  assert.equal(rows["paper-scalp"].canStop, true);
  assert.equal(rows["paper-scalp"].group, "paper");
  assert.match(rows["paper-scalp"].message, /Symulacja Spot/);
  assert.equal(rows["demo-spot"].canStop, false);
  assert.equal(rows["live-spot"].canStop, false);
  assert.equal(rows["demo-manual"], undefined);
  runtime.scalpConfigure({ enabled: false });
  assert.equal(getActivity()["paper-scalp"].canStop, false);
  assert.deepEqual(calls, []);
});

test("Android restores legacy partial IOC orders and settles only the matching signed Demo or Live ticket", async t => {
  for (const [profile, market] of [["live", "spot"], ["demo", "futures"]]) {
    const root = mkdtempSync(join(tmpdir(), "poloqp-android-ioc-"));
    const book = "exchange-" + profile + "-" + market;
    const spot = market === "spot", side = spot ? "Buy" : "Sell", category = spot ? "spot" : "linear";
    const time = Date.now() - 1500, linkId = "px" + "1".repeat(32), orderId = "owned-id";
    const config = { orderLimit: 100, exposureLimit: 120, dailyLossLimit: 15, slippageBps: 10, stopLossPct: 2,
      trailActivationPct: 4, trailDistancePct: 1 };
    const store = new Store(root, book);
    try {
      store.save({ ...initialState(book), config, pending: { uid: "123", kind: "open", direction: spot ? "long" : "short",
        side, symbol: "ETHUSDT", base: "ETH", qty: "2", price: "25", qtyStep: "0.001", priceStep: "0.01", linkId, orderId,
        status: "PartiallyFilled", reason: "signal", balanceBefore: 0, fundingDue: spot ? null : time + 3600000, time, config } },
      0, { type: "exchange-open-order" });
    } finally { store.close(); }
    let remoteSide = spot ? "Sell" : "Buy";
    const calls = [];
    const runtime = createPaperRuntime(root, { backend, fetch: async (input, options) => {
      const url = new URL(input);
      calls.push([options.method, url.origin, url.pathname, new Headers(options.headers).has("x-bapi-sign")]);
      const response = result => Response.json({ retCode: 0, time: Date.now(), result });
      if (url.pathname === "/v5/market/time") return response({});
      if (url.pathname === "/v5/user/query-api") return response({ userID: "123", readOnly: 0,
        permissions: { Spot: ["SpotTrade"], ContractTrade: ["Order", "Position"] } });
      const row = { symbol: "ETHUSDT", orderId, orderLinkId: linkId, side: remoteSide, orderType: "Limit" };
      if (url.pathname === "/v5/order/realtime") return response({ category, list: [{ ...row, orderStatus: "Cancelled",
        qty: "2.00", price: "25.0", timeInForce: "IOC", positionIdx: 0, reduceOnly: false, isLeverage: "0",
        cumExecQty: "1", cumFeeDetail: { USDT: "0.01" }, createdTime: String(time) }], nextPageCursor: "" });
      if (url.pathname === "/v5/execution/list") return response({ category, nextPageCursor: "", list: [{ ...row, execType: "Trade",
        execId: "fill-1", execQty: "1", execPrice: "25", execFee: "0.01", feeCurrency: "USDT", seq: 3, execTime: String(time + 150) }] });
      assert.fail("Unexpected method or route");
    } });
    try {
      if (spot) runtime.setLiveCredentials("test-key", "test-secret");
      else runtime.setDemoCredentials("test-key", "test-secret", true);
      const snapshot = () => spot ? runtime.liveSnapshot(market) : runtime.demoScalpSnapshot(market);
      const refresh = async () => {
        if (spot) runtime.liveRefresh(market); else runtime.demoScalpRefresh(market);
        runtime.tick();
        for (let i = 0; i < 15; i++) await new Promise(resolve => setImmediate(resolve));
      };
      assert.equal(snapshot().pending.filledQty, null, "older partial records have no confirmed quantity yet");
      await refresh();
      assert.equal(snapshot().pending.linkId, linkId);
      assert.equal(snapshot().reasonCode, "order-mismatch");
      assert.equal(snapshot().position, null);
      assert.equal(calls.some(([, , path]) => path.endsWith("/execution/list")), false);
      remoteSide = side;
      await refresh();
      assert.equal(snapshot().pending, null);
      assert.equal(snapshot().orders[0].filledQty, 1);
      assert.equal(snapshot().orders[0].feeUsdt, 0.01);
      assert.equal(snapshot().position.side, spot ? "long" : "short");
      assert.equal(snapshot().running, false);
      assert.equal(snapshot().poloqArmed, false);
      assert.ok(calls.every(([method, origin, path, signed]) => method === "GET" &&
        signed === (path !== "/v5/market/time") && origin === (spot ? "https://api.bybit.com" : "https://api-demo.bybit.com")));
      assert.equal(calls.filter(([, , path]) => path === "/v5/market/time").length, 1);

      const id = profile + "-" + market;
      const activity = () => runtime.activitySnapshot().rows.find(row => row.id === id);
      assert.equal(activity().protecting, false);
      if (spot) {
        runtime.liveStart(market, true, false);
        runtime.liveStop(market);
      } else {
        runtime.demoStart(market, true);
        runtime.demoScalpStop(market);
      }
      assert.equal(activity().canStop, false);
      assert.equal(activity().protecting, true);
      assert.equal(activity().closing, false);
    } finally { runtime.close(); rmSync(root, { recursive: true, force: true }); }
  }
});

test("the Android feed accepts public Bybit GET endpoints and refuses private or mutating requests", async () => {
  const requests = [];
  const response = new Response("{}");
  const fetch = publicMarketFetch((url, options) => {
    requests.push({ url, options });
    return response;
  });
  const publicUrl = "https://api.bybit.com/v5/market/tickers?category=spot";
  assert.equal(await fetch(publicUrl, { method: "GET", headers: { Accept: "application/json" } }), response);
  assert.equal(requests[0].options.redirect, "error");
  assert.equal(requests[0].options.credentials, "omit");
  for (const route of ["/v5/market/risk-limit", "/v5/market/orderbook"]) {
    assert.equal(await fetch("https://api.bybit.com" + route, { method: "GET" }), response);
    await assert.rejects(() => fetch("https://api.bybit.com" + route, { method: "POST" }),
      { code: "ENVIRONMENT_BLOCKED" });
  }

  for (const [url, options] of [
    [publicUrl, { method: "POST" }],
    [publicUrl, { method: "GET", body: "{}" }],
    [publicUrl, { method: "GET", headers: { "X-BAPI-API-KEY": "test-key" } }],
    ["https://api.bybit.com/v5/order/create", { method: "GET" }],
    ["https://api-demo.bybit.com/v5/market/tickers", { method: "GET" }],
    ["https://example.com/v5/market/tickers", { method: "GET" }]
  ]) {
    await assert.rejects(() => fetch(url, options), { code: "ENVIRONMENT_BLOCKED" });
  }
  assert.equal(requests.length, 3);
});

test("Android Market Intelligence allows only exact public source URLs with read-only transport", async () => {
  const requests = [];
  const response = new Response("<rss/>");
  const transport = publicIntelligenceFetch((url, options) => {
    requests.push({ url, options });
    return response;
  }, isIntelligenceUrl);
  const allowed = INTELLIGENCE_SOURCES[0].url;
  assert.equal(await transport(allowed, { method: "GET", headers: { Accept: "application/rss+xml" } }), response);
  const request = requests[0];
  assert.equal(request.options.redirect, "error");
  assert.equal(request.options.credentials, "omit");
  const calendar = "https://www.federalreserve.gov/newsevents/2026-december.htm";
  assert.equal(await transport(calendar, { method: "GET" }), response);
  for (const [url, options] of [
    [allowed, { method: "POST" }],
    [allowed, { method: "GET", body: "{}" }],
    [allowed, { method: "GET", headers: { Authorization: "private" } }],
    [allowed, { method: "GET", headers: { Cookie: "private" } }],
    [allowed, { method: "GET", headers: { "X-BAPI-API-KEY": "private" } }],
    [allowed + "#section", { method: "GET" }],
    [allowed + (allowed.includes("?") ? "&" : "?") + "unexpected=true", { method: "GET" }],
    ["https://www.federalreserve.gov/newsevents/2026-notamonth.htm", { method: "GET" }],
    [calendar + "?unexpected=true", { method: "GET" }],
    ["https://api.bybit.com/v5/order/create", { method: "GET" }],
    ["https://example.com/rss.xml", { method: "GET" }]
  ]) await assert.rejects(() => transport(url, options), { code: "ENVIRONMENT_BLOCKED" });
  assert.equal(requests.length, 2);
});

test("Android Market Intelligence remains separate from trading and cannot auto-resume after runtime death", async t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-intelligence-"));
  const requests = [];
  let runtime = createPaperRuntime(root, { backend, fetch: async (url, options) => {
    requests.push({ url, options });
    return new Response("<?xml version=\"1.0\"?><rss version=\"2.0\"><channel><title>Fixture</title></channel></rss>");
  } });
  t.after(() => { runtime.close(); rmSync(root, { recursive: true, force: true }); });
  assert.equal(runtime.intelligenceSnapshot().enabled, false);
  assert.equal(runtime.intelligenceActive(), false);
  const source = INTELLIGENCE_SOURCES[0];
  const sources = Object.fromEntries(INTELLIGENCE_SOURCES.map(item => [item.id, item.id === source.id]));
  const configured = runtime.intelligenceConfigure({ sources, symbols: ["BTCUSDT"] });
  assert.deepEqual(configured.config.symbols, ["BTCUSDT"]);
  runtime.intelligenceRefresh();
  for (let i = 0; runtime.intelligenceActive() && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(runtime.intelligenceActive(), false);
  assert.ok(requests.length >= 1);
  assert.ok(requests.every(({ url, options }) => url === source.url && options.method === "GET"));
  const study = runtime.intelligenceStudy({ days: 7, horizonMinutes: 5 });
  assert.equal(study.days, 7);
  assert.equal(study.horizonMinutes, 5);
  assert.equal(runtime.intelligenceConfigure({ enabled: true }).enabled, true);
  assert.equal(runtime.liveActive(), false);
  assert.equal(runtime.demoScalpActive(), false);
  assert.equal(runtime.snapshot().spot.running, false);
  assert.equal(runtime.snapshot().futures.running, false);
  runtime.close();
  runtime = createPaperRuntime(root, { backend, fetch: async () => { throw new Error("No auto-start expected"); } });
  assert.equal(runtime.intelligenceSnapshot().enabled, false);
  assert.deepEqual(runtime.intelligenceSnapshot().config.symbols, ["BTCUSDT"]);
  assert.equal(runtime.intelligenceActive(), false);
});

test("Android research settings, Paper leverage and scalp activation are separate from Live", t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-insights-"));
  let requests = 0;
  const fetch = async () => { requests++; throw new Error("no market request expected"); };
  let runtime = createPaperRuntime(root, { backend, fetch });
  t.after(() => {
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  });
  const original = runtime.researchSnapshot();
  assert.equal(original.scalp.active, false);
  assert.deepEqual(original.monitors.spot.fixed, ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT"]);
  assert.equal(runtime.researchConfigure({ market: "spot", fixed: ["OUSDT", "BTCUSDT"], mode: "realtime" })
    .monitors.spot.mode, "realtime");
  assert.throws(() => runtime.researchConfigure({ market: "spot", fixed: ["BTCUSDT", "BTCUSDT"] }),
    { code: "VALIDATION_ERROR" });
  assert.equal(runtime.saveFuturesLeverage(3).leverage, 3);
  assert.equal(runtime.snapshot().futures.leverage, 3);
  assert.throws(() => runtime.saveFuturesLeverage(50), { code: "VALIDATION_ERROR" });
  const quote = runtime.riskQuote({ side: "long", notionalUsdt: 100, leverage: 5, entry: 100,
    stop: 99, take: 103, feeBps: 5, slippageBps: 2, maintenanceMarginPct: 0.5, fundingPct: 0 });
  assert.equal(quote.marginUsdt, 20);
  assert.ok(quote.stopLossUsdt > 1 && quote.estimateOnly);
  assert.equal(runtime.scalpConfigure({ enabled: true, market: "futures", horizonMinutes: 3 }).active, true);
  assert.equal(runtime.liveActive(), false);
  assert.equal(runtime.liveSnapshot("futures").running, false);
  assert.equal(runtime.snapshot().futures.running, false);
  runtime.close();
  runtime = createPaperRuntime(root, { backend, fetch });
  const reopened = runtime.researchSnapshot();
  assert.equal(reopened.scalp.active, false);
  assert.equal(reopened.paperFuturesLeverage, 3);
  assert.deepEqual(reopened.monitors.spot.fixed, ["OUSDT", "BTCUSDT"]);
  assert.equal(reopened.monitors.spot.mode, "realtime");
  assert.equal(runtime.liveActive(), false);
  assert.equal(requests, 0);
});

test("the Android Live transport restricts signed requests to the global venue and approved routes", async () => {
  const requests = [];
  const response = new Response("{}");
  const fetch = liveMarketFetch((url, options) => {
    requests.push({ url, options });
    return response;
  });
  const host = "https://api.bybit.com";
  const signed = { Accept: "application/json", "X-BAPI-API-KEY": "mock-key",
    "X-BAPI-TIMESTAMP": "1796111400000", "X-BAPI-RECV-WINDOW": "5000", "X-BAPI-SIGN": "1".repeat(64) };
  assert.equal(await fetch(host + "/v5/order/realtime", { method: "GET", headers: signed }), response);
  const post = { method: "POST", headers: { ...signed, "Content-Type": "application/json" }, body: "{}" };
  assert.equal(await fetch(host + "/v5/order/create", post), response);
  for (const [url, options] of [
    [host + "/v5/order/create", { method: "GET", headers: signed }],
    [host + "/v5/asset/withdraw/create", post],
    [host + "/v5/position/set-leverage", post],
    [host + "/v5/order/cancel-all", post],
    [host + "/v5/user/query-api", { method: "GET" }],
    [host + "/v5/market/tickers", { method: "GET", headers: signed }],
    [host + "/v5/order/history", { method: "GET", headers: { ...signed, authorization: "unexpected" } }],
    ["https://api.bybit.eu/v5/order/create", post],
    ["https://api-demo.bybit.com/v5/order/create", post],
    ["https://example.com/v5/order/create", post]
  ]) await assert.rejects(() => fetch(url, options), { code: "ENVIRONMENT_BLOCKED" });
  assert.ok(requests.every(({ options }) => options.redirect === "error" && options.credentials === "omit"));
  assert.equal(requests.length, 2);
});

test("Android signed trading clients fetch exchange time without credentials on their own venue only", async () => {
  for (const [createTransport, host, other] of [
    [liveMarketFetch, "https://api.bybit.com", "https://api-demo.bybit.com"],
    [demoMarketFetch, "https://api-demo.bybit.com", "https://api.bybit.com"]
  ]) {
    const requests = [];
    const response = new Response("{}");
    const transport = createTransport((url, options) => { requests.push({ url, options }); return response; });
    const route = "/v5/market/time";
    const options = { method: "GET", headers: { Accept: "application/json" } };
    assert.equal(await transport(host + route, options), response);
    const request = requests[0].options;
    assert.equal(request.redirect, "error");
    assert.equal(request.credentials, "omit");
    assert.equal(request.cache, "no-store");
    assert.deepEqual([...request.headers.keys()], ["accept"]);
    for (const [url, invalid] of [
      [other + route, options], [host + route + "?foo=bar", options],
      [host + route + "#hash", options], [host + route, { method: "POST" }],
      [host + route, { method: "GET", body: "{}" }],
      [host + route, { method: "GET", headers: { "X-BAPI-API-KEY": "test" } }],
      [host + route, { method: "GET", headers: { cookie: "test" } }],
      [host.replace("https://", "https://user@") + route, options],
      ["https://example.com" + route, options]
    ]) await assert.rejects(() => transport(url, invalid), { code: "ENVIRONMENT_BLOCKED" });
    assert.equal(requests.length, 1);
  }
});

test("Android Demo scalp has separately scoped credentials, explicit start, and Demo-only private transport", async t => {
  const requests = [];
  const transport = demoMarketFetch(async (url, options) => { requests.push({ url, options }); return new Response("{}"); });
  const signed = { "X-BAPI-API-KEY": "demo-test", "X-BAPI-TIMESTAMP": "1796111400000",
    "X-BAPI-RECV-WINDOW": "5000", "X-BAPI-SIGN": "1".repeat(64), "Content-Type": "application/json" };
  const post = { method: "POST", headers: signed, body: "{}" };
  await transport("https://api-demo.bybit.com/v5/order/create", post);
  for (const url of ["https://api.bybit.com/v5/order/create", "https://api-demo.bybit.com/v5/asset/withdraw/create",
    "https://api-demo.bybit.com/v5/position/set-leverage", "https://api-testnet.bybit.com/v5/order/create"]) {
    await assert.rejects(() => transport(url, post), { code: "ENVIRONMENT_BLOCKED" });
  }
  assert.equal(requests.length, 1);
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-demo-scalp-"));
  let calls = 0, runtime = createPaperRuntime(root, { backend, fetch: async () => { calls++; throw new Error("unexpected request"); } });
  t.after(() => { runtime.close(); rmSync(root, { recursive: true, force: true }); });
  const config = { orderLimit: 25, exposureLimit: 30, dailyLossLimit: 1, slippageBps: 2,
    stopLossPct: 0.35, trailActivationPct: 0.55, trailDistancePct: 0.2 };
  runtime.demoScalpConfigure("spot", config);
  runtime.setLiveCredentials("mock-live-key", "mock-live-secret");
  assert.throws(() => runtime.demoScalpStart("spot", 1, true), { code: "VALIDATION_ERROR" });
  runtime.setDemoCredentials("mock-demo-key", "mock-demo-secret");
  assert.throws(() => runtime.demoScalpStart("spot", 1, false), { code: "VALIDATION_ERROR" });
  assert.throws(() => runtime.demoScalpStart("spot", 2, true), { code: "VALIDATION_ERROR" });
  const started = runtime.demoScalpStart("spot", 1, true);
  assert.equal(started.scalpDemo, true);
  assert.equal(runtime.demoScalpActive(), true);
  assert.equal(runtime.liveActive(), false);
  assert.throws(() => runtime.clearDemoCredentials(), { code: "VALIDATION_ERROR" });
  runtime.demoScalpStop("spot");
  assert.equal(runtime.demoScalpActive(), false);
  runtime.close();
  runtime = createPaperRuntime(root, { backend, fetch: async () => { calls++; throw new Error("unexpected request"); } });
  assert.equal(runtime.demoScalpSnapshot("spot").running, false);
  assert.equal(runtime.demoScalpSnapshot("spot").credentialsConfigured, false);
  assert.equal(runtime.liveSnapshot("spot").running, false);
  assert.equal(calls, 0);
});

test("Android Live requires a manual confirmation and volatile credentials for each market after restart", t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-live-"));
  const runtimes = [];
  t.after(() => {
    for (const paper of runtimes) paper.close();
    rmSync(root, { recursive: true, force: true });
  });
  let requests = 0;
  const fetch = async () => { requests++; throw new Error("expected no HTTP calls"); };
  const key = "test-key-not-for-storage";
  const secret = "test-secret-not-for-storage";
  const paper = createPaperRuntime(root, { fetch, backend });
  runtimes.push(paper);
  const config = { orderLimit: 25, exposureLimit: 30, dailyLossLimit: 1, slippageBps: 10,
    stopLossPct: 2, trailActivationPct: 4, trailDistancePct: 1 };
  const validate = { code: "VALIDATION_ERROR" };
  assert.equal(paper.liveActive(), false);
  assert.equal(paper.liveConfigure("spot", config).poloqSelected, false);
  paper.exchangeSettings("live-trading", "spot", "strategy", ["poloq"]);
  assert.equal(paper.liveSnapshot("futures").poloqSelected, false);
  assert.deepEqual(paper.strategy("spot").selection, ["model"]);
  assert.throws(() => paper.liveStart("spot", true, true), validate);
  assert.throws(() => paper.liveRefresh("spot"), validate);
  assert.throws(() => paper.setLiveCredentials(key, "invalid secret"), validate);
  assert.doesNotMatch(JSON.stringify(paper.setLiveCredentials(key, secret)), /not-for-storage/);
  assert.throws(() => paper.liveStart("spot", true, false), validate);
  assert.throws(() => paper.liveStart("spot", 1, true), validate);
  assert.throws(() => paper.liveStart("futures", true, true), validate);
  assert.equal(paper.liveStart("spot", true, true).poloqArmed, true);
  assert.equal(paper.liveActive(), true);
  assert.equal(paper.liveSnapshot("futures").running, false);
  assert.doesNotMatch(JSON.stringify(paper.liveSnapshot("spot")), /not-for-storage/);
  assert.throws(() => paper.clearLiveCredentials(), validate);
  assert.throws(() => paper.setLiveCredentials("different-key", secret), validate);
  paper.liveStop("spot");
  assert.equal(paper.liveActive(), false);
  assert.equal(paper.liveSnapshot("spot").poloqArmed, false);
  paper.close();
  const reopened = createPaperRuntime(root, { fetch, backend });
  runtimes.push(reopened);
  assert.equal(reopened.liveSnapshot("spot").config.orderLimit, config.orderLimit);
  assert.equal(reopened.liveSnapshot("spot").poloqSelected, true);
  assert.equal(reopened.liveSnapshot("spot").poloqArmed, false);
  assert.equal(reopened.liveSnapshot("spot").credentialsConfigured, false);
  assert.equal(requests, 0);
});

test("Android Live read-only refresh uses scoped signed API calls without starting the market", async t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-live-refresh-"));
  const key = "test-live-key";
  const secret = "test-live-secret";
  const requests = [];
  const paper = createPaperRuntime(root, { backend, fetch: async (input, options) => {
    const url = new URL(input);
    const headers = new Headers(options.headers);
    requests.push({ url, method: options.method, signed: headers.has("x-bapi-sign") });
    const time = Date.now();
    const payload = (result, retCode = 0) => Response.json({ retCode, result, time, retMsg: key + secret });
    if (url.pathname === "/v5/market/time") return payload({});
    if (url.pathname === "/v5/user/query-api") {
      const signature = createHmac("sha256", secret)
        .update(headers.get("x-bapi-timestamp") + key + headers.get("x-bapi-recv-window") + url.search.slice(1)).digest("hex");
      assert.equal(headers.get("x-bapi-api-key"), key);
      assert.equal(headers.get("x-bapi-sign"), signature);
      return payload({ userID: "123", permissions: { Spot: ["SpotTrade"] }, readOnly: 0 });
    }
    if (url.pathname === "/v5/account/wallet-balance") {
      const coin = ["USDT", "BTC"].map(currency => ({
        coin: currency, walletBalance: currency === "USDT" ? "100" : "0", locked: "0", bonus: "0",
        spotBorrow: "0", borrowAmount: "0", accruedInterest: "0", totalOrderIM: "0", totalPositionIM: "0",
        unrealisedPnl: "0", spotHedgingQty: "0"
      }));
      return payload({ list: [{ accountType: "UNIFIED", totalAvailableBalance: "100", coin }] });
    }
    if (url.pathname === "/v5/order/realtime") return payload({ category: "spot", list: [], nextPageCursor: "" });
    if (url.pathname === "/v5/market/tickers") return payload({ category: "spot",
      list: [{ symbol: "BTCUSDT", bid1Price: "100.01", ask1Price: "100.02", lastPrice: "100.02" }] });
    if (url.pathname === "/v5/market/instruments-info") return payload({ category: "spot", list: [{
      symbol: "BTCUSDT", baseCoin: "BTC", quoteCoin: "USDT", status: "Trading", symbolType: "",
      lotSizeFilter: { basePrecision: "0.001", minOrderAmt: "5", maxLimitOrderQty: "100" },
      priceFilter: { tickSize: "0.01" }
    }] });
    assert.fail("Unexpected Live refresh route");
  } });
  t.after(() => {
    paper.close();
    rmSync(root, { recursive: true, force: true });
  });
  paper.setLiveCredentials(key, secret);
  assert.equal(paper.liveRefresh("spot").running, false);
  assert.equal(paper.liveActive(), true, "refresh keeps foreground work active");
  paper.tick();
  for (let retries = 0; paper.liveActive() && retries < 20; retries++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  const refreshed = paper.liveSnapshot("spot");
  assert.equal(paper.liveActive(), false);
  assert.equal(refreshed.reasonCode, "entry-read-ready");
  assert.equal(refreshed.running, false);
  assert.equal(refreshed.poloqArmed, false);
  assert.doesNotMatch(JSON.stringify(refreshed), /test-live-key|test-live-secret/);
  assert.deepEqual(requests.filter(({ signed }) => signed).map(({ url }) => url.pathname).sort(),
    ["/v5/account/wallet-balance", "/v5/order/realtime", "/v5/user/query-api"]);
  assert.equal(requests.filter(({ url, signed }) => url.pathname === "/v5/market/time" && !signed).length, 1);
  assert.ok(requests.every(({ url, method }) => method === "GET" && url.origin === "https://api.bybit.com"));
  paper.clearLiveCredentials();
  assert.equal(paper.liveSnapshot("spot").account, null);
});

test("Android Demo reports the API check separately from local credential storage", async t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-demo-feedback-"));
  const requests = [];
  const runtime = createPaperRuntime(root, { backend, fetch: async (input, options) => {
    const url = new URL(input);
    requests.push({ origin: url.origin, path: url.pathname, method: options.method,
      signed: new Headers(options.headers).has("x-bapi-sign") });
    if (url.pathname === "/v5/market/time") return Response.json({ retCode: 0, result: {}, time: Date.now() });
    return Response.json({ retCode: 10003, retMsg: "private diagnostic discarded", result: {}, time: Date.now() });
  } });
  t.after(() => { runtime.close(); rmSync(root, { recursive: true, force: true }); });
  runtime.setDemoCredentials("test-demo-key", "test-demo-secret");
  assert.equal(runtime.demoScalpSnapshot("spot").credentialsConfigured, true);
  assert.deepEqual(requests, [], "saving the key is local");
  assert.equal(runtime.demoScalpRefresh("spot").reasonCode, "checking");
  runtime.tick();
  for (let i = 0; i < 30 && runtime.demoScalpActive(); i++) await new Promise(resolve => setImmediate(resolve));
  const current = runtime.demoScalpSnapshot("spot");
  assert.equal(current.credentialsConfigured, true);
  assert.equal(current.running, false);
  assert.equal(current.reasonCode, "key-error");
  assert.deepEqual(current.lastReadFailure, { code: "DEMO_KEY_ENVIRONMENT", readStage: "identity", exchangeCode: 10003 });
  assert.deepEqual(requests, [
    { origin: "https://api-demo.bybit.com", path: "/v5/market/time", method: "GET", signed: false },
    { origin: "https://api-demo.bybit.com", path: "/v5/user/query-api", method: "GET", signed: true }
  ]);
  assert.doesNotMatch(JSON.stringify(current), /test-demo-key|test-demo-secret|private diagnostic/);
});

test("Android Demo clock failures are classified separately and never dispatch a signed request", async t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-demo-clock-"));
  const requests = [];
  const runtime = createPaperRuntime(root, { backend, fetch: async (input, options) => {
    const url = new URL(input);
    requests.push({ origin: url.origin, path: url.pathname, method: options.method,
      signed: new Headers(options.headers).has("x-bapi-sign") });
    return Response.json({ retCode: 0, result: {}, time: Date.now() + 120_000 });
  } });
  t.after(() => { runtime.close(); rmSync(root, { recursive: true, force: true }); });
  runtime.setDemoCredentials("test-demo-key", "test-demo-secret");
  runtime.demoScalpRefresh("spot");
  runtime.tick();
  for (let i = 0; i < 30 && runtime.demoScalpActive(); i++) await new Promise(resolve => setImmediate(resolve));
  const current = runtime.demoScalpSnapshot("spot");
  assert.equal(current.credentialsConfigured, true);
  assert.equal(current.running, false);
  assert.equal(current.reasonCode, "clock-sync");
  assert.equal(current.lastReadFailure.code, "BYBIT_TIME_SYNC");
  assert.deepEqual(requests, [
    { origin: "https://api-demo.bybit.com", path: "/v5/market/time", method: "GET", signed: false }
  ]);
});

test("the Android bridge persists strategy choices in the matching Paper market only", t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-strategy-"));
  const runtimes = [];
  t.after(() => {
    for (const paper of runtimes) paper.close();
    rmSync(root, { recursive: true, force: true });
  });
  const fetch = async () => { throw new Error("no market requests expected"); };
  const paper = createPaperRuntime(root, { fetch, backend });
  runtimes.push(paper);
  assert.ok(paper.strategy("spot").available.some(row => row.id === "poloq"));
  assert.deepEqual(paper.saveStrategy("spot", ["poloq", "weekday"]).selection, ["poloq", "weekday"]);
  assert.deepEqual(paper.strategy("futures").selection, ["model"]);
  assert.throws(() => paper.saveStrategy("live-trading", ["poloq"]), { code: "ENVIRONMENT_BLOCKED" });
  paper.close();
  const reloaded = createPaperRuntime(root, { fetch, backend });
  runtimes.push(reloaded);
  assert.deepEqual(reloaded.strategy("spot").selection, ["poloq", "weekday"]);
});

test("Android history commands validate inputs, return scoped summaries and persist completed models", async t => {
  class TrainingWorker extends EventEmitter {
    static current;
    constructor(_path, { workerData }) {
      super();
      this.options = workerData.options;
      TrainingWorker.current = this;
    }
    terminate() {
      this.emit("exit", 0);
      return Promise.resolve(0);
    }
  }
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-training-"));
  const runtimes = [];
  t.after(() => {
    for (const paper of runtimes) paper.close();
    rmSync(root, { recursive: true, force: true });
  });
  const fetch = async () => { throw new Error("unexpected market request"); };
  const paper = createPaperRuntime(root, { fetch, backend, trainingWorkerImpl: TrainingWorker });
  runtimes.push(paper);
  const endDate = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
  const options = { market: "futures", symbol: "OUSDT", days: 3, endDate, horizonMinutes: 30, costPct: .2 };
  assert.equal(paper.trainingRunning(), false);
  assert.deepEqual(paper.trainingStatus().models, []);
  assert.deepEqual(paper.trainingStatus("futures", "OUSDT").models, []);
  assert.throws(() => paper.startTraining({ ...options, market: "live" }), { code: "ENVIRONMENT_BLOCKED" });
  assert.throws(() => paper.startTraining({ ...options, symbol: "../LTCUSDT" }), { code: "VALIDATION_ERROR" });
  assert.throws(() => paper.trainingStatus("spot", "../LTCUSDT"), { code: "VALIDATION_ERROR" });
  assert.equal(paper.startTraining(options).state, "running");
  assert.deepEqual(TrainingWorker.current.options, options);
  assert.equal(paper.trainingRunning(), true);
  assert.equal(paper.cancelTraining().state, "cancelled");
  assert.equal(paper.trainingRunning(), false);
  assert.throws(() => paper.startTraining(options), { code: "VALIDATION_ERROR" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(paper.startTraining(options).state, "running");
  const worker = TrainingWorker.current;
  const progress = { finished: 3, total: 3, date: endDate, rows: 50000 };
  worker.emit("message", { kind: "progress", value: progress });
  assert.deepEqual(paper.trainingStatus().progress, progress);
  worker.emit("message", { kind: "complete", model: { ...options, version: MODEL_VERSION,
    totalSamples: 100, trainSamples: 70, testSamples: 30, historicalTrades: 50000,
    byTime: [], byHour: [], byWeekHour: [] } });
  worker.emit("exit", 0);
  assert.equal(paper.trainingStatus().state, "complete");
  assert.equal(paper.trainingRunning(), false);
  assert.equal(Object.hasOwn(paper.trainingStatus().models[0], "byTime"), false);
  assert.deepEqual(paper.trainingStatus("spot", "OUSDT").models, []);
  assert.deepEqual(paper.trainingStatus("futures", "OUSDT").models[0].byWeekHour, []);
  paper.close();
  const reloaded = createPaperRuntime(root, { fetch, backend, trainingWorkerImpl: TrainingWorker });
  runtimes.push(reloaded);
  assert.equal(reloaded.trainingStatus("futures", "OUSDT").models[0].historicalTrades, 50000);
  assert.equal(reloaded.trainingRunning(), false);
});

test("the Android bridge runs the existing Paper models and reopens their SQLite state", async () => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-paper-"));
  const requests = [];
  const offline = async input => {
    requests.push(new URL(input).searchParams.get("category"));
    throw new Error("offline");
  };
  let paper;
  try {
    paper = createPaperRuntime(root, { fetch: offline, backend });
    assert.equal(paper.snapshot().spot.running, false);
    assert.equal(paper.snapshot().futures.running, false);
    paper.setMarkets(true, true);
    assert.equal(paper.snapshot().spot.running, true);
    assert.equal(paper.snapshot().futures.running, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(requests.includes("spot") && requests.includes("linear"));
    paper.tick();
    const snapshot = paper.snapshot();
    assert.ok(snapshot.ticks >= 2);
    assert.equal(snapshot.spot.time, null);
    assert.equal(snapshot.futures.time, null);
    assert.ok(snapshot.spot.revision >= 1 && snapshot.futures.revision >= 1);
    for (const market of [snapshot.spot, snapshot.futures]) {
      assert.equal(market.cash, 10_000);
      assert.equal(market.equity, 10_000);
      assert.equal(market.realized, 0);
    }
    paper.setMarkets(false, true);
    assert.equal(paper.snapshot().spot.running, false);
    assert.equal(paper.snapshot().futures.running, true);
    paper.setMarkets(true, false);
    assert.equal(paper.snapshot().spot.running, true);
    assert.equal(paper.snapshot().futures.running, false);
    paper.close();
    paper = createPaperRuntime(root, { fetch: offline, backend });
    assert.equal(paper.snapshot().spot.running, false);
    assert.equal(paper.snapshot().futures.running, false);
    assert.equal(paper.snapshot().spot.revision, snapshot.spot.revision);
    assert.equal(paper.snapshot().futures.revision, snapshot.futures.revision);
  } finally {
    paper?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Android bridge persists independent Paper settings and risk without starting a market", () => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-settings-"));
  const requests = [];
  const offline = async input => {
    requests.push(input);
    throw new Error("offline");
  };
  let paper;
  try {
    paper = createPaperRuntime(root, { fetch: offline, backend });
    const initial = paper.snapshot();
    assert.deepEqual(initial.spot.settings, {
      minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize: 8, maxHoldMinutes: 2880,
      dailyProfitTargetPct: 0, dailyGoalAction: "pause"
    });
    assert.deepEqual(initial.futures.settings, {
      minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize: 8, maxHoldMinutes: 2880, trailingTakeProfitPct: 0
    });
    const spot = {
      minTurnover: 2_500_000, maxSpreadPct: 0.15, analysisSize: 12, maxHoldMinutes: 75,
      dailyProfitTargetPct: 1.25, dailyGoalAction: "observe"
    };
    const futures = { minTurnover: 5_000_000, maxSpreadPct: 0.08, analysisSize: 6, maxHoldMinutes: 2880, trailingTakeProfitPct: 0.3 };
    paper.saveSettings("spot", spot);
    paper.saveRisk("spot", "medium");
    assert.deepEqual(paper.snapshot().futures, initial.futures);
    paper.saveSettings("futures", futures);
    paper.saveRisk("futures", "high");
    assert.equal(paper.snapshot().ticks, 0);
    assert.deepEqual(requests, []);
    assert.deepEqual(paper.snapshot().spot.settings, spot);
    assert.deepEqual(paper.snapshot().futures.settings, futures);
    const learning = paper.strategyLearning("futures", { strategy: "model", mode: "adaptive" });
    assert.equal(learning.learning.strategies.find(item => item.strategy === "model").mode, "adaptive");
    const demo = paper.strategyLearning("futures", { environment: "demo-trading", strategy: "model", mode: "observe" });
    assert.equal(demo.learning.source, "paper-futures");
    assert.equal(demo.learning.adaptiveAvailable, false);
    assert.throws(() => paper.strategyLearning("futures", { environment: "live-trading", strategy: "model", mode: "adaptive" }),
      { code: "VALIDATION_ERROR" });

    paper.close();
    paper = createPaperRuntime(root, { fetch: offline, backend });
    const saved = paper.snapshot();
    assert.equal(saved.spot.risk, "medium");
    assert.equal(saved.futures.risk, "high");
    assert.deepEqual(saved.spot.settings, spot);
    assert.deepEqual(saved.futures.settings, futures);
    for (const market of ["spot", "futures"]) {
      for (const field of ["cash", "equity", "realized", "positions", "trades", "running"]) {
        assert.equal(saved[market][field], initial[market][field]);
      }
    }
    assert.deepEqual(requests, []);
  } finally {
    paper?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Android settings reject invalid values and protect the selected running model", async () => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-validation-"));
  const offline = async () => { throw new Error("offline"); };
  const paper = createPaperRuntime(root, { fetch: offline, backend });
  const invalid = { code: "VALIDATION_ERROR" };
  const blocked = { code: "ENVIRONMENT_BLOCKED" };
  try {
    const initial = paper.snapshot();
    for (const change of [
      { minTurnover: 10_000 }, { maxSpreadPct: 0 }, { analysisSize: 25 }, { analysisSize: 2.5 },
      { maxHoldMinutes: 61 }, { dailyProfitTargetPct: 0.01 }, { dailyGoalAction: "close" }
    ]) {
      assert.throws(() => paper.saveSettings("spot", { ...initial.spot.settings, ...change }), invalid);
    }
    assert.throws(() => paper.saveSettings("futures", { ...initial.futures.settings, dailyProfitTargetPct: 2 }), invalid);
    assert.throws(() => paper.saveRisk("spot", "extreme"), invalid);
    for (const market of ["demo", "live", "paper-futures", "__proto__"]) {
      assert.throws(() => paper.saveSettings(market, initial.spot.settings), blocked);
      assert.throws(() => paper.saveRisk(market, "low"), blocked);
    }
    assert.deepEqual(paper.snapshot(), initial);

    paper.setMarkets(false, true);
    const spot = { ...initial.spot.settings, analysisSize: 4 };
    paper.saveSettings("spot", spot);
    paper.saveRisk("spot", "medium");
    assert.throws(() => paper.saveSettings("futures", { ...initial.futures.settings, analysisSize: 3 }), invalid);
    assert.throws(() => paper.saveRisk("futures", "high"), invalid);
    const current = paper.snapshot();
    assert.equal(current.spot.running, false);
    assert.equal(current.futures.running, true);
    assert.deepEqual(current.spot.settings, spot);
    assert.equal(current.spot.risk, "medium");
    assert.deepEqual(current.futures.settings, initial.futures.settings);
    assert.equal(current.futures.risk, initial.futures.risk);
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    paper.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Android bridge retains a Futures drawdown until separate confirmation", async t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-risk-session-"));
  let paper;
  t.after(() => {
    paper?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const store = new Store(root, "paper-futures");
  // Reopen a stopped account whose previous session breached its peak.
  const halted = { ...initialize(), peak: 12_000, halt: "drawdown" };
  validate(halted);
  try { store.save(halted, 0, { type: "risk-limit", market: "futures" }); }
  finally { store.close(); }
  const requests = [];
  const fetch = async input => {
    requests.push(new URL(input).searchParams.get("category"));
    throw new Error("offline");
  };
  paper = createPaperRuntime(root, { fetch, backend });
  const initial = paper.snapshot().futures;
  assert.equal(initial.halt, "drawdown");
  assert.equal(initial.canStartNewRiskSession, true);
  paper.setMarkets(false, true);
  assert.equal(paper.snapshot().futures.running, false);
  assert.equal(paper.snapshot().futures.revision, initial.revision);
  assert.deepEqual(requests, []);
  for (const response of [undefined, false, "true"]) {
    assert.throws(() => paper.startNewFuturesRiskSession(response), { code: "VALIDATION_ERROR" });
    assert.deepEqual(paper.snapshot().futures, initial);
  }
  paper.setMarkets(true, false);
  paper.startNewFuturesRiskSession(true);
  paper.setMarkets(true, true);
  const resumed = paper.snapshot();
  assert.equal(resumed.spot.running, true);
  assert.equal(resumed.futures.running, true);
  assert.equal(resumed.futures.halt, null);
  assert.equal(resumed.futures.canStartNewRiskSession, false);
  assert.equal(resumed.futures.cash, initial.cash);
  assert.equal(resumed.futures.realized, initial.realized);
  assert.equal(resumed.futures.revision, initial.revision + 1);
  assert.throws(() => paper.startNewFuturesRiskSession(true), { code: "VALIDATION_ERROR" });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(requests.includes("spot") && requests.includes("linear"));
});

test("the Android bridge drains genuine Paper close and drawdown events once without replaying them", async t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-alerts-"));
  let paper;
  t.after(() => {
    paper?.close();
    rmSync(root, { recursive: true, force: true });
  });
  const now = Date.now(), entered = now - 60_000;
  const ticker = { symbol: "OUSDT", bid: 99.99, ask: 100, mark: 100, nextFundingAt: now + 60_000 };
  const seeded = initialize();
  assert.ok(openPosition(seeded, ticker, figures(seeded, new Map()), Math.floor(entered / 900_000) * 900_000,
    entered, "long", { qtyStep: 0.001, minOrderQty: 0.001, minNotional: 5 }));
  validate(seeded);
  const store = new Store(root, "paper-futures");
  try { store.save(seeded, 0, { type: "open-position", market: "futures" }); }
  finally { store.close(); }
  const memory = new StrategyMemory(root);
  try {
    memory.save("paper-futures", "futures", ["poloq"], false);
    memory.observePaper("paper-futures", "futures", seeded,
      { symbol: "OUSDT", openedAt: entered, side: "long", strategy: "poloq" });
  } finally { memory.close(); }
  const fetch = async input => {
    const url = new URL(input);
    const list = url.pathname.endsWith("/tickers") ? [{ symbol: "OUSDT", lastPrice: "50", markPrice: "50",
      bid1Price: "49.99", ask1Price: "50", turnover24h: "20000000", fundingRate: "0.0001",
      nextFundingTime: String(now + 60_000) }] : [];
    return Response.json({ retCode: 0, time: Date.now(), result: { category: "linear", list } });
  };
  const empty = { spotOpened: 0, spotClosed: 0, futuresOpened: 0, futuresClosed: 0, drawdown: false };
  paper = createPaperRuntime(root, { fetch, backend });
  assert.deepEqual(paper.drainAlerts(), empty);
  const before = paper.snapshot().futures;
  assert.equal(before.positions, 1);
  assert.equal(before.openPositions[0].symbol, "OUSDT");
  assert.equal(before.openPositions[0].mark, null);
  assert.equal(before.openPositions[0].net, null);
  assert.equal(before.fees, seeded.fees);
  assert.equal(before.closedTrades.length, 0);
  paper.setMarkets(false, true);
  for (let i = 0; i < 20 && paper.snapshot().futures.halt !== "drawdown"; i++) {
    await new Promise(resolve => setImmediate(resolve));
    paper.tick();
  }
  assert.equal(paper.snapshot().futures.trades, 1);
  const [closed] = paper.snapshot().futures.closedTrades;
  assert.equal(closed.symbol, "OUSDT");
  assert.equal(closed.side, "long");
  assert.ok(Math.abs(closed.gross - closed.fees + closed.funding + closed.adjustment - closed.net) < 1e-8);
  assert.equal(paper.snapshot().futures.halt, "drawdown");
  assert.equal(paper.strategy("futures").learningError, false);
  assert.equal(paper.strategy("futures").recent[0].symbol, "OUSDT");
  assert.equal(paper.strategy("futures").recent[0].strategy, "poloq");
  assert.deepEqual(paper.drainAlerts(), { ...empty, futuresClosed: 1, drawdown: true });
  assert.deepEqual(paper.drainAlerts(), empty);
  paper.close();
  paper = createPaperRuntime(root, { fetch, backend });
  assert.equal(paper.snapshot().futures.trades, 1);
  assert.deepEqual(paper.snapshot().futures.closedTrades, [closed]);
  assert.equal(paper.strategy("futures").recent[0].symbol, "OUSDT");
  assert.deepEqual(paper.drainAlerts(), empty);
});

test("the Android bridge runs the paired Spot cooldown study independently and never resumes it on reopen", async t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-cooldown-"));
  const requests = [];
  const fetch = async input => {
    requests.push(new URL(input));
    throw new Error("offline");
  };
  let paper = createPaperRuntime(root, { fetch, backend });
  t.after(() => {
    paper.close();
    rmSync(root, { recursive: true, force: true });
  });
  const initial = paper.snapshot();
  assert.equal(initial.spotCooldown.running, false);
  assert.equal(initial.spotCooldown.cooldownMinutes, 240);
  assert.equal(initial.spotCooldown.control.closed, 0);
  assert.equal(initial.spotCooldown.cooldown.closed, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, []);

  paper.setMarkets(false, false, true);
  const running = paper.snapshot();
  assert.equal(running.spotCooldown.running, true);
  assert.deepEqual(running.spot, initial.spot);
  assert.deepEqual(running.futures, initial.futures);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(requests.some(url => url.searchParams.get("category") === "spot"));
  assert.ok(requests.every(url => url.searchParams.get("category") !== "linear"));

  paper.setMarkets(true, true);
  const combined = paper.snapshot();
  assert.ok(combined.spot.running && combined.futures.running && combined.spotCooldown.running);
  paper.setMarkets(null, null, false);
  const stopped = paper.snapshot();
  assert.equal(stopped.spotCooldown.running, false);
  assert.ok(stopped.spot.running && stopped.futures.running);

  paper.setMarkets(false, false, true);
  assert.equal(paper.snapshot().spotCooldown.running, true);
  paper.close();
  paper = createPaperRuntime(root, { fetch, backend });
  const reopened = paper.snapshot();
  assert.equal(reopened.spotCooldown.running, false);
  assert.equal(reopened.spotCooldown.startedAt, stopped.spotCooldown.startedAt);
  assert.deepEqual(reopened.spotCooldown.control, stopped.spotCooldown.control);
  assert.deepEqual(reopened.spotCooldown.cooldown, stopped.spotCooldown.cooldown);
  assert.deepEqual(paper.drainAlerts(), {
    spotOpened: 0, spotClosed: 0, futuresOpened: 0, futuresClosed: 0, drawdown: false
  });
});
