"use strict";

const { fitClosedCandles, grossReturn, MIN_NET_PCT, MIN_VALIDATION_TRADES,
  BAR_MS, HORIZON, HOLD_MS, STOP_PCT, TAKE_PCT } = require("./auto-model");

function validationReturn(candles, index, side) {
  const entry = candles[index + 1].open;
  const direction = side === "long" ? 1 : -1;
  const stop = entry * (1 - direction * STOP_PCT);
  const take = entry * (1 + direction * TAKE_PCT);
  for (let offset = 1; offset <= HORIZON; offset++) {
    const bar = candles[index + offset];
    // An OHLC candle does not establish the order of its extremes, so test the stop first.
    if (side === "long" && bar.low <= stop) return 100 * (Math.min(bar.open, stop) / entry - 1);
    if (side === "short" && bar.high >= stop) return 100 * (1 - Math.max(bar.open, stop) / entry);
    if (side === "long" ? bar.high >= take : bar.low <= take) return TAKE_PCT * 100;
  }
  return direction * grossReturn(candles, index);
}

function netReturn(grossPct, costPct) {
  // Fees, spread and the funding allowance are expressed as percentages of entry notional.
  return grossPct - costPct;
}

function analyzePair(candles, options) {
  const costPct = options?.costPct;
  if (!Number.isFinite(costPct) || costPct < 0 || costPct >= 100) return null;
  const fit = fitClosedCandles(candles);
  if (!fit) return null;

  const results = {};
  for (const side of ["long", "short"]) {
    const direction = side === "long" ? 1 : -1;
    const outcomes = [];
    let index = fit.holdoutStart;
    while (index + HORIZON < candles.length) {
      const expected = netReturn(direction * fit.predictAt(index), costPct);
      if (expected >= MIN_NET_PCT) {
        const outcome = netReturn(validationReturn(candles, index, side), costPct);
        if (!Number.isFinite(outcome)) return null;
        outcomes.push(outcome);
        index += HORIZON;
      } else {
        index++;
      }
    }

    const grossPct = direction * fit.predictAt(candles.length - 1);
    const netPct = netReturn(grossPct, costPct);
    const validationTrades = outcomes.length;
    const validationNetPct = validationTrades ? outcomes.reduce((sum, outcome) => sum + outcome / validationTrades, 0) : null;
    const wins = outcomes.filter(outcome => outcome > 0).length;
    const ready = netPct >= MIN_NET_PCT && validationTrades >= MIN_VALIDATION_TRADES
      && validationNetPct > 0 && wins * 2 > validationTrades;
    results[side] = { side, grossPct, netPct, validationTrades, validationNetPct, ready };
  }
  return results;
}

module.exports = { analyzePair, netReturn, MIN_NET_PCT, BAR_MS, HOLD_MS, STOP_PCT, TAKE_PCT };
