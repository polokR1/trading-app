"use strict";

// Read-only accounting from orders reconciled with Bybit. This is NOT a whole-account
// profit history. The exchange journal retains at most 300 settled orders.
function exchangePerformance(state, market, unrealizedPnl = null) {
  if (!state || !["spot", "futures"].includes(market) || !Array.isArray(state.orders)) {
    throw new TypeError("Invalid exchange performance input.");
  }
  let realizedPnl = 0;
  let fees = 0;
  let funding = 0;
  let closedTrades = 0;
  let completedOrders = 0;
  for (const order of state.orders) {
    if (!order || !Number.isFinite(order.feeUsdt) || !Number.isFinite(order.funding)) {
      throw new TypeError("Unverified exchange fee or funding.");
    }
    completedOrders++;
    fees += order.feeUsdt;
    // A sub-minimum Spot position can book its costs on its opening order.
    if (!Number.isFinite(order.netPnl)) continue;
    realizedPnl += order.netPnl; // already net of fees and booked funding
    if (order.kind !== "close") continue;
    closedTrades++;
    funding += order.funding;
  }
  const positionOpen = Boolean(state.position);
  if (unrealizedPnl !== null && !Number.isFinite(unrealizedPnl)) {
    throw new TypeError("Invalid unrealized exchange PnL.");
  }
  const pendingEntry = state.pending?.kind === "open";
  const openPnl = positionOpen ? unrealizedPnl : pendingEntry ? null : 0;
  const estimatedNetPnl = openPnl === null ? null : realizedPnl + openPnl;
  const rounded = value => Math.round((value + Number.EPSILON) * 1e8) / 1e8;
  return {
    realizedPnl: rounded(realizedPnl),
    unrealizedPnl: openPnl === null ? null : rounded(openPnl),
    estimatedNetPnl: estimatedNetPnl === null ? null : rounded(estimatedNetPnl),
    fees: rounded(fees),
    funding: market === "futures" ? rounded(funding) : 0,
    closedTrades,
    completedOrders,
    limitedHistory: completedOrders >= 300,
    pending: Boolean(state.pending),
    fundingPending: Boolean(state.fundingReview)
  };
}

module.exports = { exchangePerformance };
