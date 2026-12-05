"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { BybitClient } = require("../backend/bybit");

const NOW = 1795200000000;
const credentials = { key: "mock-demo-trade-key", secret: "mock-demo-trade-secret" };
const linkId = "poloqp_demo_test_1";
const orderId = "1234567890";
const payload = (result, retCode = 0) => Response.json({ retCode, result, time: NOW });
const record = patch => ({
  symbol: "BTCUSDT", orderId, orderLinkId: linkId, orderStatus: "New",
  cumExecQty: "0", avgPrice: "", updatedTime: String(NOW), ...patch
});

function clientWith(read, options = {}) {
  const calls = [];
  const clockCalls = [];
  const client = new BybitClient({
    now: () => NOW, monotonicNow: () => NOW, ...options,
    fetch: async (input, init) => {
      const url = new URL(input);
      assert.equal(url.origin, "https://api-demo.bybit.com");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "omit");
      const headers = new Headers(init.headers);
      if (url.pathname === "/v5/market/time") {
        clockCalls.push(url.href);
        assert.equal(init.method, "GET");
        assert.equal(init.body, undefined);
        assert.equal(headers.has("x-bapi-api-key"), false);
        return payload({});
      }
      calls.push({ url, init });
      const signed = init.method === "POST" ? init.body : url.search.slice(1);
      const signature = createHmac("sha256", credentials.secret).update(String(NOW) + credentials.key + "5000" + signed).digest("hex");
      assert.equal(headers.get("x-bapi-api-key"), credentials.key);
      assert.equal(headers.get("x-bapi-sign"), signature);
      assert.equal(headers.get("x-bapi-timestamp"), String(NOW));
      assert.equal(headers.get("x-bapi-recv-window"), "5000");
      return read(url, init, calls.length);
    }
  });
  return { client, calls, clockCalls };
}

test("Demo trading identity requires writable SpotTrade permission and returns only a normalized UID", async () => {
  const { client, calls } = clientWith(() => payload({
    userID: 123456, readOnly: 0, permissions: { Spot: ["SpotTrade"] }, apiKey: credentials.key, secret: "hidden"
  }));
  assert.equal(await client.demoTradingIdentity(credentials), "123456");
  assert.equal(calls[0].url.pathname, "/v5/user/query-api");
  assert.equal(calls[0].init.method, "GET");
  for (const identity of [
    { userID: "123456", readOnly: 1, permissions: { Spot: ["SpotTrade"] } },
    { userID: "123456", readOnly: 0, permissions: { Spot: [] } },
    { userID: "123456", readOnly: "0", permissions: { Spot: ["SpotTrade"] } }
  ]) {
    const f = clientWith(() => payload(identity));
    await assert.rejects(f.client.demoTradingIdentity(credentials), { code: "DEMO_TRADE_PERMISSION_REQUIRED" });
  }
  const invalidUid = clientWith(() => payload({ userID: Number.MAX_SAFE_INTEGER + 1, readOnly: 0, permissions: { Spot: ["SpotTrade"] } }));
  await assert.rejects(invalidUid.client.demoTradingIdentity(credentials), { code: "BYBIT_INVALID_RESPONSE" });
});

test("Demo create signs the exact fixed BTCUSDT unleveraged Limit GTC body and returns an acknowledgement", async () => {
  const { client, calls } = clientWith((url, init) => {
    assert.equal(url.pathname, "/v5/order/create");
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).get("content-type"), "application/json");
    assert.deepEqual(JSON.parse(init.body), {
      category: "spot", symbol: "BTCUSDT", side: "Buy", orderType: "Limit",
      qty: "0.0001", price: "60000.0", timeInForce: "GTC", orderLinkId: linkId, isLeverage: 0, orderFilter: "Order"
    });
    assert.doesNotMatch(init.body, /mock-demo-trade-key|mock-demo-trade-secret/);
    return payload({ orderId, orderLinkId: linkId });
  });
  assert.deepEqual(await client.demoCreateOrder(credentials, { side: "Buy", qty: "0.0001", price: "60000.0", linkId }), { orderId });
  assert.equal(calls.length, 1);
});

test("Demo cancel selects only the fixed symbol and exact persisted link ID", async () => {
  const { client, calls } = clientWith((url, init) => {
    assert.equal(url.pathname, "/v5/order/cancel");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { category: "spot", symbol: "BTCUSDT", orderLinkId: linkId, orderFilter: "Order" });
    return payload({ orderId, orderLinkId: linkId });
  });
  assert.deepEqual(await client.demoCancelOrder(credentials, linkId), { orderId });
  assert.equal(calls.length, 1);
});

test("Demo mutation arguments cannot select an environment, symbol, endpoint or malformed amount", async () => {
  const { client, calls, clockCalls } = clientWith(() => assert.fail("Must not send"));
  const valid = { side: "Buy", qty: "0.0001", price: "60000.0", linkId };
  for (const patch of [
    { symbol: "ETHUSDT" }, { environment: "live" }, { endpoint: "/v5/order/create" },
    { qty: "1e-4" }, { qty: "-1" }, { qty: "0" }, { price: "Infinity" }, { side: "long" },
    { linkId: "wrong/id" }, { linkId: "a".repeat(37) }
  ]) {
    await assert.rejects(client.demoCreateOrder(credentials, { ...valid, ...patch }), { code: "VALIDATION_ERROR" });
  }
  await assert.rejects(client.demoCreateOrder(null, valid), { code: "DEMO_AUTH" });
  await assert.rejects(client.demoCancelOrder(credentials, ""), { code: "VALIDATION_ERROR" });
  assert.equal(calls.length, 0);
  assert.equal(clockCalls.length, 0);
});

test("Demo lookup reads realtime first and only then history, verifying exact order identity and execution", async () => {
  const { client, calls } = clientWith((url, init, index) => {
    assert.equal(init.method, "GET");
    assert.equal(url.searchParams.get("category"), "spot");
    assert.equal(url.searchParams.get("symbol"), "BTCUSDT");
    assert.equal(url.searchParams.get("orderLinkId"), linkId);
    assert.equal(url.pathname, index === 1 ? "/v5/order/realtime" : "/v5/order/history");
    return payload({ category: "spot", nextPageCursor: "", list: index === 1 ? [] : [
      record({ orderStatus: "PartiallyFilled", cumExecQty: "0.00005", avgPrice: "61000.1" })
    ] });
  });
  assert.deepEqual(await client.demoFindOrder(credentials, linkId), {
    orderId, status: "PartiallyFilled", filledQty: "0.00005", avgPrice: "61000.1", updatedAt: NOW
  });
  assert.equal(calls.length, 2);
  const empty = clientWith(() => payload({ category: "spot", nextPageCursor: "", list: [] }));
  assert.equal(await empty.client.demoFindOrder(credentials, linkId), null);
  assert.equal(empty.calls.length, 2);
});

test("Demo lookup rejects mismatched, duplicated, malformed and unknown order records", async () => {
  for (const list of [
    [record({ symbol: "ETHUSDT" })], [record({ orderLinkId: "another" })], [record(), record()],
    [record({ orderStatus: "Unknown" })], [record({ cumExecQty: "-1" })],
    [record({ cumExecQty: "1", avgPrice: "" })], [record({ updatedTime: "not a time" })]
  ]) {
    const f = clientWith(() => payload({ category: "spot", nextPageCursor: "", list }));
    await assert.rejects(f.client.demoFindOrder(credentials, linkId), { code: "BYBIT_INVALID_RESPONSE" });
  }
  const unfilled = clientWith(() => payload({ category: "spot", nextPageCursor: "", list: [record()] }));
  assert.equal((await unfilled.client.demoFindOrder(credentials, linkId)).avgPrice, null);
});

test("mutation acknowledgement failures and unknown transport outcomes never claim a confirmed rejection or retry", async () => {
  for (const fail of [
    () => payload({ orderId, orderLinkId: "another" }),
    () => payload({ orderLinkId: linkId }),
    () => payload({}, 10016),
    () => payload({}, 170141),
    () => payload({}, 170146),
    () => { throw new Error("private credential diagnostic"); },
    () => new Response("private", { status: 500 })
  ]) {
    const f = clientWith(fail);
    await assert.rejects(f.client.demoCreateOrder(credentials, { side: "Sell", qty: "0.0001", price: "60000", linkId }),
      error => error.code !== "DEMO_ORDER_REJECTED" && !error.message.includes("private"));
    assert.equal(f.calls.length, 1);
  }
});

test("only explicit create parameter and balance rejections are determinate, with safe numeric codes", async () => {
  for (const code of [170121, 170124, 170130, 170131, 170132, 170133, 170134, 170136, 170137, 170140]) {
    const f = clientWith(() => payload({}, code));
    await assert.rejects(f.client.demoCreateOrder(credentials, { side: "Buy", qty: "0.0001", price: "60000", linkId }),
      error => error.code === "DEMO_ORDER_REJECTED" && error.exchangeCode === code);
    assert.equal(f.calls.length, 1);
    const cancel = clientWith(() => payload({}, code));
    await assert.rejects(cancel.client.demoCancelOrder(credentials, linkId), error => error.code !== "DEMO_ORDER_REJECTED");
  }
});

test("aborted and timed-out Demo requests do not retry or manufacture a final order state", async () => {
  const controller = new AbortController();
  controller.abort();
  const stopped = clientWith(() => assert.fail("An aborted request must not send"));
  await assert.rejects(stopped.client.demoCreateOrder(credentials,
    { side: "Buy", qty: "0.0001", price: "60000", linkId }, { signal: controller.signal }), { code: "BYBIT_UNAVAILABLE" });
  assert.equal(stopped.calls.length, 0);
  assert.equal(stopped.clockCalls.length, 0);
  const waiting = clientWith(() => new Promise(() => {}), { timeoutMs: 10 });
  await assert.rejects(waiting.client.demoCreateOrder(credentials,
    { side: "Buy", qty: "0.0001", price: "60000", linkId }), { code: "BYBIT_UNAVAILABLE" });
  assert.equal(waiting.calls.length, 1);
});

test("public order rules preserve exact decimals and cannot return mismatched or invalid instruments", async () => {
  const rules = {
    symbol: "BTCUSDT", status: "Trading", baseCoin: "BTC", quoteCoin: "USDT", symbolType: "",
    lotSizeFilter: { basePrecision: "0.000001", minOrderAmt: "5", maxOrderAmt: "0", maxLimitOrderQty: "230.00" },
    priceFilter: { tickSize: "0.1" }
  };
  for (const [item, valid] of [
    [rules, true], [{ ...rules, symbol: "ETHUSDT" }, false],
    [{ ...rules, priceFilter: { tickSize: "0" } }, false]
  ]) {
    const client = new BybitClient({ fetch: async (input, init) => {
      assert.equal(input, "https://api.bybit.com/v5/market/instruments-info?category=spot&symbol=BTCUSDT");
      assert.equal(init.method, "GET");
      assert.equal(new Headers(init.headers).has("x-bapi-api-key"), false);
      return payload({ category: "spot", list: [item] });
    } });
    if (valid) assert.deepEqual(await client.spotOrderRules(), { tickSize: "0.1", basePrecision: "0.000001", minOrderAmt: "5", maxLimitOrderQty: "230" });
    else await assert.rejects(client.spotOrderRules(), { code: "BYBIT_INVALID_RESPONSE" });
  }
});

test("manual GTC reconciliation verifies the saved ticket and searches the available Demo history window", async () => {
  const createdAt = NOW - 6 * 86400000;
  const expected = { side: "Buy", qty: "0.001", price: "60000", orderId, createdAt };
  const row = record({ side: "Buy", qty: "0.00100", price: "60000.0", orderType: "Limit", timeInForce: "GTC",
    isLeverage: "0", createdTime: String(createdAt), orderStatus: "Filled", cumExecQty: "0.001", avgPrice: "59995.3" });
  const f = clientWith(url => {
    const start = Number(url.searchParams.get("startTime")), end = Number(url.searchParams.get("endTime"));
    const found = url.pathname.endsWith("/history") && start > 0 && start <= createdAt && end >= createdAt && end - start <= 7 * 86400000;
    return payload({ category: "spot", list: found ? [row] : [] });
  });
  assert.equal((await f.client.demoFindOrder(credentials, linkId, { expected }))?.status, "Filled");
  const old = clientWith(url => {
    if (url.pathname.endsWith("/history")) {
      assert.equal(Number(url.searchParams.get("startTime")), NOW - 7 * 86400000);
      assert.equal(Number(url.searchParams.get("endTime")), NOW);
    }
    return payload({ category: "spot", list: [] });
  });
  assert.equal(await old.client.demoFindOrder(credentials, linkId, { expected: { ...expected, createdAt: NOW - 14 * 86400000 } }), null);
  assert.equal(old.calls.length, 2);
  for (const patch of [{ side: "Sell" }, { qty: "0.002" }, { price: "60001" }, { timeInForce: "IOC" },
    { orderType: "Market" }, { isLeverage: "1" }, { avgPrice: "60000.01" }, { orderId: "another" }]) {
    const mismatch = clientWith(() => payload({ category: "spot", list: [{ ...row, ...patch }] }));
    await assert.rejects(mismatch.client.demoFindOrder(credentials, linkId, { expected }), { code: "BYBIT_INVALID_RESPONSE" });
  }
});
