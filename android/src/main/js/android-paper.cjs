"use strict";

const { join } = require("node:path");

const MARKET_ORIGIN = "https://api.bybit.com";
const MARKET_REQUEST_TIMEOUT_MS = 7500;
const MARKET_PATHS = new Set([
  "/v5/market/tickers",
  "/v5/market/instruments-info",
  "/v5/market/kline",
  "/v5/market/funding/history",
  "/v5/announcements/index"
]);
const MARKET_METHODS = [
  "spotTickers", "spotInstruments", "spotCandles", "spotNews",
  "linearTickers", "linearInstruments", "linearCandles", "linearFundingHistory"
];

function blocked() {
  return Object.assign(new Error("Android obsługuje tylko publiczne dane dla handlu papierowego."),
    { code: "ENVIRONMENT_BLOCKED" });
}

function publicMarketFetch(fetch) {
  return async (input, options) => {
    const url = new URL(input);
    const headers = new Headers(options?.headers);
    if (url.origin !== MARKET_ORIGIN || url.username || url.password || !MARKET_PATHS.has(url.pathname)
        || options?.method !== "GET" || options.body !== undefined
        || [...headers.keys()].some(name => name !== "accept")) throw blocked();
    return fetch(url.href, {
      method: "GET",
      headers,
      signal: options.signal,
      redirect: "error",
      credentials: "omit",
      cache: "no-store"
    });
  };
}

function marketStatus(snapshot) {
  return {
    running: snapshot.running,
    status: snapshot.status,
    message: snapshot.message,
    time: snapshot.market.time,
    scanned: snapshot.market.scanned,
    newsTime: snapshot.market.newsTime,
    positions: snapshot.positions.length,
    trades: snapshot.trades.length,
    cash: snapshot.cash,
    equity: snapshot.equity,
    realized: snapshot.realized,
    revision: snapshot.revision
  };
}

function createPaperRuntime(root, { fetch = globalThis.fetch, backend = join(__dirname, "backend") } = {}) {
  const { BybitClient } = require(join(backend, "bybit.js"));
  const { TradingService } = require(join(backend, "service.js"));
  const client = new BybitClient({ fetch: publicMarketFetch(fetch), timeoutMs: MARKET_REQUEST_TIMEOUT_MS });
  const bybit = Object.fromEntries(MARKET_METHODS.map(name => [name, client[name].bind(client)]));
  const refuseCredentials = () => { throw blocked(); };
  const service = new TradingService(root, {
    bybit,
    readCredentials: refuseCredentials,
    readAccountCredentials: refuseCredentials,
    manageCredentials: refuseCredentials
  });
  const spot = type => service.dispatch({ environment: "paper-auto", type: "auto" + type });
  const futures = type => service.dispatch({ environment: "paper-futures", type: "futuresAuto" + type });
  let ticks = 0;
  const tick = () => {
    service.tick();
    ticks++;
  };

  return {
    setMarkets(runSpot, runFutures) {
      if (runSpot !== spot("Snapshot").running) spot(runSpot ? "Start" : "Stop");
      if (runFutures !== futures("Snapshot").running) futures(runFutures ? "Start" : "Stop");
      tick();
    },
    tick,
    snapshot() {
      return { ticks, spot: marketStatus(spot("Snapshot")), futures: marketStatus(futures("Snapshot")) };
    },
    close() { service.close(); }
  };
}

module.exports = { createPaperRuntime, publicMarketFetch };
