"use strict";

const markets = [["spot", "Spot"], ["futures", "Futures"]];
const scopes = [["demo-trading", "demo", "Bybit Demo"], ["live-trading", "live", "Bybit Live"]];
const latest = (...values) => values.filter(Number.isFinite).reduce((a, b) => Math.max(a, b), 0) || null;
const failed = state => ["error", "unavailable", "halted"].includes(state);

function row(id, group, label, active, state, message, updatedAt, error) {
  return { id, group, label, active: Boolean(active), state, message, updatedAt,
    ...(error ? { error } : {}) };
}

// A device-local calendar day can have 23 or 25 hours across DST.
function cardResults(now, trades, positions, net, open, fee, funding, timestamp, isClose = () => true) {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const today = trades.filter(t => timestamp(t) >= midnight.getTime() && timestamp(t) <= now);
  const sum = (items, read) => items.reduce((total, item) => total + (read(item) ?? 0), 0);
  return { dayStart: midnight.getTime(), closed: today.filter(isClose).length, net: sum(today, net),
    fees: sum(today, fee), funding: sum(today, funding), positions: positions.length,
    unrealized: positions.every(p => Number.isFinite(open(p))) ? sum(positions, open) : null };
}

function paperRow(book, market, label, service) {
  const view = book.snapshot();
  const message = view.message + (view.running ? " Ostatni skan objął " + (view.market?.scanned ?? 0)
    + " par. Otwarte pozycje: " + view.positions.length + "." : "");
  const error = book.quoteProblem || book.scanProblem || book.fundingProblem || (failed(view.status) ? view.message : null);
  return { ...row("paper-" + market, "paper", label + " Paper", view.running, view.status, message,
    latest(view.market?.time, book.analysis?.time), error), canStop: view.running,
    selection: service.strategyMemory.selected(view.environment, market),
    results: cardResults(service.now(), view.trades, view.positions, t => t.pnl, p => p.net,
      t => t.fees, t => t.funding, t => t.closedAt),
    lastStrategy: service.strategyMemory.state.records.findLast(r => r.key === view.environment + "/" + market)?.strategy ?? null };
}

function venueResults(book, view, now) {
  const uid = book.auth?.uid ?? book.state.position?.uid ?? book.state.pending?.uid ?? book.state.orders[0]?.uid;
  return cardResults(now, book.state.orders.filter(order => order.uid === uid), view.position ? [view.position] : [],
    t => t.netPnl, p => p.unrealizedPnl, t => t.feeUsdt, t => t.funding, t => t.settledAt,
    t => t.kind === "close" && Number.isFinite(t.netPnl));
}

function venueRows(service) {
  return scopes.flatMap(([environment, group, venue]) => markets.map(([market, name]) => {
    const book = service.exchangeTrading.books.get(environment + market);
    const view = book.snapshot();
    const active = view.running || view.protecting || view.closing || book.job || book.readRequested || view.pending || view.fundingPending;
    const stats = view.lastScan?.checked ? " Ostatni skan objął " + view.lastScan.checked + " par." : "";
    const reason = view.lastScan?.reason && !view.pending && !view.position ? " " + view.lastScan.reason : "";
    const failure = view.lastReadFailure;
    const error = failure ? [failure.code, failure.readStage, failure.exchangeCode ? "Kod Bybit " + failure.exchangeCode : null]
      .filter(Boolean).join(" · ") : failed(view.status) ? view.message : null;
    const label = venue + " " + name + (view.scalpDemo ? " · Scalping" : "");
    return { ...row(group + "-" + market, group, label, active, view.status, view.message + stats + reason,
      latest(view.lastScan?.time, view.account?.checkedAt, view.pending?.time, view.position?.openedAt), error),
      canStop: view.running, protecting: view.protecting, closing: view.closing, scalping: view.scalpDemo,
      selection: view.scalpDemo ? ["scalp-demo"] : service.strategyMemory.selected(environment, market),
      results: venueResults(book, view, service.now()) };
  }));
}

function monitoringRows(service) {
  const engine = service.poloqEngine;
  const subscriptions = markets.map(([market]) => engine.flow.subscriptionStatus(market));
  const watched = subscriptions.reduce((count, current) => count + current.requested, 0);
  const connected = subscriptions.reduce((count, current) => count + current.connected, 0);
  const flowError = engine.storageFailed ? "Błąd zapisu obserwacji przepływu Poloq."
    : service.poloqInsights?.failed ? "Błąd zapisu ocen i odrzuconych sygnałów." : null;
  const observations = service.poloqInsights?.state.decisions ?? [];
  const training = service.poloqTrainer?.status;
  const intel = service.intelligence;
  const sources = Object.entries(intel?.state.sources ?? {}).filter(([id]) => intel.state.config.sources[id]).map(([,value]) => value);
  const failingSources = sources.filter(source => source.status === "error").length;
  const intelError = service.intelligenceFailed ? "Nie można odczytać dziennika Market Intelligence."
    : intel?.enabled && failingSources > 0 ? "Nieudany odczyt źródeł: " + failingSources + "." : null;
  const intelState = service.intelligenceFailed ? "error" : intel?.loading.size || service.intelligenceRefreshJob ? "checking"
    : intel?.enabled ? "running" : "stopped";
  return [
    row("poloq-observer", "research", "Przepływ i decyzje Poloq", watched > 0,
      flowError ? "error" : connected ? "running" : watched ? "waiting" : "stopped",
      watched ? "Strumień publicznych transakcji dostępny dla " + connected + " z " + watched + " par."
        : "Brak par na liście obserwacji Poloq.",
      observations.at(-1)?.time ?? null, flowError),
    row("poloq-training", "research", "Trening historyczny Poloq", training?.state === "running", training?.state ?? "unavailable",
      training?.message ?? "Nie można odczytać biblioteki modeli.",
      latest(service.poloqTrainer?.state.models.at(-1)?.generatedAt), failed(training?.state) ? training.message : null),
    row("market-intelligence", "research", "Market Intelligence", intel?.enabled || service.intelligenceRefreshJob, intelState,
      intel?.enabled ? "Obserwacja wiadomości i rynku. Włączone źródła: " + sources.length + "."
        : service.intelligenceRefreshJob ? "Jednorazowy odczyt źródeł wiadomości." : "Obserwator wiadomości jest wstrzymany.",
      latest(...sources.map(source => source.lastAttempt), ...markets.map(([name]) => service.intelligenceMarketData[name]?.lastAt)), intelError)
  ];
}

function activitySnapshot(service, { manualDemo = true } = {}) {
  const scalp = service.scalp;
  const study = service.spotStudy;
  const demo = service.demoOrders;
  const rows = [
    paperRow(service.autoPaper, "spot", "Spot", service),
    paperRow(service.futuresPaper, "futures", "Futures", service),
    { ...row("paper-scalp", "paper", "Scalping Paper", scalp?.active, scalp?.active ? "running" : scalp ? "stopped" : "unavailable",
      scalp?.active ? (scalp.observationOnly ? "Obserwacja przepływu bez symulacji wejść."
        : "Symulacja " + (scalp.state.settings.market === "spot" ? "Spot" : "Futures") + " · "
          + scalp.state.settings.maxHoldMinutes + " min. Otwarte pozycje: " + scalp.positions.length + ".")
        : "Scalping Paper jest wstrzymany.", latest(scalp?.lastTick, scalp?.state.history[0]?.closedAt)),
      selection: ["scalp"], results: scalp ? cardResults(service.now(), scalp.state.history, scalp.positions,
        t => t.pnlUsdt, p => p.netPct == null ? null : p.netPct * p.notionalUsdt / 100,
        t => t.feesUsdt, t => t.fundingUsdt, t => t.closedAt) : null,
      canStop: Boolean(scalp?.active && !scalp.observationOnly) },
    row("paper-spot-comparison", "paper", "Porównanie Spot Paper", study.running, study.fault ? "error" : study.running
      ? study.market ? "running" : "waiting" : "stopped", study.running
      ? "Porównanie podstawowej symulacji i przerwy po stop-lossie." : "Porównanie jest wstrzymane.",
      latest(study.analysis?.time, study.market?.time), study.fault ? "Nie można odczytać zapisu porównania." : null),
    ...venueRows(service),
    ...monitoringRows(service)
  ];
  if (manualDemo) {
    const status = demo.operation.busy ? "checking" : demo.connection.status === "error" ? "error"
      : demo.hasActiveOrders() ? "waiting" : "idle";
    rows.push(row("demo-manual", "demo", "Ręczne zlecenia Spot Demo", demo.operation.busy || demo.hasActiveOrders(),
      status, demo.message, demo.lastSyncAt, status === "error" ? demo.connection.message : null));
  }
  for (const row of rows) {
    if (!row.results || row.id === "paper-scalp") continue;
    const [venue, market] = row.id.split("-");
    const environment = venue === "paper" ? (market === "spot" ? "paper-auto" : "paper-futures") : venue + "-trading";
    row.policy = service.poloqInsights?.policy(environment, market) ?? null;
    const decision = service.poloqInsights?.state.decisions.findLast(d => d.environment === environment && d.market === market);
    row.decision = decision ? { symbol: decision.symbol, strategy: decision.strategy, modelId: decision.modelId,
      source: decision.source, time: decision.time, reason: decision.orderReason ?? decision.reason } : null;
  }
  return { at: service.now(), rows };
}

module.exports = { activitySnapshot, venueResults };
