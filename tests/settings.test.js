"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { AppSettings } = require("../backend/app-settings");

test("application language and scan parameters persist without accepting credentials or unsupported model changes", t => {
  const root = mkdtempSync(path.join(tmpdir(), "poloqp-settings-"));
  let settings = new AppSettings(root);
  t.after(() => { settings.close(); rmSync(root, { recursive: true, force: true }); });
  assert.equal(settings.snapshot().language, "pl");
  assert.equal(settings.snapshot().settings.stopPct, 2);
  settings.save({ language: "en", settings: { minTurnover: 2_000_000, analysisSize: 12 } });
  for (const invalid of [
    { secret: "do-not-save" }, { language: "de" }, { settings: { minTurnover: NaN } },
    { settings: { analysisSize: 100 } }, { settings: { maxSpreadPct: -1 } },
    { settings: { stopPct: 9 } }, JSON.parse('{"__proto__":{"language":"en"}}')
  ]) assert.throws(() => settings.save(invalid), { code: "VALIDATION_ERROR" });
  settings.close();
  settings = new AppSettings(root);
  assert.equal(settings.snapshot().language, "en");
  assert.equal(settings.snapshot().settings.minTurnover, 2_000_000);
  assert.equal(settings.snapshot().settings.analysisSize, 12);
  assert.equal(settings.snapshot().settings.maxSpreadPct, 0.2);
});

test("a saved settings record with model fields replacing scan fields is rejected on startup", t => {
  const root = mkdtempSync(path.join(tmpdir(), "poloqp-settings-corrupt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settings = new AppSettings(root);
  settings.store.save({ environment: "app-settings", language: "pl",
    settings: { stopPct: 2, takePct: 4, maxHoldMinutes: 60 } }, settings.revision, { type: "configure" });
  settings.close();
  assert.throws(() => new AppSettings(root), { code: "VALIDATION_ERROR" });
});
