"use strict";

const { USDT_SYMBOL } = require("./bybit");
const ORIGIN = "wss://stream.bybit.com/v5/public/linear";
const WINDOW = 180_000, MAX_EVENTS = 8192;
const positive = value => typeof value === "string" && /^(?:0|[1-9]\d{0,14})(?:\.\d{1,12})?$/.test(value) && Number(value) > 0 && Number(value) <= 1e12;
const time = value => Number.isSafeInteger(value) && value > 0;

// Public allLiquidation stream. Side denotes the liquidated POSITION and p is
// bankruptcy price, not fill price. Sums are approximate bankruptcy-price
// notional; no interpretation as P/L, funding, or actual executed fill value.
class IntelligenceLiquidations {
  constructor({ now = Date.now, WebSocketImpl = globalThis.WebSocket } = {}) {
    this.now = now; this.WebSocketImpl = WebSocketImpl;
    this.symbols = []; this.items = new Map(); this.socket = null;
    this.closed = false; this.ackAt = null; this.lastPong = null;
    this.nextAt = 0; this.heartbeat = null;
  }
  reset() {
    const socket = this.socket; this.socket = null;
    this.items.clear(); this.ackAt = this.lastPong = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    try { socket?.close(); } catch { /* best effort */ }
  }
  watch(symbols) {
    if (this.closed || !Array.isArray(symbols) || symbols.some(s => typeof s !== "string" || !USDT_SYMBOL.test(s))) return;
    const desired = [...new Set(symbols)].slice(0, 5).sort();
    if (desired.join("/") !== this.symbols.join("/")) { this.reset(); this.symbols = desired; this.nextAt = 0; }
    if (this.socket && (this.lastPong === null ? this.now() >= this.nextAt : this.now() - this.lastPong > 65_000)) this.reset();
    if (!desired.length || this.socket || this.now() < this.nextAt || typeof this.WebSocketImpl !== "function") return;
    this.nextAt = this.now() + 20_000;
    let ws;
    try { ws = new this.WebSocketImpl(ORIGIN); } catch { return; }
    this.socket = ws;
    const fail = () => { if (this.socket === ws) this.reset(); };
    const send = data => { try { ws.send(JSON.stringify(data)); } catch { fail(); } };
    ws.addEventListener("open", () => {
      if (this.socket !== ws) return;
      this.lastPong = this.now();
      send({ op: "subscribe", req_id: "poloq-intel-liquidations", args: desired.map(s => `allLiquidation.${s}`) });
      if (this.socket !== ws) return;
      this.heartbeat = setInterval(() => {
        if (this.socket !== ws) return;
        if (this.now() - this.lastPong > 65_000 || (this.ackAt === null && this.now() - this.lastPong > 19_000)) { fail(); return; }
        send({ op: "ping" });
      }, 20_000);
      this.heartbeat.unref?.();
    });
    ws.addEventListener("message", evt => {
      if (this.socket !== ws) return;
      if (typeof evt.data !== "string" || evt.data.length > 1024 * 1024) { fail(); return; }
      let msg; try { msg = JSON.parse(evt.data); } catch { fail(); return; }
      if (msg?.op === "pong" || msg?.op === "ping" || msg?.ret_msg === "pong") {
        if (this.now() - this.lastPong > 65_000) { fail(); return; }
        this.lastPong = this.now(); return;
      }
      if (msg?.op === "subscribe" && msg.req_id === "poloq-intel-liquidations") {
        if (msg.success !== true) { fail(); return; }
        if (this.ackAt !== null) return;
        this.ackAt = this.now();
        for (const symbol of desired) this.items.set(symbol, { rows: [], droppedThrough: 0 });
        return;
      }
      if (this.ackAt === null || typeof msg?.topic !== "string" || !msg.topic.startsWith("allLiquidation.")) return;
      const symbol = msg.topic.slice("allLiquidation.".length), item = this.items.get(symbol), now = this.now();
      if (!item) return;
      if (msg.type !== "snapshot" || !time(msg.ts) || Math.abs(msg.ts - now) > 60_000 || !Array.isArray(msg.data) || msg.data.length > 1024) { fail(); return; }
      for (const row of msg.data) {
        if (row?.s !== symbol || !["Buy", "Sell"].includes(row.S) || !time(row.T) || row.T < now - 60_000 || row.T > now + 10_000 || !positive(row.v) || !positive(row.p)) { fail(); return; }
        const notional = Number(row.v) * Number(row.p);
        if (!Number.isFinite(notional) || notional > 1e15) { fail(); return; }
        item.rows.push({ time: row.T, side: row.S, notional });
      }
      const cutoff = now - WINDOW - 15_000;
      item.rows = item.rows.filter(row => row.time >= cutoff);
      if (item.rows.length > MAX_EVENTS) {
        for (const row of item.rows.splice(0, item.rows.length - MAX_EVENTS)) item.droppedThrough = Math.max(item.droppedThrough, row.time);
      }
    });
    ws.addEventListener("error", fail); ws.addEventListener("close", fail);
  }
  snapshot(symbol, at = this.now()) {
    const item = this.items.get(symbol);
    if (!time(at) || !item || this.ackAt === null || at - this.ackAt < WINDOW || this.now() - this.lastPong > 65_000 || item.droppedThrough >= at - WINDOW) return null;
    let longCount = 0, shortCount = 0, longNotional = 0, shortNotional = 0;
    for (const row of item.rows) {
      if (row.time < at - WINDOW || row.time > at) continue;
      if (row.side === "Buy") { longCount++; longNotional += row.notional; }
      else { shortCount++; shortNotional += row.notional; }
    }
    return { windowMs: WINDOW, longCount, shortCount, longNotional, shortNotional };
  }
  close() { if (!this.closed) { this.closed = true; this.reset(); } }
}

module.exports = { IntelligenceLiquidations };
