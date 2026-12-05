"use strict";

const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const test = require("node:test");
const { BybitClient } = require("../backend/bybit");

const SERVER_NOW = 1796230902000;
const CREDS = { key: "test-key", secret: "test-secret" };
const LIVE_ORIGIN = "https://api.bybit.com";
const DEMO_ORIGIN = "https://api-demo.bybit.com";
const WINDOW = "5000";
const LINK_ID = "clock-regression-1";
const ORDER = { symbol: "ETHUSDT", side: "Buy", qty: "0.01", price: "3000", linkId: LINK_ID, reduceOnly: false };

const reply = (result = {}, retCode = 0, time = SERVER_NOW) => Response.json({ retCode, result, time });
const identity = () => reply({ readOnly: 0, userID: "123", permissions: { Spot: ["SpotTrade"], ContractTrade: ["Order", "Position"] } });
const acknowledgement = () => reply({ orderId: "order-123", orderLinkId: LINK_ID });

function fixture(respond, { skew = 1305 } = {}) {
  const calls = [];
  let wall = SERVER_NOW + skew;
  let monotonic = 100;
  const client = new BybitClient({
    now: () => wall,
    monotonicNow: () => monotonic,
    async fetch(input, request) {
      const url = new URL(input);
      const headers = new Headers(request.headers);
      const call = { url, request, headers };
      calls.push(call);
      return respond(call);
    }
  });
  return {
    client, calls,
    advance(ms) { wall += ms; monotonic += ms; },
    adjustWall(ms) { wall += ms; }
  };
}

function assertSigned(call, time) {
  const { url, request, headers } = call;
  assert.equal(headers.get("x-bapi-timestamp"), String(time));
  assert.equal(headers.get("x-bapi-recv-window"), WINDOW);
  assert.equal(headers.get("x-bapi-sign"), createHmac("sha256", CREDS.secret)
    .update(String(time) + CREDS.key + WINDOW + (request.body ?? url.search.slice(1))).digest("hex"));
}

test("synchronizes before parallel signed reads, caches per origin and signs a Futures order with Bybit time", async () => {
  const f = fixture(call => {
    if (call.url.pathname === "/v5/market/time") {
      assert.equal(call.request.method, "GET");
      assert.equal(call.request.credentials, "omit");
      assert.equal(call.headers.has("x-bapi-api-key"), false);
      assert.equal(call.headers.has("x-bapi-sign"), false);
      assert.equal(call.request.body, undefined);
      f.advance(100);
      return reply({}, 0, SERVER_NOW + 50);
    }
    return call.request.method === "GET" ? identity() : acknowledgement();
  });
  await Promise.all([
    f.client.tradingIdentity("live-trading", "spot", CREDS),
    f.client.tradingIdentity("live-trading", "futures", CREDS)
  ]);
  assert.deepEqual(f.calls.map(call => call.url.pathname), ["/v5/market/time", "/v5/user/query-api", "/v5/user/query-api"]);
  assertSigned(f.calls[1], SERVER_NOW + 100);
  assertSigned(f.calls[2], SERVER_NOW + 100);
  f.advance(10);
  await f.client.tradingSubmit("live-trading", "futures", CREDS, ORDER);
  assertSigned(f.calls[3], SERVER_NOW + 110);
  assert.equal(JSON.parse(f.calls[3].request.body).orderLinkId, LINK_ID);
  await f.client.tradingIdentity("demo-trading", "spot", CREDS);
  assert.deepEqual(f.calls.filter(call => call.url.pathname === "/v5/market/time").map(call => call.url.origin),
    [LIVE_ORIGIN, DEMO_ORIGIN]);
});

test("refreshes on a changed device clock and refreshes once after a Bybit timestamp rejection for GET", async () => {
  let samples = 0;
  let reject = false;
  const f = fixture(call => {
    if (call.url.pathname === "/v5/market/time") return reply({}, 0, SERVER_NOW + ++samples);
    return reject ? reply({}, 10002) : identity();
  });
  await f.client.tradingIdentity("live-trading", "spot", CREDS);
  f.adjustWall(-500);
  await f.client.tradingIdentity("live-trading", "spot", CREDS);
  assert.equal(samples, 2);
  reject = true;
  const count = f.calls.length;
  await assert.rejects(f.client.tradingIdentity("live-trading", "spot", CREDS), {
    code: "BYBIT_TIME_SYNC", exchangeCode: 10002
  });
  assert.deepEqual(f.calls.slice(count).map(call => call.url.pathname),
    ["/v5/user/query-api", "/v5/market/time", "/v5/user/query-api"]);
  assertSigned(f.calls[count + 2], SERVER_NOW + 3);
});

test("recovers a GET with a fresh timestamp after the previous sample expires or Bybit rejects it", async () => {
  let samples = 0;
  let server = SERVER_NOW;
  const f = fixture(call => {
    if (call.url.pathname === "/v5/market/time") return reply({}, 0, server + ++samples);
    if (samples === 2) return reply({}, 10002);
    return identity();
  });
  await f.client.tradingIdentity("live-trading", "spot", CREDS);
  server += 60_000;
  f.advance(60_000);
  assert.deepEqual(await f.client.tradingIdentity("live-trading", "spot", CREDS), { uid: "123" });
  assert.deepEqual(f.calls.map(call => call.url.pathname),
    ["/v5/market/time", "/v5/user/query-api", "/v5/market/time", "/v5/user/query-api", "/v5/market/time", "/v5/user/query-api"]);
  assertSigned(f.calls[5], server + 3);
});

test("does not submit without a valid clock sample or replay a POST with a clock or transport error", async () => {
  const unavailable = fixture(() => reply({}, 0, -1));
  await assert.rejects(unavailable.client.tradingSubmit("live-trading", "spot", CREDS, ORDER), { code: "BYBIT_TIME_SYNC" });
  assert.deepEqual(unavailable.calls.map(call => call.request.method), ["GET"]);
  const slow = fixture(() => { slow.advance(1400); return reply(); });
  await assert.rejects(slow.client.tradingSubmit("live-trading", "spot", CREDS, ORDER), { code: "BYBIT_TIME_SYNC" });
  assert.deepEqual(slow.calls.map(call => call.request.method), ["GET"]);

  for (const [result, expected] of [[reply({}, 10002), { code: "BYBIT_TIME_SYNC", exchangeCode: 10002 }],
    [reply({}, "10002"), { code: "BYBIT_INVALID_RESPONSE" }],
    [new Response("", { status: 503 }), { code: "BYBIT_UNAVAILABLE" }]]) {
    const f = fixture(call => call.request.method === "GET" ? reply() : result);
    await assert.rejects(f.client.tradingSubmit("live-trading", "spot", CREDS, ORDER), expected);
    assert.deepEqual(f.calls.map(call => call.request.method), ["GET", "POST"]);
  }
});

test("late timestamp rejection from a parallel read cannot invalidate a replacement clock sample", async () => {
  let samples = 0;
  let reads = 0;
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const bothStarted = Promise.withResolvers();
  const f = fixture(call => {
    if (call.url.pathname === "/v5/market/time") return reply({}, 0, SERVER_NOW + ++samples);
    if (++reads === 1) return first.promise;
    if (reads === 2) {
      bothStarted.resolve();
      return second.promise;
    }
    return identity();
  });
  const pending = [f.client.tradingIdentity("live-trading", "spot", CREDS),
    f.client.tradingIdentity("live-trading", "futures", CREDS)];
  await bothStarted.promise;
  first.resolve(reply({}, 10002));
  assert.deepEqual(await Promise.race(pending), { uid: "123" });
  assert.equal(samples, 2);
  second.resolve(reply({}, 10002));
  assert.deepEqual(await Promise.all(pending), [{ uid: "123" }, { uid: "123" }]);
  assert.equal(samples, 2);
  const signed = f.calls.filter(call => call.url.pathname === "/v5/user/query-api");
  assert.equal(signed.length, 4);
  for (const call of signed.slice(0, 2)) assertSigned(call, SERVER_NOW + 1);
  for (const call of signed.slice(2)) assertSigned(call, SERVER_NOW + 2);
});

test("a caller can cancel its wait for shared synchronization without cancelling another caller", async () => {
  let finishSync;
  const sync = new Promise(resolve => { finishSync = resolve; });
  const f = fixture(call => call.url.pathname === "/v5/market/time" ? sync : identity());
  const controller = new AbortController();
  const cancelled = f.client.tradingIdentity("live-trading", "spot", CREDS, { signal: controller.signal });
  const other = f.client.tradingIdentity("live-trading", "spot", CREDS);
  controller.abort();
  await assert.rejects(cancelled, { code: "BYBIT_UNAVAILABLE" });
  finishSync(reply());
  assert.deepEqual(await other, { uid: "123" });
  assert.deepEqual(f.calls.map(call => call.url.pathname), ["/v5/market/time", "/v5/user/query-api"]);
});
