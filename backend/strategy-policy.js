"use strict";

const { utcSlot } = require("./market-calendar");

// Additional confirmation strategies. They NEVER bypass the baseline model,
// exchange safety filters, risk engine or protective exits.
const STRATEGIES = Object.freeze([
  { id: "model", label: "Model regresyjny (bazowy)" },
  { id: "trend", label: "Trend 16/48 świec" },
  { id: "breakout", label: "Wybicie 20 świec" },
  { id: "weekday", label: "Dni robocze UTC" },
  { id: "weekend", label: "Weekend UTC" },
  { id: "us-hours", label: "Godziny 13–18 UTC" }
]);
const IDS = STRATEGIES.map(strategy => strategy.id);
const DEFAULT_SELECTION = Object.freeze(["model"]);
const plain = value => Boolean(value) && typeof value === "object" && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function validSelection(ids) {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= IDS.length
    && ids.every(id => typeof id === "string" && IDS.includes(id))
    && new Set(ids).size === ids.length;
}

function mean(candles, n) {
  return candles.slice(-n).reduce((sum, item) => sum + item.close, 0) / n;
}

// Reuses only candles whose closure was verified by the scanner at the decision timestamp.
function matchStrategies(candles, decisionTime, side, selected) {
  if (!validSelection(selected) || !Number.isSafeInteger(decisionTime) || decisionTime <= 0
      || !["long", "short"].includes(side) || !Array.isArray(candles)
      || !candles.length || candles.some(bar => !plain(bar)
        || ![bar.close, bar.high, bar.low].every(n => Number.isFinite(n) && n > 0))) {
    throw new RangeError("Invalid closed-candle strategy input.");
  }
  const last = candles.at(-1);
  const { dayUtc, hourUtc } = utcSlot(decisionTime);
  const match = [];
  if (selected.includes("model")) match.push("model");
  if (selected.includes("trend") && candles.length >= 48) {
    const fast = mean(candles, 16), slow = mean(candles, 48);
    if (side === "long" ? fast > slow : fast < slow) match.push("trend");
  }
  if (selected.includes("breakout") && candles.length >= 21) {
    const previous = candles.slice(-21, -1);
    if (side === "long" ? last.close > Math.max(...previous.map(bar => bar.high))
      : last.close < Math.min(...previous.map(bar => bar.low))) match.push("breakout");
  }
  if (selected.includes("weekday") && dayUtc <= 4) match.push("weekday");
  if (selected.includes("weekend") && dayUtc >= 5) match.push("weekend");
  if (selected.includes("us-hours") && hourUtc >= 13 && hourUtc < 19) match.push("us-hours");
  return { allowed: match.length > 0, matched: match };
}

function applyStrategyGate(candidate, candles, time, side, selected) {
  // The model's own ready flag (and all standard price/cost/news filters)
  // remain mandatory. A strategy may only reject an otherwise valid signal.
  if (!selected || selected.length === 1 && selected[0] === "model" || !candidate.eligible) return candidate;
  const result = matchStrategies(candles, time, side, selected);
  if (!result.allowed) {
    candidate.eligible = false;
    candidate.reason = "Wybrane strategie nie potwierdziły sygnału modelu.";
  }
  return candidate;
}

module.exports = { STRATEGIES, DEFAULT_SELECTION, validSelection, matchStrategies, applyStrategyGate };
