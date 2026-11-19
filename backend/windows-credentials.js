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
  backendDirectory = __dirname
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

module.exports = { readDemoCredentials: createDemoCredentialReader(), createDemoCredentialReader };
