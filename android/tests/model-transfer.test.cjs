"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, relative, isAbsolute } = require("node:path");
const { PoloqTrainer, modelId } = require("../../backend/poloq-trainer");
const { buildModel, validateOptions, FIVE_MIN_MS } = require("../../backend/poloq-history");
const { createPaperRuntime } = require("../src/main/js/android-paper.cjs");

test("a desktop Poloq model JSON can be imported and exported by Android without starting trading", t => {
  const temp = tmpdir();
  const source = mkdtempSync(join(temp, "poloqp-share-source-"));
  const destination = mkdtempSync(join(temp, "poloqp-share-android-"));
  const cleanup = root => {
    const path = relative(temp, root);
    assert.ok(path && !path.startsWith("..") && !isAbsolute(path));
    rmSync(root, { recursive: true, force: true });
  };
  const now = Date.now();
  const options = validateOptions({ market: "spot", symbol: "ETHUSDT", days: 7,
    endDate: new Date(now - 3 * 86400000).toISOString().slice(0, 10), horizonMinutes: 15, costPct: .05 }, now);
  const buckets = new Map();
  for (let time = options.start, i = 0; time < options.endExclusive; time += FIVE_MIN_MS, i++) {
    buckets.set(time, { time, flowTrades: 50, flowBuyUsdt: 85_000, flowSellUsdt: 15_000,
      lastAt: time + FIVE_MIN_MS - 1, lastPrice: 100 * Math.exp(i / 1000) });
  }
  const model = { ...buildModel(options, buckets, now - 60000), historicalTrades: 500_000 };
  const id = modelId(model);
  const trainer = new PoloqTrainer(source, { now: () => now });
  const next = { environment: "poloq-history", models: [model] };
  trainer.revision = trainer.store.save(next, trainer.revision, { type: "historical-model" });
  trainer.state = next;
  const bundle = trainer.exportModel(id);
  const fileText = JSON.stringify(bundle);
  const fetch = async () => { assert.fail("Model sharing must not make network requests"); };
  let receiver = createPaperRuntime(destination, { backend: join(__dirname, "../../backend"), fetch });
  t.after(() => {
    trainer.close();
    receiver.close();
    cleanup(source);
    cleanup(destination);
  });
  const imported = receiver.modelImport(JSON.parse(fileText));
  assert.equal(imported.models[0].id, id);
  assert.equal(imported.models[0].origin, "imported");
  assert.equal(imported.models[0].market, "spot");
  assert.equal(Object.hasOwn(imported.models[0], "byHour"), false, "Android status remains a bounded summary");
  assert.deepEqual(receiver.modelExport(id), bundle);
  assert.equal(receiver.liveActive(), false);
  assert.equal(receiver.snapshot().spot.running, false);
  assert.equal(receiver.snapshot().futures.running, false);
  const tampered = structuredClone(bundle);
  tampered.model.symbol = "BTCUSDT";
  assert.throws(() => receiver.modelImport(tampered), { code: "VALIDATION_ERROR" });
  receiver.close();
  receiver = createPaperRuntime(destination, { backend: join(__dirname, "../../backend"), fetch });
  assert.equal(receiver.trainingStatus().models[0].origin, "imported");
  assert.deepEqual(receiver.modelExport(id), bundle);
  assert.equal(receiver.liveActive(), false);
});
