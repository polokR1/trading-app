"use strict";

const { fitClosedCandles, grossReturn, MIN_NET_PCT, DEFAULT_PAPER_RULES, validPaperRules, validHorizonBars,
  BAR_MS, HORIZON, HOLD_MS, STOP_PCT, TAKE_PCT } = require("./auto-model");

function validationReturn(candles, index, side, stopLossPct, horizonBars) {
  const entry = candles[index + 1].open;
  const direction = side === "long" ? 1 : -1;
  const stop = entry * (1 - direction * (stopLossPct / 100));
  const take = entry * (1 + direction * TAKE_PCT);
  for (let offset = 1; offset <= horizonBars; offset++) {
    const bar = candles[index + offset];
    // An OHLC candle does not establish the order of its extremes, so test the stop first.
    if (side === "long" && bar.low <= stop) return 100 * (Math.min(bar.open, stop) / entry - 1);
    if (side === "short" && bar.high >= stop) return 100 * (1 - Math.max(bar.open, stop) / entry);
    if (side === "long" ? bar.high >= take : bar.low <= take) return TAKE_PCT * 100;
  }
  return direction * grossReturn(candles, index, horizonBars);
}

function netReturn(grossPct, costPct) {
  // Fees, spread and the funding allowance are expressed as percentages of entry notional.
  return grossPct - costPct;
}

function analyzePair(candles, options, fitted) {
  const costPct = options?.costPct;
  const horizonBars = options?.horizonBars === undefined ? HORIZON : options.horizonBars;
  const rules = options?.rules ?? DEFAULT_PAPER_RULES;
  if (!Number.isFinite(costPct) || costPct < 0 || costPct >= 100 || !validPaperRules(rules)
      || !validHorizonBars(horizonBars)) return null;
  const { minNetPct, stopLossPct, minValidationTrades } = rules;
  const fit = fitted === undefined ? fitClosedCandles(candles, horizonBars) : fitted;
  if (!fit || (fit.horizonBars === undefined ? HORIZON : fit.horizonBars) !== horizonBars) return null;

  const results = {};
  for (const side of ["long", "short"]) {
    const direction = side === "long" ? 1 : -1;
    const outcomes = [];
    let index = fit.holdoutStart;
    while (index + horizonBars < candles.length) {
      const expected = netReturn(direction * fit.predictAt(index), costPct);
      if (expected >= minNetPct) {
        const outcome = netReturn(validationReturn(candles, index, side, stopLossPct, horizonBars), costPct);
        if (!Number.isFinite(outcome)) return null;
        outcomes.push(outcome);
        index += horizonBars;
      } else {
        index++;
      }
    }

    const grossPct = direction * fit.predictAt(candles.length - 1);
    const netPct = netReturn(grossPct, costPct);
    const validationTrades = outcomes.length;
    const validationNetPct = validationTrades ? outcomes.reduce((sum, outcome) => sum + outcome / validationTrades, 0) : null;
    const wins = outcomes.filter(outcome => outcome > 0).length;
    const ready = netPct >= minNetPct && validationTrades >= minValidationTrades
      && validationNetPct > 0 && wins * 2 > validationTrades;
    results[side] = { side, grossPct, netPct, validationTrades, validationNetPct, ready };
  }
  return results;
}

module.exports = { analyzePair, netReturn, MIN_NET_PCT, BAR_MS, HOLD_MS, STOP_PCT, TAKE_PCT };
