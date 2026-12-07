"use strict";

const path = require("node:path");
const { app, BrowserWindow, ipcMain, Menu, Tray, session, utilityProcess, shell, dialog } = require("electron");
const fs = require("node:fs");
const { DiagnosticLog } = require("../backend/diagnostic-log");
const { ServiceClient } = require("./service-client");
const { pageURL, isTrustedSender, restrictSession, restrictWindow, windowOptions } = require("./security");
const { MAX_MODEL_FILE_BYTES } = require("../backend/poloq-model-transfer");

const commands = Object.freeze({
  snapshot: environment => ({ type: "snapshot", environment }),
  configure: (environment, market, patch) => ({ type: "configure", environment, market, patch }),
  open: (environment, market, side) => ({ type: "open", environment, market, side }),
  close: (environment, market) => ({ type: "close", environment, market }),
  step: (environment, market) => ({ type: "step", environment, market }),
  run: (environment, market, enabled) => ({ type: "run", environment, market, enabled }),
  kill: environment => ({ type: "kill", environment }),
  arm: environment => ({ type: "arm", environment }),
  refreshDemo: environment => ({ type: "refreshDemo", environment }),
  autoSnapshot: () => ({ type: "autoSnapshot", environment: "paper-auto" }),
  autoConfigure: risk => ({ type: "autoConfigure", environment: "paper-auto", risk }),
  autoStart: () => ({ type: "autoStart", environment: "paper-auto" }),
  autoStop: () => ({ type: "autoStop", environment: "paper-auto" }),
  spotStudySnapshot: () => ({ type: "spotStudySnapshot" }),
  spotStudyStart: () => ({ type: "spotStudyStart" }),
  spotStudyStop: () => ({ type: "spotStudyStop" }),
  futuresAutoSnapshot: () => ({ type: "futuresAutoSnapshot", environment: "paper-futures" }),
  futuresAutoConfigure: risk => ({ type: "futuresAutoConfigure", environment: "paper-futures", risk }),
  futuresAutoStart: () => ({ type: "futuresAutoStart", environment: "paper-futures" }),
  futuresAutoStop: () => ({ type: "futuresAutoStop", environment: "paper-futures" }),
  futuresAutoNewRiskSession: confirmed => ({ type: "futuresAutoNewRiskSession", environment: "paper-futures", confirmed }),
  diagnosticsStatus: () => ({ type: "diagnosticsStatus" }),
  activitySnapshot: () => ({ type: "activitySnapshot" }),
  appSettings: () => ({ type: "appSettings" }),
  saveAppSettings: patch => ({ type: "saveAppSettings", patch }),
  modelSettings: (environment, market) => ({ type: "modelSettings", environment, market }),
  saveModelSettings: (environment, market, settings) => ({ type: "saveModelSettings", environment, market, settings }),
  suggestModelSettings: (environment, market) => ({ type: "suggestModelSettings", environment, market }),
  poloqTrainStatus: () => ({ type: "poloqTrainStatus" }),
  poloqTrainStart: options => ({ type: "poloqTrainStart", options }),
  poloqTrainCancel: () => ({ type: "poloqTrainCancel" }),
  researchSnapshot: () => ({ type: "researchSnapshot" }),
  researchConfigure: options => ({ type: "researchConfigure", options }),
  intelligenceSnapshot: () => ({ type: "intelligenceSnapshot" }),
  intelligenceConfigure: options => ({ type: "intelligenceConfigure", options }),
  intelligenceRefresh: () => ({ type: "intelligenceRefresh" }),
  intelligenceStudy: options => ({ type: "intelligenceStudy", options }),
  scalpConfigure: options => ({ type: "scalpConfigure", options }),
  scalpDemoStart: (market, horizonMinutes, confirmed) => ({ type: "scalpDemoStart", market, horizonMinutes, confirmed }),
  riskQuote: input => ({ type: "riskQuote", input }),
  riskInstrument: (symbol, notionalUsdt) => ({ type: "riskInstrument", symbol, notionalUsdt }),
  futuresPaperLeverage: leverage => ({ type: "futuresPaperLeverage", leverage }),
  strategySnapshot: (environment, market) => ({ type: "strategySnapshot", environment, market }),
  saveStrategySelection: (environment, market, selection) => ({ type: "saveStrategySelection", environment, market, selection }),
  saveStrategyLearning: (environment, market, strategy, mode) => ({ type: "saveStrategyLearning", environment, market, strategy, mode }),
  connectionStatus: environment => ({ type: "connectionStatus", environment }),
  manageConnection: (environment, action) => ({ type: "manageConnection", environment, action }),
  refreshAccount: environment => ({ type: "refreshAccount", environment }),
  marketHistory: symbol => ({ type: "marketHistory", symbol }),
  demoOrdersSnapshot: () => ({ type: "demoOrdersSnapshot" }),
  demoOrderConnection: action => ({ type: "demoOrderConnection", action }),
  demoPlaceOrder: order => ({ type: "demoPlaceOrder", order }),
  demoCancelOrder: linkId => ({ type: "demoCancelOrder", linkId }),
  demoResolveUnknown: linkId => ({ type: "demoResolveUnknown", linkId }),
  demoRefreshOrders: () => ({ type: "demoRefreshOrders" }),
  exchangeSnapshot: (environment, market) => ({ type: "exchangeSnapshot", environment, market }),
  exchangeRiskAdvice: (environment, market, config) => ({ type: "exchangeRiskAdvice", environment, market, config }),
  exchangeConfigure: (environment, market, config) => ({ type: "exchangeConfigure", environment, market, config }),
  exchangeStart: (environment, market, confirmed, poloqConfirmed) => ({
    type: "exchangeStart", environment, market, confirmed,
    ...(poloqConfirmed === undefined ? {} : { poloqConfirmed })
  }),
  exchangeStop: (environment, market) => ({ type: "exchangeStop", environment, market }),
  exchangeRefresh: (environment, market) => ({ type: "exchangeRefresh", environment, market }),
  exchangeClose: (environment, market, confirmed) => ({ type: "exchangeClose", environment, market, confirmed }),
  exchangeConnection: (environment, action) => ({ type: "exchangeConnection", environment, action })
});
const denied = () => ({ ok: false, error: { code: "ACCESS_DENIED", message: "Niedozwolone źródło żądania." } });

const iconPath = process.platform === "win32"
  ? path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, "..", "build"), "icon.ico")
  : path.join(__dirname, "app-icon.png");

class DesktopRuntime {
  constructor(dataDirectory) {
    this.quitting = false;
    this.logDirectory = path.join(dataDirectory, "logs");
    this.window = null;
    this.session = session.fromPartition("poloqp-local");
    restrictSession(this.session);
    const worker = utilityProcess.fork(path.join(__dirname, "worker.js"), [dataDirectory], {
      serviceName: "PoloqP Trading Engine", stdio: "ignore", session: this.session
    });
    this.client = new ServiceClient(worker);
    this.handlers = [...Object.keys(commands), "status", "openDiagnosticLogs", "poloqModelSaveFile", "poloqModelLoadFile"];
    for (const [name, makeCommand] of Object.entries(commands)) {
      ipcMain.handle("poloqp:" + name, (event, ...args) => {
        if (!this.trusted(event)) return denied();
        return this.client.command(makeCommand(...args));
      });
    }
    ipcMain.handle("poloqp:status", event => this.trusted(event) ? this.client.status : denied());
    ipcMain.handle("poloqp:poloqModelSaveFile", (event, ...args) => {
      if (!this.trusted(event) || args.length !== 1 || typeof args[0] !== "string" || !/^[a-f0-9]{32}$/.test(args[0])) return denied();
      return this.transferModelFile("save", args[0]);
    });
    ipcMain.handle("poloqp:poloqModelLoadFile", (event, ...args) => {
      if (!this.trusted(event) || args.length) return denied();
      return this.transferModelFile("load");
    });
    ipcMain.handle("poloqp:openDiagnosticLogs", async (event, ...args) => {
      if (!this.trusted(event) || args.length) return denied();
      try {
        fs.mkdirSync(this.logDirectory, { recursive: true });
        const failure = await shell.openPath(this.logDirectory);
        return failure ? { ok: false, error: { code: "LOG_UNAVAILABLE", message: "Nie udało się otworzyć dziennika aplikacji." } } : { ok: true };
      } catch { return { ok: false, error: { code: "LOG_UNAVAILABLE", message: "Nie udało się otworzyć dziennika aplikacji." } }; }
    });
    this.client.on("status", status => {
      if (status.state === "failed") this.logProcessError("worker-error", "WORKER_ERROR");
      if (this.window && !this.window.isDestroyed()) this.window.webContents.send("poloqp:status-changed", status);
      if (this.tray) this.tray.setToolTip("PoloqP · " + status.message);
    });
  }

  trusted(event) {
    return !this.quitting && isTrustedSender(event, this.window?.webContents);
  }

  async transferModelFile(action, modelId) {
    if (this.modelFileBusy) return { ok: false, error: { code: "VALIDATION_ERROR", message: "Zakończ otwartą operację pliku modelu." } };
    this.modelFileBusy = true;
    const filters = [{ name: "PoloqP model", extensions: ["json"] }];
    try {
      if (action === "save") {
        const result = await this.client.command({ type: "poloqModelExport", modelId });
        if (!result.ok) return result;
        const model = result.snapshot.model;
        const filename = model.symbol + "-" + model.market + "-" + model.days + "d-" + model.horizonMinutes + "m-" + model.endDate + ".poloq.json";
        const chosen = await dialog.showSaveDialog(this.window, { title: "Zapisz wytrenowany model", defaultPath: filename, filters });
        if (chosen.canceled || !chosen.filePath || this.quitting) return { ok: true, cancelled: true };
        await fs.promises.writeFile(chosen.filePath, JSON.stringify(result.snapshot, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
        return { ok: true, cancelled: false };
      }
      const chosen = await dialog.showOpenDialog(this.window, { title: "Importuj wytrenowany model", properties: ["openFile"], filters });
      if (chosen.canceled || !chosen.filePaths.length || this.quitting) return { ok: true, cancelled: true };
      const handle = await fs.promises.open(chosen.filePaths[0], "r");
      let bundle;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_MODEL_FILE_BYTES) throw new Error("Invalid model file");
        const data = Buffer.alloc(MAX_MODEL_FILE_BYTES + 1);
        let length = 0;
        while (length < data.length) {
          const { bytesRead } = await handle.read(data, length, data.length - length, null);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length > MAX_MODEL_FILE_BYTES) throw new Error("Oversized model file");
        bundle = JSON.parse(data.subarray(0, length).toString("utf8"));
      } finally { await handle.close(); }
      if (this.quitting) return { ok: true, cancelled: true };
      const result = await this.client.command({ type: "poloqModelImport", bundle });
      return { ...result, cancelled: false };
    } catch {
      return { ok: false, error: { code: "VALIDATION_ERROR", message: "Nie udało się odczytać lub zapisać pliku modelu (maksymalnie 2 MiB)." } };
    } finally { this.modelFileBusy = false; }
  }

  logProcessError(type, errorCode) {
    const log = new DiagnosticLog(this.logDirectory);
    log.record(type, { errorCode, status: "error" });
    log.close();
  }

  createWindow() {
    if (this.quitting) throw new Error("Aplikacja jest zamykana.");
    if (this.window && !this.window.isDestroyed()) return this.window;
    const window = this.window = new BrowserWindow({ ...windowOptions(this.session), icon: iconPath });
    window.setMenu(null);
    restrictWindow(window);
    window.on("close", event => {
      if (!this.quitting) {
        event.preventDefault();
        window.hide();
      }
    });
    window.webContents.on("render-process-gone", () => {
      if (!this.quitting) this.logProcessError("renderer-error", "WORKER_EXIT");
      // A crashed UI may be reopened; the engine never replays its requests.
      if (!this.quitting) { this.window = null; window.destroy(); }
    });
    window.loadURL(pageURL).catch(() => {
      this.logProcessError("main-error", "WORKER_ERROR");
      this.client.fail("Nie udało się załadować lokalnego panelu. Handel jest zablokowany.");
    });
    return window;
  }

  openWindow() {
    const window = this.createWindow();
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return window;
  }

  createTray(onQuit) {
    if (this.tray) return this.tray;
    this.tray = new Tray(iconPath);
    this.tray.setToolTip("PoloqP · " + this.client.status.message);
    this.tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Otwórz PoloqP", click: () => this.openWindow() },
      { label: "Automaty działają w tle po zamknięciu okna", enabled: false },
      { type: "separator" },
      { label: "Zakończ aplikację i silnik", click: onQuit }
    ]));
    this.tray.on("double-click", () => this.openWindow());
    return this.tray;
  }

  async quit() {
    if (this.quitPromise) return this.quitPromise;
    this.quitting = true;
    this.quitPromise = this.client.stop().then(() => {
      for (const name of this.handlers) ipcMain.removeHandler("poloqp:" + name);
      if (this.window && !this.window.isDestroyed()) this.window.destroy();
      this.tray?.destroy();
      this.tray = null;
    });
    return this.quitPromise;
  }
}

module.exports = { DesktopRuntime };
