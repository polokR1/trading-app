"use strict";

const DEFAULT_HOLD_MINUTES = 60;
const marketHoldLimit = market => market === "spot" ? 1440 : 240;
const validHoldMinutes = (value, market) => Number.isInteger(value) && value >= DEFAULT_HOLD_MINUTES && value <= marketHoldLimit(market) && value % 15 === 0;
const holdMinutes = item => item.maxHoldMinutes ?? DEFAULT_HOLD_MINUTES;
const holdDeadline = position => position.openedAt + holdMinutes(position) * 60_000;
const validSavedHold = (item, market) => !Object.hasOwn(item, "maxHoldMinutes") || validHoldMinutes(item.maxHoldMinutes, market);

module.exports = { marketHoldLimit, DEFAULT_HOLD_MINUTES, validHoldMinutes, validSavedHold, holdMinutes, holdDeadline };
