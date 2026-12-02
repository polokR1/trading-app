"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { SpotStudy } = require("../backend/spot-study");
const { TradingService } = require("../backend/service");
const { latestClosedBar } = require("../backend/auto-scan");

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "poloqp-spot-study-"));
  let time = Date.UTC(2026, 11, 2, 12, 0), price = 100;
  const calls = [];
  const symbol = "BTCUSDT";
  const bybit = {
    async spotTickers() {
      calls.push("quote");
      return { time, tickers: [{ symbol, price, ask: price, bid: price * 0.9998, turnover: 20_000_000 }] };
    },
    async spotNews() { calls.push("news"); return { time, news: [] }; },
    async spotInstruments() { calls.push("instruments"); return { time, instruments: [{ symbol, base: "BTC", quote: "USDT" }] }; },
    async spotCandles() { calls.push("candles"); return { time, candles: [{ time: latestClosedBar(time), close: price }] }; }
  };
  const options = { bybit: () => bybit, now: () => time, monotonicNow: () => time,
    analyze: () => ({ grossPct: 3, netPct: 2.5, ready: true, validationTrades: 8, validationNetPct: 1 }) };
  const books = [];
  const create = () => { const study = new SpotStudy(directory, options); books.push(study); return study; };
  const initial = create();
  t.after(() => { for (const study of books) if (study.store) study.close(); rmSync(directory, { recursive: true, force: true }); });
  return { directory, study: initial, create, calls, close(book) { book.close(); books.splice(books.indexOf(book), 1); },
    async cycle(minutes, nextPrice) {
      time += minutes * 60_000;
      price = nextPrice;
      for (let i = 0; i < 8; i++) {
        books.at(-1).tick();
        await new Promise(resolve => setImmediate(resolve));
      }
      return books.at(-1).snapshot();
    } };
}

test("paired Paper books use one feed, survive restart and reopen only after their cooldown", async t => {
  const f = fixture(t);
  assert.equal(f.study.snapshot().running, false);
  assert.deepEqual(f.calls, []);
  const started = f.study.start().startedAt;
  const opened = await f.cycle(0, 100);
  assert.equal(opened.control.positions, 1);
  assert.deepEqual(opened.control, opened.cooldown);
  assert.deepEqual(f.calls, ["quote", "instruments", "news", "candles"]);
  const stopped = await f.cycle(10, 97.5);
  assert.equal(stopped.control.closed, 1);
  assert.deepEqual(stopped.control, stopped.cooldown);
  f.close(f.study);
  const restored = f.create();
  assert.equal(restored.snapshot().running, false);
  assert.equal(restored.snapshot().startedAt, started);
  restored.start();
  const retry = await f.cycle(20, 98);
  assert.equal(retry.control.positions, 1);
  assert.equal(retry.cooldown.positions, 0);
  assert.equal(retry.cooldown.blockedBars, 1);
  const sameBar = await f.cycle(1, 98);
  assert.equal(sameBar.cooldown.blockedBars, 1);
  const expired = await f.cycle(219, 98);
  assert.equal(expired.cooldown.positions, 1);
  restored.stop();
  assert.equal(restored.snapshot().running, false);
  assert.equal(restored.snapshot().cooldown.net, null, "an open position requires a fresh mark");
});

test("a failed paired write discards both candidate ledgers", async t => {
  const f = fixture(t);
  f.study.start();
  f.study.store.save = () => { throw new Error("simulated write failure"); };
  const failed = await f.cycle(0, 100);
  assert.equal(failed.status, "error");
  assert.equal(failed.running, false);
  assert.equal(failed.control.positions, 0);
  assert.equal(failed.cooldown.positions, 0);
});

test("a damaged comparison database is isolated from ordinary Paper commands", t => {
  const root = mkdtempSync(join(tmpdir(), "poloqp-study-corrupt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "paper-spot-study"));
  writeFileSync(join(root, "paper-spot-study", "state.sqlite"), "not sqlite");
  const service = new TradingService(root, { bybit: {} });
  t.after(() => service.close());
  assert.equal(service.dispatch({ type: "spotStudySnapshot" }).status, "error");
  assert.equal(service.dispatch({ type: "spotStudyStart" }).running, false);
  assert.throws(() => service.dispatch({ type: "spotStudyStart", environment: "live-trading" }), { code: "VALIDATION_ERROR" });
  assert.equal(service.dispatch({ type: "autoStart", environment: "paper-auto" }).running, true);
  assert.equal(service.dispatch({ type: "autoStop", environment: "paper-auto" }).running, false);
  service.close();
});
