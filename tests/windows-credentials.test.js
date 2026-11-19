"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createDemoCredentialReader, readDemoCredentials } = require("../backend/windows-credentials");

const systemRoot = "D:\\Windows";
const backendDirectory = "C:\\Dev Workspace\\trading\\backend";
const resourcesPath = "C:\\Program Files\\PoloqP\\resources";
const options = { platform: "win32", systemRoot, backendDirectory };

function createReader(reply, overrides = {}) {
  const calls = [];
  const read = createDemoCredentialReader({
    ...options,
    ...overrides,
    execFile(file, args, settings, callback) {
      calls.push({ file, args, settings });
      reply(callback, settings);
    }
  });
  return { read, calls };
}

const missing = callback => callback({ code: 10 }, Buffer.alloc(0), Buffer.alloc(0));

test("uses the absolute Windows executable and a bounded private pipe for the adjacent helper", async () => {
  assert.equal(typeof readDemoCredentials, "function");
  const stdout = Buffer.from("fake-key\nfake-secret!~\n");
  const stderr = Buffer.from("private diagnostics");
  const { read, calls } = createReader(callback => callback(null, stdout, stderr));
  assert.deepEqual(await read(), { key: "fake-key", secret: "fake-secret!~" });
  assert.equal(calls.length, 1);
  const [{ file, args, settings }] = calls;
  assert.equal(file, "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.deepEqual(args, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", `${backendDirectory}\\read-demo-credential.ps1`]);
  assert.equal(settings.shell, false);
  assert.equal(settings.windowsHide, true);
  assert.equal(settings.encoding, "buffer");
  assert.ok(settings.timeout > 0 && settings.timeout <= 10_000);
  assert.ok(settings.maxBuffer >= 258 && settings.maxBuffer <= 4096);
  assert.ok(stdout.every(byte => byte === 0));
  assert.ok(stderr.every(byte => byte === 0));
});

test("installed builds use the helper in resources and never attempt to open a helper in ASAR", async () => {
  for (const directory of ["app.asar", "app"]) {
    const { read, calls } = createReader(missing, {
      backendDirectory: `${resourcesPath}\\${directory}\\backend`,
      resourcesPath
    });
    assert.equal(await read(), null);
    assert.equal(calls[0].args.at(-1), `${resourcesPath}\\credentials\\read-demo-credential.ps1`);
  }

  const { read, calls } = createReader(missing, { backendDirectory: `${resourcesPath}\\app.asar\\backend` });
  await assert.rejects(read(), { code: "DEMO_CREDENTIALS_UNAVAILABLE" });
  assert.equal(calls.length, 0);
});

test("rejects unsupported systems and ambiguous executable paths without spawning a process", async () => {
  for (const overrides of [
    { platform: "linux" }, { systemRoot: "" }, { systemRoot: "D:Windows" },
    { systemRoot: "\\Windows" }, { systemRoot: "\\\\server\\share\\Windows" },
    { systemRoot: "D:\\Windows\\..\\Users\\name" }
  ]) {
    const { read, calls } = createReader(missing, overrides);
    await assert.rejects(read(), { code: "DEMO_CREDENTIALS_UNAVAILABLE" });
    assert.equal(calls.length, 0);
  }
});

test("only a clean missing-entry status resolves to null", async () => {
  const { read } = createReader(missing);
  assert.equal(await read(), null);
  const incorrect = createReader(callback => callback({ code: 10 }, Buffer.from("unexpected"), Buffer.alloc(0)));
  await assert.rejects(incorrect.read(), { code: "DEMO_CREDENTIALS_UNAVAILABLE" });
  const invalid = createReader(callback => callback({ code: 11 }, Buffer.alloc(0), Buffer.alloc(0)));
  await assert.rejects(invalid.read(), { code: "DEMO_CREDENTIALS_INVALID" });
});

test("rejects malformed output without propagating any credential text", async () => {
  for (const payload of [
    "", "key\nsecret", "key\nsecret\n\n", "key\nsecret\nmore\n", "\nsecret\n", "key\n\n", "key\nsecret \n",
    "key\nsecret\r\n", "key\nsecret\0\n", "key\nł\n", `key\n${"a".repeat(129)}\n`
  ]) {
    const { read } = createReader(callback => callback(null, Buffer.from(payload), Buffer.alloc(0)));
    await assert.rejects(read(), {
      code: "DEMO_CREDENTIALS_INVALID",
      message: "Wpis Bybit Demo ma nieprawidłowy klucz lub sekret."
    });
  }
});

test("hides launcher, timeout, output limit and helper diagnostics", async () => {
  const privateDiagnostic = "private error with fake credentials";
  const failure = { code: "DEMO_CREDENTIALS_UNAVAILABLE", message: "Nie można odczytać wpisu Bybit Demo z Menedżera poświadczeń Windows." };
  const synchronous = createReader(() => { throw new Error(privateDiagnostic); });
  await assert.rejects(synchronous.read(), failure);
  for (const code of ["ENOENT", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", 12, null]) {
    const stderr = Buffer.from(privateDiagnostic);
    const { read } = createReader(callback => callback(Object.assign(new Error(privateDiagnostic), { code }), Buffer.alloc(0), stderr));
    await assert.rejects(read(), failure);
    assert.ok(stderr.every(byte => byte === 0));
  }
});

test("honors abortion before launch and during an active read", async () => {
  const controller = new AbortController();
  const { read, calls } = createReader((callback, { signal }) => {
    signal.addEventListener("abort", () => {
      callback(Object.assign(new Error("private cancellation"), { code: "ABORT_ERR" }), Buffer.alloc(0), Buffer.alloc(0));
    }, { once: true });
  });
  const pendingRead = read({ signal: controller.signal });
  assert.equal(calls[0].settings.signal, controller.signal);
  controller.abort();
  await assert.rejects(pendingRead, { code: "DEMO_CREDENTIALS_CANCELED" });
  await assert.rejects(read({ signal: controller.signal }), { code: "DEMO_CREDENTIALS_CANCELED" });
  assert.equal(calls.length, 1);
});
