"use strict";

// Calendar analysis is observational and Paper-only. All timestamps are UTC.
// Monday = 0 ... Sunday = 6, regardless of the user's Windows time zone.
const HOUR_MS = 60 * 60_000;
const BAR_MS = 15 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const HOURS_PER_WEEK = 168;

function validTime(time) {
  return Number.isSafeInteger(time) && time >= 0 && time <= 8_640_000_000_000_000;
}

function utcSlot(time) {
  if (!validTime(time)) throw new RangeError("Invalid UTC timestamp.");
  const date = new Date(time);
  const dayUtc = (date.getUTCDay() + 6) % 7;
  const hourUtc = date.getUTCHours();
  return { dayUtc, hourUtc, slot: dayUtc * 24 + hourUtc, weekend: dayUtc >= 5 };
}

function validCalendarFilter(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return false;
  const keys = Object.keys(value);
  if (!keys.length || keys.some(key => !["daysUtc", "hoursUtc"].includes(key))) return false;
  return keys.every(key => {
    const limit = key === "daysUtc" ? 7 : 24;
    const items = value[key];
    return Array.isArray(items) && items.length >= 1 && items.length <= limit
      && items.every(item => Number.isInteger(item) && item >= 0 && item < limit)
      && new Set(items).size === items.length;
  });
}

function calendarAllows(time, filter) {
  if (filter === undefined || filter === null) return true;
  if (!validCalendarFilter(filter)) throw new RangeError("Invalid UTC calendar filter.");
  const { dayUtc, hourUtc } = utcSlot(time);
  return (!filter.daysUtc || filter.daysUtc.includes(dayUtc))
    && (!filter.hoursUtc || filter.hoursUtc.includes(hourUtc));
}

function summarizeCalendarHours(candles, { from, to } = {}) {
  if (!Array.isArray(candles) || !validTime(from) || !validTime(to) || from >= to
      || from % HOUR_MS !== 0 || to % HOUR_MS !== 0) {
    throw new RangeError("Expected complete UTC-hour intervals.");
  }
  const slots = Array.from({ length: HOURS_PER_WEEK }, (_, slot) => ({
    dayUtc: Math.floor(slot / 24), hourUtc: slot % 24, slot,
    samples: 0, turnoverSum: 0, rangePctSum: 0, returnPctSum: 0,
    rising: 0, falling: 0
  }));
  let previousTime = null;
  let previous = null;
  const hours = new Map();
  for (const bar of candles) {
    if (!bar || !validTime(bar.time) || bar.time % BAR_MS !== 0
        || ![bar.open, bar.high, bar.low, bar.close].every(value => Number.isFinite(value) && value > 0)
        || bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close)
        || !Number.isFinite(bar.turnover) || bar.turnover < 0
        || (previousTime !== null && bar.time !== previousTime + BAR_MS)) {
      throw new RangeError("Invalid or discontinuous 15-minute candle history.");
    }
    previousTime = bar.time;
    if (bar.time < from || bar.time >= to) continue;
    const hourStart = Math.floor(bar.time / HOUR_MS) * HOUR_MS;
    if (bar.time % HOUR_MS === 0) {
      previous = { time: hourStart, open: bar.open, high: bar.high, low: bar.low, close: bar.close,
        turnover: bar.turnover, bars: 1 };
    } else {
      if (!previous || previous.time !== hourStart) throw new RangeError("Incomplete UTC hour.");
      previous.high = Math.max(previous.high, bar.high);
      previous.low = Math.min(previous.low, bar.low);
      previous.close = bar.close;
      previous.turnover += bar.turnover;
      previous.bars++;
    }
    if (bar.time % HOUR_MS === 3 * BAR_MS) {
      if (!previous || previous.bars !== 4) throw new RangeError("Incomplete UTC hour.");
      const { slot } = utcSlot(hourStart);
      const entry = slots[slot];
      const returnPct = 100 * (previous.close / previous.open - 1);
      const rangePct = 100 * (previous.high - previous.low) / previous.open;
      entry.samples++;
      entry.turnoverSum += previous.turnover;
      entry.returnPctSum += returnPct;
      entry.rangePctSum += rangePct;
      if (returnPct > 0) entry.rising++;
      else if (returnPct < 0) entry.falling++;
      previous = null;
    }
  }
  if (previous !== null) throw new RangeError("Incomplete final UTC hour.");
  const expectedHours = (to - from) / HOUR_MS;
  const total = slots.reduce((sum, item) => sum + item.samples, 0);
  if (total !== expectedHours) throw new RangeError("Incomplete research interval.");
  return {
    from, to, timezone: "UTC", hours: total,
    slots: slots.map(({ turnoverSum, rangePctSum, returnPctSum, ...item }) => ({
      ...item,
      averageTurnoverUsdt: item.samples ? turnoverSum / item.samples : null,
      averageRangePct: item.samples ? rangePctSum / item.samples : null,
      averageReturnPct: item.samples ? returnPctSum / item.samples : null,
      positiveShare: item.samples ? item.rising / item.samples : null
    }))
  };
}

module.exports = { HOUR_MS, BAR_MS, DAY_MS, HOURS_PER_WEEK, utcSlot, validCalendarFilter,
  calendarAllows, summarizeCalendarHours };
