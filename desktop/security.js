"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { productName } = require("../package.json");

const pageURL = pathToFileURL(path.join(__dirname, "index.html")).href;
const allowedResources = new Set([
  pageURL,
  pathToFileURL(path.join(__dirname, "renderer.js")).href,
  pathToFileURL(path.join(__dirname, "financial-ui.js")).href,
  pathToFileURL(path.join(__dirname, "ui.js")).href,
  pathToFileURL(path.join(__dirname, "demo-orders-ui.js")).href,
  pathToFileURL(path.join(__dirname, "futures-ui.js")).href,
  pathToFileURL(path.join(__dirname, "exchange-ui.js")).href,
  pathToFileURL(path.join(__dirname, "model-settings-ui.js")).href,
  pathToFileURL(path.join(__dirname, "strategy-ui.js")).href,
  pathToFileURL(path.join(__dirname, "poloq-train-ui.js")).href,
  pathToFileURL(path.join(__dirname, "spot-study-ui.js")).href,
  pathToFileURL(path.join(__dirname, "navigation-ui.js")).href,
  pathToFileURL(path.join(__dirname, "research-center-ui.js")).href,
  pathToFileURL(path.join(__dirname, "market-intelligence-ui.js")).href,
  pathToFileURL(path.join(__dirname, "i18n.js")).href,
  pathToFileURL(path.join(__dirname, "desktop.css")).href,
  pathToFileURL(path.join(__dirname, "..", "style.css")).href
]);

function isTrustedSender(event, contents, expectedURL = pageURL) {
  return Boolean(contents && !contents.isDestroyed() && event.sender === contents &&
    event.senderFrame && event.senderFrame === contents.mainFrame &&
    event.senderFrame.url === expectedURL);
}

function localResourceAllowed(url, allowlist = allowedResources) {
  return allowlist.has(url);
}

function restrictSession(session) {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);
  session.on("will-download", event => event.preventDefault());
  session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !localResourceAllowed(details.url) }));
}

function restrictWindow(window) {
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", event => event.preventDefault());
  contents.on("will-frame-navigate", event => event.preventDefault());
  contents.on("will-redirect", event => event.preventDefault());
  contents.on("will-attach-webview", event => event.preventDefault());
}

function windowOptions(session) {
  return {
    width: 1260, height: 920, minWidth: 780, minHeight: 600,
    title: productName, show: false, backgroundColor: "#0e141d",
    webPreferences: {
      session,
      preload: path.join(__dirname, "preload.js"),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
      webSecurity: true, allowRunningInsecureContent: false,
      webviewTag: false, navigateOnDragDrop: false, devTools: false,
      spellcheck: false, backgroundThrottling: true
    }
  };
}

module.exports = { pageURL, isTrustedSender, localResourceAllowed, restrictSession, restrictWindow, windowOptions };
