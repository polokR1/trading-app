"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { studyIntelligence } = require("../backend/market-intelligence-study");
const start = Date.parse("2026-10-10T12:00:00Z");
const now = start + 40 * 86_400_000;
function dataset(pct = () => 0.4, count = 30) {
  const events = [], reactions = [];
  for (let i = 0; i < count; i++) {
    const id = `event-${i}`, anchorAt = start + i * 86_400_000;
    events.push({ id, category: "macro" });
    reactions.push({ eventId: id, market: "spot", symbol: "BTCUSDT", anchorAt, baselineAt: anchorAt - 1000,
      returns: [{ minutes: 15, state: "measured", pct: pct(i), observedAt: anchorAt + 15 * 60_000 }] });
  }
  return { events, reactions };
}
const run = (d, days = 90) => studyIntelligence(d, { days, horizonMinutes: 15 }, now);

test("market intelligence learns direction only from the first chronological period and validates on later distinct events", () => {
  const d = dataset();
  d.reactions.reverse();
  const result = run(d), group = result.groups[0];
  assert.equal(result.totalEvents, 30);
  assert.equal(group.status, "validated");
  assert.equal(group.trainCount, 20);
  assert.equal(group.validationCount, 10);
  assert.equal(group.trainDirection, "up");
  assert.equal(group.validationDirectionAccuracyPct, 100);
  assert.ok(group.validationLower95Pct > 50);
  assert.ok(group.trainUntil < group.validationFrom);
  const reversed = run(dataset(i => i < 20 ? 0.4 : -0.4)).groups[0];
  assert.equal(reversed.status, "not-confirmed");
  assert.equal(reversed.trainDirection, "up");
  assert.equal(reversed.validationDirectionAccuracyPct, 0);
});

test("market intelligence excludes overlapping, duplicate, missing and future observations", () => {
  const d = dataset();
  d.reactions.push({ ...d.reactions[0] });
  d.events.push({ id: "overlap", category: "macro" });
  d.reactions.push({ ...d.reactions[0], eventId: "overlap", anchorAt: start + 1000, baselineAt: start,
    returns: [{ ...d.reactions[0].returns[0], observedAt: start + 15 * 60_000 + 1000 }] });
  d.reactions[2].returns[0].state = "missing";
  d.reactions[3].returns[0].observedAt = now + 1000;
  d.reactions[4].returns[0].observedAt = d.reactions[4].anchorAt + 1000;
  const result = run(d);
  assert.equal(result.totalEvents, 28);
  assert.equal(result.groups[0].count, 27);
  assert.equal(result.groups[0].excludedOverlap, 1);
  assert.equal(result.groups[0].status, "insufficient");
  assert.equal(result.groups[0].trainDirection, null);
  assert.equal(run(d, 1).totalEvents, 0);
  assert.throws(() => run(d, 2), { code: "VALIDATION_ERROR" });
});
