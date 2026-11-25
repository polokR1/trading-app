"use strict";

function selectScanBatch(eligible, limit, visitedSymbols = new Set()) {
  const pending = eligible.filter(({ ticker }) => !visitedSymbols.has(ticker.symbol));
  const pool = pending.length ? pending : eligible;
  const batch = pool.slice(0, limit);
  const remaining = pool.length - batch.length;
  const nextVisitedSymbols = new Set(pending.length ? visitedSymbols : []);
  for (const { ticker } of batch) nextVisitedSymbols.add(ticker.symbol);
  return { batch, scanned: eligible.length - remaining,
    nextVisitedSymbols: remaining ? nextVisitedSymbols : new Set() };
}

module.exports = { selectScanBatch };
