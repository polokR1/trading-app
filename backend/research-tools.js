"use strict";

// Research-only functionality. Nothing in this module has access to credentials,
// order placement, or the live position book.
const { Store } = require("./store");
const { USDT_SYMBOL } = require("./bybit");

const ENV = "poloq-scalping";
const MAX_HISTORY = 500;
const MAX_POSITIONS = 3;
const MAX_AGE_AFTER_EXIT = 15_000;
const DEFAULT = Object.freeze({ market: "futures", horizonMinutes: 3, notionalUsdt: 100,
  feeBps: 6, slippageBps: 3 });

const bounded = (n, min, max) => typeof n === "number" && Number.isFinite(n) && n >= min && n <= max;
const plain = o => o !== null && typeof o === "object" && !Array.isArray(o) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(o));
const invalid = message => Object.assign(new Error(message), { code: "VALIDATION_ERROR" });
const sideOk = side => side === "long" || side === "short";
const direction = side => side === "long" ? 1 : -1;

function riskQuote(input) {
  const keys = ["side", "notionalUsdt", "leverage", "entry", "stop", "take", "feeBps", "slippageBps",
    "maintenanceMarginPct", "fundingPct"];
  if (!plain(input) || Reflect.ownKeys(input).some(k => !keys.includes(k))) throw invalid("Nieprawidłowe pola kalkulatora.");
  const { side, notionalUsdt, leverage, entry, stop, take, feeBps, slippageBps,
    maintenanceMarginPct, fundingPct = 0 } = input;
  const d = direction(side);
  if (!sideOk(side) || !bounded(notionalUsdt, 1, 1e9) || !bounded(leverage, 1, 200)
      || ![entry, stop, take].every(n => bounded(n, 1e-12, 1e9))
      || !bounded(feeBps, 0, 1000) || !bounded(slippageBps, 0, 1000)
      || !bounded(maintenanceMarginPct, 0.01, 50) || !bounded(fundingPct, 0, 50)
      || d * (entry - stop) <= 0 || d * (take - entry) <= 0) {
    throw invalid("Podaj dodatnie ceny i wartość pozycji; Stop Loss oraz Take Profit muszą leżeć po odpowiednich stronach ceny wejścia.");
  }
  const quantity = notionalUsdt / entry, fee = feeBps / 10_000, slip = slippageBps / 10_000;
  const maintenance = maintenanceMarginPct / 100, fundingUsdt = notionalUsdt * fundingPct / 100;
  const marginUsdt = notionalUsdt / leverage;
  const costAt = price => quantity * (entry + price) * (fee + slip) + fundingUsdt;
  const stopLossUsdt = quantity * Math.abs(entry - stop) + costAt(stop);
  const takeProfitUsdt = d * quantity * (take - entry) - costAt(take);
  // Simplified isolated-margin estimate from margin + directional unrealized P&L
  // = estimated maintenance + closing fee. Not a Bybit liquidation quote: tier,
  // deductions, funding, actual margin/mark and account settings can differ.
  const denom = maintenance + fee - d;
  const rawLiq = Math.abs(denom) > 1e-12 ? (marginUsdt / quantity - d * entry - fundingUsdt / quantity) / denom : NaN;
  const liquidationEstimate = Number.isFinite(rawLiq) && rawLiq > 0 ? rawLiq : null;
  const marginSufficient = marginUsdt > notionalUsdt * (maintenance + fee) + fundingUsdt;
  const stopBeforeLiquidation = marginSufficient && (liquidationEstimate === null
    ? d === 1 : d * (stop - liquidationEstimate) > 0);
  const warnings = ["Szacunek Isolated USDT. Nie jest kwotowaniem giełdy ani poleceniem transakcji. Stop Loss nie gwarantuje ceny wykonania.",
    "Dźwignia zmienia wymagany depozyt, nie wynik w USDT przy tej samej nominalnej pozycji. Limity Bybit zależą od instrumentu i progu ryzyka."];
  if (!marginSufficient) warnings.push("Przy podanych założeniach depozyt nie pokrywa szacowanego wymogu utrzymania i zamknięcia.");
  if (!stopBeforeLiquidation) warnings.push("Stop Loss może znajdować się za szacowaną granicą likwidacji.");
  if (takeProfitUsdt <= 0) warnings.push("Take Profit nie pokrywa szacowanych kosztów.");
  return { side, notionalUsdt, leverage, entry, stop, take, quantity, marginUsdt, stopLossUsdt,
    takeProfitUsdt, roundTripCostUsdt: costAt(entry), fundingUsdt,
    liquidationEstimate, stopBeforeLiquidation, marginSufficient,
    stopRiskPctOfMargin: 100 * stopLossUsdt / marginUsdt, rewardRisk: takeProfitUsdt / stopLossUsdt,
    warnings, estimateOnly: true };
}

function settingsValid(s) {
  return plain(s) && Object.keys(s).length === Object.keys(DEFAULT).length
    && ["spot", "futures"].includes(s.market) && [1, 3, 5].includes(s.horizonMinutes)
    && bounded(s.notionalUsdt, 1, 100_000) && bounded(s.feeBps, 0, 100)
    && bounded(s.slippageBps, 0, 100);
}
function historyValid(row) {
  return plain(row) && ["spot", "futures"].includes(row.market) && USDT_SYMBOL.test(row.symbol)
    && sideOk(row.side) && (row.market !== "spot" || row.side === "long")
    && [1, 3, 5].includes(row.horizonMinutes) && bounded(row.notionalUsdt, 1, 100_000)
    && [row.entry, row.exit].every(n => bounded(n, 1e-12, 1e12))
    && Number.isSafeInteger(row.openedAt) && Number.isSafeInteger(row.closedAt) && row.closedAt >= row.openedAt
    && [row.netPct, row.pnlUsdt, row.feesUsdt].every(n => bounded(n, -1e18, 1e18))
    && row.feesUsdt >= 0 && ["time", "stop", "take"].includes(row.reason);
}
function statsFor(rows) {
  const wins = rows.filter(row => row.pnlUsdt > 0).length;
  return { closed: rows.length, wins, netUsdt: rows.reduce((n, r) => n + r.pnlUsdt, 0),
    feesUsdt: rows.reduce((n, r) => n + r.feesUsdt, 0), winRate: rows.length ? wins / rows.length : null };
}

// The initial experiment intentionally uses only executed public trades. It
// simulates adverse slippage rather than pretending that an order was filled.
// Short windows are independently checked by PoloqFlow and never stitched.
class ScalpResearch {
  constructor(root, { now = Date.now, flow, bybit, store } = {}) {
    this.now = now;
    this.flow = flow;
    this.bybit = bybit;
    this.books = new Map();
    this.bookRequest = null;
    this.lastBookRequest = null;
    this.store = store ?? new Store(root, ENV);
    this.active = false;
    this.observationOnly = false;
    this.positions = [];
    this.candidates = [];
    this.cooldown = new Map();
    this.lastTick = null;
    try {
      const existing = this.store.load();
      this.state = existing?.snapshot ?? { environment: ENV, settings: { ...DEFAULT }, history: [], discarded: 0 };
      if (this.state.environment !== ENV || !settingsValid(this.state.settings)
          || !Array.isArray(this.state.history) || this.state.history.length > MAX_HISTORY
          || !this.state.history.every(historyValid) || !Number.isSafeInteger(this.state.discarded) || this.state.discarded < 0) {
        throw invalid("Nieprawidłowa historia Scalping Paper.");
      }
      this.revision = existing?.revision ?? this.store.save(this.state, 0, { type: "initialize" });
    } catch (cause) { this.store.close(); throw cause; }
  }
  save(next, type) {
    this.revision = this.store.save(next, this.revision, { type });
    this.state = next;
  }
  configure(options) {
    if (!plain(options) || typeof options.enabled !== "boolean"
        || Object.hasOwn(options, "observationOnly") && typeof options.observationOnly !== "boolean"
        || Reflect.ownKeys(options).some(key => !["enabled", "observationOnly"].includes(key) && !Object.hasOwn(DEFAULT, key))) {
      throw invalid("Nieprawidłowe ustawienia Scalping Paper.");
    }
    const { enabled, observationOnly = false, ...patch } = options;
    const settings = { ...this.state.settings, ...patch };
    if (!settingsValid(settings)) throw invalid("Nieprawidłowy rynek, horyzont lub koszt symulacji scalpingu.");
    if (this.active && enabled && (observationOnly !== this.observationOnly || Object.keys(patch).some(k => settings[k] !== this.state.settings[k]))) {
      throw invalid("Najpierw zatrzymaj Scalping Paper, aby zmienić parametry.");
    }
    if (!enabled) this.discardOpen();
    if (Object.keys(patch).some(k => settings[k] !== this.state.settings[k])) this.save({ ...this.state, settings }, "configure");
    this.active = enabled;
    this.observationOnly = enabled && observationOnly;
    this.lastTick = null;
    if (!enabled) { this.candidates = []; this.cooldown.clear(); this.clearBooks(); }
    return this.snapshot();
  }
  discardOpen() {
    if (this.positions.length) {
      this.save({ ...this.state, discarded: this.state.discarded + this.positions.length }, "discard-incomplete");
      this.positions = [];
    }
  }
  clearBooks() {
    this.bookRequest?.abort(); this.bookRequest = null; this.lastBookRequest = null; this.books.clear();
  }
  requestBooks(market, symbols, at) {
    if (!this.bybit || this.bookRequest || (this.lastBookRequest !== null && at - this.lastBookRequest < 4000)) return;
    const controller = new AbortController(); this.bookRequest = controller; this.lastBookRequest = at;
    Promise.allSettled(symbols.map(async symbol => {
      const quote = await this.bybit().publicOrderbook(market, symbol, { signal: controller.signal });
      if (this.bookRequest !== controller || !this.active || controller.signal.aborted || quote?.symbol !== symbol || quote?.market !== market) return;
      this.books.set(symbol, quote);
    })).finally(() => { if (this.bookRequest === controller) this.bookRequest = null; });
    for (const symbol of this.books.keys()) if (!symbols.includes(symbol)) this.books.delete(symbol);
  }
  freshBook(symbol, at) {
    const b = this.books.get(symbol);
    return b && b.time <= at + 2000 && at - b.time <= 8000 && bounded(b.bid, 1e-12, 1e12)
      && bounded(b.ask, b.bid, 1e12) && bounded(b.imbalance, -1, 1) && bounded(b.spreadPct, 0, 100)
      && bounded(b.bidTopUsdt, 0, 1e18) && bounded(b.askTopUsdt, 0, 1e18) ? b : null;
  }
  snapshot() {
    const selected = this.state.history.filter(row => row.market === this.state.settings.market && row.horizonMinutes === this.state.settings.horizonMinutes);
    const chronological = [...selected].reverse();
    const split = Math.floor(chronological.length * .7);
    const training = statsFor(chronological.slice(0, split)), validation = statsFor(chronological.slice(split));
    return structuredClone({ active: this.active, observationOnly: this.observationOnly, settings: this.state.settings, candidates: this.candidates,
      positions: this.positions, history: this.state.history.slice(0, 80), stats: statsFor(selected),
      validation: { training, test: validation, sufficient: training.closed >= 30 && validation.closed >= 15 },
      discarded: this.state.discarded, message: this.observationOnly ? "Aktywny monitoring publicznego przepływu."
        : this.active ? "Scalping Paper — publiczne transakcje 15/60 s i pięć poziomów arkusza. Brak prawdziwych zleceń."
        : "Scalping Paper wstrzymany. Dane i wyniki pozostają lokalnie. Włączenie nie uruchamia Live.",
      assumptions: "Publiczny arkusz top 5 (próbkowany) + szacowany poślizg i prowizja. Brak gwarancji rzeczywistego wypełnienia, pełnej głębokości rynku, fundingu i likwidacji. Horyzont 1/3/5 min; stop 0,35%, cel 0,55%." });
  }
  tick(symbolsByMarket) {
    if (!this.active || this.observationOnly) return;
    const at = this.now(), s = this.state.settings;
    if (!Number.isSafeInteger(at) || at <= 0) return;
    if (this.lastTick !== null && at < this.lastTick) { this.discardOpen(); this.clearBooks(); this.lastTick = null; }
    if (this.lastTick !== null && at - this.lastTick < 2_000) return;
    this.lastTick = at;
    const symbols = [...new Set([...(symbolsByMarket?.[s.market] ?? []), ...this.positions.map(p => p.symbol)])]
      .filter(symbol => typeof symbol === "string" && USDT_SYMBOL.test(symbol)).slice(0, 16);
    this.requestBooks(s.market, symbols, at);
    const readings = new Map();
    for (const symbol of symbols) {
      try {
        readings.set(symbol, { short: this.flow.shortSnapshot(s.market, symbol, at, 15_000),
          long: this.flow.shortSnapshot(s.market, symbol, at, 60_000) });
      } catch { /* An unavailable flow never yields a candidate or a synthetic fill. */ }
    }
    const completed = [], keep = [], slipped = (p, side, entry) => p * (1 + direction(side) * (entry ? 1 : -1) * s.slippageBps / 10_000);
    let discarded = 0;
    for (const p of this.positions) {
      const book = this.freshBook(p.symbol, at);
      if (at > p.expiresAt + MAX_AGE_AFTER_EXIT) { discarded++; this.cooldown.set(p.symbol, at + 60_000); continue; }
      if (!book) { keep.push({ ...p, netPct: null }); continue; }
      const executable = p.side === "long" ? book.bid : book.ask;
      const exit = slipped(executable, p.side, false);
      const gross = direction(p.side) * (exit - p.entry) * p.qty;
      const feesUsdt = (p.entry + exit) * p.qty * s.feeBps / 10_000;
      const pnlUsdt = gross - feesUsdt, netPct = 100 * pnlUsdt / p.notionalUsdt;
      const move = 100 * direction(p.side) * (executable / p.entry - 1);
      const reason = move <= -.35 ? "stop" : move >= .55 ? "take" : at >= p.expiresAt ? "time" : null;
      if (!reason) { keep.push({ ...p, netPct }); continue; }
      completed.push({ market: s.market, symbol: p.symbol, side: p.side, entry: p.entry, exit,
        openedAt: p.openedAt, closedAt: at, horizonMinutes: s.horizonMinutes, notionalUsdt: p.notionalUsdt,
        netPct, pnlUsdt, feesUsdt, reason });
      this.cooldown.set(p.symbol, at + 60_000);
    }
    if (completed.length || discarded) this.save({ ...this.state, discarded: this.state.discarded + discarded,
      history: [...completed, ...this.state.history].slice(0, MAX_HISTORY) }, "scalp-settle");
    this.positions = keep;
    for (const [symbol, until] of this.cooldown) if (until <= at) this.cooldown.delete(symbol);
    const candidates = [];
    for (const symbol of symbols) {
      const { short, long } = readings.get(symbol) ?? {};
      const imbalance15 = short?.imbalance ?? null, imbalance60 = long?.imbalance ?? null;
      const book = this.freshBook(symbol, at);
      const side = imbalance15 !== null && imbalance15 < 0 ? "short" : "long";
      const fresh = short?.ready && long?.ready && bounded(short.lastPrice, 1e-12, 1e12);
      let reason = !fresh ? "Czekam na pełne i świeże okna 15/60 s."
        : s.market === "spot" && side === "short" ? "Spot nie ma pozycji Short."
          : short.trades < 10 || long.trades < 20 ? "Za mało wykonanych transakcji w krótkich oknach."
            : (short.buyUsdt + short.sellUsdt) < 1000 ? "Niewielka wartość krótkiego przepływu."
              : direction(side) * imbalance15 < .35 || direction(side) * imbalance60 < .20 ? "Brak zgodnej agresji 15/60 s."
                : !book ? "Brak świeżego publicznego arkusza zleceń."
                  : book.spreadPct > .12 ? "Zbyt szeroki spread w arkuszu."
                    : direction(side) * book.imbalance < .05 ? "Brak zgodności przepływu i głębokości arkusza."
                      : (side === "long" ? book.askTopUsdt : book.bidTopUsdt) < s.notionalUsdt ? "Za mało wartości na najlepszej cenie."
                : this.positions.some(p => p.symbol === symbol) ? "Już jest pozycja symulowana."
                  : this.cooldown.has(symbol) ? "Przerwa po zamknięciu obserwacji."
                    : this.positions.length >= MAX_POSITIONS ? "Limit 3 pozycji Scalping Paper."
                      : book.spreadPct + 2 * (s.feeBps + s.slippageBps) / 100 >= .55 ? "Szacowany koszt nie mieści się w celu eksperymentu." : null;
      const ready = reason === null;
      candidates.push({ symbol, side, ready, reason: reason ?? "Warunki eksperymentalnego Paper spełnione.",
        imbalance15, imbalance60, trades: short?.trades ?? 0, price: short?.lastPrice ?? null,
        bookImbalance: book?.imbalance ?? null, spreadPct: book?.spreadPct ?? null, bid: book?.bid ?? null, ask: book?.ask ?? null });
      if (!ready) continue;
      const entry = slipped(side === "long" ? book.ask : book.bid, side, true);
      this.positions.push({ symbol, side, entry, qty: s.notionalUsdt / entry, openedAt: at,
        expiresAt: at + s.horizonMinutes * 60_000, notionalUsdt: s.notionalUsdt, netPct: null });
    }
    this.candidates = candidates;
  }
  close() {
    this.active = false;
    this.clearBooks();
    try { this.discardOpen(); } finally { this.store.close(); }
  }
}

module.exports = { riskQuote, ScalpResearch };
