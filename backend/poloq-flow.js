"use strict";

// Poloq strategy: executed taker-side notional from Bybit PUBLIC WebSocket trades.
// A continuous, acknowledged subscription is mandatory; no candle-based substitutes.
const { Store } = require("./store");
const { utcSlot } = require("./market-calendar");
const { USDT_SYMBOL } = require("./bybit");
const { metricGate } = require("./poloq-insights");

const ENV = "poloq-orderflow";
const PUBLIC_URL = Object.freeze({ spot: "wss://stream.bybit.com/v5/public/spot",
  futures: "wss://stream.bybit.com/v5/public/linear" });
const MARKETS = ["spot", "futures"];
const LOOKBACK = 180_000;
const MIN_TRADES = 36;
const MIN_NOTIONAL = 10_000;
const MIN_IMBALANCE = 0.30;
const MAX_SYMBOLS = 16;
const OWNER_MAX_AGE = 8 * 60_000;
const MAX_SAMPLES = 15000;
const MAX_EVENTS = 32_768;
const MAX_AGE = 12_000;
const BUCKET = 6 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const HORIZON = 15 * 60_000;
const MIN_RESEARCH = 30;
const STORAGE_RETRY_MS = 60_000;
const number = value => typeof value === "number" && Number.isFinite(value);
const bounded = value => typeof value === "string" && /^(?:0|[1-9]\d{0,14})(?:\.\d{1,12})?$/.test(value)
  && Number(value) > 0 && Number.isFinite(Number(value)) && Number(value) <= 1e12;
const validTime = n => Number.isSafeInteger(n) && n > 0 && n < 8_640_000_000_000_000;
const key = (market, symbol) => market + "/" + symbol;
const failure = () => Object.assign(new Error("Poloq strategy: nieprawidłowe dane."),
  { code: "VALIDATION_ERROR" });
const validCost = cost => number(cost) && cost >= 0 && cost <= 5;

// Keep only executed regular public trades; block/RPI trades can have different microstructure.
function parseBatch(message, market, symbol, now) {
  if (!message || message.topic !== "publicTrade." + symbol || message.type !== "snapshot"
      || !Array.isArray(message.data) || message.data.length > 1024
      || !validTime(message.ts) || message.ts > now + 10_000 || message.ts < now - 60_000
      || !MARKETS.includes(market)) throw failure();
  return message.data.map(row => {
    if (!row || row.s !== symbol || !["Buy", "Sell"].includes(row.S)
        || !validTime(row.T) || row.T > now + 10_000 || row.T < now - 60_000
        || !bounded(row.p) || !bounded(row.v)
        || typeof row.i !== "string" || row.i.length < 1 || row.i.length > 128
        || typeof row.BT !== "boolean" || row.RPI !== undefined && typeof row.RPI !== "boolean") {
      throw failure();
    }
    const price = Number(row.p), size = Number(row.v), notional = price * size;
    if (!number(notional) || notional <= 0 || notional > 1e13) throw failure();
    return { id: row.i, time: row.T, price, buy: row.S === "Buy" ? notional : 0,
      sell: row.S === "Sell" ? notional : 0, skip: row.BT || row.RPI === true };
  });
}

// In-memory microstructure data is cleared on disconnection. Never stitch
// disconnected windows or pretend missing orders are zero volume.
class PoloqFlow {
  constructor({ now = Date.now, WebSocketImpl = globalThis.WebSocket } = {}) {
    this.now = now;
    this.WebSocketImpl = WebSocketImpl;
    this.closed = false;
    this.channels = new Map(MARKETS.map(market => [market, {
      socket: null, connected: false, desired: [], protected: [], owners: new Map(), ack: new Set(), pending: new Map(),
      items: new Map(), heartbeat: null, reconnect: null, lastPong: null, req: 0
    }]));
  }
  clear(channel) {
    channel.ack.clear();
    channel.pending.clear();
    channel.items.clear();
    channel.connected = false;
    if (channel.heartbeat) clearInterval(channel.heartbeat);
    channel.heartbeat = null;
  }
  connect(market) {
    const ch = this.channels.get(market);
    if (this.closed || ch.socket || !ch.desired.length || typeof this.WebSocketImpl !== "function") return;
    let ws;
    try { ws = new this.WebSocketImpl(PUBLIC_URL[market]); }
    catch { this.retry(market); return; }
    ch.socket = ws;
    ws.addEventListener("open", () => {
      if (this.closed || ch.socket !== ws) return;
      ch.connected = true;
      ch.lastPong = this.now();
      this.subscribe(market, "subscribe", ch.desired);
      ch.heartbeat = setInterval(() => {
        if (ch.socket !== ws || this.closed) return;
        if (this.now() - ch.lastPong > 65_000) { ws.close(); return; }
        this.send(ch, { op: "ping" });
      }, 20_000);
    });
    ws.addEventListener("message", evt => {
      if (this.closed || ch.socket !== ws) return;
      let body;
      try {
        if (typeof evt.data !== "string" || evt.data.length > 1024 * 1024) return;
        body = JSON.parse(evt.data);
      } catch { return; }
      if (body.op === "ping" || body.op === "pong") { ch.lastPong = this.now(); return; }
      if (body.op === "subscribe" || body.op === "unsubscribe") {
        const pending = ch.pending.get(body.req_id);
        if (!pending) return;
        ch.pending.delete(body.req_id);
        if (body.success !== true) { ws.close(); return; }
        for (const symbol of pending.symbols) {
          if (pending.op === "subscribe" && ch.desired.includes(symbol)) {
            ch.ack.add(symbol);
            ch.items.set(symbol, { startedAt: this.now(), lastAt: null,
              events: [], first: 0, droppedThrough: 0, ids: new Set() });
          } else if (pending.op === "unsubscribe") { ch.ack.delete(symbol); ch.items.delete(symbol); }
        }
        return;
      }
      if (typeof body.topic !== "string" || !body.topic.startsWith("publicTrade.")) return;
      const symbol = body.topic.slice("publicTrade.".length);
      if (!ch.ack.has(symbol) || !ch.desired.includes(symbol)) return;
      const item = ch.items.get(symbol);
      if (!item) return;
      const receivedAt = this.now();
      let batch;
      try { batch = parseBatch(body, market, symbol, receivedAt); }
      catch { ch.items.delete(symbol); ch.ack.delete(symbol); ws.close(); return; }
      for (const event of batch) {
        if (event.skip || item.ids.has(event.id)) continue;
        item.ids.add(event.id);
        item.events.push(event);
        item.lastAt = receivedAt;
      }
      const cutoff = receivedAt - LOOKBACK - 10_000;
      while (item.first < item.events.length) {
        const oldest = item.events[item.first];
        if (oldest.time >= cutoff && item.events.length - item.first <= MAX_EVENTS) break;
        if (oldest.time >= cutoff) item.droppedThrough = Math.max(item.droppedThrough, oldest.time);
        item.ids.delete(oldest.id);
        item.first++;
      }
      // Compact in batches so every additional trade needs constant amortized work.
      if (item.first >= 512 && item.first * 2 >= item.events.length) {
        item.events = item.events.slice(item.first);
        item.first = 0;
      }
    });
    const disconnect = () => {
      if (ch.socket !== ws) return;
      ch.socket = null;
      this.clear(ch);
      this.retry(market);
    };
    ws.addEventListener("close", disconnect);
    ws.addEventListener("error", () => { try { ws.close(); } catch { disconnect(); } });
  }
  send(ch, body) {
    try {
      if (ch.socket?.readyState === 1) ch.socket.send(JSON.stringify(body));
    } catch { try { ch.socket?.close(); } catch { /* No stale signal */ } }
  }
  subscribe(market, op, symbols) {
    const ch = this.channels.get(market);
    if (!ch.connected || !symbols.length) return;
    const req_id = "poloq-" + (++ch.req);
    ch.pending.set(req_id, { op, symbols });
    this.send(ch, { req_id, op, args: symbols.map(s => "publicTrade." + s) });
  }
  retry(market) {
    const ch = this.channels.get(market);
    if (this.closed || ch.reconnect || !ch.desired.length) return;
    ch.reconnect = setTimeout(() => {
      ch.reconnect = null;
      this.connect(market);
    }, 5000);
  }
  watch(market, symbols, owner = "default") {
    if (!MARKETS.includes(market) || !Array.isArray(symbols)
        || typeof owner !== "string" || !/^[a-z0-9-]{1,48}(?:\/[a-z]{3,8})?$/.test(owner)
        || symbols.some(s => typeof s !== "string" || !USDT_SYMBOL.test(s))) throw failure();
    if (this.closed) return;
    const ch = this.channels.get(market), now = this.now();
    // Independently running Paper/Demo/Live scanners must share a union of
    // subscriptions rather than replace one another's warmed-up trade tape.
    for (const [id, info] of ch.owners) {
      if (now - info.time > OWNER_MAX_AGE) ch.owners.delete(id);
    }
    if (symbols.length) ch.owners.set(owner, { time: now, symbols: [...new Set(symbols)].slice(0, 8) });
    else ch.owners.delete(owner);
    this.updateDesired(market);
  }
  protect(market, symbols) {
    if (!MARKETS.includes(market) || !Array.isArray(symbols) || symbols.some(s => typeof s !== "string" || !USDT_SYMBOL.test(s))) throw failure();
    if (this.closed) return;
    const ch = this.channels.get(market), next = [...new Set(symbols)].slice(0, MAX_SYMBOLS);
    if (next.join("/") === ch.protected.join("/")) return;
    ch.protected = next;
    this.updateDesired(market);
  }
  watching(market) { return this.channels.get(market)?.desired.slice() ?? []; }
  subscriptionStatus(market) {
    const channel = this.channels.get(market);
    return { requested: channel.desired.length, connected: channel.connected ? channel.ack.size : 0 };
  }
  updateDesired(market) {
    const ch = this.channels.get(market);
    const requested = new Set([...ch.protected, ...[...ch.owners.values()].flatMap(info => info.symbols)]);
    // Keep already-warmed subscriptions when possible. New symbols consume only
    // available capacity; there is never a flickering cross-market replacement.
    const wanted = [
      ...ch.protected,
      ...ch.desired.filter(symbol => !ch.protected.includes(symbol) && requested.has(symbol)),
      ...[...requested].filter(symbol => !ch.protected.includes(symbol) && !ch.desired.includes(symbol))
    ].slice(0, MAX_SYMBOLS);
    const removed = ch.desired.filter(symbol => !wanted.includes(symbol));
    const added = wanted.filter(symbol => !ch.desired.includes(symbol));
    ch.desired = wanted;
    for (const symbol of removed) { ch.ack.delete(symbol); ch.items.delete(symbol); }
    if (!wanted.length) {
      if (ch.reconnect) { clearTimeout(ch.reconnect); ch.reconnect = null; }
      try { ch.socket?.close(); } catch { /* No stale signal */ }
    } else if (ch.connected) {
      this.subscribe(market, "unsubscribe", removed);
      this.subscribe(market, "subscribe", added);
    } else this.connect(market);
  }
  unwatch(market, owner = "default") { this.watch(market, [], owner); }
  snapshot(market, symbol, at = this.now()) {
    return this.windowSnapshot(market, symbol, at, LOOKBACK, MIN_TRADES, MIN_NOTIONAL);
  }
  shortSnapshot(market, symbol, at = this.now(), windowMs = 15_000) {
    if (![15_000, 60_000].includes(windowMs)) throw failure();
    return this.windowSnapshot(market, symbol, at, windowMs, 1, 0);
  }
  windowSnapshot(market, symbol, at, windowMs, minTrades, minNotional) {
    if (!MARKETS.includes(market) || typeof symbol !== "string" || !USDT_SYMBOL.test(symbol)
        || !validTime(at)) throw failure();
    const ch = this.channels.get(market), item = ch.items.get(symbol);
    const ageMs = item?.lastAt == null ? null : Math.max(0, at - item.lastAt);
    const warmupMs = item ? Math.max(0, windowMs - (at - item.startedAt)) : windowMs;
    const unavailable = reason => ({ ready: false, symbol, market, reason,
      buyUsdt: null, sellUsdt: null, deltaUsdt: null, imbalance: null, trades: 0, firstPrice: null, lastPrice: null,
      ageMs, warmupMs, connected: ch.connected && ch.ack.has(symbol) });
    if (!ch.connected || !ch.ack.has(symbol) || !item || at - item.startedAt < windowMs) {
      return unavailable(windowMs === LOOKBACK ? "Poloq strategy: zbieranie pełnego 3-minutowego okna transakcji WebSocket."
        : "Poloq Scalping: zbieranie pełnego krótkiego okna transakcji WebSocket.");
    }
    if (!item.lastAt || at - item.lastAt > MAX_AGE) return unavailable("Poloq strategy: brak świeżych wykonanych transakcji.");
    const from = at - windowMs;
    if (item.droppedThrough >= from) {
      return unavailable("Poloq strategy: zbyt wiele transakcji w 3-minutowym oknie. Oczekiwanie na pełne dane.");
    }
    let buyUsdt = 0, sellUsdt = 0, trades = 0, first = null, last = null;
    for (let index = item.first; index < item.events.length; index++) {
      const row = item.events[index];
      if (row.time < from || row.time > at) continue;
      trades++;
      buyUsdt += row.buy;
      sellUsdt += row.sell;
      if (!first || row.time < first.time) first = row;
      if (!last || row.time >= last.time) last = row;
    }
    if (!trades) return unavailable("Poloq strategy: brak świeżych wykonanych transakcji.");
    const total = buyUsdt + sellUsdt, deltaUsdt = buyUsdt - sellUsdt;
    const imbalance = total ? deltaUsdt / total : 0;
    const enough = trades >= minTrades && total >= minNotional;
    return { market, symbol, ready: enough, trades,
      buyUsdt, sellUsdt, deltaUsdt, imbalance, firstPrice: first.price, lastPrice: last.price,
      time: at, ageMs, warmupMs, connected: true,
      reason: enough ? null : "Poloq strategy: zbyt mało transakcji lub wartości obrotu w oknie." };
  }
  close() {
    this.closed = true;
    for (const ch of this.channels.values()) {
      if (ch.reconnect) clearTimeout(ch.reconnect);
      ch.reconnect = null;
      const socket = ch.socket; ch.socket = null;
      this.clear(ch);
      try { socket?.close(); } catch { /* safe shutdown */ }
    }
  }
}

// Persist measured outcomes of prior trade-flow conditions, not merely
// price forecasts: no candles, no API credentials and no backfilled missing trades.
class PoloqResearch {
  constructor(root) {
    this.store = new Store(root, ENV);
    try {
      const loaded = this.store.load();
      this.state = loaded?.snapshot ?? { environment: ENV, rows: [] };
      if (this.state.environment !== ENV || !Array.isArray(this.state.rows)
          || this.state.rows.length > MAX_SAMPLES || this.state.rows.some(row =>
            !MARKETS.includes(row.market) || typeof row.symbol !== "string" || !USDT_SYMBOL.test(row.symbol)
            || !validTime(row.time) || !["long", "short"].includes(row.side)
            || !number(row.entry) || row.entry <= 0 || !number(row.costPct)
            || row.costPct < 0 || row.costPct > 5 || !number(row.imbalance)
            || row.imbalance < -1 || row.imbalance > 1 || row.netPct != null && !number(row.netPct))) {
        throw failure();
      }
      this.revision = loaded?.revision ?? this.store.save(this.state, 0, { type: "initialize" });
    } catch (error) {
      this.store.close();
      throw error;
    }
  }
  commit(rows) {
    const next = { environment: ENV, rows: rows.slice(-MAX_SAMPLES) };
    const revision = this.store.save(next, this.revision, { type: "orderflow-sample" });
    this.state = next;
    this.revision = revision;
  }
  // One non-overlapping 15min observation per symbol; price is an up-to-date quote,
  // not a retrospective candle. Delay settlement until a future quote is available.
  observe(market, symbol, snapshot, mid, costPct, at) {
    if (!MARKETS.includes(market) || typeof symbol !== "string" || !USDT_SYMBOL.test(symbol) || !validTime(at)
        || !number(mid) || mid <= 0 || !number(costPct) || costPct < 0 || costPct > 5) throw failure();
    const rows = [...this.state.rows];
    let changed = false;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      if (row.market !== market || row.symbol !== symbol || row.netPct !== null || row.expired === true) continue;
      if (at - row.time >= HORIZON && at - row.time <= 3 * HORIZON) {
        const move = row.side === "long" ? mid / row.entry - 1 : 1 - mid / row.entry;
        rows[index] = { ...row, netPct: 100 * move - row.costPct, closedAt: at };
        changed = true;
      } else if (at - row.time > 3 * HORIZON) {
        // This is a gap: discard, do not manufacture a delayed outcome.
        rows[index] = { ...row, expired: true };
        changed = true;
      }
    }
    // Sample one pre-scheduled hour per UTC 6h block and day, rotating the
    // sampled hour daily to cover all 168 weekly slots. At most four complete
    // outcomes per symbol/day preserves multi-month evidence without a huge WAL.
    const day = Math.floor(at / DAY_MS);
    const scheduledHour = day % 6;
    const sampledHour = Math.floor((at % BUCKET) / HOUR_MS);
    if (snapshot?.ready && Number.isFinite(snapshot.imbalance)
        && Math.abs(snapshot.imbalance) >= MIN_IMBALANCE && sampledHour === scheduledHour) {
      const bucket = Math.floor(at / BUCKET);
      if (!rows.some(row => row.market === market && row.symbol === symbol
          && Math.floor(row.time / BUCKET) === bucket)) {
        rows.push({ market, symbol, time: at, side: snapshot.imbalance > 0 ? "long" : "short",
          entry: mid, costPct, imbalance: snapshot.imbalance, netPct: null });
        changed = true;
      }
    }
    if (changed) this.commit(rows);
  }
  grade(market, symbol, side, at) {
    const { dayUtc, hourUtc } = utcSlot(at);
    const group = dayUtc >= 5 ? "weekend" : "weekday";
    const band = Math.floor(hourUtc / 6);
    const samples = this.state.rows.filter(row =>
      row.market === market && row.symbol === symbol && row.side === side
      && number(row.netPct) && row.time < at - HORIZON
      && ((utcSlot(row.time).dayUtc >= 5 ? "weekend" : "weekday") === group)
      && Math.floor(utcSlot(row.time).hourUtc / 6) === band)
      .sort((a, b) => a.time - b.time);
    if (samples.length < MIN_RESEARCH) return { ready: false, samples: samples.length,
      reason: "Poloq strategy: uczę się skuteczności w tej porze tygodnia (minimum 30 historycznych pomiarów)." };
    const split = Math.floor(samples.length * 0.6);
    const training = samples.slice(0, split), evaluation = samples.slice(split);
    const avg = list => list.reduce((sum, item) => sum + item.netPct, 0) / list.length;
    const trainingNet = avg(training), evaluationNet = avg(evaluation);
    const wins = evaluation.filter(row => row.netPct > 0).length;
    const winRate = wins / evaluation.length;
    const ready = trainingNet > 0 && evaluationNet > 0 && winRate > 0.55;
    const edgeNetPct = ready ? Math.min(trainingNet, evaluationNet, 2) : null;
    return { ready, samples: samples.length, evaluationTrades: evaluation.length, winRate,
      trainingNet, evaluationNet, edgeNetPct,
      reason: ready ? "Wstępnie dodatni wynik badania przepływu dla tej pory tygodnia."
        : "Poloq strategy: brak dodatniego wyniku w późniejszym okresie badania." };
  }
  summary(market) {
    const rows = this.state.rows.filter(row => row.market === market);
    const settled = rows.filter(row => number(row.netPct));
    return { market, observations: rows.length, settled: settled.length,
      byUtcTime: Array.from({ length: 168 }, (_, slot) => {
        const entries = settled.filter(row => utcSlot(row.time).slot === slot);
        return { dayUtc: Math.floor(slot / 24), hourUtc: slot % 24, samples: entries.length,
          avgNetPct: entries.length ? entries.reduce((sum, row) => sum + row.netPct, 0) / entries.length : null };
      }) };
  }
  close() { this.store.close(); }
}

class PoloqEngine {
  constructor(root, { now = Date.now, WebSocketImpl = globalThis.WebSocket, trainer = null, insights = null, insightsRequired = false, log = () => {} } = {}) {
    this.root = root;
    this.now = now;
    this.log = log;
    this.flow = new PoloqFlow({ now, WebSocketImpl });
    this.trainer = trainer;
    this.insights = insights;
    this.insightsRequired = insightsRequired;
    this.research = null;
    this.storageFailed = false;
    this.storageRetryAt = 0;
    this.openResearch();
  }
  storageFailure(stage, error) {
    this.storageFailed = true;
    this.storageRetryAt = this.now() + STORAGE_RETRY_MS;
    const errorCode = error?.code === "STORE_CONFLICT" || error?.code === "STORE_INVALID" || error?.code === "VALIDATION_ERROR"
      ? error.code : "STORAGE_ERROR";
    try { this.log("operation-error", { operation: "poloq-orderflow-" + stage, errorCode, status: "error" }); }
    catch { /* An unavailable diagnostic destination must not block trading. */ }
  }
  openResearch() {
    const recovering = this.storageFailed;
    try {
      // Keep the previous durable database. Reopening reloads its revision
      // and never replaces a database with an empty state after a write error.
      this.research?.close();
      this.research = new PoloqResearch(this.root);
      this.storageFailed = false;
      this.storageRetryAt = 0;
      if (recovering) {
        try { this.log("operation-complete", { operation: "poloq-orderflow-open", status: "ready" }); }
        catch { /* Database recovery is independent of diagnostics. */ }
      }
    } catch (error) { this.storageFailure("open", error); }
  }
  watch(market, symbols, owner = "default") { this.flow.watch(market, symbols, owner); }
  unwatch(market, owner = "default") { this.flow.unwatch(market, owner); }
  watchCandidates(market, eligible, activeSymbols, owner) {
    const watched = this.insights ? this.insights.plan(market, eligible, activeSymbols) : eligible.slice(0, 8).map(item => item.ticker.symbol);
    this.watch(market, watched, owner);
    // Analyze only currently tradable entries. Fixed pairs and active positions
    // can remain monitored without qualifying for a new order.
    return watched.flatMap(symbol => eligible.filter(item => item.ticker.symbol === symbol)).slice(0, 8);
  }
  record(...args) { try { this.insights?.record(...args); } catch { /* ancillary diagnostics must not block protective exits */ } }
  recordEntry(...args) { try { this.insights?.recordEntry(...args); } catch { /* research is separate from order state */ } }
  evaluate(market, symbol, side, mid, costPct, at = this.now(), owner = "paper") {
    const snapshot = this.flow.snapshot(market, symbol, at);
    const validInput = validCost(costPct) && number(mid) && mid > 0;
    if (this.storageFailed && this.now() >= this.storageRetryAt) this.openResearch();
    let grade = { ready: false, samples: 0, reason: "Poloq strategy: brak wystarczających danych." };
    // Candidate input validation is independent of storage. In particular,
    // unusually high Futures funding costs must not poison the shared engine.
    if (!this.storageFailed && validInput) {
      try {
        this.research.observe(market, symbol, snapshot, mid, costPct, at);
        grade = this.research.grade(market, symbol, side, at);
      } catch (error) { this.storageFailure("save", error); }
    }
    // Historical model is learned only from verified Bybit trade archives and
    // chronologically held-out days, never from candle return proxies.
    // Pinning and experimental source selection are Paper-only. Keep the
    // original exchange automatic longest-model policy and entry guards.
    const exchange = typeof owner === "string" && /^(?:live-trading|demo-trading)(?:\/|$)/.test(owner);
    const policy = exchange ? { mode: "auto", strictLongest: true, localOnly: /^live-trading(?:\/|$)/.test(owner) }
      : this.insights?.config(market) ?? { mode: "auto" }, trace = {};
    const historical = validInput && snapshot.ready && !this.storageFailed && policy.mode !== "realtime"
      ? this.trainer?.grade(market, symbol, side, at, snapshot.imbalance, costPct, policy, trace) : null;
    const evidence = historical?.ready ? historical : policy.mode === "pinned"
      ? { ready: false, samples: historical?.samples ?? 0, reason: trace.modelReason ?? "Przypięty model nie kwalifikuje się do wejścia." }
      : grade;
    const aligned = side === "long" ? snapshot.imbalance >= MIN_IMBALANCE : snapshot.imbalance <= -MIN_IMBALANCE;
    const insightsAvailable = !this.insightsRequired || Boolean(this.insights && !this.insights.failed);
    const ready = validInput && snapshot.ready && aligned && evidence.ready && !this.storageFailed && insightsAvailable;
    const estimated = ready ? evidence.edgeNetPct : null;
    const source = !ready ? "none" : historical?.ready ? "history" : "realtime";
    const gates = [metricGate("connection", "Potwierdzona subskrypcja WebSocket", snapshot.connected === true, true, snapshot.connected === true),
      metricGate("warmup", "Pozostałe rozgrzewanie (ms)", snapshot.warmupMs, 0, snapshot.warmupMs === 0),
      metricGate("fresh", "Wiek ostatniej transakcji (ms)", snapshot.ageMs, MAX_AGE, snapshot.ageMs == null ? false : snapshot.ageMs <= MAX_AGE),
      metricGate("trades", "Liczba transakcji", snapshot.trades, MIN_TRADES, snapshot.trades >= MIN_TRADES),
      metricGate("notional", "Wartość transakcji (USDT)", snapshot.buyUsdt === null ? null : snapshot.buyUsdt + snapshot.sellUsdt, MIN_NOTIONAL,
        snapshot.buyUsdt === null ? null : snapshot.buyUsdt + snapshot.sellUsdt >= MIN_NOTIONAL),
      metricGate("imbalance", "Agresja (%)", snapshot.imbalance === null ? null : snapshot.imbalance * 100, side === "long" ? 30 : -30,
        snapshot.imbalance === null ? null : aligned),
      metricGate("archive", "Zwalidowana przewaga archiwalna (%)", historical?.edgeNetPct ?? null, .15, historical?.ready === true),
      metricGate("realtime", "Liczba obserwacji bieżących", grade.samples, MIN_RESEARCH, grade.ready),
      metricGate("evidence", "Wybrane źródło potwierdza sygnał", evidence.ready === true, true, evidence.ready === true),
      metricGate("research-input", "Dopuszczalny koszt badania (%)", number(costPct) ? costPct : null, 5, validInput),
      metricGate("storage", "Baza obserwacji działa", !this.storageFailed, true, !this.storageFailed),
      metricGate("settings", "Konfiguracja monitorowania dostępna", insightsAvailable, true, insightsAvailable)];
    return { strategy: "poloq", ready, grossPct: estimated === null ? 0 : estimated + costPct,
      netPct: estimated, validationTrades: evidence.evaluationTrades ?? 0,
      validationNetPct: evidence.evaluationNet ?? null,
      flow: { buyUsdt: snapshot.buyUsdt, sellUsdt: snapshot.sellUsdt,
        deltaUsdt: snapshot.deltaUsdt, imbalance: snapshot.imbalance, trades: snapshot.trades,
        trainedSamples: evidence.samples ?? 0, source, time: snapshot.time ?? null,
        diagnostics: { source, modelId: ready && historical?.ready ? historical.modelId ?? trace.candidateModelId ?? null : null,
          candidateModelId: trace.candidateModelId ?? null, profile: trace.profile ?? null,
          modelReason: trace.modelReason ?? (policy.mode === "realtime" ? "Wybrano tylko obserwacje bieżące."
            : !snapshot.ready ? "Ocena historyczna czeka na komplet świeżych transakcji." : "Brak danych archiwum."), gates } },
      reason: !insightsAvailable ? "Poloq strategy: konfiguracja monitorowania niedostępna; wejścia zablokowane."
        : this.storageFailed ? "Poloq strategy: błąd zapisu wyników badania; wejścia zablokowane."
        : !validInput ? "Poloq strategy: nieprawidłowe dane lub koszt badania przekracza 5%."
        : !snapshot.ready ? snapshot.reason : !aligned ? "Poloq strategy: brak wystarczającej agresji " +
          (side === "long" ? "kupujących." : "sprzedających.")
          : evidence.reason };
  }
  isFresh(market, symbol, side, at = this.now()) {
    if (!MARKETS.includes(market) || !["long", "short"].includes(side)) return false;
    try {
      const current = this.flow.snapshot(market, symbol, at);
      return current.ready && (side === "long" ? current.imbalance >= MIN_IMBALANCE
        : current.imbalance <= -MIN_IMBALANCE) && !this.storageFailed && (!this.insightsRequired || Boolean(this.insights && !this.insights.failed));
    } catch { return false; }
  }
  summary(market) { return this.research?.summary(market) ?? null; }
  close() { this.flow.close(); this.research?.close(); }
}

module.exports = { PoloqFlow, PoloqResearch, PoloqEngine, parseBatch, LOOKBACK, MIN_IMBALANCE };
