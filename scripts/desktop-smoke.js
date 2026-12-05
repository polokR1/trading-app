"use strict";

// A real Electron integration harness; production code has no smoke-only hooks.
if (!process.versions.electron) {
  const { spawn } = require("node:child_process");
  const fs = require("node:fs");
  const path = require("node:path");
  const root = path.join(__dirname, "..");
  fs.mkdirSync(path.join(root, ".runtime"), { recursive: true });
  const scratch = fs.mkdtempSync(path.join(root, ".runtime", "desktop-smoke-"));
  const history = process.argv.includes("--history");
  const environment = {
    ...process.env, POLOQP_SMOKE_DIRECTORY: scratch,
    POLOQP_SMOKE_MARKET_DATA: process.argv.includes("--market") ? "1" : "0",
    POLOQP_SMOKE_AUTO_DATA: process.argv.includes("--auto") ? "1" : "0",
    POLOQP_SMOKE_HISTORY_DATA: history ? "1" : "0"
  };
  delete environment.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [__filename], { env: environment, windowsHide: true, stdio: "inherit" });
  const timeout = setTimeout(() => child.kill(), history ? 120000 : 65000);
  child.on("error", error => { clearTimeout(timeout); console.error(error.message); process.exitCode = 1; });
  child.on("exit", code => {
    clearTimeout(timeout);
    // Keep the SQLite files in the ignored runtime directory for inspection.
    console.log("Desktop smoke evidence:", scratch);
    try {
      const report = JSON.parse(fs.readFileSync(path.join(scratch, "report.json"), "utf8"));
      console.log(report.message);
      process.exitCode = code === 0 && report.ok ? 0 : 1;
    } catch {
      console.error("FAIL: Electron stopped before completing the smoke checks.");
      process.exitCode = 1;
    }
  });
} else {
  const assert = require("node:assert/strict");
  const { app, BrowserWindow, dialog } = require("electron");
  const { once } = require("node:events");
  const { DesktopRuntime } = require("../desktop/runtime");
  const { DiagnosticLog } = require("../backend/diagnostic-log");
  const { pageURL, restrictWindow, windowOptions } = require("../desktop/security");
  const { productName } = require("../package.json");
  const fs = require("node:fs");
  const path = require("node:path");
  app.setName(productName);
  assert.equal(app.getPath("userData"), path.join(app.getPath("appData"), "PoloqP Trading AI"));
  app.setPath("userData", process.env.POLOQP_SMOKE_DIRECTORY);
  app.on("window-all-closed", () => {});
  let runtime;
  const rendererErrors = [];
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  function smokeRuntime() {
    const instance = new DesktopRuntime(process.env.POLOQP_SMOKE_DIRECTORY);
    const command = instance.client.command;
    instance.client.command = function (request) {
      switch (request.type) {
        case "connectionStatus":
        case "exchangeConnection":
          return Promise.resolve({ ok: true, snapshot: { configured: false, reading: false } });
        case "demoOrdersSnapshot":
          return Promise.resolve({ ok: true, snapshot: { connection: { configured: false, status: "idle" }, orders: [] } });
        case "manageConnection":
        case "refreshAccount":
        case "demoOrderConnection":
        case "demoPlaceOrder":
        case "demoCancelOrder":
        case "demoResolveUnknown":
        case "demoRefreshOrders":
        case "exchangeRefresh":
        case "exchangeClose":
          assert.fail("Private operation in public smoke fixture: " + request.type);
        case "exchangeStart":
          assert.equal(request.confirmed, false);
          break;
        case "scalpDemoStart":
          assert.fail("Demo scalp start must be intercepted by its own fixture");
          break;
      }
      return command.call(this, request);
    };
    return instance;
  }
  async function ready(client) {
    const until = Date.now() + 12000;
    while (client.status.state === "starting" && Date.now() < until) await wait(25);
    assert.equal(client.status.state, "ready", JSON.stringify(client.status));
  }
  async function page(window, source) {
    return window.webContents.executeJavaScript(source);
  }
  async function snapshot(window, environment = "paper") {
    const reply = await page(window, `window.poloqp.snapshot(${JSON.stringify(environment)})`);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.snapshot;
  }
  async function autoSnapshot(window) {
    const reply = await page(window, "window.poloqp.autoSnapshot()");
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.snapshot;
  }
  async function exchangeSnapshot(window, environment, market) {
    const result = await page(window, `window.poloqp.exchangeSnapshot(${JSON.stringify(environment)}, ${JSON.stringify(market)})`);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.snapshot;
  }
  async function subtab(window, section) {
    await page(window, `document.getElementById('section-tab-' + ${JSON.stringify(section)}).click()`);
    await until(window, `document.getElementById('section-tab-' + ${JSON.stringify(section)}).getAttribute('aria-pressed') === 'true'`, "subtab " + section);
  }
  async function visible(window, selector) {
    return page(window, `document.querySelector(${JSON.stringify(selector)})?.checkVisibility() === true`);
  }
  async function exerciseLauncher(window) {
    assert.equal(await page(window, "document.getElementById('workspace-dialog').open"), false);
    assert.equal(await visible(window, ".mode-tabs"), false);
    for (const id of ["home-models", "home-trained-models", "home-spot", "home-futures", "home-scalping", "home-activity"]) {
      assert.equal(await visible(window, "#" + id), true, id + " is available in the main menu");
    }
    await capture(window, "desktop-home-smoke.png");
    await until(window, "!document.getElementById('home-spot').disabled", "dashboard reads current automation");
    for (const [id, selector] of [
      ["home-models", "#paper-spot-model-strategy-panel"], ["home-trained-models", "#research-model-list"],
      ["home-spot", "#auto-start"], ["home-futures", "#futures-start"], ["home-scalping", "#research-scalp-paper-panel"],
      ["home-activity", "#research-activity-groups"]
    ]) {
      await page(window, `document.getElementById(${JSON.stringify(id)}).click()`);
      await until(window, "document.getElementById('workspace-dialog').open", id + " opens workspace");
      assert.equal(await page(window, "document.getElementById('workspace-dialog').open"), true);
      assert.equal(await visible(window, selector), true, id + " navigates to its workspace");
      if (id === "home-futures") {
        await page(window, "document.getElementById('workspace-live').click()");
        assert.equal(await page(window, "document.getElementById('exchange-market').value"), "futures");
        assert.equal(await page(window, "document.getElementById('exchange-environment').value"), "live-trading");
        assert.equal(await page(window, "document.getElementById('exchange-confirmation').open"), false);
        assert.equal((await exchangeSnapshot(window, "live-trading", "futures")).running, false);
      }
      if (id === "home-trained-models") {
        await until(window, "!document.getElementById('research-model-import').disabled", "model import control ready");
      }
      if (id === "home-scalping") {
        assert.equal(await visible(window, "#research-center"), false);
        assert.equal(await page(window, "document.getElementById('paper-auto-tab').getAttribute('aria-pressed')"), "true");
        assert.equal(await visible(window, "#research-scalp-demo-panel"), false);
      }
      if (id === "home-activity") {
        await until(window, "document.querySelectorAll('#research-activity-groups [data-activity-group]').length === 4", "grouped activity loaded");
        for (const name of ["paper-spot", "paper-futures", "paper-scalp", "demo-spot", "demo-futures", "live-spot", "live-futures", "poloq-observer", "poloq-training", "market-intelligence"]) {
          assert.ok(await visible(window, `[data-activity-id=${name}]`), name + " appears in activity");
        }
        await subtab(window, "decisions");
        assert.equal(await visible(window, "#research-decision-list"), true);
        await subtab(window, "monitor");
      }
      await page(window, "document.getElementById('workspace-close').click()");
      assert.equal(await page(window, "document.getElementById('workspace-dialog').open"), false);
    }
    assert.equal((await autoSnapshot(window)).running, false);
    assert.equal((await page(window, "window.poloqp.futuresAutoSnapshot()")).snapshot.running, false);
    assert.equal((await page(window, "window.poloqp.researchSnapshot()")).snapshot.scalp.active, false);
    await page(window, "document.getElementById('home-spot').click()");
    await until(window, "document.getElementById('workspace-dialog').open", "Spot launcher restored");
    await page(window, "document.getElementById('workspace-demo').click(); document.getElementById('workspace-close').click()");
    await page(window, "document.getElementById('home-details').click()");
    assert.equal(await visible(window, ".mode-tabs"), true);
  }
  async function exerciseHomeToggle(window) {
    const sample = (await page(window, "window.poloqp.activitySnapshot()")).snapshot;
    const stops = [], active = new Set(["paper-spot", "paper-futures", "live-futures", "paper-scalp", "demo-spot"]);
    const original = runtime.client.command;
    runtime.client.command = function (request) {
      if (request.type === "activitySnapshot") return Promise.resolve({ ok: true, snapshot: { at: Date.now(),
        rows: sample.rows.map(row => ({ ...row, active: active.has(row.id), canStop: active.has(row.id), scalping: row.id === "demo-spot" })) } });
      let stopped = null;
      if (request.type === "autoStop") stopped = "paper-spot";
      if (request.type === "futuresAutoStop") stopped = "paper-futures";
      if (request.type === "scalpConfigure" && request.options.enabled === false) stopped = "paper-scalp";
      if (request.type === "exchangeStop") stopped = request.environment.split("-")[0] + "-" + request.market;
      if (!stopped) return original.call(this, request);
      stops.push(stopped);
      active.delete(stopped);
      return Promise.resolve({ ok: true, snapshot: {} });
    };
    const click = id => page(window, `document.getElementById(${JSON.stringify(id)}).click()`);
    const action = (id, value) => until(window, `document.getElementById(${JSON.stringify(id)}).dataset.action === ${JSON.stringify(value)}`, id + " is " + value);
    try {
      await click("workspace-close");
      await action("home-spot", "stop");
      await click("home-spot");
      await action("home-spot", "start");
      assert.deepEqual(stops, ["paper-spot"], "regular Spot toggle does not stop Demo scalp");
      await click("home-futures");
      await until(window, "document.getElementById('home-stop-dialog').open", "two Futures modes require a choice");
      assert.deepEqual(await page(window, "[...document.querySelectorAll('#home-stop-choices button')].map(button => button.dataset.stopId)"), ["paper-futures", "live-futures"]);
      assert.deepEqual(stops, ["paper-spot"], "chooser does not act before user selection");
      await page(window, "document.querySelector('[data-stop-id=paper-futures]').click()");
      await until(window, "!document.getElementById('home-futures').disabled && !document.getElementById('home-stop-dialog').open", "Futures Paper paused");
      assert.equal(await page(window, "document.getElementById('home-futures').querySelector('span').textContent"), "Bybit Live Futures");
      await click("home-futures");
      await action("home-futures", "start");
      assert.deepEqual(stops, ["paper-spot", "paper-futures", "live-futures"]);
      await click("home-scalping");
      await until(window, "document.getElementById('home-stop-dialog').open", "two scalp modes require a choice");
      await page(window, "document.querySelector('[data-stop-id=paper-scalp]').click()");
      await until(window, "!document.getElementById('home-scalping').disabled && !document.getElementById('home-stop-dialog').open", "Paper scalp paused");
      await click("home-scalping");
      await action("home-scalping", "start");
      assert.deepEqual(stops, ["paper-spot", "paper-futures", "live-futures", "paper-scalp", "demo-spot"]);
    } finally { runtime.client.command = original; }
    await click("home-details");
  }
  async function exerciseResearchCenter(window) {
    await page(window, "document.getElementById('paper-tab').click()");
    await until(window, "!document.getElementById('settings-fields').disabled", "Paper loaded for navigation");
    await subtab(window, "positions");
    assert.equal(await visible(window, "#strategy-panel"), true);
    assert.equal(await visible(window, "#history-panel"), false);
    await page(window, "const draft = document.getElementById('size'); draft.value = '713'; draft.dispatchEvent(new Event('input'));");
    await subtab(window, "history");
    assert.equal(await visible(window, "#history-panel"), true);
    assert.equal(await visible(window, "#safety-panel"), true);
    await subtab(window, "positions");
    assert.equal(await page(window, "document.getElementById('size').value"), "713");
    assert.equal((await snapshot(window)).configs.spot.size, 1000);
    await page(window, "document.getElementById('discard').click()");
    await until(window, "document.getElementById('size').value === '1000'", "discard draft");
    for (const [tab, control, targets] of [
      ["paper-auto-tab", "#auto-stop", { overview: "#auto-daily-goal", market: "[aria-labelledby=auto-market-heading]", positions: "[aria-labelledby=auto-positions-heading]", history: "[aria-labelledby=auto-trades-heading]", compare: "[aria-labelledby=spot-study-heading]", strategies: "#paper-spot-model-strategy-panel", training: "[aria-labelledby=paper-spot-model-train-heading]", settings: "#paper-spot-model-form", journal: ".activity-panel" }],
      ["paper-futures-tab", "#futures-start", { overview: "#futures-auto-panel > .metrics", market: "[aria-labelledby=futures-market-heading]", positions: "[aria-labelledby=futures-positions-heading]", history: "[aria-labelledby=futures-trades-heading]", strategies: "#paper-futures-model-strategy-panel", training: "[aria-labelledby=paper-futures-model-train-heading]", settings: "#paper-futures-model-form", journal: ".activity-panel" }],
      ["exchange-auto-tab", "#exchange-stop", { overview: "[aria-labelledby=exchange-wallet-heading]", market: "[aria-labelledby=exchange-scanner-heading]", positions: "[aria-labelledby=exchange-position-heading]", history: "[aria-labelledby=exchange-orders-heading]", strategies: "#exchange-model-strategy-panel", training: "[aria-labelledby=exchange-model-train-heading]", settings: "#exchange-config-form", account: "[aria-labelledby=exchange-account-heading]", journal: ".activity-panel" }]
    ]) {
      await page(window, `document.getElementById(${JSON.stringify(tab)}).click()`);
      for (const [section, selector] of Object.entries(targets)) {
        await subtab(window, section);
        assert.equal(await visible(window, selector), true, tab + " / " + section);
        assert.equal(await visible(window, control), true, "controls stay visible across subtabs");
      }
      await subtab(window, "overview");
    }
    await page(window, "document.getElementById('paper-futures-tab').click()");
    await until(window, "!document.getElementById('futures-paper-leverage').disabled", "Paper leverage ready");
    assert.equal(await page(window, "document.getElementById('futures-paper-leverage').value"), "1");
    await page(window, `{
      const field = document.getElementById('futures-paper-leverage');
      field.value = '2'; field.dispatchEvent(new Event('change'));
      document.getElementById('futures-paper-leverage-save').click();
    }`);
    await until(window, "window.poloqp.futuresAutoSnapshot().then(r => r.snapshot?.leverage === 2)", "saved simulation leverage");
    await until(window, "document.getElementById('futures-paper-leverage-status').textContent.includes('2×')", "rendered simulation leverage");
    await page(window, `{
      const field = document.getElementById('futures-paper-leverage');
      field.value = '1'; field.dispatchEvent(new Event('change'));
      document.getElementById('futures-paper-leverage-save').click();
    }`);
    await until(window, "window.poloqp.futuresAutoSnapshot().then(r => r.snapshot?.leverage === 1)", "restored leverage");
    await page(window, "document.getElementById('research-center-tab').click()");
    await until(window, "document.getElementById('research-status').dataset.status === 'ready'", "research center loaded");
    assert.equal(await visible(window, "#research-center"), true);
    assert.equal(await visible(window, "#futures-auto-panel"), false);
    await page(window, `{
      const field = document.getElementById('research-fixed'); field.value='BTCUSDT, ETHUSDT, OUSDT'; field.dispatchEvent(new Event('input'));
      document.getElementById('research-monitor-form').requestSubmit();
    }`);
    await until(window, "window.poloqp.researchSnapshot().then(r => r.snapshot?.monitors.spot.fixed.includes('OUSDT'))", "fixed monitoring saved");
    await until(window, "document.getElementById('research-monitor-summary').textContent.includes('OUSDT')", "monitor rendering");
    await subtab(window, "models");
    assert.equal(await visible(window, "[data-research-section=models]"), true);
    await page(window, `{
      const mode=document.getElementById('research-model-mode'); mode.value='realtime'; mode.dispatchEvent(new Event('change'));
      document.getElementById('research-model-form').requestSubmit();
    }`);
    await until(window, "window.poloqp.researchSnapshot().then(r => r.snapshot?.monitors.spot.mode === 'realtime')", "Paper model selection saved");
    await subtab(window, "decisions");
    assert.equal(await visible(window, "#research-decision-list"), true);
    await subtab(window, "outcomes");
    assert.equal(await visible(window, "#research-outcome-list"), true);
    await subtab(window, "risk");
    await page(window, `document.getElementById('research-risk-form').requestSubmit()`);
    await until(window, "document.getElementById('research-risk-output').children.length >= 7", "Futures risk calculator output");
    const risk = await page(window, "window.poloqp.riskQuote({side:'long',notionalUsdt:100,leverage:2,entry:100,stop:99,take:102,feeBps:6,slippageBps:2,maintenanceMarginPct:.5})");
    assert.equal(risk.ok, true);
    assert.equal(risk.snapshot.marginUsdt, 50);
    await page(window, "document.getElementById('paper-auto-tab').click()");
    await subtab(window, "scalp");
    await until(window, "!document.getElementById('research-scalp-start').disabled", "Scalping Paper ready");
    await page(window, "document.getElementById('research-scalp-form').requestSubmit()");
    await until(window, "window.poloqp.researchSnapshot().then(r => r.snapshot?.scalp.active === true)", "Scalping Paper started");
    await page(window, "document.getElementById('research-center-tab').click()");
    await subtab(window, "activity");
    await until(window, "document.querySelector('[data-activity-group=paper] [data-activity-id=paper-scalp]')?.dataset.active === 'true'", "running Paper scalp displayed");
    await page(window, "document.getElementById('paper-auto-tab').click()");
    await subtab(window, "scalp");
    await until(window, "!document.getElementById('research-scalp-stop').disabled", "Scalping stop enabled");
    await page(window, "document.getElementById('research-scalp-stop').click()");
    await until(window, "window.poloqp.researchSnapshot().then(r => r.snapshot?.scalp.active === false)", "Scalping stopped");
    for (const venue of ["live-trading", "demo-trading"]) for (const market of ["spot", "futures"]) {
      const snapshot = await exchangeSnapshot(window, venue, market);
      assert.equal(snapshot.running, false);
      assert.equal(snapshot.poloqArmed, false);
    }
    await exerciseScalpDemo(window);
    await page(window, "document.getElementById('research-center-tab').click()");
    await subtab(window, "monitor");
    await capture(window, "desktop-research-smoke.png");
    await page(window, "document.getElementById('paper-tab').click()");
    assert.equal(await visible(window, "#research-center"), false);
    assert.equal(await visible(window, "#strategy-panel"), true, "previous subtab remembered");
  }
  async function exerciseMarketIntelligence(window) {
    const initial = await page(window, "window.poloqp.intelligenceSnapshot()");
    assert.equal(initial.ok, true, JSON.stringify(initial.error));
    assert.equal(initial.snapshot.config.enabled, false, "fresh storage does not collect automatically");
    await page(window, "document.getElementById('market-intelligence-tab').click()");
    await until(window, "!document.getElementById('intelligence-toggle').disabled", "Market Intelligence state");
    assert.equal(await visible(window, "#market-intelligence"), true);
    assert.equal(await visible(window, "#standard-dashboard"), false);
    assert.equal(await page(window, "document.getElementById('intelligence-refresh').disabled"), true);
    for (const section of ["intel-news", "intel-calendar", "intel-reactions", "intel-study", "intel-sources", "overview"]) {
      await subtab(window, section);
      assert.equal(await visible(window, `[data-intelligence-section=${section}]`), true);
    }
    await subtab(window, "intel-sources");
    await until(window, "document.querySelectorAll('#intelligence-source-options input').length > 0", "Public source configuration");
    await page(window, `{
      const field=document.getElementById('intelligence-symbols'); field.value='BTCUSDT, OUSDT'; field.dispatchEvent(new Event('input'));
      document.getElementById('intelligence-settings-form').requestSubmit();
    }`);
    await until(window, "window.poloqp.intelligenceSnapshot().then(r => r.snapshot?.config.symbols.includes('OUSDT'))", "Intelligence configuration persisted");
    const localStudy = await page(window, "window.poloqp.intelligenceStudy({days:30,horizonMinutes:15})");
    assert.equal(localStudy.ok, true);
    assert.ok(Array.isArray(localStudy.snapshot.groups));
    assert.equal((await page(window, "window.poloqp.intelligenceSnapshot()")).snapshot.config.enabled, false);

    // Deterministic UI input: real network sources are not required for desktop
    // smoke. Only public intelligence commands are intercepted; the storage
    // integration above is still exercised via the real utility process.
    const original = runtime.client.command;
    const calls = [];
    const now = Date.now(); let enabled = false, refreshes = 0;
    const hostileHeadline = "BTC test <img src=x onerror=alert(1)>";
    const events = [{ id: "news", kind: "news", source: "fed", title: hostileHeadline, url: "https://example.com/article", category: "Polityka monetarna", importance: "high", assets: ["BTCUSDT"], official: true, publishedAt: now - 60000, receivedAt: now - 30000 },
      { id: "calendar", kind: "scheduled", source: "bls", title: "Test CPI", category: "Inflacja", eventAt: now + 3600000, importance: "high", official: true }];
    const marketState = () => ({ config: { enabled, symbols: ["BTCUSDT", "OUSDT"], sources: { fed: true, bls: true } },
      refreshing: false, sources: [{ id: "fed", label: "FED", status: "ok", lastSuccess: now, nextPoll: now + 60000, detail: "Odczyt testowy", url: "https://example.com/feed" }, { id: "bls", label: "BLS", status: "error", detail: "Test niedostępności" }], events,
      reactions: [{ eventId: "news", market: "spot", symbol: "BTCUSDT", baselineAt: now - 60000, baseline: 100, returns: [{ minutes: 1, state: "measured", pct: 1.2, observedAt: now }, { minutes: 5, state: "pending" }, { minutes: 15, state: "missing" }] }],
      summary: { eventCount: 2, newsCount: 1, scheduledCount: 1, measuredCount: 1, pendingCount: 1, missingCount: 1, reactionCount: 1 }, marketData: { spot: { status: "ready", lastAt: now }, futures: { status: "unavailable" } }, disclaimer: "Obserwacje, nie zlecenia." });
    runtime.client.command = function (request) {
      if (!request.type.startsWith("intelligence")) return original.call(this, request);
      calls.push(request);
      if (request.type === "intelligenceConfigure") enabled = request.options?.enabled === true;
      else if (request.type === "intelligenceRefresh") refreshes++;
      else if (request.type === "intelligenceStudy") return Promise.resolve({ ok: true, snapshot: { ...request.options, since: now - 3600000, until: now, totalEvents: 1, totalMeasurements: 1,
        groups: [{ category: "Polityka monetarna", market: "spot", symbol: "BTCUSDT", count: 1, trainCount: 1, validationCount: 0, trainMeanPct: 1.2, status: "insufficient" }], disclaimer: "Test późniejszej próby." } });
      return Promise.resolve({ ok: true, snapshot: marketState() });
    };
    try {
      await subtab(window, "overview");
      await until(window, "document.getElementById('intelligence-news-count').textContent === '1'", "Rendered local intelligence state");
      assert.equal(refreshes, 0, "Opening intelligence never starts refresh automatically");
      await page(window, "document.getElementById('intelligence-toggle').click()");
      await until(window, "document.getElementById('intelligence-toggle').textContent === 'Wstrzymaj obserwacje'", "Intelligence opt-in");
      await page(window, "document.getElementById('intelligence-refresh').click()");
      await until(window, "document.getElementById('intelligence-feedback').textContent.includes('Zlecono odświeżanie')", "Manual public refresh");
      assert.equal(refreshes, 1);
      await subtab(window, "intel-news");
      assert.equal(await page(window, `document.getElementById('intelligence-news-list').textContent.includes(${JSON.stringify(hostileHeadline)})`), true);
      assert.equal(await page(window, "document.querySelectorAll('#intelligence-news-list img, #intelligence-news-list a').length"), 0, "Remote title and URL are inert text");
      await subtab(window, "intel-calendar");
      assert.equal(await page(window, "document.getElementById('intelligence-calendar-list').textContent.includes('Test CPI')"), true);
      await subtab(window, "intel-reactions");
      assert.equal(await page(window, "document.getElementById('intelligence-reaction-list').textContent.includes('Brak danych')"), true);
      assert.equal(await page(window, "document.getElementById('intelligence-reaction-list').textContent.includes('Oczekuje')"), true);
      await subtab(window, "intel-study");
      await page(window, "document.getElementById('intelligence-study-form').requestSubmit()");
      await until(window, "document.getElementById('intelligence-study-list').textContent.includes('Za mało próbek')", "Chronological study rendering");
      assert.deepEqual(calls.find(c => c.type === "intelligenceStudy").options, { days: 30, horizonMinutes: 15 });
      await subtab(window, "intel-sources");
      assert.equal(await page(window, "document.getElementById('intelligence-sources-list').textContent.includes('Błąd odczytu')"), true);
      await capture(window, "desktop-intelligence-smoke.png");
      await page(window, "document.getElementById('intelligence-toggle').click()");
      await until(window, "document.getElementById('intelligence-toggle').textContent === 'Włącz obserwacje'", "Intelligence stopped");
    } finally { runtime.client.command = original; }
    for (const venue of ["live-trading", "demo-trading"]) for (const market of ["spot", "futures"]) {
      const current = await exchangeSnapshot(window, venue, market);
      assert.equal(current.running, false); assert.equal(current.poloqArmed, false);
    }
    await page(window, "document.getElementById('paper-tab').click()");
    assert.equal(await visible(window, "#market-intelligence"), false);
    assert.equal(await visible(window, "#strategy-panel"), true);
  }
  async function exerciseScalpDemo(window) {
    const original = runtime.client.command;
    const commands = [];
    let mode = "stopped", key = false;
    const config = { orderLimit: 50, exposureLimit: 75, dailyLossLimit: 5, stopLossPct: 0.35, slippageBps: 10 };
    const position = { symbol: "BTCUSDT", side: "long", qty: 0.001, openedAt: Date.now(), entryPrice: 40_000 };
    function view(market = "spot") {
      const active = mode === "running" || mode === "protecting";
      return { environment: "demo-trading", market, config, running: mode === "running", protecting: mode === "protecting",
        status: mode, scalpDemo: active, scalpMinutes: active ? 5 : null, position: active ? position : null, orders: [],
        lastScan: active ? { time: Date.now(), checked: 1, reviewed: [{ symbol: "BTCUSDT", eligible: true, side: "long", reason: "Fixture" }] } : null };
    }
    runtime.client.command = function (request) {
      if (request.type === "scalpDemoStart") {
        assert.equal(request.confirmed, true);
        assert.equal(request.market, "spot");
        assert.notEqual(request.environment, "live-trading");
        commands.push(request);
        mode = "running";
        return Promise.resolve({ ok: true, snapshot: view(request.market) });
      }
      if (request.environment === "demo-trading") {
        switch (request.type) {
          case "exchangeSnapshot": return Promise.resolve({ ok: true, snapshot: view(request.market) });
          case "exchangeConnection":
            if (request.action === "save") key = true;
            return Promise.resolve({ ok: true, snapshot: { configured: key, saved: key } });
          case "exchangeStop":
            commands.push(request);
            mode = "protecting";
            return Promise.resolve({ ok: true, snapshot: view(request.market) });
          case "exchangeClose":
            assert.equal(request.confirmed, true);
            commands.push(request);
            mode = "stopped";
            return Promise.resolve({ ok: true, snapshot: view(request.market) });
        }
      }
      return original.call(this, request);
    };
    const click = id => page(window, `document.getElementById(${JSON.stringify(id)}).click()`);
    const change = (id, value) => page(window, `{
      const el = document.getElementById(${JSON.stringify(id)});
      el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('change'));
    }`);
    try {
      await click("bybit-demo-tab");
      await subtab(window, "scalp");
      await until(window, "document.getElementById('scalp-demo-key').textContent.includes('Dodaj klucz')", "Demo scalp displays a missing key");
      assert.equal(await visible(window, "#research-scalp-demo-panel"), true);
      assert.equal(await visible(window, "#research-scalp-paper-panel"), false);
      assert.equal(await page(window, "document.getElementById('scalp-demo-start').disabled"), true);
      await click("scalp-demo-key-save");
      await until(window, "!document.getElementById('scalp-demo-start').disabled", "Demo scalp ready for review");
      await change("scalp-demo-horizon", "5");
      await click("scalp-demo-start");
      assert.equal(await page(window, "document.getElementById('scalp-demo-confirmation').open"), true);
      assert.equal(commands.length, 0, "opening confirmation cannot place a Demo order");
      await click("scalp-demo-confirm-cancel");
      assert.equal(commands.length, 0, "cancelling confirmation cannot start Demo");
      await click("scalp-demo-start");
      await click("scalp-demo-confirm-accept");
      await until(window, "!document.getElementById('scalp-demo-stop').disabled", "Demo scalp running from mock only");
      assert.equal(commands.length, 1);
      assert.equal(commands[0].horizonMinutes, 5);
      assert.equal(await page(window, "document.getElementById('scalp-demo-status').textContent.includes('5 min')"), true);
      await click("scalp-demo-stop");
      await until(window, "document.getElementById('scalp-demo-stop').disabled && !document.getElementById('scalp-demo-close').disabled", "Demo scalp protects after pausing");
      await click("scalp-demo-close");
      assert.equal(commands.length, 2, "opening close confirmation cannot submit the close");
      await click("scalp-demo-confirm-accept");
      await until(window, "document.getElementById('scalp-demo-position').textContent.includes('Brak otwartej pozycji')", "Demo close displayed from mock only");
      assert.deepEqual(commands.map(request => request.type), ["scalpDemoStart", "exchangeStop", "exchangeClose"]);
      assert.equal((await exchangeSnapshot(window, "live-trading", "spot")).running, false);
    } finally {
      await subtab(window, "overview");
      runtime.client.command = original;
    }
  }
  async function exerciseExchangePanel(window, markKeyPresent) {
    await page(window, "document.getElementById('exchange-auto-tab').click()");
    await subtab(window, "settings");
    await until(window, "!document.getElementById('exchange-config-fields').disabled", "Bybit settings ready");
    assert.equal(await page(window, "document.getElementById('exchange-environment').value"), "demo-trading");
    assert.equal((await exchangeSnapshot(window, "demo-trading", "spot")).running, false);
    await page(window, `{
      const environment = document.getElementById('exchange-environment');
      environment.value = 'live-trading';
      environment.dispatchEvent(new Event('change'));
      const market = document.getElementById('exchange-market');
      market.value = 'futures';
      market.dispatchEvent(new Event('change'));
    }`);
    await until(window, "!document.getElementById('exchange-config-fields').disabled", "Live Futures settings ready");
    assert.equal(await page(window, "document.getElementById('exchange-live-notice').hidden"), false);
    const fields = { "order-limit": "30", "exposure-limit": "35", "daily-loss-limit": "0.5",
      slippage: "15", "stop-loss": "2", "trail-activation": "4", "trail-distance": "1", "max-hold": "135" };
    await page(window, `{
      for (const [key, value] of Object.entries(${JSON.stringify(fields)})) {
        const field = document.getElementById('exchange-' + key);
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      document.getElementById('exchange-risk-check').click();
    }`);
    await until(window, "!document.getElementById('exchange-risk-advice').hidden", "Live Futures risk advice shown");
    assert.match(await page(window, "document.getElementById('exchange-risk-limit').textContent"), /18[,.]51/);
    assert.equal(await page(window, "document.getElementById('exchange-risk-table').tBodies[0].rows.length"), 3);
    assert.equal((await exchangeSnapshot(window, "live-trading", "futures")).config, null);
    await page(window, "document.getElementById('exchange-risk-apply').click()");
    assert.equal(await page(window, "document.getElementById('exchange-order-limit').valueAsNumber"), 18.51);
    assert.equal((await exchangeSnapshot(window, "live-trading", "futures")).config, null);
    await page(window, `{
      for (const [id, value] of [['order-limit','30'], ['daily-loss-limit','2']]) {
        const field = document.getElementById('exchange-' + id);
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }
      document.getElementById('exchange-config-form').requestSubmit();
    }`);
    await until(window, "window.poloqp.exchangeSnapshot('live-trading','futures').then(r => r.snapshot?.config?.maxHoldMinutes === 135)",
      "saved Live Futures durations");
    await until(window, "document.getElementById('exchange-model-batch')?.matches(':enabled')", "Live Futures scanner settings ready");
    await page(window, `{
      const batch = document.getElementById('exchange-model-batch');
      batch.value = '13';
      batch.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('exchange-model-form').requestSubmit();
    }`);
    await until(window, "window.poloqp.modelSettings('live-trading','futures').then(r => r.snapshot?.settings.analysisSize === 13)",
      "Live Futures scanner settings saved");
    const demoScanner = (await page(window, "window.poloqp.modelSettings('demo-trading','futures')")).snapshot;
    assert.equal(demoScanner.settings.analysisSize, 8);
    assert.equal(await page(window, "document.getElementById('exchange-start').disabled"), true);
    await until(window, "document.getElementById('exchange-start-note')?.textContent.includes('Dodaj klucz handlowy Live')", "missing trading key explained");
    markKeyPresent();
    await page(window, `{
      const field = document.getElementById('exchange-environment');
      for (const value of ['demo-trading', 'live-trading']) {
        field.value = value;
        field.dispatchEvent(new Event('change'));
      }
    }`);
    await until(window, "!document.getElementById('exchange-start').disabled", "saved limits and trading key enable review");
    const live = await exchangeSnapshot(window, "live-trading", "futures");
    assert.equal(live.config.orderLimit, 30);
    assert.equal(live.config.dailyLossLimit, 2);
    assert.equal(live.config.trailActivationPct, 4);
    assert.equal(live.config.trailDistancePct, 1);
    assert.equal(live.config.maxHoldMinutes, 135);
    assert.equal((await exchangeSnapshot(window, "demo-trading", "futures")).config, null);
    assert.equal((await exchangeSnapshot(window, "live-trading", "spot")).config, null);
    await page(window, "document.getElementById('exchange-start').click()");
    await until(window, "document.getElementById('exchange-confirmation').open", "Live confirmation shown");
    assert.match(await page(window, "document.getElementById('exchange-confirm-order').textContent"), /30/);
    assert.match(await page(window, "document.getElementById('exchange-confirm-hold').textContent"), /135/);
    await page(window, "document.getElementById('exchange-confirm-back').click()");
    assert.equal((await exchangeSnapshot(window, "live-trading", "futures")).running, false);
    const blocked = await page(window, "window.poloqp.exchangeStart('live-trading', 'futures', false)");
    assert.equal(blocked.error.code, "VALIDATION_ERROR");
    const saved = await page(window, "window.poloqp.saveStrategySelection('live-trading','futures',['poloq'])");
    assert.equal(saved.ok, true);
    await until(window, "window.poloqp.exchangeSnapshot('live-trading','futures').then(r => r.snapshot?.poloqSelected === true)",
      "Poloq selected for Live Futures");
    await until(window, "!document.getElementById('exchange-poloq-session').hidden && !document.getElementById('exchange-start').disabled",
      "Live confirmation refreshed with saved strategy");
    await page(window, "document.getElementById('exchange-start').click()");
    await until(window, "document.getElementById('exchange-confirmation').open && !document.getElementById('exchange-confirm-poloq').hidden",
      "Poloq confirmation shown");
    assert.equal(await page(window, "document.getElementById('exchange-confirm-accept').disabled"), true);
    await page(window, "document.getElementById('exchange-confirm-poloq-accept').click()");
    assert.equal(await page(window, "document.getElementById('exchange-confirm-accept').disabled"), false);
    await page(window, "document.getElementById('exchange-confirm-back').click()");
    assert.equal((await exchangeSnapshot(window, "live-trading", "futures")).poloqArmed, false);
    await page(window, "document.getElementById('exchange-start').click()");
    await until(window, "document.getElementById('exchange-confirmation').open", "new Poloq confirmation shown");
    assert.equal(await page(window, "document.getElementById('exchange-confirm-poloq-accept').checked"), false);
    await page(window, "document.getElementById('exchange-confirm-back').click()");
    await capture(window, "desktop-exchange-live-smoke.png");
  }
  async function exerciseExchangeWallet(window, reads) {
    await subtab(window, "overview");
    await until(window, "document.getElementById('exchange-wallet-refresh')?.matches(':enabled')", "Live wallet preview ready");
    await page(window, "document.getElementById('exchange-wallet-refresh').click()");
    await until(window, "document.getElementById('exchange-wallet-usdt')?.textContent === '12,34 USDT'", "Live USDT balance");
    assert.equal(await page(window, "document.getElementById('exchange-wallet-equity').textContent"), "56,78 USD");
    assert.equal((await exchangeSnapshot(window, "live-trading", "futures")).running, false);
    await page(window, `{
      const environment = document.getElementById('exchange-environment');
      environment.value = 'demo-trading';
      environment.dispatchEvent(new Event('change'));
    }`);
    assert.equal(await page(window, "document.getElementById('exchange-wallet-usdt').textContent"), "—");
    await page(window, "document.getElementById('exchange-wallet-refresh').click()");
    await until(window, "document.getElementById('exchange-wallet-usdt')?.textContent === '987,65 USDT'", "Demo USDT balance");
    assert.equal(await page(window, "document.getElementById('exchange-wallet-equity').textContent"), "—");
    assert.deepEqual(reads, ["live", "bybit-demo"]);
    await page(window, "document.getElementById('live-tab').click()");
    await until(window, "document.getElementById('account-summary-usdt')?.textContent === '12,34 USDT'", "USDT balance on main Live tab");
  }
  async function exerciseModelSettings(window) {
    const log = new DiagnosticLog(path.join(process.env.POLOQP_SMOKE_DIRECTORY, "logs"));
    log.record("scan-error", { environment: "paper-auto", errorCode: "BYBIT_RATE_LIMITED" });
    log.close();
    for (const [tab, prefix, environment, market, hold, batch] of [
      ["paper-auto-tab", "paper-spot-model", "paper-auto", "spot", 90, 20],
      ["paper-futures-tab", "paper-futures-model", "paper-futures", "futures", 120, 6]
    ]) {
      await page(window, `document.getElementById(${JSON.stringify(tab)}).click()`);
      await subtab(window, "settings");
      await until(window, `document.getElementById('${prefix}-hold')?.matches(':enabled')`, "settings ready in " + tab);
      await page(window, `{
        for (const [id, value] of [['${prefix}-hold', '${hold}'], ['${prefix}-batch', '${batch}']]) {
          const field = document.getElementById(id);
          field.value = value;
          field.dispatchEvent(new Event('input', { bubbles: true }));
        }
        document.getElementById('${prefix}-form').requestSubmit();
      }`);
      await until(window, `window.poloqp.modelSettings('${environment}', '${market}').then(r =>
        r.snapshot?.settings.maxHoldMinutes === ${hold} && r.snapshot?.settings.analysisSize === ${batch})`, "local settings saved");
    }
    await page(window, "document.getElementById('paper-auto-tab').click()");
    await subtab(window, "settings");
    await until(window, "document.getElementById('paper-spot-model-suggest')?.matches(':enabled')", "proposal available on Spot page");
    await page(window, `{
      const hold = document.getElementById('paper-spot-model-hold');
      hold.value = '105';
      hold.dispatchEvent(new Event('input', { bubbles: true }));
    }`);
    await page(window, "document.getElementById('paper-spot-model-suggest').click()");
    await until(window, "document.getElementById('paper-spot-model-preview')?.matches(':enabled')", "proposal can be previewed");
    await page(window, "document.getElementById('paper-spot-model-preview').click()");
    await until(window, "document.getElementById('paper-spot-model-batch').value === '8'", "proposal updated the draft");
    const spot = (await page(window, "window.poloqp.modelSettings('paper-auto','spot')")).snapshot;
    assert.equal(spot.settings.analysisSize, 20, "a draft never applies a proposal");
    assert.equal(spot.settings.maxHoldMinutes, 90);
    assert.equal(await page(window, "document.getElementById('paper-spot-model-hold').value"), "105");
    assert.equal(spot.rules.forecastMinutes, 60);
    await page(window, "document.getElementById('paper-spot-model-form').requestSubmit()");
    await until(window, "window.poloqp.modelSettings('paper-auto','spot').then(r => r.snapshot?.settings.analysisSize === 8)", "proposal saved by user action");
    const futures = (await page(window, "window.poloqp.modelSettings('paper-futures','futures')")).snapshot;
    assert.equal(futures.settings.analysisSize, 6);
    assert.equal(futures.settings.maxHoldMinutes, 120);
    await page(window, "document.getElementById('open-settings').click()");
    assert.equal(await page(window, "document.getElementById('application-settings').contains(document.getElementById('paper-spot-model-batch'))"), false);
    await page(window, "document.getElementById('close-settings').click()");
  }
  async function exercisePoloqTraining(window) {
    const spot = (await page(window, "window.poloqp.poloqTrainStatus()")).snapshot;
    assert.equal(spot.state, "idle");
    assert.deepEqual(spot.models, []);
    const invalid = await page(window, "window.poloqp.poloqTrainStart({ days: 2 })");
    assert.equal(invalid.error.code, "VALIDATION_ERROR");
    const prefix = "paper-futures-model-train-";
    await page(window, "document.getElementById('paper-futures-tab').click()");
    await subtab(window, "training");
    await until(window, `document.getElementById('${prefix}start')?.matches(':enabled')`, "training controls ready");
    for (const mode of ["paper-spot-model", "paper-futures-model", "exchange-model"]) {
      const accepts = await page(window, `(() => {
        const input = document.getElementById('${mode}-train-symbol');
        const saved = input.value;
        input.value = 'OUSDT';
        const short = input.checkValidity();
        input.value = 'A'.repeat(32) + 'USDT';
        const longest = input.checkValidity();
        input.value = 'USDT';
        const invalid = !input.checkValidity();
        input.value = 'OUSDT, ETHUSDT, BTCUSDT';
        const many = input.checkValidity();
        input.value = saved;
        return short && longest && invalid && many;
      })()`);
      assert.equal(accepts, true, mode + " accepts Bybit USDT symbol bounds");
    }
    for (const [field, values] of [["days", ["1", "3", "7", "30"]], ["horizon", ["1", "3", "5", "15", "30", "60"]]]) {
      assert.deepEqual(await page(window, `[...document.getElementById('${prefix}${field}').options].map(option => option.value)`), values);
    }
    if (process.env.POLOQP_SMOKE_HISTORY_DATA !== "1") return null;

    const archiveSymbol = process.env.POLOQP_SMOKE_HISTORY_SYMBOL || "LTCUSDT";
    const archiveDays = Number(process.env.POLOQP_SMOKE_HISTORY_DAYS || "1");
    const archiveEnd = process.env.POLOQP_SMOKE_HISTORY_END_DATE || null;

    await page(window, `{
      document.getElementById('${prefix}symbol').value = ${JSON.stringify(archiveSymbol)};
      document.getElementById('${prefix}days').value = ${JSON.stringify(String(archiveDays))};
      if (${JSON.stringify(archiveEnd)} !== null) document.getElementById('${prefix}end').value = ${JSON.stringify(archiveEnd)};
      document.getElementById('${prefix}horizon').value = '15';
      document.getElementById('${prefix}start').click();
    }`);
    await until(window, "window.poloqp.poloqTrainStatus().then(r => ['complete', 'error'].includes(r.snapshot?.state))",
      "Futures archive processed", 70000);
    const result = (await page(window, "window.poloqp.poloqTrainStatus()")).snapshot;
    assert.equal(result.state, "complete", result.message);
    const model = result.models.find(row => row.market === "futures" && row.symbol === archiveSymbol && row.days === archiveDays);
    assert.ok(model?.historicalTrades > 0);
    assert.ok(model.totalSamples > 0);
    if (archiveDays === 1) assert.equal(model.validatedGroups, 0);
    await page(window, `document.getElementById('${prefix}refresh').click()`);
    await until(window, `document.getElementById('${prefix}results').tBodies[0].rows.length > 0`, "historical report rendered");
    await page(window, `{
      const field = document.getElementById('${prefix}view');
      field.value = 'week-hour';
      field.dispatchEvent(new Event('change'));
    }`);
    assert.equal(await page(window, `document.getElementById('${prefix}weekday').disabled`), false);
    assert.ok(await page(window, `document.getElementById('${prefix}results').tBodies[0].rows.length`) > 0);
    return { market: model.market, symbol: model.symbol, endDate: model.endDate,
      trades: model.historicalTrades, samples: model.totalSamples };
  }
  async function exerciseModelTransfer(window) {
    const { buildModel, validateOptions, FIVE_MIN_MS } = require("../backend/poloq-history");
    const { encodeModel, decodeModel } = require("../backend/poloq-model-transfer");
    const now = Date.now(), endDate = new Date(Math.floor(now / 86400000) * 86400000 - 86400000).toISOString().slice(0, 10);
    const checked = validateOptions({ market: "spot", symbol: "SMOKETESTUSDT", days: 7, endDate,
      horizonMinutes: 15, costPct: .05 }, now);
    const buckets = new Map();
    for (let time = checked.start, index = 0; time < checked.endExclusive; time += FIVE_MIN_MS, index++) {
      buckets.set(time, { time, flowTrades: 50, flowBuyUsdt: 85_000, flowSellUsdt: 15_000,
        lastAt: time + FIVE_MIN_MS - 1, lastPrice: 100 * Math.exp(index / 1000) });
    }
    const model = { ...buildModel(checked, buckets, now), historicalTrades: 500000 };
    const bundle = encodeModel(model, now);
    const sourceFile = path.join(process.env.POLOQP_SMOKE_DIRECTORY, "fixture-import.poloq.json");
    const savedFile = path.join(process.env.POLOQP_SMOKE_DIRECTORY, "fixture-export.poloq.json");
    fs.writeFileSync(sourceFile, JSON.stringify(bundle), "utf8");
    const open = dialog.showOpenDialog, save = dialog.showSaveDialog;
    try {
      dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
      await page(window, "document.getElementById('workspace-close').click(); document.getElementById('home-trained-models').click()");
      await until(window, "!document.getElementById('research-model-import').disabled", "import ready");
      await page(window, "document.getElementById('research-model-import').click()");
      await until(window, "document.getElementById('research-model-transfer-status').textContent.includes('Anulowano')", "native cancel displayed");
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [sourceFile] });
      await page(window, "document.getElementById('research-model-import').click()");
      await until(window, "window.poloqp.poloqTrainStatus().then(r => r.snapshot.models.some(m=>m.symbol==='SMOKETESTUSDT' && m.origin==='imported'))", "native import stored");
      await until(window, "document.querySelector('#research-model-list [data-model-export-id]')?.matches(':enabled')", "model file export button enabled");
      assert.ok(await page(window, "document.getElementById('research-model-list').textContent.includes('Importowany')"));
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: savedFile });
      await page(window, "document.querySelector('#research-model-list [data-model-export-id]').click()");
      await until(window, "document.getElementById('research-model-transfer-status').textContent.includes('Plik modelu zapisano')", "native export displayed");
      assert.deepEqual(decodeModel(JSON.parse(fs.readFileSync(savedFile, "utf8")), Date.now()), bundle.model);
    } finally { dialog.showOpenDialog = open; dialog.showSaveDialog = save; }
  }
  async function until(window, condition, label, timeout = 4000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await page(window, condition)) return;
      await wait(25);
    }
    assert.fail("UI condition timed out: " + label);
  }
  async function capture(window, filename) {
    // Hidden windows can retain their previous painted frame despite current DOM.
    // Request two compositor frames only while capturing, then restore scheduling.
    window.webContents.setBackgroundThrottling(false);
    await page(window, `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
    const picture = await window.webContents.capturePage(undefined, { stayHidden: true });
    fs.writeFileSync(path.join(__dirname, "..", ".runtime", filename), picture.toPNG());
    window.webContents.setBackgroundThrottling(true);
  }
  async function exerciseMarkets(window) {
    await page(window, `document.getElementById('paper-market-tab').click()`);
    await subtab(window, "positions");
    await until(window, `!document.getElementById('step').disabled && document.getElementById('paper-market-tab').getAttribute('aria-pressed')==='true'`, "market Paper ready");
    const evidence = {};
    for (const market of ["spot", "futures"]) {
      await page(window, `{
        const field = document.getElementById('market');
        field.value = ${JSON.stringify(market)};
        field.dispatchEvent(new Event('change'));
      }`);
      await until(window, `!document.getElementById('step').disabled`, `${market} quote action enabled`);
      await page(window, `document.getElementById('step').click()`);
      await until(window, `document.getElementById('quote-status').dataset.status === 'fresh'`, `${market} actual Bybit quote`, 12000);
      const marketView = await snapshot(window, "paper-market");
      const ticker = marketView.quotes[market];
      assert.ok(ticker.price > 0 && ticker.bid > 0 && ticker.ask >= ticker.bid);
      assert.equal(marketView.accounts[market].price, ticker.price);
      assert.ok(Date.now() - ticker.time < 15000);
      const buy = market === "spot";
      const click = buy ? "long" : "short";
      await page(window, `document.getElementById(${JSON.stringify(click)}).click()`);
      await until(window, `!document.getElementById('close').disabled`, `${market} simulated position opened`);
      assert.equal((await snapshot(window, "paper-market")).accounts[market].position.entry, buy ? ticker.ask : ticker.bid);
      await page(window, `document.getElementById('close').click()`);
      await until(window, `!document.getElementById('history').hidden && document.getElementById('history').tBodies[0].rows.length===1`, `${market} simulated position closed`);
      const trade = (await snapshot(window, "paper-market")).accounts[market].trades[0];
      assert.equal(trade.exit, buy ? ticker.bid : ticker.ask);
      assert.ok(trade.fees > 0 && trade.pnl < 0);
      evidence[market] = { ...ticker, trade: { entry: trade.entry, exit: trade.exit, fees: trade.fees, pnl: trade.pnl } };
    }
    assert.equal((await snapshot(window)).accounts.spot.trades.length, 0);
    await capture(window, "desktop-market-smoke.png");
    await page(window, `document.getElementById('paper-tab').click()`);
    await until(window, `document.getElementById('paper-tab').getAttribute('aria-pressed') === 'true'`, "synthetic Paper selected");
    return evidence;
  }
  async function exerciseAuto(window, online) {
    await page(window, "document.getElementById('paper-auto-tab').click()");
    await subtab(window, "compare");
    await until(window, "!document.getElementById('auto-panel').hidden && !document.getElementById('auto-start').disabled", "Auto Paper loaded");
    const initial = await autoSnapshot(window);
    assert.equal(initial.environment, "paper-auto");
    assert.equal(initial.cash, 10_000);
    assert.equal(initial.running, false);
    await until(window, "!document.getElementById('spot-study-start').disabled", "Spot Paper comparison available");
    const study = await page(window, "window.poloqp.spotStudySnapshot()");
    assert.equal(study.ok, true);
    assert.equal(study.snapshot.running, false);
    assert.equal(study.snapshot.cooldownMinutes, 240);
    assert.equal(await page(window, "document.getElementById('spot-study-stop').disabled"), true);
    await page(window, "const autoRisk = document.getElementById('auto-risk'); autoRisk.value = 'high'; autoRisk.dispatchEvent(new Event('change'));");
    await until(window, "document.getElementById('auto-risk').value === 'high' && !document.getElementById('auto-start').disabled", "Auto Paper risk changed");
    assert.equal((await autoSnapshot(window)).risk, "high");
    let evidence = null;
    if (online) {
      await page(window, "document.getElementById('auto-start').click()");
      await until(window, "document.getElementById('auto-status').dataset.status === 'running'", "real Bybit prices, candles and announcements", 24000);
      const active = await autoSnapshot(window);
      assert.ok(active.running);
      assert.ok(active.market.total > 20 && active.market.eligible > 0 && active.market.analyzed > 0);
      assert.ok(Date.now() - active.market.time < 15000);
      assert.ok(active.market.newsTime && active.news.length > 0);
      assert.ok(active.candidates.some(item => Number.isFinite(item.netPct)));
      evidence = {
        market: active.market, headlines: active.news.length, candidates: active.candidates,
        positions: active.positions, trades: active.trades
      };
      await subtab(window, "market");
      await capture(window, "desktop-auto-smoke.png");
      window.close();
      assert.equal(window.isVisible(), false);
      const deadline = Date.now() + 16000;
      do {
        const next = await runtime.client.command({ type: "autoSnapshot", environment: "paper-auto" });
        assert.equal(next.ok, true);
        if (next.snapshot.market.time > active.market.time) evidence.backgroundQuote = next.snapshot.market.time;
        if (!evidence.backgroundQuote) await wait(150);
      } while (!evidence.backgroundQuote && Date.now() < deadline);
      assert.ok(evidence.backgroundQuote, "Auto Paper refreshes public quotes with the dashboard hidden");
      runtime.tray.emit("double-click");
      await until(window, "!document.getElementById('auto-stop').disabled", "Auto Paper controls restored");
      await page(window, "document.getElementById('auto-stop').click()");
      await until(window, "document.getElementById('auto-status').dataset.status === 'stopped'", "Auto Paper paused");
      const paused = await autoSnapshot(window);
      assert.equal(paused.running, false);
      assert.equal(paused.market.time, null);
    }
    await page(window, "document.getElementById('paper-tab').click()");
    await until(window, "document.getElementById('auto-panel').hidden", "Returned to legacy Paper");
    return evidence;
  }
  app.whenReady().then(async () => {
    runtime = smokeRuntime();
    const tray = runtime.createTray(() => {});
    assert.equal(tray.isDestroyed(), false);
    const window = runtime.createWindow();
    window.webContents.on("console-message", details => {
      if (details.level === "error" && rendererErrors.length < 20) {
        rendererErrors.push(`${details.sourceId}:${details.lineNumber} ${details.message}`);
      }
    });
    if (window.webContents.isLoading()) await once(window.webContents, "did-finish-load");
    await ready(runtime.client);
    assert.equal(await page(window, "document.title"), "PoloqP Trading AI · Windows");
    const isolation = await page(window, `({
      require: typeof require, process: typeof process, Buffer: typeof Buffer,
      methods: Object.keys(window.poloqp).sort(), frozen: Object.isFrozen(window.poloqp)
    })`);
    assert.equal(isolation.require, "undefined");
    assert.equal(isolation.process, "undefined");
    assert.equal(isolation.Buffer, "undefined");
    assert.equal(isolation.frozen, true);
    assert.deepEqual(isolation.methods, ["activitySnapshot", "appSettings", "arm", "autoConfigure", "autoSnapshot", "autoStart", "autoStop",
      "close", "configure", "connectionStatus", "demoCancelOrder", "demoOrderConnection", "demoOrdersSnapshot",
      "demoPlaceOrder", "demoRefreshOrders", "demoResolveUnknown", "diagnosticsStatus", "exchangeClose", "exchangeConfigure",
      "exchangeConnection", "exchangeRefresh", "exchangeRiskAdvice", "exchangeSnapshot", "exchangeStart", "exchangeStop", "futuresAutoConfigure", "futuresAutoNewRiskSession", "futuresAutoSnapshot",
      "futuresAutoStart", "futuresAutoStop", "kill", "manageConnection", "marketHistory", "modelSettings", "onStatus", "open", "openDiagnosticLogs",
      "refreshAccount", "refreshDemo", "run", "saveAppSettings", "saveModelSettings", "saveStrategySelection", "snapshot", "spotStudySnapshot", "spotStudyStart", "spotStudyStop",
      "status", "step", "strategySnapshot", "poloqTrainStatus", "poloqTrainStart", "poloqTrainCancel", "poloqModelSaveFile", "poloqModelLoadFile", "suggestModelSettings",
      "researchSnapshot", "researchConfigure", "riskQuote", "riskInstrument", "scalpConfigure", "scalpDemoStart", "futuresPaperLeverage",
      "intelligenceSnapshot", "intelligenceConfigure", "intelligenceRefresh", "intelligenceStudy"].sort());
    assert.equal(window.webContents.getLastWebPreferences().sandbox, true);
    assert.equal(window.webContents.getLastWebPreferences().contextIsolation, true);
    assert.equal(await page(window, `fetch('https://example.com/').then(() => false, () => true)`), true);
    assert.equal(await page(window, `fetch('../package.json').then(() => false, () => true)`), true);
    assert.equal(await page(window, `window.open('https://example.com/') === null`), true);
    const starting = await snapshot(window);
    assert.equal(starting.environment, "paper");
    assert.equal(starting.running.spot, false);
    await exerciseLauncher(window);
    await exerciseHomeToggle(window);
    await page(window, "document.getElementById('paper-tab').click()");
    await until(window, `!document.getElementById('settings-fields').disabled`, "Paper loaded");
    window.setSize(1280, 1100);
    await capture(window, "desktop-smoke.png");
    await exerciseResearchCenter(window);
    await exerciseMarketIntelligence(window);
    const unusedMarket = await snapshot(window, "paper-market");
    assert.equal(unusedMarket.accounts.spot, null);
    assert.equal(unusedMarket.feed.spot.status, "idle");
    const marketEvidence = process.env.POLOQP_SMOKE_MARKET_DATA === "1" ? await exerciseMarkets(window) : null;
    const autoEvidence = await exerciseAuto(window, process.env.POLOQP_SMOKE_AUTO_DATA === "1");
    // The strategy panel is available over the same isolated IPC and does not
    // change the state or credentials of a different environment.
    const initialStrategies = await page(window, "window.poloqp.strategySnapshot('paper-auto','spot')");
    assert.equal(initialStrategies.ok, true);
    assert.deepEqual(initialStrategies.snapshot.selection, ["model"]);
    const configuredStrategies = await page(window,
      "window.poloqp.saveStrategySelection('paper-auto','spot',['trend','breakout'])");
    assert.equal(configuredStrategies.ok, true);
    assert.deepEqual(configuredStrategies.snapshot.selection, ["trend", "breakout"]);
    const liveStrategies = await page(window, "window.poloqp.strategySnapshot('live-trading','spot')");
    assert.deepEqual(liveStrategies.snapshot.selection, ["model"]);
    const otherWindow = new BrowserWindow(windowOptions(runtime.session));
    restrictWindow(otherWindow);
    await otherWindow.loadURL(pageURL);
    const untrusted = await page(otherWindow, `window.poloqp.run('paper','spot',true)`);
    assert.equal(untrusted.ok, false);
    assert.equal(untrusted.error.code, "ACCESS_DENIED");
    const untrustedExchange = await page(otherWindow, `window.poloqp.exchangeStart('live-trading','spot',true)`);
    assert.equal(untrustedExchange.error.code, "ACCESS_DENIED");
    const untrustedFile = await page(otherWindow, `window.poloqp.poloqModelLoadFile()`);
    assert.equal(untrustedFile.error.code, "ACCESS_DENIED");
    otherWindow.destroy();
    for (const environment of ["bybit-demo", "live"]) {
      const exchange = await snapshot(window, environment);
      assert.equal(exchange.accounts, null);
      assert.equal(exchange.capabilities.canTrade, false);
      const blocked = await page(window, `window.poloqp.open(${JSON.stringify(environment)}, 'spot', 'long')`);
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error.code, "ENVIRONMENT_BLOCKED");
    }
    assert.equal((await snapshot(window, "bybit-demo")).demo.status, "idle");
    const command = runtime.client.command;
    let hasLiveTradingKey = false;
    const walletReads = [];
    const walletViews = new Map();
    runtime.client.command = async function (request) {
      if (request.type === "exchangeConnection") {
        // The Windows credential vault is shared across profiles. Simulate key status here.
        assert.equal(request.action, "status");
        return Promise.resolve({ ok: true, snapshot: { configured: request.environment !== "live-trading" || hasLiveTradingKey } });
      }
      if (["snapshot", "refreshAccount"].includes(request.type) && ["live", "bybit-demo"].includes(request.environment)) {
        const { environment } = request;
        const response = await command.call(this, { type: "snapshot", environment });
        if (request.type === "refreshAccount") {
          walletReads.push(environment);
          const balance = environment === "live" ? "12.34" : "987.65";
          walletViews.set(environment, { status: "ready", account: {
            time: Date.now(), equityUsd: environment === "live" ? "56.78" : null,
            coins: [{ coin: "USDT", walletBalance: balance, equity: balance }], positions: []
          } });
        }
        if (response.ok && walletViews.has(environment)) {
          const field = environment === "live" ? "accountRead" : "demo";
          response.snapshot[field] = request.type === "refreshAccount"
            ? { status: "refreshing", account: null } : walletViews.get(environment);
        }
        return response;
      }
      assert.ok(request.type !== "exchangeStart" || request.confirmed === false);
      return command.call(this, request);
    };
    try {
      await exerciseExchangePanel(window, () => { hasLiveTradingKey = true; });
      await exerciseExchangeWallet(window, walletReads);
      await exerciseModelSettings(window);
    }
    finally { runtime.client.command = command; }
    const historyEvidence = await exercisePoloqTraining(window);
    await exerciseModelTransfer(window);
    const liveRead = await page(window, `window.poloqp.refreshDemo('live')`);
    assert.equal(liveRead.error.code, "ENVIRONMENT_BLOCKED");
    const invalid = await page(window, `window.poloqp.configure('paper','spot',{size:NaN})`);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error.code, "VALIDATION_ERROR");
    assert.equal((await snapshot(window)).revision, starting.revision);
    await page(window, `document.getElementById('bybit-demo-tab').click()`);
    await until(window, `!document.getElementById('settings-fields').disabled && document.getElementById('environment-heading').textContent.startsWith('Bybit Demo')`, "Bybit Demo loaded");
    assert.equal(await page(window, `document.getElementById('metrics').hidden && document.getElementById('long').disabled && document.getElementById('run').disabled`), true);
    await capture(window, "desktop-bybit-smoke.png");
    assert.equal(await page(window, "document.getElementById('strategy-panel').hidden"), true);
    assert.equal(await page(window, "document.getElementById('account-configure').hidden"), false);
    assert.equal((await snapshot(window, "bybit-demo")).configs.spot.size, 1000);
    await page(window, `document.getElementById('live-tab').click()`);
    await until(window, `!document.getElementById('settings-fields').disabled && document.getElementById('environment-heading').textContent.startsWith('Live')`, "Live loaded");
    assert.equal(await page(window, `document.getElementById('size').value`), "1000");
    await page(window, `document.getElementById('paper-tab').click()`);
    await subtab(window, "positions");
    await until(window, `!document.getElementById('settings-fields').disabled && document.getElementById('environment-heading').textContent.startsWith('Paper')`, "Paper selected");
    assert.equal(await page(window, `document.getElementById('size').value`), "1000");
    await page(window, `document.getElementById('size').value='725'; document.getElementById('size').dispatchEvent(new Event('input')); document.getElementById('save').click()`);
    await until(window, `document.getElementById('config-state').textContent==='Zapisano' && document.getElementById('action-status').textContent==='Ustawienia zapisano.'`, "Paper config saved");
    assert.equal((await snapshot(window)).configs.spot.size, 725);
    await page(window, `document.getElementById('long').click()`);
    await until(window, `!document.getElementById('close').disabled`, "Paper position opened");
    await page(window, `document.getElementById('close').click()`);
    await until(window, `document.getElementById('close').disabled && !document.getElementById('history').hidden && document.getElementById('history').tBodies[0].rows.length===1`, "Paper position closed and history displayed");
    const closedSnapshot = await snapshot(window);
    const realized = closedSnapshot.figures.spot.realized;
    assert.ok(realized < 0, "Opening and closing at the same price incurs fees");
    assert.equal(closedSnapshot.accounts.spot.trades[0].pnl, realized);
    await subtab(window, "history");
    await page(window, `window.scrollTo(0, document.body.scrollHeight)`);
    await capture(window, "desktop-paper-history-smoke.png");
    await page(window, `window.scrollTo(0, 0)`);
    await subtab(window, "positions");
    await page(window, `document.getElementById('long').click()`);
    await until(window, `!document.getElementById('close').disabled`, "Paper position reopened");
    const position = (await snapshot(window)).accounts.spot.position;
    assert.ok(position);
    await page(window, `document.getElementById('kill').click()`);
    await until(window, `!document.getElementById('arm').disabled`, "Paper emergency halt displayed");
    assert.equal((await snapshot(window)).halted, true);
    const haltedAuto = await autoSnapshot(window);
    assert.equal(haltedAuto.status, "halted");
    assert.equal(haltedAuto.running, false);
    const haltedFutures = await page(window, "window.poloqp.futuresAutoSnapshot()");
    assert.equal(haltedFutures.snapshot.status, "halted");
    assert.equal(haltedFutures.snapshot.running, false);
    await runtime.quit();
    assert.equal(tray.isDestroyed(), true);
    runtime = smokeRuntime();
    runtime.createTray(() => {});
    const reopened = runtime.createWindow();
    if (reopened.webContents.isLoading()) await once(reopened.webContents, "did-finish-load");
    await ready(runtime.client);
    const restored = await snapshot(reopened);
    await page(reopened, "document.getElementById('home-details').click();document.getElementById('paper-tab').click()");
    assert.equal(restored.configs.spot.size, 725);
    assert.deepEqual(restored.accounts.spot.position, position);
    assert.equal(restored.figures.spot.realized, realized);
    assert.equal(restored.accounts.spot.trades.length, 1);
    assert.equal(restored.halted, true);
    assert.equal(restored.running.spot, false);
    const restoredAuto = await autoSnapshot(reopened);
    assert.equal(restoredAuto.risk, "high");
    assert.equal(restoredAuto.running, false);
    assert.equal(restoredAuto.status, "halted");
    const restoredFutures = await page(reopened, "window.poloqp.futuresAutoSnapshot()");
    assert.equal(restoredFutures.snapshot.status, "halted");
    assert.equal(restoredFutures.snapshot.running, false);
    if (marketEvidence) {
      const resumedMarket = await snapshot(reopened, "paper-market");
      for (const market of ["spot", "futures"]) {
        assert.equal(resumedMarket.accounts[market].trades.length, 1);
        assert.equal(resumedMarket.feed[market].status, "stale");
      }
    }
    await until(reopened, `!document.getElementById('arm').disabled`, "Restored halt visible");
    await page(reopened, `document.getElementById('arm').click()`);
    await until(reopened, `document.getElementById('arm').disabled && !document.getElementById('run').disabled`, "Paper armed without starting");
    assert.equal((await snapshot(reopened)).running.spot, false);
    await page(reopened, `document.getElementById('run').click()`);
    await until(reopened, `document.getElementById('run').textContent==='Wstrzymaj rynek'`, "Paper running");
    const beforeClose = (await snapshot(reopened)).accounts.spot.step;
    reopened.close();
    assert.equal(reopened.isDestroyed(), false);
    assert.equal(reopened.isVisible(), false);
    await wait(1600);
    const afterClose = await runtime.client.command({ type: "snapshot", environment: "paper" });
    assert.ok(afterClose.snapshot.accounts.spot.step > beforeClose);
    runtime.tray.emit("double-click");
    assert.equal(runtime.window, reopened);
    runtime.window.hide();
    await runtime.quit();
    assert.equal(runtime.client.exited, true);
    assert.equal(reopened.isDestroyed(), true);
    runtime = smokeRuntime();
    const stopped = runtime.createWindow();
    if (stopped.webContents.isLoading()) await once(stopped.webContents, "did-finish-load");
    await ready(runtime.client);
    assert.equal((await snapshot(stopped)).running.spot, false);
    const exchangeAfterRestart = await exchangeSnapshot(stopped, "live-trading", "futures");
    assert.equal(exchangeAfterRestart.config.orderLimit, 30);
    assert.equal(exchangeAfterRestart.config.maxHoldMinutes, 135);
    assert.equal(exchangeAfterRestart.running, false);
    const { snapshot: spotSettings } = await page(stopped, "window.poloqp.modelSettings('paper-auto','spot')");
    const { snapshot: futureSettings } = await page(stopped, "window.poloqp.modelSettings('paper-futures','futures')");
    assert.equal(spotSettings.settings.maxHoldMinutes, 105);
    assert.equal(futureSettings.settings.maxHoldMinutes, 120);
    assert.equal(futureSettings.settings.analysisSize, 6);
    if (historyEvidence) {
      const trained = (await page(stopped, "window.poloqp.poloqTrainStatus()")).snapshot.models;
      assert.ok(trained.some(model => model.symbol === historyEvidence.symbol && model.endDate === historyEvidence.endDate
        && model.historicalTrades === historyEvidence.trades));
    }
    await page(stopped, "document.getElementById('home-details').click();document.getElementById('paper-tab').click()");
    runtime.client.child.kill();
    await once(runtime.client.child, "exit");
    assert.equal((await page(stopped, `window.poloqp.status()`)).state, "failed");
    assert.equal((await page(stopped, `window.poloqp.open('paper','spot','long')`)).ok, false);
    await until(stopped, `document.getElementById('engine-badge').textContent==='Silnik niedostępny' && document.getElementById('long').disabled && document.getElementById('run').disabled && document.getElementById('settings-fields').disabled`, "Engine crash visibly blocks UI");
    await runtime.quit();
    const message = "PASS Electron: sender and renderer isolation, Paper, Bybit Demo/Live limit entry and confirmation, Poloq training UI, Market Intelligence storage and public-data UI fixtures, persisted data, emergency halt, tray, stopped restart and engine failure.";
    fs.writeFileSync(path.join(process.env.POLOQP_SMOKE_DIRECTORY, "report.json"), JSON.stringify({ ok: true, message, marketEvidence, autoEvidence, historyEvidence }, null, 2));
    if (marketEvidence) console.log(JSON.stringify(marketEvidence));
    if (autoEvidence) console.log(JSON.stringify(autoEvidence));
    if (historyEvidence) console.log(JSON.stringify(historyEvidence));
    app.exit(0);
  }).catch(async error => {
    const message = [error.stack, ...rendererErrors].join("\n");
    fs.writeFileSync(path.join(process.env.POLOQP_SMOKE_DIRECTORY, "report.json"), JSON.stringify({ ok: false, message }));
    if (runtime) await runtime.quit();
    app.exit(1);
  });
}
