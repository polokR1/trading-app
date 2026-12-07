"use strict";

const { join } = require("node:path");

const MARKET_ORIGIN = "https://api.bybit.com";
const MARKET_REQUEST_TIMEOUT_MS = 7500;
const MARKET_PATHS = new Set([
  "/v5/market/tickers",
  "/v5/market/instruments-info",
  "/v5/market/risk-limit",
  "/v5/market/orderbook",
  "/v5/market/kline",
  "/v5/market/funding/history",
  "/v5/announcements/index"
]);
const MARKET_METHODS = [
  "spotTickers", "spotInstruments", "spotCandles", "spotNews",
  "linearTickers", "linearInstruments", "linearCandles", "linearFundingHistory", "linearRiskSpec", "publicOrderbook"
];
const LIVE_ORIGIN = "https://api.bybit.com";
const DEMO_ORIGIN = "https://api-demo.bybit.com";
const LIVE_GET_PATHS = new Set([
  "/v5/user/query-api", "/v5/account/wallet-balance", "/v5/account/info",
  "/v5/account/transaction-log", "/v5/position/list",
  "/v5/order/realtime", "/v5/order/history", "/v5/execution/list"
]);
const LIVE_AUTH_HEADERS = ["x-bapi-api-key", "x-bapi-timestamp", "x-bapi-recv-window", "x-bapi-sign"];
const PRIVATE_METHODS = ["tradingIdentity", "tradingAccount",
  "tradingLeverage", "tradingSubmit", "tradingFind", "tradingFunding"];
const LIVE_ENVIRONMENT = "live-trading";
const DEMO_ENVIRONMENT = "demo-trading";
const VALID_CREDENTIAL = /^[\x21-\x7e]{1,128}$/;
const TRADE_STREAMS = new Set([
  "wss://stream.bybit.com/v5/public/spot",
  "wss://stream.bybit.com/v5/public/linear"
]);
const TRAINING_SYMBOL = /^[A-Z0-9]{1,32}USDT$/;
const PAPER_MARKETS = Object.freeze({
  spot: { environment: "paper-auto", prefix: "auto" },
  futures: { environment: "paper-futures", prefix: "futuresAuto" }
});

function blocked() {
  return Object.assign(new Error("Android blokuje tę operację Bybit."),
    { code: "ENVIRONMENT_BLOCKED" });
}

function invalid(message) {
  return Object.assign(new Error(message), { code: "VALIDATION_ERROR" });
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

// External news is a separate read-only transport. Bybit keys, cookies and
// private routes are never accepted here; feed URLs themselves are fixed by
// the shared Market Intelligence engine, not entered by users or feed data.
function publicIntelligenceFetch(fetch, isAllowedUrl) {
  return async (input, options) => {
    const url = new URL(input);
    const headers = new Headers(options?.headers);
    if (url.protocol !== "https:" || url.username || url.password || url.hash || !isAllowedUrl(url.href)
        || options?.method !== "GET" || options.body !== undefined
        || [...headers.keys()].some(name => !["accept", "user-agent"].includes(name))) throw blocked();
    return fetch(url.href, {
      method: "GET", headers, signal: options.signal,
      redirect: "error", credentials: "omit", cache: "no-store"
    });
  };
}

function tradingMarketFetch(fetch, origin) {
  const publicFetch = publicMarketFetch(fetch);
  return async (input, options) => {
    const url = new URL(input);
    const headers = new Headers(options?.headers);
    // Exchange time is an unsigned GET on the same venue as the signed request.
    if (url.pathname === "/v5/market/time") {
      if (url.origin !== origin || url.username || url.password || url.hash || url.search
          || options?.method !== "GET" || options.body !== undefined
          || [...headers.keys()].some(name => name !== "accept")) throw blocked();
      return fetch(url.href, { method: "GET", headers, signal: options.signal,
        redirect: "error", credentials: "omit", cache: "no-store" });
    }
    if (MARKET_PATHS.has(url.pathname)) return publicFetch(input, options);
    const validGet = options?.method === "GET" && LIVE_GET_PATHS.has(url.pathname) && options.body === undefined;
    const validPost = options?.method === "POST" && ["/v5/order/create", "/v5/position/set-leverage"].includes(url.pathname) && !url.search
      && typeof options.body === "string" && headers.get("content-type") === "application/json";
    if (validPost && url.pathname === "/v5/position/set-leverage") {
      let data;
      try { data = JSON.parse(options.body); } catch { throw blocked(); }
      if (!data || Object.keys(data).sort().join(",") !== "buyLeverage,category,sellLeverage,symbol"
          || data.category !== "linear" || typeof data.symbol !== "string" || !TRAINING_SYMBOL.test(data.symbol)
          || typeof data.buyLeverage !== "string" || !/^(?:[2-9]|10)$/.test(data.buyLeverage)
          || data.sellLeverage !== data.buyLeverage) throw blocked();
    }
    if (url.origin !== origin || url.username || url.password || url.hash
        || (!validGet && !validPost)
        || LIVE_AUTH_HEADERS.some(name => !headers.get(name))
        || [...headers.keys()].some(name => name !== "accept" && !LIVE_AUTH_HEADERS.includes(name)
          && !(name === "content-type" && validPost))) throw blocked();
    return fetch(url.href, {
      method: options.method,
      headers,
      ...(validPost ? { body: options.body } : {}),
      signal: options.signal,
      redirect: "error",
      credentials: "omit",
      cache: "no-store"
    });
  };
}

const liveMarketFetch = fetch => tradingMarketFetch(fetch, LIVE_ORIGIN);
const demoMarketFetch = fetch => tradingMarketFetch(fetch, DEMO_ORIGIN);

function PublicTradeSocket(url) {
  if (!TRADE_STREAMS.has(url)) throw blocked();
  return new globalThis.WebSocket(url);
}

function trainingSummary({ models, ...status }) {
  return { ...status, models: models.map(({ byHour, byTime, byWeekHour, ...model }) => model) };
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
    leverage: snapshot.leverage ?? 1,
    openPositions: snapshot.positions.map(p => ({
      symbol: p.symbol, side: p.side ?? "long", entry: p.entry, mark: p.mark, net: p.net, openedAt: p.openedAt,
      stop: p.stop, take: p.take, trailingTakeProfitPct: p.trailingTakeProfitPct ?? 0,
      trailingTakeProfitPrice: p.trailingTakeProfitPrice ?? null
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

function createPaperRuntime(root, { fetch = globalThis.fetch, backend = join(__dirname, "backend"),
  trainingWorkerImpl } = {}) {
  const { BybitClient } = require(join(backend, "bybit.js"));
  const { venueResults } = require(join(backend, "activity.js"));
  const { DiagnosticLog } = require(join(backend, "diagnostic-log.js"));
  const { TradingService } = require(join(backend, "service.js"));
  const { isIntelligenceUrl } = require(join(backend, "market-intelligence.js"));
  const client = new BybitClient({ fetch: publicMarketFetch(fetch), timeoutMs: MARKET_REQUEST_TIMEOUT_MS });
  const liveClient = new BybitClient({ fetch: liveMarketFetch(fetch), timeoutMs: MARKET_REQUEST_TIMEOUT_MS });
  const demoClient = new BybitClient({ fetch: demoMarketFetch(fetch), timeoutMs: MARKET_REQUEST_TIMEOUT_MS });
  const bybit = Object.fromEntries([
    ...[...MARKET_METHODS, "tradingInstrument", "tradingQuote"].map(name => [name, client[name].bind(client)]),
    ["accountNow", environment => {
      if (environment === "live" || environment === LIVE_ENVIRONMENT) return liveClient.accountNow("live");
      if (environment === "bybit-demo" || environment === DEMO_ENVIRONMENT) return demoClient.accountNow("bybit-demo");
      throw blocked();
    }],
    ...PRIVATE_METHODS.map(name => [name, (environment, ...args) => {
      switch (environment) {
        case LIVE_ENVIRONMENT: return liveClient[name](environment, ...args);
        case DEMO_ENVIRONMENT: return demoClient[name](environment, ...args);
        default: throw blocked();
      }
    }])
  ]);
  let liveCredentials = null;
  let demoCredentials = null;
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
    intelligenceFetch: publicIntelligenceFetch(fetch, isIntelligenceUrl),
    diagnosticsLog,
    WebSocketImpl: typeof globalThis.WebSocket === "function" ? PublicTradeSocket : null,
    trainingWorkerImpl,
    readCredentials: refuseCredentials,
    readAccountCredentials: environment => {
      switch (environment) {
        case LIVE_ENVIRONMENT: return liveCredentials;
        case DEMO_ENVIRONMENT: return demoCredentials;
        default: return refuseCredentials();
      }
    },
    manageCredentials: refuseCredentials
  });
  // A new Android runtime never resumes monitoring after process death.
  // The user must start the foreground observer explicitly in this session.
  if (service.dispatch({ type: "intelligenceSnapshot" }).config?.enabled === true) {
    service.dispatch({ type: "intelligenceConfigure", options: { enabled: false } });
  }
  const paperMarket = market => {
    if (typeof market !== "string" || !Object.hasOwn(PAPER_MARKETS, market)) throw blocked();
    return PAPER_MARKETS[market];
  };
  const command = (market, type, fields) => {
    const { environment, prefix } = paperMarket(market);
    return service.dispatch({ environment, type: prefix + type, ...fields });
  };
  const { riskAdvice } = require(join(backend, "exchange-order-policy"));
  const liveCommand = (market, type, fields) => {
    paperMarket(market);
    const snapshot = service.dispatch({ environment: LIVE_ENVIRONMENT, market, type: "exchange" + type, ...fields });
    return { ...snapshot, risk: riskAdvice(market, snapshot.config), results: venueResults(service.exchangeTrading.books.get(LIVE_ENVIRONMENT + market), snapshot, service.now()), selection: service.strategyMemory.selected(LIVE_ENVIRONMENT, market),
      policy: service.poloqInsights?.policy(LIVE_ENVIRONMENT, market) ?? null,
      models: service.poloqTrainer?.state.models.filter(m => m.market === market && m.horizonMinutes >= 15 && m.origin !== "imported").map(m => require(join(backend,"poloq-trainer")).describeModel(m, service.now())) ?? [],
      scanner: service.modelSettings.settingsFor(LIVE_ENVIRONMENT, market), credentialsConfigured: liveCredentials !== null };
  };
  const liveBooks = Object.keys(PAPER_MARKETS).map(market => service.exchangeTrading.books.get(LIVE_ENVIRONMENT + market));
  const demoBooks = Object.keys(PAPER_MARKETS).map(market => service.exchangeTrading.books.get(DEMO_ENVIRONMENT + market));
  const liveActivity = book => Boolean(book.running || book.protecting || book.closeRequested || book.readRequested || book.job);
  const liveSettlement = book => Boolean(book.state.pending || book.state.fundingReview);
  const changeLiveCredentials = (credentials, removing = false) => {
    if (liveBooks.some(book => liveActivity(book) || (removing && (liveSettlement(book) || book.state.position)))) {
      throw invalid("Poczekaj na zatrzymanie i rozliczenie pozycji lub zleceń Live przed zmianą klucza.");
    }
    liveCredentials = credentials;
    for (const book of liveBooks) {
      book.auth = book.account = null;
      book.nextAt = 0;
    }
  };
  const requireLiveCredentials = () => {
    if (!liveCredentials) throw invalid("Dodaj klucz handlowy Live w ustawieniach Androida.");
  };
  const demoCommand = (market, type, fields) => {
    paperMarket(market);
    const snapshot = service.dispatch({ environment: DEMO_ENVIRONMENT, market, type: "exchange" + type, ...fields });
    return { ...snapshot, risk: riskAdvice(market, snapshot.config), results: venueResults(service.exchangeTrading.books.get(DEMO_ENVIRONMENT + market), snapshot, service.now()), selection: service.strategyMemory.selected(DEMO_ENVIRONMENT, market),
      policy: service.poloqInsights?.policy(DEMO_ENVIRONMENT, market) ?? null,
      models: service.poloqTrainer?.state.models.filter(m => m.market === market && m.horizonMinutes >= 15).map(m => require(join(backend,"poloq-trainer")).describeModel(m, service.now())) ?? [],
      scanner: service.modelSettings.settingsFor(DEMO_ENVIRONMENT, market), credentialsConfigured: demoCredentials !== null };
  };
  const changeDemoCredentials = (credentials, restore = false) => {
    if (demoBooks.some(book => liveActivity(book) || (!restore && (liveSettlement(book) || book.state.position)))) {
      throw invalid("Poczekaj na zatrzymanie i rozliczenie pozycji lub zleceń Demo przed zmianą klucza.");
    }
    demoCredentials = credentials;
    for (const book of demoBooks) {
      book.auth = book.account = null;
      book.nextAt = 0;
    }
  };
  const requireDemoCredentials = () => {
    if (!demoCredentials) throw invalid("Dodaj klucz handlowy z Bybit Demo Trading.");
  };
  const modelSettings = market => {
    const { environment } = paperMarket(market);
    return service.dispatch({ type: "modelSettings", environment, market }).settings;
  };
  const spotStudy = type => service.dispatch({ type: "spotStudy" + type });
  const intelligenceView = type => options => {
    const status = service.dispatch({ type, ...(options === undefined ? {} : { options }) });
    return { ...status, enabled: status.config?.enabled === true };
  };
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
    saveFuturesLeverage(leverage) {
      return service.dispatch({ type: "futuresPaperLeverage", leverage });
    },
    saveSettings(market, settings) {
      const { environment } = paperMarket(market);
      service.dispatch({ type: "saveModelSettings", environment, market, settings });
    },
    strategy(market) {
      const { environment } = paperMarket(market);
      return service.dispatch({ type: "strategySnapshot", environment, market });
    },
    saveStrategy(market, selection) {
      const { environment } = paperMarket(market);
      return service.dispatch({ type: "saveStrategySelection", environment, market, selection });
    },
    strategyLearning(market, options) {
      const paper = paperMarket(market);
      const environment = options?.environment ?? paper.environment;
      if (![paper.environment, DEMO_ENVIRONMENT, LIVE_ENVIRONMENT].includes(environment)) throw blocked();
      return options?.strategy === undefined
        ? service.dispatch({ type: "strategySnapshot", environment, market })
        : service.dispatch({ type: "saveStrategyLearning", environment, market, strategy: options.strategy, mode: options.mode });
    },
    trainingStatus(market, symbol) {
      if (market === undefined && symbol === undefined) {
        return trainingSummary(service.dispatch({ type: "poloqTrainStatus" }));
      }
      paperMarket(market);
      if (typeof symbol !== "string" || !TRAINING_SYMBOL.test(symbol)) {
        throw Object.assign(new Error("Wybierz prawidłową parę USDT."), { code: "VALIDATION_ERROR" });
      }
      const status = service.dispatch({ type: "poloqTrainStatus" });
      return { ...status, models: status.models.filter(model => model.market === market && model.symbol === symbol) };
    },
    startTraining(options) {
      paperMarket(options?.market);
      return trainingSummary(service.dispatch({ type: "poloqTrainStart", options }));
    },
    cancelTraining() {
      return trainingSummary(service.dispatch({ type: "poloqTrainCancel" }));
    },
    modelExport(modelId) {
      return service.dispatch({ type: "poloqModelExport", modelId });
    },
    modelImport(bundle) {
      return trainingSummary(service.dispatch({ type: "poloqModelImport", bundle }));
    },
    trainingRunning() {
      return service.poloqTrainer?.status.state === "running";
    },
    researchSnapshot() {
      return service.dispatch({ type: "researchSnapshot" });
    },
    activitySnapshot() {
      return service.activitySnapshot({ manualDemo: false });
    },
    intelligenceSnapshot: intelligenceView("intelligenceSnapshot"),
    intelligenceConfigure: intelligenceView("intelligenceConfigure"),
    intelligenceRefresh: intelligenceView("intelligenceRefresh"),
    intelligenceStudy(options) {
      return service.dispatch({ type: "intelligenceStudy", options });
    },
    intelligenceActive() {
      return Boolean(service.intelligence?.enabled || service.intelligenceRefreshJob);
    },
    researchConfigure(options) {
      paperMarket(options?.market);
      return service.dispatch({ type: "researchConfigure", options });
    },
    riskQuote(input) {
      return service.dispatch({ type: "riskQuote", input });
    },
    riskInstrument(symbol, notionalUsdt) {
      return service.dispatch({ type: "riskInstrument", symbol, notionalUsdt });
    },
    scalpConfigure(options) {
      return service.dispatch({ type: "scalpConfigure", options });
    },
    setLiveCredentials(key, secret) {
      if (typeof key !== "string" || typeof secret !== "string"
          || !VALID_CREDENTIAL.test(key) || !VALID_CREDENTIAL.test(secret)) {
        throw invalid("Klucz i sekret Live mają nieprawidłowy format.");
      }
      if (liveCredentials?.key === key && liveCredentials.secret === secret) return true;
      changeLiveCredentials({ key, secret });
      return true;
    },
    clearLiveCredentials() {
      changeLiveCredentials(null, true);
      return true;
    },
    liveSnapshot(market) { return liveCommand(market, "Snapshot"); },
    liveConfigure(market, config) {
      return liveCommand(market, "Configure", { config });
    },
    exchangeSettings(venue, market, type, value) {
      paperMarket(market);
      if (![LIVE_ENVIRONMENT, DEMO_ENVIRONMENT].includes(venue)) throw blocked();
      if (type === "strategy") return service.dispatch({ type: "saveStrategySelection", environment: venue, market, selection: value });
      if (type === "policy") return service.dispatch({type:"researchConfigure", options:{environment:venue, market, mode:value.mode, modelId:value.modelId}});
      if (type === "scanner") return service.dispatch({ type: "saveModelSettings", environment: venue, market, settings: value });
      throw blocked();
    },
    liveStart(market, confirmed, poloqConfirmed) {
      requireLiveCredentials();
      const poloq = service.strategyMemory.selected(LIVE_ENVIRONMENT, market).includes("poloq");
      if (confirmed !== true || poloqConfirmed !== poloq) throw invalid("Potwierdź wybraną strategię i limity sesji Live.");
      return liveCommand(market, "Start", { confirmed, poloqConfirmed });
    },
    demoStart(market, confirmed) {
      requireDemoCredentials();
      if (confirmed !== true) throw invalid("Potwierdź start sesji Demo.");
      return demoCommand(market, "Start", { confirmed });
    },
    liveStop(market) { return liveCommand(market, "Stop"); },
    liveRefresh(market) {
      requireLiveCredentials();
      return liveCommand(market, "Refresh");
    },
    liveClose(market, confirmed) {
      requireLiveCredentials();
      return liveCommand(market, "Close", { confirmed });
    },
    liveActive() { return liveBooks.some(book => liveActivity(book) || liveSettlement(book)); },
    setDemoCredentials(key, secret, restore = false) {
      if (typeof key !== "string" || typeof secret !== "string"
          || !VALID_CREDENTIAL.test(key) || !VALID_CREDENTIAL.test(secret)) {
        throw invalid("Klucz i sekret Demo mają nieprawidłowy format.");
      }
      if (demoCredentials?.key === key && demoCredentials.secret === secret) return true;
      changeDemoCredentials({ key, secret }, restore === true && demoCredentials === null);
      return true;
    },
    clearDemoCredentials() { changeDemoCredentials(null); return true; },
    demoScalpSnapshot(market) { return demoCommand(market, "Snapshot"); },
    demoScalpConfigure(market, config) { return demoCommand(market, "Configure", { config }); },
    demoScalpStart(market, horizonMinutes, confirmed) {
      paperMarket(market);
      requireDemoCredentials();
      if (confirmed !== true) throw invalid("Potwierdź uruchomienie Poloq Scalping na Bybit Demo.");
      service.dispatch({ type: "scalpDemoStart", market, horizonMinutes, confirmed });
      return demoCommand(market, "Snapshot");
    },
    demoScalpStop(market) { return demoCommand(market, "Stop"); },
    demoScalpRefresh(market) { requireDemoCredentials(); return demoCommand(market, "Refresh"); },
    demoScalpClose(market, confirmed) { requireDemoCredentials(); return demoCommand(market, "Close", { confirmed }); },
    demoScalpActive() { return demoBooks.some(book => liveActivity(book) || liveSettlement(book)); },
    snapshot() {
      return {
        ticks,
        spot: marketStatus(command("spot", "Snapshot"), modelSettings("spot")),
        futures: marketStatus(command("futures", "Snapshot"), modelSettings("futures")),
        spotCooldown: spotStudy("Snapshot")
      };
    },
    close() {
      try { service.close(); }
      finally { liveCredentials = demoCredentials = null; }
    }
  };
}

module.exports = { createPaperRuntime, publicMarketFetch, publicIntelligenceFetch, liveMarketFetch, demoMarketFetch };
