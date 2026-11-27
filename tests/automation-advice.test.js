"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { DiagnosticLog } = require("../backend/diagnostic-log");
const { suggestModelSettings } = require("../backend/automation-advice");

const NOW = Date.parse("2026-11-27T01:00:00Z");
const PAPER_SPOT = { environment: "paper-auto", market: "spot" };
const PAPER_FUTURES = { environment: "paper-futures", market: "futures" };
const DEMO_SPOT = { environment: "demo-trading", market: "spot" };
const DEMO_FUTURES = { environment: "demo-trading", market: "futures" };
const LIVE_SPOT = { environment: "live-trading", market: "spot" };
const LIVE_FUTURES = { environment: "live-trading", market: "futures" };
const STRICT_SETTINGS = Object.freeze({ minTurnover: 2_000_000, maxSpreadPct: 0.1, analysisSize: 18,
  dailyProfitTargetPct: 1.5, dailyGoalAction: "observe", maxHoldMinutes: 60 });
const RATE_LIMIT = { errorCode: "BYBIT_RATE_LIMITED" };

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(tmpdir(), "poloqp-automation-advice-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function advice(directory, scope = PAPER_SPOT, settings = STRICT_SETTINGS) {
  return suggestModelSettings(directory, scope, settings, NOW);
}

function event(type, details, time = NOW, formatVersion = 1) {
  return JSON.stringify({ formatVersion, type, time, sessionId: "6fe96e39-2684-4f07-b0fe-670f287a50d1", details }) + "\n";
}

test("uses conservative scanner references when the diagnostic directory is missing", t => {
  const directory = path.join(fixture(t), "missing");
  const settings = Object.freeze({ ...STRICT_SETTINGS, minTurnover: 100_000, maxSpreadPct: 0.6 });
  const result = advice(directory, PAPER_SPOT, settings);
  assert.deepEqual(result, {
    ...PAPER_SPOT,
    suggested: { ...STRICT_SETTINGS, minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize: 8 },
    basis: "reference",
    evidence: { scans: 0, signalScans: 0, rateLimits: 0, windowMinutes: 720 },
    changes: [
      { field: "minTurnover", current: 100_000, suggested: 1_000_000, reason: "liquidity-guard" },
      { field: "maxSpreadPct", current: 0.6, suggested: 0.2, reason: "spread-guard" },
      { field: "analysisSize", current: 18, suggested: 8, reason: "scan-cap" }
    ]
  });
  assert.notStrictEqual(result.suggested, settings);
  assert.equal(fs.existsSync(directory), false);
});

test("keeps the current scan size after three completed scans without a recorded rate limit", t => {
  const directory = fixture(t);
  const log = new DiagnosticLog(directory, { now: () => NOW });
  log.record("scan-complete", { ...DEMO_SPOT, analyzed: 10, eligible: 1, complete: true });
  log.record("scan-complete", { ...DEMO_SPOT, analyzed: 12, eligible: 0, complete: true });
  // Older exchange logs used the same event for successful and failed scans.
  log.record("scan-complete", { ...DEMO_SPOT, analyzed: 0, eligible: 0 });
  assert.equal(advice(directory, DEMO_SPOT).basis, "reference");
  log.record("scan-complete", { ...DEMO_SPOT, analyzed: 16, eligible: 4, complete: true });
  const result = advice(directory, DEMO_SPOT);
  assert.equal(result.basis, "recent");
  assert.deepEqual(result.evidence, { scans: 3, signalScans: 2, rateLimits: 0, windowMinutes: 720 });
  assert.deepEqual(result.suggested, STRICT_SETTINGS);
  assert.deepEqual(result.changes, []);
  assert.notStrictEqual(result.suggested, STRICT_SETTINGS);
});

test("reduces the scan size on a recorded rate limit without loosening stricter filters", t => {
  const directory = fixture(t);
  const log = new DiagnosticLog(directory, { now: () => NOW });
  log.record("scan-error", { environment: PAPER_SPOT.environment, ...RATE_LIMIT });
  for (const [current, expected] of [[18, 8], [8, 4], [3, 1], [1, 1]]) {
    const result = advice(directory, PAPER_SPOT, Object.freeze({ ...STRICT_SETTINGS, analysisSize: current }));
    assert.equal(result.basis, "recent");
    assert.deepEqual(result.evidence, { scans: 0, signalScans: 0, rateLimits: 1, windowMinutes: 720 });
    assert.deepEqual(result.suggested, { ...STRICT_SETTINGS, analysisSize: expected });
    assert.deepEqual(result.changes, current === expected ? [] : [
      { field: "analysisSize", current, suggested: expected, reason: "rate-limited" }
    ]);
  }
});

test("recognizes legacy Paper logs in their own model while rejecting a conflicting market", t => {
  const directory = fixture(t);
  const log = new DiagnosticLog(directory, { now: () => NOW });
  log.record("scan-complete", { environment: PAPER_SPOT.environment, eligible: 2 });
  log.record("scan-complete", { environment: PAPER_FUTURES.environment, eligible: 0 });
  log.record("scan-complete", { ...PAPER_FUTURES, eligible: 1 });
  log.record("quote-error", { ...PAPER_SPOT, ...RATE_LIMIT });
  log.record("quote-error", { environment: PAPER_SPOT.environment, market: "futures", ...RATE_LIMIT });
  log.record("operation-error", { environment: "paper-market", market: "futures", ...RATE_LIMIT });
  assert.deepEqual(advice(directory).evidence, { scans: 1, signalScans: 1, rateLimits: 1, windowMinutes: 720 });
  assert.deepEqual(advice(directory, PAPER_FUTURES).evidence,
    { scans: 2, signalScans: 1, rateLimits: 0, windowMinutes: 720 });
});

test("isolates Demo and Live diagnostics by both environment and market", t => {
  const directory = fixture(t);
  const log = new DiagnosticLog(directory, { now: () => NOW });
  log.record("scan-complete", { ...DEMO_SPOT, eligible: 2, complete: true });
  log.record("scan-complete", { ...LIVE_SPOT, eligible: 0, complete: true });
  log.record("scan-complete", { ...LIVE_SPOT, eligible: 1, complete: true });
  log.record("scan-error", { ...LIVE_SPOT, ...RATE_LIMIT });
  log.record("operation-error", { ...DEMO_FUTURES, ...RATE_LIMIT });
  log.record("quote-error", { ...LIVE_FUTURES, ...RATE_LIMIT });
  log.record("operation-error", { ...LIVE_FUTURES, errorCode: "LIVE_AUTH" });
  log.record("trade-close", { ...LIVE_FUTURES, ...RATE_LIMIT });
  log.record("scan-complete", { environment: DEMO_SPOT.environment, eligible: 1 });
  log.record("quote-error", { environment: LIVE_SPOT.environment, ...RATE_LIMIT });
  for (const [scope, counts] of [
    [DEMO_SPOT, { scans: 1, signalScans: 1, rateLimits: 0 }], [DEMO_FUTURES, { scans: 0, signalScans: 0, rateLimits: 1 }],
    [LIVE_SPOT, { scans: 2, signalScans: 1, rateLimits: 1 }], [LIVE_FUTURES, { scans: 0, signalScans: 0, rateLimits: 1 }]
  ]) assert.deepEqual(advice(directory, scope).evidence, { ...counts, windowMinutes: 720 });
});

test("uses only complete valid records in the last twelve hours across rotation", t => {
  const directory = fixture(t);
  const start = NOW - 12 * 60 * 60 * 1000;
  const previous = path.join(directory, "diagnostics-2026-11-26-000002.jsonl");
  fs.writeFileSync(previous, event("scan-error", { ...PAPER_SPOT, ...RATE_LIMIT }, start - 1)
    + event("scan-complete", { ...PAPER_SPOT, eligible: 1 }, start)
    + "{partial after rotation");
  const latest = path.join(directory, "diagnostics-2026-11-27-000001.jsonl");
  fs.writeFileSync(latest, "{broken}\nnull\n"
    + event("scan-complete", { ...PAPER_SPOT, eligible: 0 })
    + event("scan-error", { ...PAPER_SPOT, ...RATE_LIMIT }, NOW + 1)
    + event("scan-error", { ...PAPER_SPOT, ...RATE_LIMIT }, NOW, 2)
    + event("scan-error", { ...PAPER_SPOT, ...RATE_LIMIT }).trimEnd());
  const result = advice(directory);
  assert.equal(result.basis, "reference");
  assert.deepEqual(result.evidence, { scans: 2, signalScans: 1, rateLimits: 0, windowMinutes: 720 });
});

test("ignores valid records outside the bounded file tail", t => {
  const directory = fixture(t);
  const file = path.join(directory, "diagnostics-2026-11-27-000001.jsonl");
  fs.writeFileSync(file, event("scan-error", { ...PAPER_SPOT, ...RATE_LIMIT }));
  fs.appendFileSync(file, Buffer.alloc(1024 * 1024, 0x78));
  fs.appendFileSync(file, "\n" + event("scan-complete", { ...PAPER_SPOT, eligible: 1 }));
  assert.deepEqual(advice(directory).evidence, { scans: 1, signalScans: 1, rateLimits: 0, windowMinutes: 720 });
});

test("reads a bounded number of ordinary diagnostics files", t => {
  const directory = fixture(t);
  const limit = event("scan-error", { ...PAPER_SPOT, ...RATE_LIMIT });
  fs.writeFileSync(path.join(directory, "diagnostics-2026-11-27-000001.jsonl"), limit);
  for (let index = 2; index <= 5; index++) {
    fs.writeFileSync(path.join(directory, `diagnostics-2026-11-27-00000${index}.jsonl`),
      event("scan-complete", { ...PAPER_SPOT, eligible: 0 }));
  }
  fs.writeFileSync(path.join(directory, "diagnostics-2026-11-27-000006.jsonl.bak"), limit);
  fs.mkdirSync(path.join(directory, "diagnostics-2026-11-27-000007.jsonl"));
  assert.deepEqual(advice(directory).evidence, { scans: 4, signalScans: 0, rateLimits: 0, windowMinutes: 720 });
});

test("returns counts and settings without exposing raw diagnostic details", t => {
  const directory = fixture(t);
  const file = path.join(directory, "diagnostics-2026-11-27-000001.jsonl");
  const original = event("scan-complete", { ...PAPER_SPOT, eligible: 1, symbol: "PRIVATEUSDT", amount: 987654321,
    candidates: [{ headers: { authorization: "PRIVATE_API_KEY" }, netPct: 12345.6789 }] })
    + event("operation-error", { ...PAPER_SPOT, errorCode: "LIVE_AUTH", rawError: "PRIVATE_AUTH_ERROR" });
  fs.writeFileSync(file, original);
  assert.deepEqual(advice(directory), { ...PAPER_SPOT, basis: "reference",
    suggested: { ...STRICT_SETTINGS, analysisSize: 8 },
    evidence: { scans: 1, signalScans: 1, rateLimits: 0, windowMinutes: 720 },
    changes: [{ field: "analysisSize", current: 18, suggested: 8, reason: "scan-cap" }]
  });
  assert.equal(fs.readFileSync(file, "utf8"), original);
});
