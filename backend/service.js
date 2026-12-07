"use strict";

const { BYBIT_TIME_SYNC_MESSAGE } = require("./bybit-clock");

const engine = require("../engine");
const path = require("node:path");
const { DiagnosticLog, diagnosticErrorCode } = require("./diagnostic-log");
const { FuturesPaper } = require("./futures-paper");
const { performance } = require("node:perf_hooks");
const { AutoPaper } = require("./auto-paper");
const { SpotStudy } = require("./spot-study");
const { ENVIRONMENT: AUTO_PAPER } = require("./auto-portfolio");
const { Store } = require("./store");
const { RequestSlot } = require("./request-slot");
const schema = require("./validation");
const adapters = require("./adapters");
const { AppSettings } = require("./app-settings");
const { ModelSettings, modelCommand, MODEL_COMMANDS } = require("./model-settings");
const { StrategyMemory } = require("./strategy-memory");
const { PoloqEngine, PoloqFlow } = require("./poloq-flow");
const { PoloqTrainer } = require("./poloq-trainer");
const { PoloqInsights } = require("./poloq-insights");
const { activitySnapshot } = require("./activity");
const { validScalpMinutes } = require("./scalp-signal");
const { riskQuote, ScalpResearch } = require("./research-tools");
const { MarketIntelligence } = require("./market-intelligence");
const { studyIntelligence } = require("./market-intelligence-study");
const { IntelligenceLiquidations } = require("./intelligence-liquidations");
const { SCAN_DEFAULTS } = require("./app-settings");
const { AppOperations, APP_COMMANDS } = require("./app-operations");
const { DemoOrders, DEMO_ORDER_COMMANDS } = require("./demo-orders");
const { ExchangeTrading, EXCHANGE_COMMANDS } = require("./exchange-trading");

const MARKET_PAPER = "paper-market";
const DEMO = "bybit-demo";
const QUOTE_INTERVAL_MS = 5000;
const QUOTE_MAX_AGE_MS = 15000;
const MAX_FUTURE_MS = 2000;
const DEMO_INTERVAL_MS = 5000;
const AUTO_COMMANDS = ["autoSnapshot", "autoConfigure", "autoStart", "autoStop"];
const STUDY_COMMANDS = new Set(["spotStudySnapshot", "spotStudyStart", "spotStudyStop"]);
const FUTURES_COMMANDS = ["futuresAutoSnapshot", "futuresAutoConfigure", "futuresAutoStart", "futuresAutoStop", "futuresAutoNewRiskSession"];
const STRATEGY_COMMANDS = Object.freeze({
  strategySnapshot: [], saveStrategySelection: ["selection"], saveStrategyLearning: ["strategy", "mode"]
});
const HISTORY_COMMANDS = ["poloqTrainStatus", "poloqTrainStart", "poloqTrainCancel", "poloqModelExport", "poloqModelImport"];
const INTELLIGENCE_COMMANDS = ["intelligenceSnapshot", "intelligenceRefresh", "intelligenceConfigure", "intelligenceStudy"];
const INTELLIGENCE_QUOTE_INTERVAL = 20_000;
const HISTORY_STORAGE_MESSAGE = "Nie można otworzyć bazy SQLite treningu Poloq strategy. Sprawdź zapis i uruchom aplikację ponownie.";
const forMarkets = make => Object.fromEntries(schema.MARKETS.map(market => [market, make(market)]));
const stopped = () => forMarkets(() => false);
const stoppedBooks = () => Object.fromEntries(schema.PAPER_ENVIRONMENTS.map(book => [book, stopped()]));

function error(code, message) { return Object.assign(new Error(message), { code }); }
function limits(config) {
  return { sessionLossPct: config.sessionLossPct, drawdownPct: config.drawdownPct, volatilityPct: config.volatilityPct };
}
function recent(time, now, maxAge) {
  return Number.isSafeInteger(time) && time > 0 && time <= now + MAX_FUTURE_MS && time + maxAge > now;
}
function storageError(message) {
  return Object.assign(error("STORAGE_ERROR", message), { fatal: true });
}
function readError(cause, fallback) {
  const messages = {
    BYBIT_RATE_LIMITED: "Bybit ograniczył liczbę odczytów. Spróbuj ponownie za chwilę.",
    BYBIT_TIME_SYNC: BYBIT_TIME_SYNC_MESSAGE,
    BYBIT_INVALID_RESPONSE: "Bybit zwrócił dane, których aplikacja nie może zweryfikować.",
    DEMO_AUTH: "Bybit nie zaakceptował poświadczenia. Sprawdź klucz Demo i czas systemowy.",
    DEMO_KEY_ENVIRONMENT: "Klucz nie pasuje do Bybit Demo. Utwórz osobny klucz w Bybit → Demo Trading → API. Klucz Live nie działa w Demo.",
    DEMO_READ_ONLY_REQUIRED: "Zapisz klucz Bybit Demo z uprawnieniami tylko do odczytu.",
    DEMO_CREDENTIALS_MISSING: "Dodaj poświadczenie Bybit Demo w Menedżerze poświadczeń Windows.",
    DEMO_CREDENTIALS_INVALID: "Popraw zapis klucza i sekretu w Menedżerze poświadczeń Windows.",
    DEMO_CREDENTIALS_UNAVAILABLE: "Nie udało się odczytać Menedżera poświadczeń Windows."
  };
  return Object.hasOwn(messages, cause?.code) ? messages[cause.code] : fallback;
}

function initialSnapshot(environment) {
  const snapshot = {
    environment,
    accounts: environment === "paper" ? engine.createState() : null,
    configs: forMarkets(() => ({ ...schema.DEFAULT_CONFIG })),
    halted: false
  };
  if (environment === MARKET_PAPER) {
    snapshot.accounts = forMarkets(() => null);
    snapshot.quotes = forMarkets(() => null);
  }
  return snapshot;
}

class TradingService {
  constructor(root, {
    bybit, now = Date.now, monotonicNow = () => performance.now(), diagnosticsLog, WebSocketImpl = globalThis.WebSocket,
    trainingWorkerImpl, intelligenceFetch = globalThis.fetch,
    readCredentials = options => require("./windows-credentials").readDemoCredentials(options),
    readAccountCredentials = (environment, options) => require("./windows-credentials").readAccountCredentials(environment, options),
    manageCredentials = (environment, action, options) => require("./windows-credentials").manageCredentials(environment, action, options)
  } = {}) {
    this.bybit = bybit;
    this.now = now;
    this.monotonicNow = monotonicNow;
    this.diagnostics = diagnosticsLog ?? new DiagnosticLog(path.join(root, "logs"), { now });
    this.log = (type, details) => this.diagnostics.record(type, details);
    this.nextHeartbeatAt = 0;
    this.startedAt = now();
    this.readCredentials = readCredentials;
    this.stores = {};
    this.states = {};
    this.revisions = {};
    this.running = stoppedBooks();
    this.fault = false;
    this.closed = false;
    this.quoteSlots = forMarkets(() => new RequestSlot());
    this.quoteErrors = forMarkets(() => null);
    this.quoteValidUntil = forMarkets(() => null);
    this.demoSlot = new RequestSlot();
    this.demo = { status: "idle", message: "Odczytaj rachunek, aby pobrać saldo i pozycje Bybit Demo.", account: null };
    try {
      for (const environment of schema.ENVIRONMENTS) {
        const store = this.stores[environment] = new Store(root, environment);
        let loaded = store.load();
        if (!loaded) {
          const snapshot = initialSnapshot(environment);
          const revision = store.save(snapshot, 0, { type: "initialize" });
          loaded = { snapshot, revision };
        }
        schema.persisted(loaded.snapshot, environment);
        this.states[environment] = loaded.snapshot;
        this.revisions[environment] = loaded.revision;
      }
      this.appSettings = new AppSettings(root);
      this.modelSettings = new ModelSettings(root, { legacy: () => this.appSettings.state.settings });
      this.strategyMemory = new StrategyMemory(root, { now });
      this.poloqTrainer = null;
      try { this.poloqTrainer = new PoloqTrainer(root, { now, WorkerImpl: trainingWorkerImpl }); }
      catch { this.log("operation-error", { operation: "poloq-history", errorCode: "STORAGE_ERROR", status: "error" }); }
      this.poloqInsights = null;
      try { this.poloqInsights = new PoloqInsights(root, { now, trainer: this.poloqTrainer, log: this.log }); }
      catch { this.log("operation-error", { operation: "poloq-insights", errorCode: "STORAGE_ERROR", status: "error" }); }
      this.poloqEngine = new PoloqEngine(root, { now, WebSocketImpl, trainer: this.poloqTrainer, insights: this.poloqInsights, insightsRequired: true, log: this.log });
      this.scalp = null;
      try { this.scalp = new ScalpResearch(root, { now, flow: this.poloqEngine.flow, bybit: () => this.getBybit() }); }
      catch { this.log("operation-error", { operation: "poloq-scalping", errorCode: "STORAGE_ERROR", status: "error" }); }
      this.scalpCatalog = new RequestSlot();
      this.scalpWatchMarket = null;
      this.nextResearchWatch = 0;
      this.intelligence = null;
      this.intelligenceFailed = false;
      this.intelligenceRefreshJob = null;
      this.intelligenceNextRefreshAt = 0;
      this.intelligenceFlow = null;
      this.intelligenceLiquidations = null;
      this.intelligenceWebSocket = WebSocketImpl;
      this.intelligenceSlots = forMarkets(() => new RequestSlot());
      this.intelligenceMarketData = forMarkets(() => ({ status: "idle", lastAt: null }));
      // The optional research database has no dependency on any order path.
      // An unavailable feed or research database must not disable trading exits.
      try { this.intelligence = new MarketIntelligence(root, { now, fetch: intelligenceFetch }); }
      catch { this.intelligenceFailed = true; this.log("operation-error", { operation: "market-intelligence", errorCode: "STORAGE_ERROR", status: "error" }); }
      this.strategyLearningFailed = false;
      const spotSettings = () => this.modelSettings.settingsFor("paper-auto", "spot");
      const futuresSettings = () => this.modelSettings.settingsFor("paper-futures", "futures");
      this.autoPaper = new AutoPaper(root, { bybit: () => this.getBybit(), now, monotonicNow,
        log: this.log,
        strategySelection: () => this.paperStrategySelection("paper-auto", "spot"),
        poloqFlow: this.poloqEngine,
        scanSettings: () => {
          const settings = spotSettings();
          return { ...settings, paperSpotHoldMinutes: settings.maxHoldMinutes };
        },
        dailySettings: () => {
          const { dailyProfitTargetPct, dailyGoalAction } = spotSettings();
          return { targetPct: dailyProfitTargetPct, action: dailyGoalAction };
        } });
      this.futuresPaper = new FuturesPaper(root, { bybit: () => this.getBybit(), now, monotonicNow,
        strategySelection: () => this.paperStrategySelection("paper-futures", "futures"),
        poloqFlow: this.poloqEngine,
        scanSettings: () => {
          const settings = futuresSettings();
          return { ...settings, paperFuturesHoldMinutes: settings.maxHoldMinutes };
        },
        log: this.log });
      this.strategyMemory.excludeExisting("paper-auto", "spot", this.autoPaper.state);
      this.strategyMemory.excludeExisting("paper-futures", "futures", this.futuresPaper.state);
      this.spotStudy = new SpotStudy(root, { bybit: () => this.getBybit(), now, monotonicNow });
      this.appOperations = new AppOperations(this, { readAccountCredentials, manageCredentials });
      const language = () => this.appSettings.state.language;
      this.exchangeTrading = new ExchangeTrading(root, { bybit: () => this.getBybit(), now, monotonicNow,
        scanSettings: (environment, market) => this.modelSettings.settingsFor(environment, market),
        strategySelection: (environment, market) => this.strategyMemory.selected(environment, market),
        poloqFlow: this.poloqEngine,
        readCredentials: readAccountCredentials, manageCredentials,
        language, log: this.log });
      this.demoOrders = new DemoOrders(root, { bybit: () => this.getBybit(), now, monotonicNow,
        readCredentials: readAccountCredentials, language, manageCredentials: (environment, action, options) => {
          if (action === "status") return manageCredentials(environment, action, options);
          return this.exchangeTrading.changeConnection(environment, action, signal => manageCredentials(environment, action, {
            ...options, signal: AbortSignal.any([signal, options.signal].filter(Boolean))
          }));
        } });
    } catch (cause) {
      this.close();
      cause.fatal = true;
      throw cause;
    }
  }

  getBybit() {
    if (!this.bybit) {
      const { BybitClient } = require("./bybit");
      this.bybit = new BybitClient();
    }
    return this.bybit;
  }

  feed(market) {
    const quote = this.states[MARKET_PAPER].quotes[market];
    const expiresAt = quote ? quote.time + QUOTE_MAX_AGE_MS : null;
    const problem = this.quoteErrors[market];
    const deadline = this.quoteValidUntil[market];
    if (deadline !== null && (this.monotonicNow() >= deadline || !recent(quote?.time, this.now(), QUOTE_MAX_AGE_MS))) {
      // Once invalidated, a quote cannot become tradable again after a clock correction.
      this.quoteValidUntil[market] = null;
    }
    if (!this.fault && !this.closed && this.quoteValidUntil[market] !== null && !problem) {
      return { status: "fresh", message: "Odebrano aktualne notowanie Bybit.", expiresAt };
    }
    if (this.quoteSlots[market].busy) return { status: "loading", message: "Pobieranie notowania Bybit…", expiresAt };
    if (problem) return { status: "unavailable", message: problem, expiresAt };
    if (quote) return { status: "stale", message: "Potrzebne jest świeże notowanie. Zlecenia Paper są wstrzymane.", expiresAt };
    return { status: "idle", message: "Pobierz notowanie lub uruchom rynek.", expiresAt };
  }

  snapshot(environment) {
    const state = this.states[environment];
    const capabilities = adapters.capabilities(environment);
    if (this.fault || this.closed) {
      capabilities.canTrade = false;
      capabilities.reason = "Silnik zatrzymany po błędzie zapisu lub zamknięciu. Wymagany restart i sprawdzenie danych.";
    }
    const figures = state.accounts ? {} : null;
    const risks = state.accounts ? {} : null;
    if (state.accounts) {
      for (const market of schema.MARKETS) {
        const account = state.accounts[market];
        const quote = state.quotes?.[market];
        figures[market] = account ? engine.metrics(account, market, quote) : null;
        risks[market] = account ? engine.assessRisk(account, market, limits(state.configs[market]), quote) : null;
      }
    }
    const view = { ...state, revision: this.revisions[environment], running: this.running[environment] ?? stopped(), capabilities, figures, risks };
    if (environment === MARKET_PAPER) view.feed = forMarkets(market => this.feed(market));
    if (environment === DEMO) view.demo = this.demo;
    if (environment === "live") view.accountRead = this.appOperations.accountView();
    return structuredClone(view);
  }

  commit(environment, next, event) {
    try {
      schema.persisted(next, environment);
      this.revisions[environment] = this.stores[environment].save(next, this.revisions[environment], event);
      this.states[environment] = next;
    } catch {
      this.fault = true;
      this.stopAll();
      throw storageError("Nie zapisano operacji. Silnik został zatrzymany. Sprawdź lokalne dane przed restartem.");
    }
  }

  stopBook(environment) {
    this.running[environment] = stopped();
    if (environment === MARKET_PAPER) for (const slot of Object.values(this.quoteSlots)) slot.cancel();
  }

  stopAll() {
    for (const book of schema.PAPER_ENVIRONMENTS) this.stopBook(book);
    this.demoSlot.cancel();
    this.autoPaper?.stop();
    this.futuresPaper?.stop();
    this.spotStudy?.stop();
    this.stopScalp();
  }

  stopScalp() {
    if (this.scalp?.active) {
      try { this.scalp.configure({ enabled: false }); }
      catch { this.scalp.active = false; }
    }
    if (this.scalpWatchMarket) this.poloqEngine?.flow.unwatch(this.scalpWatchMarket, "scalp/" + this.scalpWatchMarket);
    this.scalpWatchMarket = null;
    this.scalpCatalog?.cancel();
    if (this.scalpCatalog) this.scalpCatalog.nextAt = 0;
  }

  researchSnapshot() {
    const research = this.poloqInsights?.snapshot(this.poloqEngine.flow) ?? { status: "unavailable", monitors: {},
      models: [], decisions: [], counts: { evaluated: 0, eligible: 0, rejected: 0, reasons: [] }, rejectedOutcomes: [] };
    return { ...research, scalp: this.scalp?.snapshot() ?? null, paperFuturesLeverage: this.futuresPaper.state.leverage ?? 1 };
  }

  intelligenceSnapshot() {
    const marketData = forMarkets(market => {
      const row = this.intelligenceMarketData?.[market] ?? { status: "idle", lastAt: null };
      if (!this.intelligence?.enabled || this.intelligenceFailed) return { ...row, status: "idle" };
      if (row.status === "ready" && !recent(row.lastAt, this.now(), INTELLIGENCE_QUOTE_INTERVAL * 2)) return { ...row, status: "stale" };
      return { ...row };
    });
    if (!this.intelligence || this.intelligenceFailed) return { status: "unavailable", enabled: false,
      config: { enabled: false, symbols: [], sources: {} }, sources: [], events: [], reactions: [], summary: [],
      refreshing: false, marketData, disclaimer: "Market Intelligence niedostępne; sprawdź zapis danych i uruchom aplikację ponownie. Handel nie jest połączony z tym modułem." };
    return { ...this.intelligence.view(), enabled: this.intelligence.enabled, refreshing: this.intelligenceRefreshJob !== null, marketData };
  }

  failIntelligence() {
    if (this.intelligenceFailed) return;
    this.intelligenceFailed = true;
    this.cancelIntelligenceQuotes();
    try { this.intelligence?.close(); } catch { /* Independent observational book. */ }
    this.log("operation-error", { operation: "market-intelligence", errorCode: "STORAGE_ERROR", status: "error" });
  }

  cancelIntelligenceQuotes() {
    for (const market of schema.MARKETS) {
      const slot = this.intelligenceSlots?.[market];
      if (slot) { slot.cancel(); slot.nextAt = 0; }
      if (this.intelligenceMarketData) this.intelligenceMarketData[market].status = "idle";
    }
    try { this.intelligenceFlow?.close(); } catch { /* Independent public stream. */ }
    this.intelligenceFlow = null;
    try { this.intelligenceLiquidations?.close(); } catch { /* Independent public stream. */ }
    this.intelligenceLiquidations = null;
  }

  refreshIntelligence(manual = false) {
    if (!this.intelligence || this.intelligenceFailed || this.closed || this.intelligenceRefreshJob
        || (!manual && (!this.intelligence.enabled || this.monotonicNow() < this.intelligenceNextRefreshAt))) return;
    this.intelligenceNextRefreshAt = this.monotonicNow() + INTELLIGENCE_QUOTE_INTERVAL;
    const job = Promise.resolve().then(() => {
      if (!this.closed && !this.intelligenceFailed) return this.intelligence.refresh({ manual });
    });
    this.intelligenceRefreshJob = job;
    job.catch(() => { if (!this.closed) this.failIntelligence(); }).finally(() => {
      if (this.intelligenceRefreshJob === job) this.intelligenceRefreshJob = null;
    });
  }

  tickIntelligence() {
    if (!this.intelligence || this.intelligenceFailed || !this.intelligence.enabled) return;
    this.refreshIntelligence();
    const symbols = new Set(this.intelligence.symbols);
    for (const market of schema.MARKETS) {
      const slot = this.intelligenceSlots[market];
      const result = slot.take();
      if (result) {
        const value = result.value;
        const now = this.now();
        if (result.ok && recent(value?.time, now, 15_000) && Array.isArray(value.tickers)) {
          const tickers = value.tickers.filter(t => symbols.has(t.symbol));
          // Own opt-in public tape: the observer cannot consume the trading
          // engine's subscription capacity or change its warmed-up state.
          this.intelligenceFlow ??= new PoloqFlow({ now: this.now, WebSocketImpl: this.intelligenceWebSocket });
          this.intelligenceFlow.watch(market, tickers.map(t => t.symbol), "intelligence/" + market);
          if (market === "futures") {
            this.intelligenceLiquidations ??= new IntelligenceLiquidations({ now: this.now, WebSocketImpl: this.intelligenceWebSocket });
            this.intelligenceLiquidations.watch(tickers.map(t => t.symbol));
          }
          const measured = tickers.map(ticker => {
            const flow = this.intelligenceFlow.snapshot(market, ticker.symbol, value.time);
            const { deltaUsdt, buyUsdt, sellUsdt, imbalance, trades } = flow;
            const liquidations = market === "futures" ? this.intelligenceLiquidations.snapshot(ticker.symbol, value.time) : null;
            return { ...ticker, ...(flow.ready ? { flow: { deltaUsdt, buyUsdt, sellUsdt, imbalance, trades } } : {}),
              ...(liquidations ? { liquidations } : {}) };
          });
          if (measured.length) {
            this.intelligence.record(market, measured, value.time);
            this.intelligenceMarketData[market] = { status: "ready", lastAt: value.time, symbols: measured.length,
              flowReady: measured.filter(t => !!t.flow).length,
              liquidationReady: measured.filter(t => !!t.liquidations).length };
          } else this.intelligenceMarketData[market].status = "unavailable";
        } else {
          this.intelligenceMarketData[market].status = "unavailable";
          if (result.error?.code === "BYBIT_RATE_LIMITED") slot.nextAt = this.monotonicNow() + 60_000;
        }
      }
      if (slot.start(this.monotonicNow(), INTELLIGENCE_QUOTE_INTERVAL, signal => {
        const bybit = this.getBybit();
        return market === "spot" ? bybit.spotTickers({ signal }) : bybit.linearTickers({ signal });
      }) && this.intelligenceMarketData[market].lastAt === null) this.intelligenceMarketData[market].status = "loading";
    }
  }

  dispatchIntelligence(command) {
    const options = ["intelligenceConfigure", "intelligenceStudy"].includes(command.type);
    if (Reflect.ownKeys(command).length !== (options ? 2 : 1) || (options && !Object.hasOwn(command, "options"))) {
      throw error("VALIDATION_ERROR", "Nieprawidłowa operacja Market Intelligence.");
    }
    if (command.type === "intelligenceSnapshot") return this.intelligenceSnapshot();
    if (this.fault || this.closed || !this.intelligence || this.intelligenceFailed) {
      throw error("MARKET_UNAVAILABLE", "Market Intelligence jest niedostępne. Sprawdź zapis i uruchom aplikację ponownie.");
    }
    if (command.type === "intelligenceStudy") return studyIntelligence(this.intelligence.dataset(), command.options, this.now());
    if (command.type === "intelligenceRefresh") this.refreshIntelligence(true);
    else {
      try { this.intelligence.configure(command.options); }
      catch (cause) {
        if (cause?.code === "VALIDATION_ERROR") throw cause;
        this.failIntelligence();
        throw error("MARKET_UNAVAILABLE", "Nie można zapisać ustawień Market Intelligence.");
      }
      if (!this.intelligence.enabled) this.cancelIntelligenceQuotes();
      else this.intelligenceNextRefreshAt = 0;
    }
    return this.intelligenceSnapshot();
  }

  tickResearch() {
    const insights = this.poloqInsights, flow = this.poloqEngine.flow;
    const scalpMarket = this.scalp?.active ? this.scalp.state.settings.market : null;
    if (this.scalpWatchMarket !== scalpMarket) {
      if (this.scalpWatchMarket) flow.unwatch(this.scalpWatchMarket, "scalp/" + this.scalpWatchMarket);
      this.scalpCatalog.cancel();
      this.scalpCatalog.nextAt = 0;
      this.scalpWatchMarket = scalpMarket;
      this.nextResearchWatch = 0;
    }
    const now = this.now();
    const positionsByMarket = { spot: this.autoPaper.state.positions.map(p => p.symbol), futures: this.futuresPaper.state.positions.map(p => p.symbol) };
    for (const book of this.exchangeTrading.books.values()) {
      if (book.state.position?.symbol) positionsByMarket[book.market].push(book.state.position.symbol);
      if (book.state.pending?.symbol) positionsByMarket[book.market].push(book.state.pending.symbol);
    }
    if (scalpMarket) positionsByMarket[scalpMarket].push(...this.scalp.positions.map(p => p.symbol));
    for (const market of schema.MARKETS) {
      insights?.setPositions(market, positionsByMarket[market]);
      const paper = market === "spot" ? ["paper-auto", this.autoPaper] : ["paper-futures", this.futuresPaper];
      const active = (paper[1].running && this.strategyMemory.selected(paper[0], market).includes("poloq"))
        || ["demo-trading", "live-trading"].some(env => this.exchangeTrading.isActive(env, market)
          && this.strategyMemory.selected(env, market).includes("poloq")) || scalpMarket === market;
      flow.protect(market, active ? positionsByMarket[market] : []);
    }
    if (scalpMarket) {
      const result = this.scalpCatalog.take();
      if (result?.ok && recent(result.value?.time, now, 15_000) && insights) {
        const { time, tickers, instruments } = result.value;
        const valid = instruments.filter(i => i.quote === "USDT" && i.symbol === i.base + i.quote
          && (scalpMarket === "spot" || i.settle === "USDT"));
        const bySymbol = new Map(tickers.map(ticker => [ticker.symbol, ticker]));
        const eligible = valid.flatMap(instrument => {
          const ticker = bySymbol.get(instrument.symbol);
          return ticker?.ask > 0 && ticker.bid > 0 && ticker.ask >= ticker.bid
            && ticker.turnover >= SCAN_DEFAULTS.minTurnover
            && 100 * (ticker.ask - ticker.bid) / ticker.ask <= SCAN_DEFAULTS.maxSpreadPct ? [{ ticker, instrument }] : [];
        }).sort((a, b) => b.ticker.turnover - a.ticker.turnover);
        insights.plan(scalpMarket, eligible, valid.map(i => i.symbol), time);
        this.nextResearchWatch = 0;
      }
      // In an isolated scalping session we still maintain the fixed list and a
      // dynamic public-market ranking, without using private exchange endpoints.
      if (this.monotonicNow() >= this.nextResearchWatch) {
        this.nextResearchWatch = this.monotonicNow() + 30_000;
        const runtime = insights?.runtime[scalpMarket];
        if (runtime?.known) flow.watch(scalpMarket, [...insights.fixedForWatch(scalpMarket), ...runtime.rotating], "scalp/" + scalpMarket);
      }
      this.scalpCatalog.start(this.monotonicNow(), 60_000, async signal => {
        const bybit = this.getBybit();
        const [quotes, catalog] = await Promise.all(scalpMarket === "spot"
          ? [bybit.spotTickers({ signal }), bybit.spotInstruments({ signal })]
          : [bybit.linearTickers({ signal }), bybit.linearInstruments({ signal })]);
        signal.throwIfAborted();
        return { time: quotes.time, tickers: quotes.tickers, instruments: catalog.instruments };
      });
      this.scalp.tick(Object.fromEntries(schema.MARKETS.map(m => [m, flow.watching(m)])));
    }
    insights?.flush();
  }

  advance(next, market, quote) {
    const account = next.accounts[market];
    const config = next.configs[market];
    const riskLimit = limits(config);
    engine.advance(account, market, quote?.price ?? engine.syntheticPrice(account.step + 1), riskLimit, quote);
    if (!next.halted && config.auto && !account.position && account.step > account.lastExit + 1) {
      const side = engine.signal(account.prices, config.strategy);
      if (side && !(market === "spot" && side === "short")) {
        engine.open(account, market, side, config.risk, config.size, config.leverage, riskLimit, quote);
        // A fill's fees and spread can themselves cross a limit.
        engine.enforceLimits(account, market, riskLimit, quote);
      }
    }
  }

  requestQuote(market) {
    return this.quoteSlots[market].start(this.monotonicNow(), QUOTE_INTERVAL_MS, signal => this.getBybit().quote(market, { signal }));
  }

  applyQuote(market, result) {
    if (!result.ok) {
      this.quoteErrors[market] = readError(result.error, "Nie udało się pobrać notowania Bybit. Oczekiwanie na nowe dane.");
      this.log("quote-error", { environment: MARKET_PAPER, market, errorCode: diagnosticErrorCode(result.error) });
      if (result.error?.code === "BYBIT_RATE_LIMITED") this.quoteSlots[market].nextAt = this.monotonicNow() + 30000;
      return;
    }
    const quote = result.value;
    try { schema.marketQuote(quote); }
    catch {
      this.quoteErrors[market] = "Notowanie ma nieprawidłowy format.";
      this.log("quote-error", { environment: MARKET_PAPER, market, errorCode: "BYBIT_INVALID_RESPONSE" });
      return;
    }
    const previous = this.states[MARKET_PAPER];
    const wallTime = this.now();
    if (!recent(quote.time, wallTime, QUOTE_MAX_AGE_MS) || quote.time <= (previous.quotes[market]?.time ?? 0)) {
      this.quoteErrors[market] = "Bybit nie dostarczył nowszego, aktualnego notowania.";
      this.log("quote-error", { environment: MARKET_PAPER, market, reasonCode: "stale-quote" });
      return;
    }
    const remaining = Math.min(QUOTE_MAX_AGE_MS, quote.time + QUOTE_MAX_AGE_MS - wallTime);
    const validUntil = this.monotonicNow() + remaining;
    const next = structuredClone(previous);
    next.quotes[market] = quote;
    if (!next.accounts[market]) {
      const account = engine.createState()[market];
      account.price = quote.price;
      account.prices = [quote.price];
      account.step = 1;
      next.accounts[market] = account;
    } else {
      // Warm up strategies again after a restart or a break in the price series.
      if (this.feed(market).status !== "fresh" || quote.time - previous.quotes[market].time > QUOTE_MAX_AGE_MS) {
        next.accounts[market].prices = [];
      }
      this.advance(next, market, quote);
    }
    this.commit(MARKET_PAPER, next, { type: "market-quote", market });
    this.quoteValidUntil[market] = validUntil;
    this.quoteErrors[market] = null;
  }

  refreshDemo(environment) {
    if (environment !== DEMO) throw error("ENVIRONMENT_BLOCKED", "Odczyt konta jest dostępny wyłącznie dla Bybit Demo.");
    if (this.appOperations?.managerSlots[DEMO].busy) throw error("QUOTE_WAIT", "Najpierw zakończ konfigurację połączenia.");
    const started = this.demoSlot.start(this.monotonicNow(), DEMO_INTERVAL_MS, async signal => {
      const credentials = await this.readCredentials({ signal });
      if (signal.aborted) return;
      if (!credentials) throw error("DEMO_CREDENTIALS_MISSING", "Brak poświadczenia Demo.");
      return this.getBybit().demoAccount(credentials, { signal });
    });
    if (!started) throw error("QUOTE_WAIT", "Poczekaj chwilę przed kolejnym odczytem.");
    this.demo = { status: "refreshing", message: "Odczytywanie konta Bybit Demo…", account: null };
    return this.snapshot(DEMO);
  }

  dispatch(command) {
    if (STUDY_COMMANDS.has(command?.type)) {
      if (Reflect.ownKeys(command).length !== 1) throw error("VALIDATION_ERROR", "Nieprawidłowa operacja porównania Spot Paper.");
      if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia i sprawdzenia zapisu.");
      if (command.type === "spotStudyStart") return this.spotStudy.start();
      if (command.type === "spotStudyStop") this.spotStudy.stop();
      return this.spotStudy.snapshot();
    }
    if (command?.type === "diagnosticsStatus") {
      if (Reflect.ownKeys(command).length !== 1) throw error("VALIDATION_ERROR", "Nieprawidłowy odczyt dziennika.");
      return this.diagnostics.status();
    }
    if (command?.type === "activitySnapshot") {
      if (Reflect.ownKeys(command).length !== 1) throw error("VALIDATION_ERROR", "Nieprawidłowy odczyt działań.");
      return this.activitySnapshot();
    }
    if (FUTURES_COMMANDS.includes(command?.type)) return this.dispatchFutures(command);
    if (MODEL_COMMANDS.includes(command?.type)) return this.dispatchModelSettings(command);
    if (Object.hasOwn(STRATEGY_COMMANDS, command?.type)) return this.dispatchStrategySettings(command);
    if (HISTORY_COMMANDS.includes(command?.type)) return this.dispatchPoloqTraining(command);
    if (INTELLIGENCE_COMMANDS.includes(command?.type)) return this.dispatchIntelligence(command);
    if (command?.type === "riskQuote") {
      if (Reflect.ownKeys(command).length !== 2 || !Object.hasOwn(command, "input")) throw error("VALIDATION_ERROR", "Nieprawidłowe wywołanie kalkulatora Futures.");
      return riskQuote(command.input);
    }
    if (command?.type === "riskInstrument") {
      if (Reflect.ownKeys(command).length !== 3 || typeof command.symbol !== "string"
        || !require("./bybit").USDT_SYMBOL.test(command.symbol) || typeof command.notionalUsdt !== "number"
        || !Number.isFinite(command.notionalUsdt) || command.notionalUsdt < 1 || command.notionalUsdt > 1e9) {
        throw error("VALIDATION_ERROR", "Podaj poprawną parę USDT i wartość pozycji.");
      }
      return Promise.resolve().then(() => this.getBybit().linearRiskSpec(command.symbol, command.notionalUsdt))
        .catch(cause => { throw error(cause?.code === "VALIDATION_ERROR" ? "VALIDATION_ERROR" : "MARKET_UNAVAILABLE",
          cause?.code === "VALIDATION_ERROR" ? "Nieprawidłowe parametry instrumentu." : "Nie można zweryfikować aktualnych limitów ryzyka Bybit."); });
    }
    if (command?.type === "researchSnapshot") {
      if (Reflect.ownKeys(command).length !== 1) throw error("VALIDATION_ERROR", "Nieprawidłowy odczyt obserwacji Poloq.");
      return this.researchSnapshot();
    }
    if (command?.type === "researchConfigure") {
      if (Reflect.ownKeys(command).length !== 2 || !Object.hasOwn(command, "options") || !this.poloqInsights)
        throw error("VALIDATION_ERROR", "Nie można zmienić ustawień obserwacji Poloq.");
      if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia.");
      const market = command.options?.market;
      const venue = command.options?.environment;
      const owners = venue == null ? [market === "spot" ? "paper-auto" : "paper-futures", "demo-trading", "live-trading"] : [venue];
      if (!schema.MARKETS.includes(market) || owners.some(env => this.isModelActive(env, market)) ||
          (!venue && this.scalp?.active && this.scalp.state.settings.market === market))
        throw error("VALIDATION_ERROR", "Zatrzymaj automat przed zmianą modelu lub par.");
      this.poloqInsights.configure(command.options);
      return this.researchSnapshot();
    }
    if (command?.type === "scalpConfigure") {
      if (Reflect.ownKeys(command).length !== 2 || !Object.hasOwn(command, "options") || !this.scalp || !this.poloqInsights)
        throw error("VALIDATION_ERROR", "Scalping Paper jest niedostępny.");
      if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia.");
      const result = this.scalp.configure(command.options);
      if (!result.active) this.stopScalp();
      this.nextResearchWatch = 0;
      return result;
    }
    if (command?.type === "futuresPaperLeverage") {
      if (Reflect.ownKeys(command).length !== 2 || !Object.hasOwn(command, "leverage"))
        throw error("VALIDATION_ERROR", "Nieprawidłowa dźwignia Paper Futures.");
      if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia.");
      return this.futuresPaper.configureLeverage(command.leverage);
    }
    if (command?.type === "scalpDemoStart") {
      const { market, horizonMinutes, confirmed } = command;
      if (Reflect.ownKeys(command).length !== 4 || !["spot", "futures"].includes(market)
          || !validScalpMinutes(horizonMinutes) || confirmed !== true) {
        throw error("VALIDATION_ERROR", "Wybierz rynek oraz horyzont i potwierdź Scalping Bybit Demo.");
      }
      if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia.");
      if (market === "spot" && (this.demoOrders.operation.busy || this.demoOrders.hasActiveOrders())) {
        throw error("QUOTE_WAIT", "Rozlicz ręczne zlecenia Spot Demo przed uruchomieniem scalpingu.");
      }
      return this.exchangeTrading.dispatch({ type: "scalpDemoStart", environment: "demo-trading", market, horizonMinutes, confirmed });
    }
    if (EXCHANGE_COMMANDS.includes(command?.type)) {
      if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia i sprawdzenia zapisu.");
      if (command.type === "exchangeStart" && command.environment === "live-trading"
          && command.confirmed === true && this.poloqTrainer?.status.state === "running") {
        throw error("VALIDATION_ERROR", "Zakończ trening archiwalny przed uruchomieniem automatu Live.");
      }
      if (command.environment === "demo-trading" && command.type === "exchangeConnection" && command.action === "save"
          && this.demoOrders.operation.busy) throw error("QUOTE_WAIT", "Zaczekaj na zakończenie obsługi ręcznych zleceń Demo.");
      if (command.environment === "demo-trading" && ((command.type === "exchangeStart" && command.market === "spot")
          || (command.type === "exchangeConnection" && command.action === "remove"))
          && (this.demoOrders.operation.busy || this.demoOrders.hasActiveOrders())) {
        throw error("QUOTE_WAIT", "Rozlicz ręczne zlecenia Spot Demo przed wykonaniem tej operacji.");
      }
      return this.exchangeTrading.dispatch(command);
    }
    if (DEMO_ORDER_COMMANDS.includes(command?.type)) {
      if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia i sprawdzenia zapisu.");
      if (command.type === "demoPlaceOrder" && this.exchangeTrading.connectionChanges.has("demo-trading")) {
        throw error("QUOTE_WAIT", "Zakończ zmianę klucza Bybit przed wysłaniem zlecenia.");
      }
      if (command.type === "demoPlaceOrder" && this.exchangeTrading.managesSpotDemo()) {
        throw error("QUOTE_WAIT", "Zatrzymaj automat Spot Demo i rozlicz jego pozycję przed ręcznym zleceniem.");
      }
      return this.demoOrders.dispatch(command);
    }
    if (APP_COMMANDS.includes(command?.type)) return this.appOperations.dispatch(command);
    if (AUTO_COMMANDS.includes(command?.type)) return this.dispatchAuto(command);
    schema.command(command);
    const { type, environment, market } = command;
    if (type === "snapshot") return this.snapshot(environment);
    if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia i sprawdzenia zapisu.");
    if (type === "refreshDemo") return this.refreshDemo(environment);
    if (type !== "configure") adapters.requirePaper(environment);
    if (type === "kill") {
      for (const book of schema.PAPER_ENVIRONMENTS) this.stopBook(book);
      this.autoPaper.emergencyStop();
      this.futuresPaper.emergencyStop();
      this.spotStudy.stop();
      this.stopScalp();
      for (const book of schema.PAPER_ENVIRONMENTS) this.commit(book, { ...this.states[book], halted: true }, { type });
      return this.snapshot(environment);
    }
    const state = this.states[environment];
    if (state.halted && (type === "open" || (type === "run" && command.enabled))) {
      throw error("HALTED", "Aktywne zatrzymanie awaryjne. Najpierw odblokuj wybrany tryb Paper.");
    }
    if (environment === MARKET_PAPER && type === "step") {
      if (!this.requestQuote(market)) throw error("QUOTE_WAIT", "Poczekaj na notowanie lub spróbuj za kilka sekund.");
      return this.snapshot(environment);
    }
    if (environment === MARKET_PAPER && (type === "open" || type === "close") && this.feed(market).status !== "fresh") {
      throw error("QUOTE_REQUIRED", "Do wykonania symulowanego zlecenia potrzebne jest świeże notowanie Bybit.");
    }
    const next = structuredClone(state);
    const config = market ? next.configs[market] : null;
    const account = next.accounts?.[market];
    const quote = next.quotes?.[market];
    switch (type) {
      case "configure":
        next.configs[market] = { ...config, ...command.patch };
        if (account && (environment !== MARKET_PAPER || this.feed(market).status === "fresh")) {
          engine.enforceLimits(account, market, limits(next.configs[market]), quote);
        }
        break;
      case "open": {
        const order = engine.open(account, market, command.side, config.risk, config.size, config.leverage, limits(config), quote);
        if (order.error) throw error("ORDER_REJECTED", order.error);
        engine.enforceLimits(account, market, limits(config), quote);
        break;
      }
      case "close":
        engine.close(account, market, undefined, quote);
        engine.enforceLimits(account, market, limits(config), quote);
        break;
      case "step": this.advance(next, market); break;
      case "arm": next.halted = false; break;
      case "run": break;
    }
    this.commit(environment, next, { type, ...(market ? { market } : {}) });
    if (type === "arm") this.stopBook(environment);
    if (type === "run") {
      this.running[environment][market] = command.enabled;
      if (environment === MARKET_PAPER) {
        if (command.enabled) this.requestQuote(market);
        else this.quoteSlots[market].cancel();
      }
    }
    return this.snapshot(environment);
  }

  dispatchAuto(command) {
    const { type, environment } = command;
    const keys = type === "autoConfigure" ? ["type", "environment", "risk"] : ["type", "environment"];
    if (environment !== AUTO_PAPER || Reflect.ownKeys(command).length !== keys.length
        || !keys.every(key => Object.hasOwn(command, key))) {
      throw error("VALIDATION_ERROR", "Nieprawidłowa operacja Auto Paper.");
    }
    if (type === "autoSnapshot") return this.autoPaper.snapshot();
    if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia i sprawdzenia zapisu.");
    switch (type) {
      case "autoConfigure": return this.autoPaper.configure(command.risk);
      case "autoStart": return this.autoPaper.start();
      case "autoStop": return this.autoPaper.stop();
    }
  }

  isModelActive(environment, market) {
    if (environment === AUTO_PAPER) return this.autoPaper.running;
    if (environment === "paper-futures") return this.futuresPaper.running;
    return this.exchangeTrading.isActive(environment, market);
  }

  dispatchPoloqTraining(command) {
    const argument = { poloqTrainStart: "options", poloqModelExport: "modelId", poloqModelImport: "bundle" }[command?.type];
    if (!command || !HISTORY_COMMANDS.includes(command.type)
        || Reflect.ownKeys(command).length !== (argument ? 2 : 1)
        || (argument && !Object.hasOwn(command, argument))) {
      throw error("VALIDATION_ERROR", "Nieprawidłowa komenda treningu Poloq strategy.");
    }
    if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia.");
    if (!this.poloqTrainer) {
      if (argument) throw error("VALIDATION_ERROR", HISTORY_STORAGE_MESSAGE);
      return { state: "unavailable", message: HISTORY_STORAGE_MESSAGE, progress: null, models: [] };
    }
    if (command.type === "poloqTrainStart") {
      if (["spot", "futures"].some(market => this.exchangeTrading.isActive("live-trading", market))) {
        throw error("VALIDATION_ERROR", "Zatrzymaj automaty Live przed obciążającym treningiem archiwalnym.");
      }
      return this.poloqTrainer.start(command.options);
    }
    if (command.type === "poloqModelExport") return this.poloqTrainer.exportModel(command.modelId);
    if (command.type === "poloqModelImport") return this.poloqTrainer.importModel(command.bundle);
    return command.type === "poloqTrainCancel"
      ? this.poloqTrainer.cancel() : this.poloqTrainer.snapshot();
  }

  activitySnapshot(options) { return activitySnapshot(this, options); }

  paperStrategySelection(environment, market) {
    return this.strategyLearningFailed ? this.strategyMemory.selected(environment, market)
      : this.strategyMemory.effectiveSelection(environment, market);
  }

  dispatchStrategySettings(command) {
    if (!command || !Object.hasOwn(STRATEGY_COMMANDS, command.type)
        || Reflect.ownKeys(command).length !== 3 + STRATEGY_COMMANDS[command.type].length
        || !["type", "environment", "market", ...STRATEGY_COMMANDS[command.type]]
          .every(field => Object.hasOwn(command, field))) {
      throw error("VALIDATION_ERROR", "Nieprawidłowa operacja strategii.");
    }
    if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia.");
    const { environment, market } = command;
    const active = this.isModelActive(environment, market);
    if (command.type === "saveStrategyLearning" && this.strategyLearningFailed) {
      throw error("STORAGE_ERROR", "Uruchom aplikację ponownie, aby sprawdzić zapis samouczenia.");
    }
    let snapshot;
    switch (command.type) {
      case "saveStrategySelection":
        snapshot = this.strategyMemory.save(environment, market, command.selection, active);
        break;
      case "saveStrategyLearning":
        snapshot = this.strategyMemory.saveLearning(environment, market, command.strategy, command.mode, active);
        break;
      default:
        snapshot = this.strategyMemory.snapshot(environment, market, active);
    }
    return { ...snapshot, learningError: this.strategyLearningFailed,
      poloqResearch: this.poloqEngine.summary(market), poloqStorageError: this.poloqEngine.storageFailed };
  }

  dispatchModelSettings(command) {
    modelCommand(command);
    if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia i sprawdzenia zapisu.");
    const { type, environment, market, settings } = command;
    const running = this.isModelActive(environment, market);
    if (type === "saveModelSettings") return this.modelSettings.save(environment, market, settings, running);
    if (type === "suggestModelSettings") {
      const { suggestModelSettings } = require("./automation-advice");
      return suggestModelSettings(this.diagnostics.directory, { environment, market },
        this.modelSettings.settingsFor(environment, market), this.now());
    }
    return this.modelSettings.snapshot(environment, market, running);
  }

  dispatchFutures(command) {
    const keys = command.type === "futuresAutoConfigure" ? ["type", "environment", "risk"]
      : command.type === "futuresAutoNewRiskSession" ? ["type", "environment", "confirmed"] : ["type", "environment"];
    if (command.environment !== "paper-futures" || Reflect.ownKeys(command).length !== keys.length
        || !keys.every(key => Object.hasOwn(command, key))) throw error("VALIDATION_ERROR", "Nieprawidłowa operacja Futures Paper.");
    if (command.type === "futuresAutoSnapshot") return this.futuresPaper.snapshot();
    if (this.fault || this.closed) throw storageError("Silnik wymaga ponownego uruchomienia i sprawdzenia zapisu.");
    if (command.type === "futuresAutoConfigure") return this.futuresPaper.configure(command.risk);
    if (command.type === "futuresAutoStart") return this.futuresPaper.start();
    if (command.type === "futuresAutoNewRiskSession") return this.futuresPaper.newRiskSession(command.confirmed);
    return this.futuresPaper.stop();
  }

  tick() {
    if (this.fault || this.closed) return;
    this.autoPaper.tick();
    this.futuresPaper.tick();
    if (!this.strategyLearningFailed) {
      try {
        this.strategyMemory.observePaper("paper-auto", "spot", this.autoPaper.state, this.autoPaper.lastEntryStrategy);
        this.strategyMemory.observePaper("paper-futures", "futures", this.futuresPaper.state, this.futuresPaper.lastEntryStrategy);
      } catch {
        // Learning records must never interrupt quote handling or protective exits.
        this.strategyLearningFailed = true;
        this.log("operation-error", { operation: "strategy-memory", errorCode: "STORAGE_ERROR", status: "error" });
      }
    }
    this.spotStudy.tick();
    this.exchangeTrading.tick();
    try { this.tickResearch(); }
    catch { this.stopScalp(); this.log("operation-error", { operation: "poloq-scalping", errorCode: "STORAGE_ERROR", status: "error" }); }
    try { this.tickIntelligence(); } catch { this.failIntelligence(); }
    if (this.monotonicNow() >= this.nextHeartbeatAt) {
      this.nextHeartbeatAt = this.monotonicNow() + 60000;
      for (const [environment, book] of [["paper-auto", this.autoPaper], ["paper-futures", this.futuresPaper]]) {
        const snapshot = book.snapshot();
        this.log("heartbeat", { environment, status: snapshot.status, risk: snapshot.risk,
          lastQuoteAt: snapshot.market?.time, lastScanAt: book.analysis?.time,
          elapsedMs: Math.max(0, this.now() - this.startedAt),
          positions: snapshot.positions.length, trades: snapshot.trades.length,
          total: snapshot.market?.total, filtered: snapshot.market?.eligible,
          scanned: snapshot.market?.scanned, analyzed: snapshot.market?.analyzed,
          fundingComplete: snapshot.fundingComplete, liquidationShortfall: snapshot.liquidationShortfall });
      }
      this.exchangeTrading.heartbeat();
    }
    this.appOperations.tick();
    this.demoOrders.tick();
    const demo = this.demoSlot.take();
    if (demo) {
      if (demo.ok && recent(demo.value?.time, this.getBybit().accountNow?.("bybit-demo") ?? this.now(), 30000)) {
        this.demo = { status: "ready", message: "Odczyt rachunku Bybit Demo zakończony.", account: demo.value };
        this.log("account-read", { environment: DEMO, status: "ready" });
      } else {
        this.log("account-read", { environment: DEMO, status: "error", errorCode: diagnosticErrorCode(demo.error) });
        this.demo = { status: "unavailable", message: readError(demo.error, "Nie udało się pobrać aktualnych danych rachunku Bybit Demo."), account: null };
        if (demo.error?.code === "BYBIT_RATE_LIMITED") this.demoSlot.nextAt = this.monotonicNow() + 30000;
      }
    }
    for (const market of schema.MARKETS) {
      const result = this.quoteSlots[market].take();
      if (result) this.applyQuote(market, result);
      if (this.running[MARKET_PAPER][market]) this.requestQuote(market);
    }
    if (Object.values(this.running.paper).some(Boolean)) {
      const next = structuredClone(this.states.paper);
      for (const market of schema.MARKETS) if (this.running.paper[market]) this.advance(next, market);
      this.commit("paper", next, { type: "tick" });
      return this.snapshot("paper");
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopAll();
    this.cancelIntelligenceQuotes();
    try { this.intelligence?.close(); } catch { /* Independent observational book. */ }
    this.autoPaper?.close();
    this.futuresPaper?.close();
    this.spotStudy?.close();
    this.appOperations?.close();
    this.demoOrders?.close();
    this.exchangeTrading?.close();
    this.modelSettings?.close();
    this.strategyMemory?.close();
    this.scalp?.close();
    this.poloqInsights?.close();
    this.poloqEngine?.close();
    this.poloqTrainer?.close();
    this.appSettings?.close();
    for (const store of Object.values(this.stores)) store.close();
    this.diagnostics?.close();
  }
}

module.exports = { TradingService };
