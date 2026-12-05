"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { gzipSync } = require("node:zlib");
const { ReadableStream } = require("node:stream/web");
const { mkdtempSync, rmSync } = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { validateOptions, archiveUrl, readArchive, buildModel, FIVE_MIN_MS, SCALP_BUCKET_MS, MODEL_VERSION } = require("../backend/poloq-history");
const { PoloqTrainer } = require("../backend/poloq-trainer");

const NOW = Date.parse("2026-12-03T09:00:00Z");
const base = { market: "spot", symbol: "ETHUSDT", days: 7,
  endDate: "2026-12-01", horizonMinutes: 15, costPct: .2 };
const gzipResponse = text => {
  const zip = gzipSync(Buffer.from(text));
  return new Response(new ReadableStream({
    start(controller) { controller.enqueue(zip); controller.close(); }
  }), { status: 200, headers: { "content-length": String(zip.length) } });
};
test("a training queue uses one worker at a time and keeps successful models after a missing archive", t => {
  const workers = [];
  class QueueWorker extends EventEmitter {
    constructor(_, { workerData }) { super(); this.input = workerData.options; workers.push(this); }
    terminate() { return Promise.resolve(0); }
  }
  const root = mkdtempSync(path.join(os.tmpdir(), "poloq-training-queue-"));
  const trainer = new PoloqTrainer(root, { now: () => NOW, WorkerImpl: QueueWorker });
  t.after(() => { trainer.close(); rmSync(root, { recursive: true, force: true }); });
  const { symbol, ...common } = base;
  assert.throws(() => trainer.start({ ...common, symbols: [symbol, symbol] }), { code: "VALIDATION_ERROR" });
  const started = trainer.start({ ...common, symbols: [symbol, "BTCUSDT"] });
  assert.equal(started.queue.current, symbol);
  workers[0].emit("message", { kind: "complete", model: { ...workers[0].input, version: MODEL_VERSION, byHour: [], byTime: [], byWeekHour: [] } });
  assert.equal(workers.length, 1);
  workers[0].emit("exit", 0);
  assert.equal(workers.length, 2);
  assert.equal(trainer.snapshot().queue.current, "BTCUSDT");
  workers[1].emit("message", { kind: "error", code: "TRAIN_MISSING_DAY", message: "Brak dnia." });
  workers[1].emit("exit", 1);
  const snapshot = trainer.snapshot();
  assert.equal(snapshot.state, "partial");
  assert.equal(snapshot.queue.completed, 2);
  assert.deepEqual(snapshot.models.map(m => m.symbol), [symbol]);
  assert.equal(snapshot.queue.failures[0].code, "TRAIN_MISSING_DAY");
});
test("archive options whitelist completed UTC days, a symbol and limited training horizons", () => {
  assert.equal(validateOptions(base, NOW).days, 7);
  for (const days of [1, 3, 7, 30]) assert.equal(validateOptions({ ...base, days }, NOW).days, days);
  assert.throws(() => validateOptions({ ...base, days: 2 }, NOW), { code: "VALIDATION_ERROR" });
  assert.throws(() => validateOptions({ ...base, symbol: "../ETHUSDT" }, NOW), { code: "VALIDATION_ERROR" });
  assert.throws(() => validateOptions({ ...base, endDate: "2026-12-03" }, NOW), { code: "VALIDATION_ERROR" });
  assert.equal(validateOptions({ ...base, endDate: "2026-12-02" }, NOW).endExclusive, Date.parse("2026-12-03T00:00:00Z"));
  assert.throws(() => validateOptions({ ...base, horizonMinutes: 2 }, NOW), { code: "VALIDATION_ERROR" });
  assert.equal(archiveUrl("spot", "ETHUSDT", "2026-12-01"),
    "https://public.bybit.com/spot/ETHUSDT/ETHUSDT_2026-12-01.csv.gz");
  assert.equal(archiveUrl("futures", "ETHUSDT", "2026-12-01"),
    "https://public.bybit.com/trading/ETHUSDT/ETHUSDT2026-12-01.csv.gz");
});

test("archive URLs and training accept one- to 32-character base symbols without coercion", () => {
  const date = "2026-12-01";
  for (const symbol of ["OUSDT", "A".repeat(32) + "USDT"]) {
    assert.equal(validateOptions({ ...base, symbol }, NOW).symbol, symbol);
    assert.equal(archiveUrl("futures", symbol, date),
      "https://public.bybit.com/trading/" + symbol + "/" + symbol + date + ".csv.gz");
  }
  for (const symbol of ["USDT", "A".repeat(33) + "USDT", "oUSDT", "../OUSDT", ["OUSDT"]]) {
    assert.throws(() => validateOptions({ ...base, symbol }, NOW), { code: "VALIDATION_ERROR" });
    assert.throws(() => archiveUrl("futures", symbol, date), { code: "VALIDATION_ERROR" });
  }
  assert.throws(() => archiveUrl("futures", "OUSDT", [date]), { code: "VALIDATION_ERROR" });
});

test("official OUSDT Futures format keeps one-letter base trades in orderflow totals", async () => {
  const date = "2026-12-01";
  // First executions from the public Bybit OUSDT daily archive.
  const input = [
    "timestamp,symbol,side,size,price,tickDirection,trdMatchID,grossValue,homeNotional,foreignNotional,RPI",
    "1796083200.0292,OUSDT,Sell,167,0.5973,ZeroPlusTick,6cbc2609-4377-576c-842a-f092673ec6cf,9.974910000000002e+09,167,99.74910000000001,0",
    "1796083200.0292,OUSDT,Sell,128,0.5973,ZeroPlusTick,bff57a63-f9bb-539b-923e-6a6598fb2afa,7.645440000000001e+09,128,76.4544,1",
    "1796083200.0292,OUSDT,Sell,23,0.5970,MinusTick,46592dfe-b356-5ba1-ad19-c829222bb3cf,1.3731e+09,23,13.731,0",
    "1796083200.0292,OUSDT,Sell,16,0.5970,ZeroMinusTick,ce6e8d35-a66b-5ee6-877b-4a2e3c24c88b,9.552e+08,16,9.552,0",
    "1796083200.2136,OUSDT,Buy,83,0.5972,PlusTick,39d1a0ae-2a83-5b19-b717-aee3f83dd6a7,4.95676e+09,83,49.5676,0"
  ].join("\n");
  const result = await readArchive({ ...base, market: "futures", symbol: "OUSDT" }, date, {
    fetchImpl: async url => {
      assert.equal(url, "https://public.bybit.com/trading/OUSDT/OUSDT2026-12-01.csv.gz");
      return gzipResponse(input);
    }
  });
  const bucket = result.buckets.get(Date.parse(date + "T00:00:00Z"));
  assert.equal(result.records, 5);
  assert.equal(bucket.trades, 4);
  assert.ok(Math.abs(bucket.buyUsdt - 49.5676) < 1e-9);
  assert.ok(Math.abs(bucket.sellUsdt - 123.0321) < 1e-9);
  assert.equal(bucket.lastPrice, .5972);
});
test("spot daily gzip reads actual taker buy/sell notional, excludes RPI, not candles", async () => {
  const date = "2026-12-01", at = Date.parse(date + "T10:00:00Z");
  const input = [
    "id,timestamp,price,volume,side,rpi",
    "1," + (at + 500) + ",100,3,buy,false",
    "2," + (at + 1500) + ",100,1,sell,false",
    "3," + (at + 2500) + ",100,5,buy,true"
  ].join("\n");
  const out = await readArchive(base, date, { fetchImpl: async () => gzipResponse(input) });
  assert.equal(out.records, 3);
  assert.equal(out.buckets.size, 1);
  const bucket = [...out.buckets.values()][0];
  assert.equal(bucket.buyUsdt, 300);
  assert.equal(bucket.sellUsdt, 100);
  assert.equal(bucket.lastPrice, 100);
  assert.equal(bucket.trades, 2);
});
test("Futures archives may be newest-first and record fractional seconds, deduce the latest execution price", async () => {
  const date = "2026-12-01";
  const input = [
    "timestamp,symbol,side,size,price,tickDirection,trdMatchID,grossValue,homeNotional,foreignNotional,RPI",
    "1796126402.125,ETHUSDT,Buy,1,105,ZeroPlusTick,uuid-2,0,1,105,0",
    "1796126401.875,ETHUSDT,Sell,2,100,MinusTick,uuid-1,0,2,200,0"
  ].join("\n");
  const out = await readArchive({ ...base, market: "futures" }, date,
    { fetchImpl: async () => gzipResponse(input) });
  assert.equal(out.buckets.size, 1);
  const bucket = [...out.buckets.values()][0];
  assert.equal(bucket.lastPrice, 105);
  assert.equal(bucket.buyUsdt, 105);
  assert.equal(bucket.sellUsdt, 200);
  assert.equal(bucket.trades, 2);
});
test("unknown archive day is an explicit error and a corrupt gzip is never used", async () => {
  await assert.rejects(() => readArchive(base, "2026-12-01",
    { fetchImpl: async () => new Response(null, { status: 404 }) }), { code: "TRAIN_MISSING_DAY" });
  await assert.rejects(() => readArchive(base, "2026-12-01",
    { fetchImpl: async () => new Response(new Uint8Array([0x33, 0x44, 0x55])) }),
  { code: "TRAIN_DATA_INVALID" });
});
test("Futures retain sub-millisecond timestamps and choose the closing trade in a descending file", async () => {
  const date = "2026-12-01", end = Date.parse("2026-12-02") / 1000;
  const header = "timestamp,symbol,side,size,price,tickDirection,trdMatchID,grossValue,homeNotional,foreignNotional";
  const last = `${end - 1}.9998`;
  const rows = [header,
    `${last},ETHUSDT,Buy,1,105,PlusTick,trade-4,0,1,105`,
    `${last},ETHUSDT,Buy,1,104,PlusTick,trade-3,0,1,104`,
    `${end - 3},ETHUSDT,Sell,2,100,MinusTick,trade-2,0,2,200`,
    `${end - 181},ETHUSDT,Buy,2,98,MinusTick,trade-1,0,2,196`
  ];
  const options = { ...base, market: "futures" };
  const out = await readArchive(options, date, { fetchImpl: async () => gzipResponse(rows.join("\n")) });
  const closingBucket = out.buckets.get(end * 1000 - FIVE_MIN_MS);
  assert.equal(out.buckets.size, 1);
  assert.equal(closingBucket.lastPrice, 105);
  assert.equal(closingBucket.flowBuyUsdt, 209);
  assert.equal(closingBucket.flowSellUsdt, 200);
  assert.equal(closingBucket.flowTrades, 3);
  assert.equal(closingBucket.buyUsdt, 405);
  assert.ok(closingBucket.lastAt < end * 1000);
  await assert.rejects(() => readArchive(options, date,
    { fetchImpl: async () => gzipResponse([...rows, `${end},ETHUSDT,Buy,1,99,PlusTick,other-day,0,1,99`].join("\n")) }),
  { code: "TRAIN_DATA_INVALID" });
});

test("partial HTTP responses cannot be treated as complete archives", async () => {
  const gz = gzipResponse("id,timestamp,price,volume,side\n1,1796083200086,59613.1,0.03,buy");
  await assert.rejects(() => readArchive(base, "2026-12-01",
    { fetchImpl: async () => new Response(gz.body, { status: 206 }) }), { code: "TRAIN_NETWORK" });
});
test("15m non-overlapping orderflow features predict later returns and never label from the entry bucket", () => {
  const start = Date.UTC(2026, 10, 1);
  const buckets = new Map();
  for (let i = 0; i < 30 * 24 * 12; i++) {
    const time = start + i * FIVE_MIN_MS;
    buckets.set(time, { time, flowTrades: 50, flowBuyUsdt: 85000, flowSellUsdt: 15000,
      lastAt: time + FIVE_MIN_MS - 1, lastPrice: 100 * Math.exp(i / 5000) });
  }
  const opts = validateOptions({ ...base, symbol: "ETHUSDT", days: 30,
    endDate: "2026-11-30", costPct: .05 }, NOW);
  const model = buildModel(opts, buckets, NOW);
  assert.equal(model.version, MODEL_VERSION);
  assert.ok(model.totalSamples > 2000);
  assert.ok(model.trainSamples > 1000);
  assert.ok(model.testSamples > 500);
  assert.ok(model.byHour.length > 10);
  assert.ok(model.byWeekHour.length > 20);
  assert.ok(model.byWeekHour.every(row => Number.isInteger(Number(row.kind.slice(4)))
    && ["day-0", "day-1", "day-2", "day-3", "day-4", "day-5", "day-6"].includes(row.kind)));
  assert.equal(model.testNetPct > 0, true);
  assert.ok(model.validatedGroups > 0);
  const model30 = buildModel(validateOptions({ ...base, days: 30,
    endDate: "2026-11-30", costPct: .05, horizonMinutes: 30 }, NOW), buckets, NOW);
  const model60 = buildModel(validateOptions({ ...base, days: 30,
    endDate: "2026-11-30", costPct: .05, horizonMinutes: 60 }, NOW), buckets, NOW);
  assert.ok(model30.totalSamples < model.totalSamples);
  assert.ok(model60.totalSamples < model30.totalSamples);
  assert.ok(model60.testSamples > 100, "long horizons still have a chronological test");
  const missingFuture = new Map([...buckets.entries()].filter(([time]) => time % (60 * 60_000) === 10 * 60_000));
  assert.throws(() => buildModel(opts, missingFuture, NOW), { code: "TRAIN_INSUFFICIENT" });
});
test("scalp archive uses true 15-second buckets and shorter independent forward observations", async () => {
  const date = "2026-12-01", start = Date.parse(date + "T00:00:00Z");
  const lines = ["id,timestamp,price,volume,side"];
  for (let i = 0; i < 400; i++) for (let j = 0; j < 10; j++) {
    lines.push(`${i * 10 + j},${start + i * SCALP_BUCKET_MS + 14_000 + j},${100 + i * .08},2,buy`);
  }
  const opts = validateOptions({ ...base, market: "spot", days: 1, horizonMinutes: 1, endDate: date, costPct: .05 }, NOW);
  const { buckets, records } = await readArchive(opts, date, { fetchImpl: async () => gzipResponse(lines.join("\n")) });
  assert.equal(records, 4000); assert.equal(buckets.size, 400);
  const short = buildModel(opts, buckets, NOW), medium = buildModel({ ...opts, horizonMinutes: 3 }, buckets, NOW);
  assert.equal(short.kind, "scalping"); assert.equal(short.horizonMinutes, 1);
  assert.ok(short.totalSamples > medium.totalSamples && medium.totalSamples > 6);
  assert.equal(short.validatedGroups, 0, "one-day historical report is descriptive");
  assert.ok(short.testNetPct > 0);
});
test("trained model records are versioned and persist through SQLite restarts", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "poloq-history-test-"));
  const books = [];
  t.after(() => {
    for (const book of books) book.close();
    rmSync(root, { force: true, recursive: true });
  });
  const a = new PoloqTrainer(root, { now: () => NOW });
  books.push(a);
  const started = a.snapshot();
  assert.equal(started.state, "idle");
  assert.deepEqual(started.models, []);
  assert.throws(() => a.start({ ...base, days: 99 }), { code: "VALIDATION_ERROR" });
  const cancelled = a.cancel();
  assert.equal(cancelled.state, "idle");
  a.close();
  const b = new PoloqTrainer(root, { now: () => NOW });
  books.push(b);
  assert.deepEqual(b.snapshot().models, []);
});

test("trained models for one- and 32-character bases remain readable after SQLite restart", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "poloq-history-symbols-"));
  const books = [];
  t.after(() => {
    for (const book of books) book.close();
    rmSync(root, { force: true, recursive: true });
  });
  const book = new PoloqTrainer(root, { now: () => NOW });
  books.push(book);
  const symbols = ["OUSDT", "A".repeat(32) + "USDT"];
  const models = symbols.map(symbol => ({
    version: MODEL_VERSION, market: "futures", symbol,
    generatedAt: NOW, byTime: [], byHour: [], byWeekHour: []
  }));
  book.store.save({ environment: "poloq-history", models }, book.revision, { type: "historical-model" });
  book.close();
  const reloaded = new PoloqTrainer(root, { now: () => NOW });
  books.push(reloaded);
  assert.deepEqual(reloaded.snapshot().models.map(model => model.symbol), symbols);
});
test("validated trained profile may grade aligned 3m aggressive flow while past/future model leakage is rejected", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "poloq-historical-grade-"));
  const book = new PoloqTrainer(root, { now: () => NOW });
  t.after(() => { book.close(); rmSync(root, { recursive: true, force: true }); });
  const at = Date.parse("2026-12-02T13:00:00Z");
  const day = new Date(at).getUTCDay();
  const kind = [0,6].includes(day) ? "weekend" : "weekday";
  const group = { kind, hour: 12, side: "long", strength: "high",
    ready: true, edgeNetPct: .45, trainSamples: 23, testSamples: 12,
    testNetPct: .41, testWinRate: .75 };
  const model = { version: MODEL_VERSION, market: "spot", symbol: "ETHUSDT", days: 7,
    endDate: "2026-12-01", endAt: Date.parse("2026-12-02T00:00:00Z"),
    generatedAt: at - 60_000, costPct: .2, byTime: [group], byHour: [], byWeekHour: [],
    totalSamples: 35, trainSamples: 23, testSamples: 12 };
  const next = { environment: "poloq-history", models: [model] };
  book.revision = book.store.save(next, book.revision, { type: "historical-model" });
  book.state = next;
  assert.equal(book.grade("spot", "ETHUSDT", "long", at, .7, .3)?.ready, true);
  assert.equal(book.grade("spot", "ETHUSDT", "short", at, -.7, .3), null);
  assert.equal(book.grade("spot", "ETHUSDT", "long", at, .7, 2)?.ready, false);
  assert.equal(book.grade("spot", "ETHUSDT", "long", model.endAt - 1000, .7, .3), null);
  assert.equal(book.grade("spot", "ETHUSDT", "long", model.endAt + 17 * 86_400_000, .7, .3), null);
});


test("worker progress saves versioned history only after complete and keeps prior model on failure/cancel", t => {
  class FakeWorker extends EventEmitter {
    static latest;
    constructor(_path, options) {
      super();
      this.payload = options.workerData;
      FakeWorker.latest = this;
    }
    terminate() { this.emit("exit", 0); return Promise.resolve(0); }
  }
  const root = mkdtempSync(path.join(os.tmpdir(), "poloq-hist-work-"));
  const books = [];
  t.after(() => {
    for (const book of books) book.close();
    rmSync(root, { force: true, recursive: true });
  });
  let now = NOW;
  const a = new PoloqTrainer(root, { now: () => now, WorkerImpl: FakeWorker });
  books.push(a);
  assert.equal(a.start(base).state, "running");
  const w1 = FakeWorker.latest;
  assert.equal(w1.payload.options.symbol, "ETHUSDT");
  w1.emit("message", { kind: "progress", value: { finished: 3, total: 7,
    date: "2026-11-27", rows: 300000 } });
  assert.equal(a.snapshot().progress.finished, 3);
  assert.equal(a.snapshot().models.length, 0);
  const model = { version: MODEL_VERSION, market: base.market, symbol: base.symbol, days: 7,
    endDate: base.endDate, horizonMinutes: base.horizonMinutes, costPct: base.costPct,
    generatedAt: NOW, endAt: Date.parse("2026-12-02T00:00:00Z"),
    historicalTrades: 500000, totalSamples: 100, trainSamples: 66, testSamples: 30,
    testNetPct: .5, testWinRate: .7, validatedGroups: 1,
    byTime: [], byHour: [], byWeekHour: [] };
  now += 60_000;
  w1.emit("message", { kind: "complete", model });
  w1.emit("exit", 0);
  assert.equal(a.snapshot().state, "complete");
  assert.equal(a.snapshot().models[0].historicalTrades, 500000);
  assert.equal(a.snapshot().models[0].generatedAt, now, "model becomes available at completion");
  assert.equal(a.start({ ...base, days: 3 }).state, "running");
  const w2 = FakeWorker.latest;
  w2.emit("message", { kind: "error", code: "TRAIN_MISSING_DAY", message: "Brak dnia." });
  w2.emit("exit", 1);
  assert.equal(a.snapshot().state, "error");
  assert.equal(a.snapshot().models.length, 1, "failed job must not overwrite previously saved model");
  assert.equal(a.start({ ...base, days: 3 }).state, "running");
  const w3 = FakeWorker.latest;
  w3.emit("message", { kind: "complete", model: { ...model, days: 3,
    totalSamples: 40, trainSamples: 26, testSamples: 12, historicalTrades: 210000 } });
  w3.emit("exit", 0);
  assert.equal(a.snapshot().models.length, 2, "3- and 7-day models remain separately available");
  a.start({ ...base, days: 1 });
  assert.equal(a.cancel().state, "cancelled");
  assert.equal(a.snapshot().models.length, 2, "cancellation never erases trained models");
  a.close();
  const b = new PoloqTrainer(root, { now: () => NOW });
  books.push(b);
  assert.equal(b.snapshot().models.length, 2);
  assert.deepEqual(b.snapshot().models.map(m => m.days), [7, 3]);
  assert.equal(b.snapshot().models[0].historicalTrades, 500000);
});
