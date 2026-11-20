"use strict";

const path = require("node:path");
const { BrowserWindow, ipcMain, Menu, Tray, nativeImage, session, utilityProcess } = require("electron");
const { ServiceClient } = require("./service-client");
const { pageURL, isTrustedSender, restrictSession, restrictWindow, windowOptions } = require("./security");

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
  appSettings: () => ({ type: "appSettings" }),
  saveAppSettings: patch => ({ type: "saveAppSettings", patch }),
  connectionStatus: environment => ({ type: "connectionStatus", environment }),
  manageConnection: (environment, action) => ({ type: "manageConnection", environment, action }),
  refreshAccount: environment => ({ type: "refreshAccount", environment }),
  marketHistory: symbol => ({ type: "marketHistory", symbol }),
  demoOrdersSnapshot: () => ({ type: "demoOrdersSnapshot" }),
  demoOrderConnection: action => ({ type: "demoOrderConnection", action }),
  demoPlaceOrder: order => ({ type: "demoPlaceOrder", order }),
  demoCancelOrder: linkId => ({ type: "demoCancelOrder", linkId }),
  demoResolveUnknown: linkId => ({ type: "demoResolveUnknown", linkId }),
  demoRefreshOrders: () => ({ type: "demoRefreshOrders" })
});
const denied = () => ({ ok: false, error: { code: "ACCESS_DENIED", message: "Niedozwolone źródło żądania." } });

function trayIcon() {
  const size = 32;
  const bitmap = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const at = (y * size + x) * 4;
    const graph = x >= 5 && x <= 26 && Math.abs(y - (25 - Math.floor(x * 0.6) + Math.floor(x / 7) % 2 * 3)) < 2;
    bitmap[at] = graph ? 187 : 29;
    bitmap[at + 1] = graph ? 235 : 20;
    bitmap[at + 2] = graph ? 117 : 14;
    bitmap[at + 3] = 255;
  }
  return nativeImage.createFromBitmap(bitmap, { width: size, height: size });
}

class DesktopRuntime {
  constructor(dataDirectory) {
    this.quitting = false;
    this.window = null;
    this.session = session.fromPartition("poloqp-local");
    restrictSession(this.session);
    const worker = utilityProcess.fork(path.join(__dirname, "worker.js"), [dataDirectory], {
      serviceName: "PoloqP Local Paper Engine", stdio: "ignore", session: this.session
    });
    this.client = new ServiceClient(worker);
    this.handlers = [...Object.keys(commands), "status"];
    for (const [name, makeCommand] of Object.entries(commands)) {
      ipcMain.handle("poloqp:" + name, (event, ...args) => {
        if (!this.trusted(event)) return denied();
        return this.client.command(makeCommand(...args));
      });
    }
    ipcMain.handle("poloqp:status", event => this.trusted(event) ? this.client.status : denied());
    this.client.on("status", status => {
      if (this.window && !this.window.isDestroyed()) this.window.webContents.send("poloqp:status-changed", status);
      if (this.tray) this.tray.setToolTip("PoloqP · " + status.message);
    });
  }

  trusted(event) {
    return !this.quitting && isTrustedSender(event, this.window?.webContents);
  }

  createWindow() {
    if (this.quitting) throw new Error("Aplikacja jest zamykana.");
    if (this.window && !this.window.isDestroyed()) return this.window;
    const window = this.window = new BrowserWindow(windowOptions(this.session));
    window.setMenu(null);
    restrictWindow(window);
    window.on("close", event => {
      if (!this.quitting) {
        event.preventDefault();
        window.hide();
      }
    });
    window.webContents.on("render-process-gone", () => {
      // A crashed UI may be reopened; the engine never replays its requests.
      if (!this.quitting) { this.window = null; window.destroy(); }
    });
    window.loadURL(pageURL).catch(() => {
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
    this.tray = new Tray(trayIcon());
    this.tray.setToolTip("PoloqP · " + this.client.status.message);
    this.tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Otwórz PoloqP", click: () => this.openWindow() },
      { label: "Paper działa w tle po zamknięciu okna", enabled: false },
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
