"use strict";

const { validSavedHold } = require("./hold-duration");
const { validTrailingTakeProfitPct, minimumTrailingActivationPct } = require("./trailing-take-profit");

const SCALE = 10n ** 18n;
const BPS = 10_000n;
const DECIMAL = /^(?:0|[1-9]\d{0,17})(?:\.\d{1,18})?$/;
const SYMBOL = /^[A-Z0-9]{1,32}USDT$/;
const UID = /^[1-9]\d{0,31}$/;
const LINK = /^px[0-9a-f]{32}$/;
const ORDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SEQUENCE = /^(?:0|[1-9]\d{0,23})$/;
const DAY_MS = 86_400_000;
const BAR_MS = 900_000;
const MAX_QUOTE_AGE = 15_000;
const QUOTE_FUTURE_TOLERANCE = 2_000;
const FUNDING_BUFFER = 300_000;
const EXCHANGE_PROFILES = Object.freeze(["demo-trading", "live-trading"]);
const EXCHANGE_MARKETS = Object.freeze(["spot", "futures"]);
const COST_BUFFER = Object.freeze({ spot: 0.002, futures: 0.002 });
const ORDER_SIDES = ["Buy", "Sell"];

const isPlain = value => value !== null && typeof value === "object"
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const fields = (value, keys) => isPlain(value) && Reflect.ownKeys(value).length === keys.length
  && keys.every(key => Object.hasOwn(value, key));
const number = value => Number.isFinite(value) && Math.abs(value) <= 1e16;
const nonnegative = value => number(value) && value >= 0;
const positive = value => number(value) && value > 0;
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 4_102_444_800_000;
const dayAt = time => Math.floor(time / DAY_MS) * DAY_MS;
const approxEqual = (a, b) => Math.abs(a - b) <= Number.EPSILON * Math.max(Math.abs(a), Math.abs(b)) * 64;
const freshMarketTime = (time, now) => timestamp(time) && time >= now - MAX_QUOTE_AGE && time <= now + QUOTE_FUTURE_TOLERANCE;
const liveQuote = (quote, symbol, now) => quote?.symbol === symbol && freshMarketTime(quote.time, now)
  && positive(quote.bid) && positive(quote.ask) && quote.bid <= quote.ask && positive(quote.mark);
const decimal = value => typeof value === "string" && DECIMAL.test(value);

function validConfig(config, market) {
  const ranges = { orderLimit: [0.01, 1e6], exposureLimit: [0.01, 1e6], dailyLossLimit: [0.01, 1e6],
    slippageBps: [0, 100], stopLossPct: [0.1, 20], trailActivationPct: [0.1, 50], trailDistancePct: [0.1, 20] };
  const keys = Object.keys(ranges);
  if (config && Object.hasOwn(config, "maxHoldMinutes")) keys.push("maxHoldMinutes");
  if (config && Object.hasOwn(config, "leverage")) {
    if (market !== "futures" || !Number.isInteger(config.leverage) || config.leverage < 1 || config.leverage > 10) return false;
    keys.push("leverage");
  }
  if (config && Object.hasOwn(config, "trailingTakeProfitPct")) {
    if (market !== "futures" || !validTrailingTakeProfitPct(config.trailingTakeProfitPct)
      || (config.trailingTakeProfitPct !== 0 && (config.leverage ?? 1) <= 1)) return false;
    keys.push("trailingTakeProfitPct");
  }
  return fields(config, keys) && validSavedHold(config, market) && Object.entries(ranges).every(([key, [min, max]]) => {
    const step = key === "slippageBps" ? 1 : 100;
    const value = config[key];
    return number(value) && value >= min && value <= max && value === Math.round(value * step) / step;
  }) && config.orderLimit <= config.exposureLimit;
}

function units(value) {
  if (number(value)) {
    const [digits, exponent] = String(value).split("e-");
    value = exponent ? "0." + "0".repeat(Number(exponent) - 1) + digits.replace(".", "") : digits;
    const [whole, fraction] = value.split(".");
    if (fraction?.length > 18) value = whole + "." + fraction.slice(0, 18);
  }
  if (!decimal(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * SCALE + BigInt(fraction.padEnd(18, "0"));
}

function formatUnits(value) {
  const whole = String(value / SCALE);
  const fraction = String(value % SCALE).padStart(18, "0").replace(/0+$/, "");
  return fraction ? whole + "." + fraction : whole;
}

const floorStep = (value, step) => value / step * step;
const ceilDivide = (value, divisor) => (value + divisor - 1n) / divisor;

function buildTicket(rules, quote, side, { cap, ownedQty, slippageBps, reduceOnly = false }) {
  const tick = units(rules.tickSize), step = units(rules.qtyStep);
  const minQty = units(rules.minQty), maxQty = units(rules.maxQty), minValue = units(rules.minNotional);
  if ([tick, step, minQty, maxQty, minValue].some(value => !(value > 0n)) || !ORDER_SIDES.includes(side)) return null;
  const bid = units(quote.bid), ask = units(quote.ask), mark = units(quote.mark);
  if (!(bid > 0n && ask > 0n && ask >= bid && mark > 0n)) return null;
  const slip = BigInt(slippageBps);
  const buy = side === "Buy";
  const price = buy ? floorStep(ask * (BPS + slip) / BPS, tick) : ceilDivide(bid * (BPS - slip), BPS * tick) * tick;
  if (!(price > 0n) || (buy ? price < ask : price > bid)
      || (rules.minPrice !== null && price < units(rules.minPrice))
      || (rules.maxPrice !== null && price > units(rules.maxPrice))) return null;
  const marketBasis = [ask, mark, price].reduce((highest, value) => value > highest ? value : highest, 0n);
  const sizingPrice = ceilDivide(marketBasis * (BPS + (buy ? 0n : slip)), BPS);
  const notionalCap = rules.maxNotional === null ? null : units(rules.maxNotional);
  const entryCap = units(cap);
  if (ownedQty === undefined && !(entryCap > 0n)) return null;
  // FX and position sizing must never round the order size up above its real limit.
  const quantized = ownedQty === undefined ? entryCap * SCALE / sizingPrice
    : ownedUnits(ownedQty, step);
  if (quantized === null) return null;
  const maxForValue = notionalCap === null ? maxQty : notionalCap * SCALE / sizingPrice;
  const maxForOrder = maxQty < maxForValue ? maxQty : maxForValue;
  const qty = floorStep(quantized < maxForOrder ? quantized : maxForOrder, step);
  if (!(qty >= minQty) || (!reduceOnly && qty * price < minValue * SCALE)) return null;
  return { qty: formatUnits(qty), price: formatUnits(price), qtyStep: rules.qtyStep, priceStep: rules.tickSize };
}

function ownedUnits(quantity, step) {
  if (!positive(quantity)) return null;
  const raw = units(quantity);
  if (raw === null) return null;
  const above = ceilDivide(raw, step) * step;
  // Reverses binary conversion noise only when the actual stored amount is a step multiple.
  const actual = Number(formatUnits(above));
  return approxEqual(actual, quantity) ? above : raw;
}

function spotBelowMinimum(rules, quantity, bid) {
  const step = units(rules.qtyStep), minQty = units(rules.minQty), minValue = units(rules.minNotional), price = units(bid);
  if ([step, minQty, minValue, price].some(value => !(value > 0n))) return false;
  const owned = ownedUnits(quantity, step);
  if (owned === null) return false;
  const qty = floorStep(owned, step);
  return qty < minQty || qty * price < minValue * SCALE;
}

function sizingLossFraction(market, config) {
  return config.stopLossPct / 100 + COST_BUFFER[market] * 2 + config.slippageBps / 5000;
}

function exchangeTrailingCost(config) {
  return COST_BUFFER.futures + config.slippageBps / 10_000;
}

function entryCapacity(market, config, freeQuote, realized, direction) {
  const costs = COST_BUFFER[market];
  const worstMove = sizingLossFraction(market, config);
  const distance = config.trailingTakeProfitPct || config.trailDistancePct;
  const activation = config.trailingTakeProfitPct
    ? Math.max(config.trailActivationPct, minimumTrailingActivationPct(direction, distance, exchangeTrailingCost(config)))
    : config.trailActivationPct;
  const headroom = direction === "long" ? 1 + (activation + 2 * distance) / 100 : 1;
  return Math.min(config.orderLimit, config.exposureLimit / headroom, freeQuote / (1 / (config.leverage ?? 1) + costs),
    (config.dailyLossLimit + Math.min(0, realized)) / worstMove);
}

function riskAdvice(market, config) {
  if (!EXCHANGE_MARKETS.includes(market) || !validConfig(config, market)) return null;
  const scenarios = [...new Set([1.5, 2, 2.5, config.stopLossPct])].sort((a, b) => a - b).map(stopLossPct => {
    const scenario = { ...config, stopLossPct };
    // The long-side exposure reserve is also the stricter sizing limit for a Futures profile.
    const available = entryCapacity(market, scenario, Infinity, 0, "long");
    const rounded = available >= config.orderLimit ? config.orderLimit : Math.floor(available * 100) / 100;
    return { stopLossPct, lossUsdt: config.orderLimit * sizingLossFraction(market, scenario),
      orderLimit: rounded >= 0.01 ? rounded : null };
  });
  const current = scenarios.find(item => item.stopLossPct === config.stopLossPct);
  return { orderLimit: config.orderLimit, dailyLossLimit: config.dailyLossLimit, stopLossPct: config.stopLossPct,
    costPerSidePct: COST_BUFFER[market] * 100, slippageBps: config.slippageBps,
    suggestedOrderLimit: current.orderLimit, scenarios };
}

module.exports = { EXCHANGE_PROFILES, EXCHANGE_MARKETS, SYMBOL, UID, LINK, ORDER_ID, ORDER_SIDES, SEQUENCE, BAR_MS,
  FUNDING_BUFFER, COST_BUFFER, MAX_QUOTE_AGE, fields, isPlain, number, nonnegative, positive, timestamp, dayAt,
  approxEqual, freshMarketTime, liveQuote, decimal, validConfig, buildTicket, spotBelowMinimum, entryCapacity, riskAdvice, exchangeTrailingCost };
