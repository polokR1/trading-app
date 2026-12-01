"use strict";

const childProcess = require("node:child_process");
const path = require("node:path").win32;

const helperName = "read-demo-credential.ps1";
const token = /^[\x21-\x7e]{1,128}$/;
const messages = Object.freeze({
  DEMO_CREDENTIALS_UNAVAILABLE: "Nie można odczytać wpisu Bybit Demo z Menedżera poświadczeń Windows.",
  DEMO_CREDENTIALS_INVALID: "Wpis Bybit Demo ma nieprawidłowy klucz lub sekret.",
  DEMO_CREDENTIALS_CANCELED: "Anulowano odczyt poświadczeń Bybit Demo."
});

function credentialError(code) {
  return Object.assign(new Error(messages[code]), { code });
}

function createDemoCredentialReader({
  execFile = childProcess.execFile,
  platform = process.platform,
  systemRoot = process.env.SystemRoot,
  resourcesPath = process.resourcesPath,
  backendDirectory = __dirname,
  credentialEnvironment = "bybit-demo"
} = {}) {
  return async function readDemoCredentials({ signal } = {}) {
    if (signal?.aborted) throw credentialError("DEMO_CREDENTIALS_CANCELED");
    if (platform !== "win32" || typeof systemRoot !== "string" ||
        !/^[A-Z]:\\[^\\]/i.test(systemRoot) || path.normalize(systemRoot) !== systemRoot) {
      throw credentialError("DEMO_CREDENTIALS_UNAVAILABLE");
    }

    const appDirectory = path.dirname(backendDirectory).toLowerCase();
    const hasResources = typeof resourcesPath === "string" && path.isAbsolute(resourcesPath);
    const packaged = appDirectory.endsWith("\\app.asar") ||
      (hasResources && path.join(resourcesPath, "app").toLowerCase() === appDirectory);
    if (packaged && !hasResources) throw credentialError("DEMO_CREDENTIALS_UNAVAILABLE");
    const helper = packaged
      ? path.join(resourcesPath, "credentials", helperName)
      : path.join(backendDirectory, helperName);
    const systemDirectory = path.join(systemRoot, "System32");
    const executable = path.join(systemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
    const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", helper];
    if (["live", "demo-trading", "live-trading"].includes(credentialEnvironment)) {
      args.push("-Environment", credentialEnvironment);
    }

    const { code, stdout } = await new Promise(resolve => {
      try {
        execFile(executable, args, {
          cwd: systemDirectory, encoding: "buffer", maxBuffer: 1024,
          signal, timeout: 10_000, shell: false, windowsHide: true
        }, (error, out, err) => {
          if (Buffer.isBuffer(err)) err.fill(0);
          resolve({ code: error ? (error.code ?? "FAILED") : 0, stdout: out });
        });
      } catch {
        resolve({ code: "FAILED" });
      }
    });

    try {
      if (signal?.aborted || code === "ABORT_ERR") throw credentialError("DEMO_CREDENTIALS_CANCELED");
      // Keep these statuses in sync with the Windows helper.
      if (code === 10 && stdout?.length === 0) return null;
      if (code === 11 && stdout?.length === 0) throw credentialError("DEMO_CREDENTIALS_INVALID");
      if (code !== 0 || !Buffer.isBuffer(stdout)) throw credentialError("DEMO_CREDENTIALS_UNAVAILABLE");
      const [key, secret, trailing, ...extra] = stdout.toString("latin1").split("\n");
      if (extra.length || trailing !== "" || !token.test(key) || !token.test(secret)) {
        throw credentialError("DEMO_CREDENTIALS_INVALID");
      }
      return { key, secret };
    } finally {
      if (Buffer.isBuffer(stdout)) stdout.fill(0);
    }
  };
}

function managementError(code) {
  const text = {
    VALIDATION_ERROR: "Nieprawidłowe ustawienia połączenia API.",
    CREDENTIALS_UNAVAILABLE: "Nie można otworzyć ustawień poświadczeń Windows.",
    CREDENTIALS_CANCELED: "Anulowano konfigurację połączenia API."
  };
  return Object.assign(new Error(text[code]), { code });
}

function createAccountCredentialReader(options = {}) {
  const readers = {
    "bybit-demo": createDemoCredentialReader(options),
    live: createDemoCredentialReader({ ...options, credentialEnvironment: "live" }),
    "demo-trading": createDemoCredentialReader({ ...options, credentialEnvironment: "demo-trading" }),
    "live-trading": createDemoCredentialReader({ ...options, credentialEnvironment: "live-trading" })
  };
  const profiles = {
    live: { label: "Bybit Live", prefix: "LIVE_" },
    "demo-trading": { label: "handlu Bybit Global Demo", prefix: "DEMO_TRADING_" },
    "live-trading": { label: "handlu Bybit Global Live", prefix: "LIVE_TRADING_" }
  };
  return async function readAccountCredentials(environment, settings = {}) {
    if (typeof environment !== "string" || !Object.hasOwn(readers, environment)) throw managementError("VALIDATION_ERROR");
    try {
      return await readers[environment](settings);
    } catch (error) {
      if (environment === "bybit-demo") throw error;
      const suffix = error.code?.replace("DEMO_", "");
      const { label, prefix } = profiles[environment];
      const text = {
        CREDENTIALS_UNAVAILABLE: `Nie można odczytać klucza ${label} z Menedżera poświadczeń Windows.`,
        CREDENTIALS_INVALID: `Klucz lub sekret ${label} ma nieprawidłowy format.`,
        CREDENTIALS_CANCELED: `Anulowano odczyt klucza ${label}.`
      };
      throw Object.assign(new Error(text[suffix] ?? text.CREDENTIALS_UNAVAILABLE), {
        code: prefix + (Object.hasOwn(text, suffix) ? suffix : "CREDENTIALS_UNAVAILABLE")
      });
    }
  };
}

function createCredentialManager({
  execFile = childProcess.execFile, platform = process.platform, systemRoot = process.env.SystemRoot,
  resourcesPath = process.resourcesPath, backendDirectory = __dirname
} = {}) {
  return async function manageCredentials(environment, action, options = {}) {
    const { signal, language = "pl" } = options;
    if (!["bybit-demo", "live", "demo-trading", "live-trading"].includes(environment) || !["save", "remove", "status"].includes(action)
        || !["pl", "en"].includes(language) || Reflect.ownKeys(options).some(key => key !== "signal" && key !== "language")) {
      throw managementError("VALIDATION_ERROR");
    }
    if (signal?.aborted) throw managementError("CREDENTIALS_CANCELED");
    if (platform !== "win32" || typeof systemRoot !== "string"
        || !/^[A-Z]:\\[^\\]/i.test(systemRoot) || path.normalize(systemRoot) !== systemRoot) {
      throw managementError("CREDENTIALS_UNAVAILABLE");
    }
    const appDirectory = path.dirname(backendDirectory).toLowerCase();
    const hasResources = typeof resourcesPath === "string" && path.isAbsolute(resourcesPath);
    const packaged = appDirectory.endsWith("\\app.asar")
      || (hasResources && path.join(resourcesPath, "app").toLowerCase() === appDirectory);
    if (packaged && !hasResources) throw managementError("CREDENTIALS_UNAVAILABLE");
    const helper = packaged ? path.join(resourcesPath, "credentials", "manage-credential.ps1")
      : path.join(backendDirectory, "manage-credential.ps1");
    const systemDirectory = path.join(systemRoot, "System32");
    const file = path.join(systemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
    const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-ExecutionPolicy", "RemoteSigned",
      "-File", helper, "-Environment", environment, "-Action", action, "-Language", language];
    const { code, output } = await new Promise(resolve => {
      try {
        execFile(file, args, {
          cwd: systemDirectory, encoding: "buffer", maxBuffer: 1024, signal,
          // Hide PowerShell's console while allowing its interactive WinForms window to appear.
          timeout: action === "status" ? 10_000 : 300_000, shell: false, windowsHide: action === "status"
        }, (error, stdout, stderr) => {
          if (Buffer.isBuffer(stderr)) stderr.fill(0);
          resolve({ code: error ? error.code ?? "FAILED" : 0, output: stdout });
        });
      } catch { resolve({ code: "FAILED", output: null }); }
    });
    try {
      if (signal?.aborted || code === "ABORT_ERR") throw managementError("CREDENTIALS_CANCELED");
      if (code !== 0 || !Buffer.isBuffer(output)) throw managementError("CREDENTIALS_UNAVAILABLE");
      const text = output.toString("ascii");
      if (action === "status" && ["present\n", "missing\n"].includes(text)) return { configured: text === "present\n" };
      if (action === "save" && ["saved\n", "canceled\n"].includes(text)) return { saved: text === "saved\n" };
      if (action === "remove" && ["removed\n", "canceled\n"].includes(text)) return { removed: text === "removed\n" };
      throw managementError("CREDENTIALS_UNAVAILABLE");
    } finally {
      if (Buffer.isBuffer(output)) output.fill(0);
    }
  };
}

module.exports = {
  readDemoCredentials: createDemoCredentialReader(), createDemoCredentialReader,
  readAccountCredentials: createAccountCredentialReader(), createAccountCredentialReader,
  manageCredentials: createCredentialManager(), createCredentialManager
};
