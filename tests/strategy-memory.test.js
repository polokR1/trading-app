"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { StrategyMemory } = require("../backend/strategy-memory");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-strategy-"));
  const books = [];
  t.after(() => {
    for (const book of books) book.close();
    fs.rmSync(root, { force: true, recursive: true });
  });
  const create = () => { const book = new StrategyMemory(root); books.push(book); return book; };
  return { create, root };
}
const FROM = Date.parse("2026-11-30T14:00:00Z");
const base = { symbol: "ETHUSDT", openedAt: FROM };
const state = ({ positions = [], trades = [] } = {}) => ({ positions, trades });

test("strategy selections are isolated per environment/market and survive SQLite restart", t => {
  const { create } = fixture(t);
  const a = create();
  assert.deepEqual(a.selected("paper-auto", "spot"), ["model"]);
  assert.deepEqual(a.selected("live-trading", "futures"), ["model"]);
  assert.deepEqual(a.save("paper-auto", "spot", ["trend", "weekday"], false).selection, ["trend", "weekday"]);
  assert.deepEqual(a.save("demo-trading", "futures", ["breakout"], false).selection, ["breakout"]);
  assert.deepEqual(a.selected("live-trading", "futures"), ["model"]);
  assert.throws(() => a.save("paper-auto", "spot", ["weekday"], false), { code: "VALIDATION_ERROR" });
  assert.throws(() => a.save("paper-auto", "spot", ["model"], true), { code: "VALIDATION_ERROR" });
  assert.throws(() => a.selected("live-trading", "invalid"), { code: "VALIDATION_ERROR" });
  a.close();
  const b = create();
  assert.deepEqual(b.selected("paper-auto", "spot"), ["trend", "weekday"]);
  assert.deepEqual(b.selected("demo-trading", "futures"), ["breakout"]);
});

test("Paper trade outcomes persist and report a fee-inclusive net result without double subtracting fees", t => {
  const { create } = fixture(t);
  const a = create();
  a.save("paper-auto", "spot", ["trend"], false);
  assert.equal(a.observePaper("paper-auto", "spot", state({ positions: [base] }),
    { symbol: "ETHUSDT", side: "long", openedAt: FROM, strategy: "trend" }), true);
  assert.equal(a.observePaper("paper-auto", "spot", state({ positions: [base] })), false);
  const trade = { ...base, closedAt: FROM + 3_600_000, pnl: 2.5, fees: 0.27 };
  assert.equal(a.observePaper("paper-auto", "spot", state({ trades: [trade] })), true);
  assert.equal(a.observePaper("paper-auto", "spot", state({ trades: [trade] })), false);
  const snapshot = a.snapshot("paper-auto", "spot", false);
  assert.equal(snapshot.recorded, 1);
  assert.equal(snapshot.summary.totalTrades, 1);
  assert.equal(snapshot.summary.bySelection[0].netUsdt, 2.5);
  assert.equal(snapshot.summary.bySelection[0].feesUsdt, 0.27);
  assert.deepEqual(snapshot.recent[0].selection, ["trend"]);
  assert.equal(snapshot.recent[0].strategy, "trend");
  assert.equal(snapshot.summary.byStrategy[0].strategy, "trend");
  assert.equal(snapshot.summary.byStrategy[0].netUsdt, 2.5);
  assert.deepEqual(snapshot.summary.byUtcHour.map(x => [x.dayUtc, x.hourUtc, x.netUsdt]), [[0, 14, 2.5]]);
  assert.equal(a.snapshot("demo-trading", "spot", false).recorded, 0);
  a.close();
  assert.equal(create().snapshot("paper-auto", "spot", false).summary.bySelection[0].netUsdt, 2.5);
});

test("an already open Paper position keeps the originally selected strategy after restart", t => {
  const { create } = fixture(t);
  const a = create();
  a.save("paper-auto", "spot", ["trend"], false);
  a.observePaper("paper-auto", "spot", state({ positions: [base] }),
    { symbol: "ETHUSDT", side: "long", openedAt: FROM, strategy: "trend" });
  a.close();
  const b = create();
  b.excludeExisting("paper-auto", "spot", state({ positions: [base] }));
  b.save("paper-auto", "spot", ["breakout"], false);
  b.observePaper("paper-auto", "spot", state({ trades: [{ ...base, closedAt: FROM + 900_000,
    pnl: -1.5, fees: 0.12 }] }));
  assert.deepEqual(b.snapshot("paper-auto", "spot", false).recent[0].selection, ["trend"]);
  assert.equal(b.snapshot("paper-auto", "spot", false).recent[0].strategy, "trend");
});

test("Futures Paper remembers the opening strategy until funding settles after restart", t => {
  const { create } = fixture(t);
  const a = create();
  a.save("paper-futures", "futures", ["poloq"], false);
  const position = { ...base, symbol: "OUSDT", side: "short" };
  a.observePaper("paper-futures", "futures", state({ positions: [position] }), {
    ...position, strategy: "poloq"
  });
  const closedAt = FROM + 900_000;
  const pending = { ...position, closedAt, pnl: 2, fees: 0.2, funding: 0, fundingCheckedAt: FROM };
  a.observePaper("paper-futures", "futures", state({ trades: [pending] }));
  assert.equal(a.snapshot("paper-futures", "futures", false).recorded, 0);
  a.close();

  const b = create();
  const legacy = { ...pending, symbol: "BTCUSDT" };
  b.excludeExisting("paper-futures", "futures", state({ trades: [pending, legacy] }));
  b.save("paper-futures", "futures", ["breakout"], false);
  const settled = { ...pending, pnl: 2.5, funding: 0.5, fundingCheckedAt: closedAt };
  const finalState = state({ trades: [settled, { ...legacy, fundingCheckedAt: closedAt }] });
  assert.equal(b.observePaper("paper-futures", "futures", finalState), true);
  assert.equal(b.observePaper("paper-futures", "futures", finalState), false);
  const { recorded, recent, summary: report } = b.snapshot("paper-futures", "futures", false);
  assert.equal(recorded, 1);
  assert.equal(recent[0].symbol, "OUSDT");
  assert.deepEqual(recent[0].selection, ["poloq"]);
  assert.equal(recent[0].strategy, "poloq");
  assert.equal(report.byStrategy[0].netUsdt, 2.5);
  assert.equal(report.byStrategy[0].fundingUsdt, 0.5);
});

test("Paper records and restores one-letter and maximum-length Bybit USDT symbols", t => {
  const { create } = fixture(t);
  const book = create();
  const symbols = ["OUSDT", "A".repeat(32) + "USDT", "ETHUSDT"];
  for (const [index, symbol] of symbols.entries()) {
    const position = { symbol, openedAt: FROM + index * 3_600_000 };
    assert.equal(book.observePaper("paper-auto", "spot", state({ trades: [{ ...position,
      closedAt: position.openedAt + 900_000, pnl: 1, fees: 0.2 }] })), true);
  }
  book.close();
  const report = create().snapshot("paper-auto", "spot", false);
  assert.equal(report.recorded, 3);
  assert.deepEqual(new Set(report.recent.map(row => row.symbol)), new Set(symbols));
});

test("pre-existing historical trades are not re-labeled as newly learned strategy evidence", t => {
  const { create } = fixture(t);
  const a = create();
  const old = { ...base, closedAt: FROM + 900_000, pnl: 3, fees: 0.2 };
  a.excludeExisting("paper-auto", "spot", state({ trades: [old] }));
  assert.equal(a.observePaper("paper-auto", "spot", state({ trades: [old] })), false);
  assert.equal(a.snapshot("paper-auto", "spot", false).recorded, 0);
});


test("stored outcomes can suggest a previously used Paper strategy without selecting it or starting Live", t => {
  const { create } = fixture(t);
  const a = create();
  a.save("paper-auto", "spot", ["trend"], false);
  for (let n = 0; n < 30; n++) {
    const openedAt = FROM + n * 2 * 3_600_000;
    const position = { symbol: "ETHUSDT", openedAt };
    const evidence = { symbol: "ETHUSDT", side: "long", openedAt, strategy: "trend" };
    a.observePaper("paper-auto", "spot", state({ positions: [position] }), evidence);
    a.observePaper("paper-auto", "spot", state({ trades: [{
      ...position, closedAt: openedAt + 900_000, pnl: 1.2, fees: 0.06
    }] }));
  }
  const sample = a.snapshot("paper-auto", "spot", false);
  assert.equal(sample.summary.byStrategy[0].trades, 30);
  assert.deepEqual(sample.recommendation.selection, ["trend"]);
  assert.equal(sample.recommendation.trades, 30);
  assert.deepEqual(a.selected("paper-auto", "spot"), ["trend"]);
  assert.equal(a.snapshot("live-trading", "spot", false).recommendation, null);
  a.save("paper-auto", "spot", ["breakout"], false);
  assert.deepEqual(a.selected("paper-auto", "spot"), ["breakout"],
    "suggestions never overwrite the selected strategy");
});
