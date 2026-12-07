"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const spot = require("../backend/auto-portfolio");
const futures = require("../backend/futures-portfolio");
const { AppSettings } = require("../backend/app-settings");
const { Store } = require("../backend/store");

const MINUTE = 60_000;
const TIME = Date.UTC(2026, 10, 27, 5);
const pair = { symbol: "EXAMPLEUSDT", bid: 100, ask: 100, mark: 100, nextFundingAt: TIME + 8 * 60 * MINUTE };
const rules = { qtyStep: 0.001, minOrderQty: 0.001, minNotional: 5 };
const quotes = new Map([[pair.symbol, pair]]);

for (const [name, book] of [["Paper Spot", spot], ["Paper Futures", futures]]) {
  test(`${name} pins the selected duration at entry and keeps the original hour for old positions`, () => {
    const enter = (state, minutes) => book === spot
      ? book.openPosition(state, pair, book.figures(state, quotes, TIME), TIME, TIME, minutes)
      : book.openPosition(state, pair, book.figures(state, quotes, TIME), TIME, TIME, "long", rules, minutes);
    const extended = book.initialize();
    assert.equal(enter(extended, 120), true);
    book.validate(extended);
    assert.equal(book.closePositions(extended, quotes, TIME + 60 * MINUTE), 0);
    assert.equal(book.closePositions(extended, quotes, TIME + 120 * MINUTE), 1);
    assert.equal(extended.trades[0].reason, book.EXIT_REASONS.time);

    const legacy = book.initialize();
    assert.equal(enter(legacy, 60), true);
    delete legacy.positions[0].maxHoldMinutes;
    book.validate(legacy);
    assert.equal(book.closePositions(legacy, quotes, TIME + 60 * MINUTE), 1);

    const protectedPosition = book.initialize();
    assert.equal(enter(protectedPosition, 240), true);
    const lower = new Map([[pair.symbol, { ...pair, bid: 97, ask: 97, mark: 97 }]]);
    assert.equal(book.closePositions(protectedPosition, lower, TIME + MINUTE), 1);
    assert.equal(protectedPosition.trades[0].reason, book.EXIT_REASONS.stop);
  });
}

test("existing Application Settings keep the forecast horizon and store separate Paper timers", t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-paper-duration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = new Store(root, "app-settings");
  const config = { environment: "app-settings", language: "en", settings: { minTurnover: 2_000_000,
    maxSpreadPct: 0.17, analysisSize: 12, dailyProfitTargetPct: 3, dailyGoalAction: "observe" } };
  old.save(config, 0, { type: "initialize" });
  old.close();

  let settings = new AppSettings(root);
  try {
    assert.equal(settings.snapshot().settings.paperSpotHoldMinutes, 2880);
    assert.equal(settings.snapshot().settings.paperFuturesHoldMinutes, 2880);
    assert.throws(() => settings.save({ settings: { paperSpotHoldMinutes: 61 } }), { code: "VALIDATION_ERROR" });
    assert.throws(() => settings.save({ settings: { paperFuturesHoldMinutes: 2895 } }), {code:"VALIDATION_ERROR"});
    settings.save({ settings: { paperSpotHoldMinutes: 1440 } });
    settings.save({ settings: { paperSpotHoldMinutes: 90, paperFuturesHoldMinutes: 120 } });
  } finally { settings.close(); }
  settings = new AppSettings(root);
  try {
    const view = settings.snapshot();
    assert.equal(view.language, "en");
    assert.equal(view.settings.dailyProfitTargetPct, 3);
    assert.equal(view.settings.maxHoldMinutes, 60);
    assert.equal(view.settings.paperSpotHoldMinutes, 90);
    assert.equal(view.settings.paperFuturesHoldMinutes, 120);
  } finally { settings.close(); }
});

test("Paper Spot and Futures accept 48 hours and require an executable quote to enforce it", () => {
  for (const book of [spot, futures]) {
    const state = book.initialize();
    const view = book.figures(state, quotes);
    const enter = minutes => book === spot ? book.openPosition(state, pair, view, TIME, TIME, minutes)
      : book.openPosition(state, pair, view, TIME, TIME, "long", rules, minutes);
    assert.equal(enter(2895), false);
    assert.equal(enter(2880), true);
    const saved = structuredClone(state);
    book.validate(saved);
    assert.equal(book.closePositions(saved, quotes, TIME + 2879 * MINUTE), 0);
    assert.equal(book.closePositions(saved, new Map(), TIME + 2880 * MINUTE), 0);
    assert.equal(book.closePositions(saved, quotes, TIME + 2880 * MINUTE), 1);
    assert.equal(saved.trades[0].reason, book.EXIT_REASONS.time);
  }
});
