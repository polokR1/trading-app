"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { createPaperRuntime, publicMarketFetch } = require("../src/main/js/android-paper.cjs");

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
  assert.equal(requests.length, 1);
});

test("the Android bridge runs the existing Paper models and reopens their SQLite state", async () => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-android-paper-"));
  const requests = [];
  const offline = async input => {
    requests.push(new URL(input).searchParams.get("category"));
    throw new Error("offline");
  };
  const backend = join(__dirname, "../../backend");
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
