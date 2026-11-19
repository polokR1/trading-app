"use strict";

const path = require("node:path");
const { app, dialog } = require("electron");
const { productName } = require("../package.json");
const { DesktopRuntime } = require("./runtime");

app.setName(productName);

let runtime;
let quitFinished = false;

async function quit() {
  if (quitFinished) return;
  await runtime?.quit();
  quitFinished = true;
  app.quit();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => runtime?.openWindow());
  app.on("activate", () => runtime?.openWindow());
  app.on("window-all-closed", () => { /* The tray owns the application lifetime. */ });
  app.on("before-quit", event => {
    if (!quitFinished) { event.preventDefault(); void quit(); }
  });
  app.whenReady().then(() => {
    runtime = new DesktopRuntime(path.join(app.getPath("userData"), "trading-state"));
    runtime.createTray(() => void quit());
    runtime.openWindow();
  }).catch(async () => {
    dialog.showErrorBox(productName, "Nie udało się uruchomić aplikacji. Handel pozostaje wyłączony. Sprawdź lokalny katalog danych i uruchom aplikację ponownie.");
    await quit();
  });
}
