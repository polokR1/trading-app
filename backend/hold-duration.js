"use strict";

const DEFAULT_HOLD_MINUTES = 60;
const MAX_HOLD_MINUTES = 48 * 60;
const marketHoldLimit = () => MAX_HOLD_MINUTES;
const validHoldMinutes = value => Number.isInteger(value) && value >= DEFAULT_HOLD_MINUTES && value <= MAX_HOLD_MINUTES && value % 15 === 0;
const holdMinutes = item => item.maxHoldMinutes ?? DEFAULT_HOLD_MINUTES;
const holdDeadline = position => position.openedAt + holdMinutes(position) * 60_000;
const validSavedHold = item => !Object.hasOwn(item, "maxHoldMinutes") || validHoldMinutes(item.maxHoldMinutes);

module.exports = { marketHoldLimit, DEFAULT_HOLD_MINUTES, MAX_HOLD_MINUTES, validHoldMinutes, validSavedHold, holdMinutes, holdDeadline };
