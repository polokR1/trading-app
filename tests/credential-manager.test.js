"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createAccountCredentialReader, createCredentialManager } = require("../backend/windows-credentials");

const platformOptions = {
  platform: "win32", systemRoot: "D:\\Windows", backendDirectory: "C:\\Trading App\\backend"
};
const manager = (respond, overrides = {}) => {
  const calls = [];
  const run = createCredentialManager({ ...platformOptions, ...overrides, execFile(file, args, options, callback) {
    calls.push({ file, args, options });
    respond(callback, options);
  } });
  return { run, calls };
};

test("credential manager passes only fixed environment, action and language into the native dialog", async () => {
  const output = Buffer.from("saved\n");
  const diagnostics = Buffer.from("sensitive");
  const { run, calls } = manager(callback => callback(null, output, diagnostics));
  assert.deepEqual(await run("live", "save", { language: "en" }), { saved: true });
  const [{ file, args, options }] = calls;
  assert.equal(file, "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, false);
  const windowStyle = args.indexOf("-WindowStyle");
  assert.ok(windowStyle >= 0);
  assert.equal(args[windowStyle + 1], "Hidden");
  assert.ok(args.includes("-STA"));
  assert.deepEqual(args.slice(-6), ["-Environment", "live", "-Action", "save", "-Language", "en"]);
  assert.ok(output.every(byte => byte === 0));
  assert.ok(diagnostics.every(byte => byte === 0));
});

test("native cancellation preserves the existing credential and status never exposes key data", async () => {
  for (const [action, text, expected] of [
    ["save", "canceled\n", { saved: false }],
    ["remove", "canceled\n", { removed: false }],
    ["remove", "removed\n", { removed: true }],
    ["status", "present\n", { configured: true }],
    ["status", "missing\n", { configured: false }]
  ]) {
    const { run } = manager(callback => callback(null, Buffer.from(text), Buffer.alloc(0)));
    assert.deepEqual(await run("bybit-demo", action), expected);
  }
});

test("only background credential status checks hide every child window", async () => {
  const { run, calls } = manager(callback => callback(null, Buffer.from("missing\n"), Buffer.alloc(0)));
  await run("live", "status");
  assert.equal(calls[0].options.windowsHide, true);
});

test("credential manager rejects arbitrary arguments and never returns helper diagnostic text", async () => {
  const { run, calls } = manager(callback => callback(null, Buffer.from("saved\n"), Buffer.alloc(0)));
  for (const [environment, action, options] of [
    ["paper", "save"], ["live", "https://example.com"], ["live", "save", { language: "fr" }],
    ["live", "save", { language: "pl", apiKey: "forbidden" }]
  ]) await assert.rejects(run(environment, action, options), { code: "VALIDATION_ERROR" });
  assert.equal(calls.length, 0);
  const secret = "never disclose this diagnostic";
  const broken = manager(callback => callback({ code: 12 }, Buffer.from(secret), Buffer.from(secret)));
  await assert.rejects(broken.run("live", "save"), error => error.code === "CREDENTIALS_UNAVAILABLE" && !error.message.includes(secret));
  const malformed = manager(callback => callback(null, Buffer.from("saved\nkey\n"), Buffer.alloc(0)));
  await assert.rejects(malformed.run("live", "save"), { code: "CREDENTIALS_UNAVAILABLE" });
});

test("Live reader selects only the Live target and maps errors without disclosing credentials", async () => {
  const calls = [];
  const read = createAccountCredentialReader({ ...platformOptions, execFile(file, args, options, callback) {
    calls.push(args);
    callback({ code: 10 }, Buffer.alloc(0), Buffer.alloc(0));
  } });
  assert.equal(await read("live"), null);
  assert.deepEqual(calls[0].slice(-2), ["-Environment", "live"]);
  assert.equal(await read("bybit-demo"), null);
  assert.ok(calls[1].at(-1).endsWith("read-demo-credential.ps1"));
  await assert.rejects(read("paper"), { code: "VALIDATION_ERROR" });
});

test("packaged credential management uses external helper resources and honors cancellation", async () => {
  const resourcesPath = "C:\\Apps\\PoloqP\\resources";
  const { run, calls } = manager(callback => callback(null, Buffer.from("missing\n"), Buffer.alloc(0)), {
    backendDirectory: resourcesPath + "\\app.asar\\backend", resourcesPath
  });
  await run("live", "status");
  assert.ok(calls[0].args.includes(resourcesPath + "\\credentials\\manage-credential.ps1"));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(run("live", "save", { signal: controller.signal }), { code: "CREDENTIALS_CANCELED" });
  assert.equal(calls.length, 1);
});

test("closing the engine cancels an open native dialog without treating it as a successful save", async () => {
  const controller = new AbortController();
  const stdout = Buffer.from("saved\n");
  const { run, calls } = manager((callback, { signal }) => {
    signal.addEventListener("abort", () => callback({ code: "ABORT_ERR" }, stdout, Buffer.alloc(0)), { once: true });
  });
  const pending = run("live", "save", { signal: controller.signal });
  assert.equal(calls[0].options.signal, controller.signal);
  controller.abort();
  await assert.rejects(pending, { code: "CREDENTIALS_CANCELED" });
  assert.ok(stdout.every(byte => byte === 0));
});

test("unsupported hosts and absent packaged resources cannot launch credential management", async () => {
  for (const overrides of [
    { platform: "linux" }, { systemRoot: "D:Windows" },
    { backendDirectory: "C:\\Apps\\resources\\app.asar\\backend", resourcesPath: undefined }
  ]) {
    const { run, calls } = manager(() => assert.fail("Must not spawn"), overrides);
    await assert.rejects(run("live", "status"), { code: "CREDENTIALS_UNAVAILABLE" });
    assert.equal(calls.length, 0);
  }
  const read = createAccountCredentialReader({ ...platformOptions, execFile(_file, _args, _settings, callback) {
    callback({ code: 11 }, Buffer.alloc(0), Buffer.alloc(0));
  } });
  await assert.rejects(read("live"), { code: "LIVE_CREDENTIALS_INVALID" });
});

test("Demo trading credentials have an explicit profile distinct from read-only Demo and Live", async () => {
  const calls = [];
  const read = createAccountCredentialReader({ ...platformOptions, execFile(_file, args, _options, callback) {
    calls.push(args);
    callback({ code: 10 }, Buffer.alloc(0), Buffer.alloc(0));
  } });
  assert.equal(await read("demo-trading"), null);
  assert.deepEqual(calls[0].slice(-2), ["-Environment", "demo-trading"]);
  assert.equal(await read("bybit-demo"), null);
  assert.ok(calls[1].at(-1).endsWith("read-demo-credential.ps1"));
  assert.equal(await read("live"), null);
  assert.deepEqual(calls[2].slice(-2), ["-Environment", "live"]);
  await assert.rejects(read("demo-trading/../../live"), { code: "VALIDATION_ERROR" });
  await assert.rejects(read(["demo-trading"]), { code: "VALIDATION_ERROR" });
  await assert.rejects(read({ toString: () => "live" }), { code: "VALIDATION_ERROR" });
  assert.equal(calls.length, 3);
});

test("Demo trading manager permits bounded status, save and cancellation without exposing credentials", async () => {
  for (const [action, text, expected] of [
    ["status", "missing\n", { configured: false }],
    ["status", "present\n", { configured: true }],
    ["save", "canceled\n", { saved: false }],
    ["remove", "canceled\n", { removed: false }]
  ]) {
    const { run, calls } = manager(callback => callback(null, Buffer.from(text), Buffer.alloc(0)));
    assert.deepEqual(await run("demo-trading", action), expected);
    assert.deepEqual(calls[0].args.slice(-6), ["-Environment", "demo-trading", "-Action", action, "-Language", "pl"]);
  }
  const invalid = createAccountCredentialReader({ ...platformOptions, execFile(_file, _args, _settings, callback) {
    callback({ code: 11 }, Buffer.alloc(0), Buffer.alloc(0));
  } });
  await assert.rejects(invalid("demo-trading"), { code: "DEMO_TRADING_CREDENTIALS_INVALID" });
  const unavailable = createAccountCredentialReader({ ...platformOptions, execFile(_file, _args, _settings, callback) {
    callback({ code: 12 }, Buffer.from("private key diagnostic"), Buffer.alloc(0));
  } });
  await assert.rejects(unavailable("demo-trading"), error => error.code === "DEMO_TRADING_CREDENTIALS_UNAVAILABLE"
    && !error.message.includes("private"));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(invalid("demo-trading", { signal: controller.signal }), { code: "DEMO_TRADING_CREDENTIALS_CANCELED" });
});

test("Live trading and the account viewer use distinct native credential profiles", async () => {
  const calls = [];
  const read = createAccountCredentialReader({ ...platformOptions, execFile(_file, args, _settings, callback) {
    calls.push(args.slice(-2));
    callback({ code: 10 }, Buffer.alloc(0), Buffer.alloc(0));
  } });
  assert.equal(await read("live"), null);
  assert.equal(await read("live-trading"), null);
  assert.deepEqual(calls, [["-Environment", "live"], ["-Environment", "live-trading"]]);
  const { run, calls: managerCalls } = manager(callback => callback(null, Buffer.from("missing\n"), Buffer.alloc(0)));
  assert.deepEqual(await run("live-trading", "status"), { configured: false });
  assert.deepEqual(managerCalls[0].args.slice(-6), ["-Environment", "live-trading", "-Action", "status", "-Language", "pl"]);
});

test("native helpers map both trading keys to fixed targets and show the required permissions", () => {
  for (const filename of ["read-demo-credential.ps1", "manage-credential.ps1"]) {
    const source = fs.readFileSync(path.join(__dirname, "..", "backend", filename), "utf8");
    assert.match(source, /PoloqP\/BybitDemo\/Trading/);
    assert.match(source, /PoloqP\/BybitDemo\/ReadOnly/);
    assert.match(source, /PoloqP\/BybitLive\/ReadOnly/);
    assert.match(source, /PoloqP\/BybitLive\/Trading/);
    assert.match(source, /ValidateSet\('bybit-demo', 'live', 'demo-trading', 'live-trading'\)/);
  }
  const dialog = fs.readFileSync(path.join(__dirname, "..", "backend", "manage-credential.ps1"), "utf8");
  assert.match(dialog, /Spot Trade/);
  assert.match(dialog, /Demo uses virtual funds/);
  assert.match(dialog, /Contract Trade/);
  assert.match(dialog, /Bybit Global Demo/);
});
