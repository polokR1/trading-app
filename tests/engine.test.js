"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const engine = require("../engine.js");

test("Spot and Futures use independent simulated accounts", () => {
  const state = engine.createState();
  engine.open(state.spot, "spot", "long", "low", 1000, 1);
  assert.ok(state.spot.position);
  assert.equal(state.futures.position, null);
  assert.equal(state.futures.cash, engine.INITIAL);
});

test("Spot disallows short orders; quoted stop loss stays within selected risk budget", () => {
  const a = engine.createState().spot;
  assert.match(engine.quote(a, "spot", "short", "low", 1000, 1).error, /Spot/);
  const order = engine.quote(a, "spot", "long", "low", 10000, 1);
  assert.ok(order.size > 0);
  assert.ok(order.plannedLoss <= engine.INITIAL * engine.RISK.low + 0.01);
});

test("Net PnL includes entry and exit fees; open PnL estimates exit fee", () => {
  const a = engine.createState().spot;
  const order = engine.open(a, "spot", "long", "low", 1000, 1);
  assert.equal(engine.metrics(a, "spot").realized, 0);
  assert.ok(engine.metrics(a, "spot").unrealized < 0);
  engine.advance(a, "spot", order.take + 1);
  const trade = a.trades[0];
  assert.equal(trade.reason, "Take profit");
  assert.ok(trade.pnl > 0);
  assert.ok(Math.abs(trade.pnl - (trade.grossPnl - trade.fees)) < 1e-6);
  assert.ok(Math.abs(engine.metrics(a, "spot").equity - (engine.INITIAL + trade.pnl)) < 1e-6);
});

test("Futures short trade can profit; leverage controls margin rather than notional", () => {
  const a = engine.createState().futures;
  const order = engine.open(a, "futures", "short", "medium", 1000, 2);
  assert.equal(order.multiplier, 2);
  assert.equal(order.reserved, order.size / 2);
  engine.advance(a, "futures", order.take - 1);
  assert.ok(a.trades[0].pnl > 0);
  assert.equal(a.trades[0].funding, 0);
});

test("Risk limits block new entries and loss lock stays active until reset", () => {
  const a = engine.createState().spot;
  a.cash = 9700;
  const limits = { sessionLossPct: 2, drawdownPct: 5, volatilityPct: 3 };
  assert.equal(engine.assessRisk(a, "spot", limits).allowed, false);
  engine.enforceLimits(a, "spot", limits);
  assert.match(a.haltReason, /straty sesji/);
  a.cash = 10000;
  assert.ok(engine.quote(a, "spot", "long", "low", 1000, 1, limits).error);
  const fresh = engine.createState().spot;
  assert.equal(engine.assessRisk(fresh, "spot", limits).allowed, true);
});

test("Large price volatility blocks new entries", () => {
  const a = engine.createState().spot;
  a.prices = [100, 101, 99, 110, 95, 110, 90, 115, 85, 120];
  const limits = { sessionLossPct: 2, drawdownPct: 5, volatilityPct: 2 };
  assert.match(engine.quote(a, "spot", "long", "low", 1000, 1, limits).error, /Zmienność/);
});

test("Synthetic prices, invalid prices and strategies are deterministic", () => {
  const a = engine.createState().spot;
  assert.equal(engine.syntheticPrice(12), engine.syntheticPrice(12));
  engine.advance(a, "spot", -1);
  assert.equal(a.step, 0);
  assert.equal(engine.signal(Array(8).fill(100), "breakout"), null);
  assert.equal(engine.signal([...Array(8).fill(100), 105], "breakout"), "long");
});
