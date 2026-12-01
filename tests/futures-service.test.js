"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { TradingService } = require("../backend/service");
const { Store } = require("../backend/store");
test("Futures Paper has its own persisted book with a fixed identity", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-futures-store-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new Store(root, "paper-futures");
  try {
    store.save({ environment: "paper-futures" }, 0, { type: "initialize" });
    assert.equal(store.load().snapshot.environment, "paper-futures");
    assert.throws(() => store.save({ environment: "live" }, 1, { type: "update" }), { code: "STORE_INVALID" });
  } finally { store.close(); }
});
test("Futures automatic commands are isolated from Spot and cannot target Demo or Live", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-futures-service-"));
  const service = new TradingService(root);
  t.after(() => { service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const command = type => ({ type, environment: "paper-futures" });
  assert.equal(service.dispatch(command("futuresAutoSnapshot")).running, false);
  assert.equal(service.dispatch(command("futuresAutoStart")).running, true);
  assert.equal(service.autoPaper.running, false);
  service.dispatch(command("futuresAutoStop"));
  assert.equal(service.dispatch({ ...command("futuresAutoConfigure"), risk: "medium" }).risk, "medium");
  assert.equal(service.autoPaper.state.risk, "low");
  for (const type of ["futuresAutoSnapshot", "futuresAutoStart", "futuresAutoStop"]) {
    for (const environment of ["live", "bybit-demo", "paper-auto"]) {
      assert.throws(() => service.dispatch({ type, environment }), { code: "VALIDATION_ERROR" });
    }
  }
  assert.throws(() => service.dispatch({ ...command("futuresAutoStart"), host: "https://example.com" }), { code: "VALIDATION_ERROR" });
  assert.equal(service.snapshot("live").capabilities.canTrade, false);
});

test("the Futures loss-limit reset has its own confirmed Paper-only command", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-futures-risk-reset-"));
  const service = new TradingService(root);
  t.after(() => { service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  service.futuresPaper.commit({ ...service.futuresPaper.state, halt: "drawdown" }, "risk-limit");
  const before = structuredClone(service.futuresPaper.state);
  const command = { type: "futuresAutoNewRiskSession", environment: "paper-futures", confirmed: true };
  for (const invalid of [
    { type: command.type, environment: command.environment },
    { ...command, confirmed: false }, { ...command, confirmed: "true" },
    { ...command, extra: true },
    ...["paper-auto", "live", "bybit-demo"].map(environment => ({ ...command, environment }))
  ]) {
    assert.throws(() => service.dispatch(invalid), { code: "VALIDATION_ERROR" });
    assert.deepEqual(service.futuresPaper.state, before);
  }
  const blocked = service.dispatch({ type: "futuresAutoStart", environment: "paper-futures" });
  assert.equal(blocked.running, false);
  assert.equal(blocked.halt, "drawdown");
  const resumed = service.dispatch(command);
  assert.equal(resumed.running, true);
  assert.equal(resumed.halt, null);
  assert.equal(service.autoPaper.running, false);
  assert.equal(service.snapshot("live").capabilities.canTrade, false);
});

test("both running books rotate through liquid pairs and a rate limit preserves the pending batch", async t => {
  const temp = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, "poloqp-scan-rotation-"));
  let now = Date.parse("2026-11-25T10:07:00Z");
  let failFuturesCatalog = false;
  const bar = 15 * 60_000;
  const symbols = Array.from({ length: 10 }, (_, index) => "ASSET" + (index + 1) + "USDT");
  let ranking = [...symbols];
  const reads = { spot: [], futures: [] };
  function tickers() {
    return { time: now, tickers: ranking.map((symbol, index) => ({
      symbol, bid: 99.99, ask: 100.01, price: 100, mark: 100, turnover: 20_000_000 - index * 1000,
      fundingRate: 0, nextFundingAt: now + 480 * 60_000
    })) };
  }
  function instruments() {
    return { time: now, instruments: symbols.map(symbol => ({
      symbol, base: symbol.slice(0, -4), quote: "USDT", settle: "USDT", fundingIntervalMinutes: 480,
      tickSize: 0.01, qtyStep: 0.001, minOrderQty: 0.001, minNotional: 5
    })) };
  }
  function candles(market, symbol) {
    reads[market].push(symbol);
    const openBar = Math.floor(now / bar) * bar;
    return { time: now, candles: Array.from({ length: 300 }, (_, index) => ({
      time: openBar - (300 - index) * bar, open: 100, high: 100, low: 100, close: 100, turnover: 10_000
    })) };
  }
  const bybit = {
    spotTickers: tickers, linearTickers: tickers, spotInstruments: instruments,
    linearInstruments() {
      if (failFuturesCatalog) throw Object.assign(new Error("Rate limited"), { code: "BYBIT_RATE_LIMITED" });
      return instruments();
    },
    spotCandles: symbol => candles("spot", symbol),
    linearCandles: symbol => candles("futures", symbol),
    spotNews: () => ({ time: now, news: [] })
  };
  const service = new TradingService(root, { bybit, now: () => now, monotonicNow: () => now });
  t.after(() => {
    service.close();
    assert.equal(path.dirname(root), temp);
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function scanMinute(delta) {
    now += delta;
    reads.spot.length = reads.futures.length = 0;
    for (let step = 0; step < 6; step++) {
      service.tick();
      await new Promise(resolve => setImmediate(resolve));
    }
    return { spot: [...reads.spot], futures: [...reads.futures] };
  }
  const spot = type => ({ type, environment: "paper-auto" });
  const futures = type => ({ type, environment: "paper-futures" });
  service.dispatch(spot("autoStart"));
  service.dispatch(futures("futuresAutoStart"));
  assert.deepEqual(await scanMinute(0), { spot: symbols.slice(0, 8), futures: symbols.slice(0, 8) });

  ranking = [...symbols].reverse();
  failFuturesCatalog = true;
  assert.deepEqual(await scanMinute(60_000), { spot: ranking.slice(0, 2), futures: [] });
  assert.equal(service.dispatch(spot("autoSnapshot")).market.scanned, 10);

  failFuturesCatalog = false;
  assert.deepEqual(await scanMinute(60_000), { spot: ranking.slice(0, 8), futures: ranking.slice(0, 2) });
  assert.equal(service.dispatch(spot("autoSnapshot")).market.scanned, 8);
  const completed = service.dispatch(futures("futuresAutoSnapshot"));
  assert.equal(completed.market.scanned, 10);
  assert.equal(completed.market.analyzed, 2);
  assert.deepEqual(completed.positions, []);

  const following = await scanMinute(60_000);
  assert.deepEqual(following.futures, ranking.slice(0, 8));
  assert.equal(service.dispatch(futures("futuresAutoSnapshot")).market.scanned, 8);
});
