"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { TradingService } = require("../backend/service");

for (const [environment, code, expected] of [
  ["bybit-demo", "DEMO_KEY_ENVIRONMENT", "Klucz nie pasuje do Bybit Demo. Utwórz osobny klucz w Bybit → Demo Trading → API. Klucz Live nie działa w Demo."],
  ["live", "LIVE_KEY_ENVIRONMENT", "Bybit Live nie zaakceptował klucza. Sprawdź, czy klucz jest poprawny i pochodzi z właściwego środowiska Live oraz regionu konta."]
]) {
  test(environment + " shows safe environment-specific instructions after a rejected key", async t => {
    const root = mkdtempSync(path.join(tmpdir(), "poloqp-key-environment-"));
    const rejectKey = async () => { throw Object.assign(new Error("private provider response"), { code }); };
    const service = new TradingService(root, {
      readCredentials: async () => ({ key: "test-key", secret: "test-secret" }),
      readAccountCredentials: async () => ({ key: "test-key", secret: "test-secret" }),
      bybit: { demoAccount: rejectKey, liveAccount: rejectKey }
    });
    t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
    service.dispatch({ type: "refreshAccount", environment });
    for (let step = 0; step < 3; step++) {
      await new Promise(resolve => setImmediate(resolve));
      service.tick();
    }
    const snapshot = service.snapshot(environment);
    const read = snapshot.accountRead ?? snapshot.demo;
    assert.equal(read.status, "unavailable");
    assert.equal(read.message, expected);
    assert.equal(read.account, null);
    assert.doesNotMatch(JSON.stringify(snapshot), /private provider|test-key|test-secret/);
  });
}

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "poloqp-operations-"));
  const time = Date.now();
  let configured = false;
  let lookups = 0;
  let readCount = 0;
  let historyCount = 0;
  let failHistory = false;
  const service = new TradingService(root, {
    now: () => time,
    readAccountCredentials: async environment => {
      assert.equal(environment, "live");
      lookups++;
      return configured ? { key: "private-key", secret: "private-secret" } : null;
    },
    manageCredentials: async (environment, action) => {
      assert.ok(["live", "bybit-demo"].includes(environment));
      if (action === "status") return { configured };
      configured = action === "save";
      return action === "save" ? { saved: true } : { removed: true };
    },
    bybit: {
      liveAccount: async credentials => {
        assert.equal(credentials.secret, "private-secret");
        readCount++;
        return { time, equityUsd: "500", coins: [], positions: [] };
      },
      spotCandles: async symbol => {
        historyCount++;
        if (failHistory) throw new Error("private diagnostic must not reach UI");
        return { time, candles: [{ time: time - 900000, open: 100, high: 101, low: 99, close: 100, turnover: 1000 }] };
      }
    }
  });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, service, get lookups() { return lookups; }, get readCount() { return readCount; },
    get historyCount() { return historyCount; }, failHistory() { failHistory = true; },
    dispatch: (type, rest = {}) => service.dispatch({ type, ...rest }),
    async settle() {
      for (let step = 0; step < 3; step++) {
        await new Promise(resolve => setImmediate(resolve));
        service.tick();
      }
    }
  };
}

test("private Live data requires a saved read-only connection and keys never enter snapshots", async t => {
  const f = fixture(t);
  const env = { environment: "live" };
  f.dispatch("connectionStatus", env);
  await f.settle();
  assert.equal(f.dispatch("connectionStatus", env).configured, false);
  assert.equal(f.lookups, 0);
  assert.equal(f.dispatch("refreshAccount", env).accountRead.status, "refreshing");
  await f.settle();
  assert.equal(f.service.snapshot("live").accountRead.status, "unavailable");
  assert.equal(f.readCount, 0);
  assert.equal(f.dispatch("manageConnection", { ...env, action: "save" }).status, "editing");
  await f.settle();
  assert.equal(f.dispatch("connectionStatus", env).configured, true);
  f.service.appOperations.liveSlot.nextAt = 0;
  f.dispatch("refreshAccount", env);
  await f.settle();
  const snapshot = f.service.snapshot("live");
  assert.equal(snapshot.accountRead.status, "ready");
  assert.equal(snapshot.accountRead.account.equityUsd, "500");
  assert.equal(snapshot.accounts, null);
  assert.equal(snapshot.capabilities.canTrade, false);
  assert.equal(f.readCount, 1);
  assert.ok(!JSON.stringify(snapshot).includes("private-"));
  f.dispatch("manageConnection", { ...env, action: "remove" });
  await f.settle();
  assert.equal(f.dispatch("connectionStatus", env).configured, false);
  assert.equal(f.service.snapshot("live").accountRead.account, null);
});

test("chart history uses bounded symbols, deduplicates calls, caches results and sanitizes failures", async t => {
  const f = fixture(t);
  const [first, second] = await Promise.all([
    f.dispatch("marketHistory", { symbol: "BTCUSDT" }),
    f.dispatch("marketHistory", { symbol: "BTCUSDT" })
  ]);
  assert.deepEqual(first, second);
  assert.equal(first.symbol, "BTCUSDT");
  assert.equal(f.historyCount, 1);
  await f.dispatch("marketHistory", { symbol: "BTCUSDT" });
  assert.equal(f.historyCount, 1);
  assert.throws(() => f.dispatch("marketHistory", { symbol: "../../secret" }), { code: "VALIDATION_ERROR" });
  assert.throws(() => f.dispatch("marketHistory", { symbol: "ETHUSDT", endpoint: "https://example.com" }), { code: "VALIDATION_ERROR" });
  f.failHistory();
  await assert.rejects(f.dispatch("marketHistory", { symbol: "ETHUSDT" }), error => {
    assert.equal(error.code, "MARKET_UNAVAILABLE");
    assert.ok(!error.message.includes("private"));
    return true;
  });
  assert.equal(f.service.fault, false);
});

test("language can change during scanning while scan parameters require a pause", t => {
  const f = fixture(t);
  f.dispatch("autoStart", { environment: "paper-auto" });
  assert.equal(f.dispatch("saveAppSettings", { patch: { language: "en" } }).language, "en");
  assert.equal(f.dispatch("saveAppSettings", { patch: {
    language: "pl", settings: { minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize: 8 }
  } }).language, "pl");
  assert.throws(() => f.dispatch("saveAppSettings", { patch: { settings: { analysisSize: 12 } } }), { code: "VALIDATION_ERROR" });
  f.dispatch("autoStop", { environment: "paper-auto" });
  assert.equal(f.dispatch("saveAppSettings", { patch: { settings: { analysisSize: 12 } } }).settings.analysisSize, 12);
  assert.throws(() => f.dispatch("manageConnection", { environment: "paper", action: "save" }), { code: "VALIDATION_ERROR" });
  f.dispatch("manageConnection", { environment: "bybit-demo", action: "save" });
  assert.throws(() => f.dispatch("refreshAccount", { environment: "bybit-demo" }), { code: "QUOTE_WAIT" });
  assert.throws(() => f.dispatch("refreshDemo", { environment: "bybit-demo" }), { code: "QUOTE_WAIT" });
});
