"use strict";

function validTrailingTakeProfitPct(value) {
  return value === 0 || (Number.isFinite(value) && value >= 0.3 && value <= 3
    && value === Math.round(value * 100) / 100);
}

// Favorable price move required before a stop one trailing distance behind the
// best quote reaches the break-even price including per-side execution costs.
function minimumTrailingActivationPct(side, distancePct, costPerSide) {
  const direction = side === "long" ? 1 : -1;
  const breakEven = (1 + direction * costPerSide) / (1 - direction * costPerSide);
  return 100 * direction * (breakEven / (1 - direction * distancePct / 100) - 1);
}

module.exports = { validTrailingTakeProfitPct, minimumTrailingActivationPct };
