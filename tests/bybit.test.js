"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { BybitClient } = require("../backend/bybit");

const EXCHANGE_TIME = 1760352369000;
const SIGNING_TIME = 1760352369123;
const CREDENTIALS = Object.freeze({ key: "mock-demo-key", secret: "mock-demo-secret" });
const SIGNATURES = {
  "/v5/user/query-api": "a1cb935752d418c6da05eddae50adfd95b7eacd2cd16d3ae895df29fb22429f2",
  "/v5/account/wallet-balance?accountType=UNIFIED": "c2ecbe010d7a12864c3a4bed7b399ae3c7bcfb7eb13ef1db72f194e89b5c0f1c",
  "/v5/position/list?category=linear&symbol=BTCUSDT": "8311704530afabfe63dc4011255987e57b2084ca18ef6e76b0ce6b151e1030ed"
};

function reply(result, extra = {}) {
  return Response.json({ retCode: 0, retMsg: "OK", result, retExtInfo: {}, time: EXCHANGE_TIME, ...extra });
}

function tickers(category = "spot", patch = {}) {
  return {
    category,
    list: [{ symbol: "BTCUSDT", lastPrice: "103401.25", bid1Price: "103400.00", ask1Price: "103402.00", ...patch }]
  };
}

function signedDemoFetch(responses, calls = []) {
  return async (input, init) => {
    const url = new URL(input);
    const endpoint = url.pathname + url.search;
    const headers = new Headers(init.headers);
    assert.equal(url.origin, "https://api-demo.bybit.com");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.body, undefined);
    if (endpoint === "/v5/market/time") {
      assert.equal(headers.has("x-bapi-api-key"), false);
      return reply({}, { time: SIGNING_TIME });
    }
    calls.push(endpoint);
    assert.equal(headers.get("x-bapi-api-key"), CREDENTIALS.key);
    assert.equal(headers.get("x-bapi-timestamp"), String(SIGNING_TIME));
    assert.equal(headers.get("x-bapi-recv-window"), "5000");
    assert.equal(headers.get("x-bapi-sign"), SIGNATURES[endpoint]);
    assert.doesNotMatch(JSON.stringify([...headers]), /mock-demo-secret/);
    assert.ok(Object.hasOwn(responses, url.pathname), `Unexpected demo request: ${endpoint}`);
    return responses[url.pathname];
  };
}

function demoClient(responses, calls) {
  return new BybitClient({ fetch: signedDemoFetch(responses, calls), now: () => SIGNING_TIME, monotonicNow: () => SIGNING_TIME });
}

test("market quotes send unsigned BTCUSDT GETs to the fixed public host for both markets", async () => {
  const requests = [];
  const client = new BybitClient({ fetch: async (input, init) => {
    const url = new URL(input);
    requests.push(url.href);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    for (const key of new Headers(init.headers).keys()) {
      assert.doesNotMatch(key, /^(x-bapi-|authorization$|cookie$)/i);
    }
    return reply(tickers(url.searchParams.get("category")));
  } });
  const quote = { price: 103401.25, bid: 103400, ask: 103402, time: EXCHANGE_TIME };
  assert.deepEqual(await client.quote("spot"), quote);
  assert.deepEqual(await client.quote("futures"), quote);
  assert.deepEqual(requests, [
    "https://api.bybit.com/v5/market/tickers?category=spot&symbol=BTCUSDT",
    "https://api.bybit.com/v5/market/tickers?category=linear&symbol=BTCUSDT"
  ]);
});

test("market quote rejects mismatched, non-decimal, crossed, or ambiguous ticker data", async () => {
  for (const response of [
    reply(tickers("linear")),
    reply(tickers("spot", { symbol: "ETHUSDT" })),
    reply({ category: "spot", list: [] }),
    reply({ category: "spot", list: [...tickers().list, ...tickers().list] }),
    reply(tickers("spot", { lastPrice: "1e5" })),
    reply(tickers("spot", { lastPrice: "10000001" })),
    reply(tickers("spot", { lastPrice: "0" })),
    reply(tickers("spot", { lastPrice: "Infinity" })),
    reply(tickers("spot", { bid1Price: " 103400" })),
    reply(tickers("spot", { bid1Price: "103403" })),
    reply(tickers(), { time: Number.MAX_SAFE_INTEGER + 1 }),
    reply(tickers(), { time: String(EXCHANGE_TIME) }),
    reply(tickers(), { retCode: "0" }),
    new Response("{broken json")
  ]) {
    const client = new BybitClient({ fetch: async () => response });
    await assert.rejects(client.quote("spot"), { code: "BYBIT_INVALID_RESPONSE" });
  }
});

test("Demo signs each exact GET and returns only wallet fields and active BTCUSDT positions", async () => {
  const calls = [];
  const client = demoClient({
    "/v5/user/query-api": reply({ readOnly: 1, apiKey: CREDENTIALS.key, secret: "" }),
    "/v5/account/wallet-balance": reply({ list: [{ accountType: "UNIFIED", totalEquity: "100000.2500", coin: [
      { coin: "USDT", walletBalance: "123.4500", equity: "122.1000", locked: "1" },
      { coin: "BTC", walletBalance: "0.0000000100", equity: "0.0000000100", bonus: "0" }
    ] }] }, { time: EXCHANGE_TIME + 5 }),
    "/v5/position/list": reply({ category: "linear", nextPageCursor: "", list: [
      { symbol: "BTCUSDT", side: "Buy", size: "0.01000", avgPrice: "103500.0", markPrice: "103450.0", unrealisedPnl: "-0.5000", leverage: "10" },
      { symbol: "BTCUSDT", side: "", size: "0.00", avgPrice: "", markPrice: "103450.0", unrealisedPnl: "" }
    ] })
  }, calls);
  assert.deepEqual(await client.demoAccount(CREDENTIALS), {
    time: EXCHANGE_TIME,
    equityUsd: "100000.2500",
    coins: [
      { coin: "USDT", walletBalance: "123.4500", equity: "122.1000" },
      { coin: "BTC", walletBalance: "0.0000000100", equity: "0.0000000100" }
    ],
    positions: [{ symbol: "BTCUSDT", side: "Buy", size: "0.01000", avgPrice: "103500.0", markPrice: "103450.0", unrealisedPnl: "-0.5000" }]
  });
  assert.equal(calls[0], "/v5/user/query-api");
  assert.deepEqual(calls.slice(1).sort(), Object.keys(SIGNATURES).slice(1).sort());
});

test("Demo accepts a trading-enabled key for GET account reads", async () => {
  const calls = [];
  const client = demoClient({
    "/v5/user/query-api": reply({ readOnly: 0 }),
    "/v5/account/wallet-balance": reply({ list: [{ accountType: "UNIFIED", totalEquity: "123", coin: [] }] }),
    "/v5/position/list": reply({ category: "linear", nextPageCursor: "", list: [] })
  }, calls);
  assert.equal((await client.demoAccount(CREDENTIALS)).equityUsd, "123");
  assert.equal(calls.length, 3);
});

test("Demo never requests account data with an unknown permission flag", async () => {
  for (const readOnly of [true, false, "0", "1", undefined, null, 2]) {
    const calls = [];
    const client = demoClient({ "/v5/user/query-api": reply({ readOnly }) }, calls);
    await assert.rejects(client.demoAccount(CREDENTIALS), { code: "BYBIT_INVALID_RESPONSE" });
    assert.deepEqual(calls, ["/v5/user/query-api"]);
  }
});

test("Demo identifies numeric key-environment failures without forwarding upstream details or trying another host", async () => {
  const operations = [
    [client => client.demoAccount(CREDENTIALS), "GET", "/v5/user/query-api"],
    [client => client.demoTradingIdentity(CREDENTIALS), "GET", "/v5/user/query-api"],
    [client => client.demoCreateOrder(CREDENTIALS, { side: "Buy", qty: "0.0001", price: "60000", linkId: "demo-test" }), "POST", "/v5/order/create"],
    [client => client.demoCancelOrder(CREDENTIALS, "demo-test"), "POST", "/v5/order/cancel"],
    [client => client.demoFindOrder(CREDENTIALS, "demo-test"), "GET", "/v5/order/realtime"]
  ];
  for (const [operation, method, path] of operations) {
    const calls = [];
    const client = new BybitClient({ now: () => SIGNING_TIME, monotonicNow: () => SIGNING_TIME, fetch: async (input, init) => {
      const url = new URL(input);
      assert.equal(url.origin, "https://api-demo.bybit.com");
      if (url.pathname === "/v5/market/time") return reply({}, { time: SIGNING_TIME });
      calls.push(url.href);
      assert.equal(url.pathname, path);
      assert.equal(init.method, method);
      assert.equal(new Headers(init.headers).get("x-bapi-api-key"), CREDENTIALS.key);
      return reply({}, { retCode: 10003, retMsg: CREDENTIALS.key + CREDENTIALS.secret });
    } });
    await assert.rejects(operation(client), error => {
      assert.equal(error.code, "DEMO_KEY_ENVIRONMENT");
      assert.equal(error.message, "Klucz nie pasuje do Bybit Demo. Utwórz osobny klucz w Bybit → Demo Trading → API. Klucz Live nie działa w Demo.");
      assert.equal(error.cause, undefined);
      assert.equal(error.exchangeCode, undefined);
      assert.doesNotMatch(String(error) + JSON.stringify(error), /mock-demo-key|mock-demo-secret/);
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test("Demo keeps other authentication failures generic and requires a numeric authenticated code for environment guidance", async () => {
  for (const code of [-2015, -1, 10004, 10005, 10007, 10010, 33004]) {
    const client = demoClient({ "/v5/user/query-api": reply({}, { retCode: code }) });
    await assert.rejects(client.demoAccount(CREDENTIALS), { code: "DEMO_AUTH" });
  }
  const unauthorized = demoClient({ "/v5/user/query-api": new Response("", { status: 401 }) });
  await assert.rejects(unauthorized.demoAccount(CREDENTIALS), { code: "DEMO_AUTH" });
  const invalid = demoClient({ "/v5/user/query-api": reply({}, { retCode: "10003" }) });
  await assert.rejects(invalid.demoAccount(CREDENTIALS), { code: "BYBIT_INVALID_RESPONSE" });
  const publicClient = new BybitClient({ fetch: async () => reply({}, { retCode: 10003 }) });
  await assert.rejects(publicClient.quote("spot"), { code: "BYBIT_UNAVAILABLE" });
});

test("Demo refuses missing, oversized and control-character credentials before making a request", async () => {
  let calls = 0;
  const client = new BybitClient({ fetch: async () => { calls++; } });
  for (const credentials of [null, { ...CREDENTIALS, key: "" }, { ...CREDENTIALS, key: "mock\r\nkey" },
    { ...CREDENTIALS, secret: "mock\n" }, { ...CREDENTIALS, secret: "a".repeat(129) }]) {
    await assert.rejects(client.demoAccount(credentials), { code: "DEMO_AUTH" });
  }
  assert.equal(calls, 0);
});

test("Demo represents unavailable isolated-margin equity as null and rejects a partial or mismatched position list", async () => {
  function buildClient(patch = {}) {
    return demoClient({
      "/v5/user/query-api": reply({ readOnly: 1 }),
      "/v5/account/wallet-balance": reply({ list: [{ accountType: "UNIFIED", totalEquity: "", coin: [] }] }),
      "/v5/position/list": reply({ category: "linear", nextPageCursor: "", list: [], ...patch })
    });
  }
  assert.deepEqual(await buildClient().demoAccount(CREDENTIALS), { time: EXCHANGE_TIME, equityUsd: null, coins: [], positions: [] });
  for (const patch of [
    { nextPageCursor: "next-page" },
    { category: "inverse" },
    { list: [{ symbol: "ETHUSDT", size: "0" }] },
    { list: [{ symbol: "BTCUSDT", size: "0.01", side: "", avgPrice: "103400", markPrice: "103400", unrealisedPnl: "0" }] },
    { list: [{ symbol: "BTCUSDT", size: "0.01", side: "Buy", avgPrice: "103400", markPrice: "103400", unrealisedPnl: "<script>" }] }
  ]) {
    await assert.rejects(buildClient(patch).demoAccount(CREDENTIALS), { code: "BYBIT_INVALID_RESPONSE" });
  }
});

test("transport classifies rate limits, permission failures and redirects without leaking server or network details", async () => {
  for (const response of [new Response(null, { status: 429 }), reply({}, { retCode: 10006 })]) {
    const client = new BybitClient({ fetch: async () => response });
    await assert.rejects(client.quote("spot"), { code: "BYBIT_RATE_LIMITED" });
  }
  const redirect = new BybitClient({ fetch: async () => Response.redirect("https://example.com/") });
  await assert.rejects(redirect.quote("futures"), { code: "BYBIT_UNAVAILABLE" });

  const sensitive = "echoed-credentials-in-upstream-error";
  const demo = demoClient({ "/v5/user/query-api": reply({}, { retCode: 10004, retMsg: sensitive }) });
  const offline = new BybitClient({ fetch: async () => { throw new Error(sensitive); } });
  for (const [operation, code] of [[demo.demoAccount(CREDENTIALS), "DEMO_AUTH"], [offline.quote("spot"), "BYBIT_UNAVAILABLE"]]) {
    await assert.rejects(operation, error => {
      assert.equal(error.code, code);
      assert.equal(error.cause, undefined);
      assert.ok(!String(error).includes(sensitive));
      return true;
    });
  }
});

test("timeout stops waiting for headers and also aborts a stalled response body", async () => {
  let headerSignal;
  const stalledFetch = new BybitClient({ timeoutMs: 40, fetch: (_url, init) => {
    headerSignal = init.signal;
    return new Promise(() => {});
  } });
  await assert.rejects(stalledFetch.quote("spot"), { code: "BYBIT_UNAVAILABLE" });
  assert.equal(headerSignal.aborted, true);

  let canceled = false;
  const body = new ReadableStream({ cancel() { canceled = true; } });
  const stalledBody = new BybitClient({ timeoutMs: 40, fetch: async () => new Response(body) });
  await assert.rejects(stalledBody.quote("spot"), { code: "BYBIT_UNAVAILABLE" });
  assert.equal(canceled, true);
});

test("caller cancellation reaches the request even when the fetch promise ignores the signal", async () => {
  let signal;
  const aborter = new AbortController();
  const client = new BybitClient({ fetch: (_url, init) => {
    signal = init.signal;
    return new Promise(() => {});
  } });
  const pending = client.quote("spot", { signal: aborter.signal });
  aborter.abort();
  await assert.rejects(pending, { code: "BYBIT_UNAVAILABLE" });
  assert.equal(signal.aborted, true);
});

test("an oversized streaming response is canceled without accumulating the entire body", async () => {
  let canceled = false;
  let chunks = 0;
  const padding = new Uint8Array(64 * 1024).fill(32);
  const quote = new TextEncoder().encode(JSON.stringify({ retCode: 0, result: tickers(), time: EXCHANGE_TIME }));
  const body = new ReadableStream({
    pull(controller) {
      if (chunks++ < 33) {
        controller.enqueue(padding);
        return;
      }
      controller.enqueue(quote);
      controller.close();
    },
    cancel() { canceled = true; }
  });
  const client = new BybitClient({ fetch: async () => new Response(body) });
  await assert.rejects(client.quote("spot"), { code: "BYBIT_INVALID_RESPONSE" });
  assert.equal(canceled, true);
});
