"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { exchangePerformance } = require("../backend/exchange-performance");

test("confirmed bot fees, funding and open results are accounted separately", () => {
  const state = { position: { symbol: "XUSDT" }, pending: null, fundingReview: null, orders: [
    { kind: "close", feeUsdt: 0.11, netPnl: 2.65, funding: -0.08 },
    { kind: "open", feeUsdt: 0.07, netPnl: null, funding: 0 },
    { kind: "close", feeUsdt: 0.2, netPnl: -0.55, funding: 0.03 },
    { kind: "open", feeUsdt: 0.08, netPnl: null, funding: 0 }
  ] };
  const result = exchangePerformance(state, "futures", 3);
  assert.equal(result.realizedPnl, 2.1);
  assert.equal(result.unrealizedPnl, 3);
  assert.equal(result.estimatedNetPnl, 5.1);
  assert.equal(result.fees, 0.46);
  assert.equal(result.funding, -0.05);
  assert.equal(result.closedTrades, 2);
});
test("stale quotes do not become zero and pending states are visible", () => {
  const result = exchangePerformance({ position: {}, pending: { kind: "close" }, fundingReview: {}, orders: [] }, "futures");
  assert.equal(result.unrealizedPnl, null);
  assert.equal(result.estimatedNetPnl, null);
  assert.equal(result.pending, true);
  assert.equal(result.fundingPending, true);
});
test("empty local history is distinct from whole-account history", () => {
  const result = exchangePerformance({ position: null, pending: null, fundingReview: null, orders: [] }, "spot");
  assert.equal(result.realizedPnl, 0);
  assert.equal(result.fees, 0);
  assert.equal(result.completedOrders, 0);
});
test("unverified accounting inputs are rejected", () => {
  assert.throws(() => exchangePerformance({}, "spot"), TypeError);
  assert.throws(() => exchangePerformance({ orders: [] }, "options"), TypeError);
  assert.throws(() => exchangePerformance({ orders: [{ feeUsdt: NaN, funding: 0 }] }, "spot"), TypeError);
  assert.throws(() => exchangePerformance({ position: {}, orders: [] }, "spot", Infinity), TypeError);
});
test("bounded journal is reported as incomplete", () => {
  const orders = Array.from({ length: 300 }, () => ({ kind: "open", feeUsdt: 0.01, funding: 0, netPnl: null }));
  const result = exchangePerformance({ orders, position: null, pending: null, fundingReview: null }, "spot");
  assert.equal(result.limitedHistory, true);
  assert.equal(result.completedOrders, 300);
  assert.equal(result.fees, 3);
});