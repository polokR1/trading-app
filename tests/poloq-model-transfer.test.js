"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const { PoloqTrainer, modelId } = require("../backend/poloq-trainer");
const { buildModel, validateOptions, FIVE_MIN_MS } = require("../backend/poloq-history");
const { TradingService } = require("../backend/service");

const NOW = Date.UTC(2026, 11, 2, 12);
const spec = { market: "spot", symbol: "ETHUSDT", days: 30, endDate: "2026-11-30", horizonMinutes: 15, costPct: .05 };
function trained(options = spec) {
  const checked = validateOptions(options, NOW);
  const buckets = new Map();
  for (let time = checked.start, index = 0; time < checked.endExclusive; time += FIVE_MIN_MS, index++) {
    buckets.set(time, { time, flowTrades: 50, flowBuyUsdt: 85_000, flowSellUsdt: 15_000,
      lastAt: time + FIVE_MIN_MS - 1, lastPrice: 100 * Math.exp(index / 1000) });
  }
  return { ...buildModel(checked, buckets, NOW - 60000), historicalTrades: 500000 };
}
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "poloqp-model-exchange-"));
  const options = { now: () => NOW };
  let trainer = new PoloqTrainer(root, options);
  t.after(() => { trainer.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, get trainer() { return trainer; }, reload() { trainer.close(); trainer = new PoloqTrainer(root, options); } };
}
function seed(trainer, models) {
  const state = { environment: "poloq-history", models };
  trainer.revision = trainer.store.save(state, trainer.revision, { type: "historical-model" });
  trainer.state = state;
}
function resign(bundle) {
  return { ...bundle, sha256: createHash("sha256").update(JSON.stringify(bundle.model)).digest("hex") };
}

test("a trained model can be shared between installations; importing is idempotent and does not grant Live authority", t => {
  const source = setup(t), receiver = setup(t);
  const model = trained(), id = modelId(model);
  seed(source.trainer, [model]);
  const bundle = source.trainer.exportModel(id);
  assert.equal(bundle.format, "poloqp-trained-model");
  assert.equal(bundle.version, 1);
  assert.equal(bundle.model.symbol, spec.symbol);
  assert.equal(bundle.model.origin, undefined);
  assert.match(bundle.sha256, /^[a-f0-9]{64}$/);
  const received = receiver.trainer.importModel(JSON.parse(JSON.stringify(bundle)));
  assert.equal(received.models[0].id, id);
  assert.equal(received.models[0].origin, "imported");
  const group = model.byHour.find(row => row.kind === "weekday" && row.ready && row.side === "long");
  assert.ok(group);
  const at = Date.UTC(2026, 11, 3, group.hour);
  const imbalance = group.strength === "high" ? .7 : .4;
  assert.ok(receiver.trainer.grade(spec.market, spec.symbol, "long", at, imbalance, .05)?.ready);
  const trace = {};
  assert.equal(receiver.trainer.grade(spec.market, spec.symbol, "long", at, imbalance, .05, { localOnly: true }, trace), null);
  assert.match(trace.modelReason, /lokaln/i);
  receiver.reload();
  assert.equal(receiver.trainer.snapshot().models[0].origin, "imported");
  const revision = receiver.trainer.revision;
  receiver.trainer.importModel(bundle);
  assert.equal(receiver.trainer.revision, revision);
  assert.deepEqual(receiver.trainer.exportModel(id), bundle);
  assert.equal(source.trainer.snapshot().models[0].origin, "local");
});

test("Spot model reports can preserve the historical short direction even though Spot orders are long only", t => {
  const f = setup(t);
  const checked = validateOptions(spec, NOW);
  const buckets = new Map();
  for (let time = checked.start, index = 0; time < checked.endExclusive; time += FIVE_MIN_MS, index++) {
    buckets.set(time, { time, flowTrades: 50, flowBuyUsdt: 15_000, flowSellUsdt: 85_000,
      lastAt: time + FIVE_MIN_MS - 1, lastPrice: 100 * Math.exp(-index / 1000) });
  }
  const model = buildModel(checked, buckets, NOW - 1000);
  assert.ok(model.byHour.some(row => row.side === "short"));
  seed(f.trainer, [model]);
  assert.ok(f.trainer.exportModel(modelId(model)).model.byHour.some(row => row.side === "short"));
});

test("model files reject tampered, oversized, forged or inconsistent records without replacing local work", t => {
  const f = setup(t), model = trained(), id = modelId(model);
  seed(f.trainer, [model]);
  const bundle = f.trainer.exportModel(id);
  for (const mutate of [
    b => { b.model.symbol = "BTCUSDT"; return b; },
    b => { b.model.byHour[0].ready = !b.model.byHour[0].ready; return resign(b); },
    b => { b.model.trainSamples = 0; return resign(b); },
    b => { b.model.byTime.push(b.model.byTime[0]); return resign(b); },
    b => { b.model.origin = "local"; return resign(b); },
    b => { b.model.generatedAt = NOW + 86400000; return resign(b); },
    b => { b.model.note += "x".repeat(2 * 1024 * 1024); return resign(b); },
    b => { b.model.byTime[0].priceUpRate = 1.5; return resign(b); }
  ]) {
    assert.throws(() => f.trainer.importModel(mutate(structuredClone(bundle))), { code: "VALIDATION_ERROR" });
    assert.equal(f.trainer.snapshot().models[0].origin, "local");
    assert.equal(f.trainer.snapshot().models[0].id, id);
  }
  const revision = f.trainer.revision;
  f.trainer.importModel(bundle);
  assert.equal(f.trainer.revision, revision);
});

test("model export/import is available through the real shared service without turning on trading", async t => {
  const f = setup(t);
  const model = trained();
  seed(f.trainer, [model]);
  const service = new TradingService(f.root, { now: () => NOW });
  try {
    const bundle = await service.dispatch({ type: "poloqModelExport", modelId: modelId(model) });
    assert.equal(bundle.model.symbol, model.symbol);
    assert.equal((await service.dispatch({ type: "poloqModelImport", bundle })).models.length, 1);
    assert.equal(service.exchangeTrading.isActive("live-trading", "spot"), false);
  } finally { service.close(); }
});
