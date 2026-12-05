"use strict";

if (!process.versions.electron) {
  const { spawn } = require("node:child_process");
  const fs = require("node:fs");
  const path = require("node:path");
  const runtimeDirectory = path.join(__dirname, "..", ".runtime");
  fs.mkdirSync(runtimeDirectory, { recursive: true });
  const directory = fs.mkdtempSync(path.join(runtimeDirectory, "product-smoke-"));
  const environment = { ...process.env, POLOQP_PRODUCT_SMOKE: directory };
  delete environment.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [__filename], { env: environment, windowsHide: true, stdio: "inherit" });
  const timeout = setTimeout(() => child.kill(), 90000);
  child.on("error", error => { clearTimeout(timeout); console.error(error); process.exitCode = 1; });
  child.on("exit", code => {
    clearTimeout(timeout);
    console.log("Product smoke evidence:", directory);
    try {
      const report = JSON.parse(fs.readFileSync(path.join(directory, "report.json"), "utf8"));
      console.log(report.message);
      if (report.evidence) console.log(JSON.stringify(report.evidence));
      process.exitCode = code === 0 && report.ok ? 0 : 1;
    } catch {
      console.error("FAIL: product smoke did not complete.");
      process.exitCode = 1;
    }
  });
} else {
  const assert = require("node:assert/strict");
  const { app } = require("electron");
  const { once } = require("node:events");
  const fs = require("node:fs");
  const path = require("node:path");
  const { DesktopRuntime } = require("../desktop/runtime");
  const directory = process.env.POLOQP_PRODUCT_SMOKE;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  let runtime;
  const failures = [];
  const evidence = {};
  app.setPath("userData", directory);
  app.on("window-all-closed", () => {});

  async function page(window, expression) {
    return window.webContents.executeJavaScript(expression);
  }
  async function editModel(window, prefix, fields) {
    await page(window, `{
      for (const [id, value] of Object.entries(${JSON.stringify(fields)})) {
        const field = document.getElementById(id);
        if (field.type === 'checkbox') field.checked = value;
        else field.value = String(value);
        const event = field.type === 'checkbox' || field.tagName === 'SELECT' ? 'change' : 'input';
        field.dispatchEvent(new Event(event, { bubbles: true }));
      }
      document.getElementById('${prefix}-form').requestSubmit();
    }`);
  }
  async function until(window, expression, label, timeout = 12000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await page(window, expression)) return;
      await wait(50);
    }
    assert.fail("UI condition timed out: " + label + " / " + JSON.stringify(failures));
  }
  async function capture(window, name) {
    window.webContents.setBackgroundThrottling(false);
    await page(window, "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
    const image = await window.webContents.capturePage(undefined, { stayHidden: true });
    fs.writeFileSync(path.join(__dirname, "..", ".runtime", name), image.toPNG());
    window.webContents.setBackgroundThrottling(true);
  }
  async function start() {
    runtime = new DesktopRuntime(directory);
    runtime.createTray(() => {});
    const window = runtime.createWindow();
    window.webContents.on("console-message", details => {
      if (details.level === "error") failures.push(details.message);
    });
    if (window.webContents.isLoading()) await once(window.webContents, "did-finish-load");
    window.setSize(1280, 1000);
    await until(window, "!document.getElementById('home-spot').disabled", "dashboard status ready");
    await page(window, "document.getElementById('home-spot').click()");
    await until(window, "document.getElementById('workspace-dialog').open && !document.getElementById('auto-start').disabled && document.getElementById('app-version').textContent.length > 0", "product ready");
    return window;
  }
  app.whenReady().then(async () => {
    const window = await start();
    assert.equal(await page(window, "document.getElementById('paper-auto-tab').getAttribute('aria-pressed')"), "true");
    await until(window, "document.getElementById('chart-status').textContent.includes('Ostatni odczyt')", "real BTC 15-minute chart");
    const chart = await page(window, "window.poloqp.marketHistory('BTCUSDT')");
    assert.equal(chart.ok, true);
    assert.ok(chart.snapshot.candles.length > 100);
    assert.ok(Date.now() - chart.snapshot.time < 120000);
    assert.ok(chart.snapshot.candles.every(candle => candle.open > 0 && candle.close > 0));
    evidence.chart = { symbol: chart.snapshot.symbol, bars: chart.snapshot.candles.length, time: chart.snapshot.time };
    await capture(window, "product-chart.png");
    assert.equal(await page(window, "document.getElementById('demo-orders-panel').hidden"), true);
    await page(window, "document.getElementById('bybit-demo-tab').click()");
    await until(window, "!document.getElementById('demo-orders-panel').hidden", "Demo exchange order panel visible");
    await until(window, "window.poloqp.demoOrdersSnapshot().then(response => response.ok && typeof response.snapshot.connection.configured === 'boolean')", "Demo order credential presence resolved");
    const demoOrders = await page(window, "window.poloqp.demoOrdersSnapshot()");
    assert.equal(demoOrders.ok, true);
    assert.equal(typeof demoOrders.snapshot.connection.configured, "boolean");
    assert.equal(demoOrders.snapshot.connection.verified, false);
    assert.equal(Object.hasOwn(demoOrders.snapshot.connection, "key"), false);
    assert.equal(Object.hasOwn(demoOrders.snapshot.connection, "secret"), false);
    assert.equal(await page(window, "document.getElementById('demo-order-confirmation').open"), false);
    assert.equal(demoOrders.snapshot.orders.length, 0);
    await until(window, "document.getElementById('demo-orders-refresh').disabled === " + !demoOrders.snapshot.connection.configured,
      "Demo verification state rendered");
    assert.equal(await page(window, "document.getElementById('demo-order-fields').disabled"), true);
    assert.equal(await page(window, "document.getElementById('demo-orders-refresh').disabled"), !demoOrders.snapshot.connection.configured);
    evidence.demoOrdersRequireVerification = true;
    if (!demoOrders.snapshot.connection.configured) {
      assert.equal(await page(window, "document.getElementById('demo-order-fields').disabled"), true);
      assert.equal(await page(window, "document.getElementById('demo-orders-refresh').disabled"), true);
      assert.ok(await page(window, "document.getElementById('demo-order-connection-status').textContent.length > 0"));
      evidence.demoOrdersMissingKey = true;
    }
    await capture(window, "product-demo-orders.png");
    await page(window, "document.getElementById('live-tab').click()");
    await until(window, "document.getElementById('demo-orders-panel').hidden", "Demo order panel hidden in Live");
    await page(window, "document.getElementById('paper-tab').click()");
    await until(window, "document.getElementById('demo-orders-panel').hidden", "Demo order panel hidden in Paper");
    await until(window, "document.getElementById('market-states').textContent.includes('automatyczne zlecenia wyłączone')", "Paper clearly reports disabled automatic entries");
    assert.ok(await page(window, "document.getElementById('order-note').textContent.includes('Automatyczne zlecenia są wyłączone')"));
    evidence.paperAutoEntryState = true;
    await page(window, "document.getElementById('paper-auto-tab').click()");
    await until(window, "!document.getElementById('auto-panel').hidden", "Auto tab restored");
    await page(window, "document.getElementById('open-help').click()");
    assert.equal(await page(window, "document.getElementById('application-help').open"), true);
    assert.ok(await page(window, "document.getElementById('application-help').textContent.includes('Podłączenie konta')"));
    await page(window, "document.getElementById('close-help').click(); document.getElementById('open-settings').click()");
    assert.equal(await page(window, "document.getElementById('application-settings').open"), true);
    assert.equal(await page(window, "document.getElementById('application-settings').contains(document.getElementById('daily-goal-settings'))"), false);
    for (const environment of ["bybit-demo", "live"]) {
      await until(window, "window.poloqp.connectionStatus(" + JSON.stringify(environment) + ").then(response => response.ok && !response.snapshot.reading && typeof response.snapshot.configured === 'boolean')", "connection metadata resolved");
      const response = await page(window, "window.poloqp.connectionStatus(" + JSON.stringify(environment) + ")");
      assert.equal(response.ok, true);
      assert.equal(response.snapshot.environment, environment);
      assert.equal(typeof response.snapshot.configured, "boolean");
      assert.equal(Object.hasOwn(response.snapshot, "key"), false);
      assert.equal(Object.hasOwn(response.snapshot, "secret"), false);
    }
    const liveConnection = await page(window, "window.poloqp.connectionStatus('live')");
    if (!liveConnection.snapshot.configured) {
      await page(window, "document.getElementById('connection-environment').value='live'; document.getElementById('connection-environment').dispatchEvent(new Event('change'));");
      await until(window, "!document.getElementById('connection-test').disabled", "missing-key check available");
      await page(window, "document.getElementById('connection-test').click()");
      await until(window, "document.getElementById('operation-feedback').dataset.kind === 'error' && !document.getElementById('connection-test').disabled", "missing key error visible from Auto settings");
      assert.equal(await page(window, "document.getElementById('paper-auto-tab').getAttribute('aria-pressed')"), "true");
      evidence.missingKeyError = await page(window, "document.getElementById('connection-feedback').textContent");
      assert.ok(evidence.missingKeyError.length > 0);
    }
    await page(window, "document.getElementById('app-language').value='en'; document.getElementById('app-language').dispatchEvent(new Event('change')); document.getElementById('save-application-settings').click()");
    await until(window, "document.documentElement.lang === 'en' && document.getElementById('settings-feedback').textContent.includes('saved')", "English settings saved");
    assert.equal(await page(window, "document.getElementById('application-settings-heading').textContent"), "Application settings");
    await capture(window, "product-settings.png");
    await page(window, "document.getElementById('close-settings').click()");
    await until(window, "document.getElementById('setting-daily-goal-enabled')?.matches(':enabled')", "daily settings on the Auto Paper page");
    assert.equal(await page(window, "document.getElementById('setting-daily-goal-enabled').checked"), false);
    await editModel(window, "paper-spot-model", { "setting-daily-goal-enabled": true, "setting-daily-target": 10,
      "setting-daily-action": "observe", "paper-spot-model-turnover": 2000000, "paper-spot-model-spread": 0.15,
      "paper-spot-model-batch": 4 });
    await until(window, "window.poloqp.modelSettings('paper-auto','spot').then(r => r.snapshot?.settings.analysisSize === 4)",
      "Spot model settings saved");
    const settings = await page(window, "window.poloqp.modelSettings('paper-auto','spot')");
    assert.equal(settings.ok, true);
    assert.equal(settings.snapshot.settings.minTurnover, 2000000);
    assert.equal(settings.snapshot.settings.maxSpreadPct, 0.15);
    assert.equal(settings.snapshot.settings.analysisSize, 4);
    assert.equal(settings.snapshot.settings.dailyProfitTargetPct, 10);
    assert.equal(settings.snapshot.settings.dailyGoalAction, "observe");
    await until(window, "!document.getElementById('auto-daily-goal').hidden", "saved goal visible");
    evidence.dailyGoalSettings = { targetPct: 10, action: "observe" };
    const pending = await page(window, "document.getElementById('auto-start').click(); document.getElementById('operation-feedback').dataset.kind");
    assert.equal(pending, "pending");
    await until(window, "!document.getElementById('auto-stop').disabled", "Auto started with feedback");
    await until(window, "document.getElementById('auto-market-eligible').textContent.startsWith('4 / ')", "Spot scan coverage", 35000);
    const stopping = await page(window, "document.getElementById('auto-stop').click(); document.getElementById('operation-feedback').dataset.kind");
    assert.equal(stopping, "pending");
    await until(window, "!document.getElementById('auto-start').disabled", "Auto stopped with feedback");
    assert.equal((await page(window, "window.poloqp.autoSnapshot()")).snapshot.running, false);
    assert.ok(await page(window, "document.getElementById('activity-list').children.length >= 3"));
    await page(window, "document.getElementById('paper-futures-tab').click()");
    await until(window, "!document.getElementById('futures-auto-panel').hidden && !document.getElementById('futures-start').disabled", "Futures Paper tab ready");
    assert.equal(await page(window, "document.getElementById('auto-panel').hidden && document.getElementById('standard-dashboard').hidden"), true);
    const futures = await page(window, "window.poloqp.futuresAutoSnapshot()");
    assert.equal(futures.snapshot.environment, "paper-futures");
    assert.equal(futures.snapshot.leverage, 1);
    assert.equal(futures.snapshot.cash, 10000);
    assert.equal(futures.snapshot.running, false);
    await until(window, "document.getElementById('paper-futures-model-batch')?.matches(':enabled')", "Futures model settings ready");
    await editModel(window, "paper-futures-model", { "paper-futures-model-batch": 4 });
    await until(window, "window.poloqp.modelSettings('paper-futures','futures').then(r => r.snapshot?.settings.analysisSize === 4)",
      "Futures model settings saved separately");
    await page(window, "document.getElementById('futures-risk').value='medium'; document.getElementById('futures-risk').dispatchEvent(new Event('change'))");
    await until(window, "window.poloqp.futuresAutoSnapshot().then(r => r.ok && r.snapshot.risk === 'medium')", "Futures risk saved");
    await until(window, "!document.getElementById('futures-start').disabled", "Futures start available");
    await page(window, "document.getElementById('futures-start').click()");
    await until(window, "document.getElementById('futures-status').dataset.status === 'running' && !document.getElementById('futures-candidates').hidden", "Futures public scan and model results", 35000);
    const scanned = await page(window, "window.poloqp.futuresAutoSnapshot()");
    assert.ok(scanned.snapshot.market.total > 100);
    assert.ok(scanned.snapshot.market.analyzed > 0);
    assert.equal(scanned.snapshot.market.scanned, 4);
    assert.ok(await page(window, "document.getElementById('futures-market-eligible').textContent.startsWith('4 / ')"));
    assert.ok(scanned.snapshot.candidates.some(candidate => candidate.side === "long"));
    assert.ok(scanned.snapshot.candidates.some(candidate => candidate.side === "short"));
    await capture(window, "product-futures-paper.png");
    await page(window, "document.getElementById('futures-stop').click()");
    await until(window, "!document.getElementById('futures-start').disabled", "Futures stopped");
    assert.equal((await page(window, "window.poloqp.autoSnapshot()")).snapshot.running, false);
    const logs = await page(window, "window.poloqp.diagnosticsStatus()");
    assert.equal(logs.snapshot.available, true);
    assert.equal(logs.snapshot.directory, path.join(directory, "logs"));
    const logRecords = fs.readdirSync(logs.snapshot.directory).filter(name => name.endsWith(".jsonl"))
      .flatMap(name => fs.readFileSync(path.join(logs.snapshot.directory, name), "utf8").trim().split("\n").map(JSON.parse));
    assert.ok(logRecords.some(record => record.type === "heartbeat" && record.details.environment === "paper-futures"));
    assert.ok(logRecords.some(record => record.type === "scan-complete" && record.details.environment === "paper-futures"
      && record.details.scanned === 4 && record.details.candidates.some(candidate => candidate.side === "short" && candidate.reasonCode)));
    evidence.futuresPaper = { total: scanned.snapshot.market.total, analyzed: scanned.snapshot.market.analyzed, scanned: scanned.snapshot.market.scanned,
      directions: [...new Set(scanned.snapshot.candidates.map(candidate => candidate.side))], logRecords: logRecords.length };
    await page(window, "document.getElementById('live-tab').click()");
    await until(window, "!document.getElementById('demo-panel').hidden", "real Live account panel");
    assert.equal(await page(window, "document.getElementById('strategy-panel').hidden"), true);
    assert.ok(await page(window, "document.getElementById('demo-heading').textContent.includes('Live')"));
    await runtime.quit();
    const restored = await start();
    await until(restored, "document.documentElement.lang === 'en'", "saved language restored");
    const persisted = await page(restored, "window.poloqp.modelSettings('paper-auto','spot')");
    assert.equal(persisted.snapshot.settings.analysisSize, 4);
    assert.equal(persisted.snapshot.settings.dailyProfitTargetPct, 10);
    assert.equal(persisted.snapshot.settings.dailyGoalAction, "observe");
    const restoredFutures = await page(restored, "window.poloqp.futuresAutoSnapshot()");
    assert.equal(restoredFutures.snapshot.risk, "medium");
    assert.equal(restoredFutures.snapshot.running, false);
    await page(restored, "document.getElementById('open-settings').click(); document.getElementById('app-language').value='pl'; document.getElementById('app-language').dispatchEvent(new Event('change')); document.getElementById('save-application-settings').click()");
    await until(restored, "document.documentElement.lang === 'pl' && document.getElementById('settings-feedback').textContent === 'Ustawienia aplikacji zapisano.'", "Polish settings saved");
    assert.equal(await page(restored, "document.getElementById('application-settings-heading').textContent"), "Ustawienia aplikacji");
    await runtime.quit();
    const message = "PASS product: real Bybit chart and Futures scan, long/short candidates, local diagnostic files, settings persistence, account connection metadata and Live positions view.";
    fs.writeFileSync(path.join(directory, "report.json"), JSON.stringify({ ok: true, message, evidence }, null, 2));
    app.exit(0);
  }).catch(async error => {
    fs.writeFileSync(path.join(directory, "report.json"), JSON.stringify({ ok: false, message: error.stack, failures }));
    try { await runtime?.quit(); } catch {}
    app.exit(1);
  });
}
