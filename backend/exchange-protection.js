"use strict";

const { fields, positive, number, timestamp, approxEqual } = require("./exchange-order-policy");
const { validTrailingTakeProfitPct, minimumTrailingActivationPct } = require("./trailing-take-profit");

function reached(side, price, threshold) {
  return approxEqual(price, threshold) || (side === "long" ? price >= threshold : price <= threshold);
}

function initialProtection(side, entryPrice, time, config, costPerSide = 0) {
  const direction = side === "long" ? 1 : -1;
  const { stopLossPct, trailingTakeProfitPct } = config;
  const trailDistancePct = trailingTakeProfitPct || config.trailDistancePct;
  const trailActivationPct = trailingTakeProfitPct
    ? Math.max(config.trailActivationPct, minimumTrailingActivationPct(side, trailingTakeProfitPct, costPerSide))
    : config.trailActivationPct;
  return { bestPrice: entryPrice, stopPrice: entryPrice * (1 - direction * stopLossPct / 100),
    goalPrice: entryPrice * (1 + direction * trailActivationPct / 100),
    ...(trailingTakeProfitPct ? { trailingTakeProfitPct } : {}),
    trailActivationPct, trailDistancePct, trailActive: false, updatedAt: time };
}

function validProtection(state, side) {
  const keys = ["bestPrice", "stopPrice", "goalPrice", "trailActivationPct", "trailDistancePct", "trailActive", "updatedAt"];
  if (state && Object.hasOwn(state, "trailingTakeProfitPct")) {
    if (!validTrailingTakeProfitPct(state.trailingTakeProfitPct) || state.trailingTakeProfitPct === 0
      || state.trailingTakeProfitPct !== state.trailDistancePct) return false;
    keys.push("trailingTakeProfitPct");
  }
  return fields(state, keys)
    && positive(state.bestPrice) && positive(state.stopPrice) && positive(state.goalPrice)
    && number(state.trailActivationPct) && state.trailActivationPct >= 0.1 && state.trailActivationPct <= 50
    && number(state.trailDistancePct) && state.trailDistancePct >= 0.1 && state.trailDistancePct <= 20
    && typeof state.trailActive === "boolean" && timestamp(state.updatedAt)
    && (side === "long" ? state.stopPrice < state.bestPrice : state.stopPrice > state.bestPrice)
    && state.trailActive === reached(side, state.bestPrice, state.goalPrice);
}

function advanceProtection(current, side, quote) {
  if (quote.time < current.updatedAt) return current;
  const long = side === "long";
  const price = long ? quote.bid : quote.ask;
  const bestPrice = long ? Math.max(current.bestPrice, price) : Math.min(current.bestPrice, price);
  if (bestPrice === current.bestPrice) return current;
  const trailActive = current.trailActive || reached(side, bestPrice, current.goalPrice);
  const distance = current.trailDistancePct / 100;
  const candidate = bestPrice * (long ? 1 - distance : 1 + distance);
  const stopPrice = !trailActive ? current.stopPrice
    : long ? Math.max(current.stopPrice, candidate) : Math.min(current.stopPrice, candidate);
  return { ...current, bestPrice, stopPrice, trailActive, updatedAt: quote.time };
}

function stopTriggered(protection, side, quote) {
  return side === "long" ? reached("short", quote.bid, protection.stopPrice) : reached("long", quote.ask, protection.stopPrice);
}

function protectionView({ side, protection, exitReason }) {
  return { stopPrice: protection.stopPrice, bestPrice: protection.bestPrice, goalPrice: protection.goalPrice,
    trailActive: protection.trailActive, trailActivationPct: protection.trailActivationPct,
    trailDistancePct: protection.trailDistancePct, exitReason,
    ...(protection.trailingTakeProfitPct ? {
      trailingTakeProfitPct: protection.trailingTakeProfitPct,
      trailingTakeProfitPrice: protection.trailActive ? protection.stopPrice : null
    } : {}),
    goalProtected: protection.trailActive && reached(side, protection.stopPrice, protection.goalPrice) };
}

module.exports = { initialProtection, validProtection, advanceProtection, stopTriggered, protectionView };
