"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { SCAN_DEFAULTS } = require("./app-settings");

const WINDOW_MINUTES = 12 * 60;
const MIN_COMPLETED_SCANS = 3;
const FILE_PATTERN = /^diagnostics-\d{4}-\d{2}-\d{2}-\d{6}\.jsonl$/;
const MAX_FILES = 4;
const MAX_TAIL_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 32 * 1024;
const READ_ONLY = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const RATE_ERROR_TYPES = new Set(["scan-error", "quote-error", "operation-error"]);
const PAPER_MARKETS = { "paper-auto": "spot", "paper-futures": "futures" };

function latestDiagnostics(directory) {
  try {
    if (!fs.lstatSync(directory).isDirectory()) return [];
    return fs.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && FILE_PATTERN.test(entry.name))
      .map(entry => entry.name).sort().slice(-MAX_FILES);
  } catch {
    return [];
  }
}

function readTail(file) {
  try {
    const entry = fs.lstatSync(file);
    if (!entry.isFile()) return "";
    const fd = fs.openSync(file, READ_ONLY);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino || opened.size === 0) return "";
      const length = Math.min(opened.size, MAX_TAIL_BYTES);
      const offset = opened.size - length;
      const buffer = Buffer.allocUnsafe(length);
      const bytesRead = fs.readSync(fd, buffer, 0, length, offset);
      const tail = buffer.subarray(0, bytesRead);
      // Discard any record cut at the start of the window or by an interrupted append.
      const start = offset > 0 ? tail.indexOf(0x0a) : -1;
      if (offset > 0 && start === -1) return "";
      return tail.toString("utf8", start + 1, tail.lastIndexOf(0x0a) + 1);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function countEvidence(directory, environment, market, now) {
  const evidence = { scans: 0, signalScans: 0, rateLimits: 0, windowMinutes: WINDOW_MINUTES };
  if (!Number.isSafeInteger(now) || now < 0) return evidence;
  const oldest = Math.max(0, now - WINDOW_MINUTES * 60_000);
  const paperMarket = Object.hasOwn(PAPER_MARKETS, environment) ? PAPER_MARKETS[environment] : undefined;

  for (const name of latestDiagnostics(directory)) {
    for (const line of readTail(path.join(directory, name)).split("\n")) {
      if (!line || Buffer.byteLength(line) + 1 > MAX_LINE_BYTES) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record?.formatVersion !== 1 || !Number.isSafeInteger(record.time) || record.time < oldest || record.time > now) continue;
      const { details } = record;
      if (details?.environment !== environment) continue;
      if (details.market !== market && (details.market !== undefined || paperMarket !== market)) continue;
      if (record.type === "scan-complete") {
        if (!paperMarket && details.complete !== true) continue;
        evidence.scans++;
        if (Number.isSafeInteger(details.eligible) && details.eligible > 0 && details.eligible <= 1_000_000_000) {
          evidence.signalScans++;
        }
      } else if (RATE_ERROR_TYPES.has(record.type) && details.errorCode === "BYBIT_RATE_LIMITED") {
        evidence.rateLimits++;
      }
    }
  }
  return evidence;
}

function suggestModelSettings(directory, { environment, market }, settings, now = Date.now()) {
  const evidence = countEvidence(directory, environment, market, now);
  const basis = evidence.rateLimits > 0 || evidence.scans >= MIN_COMPLETED_SCANS ? "recent" : "reference";
  const suggested = { ...settings };
  const changes = [];
  const propose = (field, value, reason) => {
    changes.push({ field, current: suggested[field], suggested: value, reason });
    suggested[field] = value;
  };

  if (suggested.minTurnover < SCAN_DEFAULTS.minTurnover) propose("minTurnover", SCAN_DEFAULTS.minTurnover, "liquidity-guard");
  if (suggested.maxSpreadPct > SCAN_DEFAULTS.maxSpreadPct) propose("maxSpreadPct", SCAN_DEFAULTS.maxSpreadPct, "spread-guard");

  const analysisSize = suggested.analysisSize;
  const referenceSize = SCAN_DEFAULTS.analysisSize;
  if (evidence.rateLimits > 0 && analysisSize > 1) {
    const smallerSize = analysisSize > referenceSize ? referenceSize : Math.floor(analysisSize / 2);
    propose("analysisSize", smallerSize, "rate-limited");
  } else if (basis === "reference" && analysisSize > referenceSize) {
    propose("analysisSize", referenceSize, "scan-cap");
  }

  return { environment, market, suggested, basis, evidence, changes };
}

module.exports = { suggestModelSettings };
