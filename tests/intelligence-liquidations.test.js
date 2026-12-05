"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { IntelligenceLiquidations } = require("../backend/intelligence-liquidations");

test("public liquidation samples require acknowledged continuous three-minute window and classify the position side", t => {
  let now = Date.parse("2026-12-03T12:00:00Z");
  const sockets = [];
  class WS extends EventTarget {
    constructor(url) { super(); this.url = url; this.sent = []; sockets.push(this); }
    send(value) { this.sent.push(JSON.parse(value)); }
    close() { this.dispatchEvent(new Event("close")); }
    message(value) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
  }
  const observer = new IntelligenceLiquidations({ now: () => now, WebSocketImpl: WS });
  t.after(() => observer.close());
  observer.watch(["BTCUSDT"]);
  const ws = sockets[0];
  assert.equal(ws.url, "wss://stream.bybit.com/v5/public/linear");
  ws.dispatchEvent(new Event("open"));
  assert.deepEqual(ws.sent[0], { op: "subscribe", req_id: "poloq-intel-liquidations", args: ["allLiquidation.BTCUSDT"] });
  assert.equal(observer.snapshot("BTCUSDT"), null);
  ws.message({ op: "subscribe", req_id: "poloq-intel-liquidations", success: true });
  for (let i = 0; i < 6; i++) { now += 30_000; ws.message({ op: "pong" }); }
  const completeZero = observer.snapshot("BTCUSDT");
  assert.deepEqual(completeZero, { windowMs: 180000, longCount: 0, shortCount: 0, longNotional: 0, shortNotional: 0 });
  ws.message({ topic: "allLiquidation.BTCUSDT", type: "snapshot", ts: now, data: [
    { s: "BTCUSDT", T: now - 500, S: "Buy", v: "2", p: "100" },
    { s: "BTCUSDT", T: now - 200, S: "Sell", v: "3", p: "90" }
  ] });
  assert.deepEqual(observer.snapshot("BTCUSDT"), { windowMs: 180000, longCount: 1, shortCount: 1, longNotional: 200, shortNotional: 270 });
  ws.message({ topic: "allLiquidation.BTCUSDT", type: "snapshot", ts: now, data: [{ s: "BTCUSDT", T: now, S: "Buy", v: "-1", p: "100" }] });
  assert.equal(observer.snapshot("BTCUSDT"), null, "broken stream is unavailable rather than zero");
  observer.close();
  observer.watch(["ETHUSDT"]);
  assert.equal(sockets.length, 1);
});
