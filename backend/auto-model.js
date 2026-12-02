"use strict";

const BAR_MS = 15 * 60 * 1000;
const HORIZON = 4;
const HOLD_MS = HORIZON * BAR_MS;
const STOP_PCT = 0.02;
const TAKE_PCT = 0.04;
const FEATURE_WINDOW = 16;
const MIN_CANDLES = 280;
const MAX_CANDLES = 400;
const HOLDOUT_CANDLES = 80;
const RIDGE_PENALTY = 0.35;
const MIN_NET_PCT = 0.08;
const MIN_VALIDATION_TRADES = 5;
const MAX_FIT_RETURN_PCT = 25;
const DEFAULT_PAPER_RULES = Object.freeze({ minNetPct: MIN_NET_PCT, stopLossPct: STOP_PCT * 100,
  minValidationTrades: MIN_VALIDATION_TRADES });

// Optional research input. Runtime callers retain the one-hour default.
const validHorizonBars = value => value === 2 || value === HORIZON || value === 8;

function validStopLossPct(value) {
  return Number.isFinite(value) && value > 0 && value < 100;
}

function validPaperRules(rules) {
  return rules && Object.keys(rules).length === 3 && validStopLossPct(rules.stopLossPct)
    && Number.isFinite(rules.minNetPct) && rules.minNetPct >= 0 && rules.minNetPct < 100
    && Number.isSafeInteger(rules.minValidationTrades) && rules.minValidationTrades > 0;
}

function mean(values) {
  return values.reduce((sum, value) => sum + value / values.length, 0);
}

function limit(value, magnitude) {
  return Math.min(magnitude, Math.max(-magnitude, value));
}

function validSeries(candles) {
  return Array.isArray(candles) && candles.length >= MIN_CANDLES && candles.length <= MAX_CANDLES
    && Array.from(candles).every((candle, index) => {
      if (!candle) return false;
      const { time, open, high, low, close, turnover } = candle;
      return Number.isSafeInteger(time) && time > 0
        && (index === 0 || time - candles[index - 1].time === BAR_MS)
        && [open, high, low, close].every(price => Number.isFinite(price) && price > 0)
        && high >= Math.max(open, close) && low <= Math.min(open, close)
        && Number.isFinite(turnover) && turnover >= 0;
    });
}

function features(candles, index) {
  const logClose = offset => Math.log(candles[index - offset].close);
  const barReturns = [];
  for (let offset = 0; offset < 12; offset++) {
    barReturns.push(limit(100 * (logClose(offset) - logClose(offset + 1)), 25));
  }
  const averageReturn = mean(barReturns);
  const volatility = Math.sqrt(mean(barReturns.map(value => (value - averageReturn) ** 2)));
  const recentTurnover = mean(candles.slice(index - 3, index + 1).map(candle => candle.turnover));
  const olderTurnover = mean(candles.slice(index - 15, index - 3).map(candle => candle.turnover));
  const relativeTurnover = limit(Math.log1p(recentTurnover) - Math.log1p(olderTurnover), 4);

  return [
    barReturns[0],
    limit(100 * (logClose(0) - logClose(4)), 25),
    limit(100 * (logClose(0) - logClose(12)), 25),
    volatility,
    relativeTurnover
  ];
}

function grossReturn(candles, index, horizonBars = HORIZON) {
  return 100 * (candles[index + horizonBars].close / candles[index + 1].open - 1);
}

function validationReturn(candles, index, stopLossPct, horizonBars) {
  const entry = candles[index + 1].open;
  const stop = entry * (1 - stopLossPct / 100);
  const take = entry * (1 + TAKE_PCT);
  for (let offset = 1; offset <= horizonBars; offset++) {
    const bar = candles[index + offset];
    // A candle does not establish the order of its high and low. Prefer the stop.
    if (bar.low <= stop) return 100 * (Math.min(bar.open, stop) / entry - 1);
    if (bar.high >= take) return TAKE_PCT * 100;
  }
  return grossReturn(candles, index, horizonBars);
}

function netReturn(grossPct, costPct) {
  return (100 + grossPct) * (1 - costPct / 100) - 100;
}

// Ridge regularization makes the normal equations positive definite, including for constant features.
function solveNormalEquations(matrix) {
  const size = matrix.length;
  for (let pivot = 0; pivot < size; pivot++) {
    const divisor = matrix[pivot][pivot];
    for (let col = pivot; col <= size; col++) matrix[pivot][col] /= divisor;
    for (let row = 0; row < size; row++) {
      if (row === pivot) continue;
      const multiplier = matrix[row][pivot];
      for (let col = pivot; col <= size; col++) matrix[row][col] -= multiplier * matrix[pivot][col];
    }
  }
  return matrix.map(row => row[size]);
}

function fitRidge(samples) {
  const centers = samples[0].features.map((_, column) => mean(samples.map(sample => sample.features[column])));
  const scales = centers.map((center, column) => {
    const variance = mean(samples.map(sample => (sample.features[column] - center) ** 2));
    return Math.max(Math.sqrt(variance), 1e-8);
  });
  const normalize = values => values.map((value, column) => (value - centers[column]) / scales[column]);
  const normalized = samples.map(sample => normalize(sample.features));
  const intercept = mean(samples.map(sample => sample.target));
  const matrix = centers.map((_, row) => {
    const coefficients = centers.map((_, column) => {
      const covariance = mean(normalized.map(values => values[row] * values[column]));
      return row === column ? covariance + RIDGE_PENALTY : covariance;
    });
    const target = mean(normalized.map((values, index) => values[row] * (samples[index].target - intercept)));
    return [...coefficients, target];
  });
  const weights = solveNormalEquations(matrix);

  return values => {
    const result = normalize(values).reduce((sum, value, column) => sum + limit(value, 5) * weights[column], intercept);
    return limit(result, MAX_FIT_RETURN_PCT);
  };
}

function fitClosedCandles(candles, horizonBars = HORIZON) {
  if (!validHorizonBars(horizonBars) || !validSeries(candles)) return null;
  const holdoutStart = candles.length - HOLDOUT_CANDLES;
  const samples = [];
  // Even the final training label ends before the first held-out candle.
  for (let index = FEATURE_WINDOW - 1; index + horizonBars < holdoutStart; index++) {
    const target = grossReturn(candles, index, horizonBars);
    if (!Number.isFinite(target)) return null;
    samples.push({ features: features(candles, index), target: limit(target, MAX_FIT_RETURN_PCT) });
  }
  const predict = fitRidge(samples);
  return { holdoutStart, horizonBars, predictAt: index => predict(features(candles, index)) };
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
  const outcomes = [];
  let index = fit.holdoutStart;
  while (index + horizonBars < candles.length) {
    const expected = netReturn(fit.predictAt(index), costPct);
    if (expected >= minNetPct) {
      const outcome = netReturn(validationReturn(candles, index, stopLossPct, horizonBars), costPct);
      if (!Number.isFinite(outcome)) return null;
      outcomes.push(outcome);
      index += horizonBars;
    } else {
      index++;
    }
  }

  const grossPct = fit.predictAt(candles.length - 1);
  const netPct = netReturn(grossPct, costPct);
  const validationTrades = outcomes.length;
  const validationNetPct = validationTrades > 0 ? mean(outcomes) : null;
  const wins = outcomes.filter(outcome => outcome > 0).length;
  const ready = netPct >= minNetPct && validationTrades >= minValidationTrades
    && validationNetPct > 0 && wins * 2 > validationTrades;
  return { grossPct, netPct, validationTrades, validationNetPct, ready };
}

module.exports = { analyzePair, fitClosedCandles, grossReturn, netReturn, MIN_NET_PCT, MIN_VALIDATION_TRADES,
  BAR_MS, HORIZON, HOLD_MS, STOP_PCT, TAKE_PCT, DEFAULT_PAPER_RULES, validPaperRules, validStopLossPct, validHorizonBars };
