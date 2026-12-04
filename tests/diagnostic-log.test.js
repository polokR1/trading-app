"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");

// Removing the logger must fail these assertions, not fail test-file loading.
let DiagnosticLog;
try { ({ DiagnosticLog } = require("../backend/diagnostic-log")); } catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
}
const first = Date.parse("2026-11-24T10:00:00Z");
function fixture(t, options = {}) {
  assert.equal(typeof DiagnosticLog, "function", "a bounded diagnostic logger is available");
  const directory = fs.mkdtempSync(path.join(tmpdir(), "poloqp-diagnostics-"));
  let now = first;
  const log = new DiagnosticLog(directory, { now: () => now, ...options });
  t.after(() => { log.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { log, directory, time(value) { now = value; } };
}
const files = directory => fs.readdirSync(directory).filter(file => /^diagnostics-.*\.jsonl$/.test(file)).sort();
const text = directory => files(directory).map(file => fs.readFileSync(path.join(directory, file), "utf8")).join("");
const entries = directory => text(directory).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));

test("writes a readable session and the actual diagnostic event to local JSONL", t => {
  const { log, directory } = fixture(t);
  assert.equal(log.record("scan-complete", { environment: "paper-auto", total: 400, analyzed: 12, eligible: 0,
    candidates: [{ symbol: "BTCUSDT", reasonCode: "insufficient-edge", netPct: -0.2, eligible: false }] }), true);
  const records = entries(directory);
  assert.equal(records[0].type, "session-start");
  assert.match(records[0].sessionId, /^[a-f0-9-]{36}$/);
  assert.match(records[0].appVersion, /^\d+\.\d+\.\d+$/);
  assert.equal(records[1].time, first);
  assert.equal(records[1].details.candidates[0].reasonCode, "insufficient-edge");
  assert.deepEqual(log.status(), { available: true, directory: path.resolve(directory), lastWriteAt: first, errorCode: null });
});

test("identifies Poloq storage failures and fixed reasons without recording arbitrary payloads", t => {
  const { log, directory } = fixture(t);
  log.record("operation-error", { operation: "strategy-memory", errorCode: "STORAGE_ERROR" });
  log.record("operation-error", { operation: "poloq-history", errorCode: "STORAGE_ERROR" });
  log.record("scan-complete", { candidates: [{ symbol: "OUSDT", eligible: false,
    reasonCode: require("../backend/diagnostic-log").diagnosticReason(
      "Poloq strategy: uczę się skuteczności w tej porze tygodnia (minimum 30 historycznych pomiarów).") }] });
  assert.deepEqual(entries(directory).slice(1).map(entry => entry.details), [
    { operation: "strategy-memory", errorCode: "STORAGE_ERROR" },
    { operation: "poloq-history", errorCode: "STORAGE_ERROR" },
    { candidates: [{ symbol: "OUSDT", eligible: false, reasonCode: "poloq-insufficient-research" }] }
  ]);
});

test("logs high-cost research-input rejection separately from storage errors and common strategy filters", t => {
  const { log, directory } = fixture(t);
  const { diagnosticReason } = require("../backend/diagnostic-log");
  log.record("operation-error", { operation: "poloq-orderflow-save", errorCode: "STORE_INVALID", status: "error" });
  log.record("operation-complete", { operation: "poloq-orderflow-open", status: "ready" });
  log.record("scan-complete", { rejections: [
    { reasonCode: diagnosticReason("Poloq strategy: nieprawidłowe dane lub koszt badania przekracza 5%."), count: 1 },
    { reasonCode: diagnosticReason("Godzina lub dzień poza wybranym filtrem czasu."), count: 10 },
    { reasonCode: diagnosticReason("Brak sygnału strategii trend."), count: 4 }
  ]});
  assert.deepEqual(entries(directory).slice(1).map(r=>r.details), [
    { status: "error", operation: "poloq-orderflow-save", errorCode: "STORE_INVALID" },
    { status: "ready", operation: "poloq-orderflow-open" },
    { rejections: [
      { reasonCode: "poloq-research-input", count: 1 },
      { reasonCode: "calendar-filter", count: 10 },
      { reasonCode: "trend-signal-missing", count: 4 }
    ]}
  ]);
});

test("retains the bounded protection status and flag for exchange heartbeats", t => {
  const { log, directory } = fixture(t);
  log.record("heartbeat", { environment: "demo-trading", market: "futures",
    status: "protecting", protecting: true, running: false });
  assert.deepEqual(entries(directory).at(-1).details, {
    environment: "demo-trading", market: "futures", status: "protecting", protecting: true, running: false
  });
});

test("drops arbitrary fields, raw errors, strings and nested payloads rather than logging secrets", t => {
  const { log, directory } = fixture(t);
  const secret = "SECRET-api-key-signature-header-body";
  const error = Object.assign(new Error(secret), { code: "BYBIT_RATE_LIMITED", token: secret });
  assert.equal(log.record(secret, { reasonCode: secret }), false);
  log.record("scan-error", { environment: secret, risk: secret, operation: secret, reason: secret, error,
    errorCode: secret, status: secret, message: secret, headers: { authorization: secret }, payload: { nested: secret },
    total: secret, elapsedMs: "123456789", candidates: [{ symbol: "BTCUSDT", reason: secret, reasonCode: secret,
      netPct: "123456789", payload: secret, costPct: Infinity }], trade: error });
  log.record("quote-error", { errorCode: "BYBIT_RATE_LIMITED", reasonCode: "stale-quote" });
  const written = text(directory);
  assert.ok(!written.includes(secret));
  assert.ok(!written.includes("123456789"));
  assert.ok(!written.includes("stack"));
  assert.deepEqual(entries(directory).at(-1).details, { errorCode: "BYBIT_RATE_LIMITED", reasonCode: "stale-quote" });
});

test("records only known Bybit read stages and bounded integer return codes", t => {
  const { log, directory } = fixture(t);
  log.record("operation-error", { errorCode: "BYBIT_UNAVAILABLE", readStage: "wallet", exchangeCode: 10001 });
  log.record("operation-error", { errorCode: "BYBIT_UNAVAILABLE", readStage: "private request", exchangeCode: 10001 });
  log.record("operation-error", { errorCode: "BYBIT_UNAVAILABLE", readStage: "wallet", exchangeCode: "10001" });
  assert.deepEqual(entries(directory).slice(1).map(entry => entry.details), [
    { errorCode: "BYBIT_UNAVAILABLE", readStage: "wallet", exchangeCode: 10001 },
    { errorCode: "BYBIT_UNAVAILABLE" },
    { errorCode: "BYBIT_UNAVAILABLE", readStage: "wallet" }
  ]);
});

test("rotates by size and UTC day and retains only its own bounded regular files", t => {
  const { log, directory, time } = fixture(t, { maxBytes: 1500, maxFiles: 3 });
  fs.writeFileSync(path.join(directory, "keep.txt"), "unrelated");
  fs.writeFileSync(path.join(directory, "diagnostics-not-ours.jsonl"), "unrelated");
  for (let index = 0; index < 20; index++) log.record("heartbeat", { total: index,
    candidates: Array.from({ length: 12 }, () => ({ symbol: "BTCUSDT", netPct: 0.1, eligible: false })) });
  assert.equal(files(directory).filter(file => /^diagnostics-\d{4}-\d{2}-\d{2}-\d{6}\.jsonl$/.test(file)).length, 3);
  for (const file of files(directory).filter(file => /^diagnostics-\d/.test(file))) {
    assert.ok(fs.statSync(path.join(directory, file)).size <= 1500);
  }
  time(Date.parse("2026-11-25T00:00:00Z"));
  assert.equal(log.record("heartbeat", { total: 21 }), true);
  assert.ok(files(directory).some(file => file.includes("2026-11-25")));
  assert.equal(fs.readFileSync(path.join(directory, "keep.txt"), "utf8"), "unrelated");
  assert.equal(fs.readFileSync(path.join(directory, "diagnostics-not-ours.jsonl"), "utf8"), "unrelated");
});

test("bounds candidate lists, numeric values, timestamps and each encoded line", t => {
  const { log, directory, time } = fixture(t);
  log.record("scan-complete", { total: 1e100, elapsedMs: -2, time: Number.MAX_SAFE_INTEGER,
    candidates: Array.from({ length: 10000 }, () => ({ symbol: "BTCUSDT", eligible: false, netPct: NaN })) });
  const record = entries(directory).at(-1);
  assert.equal(record.details.candidates.length, 64);
  assert.equal(record.details.total, undefined);
  assert.equal(record.details.elapsedMs, undefined);
  assert.equal(record.details.time, undefined);
  for (const line of text(directory).split("\n")) assert.ok(Buffer.byteLength(line) <= 32768);
  time(NaN);
  assert.equal(log.record("heartbeat"), false);
  assert.equal(log.status().errorCode, "INVALID_TIME");
  time(first + 1000);
  assert.equal(log.record("heartbeat"), true);
  assert.equal(log.status().available, true);
});

test("recreates lost files and reports a fixed write failure before recovering", t => {
  let fail = false;
  const io = { ...fs, appendFileSync(...args) {
    if (fail) throw Object.assign(new Error("SECRET-sensitive-file-path"), { code: "EACCES" });
    return fs.appendFileSync(...args);
  } };
  const { log, directory } = fixture(t, { io });
  for (const file of files(directory)) fs.unlinkSync(path.join(directory, file));
  assert.equal(log.record("heartbeat", { total: 1 }), true);
  assert.equal(entries(directory).at(-1).details.total, 1);
  fail = true;
  assert.equal(log.record("heartbeat"), false);
  assert.equal(log.status().available, false);
  assert.equal(log.status().errorCode, "LOG_PERMISSION");
  assert.ok(!JSON.stringify(log.status()).includes("SECRET"));
  fail = false;
  assert.equal(log.record("heartbeat"), true);
  assert.equal(log.status().available, true);
  assert.equal(log.status().errorCode, null);
});

test("retention keeps a newly written event when the system clock moves to an older date", t => {
  const { log, directory, time } = fixture(t, { maxFiles: 2 });
  time(Date.parse("2026-11-25T10:00:00Z"));
  log.record("heartbeat", { total: 2 });
  time(Date.parse("2026-11-20T10:00:00Z"));
  assert.equal(log.record("heartbeat", { total: 3 }), true);
  assert.equal(files(directory).length, 2);
  assert.ok(entries(directory).some(entry => entry.details.total === 3));
});

test("new-file creation refuses a collision instead of appending through an unchecked file", t => {
  let race = false;
  let candidate;
  const io = { ...fs, appendFileSync(file, content, options) {
    if (race) {
      candidate = file;
      fs.writeFileSync(file, "unrelated");
      race = false;
    }
    return fs.appendFileSync(file, content, options);
  } };
  const { log, directory, time } = fixture(t, { io });
  time(first + 86_400_000);
  race = true;
  assert.equal(log.record("heartbeat"), false);
  assert.equal(fs.readFileSync(candidate, "utf8"), "unrelated");
  assert.equal(log.status().available, false);
  assert.equal(log.record("heartbeat"), true);
  assert.ok(files(directory).length >= 2);
});

test("keeps fixed futures funding and app error diagnostics while excluding free-form reasons", t => {
  const { log, directory } = fixture(t);
  log.record("funding", { environment: "paper-futures", funding: -0.24, amount: -0.24, complete: false,
    errorCode: "FUTURES_FUNDING_INCOMPLETE", reasonCode: "funding-incomplete" });
  log.record("renderer-error", { errorCode: "WORKER_EXIT", operation: "shutdown" });
  log.record("main-error", { errorCode: "WORKER_ERROR", message: "SECRET-private-error" });
  const records = entries(directory);
  assert.equal(records[1].details.amount, -0.24);
  assert.equal(records[1].details.complete, false);
  assert.equal(records[1].details.errorCode, "FUTURES_FUNDING_INCOMPLETE");
  assert.equal(records[2].type, "renderer-error");
  assert.equal(records[3].type, "main-error");
  assert.ok(!text(directory).includes("SECRET-private-error"));
});

test("maps the actual fixed Futures model and liquidation reasons to diagnostic codes", t => {
  const { log, directory } = fixture(t);
  log.record("scan-complete", { candidates: [
    { symbol: "BTCUSDT", side: "short", reason: "Brak ciągłej historii aktualnych świec Futures." },
    { symbol: "ETHUSDT", side: "long", reason: "Spełnia warunki modelu Futures." },
    { symbol: "SOLUSDT", side: "short", reason: "Oczekuje na aktualną analizę Futures." }
  ] });
  log.record("trade-close", { trade: { symbol: "BTCUSDT", reason: "Likwidacja izolowana (symulacja)" } });
  assert.deepEqual(entries(directory)[1].details.candidates.map(candidate => candidate.reasonCode),
    ["history-unavailable", "model-ready", "analysis-unavailable"]);
  assert.equal(entries(directory)[2].details.trade.reasonCode, "liquidation");
});
