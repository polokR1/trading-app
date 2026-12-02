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
const PAPER_MARKETS = Object.freeze({
  spot: { environment: "paper-auto", prefix: "auto" },
  futures: { environment: "paper-futures", prefix: "futuresAuto" }
});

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

function marketStatus(snapshot, settings) {
  const isFutures = snapshot.environment === PAPER_MARKETS.futures.environment;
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
    fees: snapshot.fees,
    funding: snapshot.funding ?? null,
    drawdownPct: snapshot.drawdownPct,
    fundingComplete: snapshot.fundingComplete ?? true,
    openPositions: snapshot.positions.map(({ symbol, side, entry, mark, net, openedAt, stop, take }) => ({
      symbol, side: side ?? "long", entry, mark, net, openedAt, stop, take
    })),
    closedTrades: snapshot.trades.map(trade => ({
      symbol: trade.symbol,
      side: trade.side ?? "long",
      entry: trade.entry,
      exit: trade.exit,
      openedAt: trade.openedAt,
      closedAt: trade.closedAt,
      gross: trade.grossPnl ?? trade.pnl + trade.fees,
      fees: trade.fees,
      funding: trade.funding ?? null,
      fundingComplete: !isFutures || trade.fundingCheckedAt >= trade.closedAt,
      adjustment: trade.liquidationShortfall ?? 0,
      net: trade.pnl,
      reason: trade.reason
    })),
    revision: snapshot.revision,
    risk: snapshot.risk,
    halt: snapshot.halt ?? null,
    canStartNewRiskSession: snapshot.canStartNewRiskSession === true,
    settings
  };
}

function createPaperRuntime(root, { fetch = globalThis.fetch, backend = join(__dirname, "backend") } = {}) {
  const { BybitClient } = require(join(backend, "bybit.js"));
  const { DiagnosticLog } = require(join(backend, "diagnostic-log.js"));
  const { TradingService } = require(join(backend, "service.js"));
  const client = new BybitClient({ fetch: publicMarketFetch(fetch), timeoutMs: MARKET_REQUEST_TIMEOUT_MS });
  const bybit = Object.fromEntries(MARKET_METHODS.map(name => [name, client[name].bind(client)]));
  const refuseCredentials = () => { throw blocked(); };
  const emptyAlerts = () => ({ spotOpened: 0, spotClosed: 0, futuresOpened: 0, futuresClosed: 0, drawdown: false });
  let alerts = emptyAlerts();
  const log = new DiagnosticLog(join(root, "logs"));
  const diagnosticsLog = {
    directory: log.directory,
    status: () => log.status(),
    close: () => log.close(),
    record(type, details) {
      const market = details?.environment === "paper-auto" ? "spot"
        : details?.environment === "paper-futures" ? "futures" : null;
      if (market && type === "risk-stop" && details.reasonCode === "drawdown") alerts.drawdown = true;
      if (market && (type === "trade-open" || type === "trade-close")) {
        const key = market + (type === "trade-open" ? "Opened" : "Closed");
        alerts[key] = Math.min(999, alerts[key] + 1);
      }
      return log.record(type, details);
    }
  };
  const service = new TradingService(root, {
    bybit,
    diagnosticsLog,
    readCredentials: refuseCredentials,
    readAccountCredentials: refuseCredentials,
    manageCredentials: refuseCredentials
  });
  const paperMarket = market => {
    if (typeof market !== "string" || !Object.hasOwn(PAPER_MARKETS, market)) throw blocked();
    return PAPER_MARKETS[market];
  };
  const command = (market, type, fields) => {
    const { environment, prefix } = paperMarket(market);
    return service.dispatch({ environment, type: prefix + type, ...fields });
  };
  const modelSettings = market => {
    const { environment } = paperMarket(market);
    return service.dispatch({ type: "modelSettings", environment, market }).settings;
  };
  const spotStudy = type => service.dispatch({ type: "spotStudy" + type });
  let ticks = 0;
  const tick = () => {
    service.tick();
    ticks++;
  };

  return {
    setMarkets(runSpot, runFutures, runSpotCooldown) {
      if (typeof runSpot === "boolean" && runSpot !== command("spot", "Snapshot").running) {
        command("spot", runSpot ? "Start" : "Stop");
      }
      if (typeof runFutures === "boolean" && runFutures !== command("futures", "Snapshot").running) {
        command("futures", runFutures ? "Start" : "Stop");
      }
      if (typeof runSpotCooldown === "boolean" && runSpotCooldown !== spotStudy("Snapshot").running) {
        spotStudy(runSpotCooldown ? "Start" : "Stop");
      }
      tick();
    },
    startNewFuturesRiskSession(confirmed) {
      command("futures", "NewRiskSession", { confirmed });
    },
    drainAlerts() {
      const events = alerts;
      alerts = emptyAlerts();
      return events;
    },
    tick,
    saveRisk(market, risk) {
      command(market, "Configure", { risk });
    },
    saveSettings(market, settings) {
      const { environment } = paperMarket(market);
      service.dispatch({ type: "saveModelSettings", environment, market, settings });
    },
    snapshot() {
      return {
        ticks,
        spot: marketStatus(command("spot", "Snapshot"), modelSettings("spot")),
        futures: marketStatus(command("futures", "Snapshot"), modelSettings("futures")),
        spotCooldown: spotStudy("Snapshot")
      };
    },
    close() { service.close(); }
  };
}

module.exports = { createPaperRuntime, publicMarketFetch };
