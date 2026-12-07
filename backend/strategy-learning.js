"use strict";

const { SIGNALS } = require("./strategy-policy");

const DAY = 86_400_000;
const MIN_FIT = 30;
const MIN_VALIDATION = 15;
const MIN_VALIDATION_DAYS = 3;
const WINDOW_DAYS = 90;
const RECENT_DAYS = 7;
const MAX_SAMPLE = 120;

const MODES = Object.freeze(["off", "observe", "adaptive"]);
const paperEnvironment = market => market === "spot" ? "paper-auto" : "paper-futures";
const round = value => Number(value.toFixed(8));

function totals(rows) {
  const net = rows.reduce((sum, trade) => sum + trade.netUsdt, 0);
  return {
    trades: rows.length,
    losses: rows.filter(trade => trade.netUsdt < 0).length,
    wins: rows.filter(trade => trade.netUsdt > 0).length,
    netUsdt: round(net), meanUsdt: rows.length > 0 ? round(net / rows.length) : null,
    feesUsdt: round(rows.reduce((sum, trade) => sum + trade.feesUsdt, 0)),
    fundingUsdt: round(rows.reduce((sum, trade) => sum + trade.fundingUsdt, 0))
  };
}

function lossReasons(rows) {
  const reasons = new Map();
  for (const trade of rows) {
    if (trade.netUsdt >= 0 || !trade.reason) continue;
    const tally = reasons.get(trade.reason) ?? { reason: trade.reason, trades: 0, netUsdt: 0 };
    tally.trades += 1;
    tally.netUsdt += trade.netUsdt;
    reasons.set(trade.reason, tally);
  }
  return [...reasons.values()].sort((a, b) => b.trades - a.trades || a.netUsdt - b.netUsdt)
    .map(tally => ({ ...tally, netUsdt: round(tally.netUsdt) }));
}

function reportStrategy(samples, strategy, mode, selection, now) {
  const rows = samples.filter(row => row.strategy === strategy).slice(-MAX_SAMPLE);
  const split = rows.length - Math.ceil(rows.length / 3);
  const validation = rows.slice(split);
  const firstValidationOpen = Math.min(...validation.map(row => row.openedAt));
  // Outcomes from positions that remained open into the holdout cannot inform training.
  const fit = totals(rows.slice(0, split).filter(row => row.closedAt < firstValidationOpen));
  const heldOut = totals(validation);
  const sufficient = fit.trades >= MIN_FIT && heldOut.trades >= MIN_VALIDATION
    && new Set(validation.map(row => Math.floor(row.closedAt / DAY))).size >= MIN_VALIDATION_DAYS
    && now - rows.at(-1).closedAt <= RECENT_DAYS * DAY;
  const weak = sufficient && [fit, heldOut].every(slice =>
    slice.netUsdt < 0 && slice.losses * 3 >= 2 * slice.trades);
  const positive = sufficient && [fit, heldOut].every(slice =>
    slice.netUsdt > 0 && slice.wins > slice.trades / 2);
  const selected = selection.includes(strategy);
  return {
    strategy, mode, selected, effective: selected,
    status: mode === "off" ? "off" : !sufficient ? "insufficient" : weak ? "review" : "retain",
    fit, validation: heldOut, mistakes: lossReasons(rows), positive
  };
}

function strategyLearning(records, environment, market, modes, selection, now) {
  const source = paperEnvironment(market);
  const adaptiveAvailable = environment === source;
  const key = source + "/" + market;
  const evidence = records.filter(row => row.key === key && row.strategy != null
      && row.closedAt >= now - WINDOW_DAYS * DAY && row.closedAt <= now)
    .sort((a, b) => a.closedAt - b.closedAt || a.openedAt - b.openedAt);
  const rows = SIGNALS.map(strategy => reportStrategy(evidence, strategy, modes[strategy] ?? "off", selection, now));
  const hasAlternative = rows.some(row => row.selected && row.positive);
  let suppressed = null;
  if (adaptiveAvailable) {
    // Limit automatic changes to one weak signal, with a positive selected alternative verified separately.
    const weakest = rows.filter(row => row.selected && row.mode === "adaptive" && row.status === "review")
      .sort((a, b) => a.validation.meanUsdt - b.validation.meanUsdt)[0];
    if (weakest) {
      if (hasAlternative) {
        weakest.effective = false;
        weakest.status = "suppressed";
        suppressed = weakest.strategy;
      } else {
        weakest.status = "retained-last";
      }
    }
  }
  return {
    source, adaptiveAvailable, effectiveSelection: selection.filter(id => id !== suppressed),
    minimum: { fit: MIN_FIT, validation: MIN_VALIDATION, validationDays: MIN_VALIDATION_DAYS, recentDays: RECENT_DAYS },
    strategies: rows.map(({ positive, ...row }) => row)
  };
}

module.exports = { MODES, strategyLearning };
