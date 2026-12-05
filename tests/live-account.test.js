"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { BybitClient } = require("../backend/bybit");

const now = 1795200000000;
const credentials = { key: "fake-read-only-key", secret: "fake-secret" };
const respond = result => Response.json({ retCode: 0, time: now, result });
const wallet = { list: [{ accountType: "UNIFIED", totalEquity: "1234.50",
  coin: [{ coin: "USDT", walletBalance: "1200.25", equity: "1234.50" }] }] };
const position = (symbol, side = "Buy") => ({
  symbol, side, size: "1.25", avgPrice: "2000", markPrice: "2010", unrealisedPnl: "12.5"
});

function liveClient(fetch) {
  return new BybitClient({ now: () => now, monotonicNow: () => now, fetch: async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api.bybit.com");
    if (url.pathname !== "/v5/market/time") return fetch(input, init);
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(new Headers(init.headers).has("x-bapi-api-key"), false);
    return respond({});
  } });
}

test("Live uses its fixed host for GETs and follows bounded USDT position pages", async () => {
  const calls = [];
  const client = liveClient(async (input, init) => {
    const url = new URL(input);
    const endpoint = url.pathname + url.search;
    calls.push(endpoint);
    assert.equal(url.origin, "https://api.bybit.com");
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-bapi-api-key"), credentials.key);
    const expected = createHmac("sha256", credentials.secret).update(String(now) + credentials.key + "5000" + url.search.slice(1)).digest("hex");
    assert.equal(headers.get("x-bapi-sign"), expected);
    if (url.pathname === "/v5/user/query-api") return respond({ readOnly: 1 });
    if (url.pathname === "/v5/account/wallet-balance") return respond(wallet);
    assert.equal(url.pathname, "/v5/position/list");
    assert.equal(url.searchParams.get("settleCoin"), "USDT");
    assert.equal(url.searchParams.get("limit"), "200");
    return respond({ category: "linear", nextPageCursor: url.searchParams.has("cursor") ? "" : "next/page+one",
      list: [position(url.searchParams.has("cursor") ? "SOLUSDT" : "ETHUSDT")] });
  });
  const result = await client.liveAccount(credentials);
  assert.equal(result.equityUsd, "1234.50");
  assert.deepEqual(result.positions.map(p => p.symbol), ["ETHUSDT", "SOLUSDT"]);
  assert.equal(calls[0], "/v5/user/query-api");
  assert.equal(calls.length, 4);
  assert.doesNotMatch(JSON.stringify(result), /fake-read-only-key|fake-secret/);
});

test("Live accepts a trading-enabled key exclusively for GET account reads", async () => {
  const calls = [];
  const client = liveClient(async (input, init) => {
    calls.push(input);
    assert.equal(init.method, "GET");
    assert.equal(new URL(input).origin, "https://api.bybit.com");
    assert.equal(init.body, undefined);
    if (input.includes("/query-api")) return respond({ readOnly: 0 });
    if (input.includes("/wallet-balance")) return respond(wallet);
    return respond({ category: "linear", list: [], nextPageCursor: "" });
  });
  const result = await client.liveAccount(credentials);
  assert.equal(result.equityUsd, "1234.50");
  assert.equal(calls.length, 3);
});

test("Live rejects unknown permission flags and missing or invalid credentials before reading private account data", async () => {
  for (const flag of [undefined, null, true, false, "0", "1", -1, 2]) {
    const calls = [];
    const client = liveClient(async input => {
      calls.push(input);
      return respond({ readOnly: flag });
    });
    await assert.rejects(client.liveAccount(credentials), { code: "BYBIT_INVALID_RESPONSE" });
    assert.equal(calls.length, 1);
  }
  const calls = [];
  const client = new BybitClient({ fetch: async input => { calls.push(input); return respond({}); } });
  for (const value of [null, { key: "valid", secret: "" }, { key: "bad key", secret: "valid" }]) {
    await assert.rejects(client.liveAccount(value), { code: "LIVE_AUTH" });
  }
  assert.equal(calls.length, 0);
});

test("Live accepts dated USDT futures alongside perpetual positions", async () => {
  const client = liveClient(async input => {
    if (input.includes("/query-api")) return respond({ readOnly: 1 });
    if (input.includes("/wallet-balance")) return respond(wallet);
    return respond({ category: "linear", nextPageCursor: "", list: [
      position("BTCUSDT-21FEB25"), position("ETHUSDT")
    ] });
  });
  const result = await client.liveAccount(credentials);
  assert.deepEqual(result.positions.map(item => item.symbol), ["BTCUSDT-21FEB25", "ETHUSDT"]);
  assert.equal(result.equityUsd, "1234.50");
});

test("Live rejects repeated cursors, foreign settlement, duplicate positions and malformed price numbers", async () => {
  for (const page of [
    { category: "linear", nextPageCursor: "same", list: [position("ETHUSDT")] },
    { category: "linear", nextPageCursor: "", list: [position("BTCUSDC")] },
    { category: "linear", nextPageCursor: "", list: [position("ETHUSDT"), position("ETHUSDT")] },
    { category: "linear", nextPageCursor: "", list: [{ ...position("ETHUSDT"), markPrice: "0" }] }
  ]) {
    const client = liveClient(async input => {
      if (input.includes("/query-api")) return respond({ readOnly: 1 });
      if (input.includes("/wallet-balance")) return respond(wallet);
      return respond(page);
    });
    await assert.rejects(client.liveAccount(credentials), { code: "BYBIT_INVALID_RESPONSE" });
  }
});

test("Live authentication failures retain their environment and do not fall back to Demo", async () => {
  for (const failure of [
    () => new Response("", { status: 401 }),
    ...[-2015, -1, 10004, 10005, 10007, 10010, 33004]
      .map(retCode => () => Response.json({ retCode, time: now, result: {} }))
  ]) {
    const calls = [];
    const client = liveClient(async url => { calls.push(url); return failure(); });
    await assert.rejects(client.liveAccount(credentials), { code: "LIVE_AUTH" });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].startsWith("https://api.bybit.com/"));
  }
});

test("Live numeric key-environment failures give Live guidance at every read stage without retries or upstream details", async () => {
  const endpoints = ["/v5/user/query-api", "/v5/account/wallet-balance", "/v5/position/list"];
  for (const failedEndpoint of endpoints) {
    const calls = [];
    const client = liveClient(async (input, init) => {
      const url = new URL(input);
      calls.push(url.pathname);
      assert.equal(url.origin, "https://api.bybit.com");
      assert.equal(init.method, "GET");
      assert.equal(init.body, undefined);
      assert.equal(init.redirect, "error");
      assert.equal(new Headers(init.headers).get("x-bapi-api-key"), credentials.key);
      if (url.pathname === failedEndpoint) {
        return Response.json({ retCode: 10003, retMsg: credentials.key + credentials.secret, time: now, result: {} });
      }
      if (url.pathname === "/v5/user/query-api") return respond({ readOnly: 1 });
      return respond(wallet);
    });
    await assert.rejects(client.liveAccount(credentials), error => {
      assert.equal(error.code, "LIVE_KEY_ENVIRONMENT");
      assert.equal(error.message, "Bybit Live nie zaakceptował klucza. Sprawdź, czy klucz jest poprawny i pochodzi z właściwego środowiska Live oraz regionu konta.");
      assert.equal(error.cause, undefined);
      assert.equal(error.exchangeCode, undefined);
      assert.doesNotMatch(String(error) + JSON.stringify(error), /fake-read-only-key|fake-secret|Demo Trading/);
      return true;
    });
    assert.deepEqual(calls, endpoints.slice(0, endpoints.indexOf(failedEndpoint) + 1));
  }
});
