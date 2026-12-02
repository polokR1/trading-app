"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { createPaperRuntime, publicMarketFetch } = require("../src/main/js/android-paper.cjs");
const { Store } = require("../../backend/store");
const { figures, initialize, openPosition, validate } = require("../../backend/futures-portfolio");
const backend = join(__dirname, "../../backend");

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
      minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize: 8, maxHoldMinutes: 60,
      dailyProfitTargetPct: 0, dailyGoalAction: "pause"
    });
    assert.deepEqual(initial.futures.settings, {
      minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize: 8, maxHoldMinutes: 60
    });
    const spot = {
      minTurnover: 2_500_000, maxSpreadPct: 0.15, analysisSize: 12, maxHoldMinutes: 75,
      dailyProfitTargetPct: 1.25, dailyGoalAction: "observe"
    };
    const futures = { minTurnover: 5_000_000, maxSpreadPct: 0.08, analysisSize: 6, maxHoldMinutes: 150 };
    paper.saveSettings("spot", spot);
    paper.saveRisk("spot", "medium");
    assert.deepEqual(paper.snapshot().futures, initial.futures);
    paper.saveSettings("futures", futures);
    paper.saveRisk("futures", "high");
    assert.equal(paper.snapshot().ticks, 0);
    assert.deepEqual(requests, []);
    assert.deepEqual(paper.snapshot().spot.settings, spot);
    assert.deepEqual(paper.snapshot().futures.settings, futures);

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
  const ticker = { symbol: "BTCUSDT", bid: 99.99, ask: 100, mark: 100, nextFundingAt: now + 60_000 };
  const seeded = initialize();
  assert.ok(openPosition(seeded, ticker, figures(seeded, new Map()), Math.floor(entered / 900_000) * 900_000,
    entered, "long", { qtyStep: 0.001, minOrderQty: 0.001, minNotional: 5 }));
  validate(seeded);
  const store = new Store(root, "paper-futures");
  try { store.save(seeded, 0, { type: "open-position", market: "futures" }); }
  finally { store.close(); }
  const fetch = async input => {
    const url = new URL(input);
    const list = url.pathname.endsWith("/tickers") ? [{ symbol: "BTCUSDT", lastPrice: "50", markPrice: "50",
      bid1Price: "49.99", ask1Price: "50", turnover24h: "20000000", fundingRate: "0.0001",
      nextFundingTime: String(now + 60_000) }] : [];
    return Response.json({ retCode: 0, time: Date.now(), result: { category: "linear", list } });
  };
  const empty = { spotOpened: 0, spotClosed: 0, futuresOpened: 0, futuresClosed: 0, drawdown: false };
  paper = createPaperRuntime(root, { fetch, backend });
  assert.deepEqual(paper.drainAlerts(), empty);
  const before = paper.snapshot().futures;
  assert.equal(before.positions, 1);
  assert.equal(before.openPositions[0].symbol, "BTCUSDT");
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
  assert.equal(closed.symbol, "BTCUSDT");
  assert.equal(closed.side, "long");
  assert.ok(Math.abs(closed.gross - closed.fees + closed.funding + closed.adjustment - closed.net) < 1e-8);
  assert.equal(paper.snapshot().futures.halt, "drawdown");
  assert.deepEqual(paper.drainAlerts(), { ...empty, futuresClosed: 1, drawdown: true });
  assert.deepEqual(paper.drainAlerts(), empty);
  paper.close();
  paper = createPaperRuntime(root, { fetch, backend });
  assert.equal(paper.snapshot().futures.trades, 1);
  assert.deepEqual(paper.snapshot().futures.closedTrades, [closed]);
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
