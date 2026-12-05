"use strict";

const { createHash } = require("node:crypto");
const { MODEL_VERSION, validateOptions } = require("./poloq-history");

const FORMAT = "poloqp-trained-model";
const MAX_MODEL_FILE_BYTES = 2 * 1024 * 1024;
const MODEL_FIELDS = ["version", "market", "symbol", "days", "endDate", "horizonMinutes", "costPct",
  "generatedAt", "startAt", "endAt", "totalSamples", "trainSamples", "testSamples", "trainNetPct", "testNetPct",
  "testWinRate", "validatedGroups", "byTime", "byHour", "byWeekHour", "note", "historicalTrades", "kind"];
const GROUP_FIELDS = ["key", "kind", "hour", "side", "strength", "trainSamples", "testSamples",
  "trainNetPct", "testNetPct", "testWins", "testWinRate", "movementSamples", "priceChangePct", "priceUpRate", "ready", "edgeNetPct"];
const GROUP_SPECS = [
  ["byTime", 32, 12, 8],
  ["byHour", 192, 6, 4],
  ["byWeekHour", 672, 6, 4]
];
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const onlyFields = (value, fields) => plain(value) && Reflect.ownKeys(value).every(key => fields.includes(key));
const count = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;
const number = value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e9;
const rate = n => number(n) && n >= 0 && n <= 1;
const meanValid = (value, samples) => samples === 0 ? value === null : number(value);
const equal = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const digest = model => createHash("sha256").update(JSON.stringify(model)).digest("hex");

function invalid(message = "Plik modelu ma uszkodzone lub nieobsługiwane dane.") {
  return Object.assign(new Error(message), { code: "VALIDATION_ERROR" });
}

function checkedGroup(row, model, table, minTrain, minTest) {
  if (!onlyFields(row, GROUP_FIELDS) || Reflect.ownKeys(row).length !== GROUP_FIELDS.length
      || typeof row.kind !== "string" || !(table === "byWeekHour" ? /^day-[0-6]$/.test(row.kind) : ["weekday", "weekend"].includes(row.kind))
      || !count(row.hour, 23) || (table === "byTime" && row.hour % 6 !== 0)
      || !["long", "short"].includes(row.side) || (model.market === "spot" && model.horizonMinutes < 15 && row.side === "short")
      || !["medium", "high"].includes(row.strength)
      || row.key !== [row.kind, row.hour, row.side, row.strength].join("/")
      || !count(row.trainSamples, model.trainSamples) || !count(row.testSamples, model.testSamples)
      || !count(row.movementSamples, model.totalSamples) || row.movementSamples === 0
      || row.movementSamples < row.trainSamples + row.testSamples
      || !meanValid(row.trainNetPct, row.trainSamples) || !meanValid(row.testNetPct, row.testSamples)
      || !count(row.testWins, row.testSamples)
      || (row.testSamples === 0 ? row.testWinRate !== null : !rate(row.testWinRate) || !equal(row.testWinRate, row.testWins / row.testSamples))
      || !number(row.priceChangePct) || !rate(row.priceUpRate)) throw invalid();
  const ready = model.days > 1 && row.trainSamples >= minTrain && row.testSamples >= minTest
    && row.trainNetPct > 0 && row.testNetPct > 0 && row.testWins / row.testSamples > .55;
  if (row.ready !== ready || (ready ? !number(row.edgeNetPct) || !equal(row.edgeNetPct, Math.min(row.trainNetPct, row.testNetPct, 2))
    : row.edgeNetPct !== null)) throw invalid();
  return Object.fromEntries(GROUP_FIELDS.map(field => [field, row[field]]));
}

function normalizeModel(value, now, stored = false) {
  if (!onlyFields(value, stored ? [...MODEL_FIELDS, "origin"] : MODEL_FIELDS) || value.version !== MODEL_VERSION
      || !Number.isSafeInteger(value.generatedAt) || value.generatedAt > now + 300000) throw invalid("Nieobsługiwana wersja lub data modelu.");
  const { market, symbol, days, endDate, horizonMinutes, costPct } = value;
  const options = validateOptions({ market, symbol, days, endDate, horizonMinutes, costPct }, value.generatedAt);
  const maxSamples = days * Math.floor(1440 / horizonMinutes);
  const historicalTrades = stored ? value.historicalTrades ?? 0 : value.historicalTrades;
  const maxRecords = days * 12_000_000;
  if (value.startAt !== options.start || value.endAt !== options.endExclusive || value.generatedAt < value.endAt
      || !count(historicalTrades, maxRecords) || !count(value.totalSamples, maxSamples) || value.totalSamples < 6
      || !count(value.trainSamples, value.totalSamples) || !count(value.testSamples, value.totalSamples)
      || value.testSamples !== value.totalSamples - Math.floor(value.totalSamples * .7)
      || value.trainSamples + value.testSamples > value.totalSamples
      || !meanValid(value.trainNetPct, value.trainSamples) || !meanValid(value.testNetPct, value.testSamples)
      || !rate(value.testWinRate) || !count(value.validatedGroups, 896)
      || typeof value.note !== "string" || value.note.length > 500
      || (horizonMinutes < 15 ? value.kind !== "scalping" : value.kind !== undefined)) throw invalid();
  const model = {};
  for (const field of MODEL_FIELDS) {
    if (field === "historicalTrades") model[field] = historicalTrades;
    else if (Object.hasOwn(value, field)) model[field] = value[field];
  }
  // Package metadata contains only the fixed training description, never user data or arbitrary annotations.
  model.note = horizonMinutes < 15 ? "Scalping — raport obserwacyjny przepływu 15/60 s i wyniku po 1/3/5 min. Bez arkusza zleceń, SL/TP i rzeczywistych wykonań. Nie uruchamia wejść Poloq ani Live."
    : "Model obserwacyjny na podstawie agresywnych transakcji. Podział chronologiczny z embargo nie eliminuje ryzyka przeuczenia.";
  if (!stored && value.note !== model.note) throw invalid();
  let readyGroups = 0;
  for (const [table, limit, minTrain, minTest] of GROUP_SPECS) {
    if (!Array.isArray(value[table]) || value[table].length === 0 || value[table].length > limit) throw invalid();
    const rows = value[table].map(row => checkedGroup(row, model, table, minTrain, minTest));
    if (new Set(rows.map(row => row.key)).size !== rows.length) throw invalid();
    const sums = rows.reduce((a, row) => ({ train: a.train + row.trainSamples, test: a.test + row.testSamples,
      movement: a.movement + row.movementSamples, wins: a.wins + row.testWins,
      trainNet: a.trainNet + (row.trainNetPct ?? 0) * row.trainSamples,
      testNet: a.testNet + (row.testNetPct ?? 0) * row.testSamples }), { train: 0, test: 0, movement: 0, wins: 0, trainNet: 0, testNet: 0 });
    if (sums.train !== model.trainSamples || sums.test !== model.testSamples || sums.movement !== model.totalSamples
        || !equal(sums.wins / sums.test, model.testWinRate)
        || (sums.train > 0 && !equal(sums.trainNet / sums.train, model.trainNetPct))
        || !equal(sums.testNet / sums.test, model.testNetPct)) throw invalid();
    readyGroups += rows.filter(row => row.ready).length;
    model[table] = rows;
  }
  if (readyGroups !== model.validatedGroups) throw invalid();
  return model;
}

function encodeModel(model, now) {
  const normalized = normalizeModel(model, now, true);
  const bundle = { format: FORMAT, version: 1, sha256: digest(normalized), model: normalized };
  if (Buffer.byteLength(JSON.stringify(bundle)) > MAX_MODEL_FILE_BYTES) throw invalid("Plik modelu przekracza 2 MiB.");
  return bundle;
}

function decodeModel(bundle, now) {
  if (!onlyFields(bundle, ["format", "version", "sha256", "model"]) || Reflect.ownKeys(bundle).length !== 4
      || bundle.format !== FORMAT || bundle.version !== 1 || typeof bundle.sha256 !== "string"
      || !/^[a-f0-9]{64}$/.test(bundle.sha256)) throw invalid();
  const normalized = normalizeModel(bundle.model, now);
  if (digest(normalized) !== bundle.sha256) throw invalid("Suma kontrolna modelu jest niezgodna.");
  return normalized;
}

module.exports = { MAX_MODEL_FILE_BYTES, encodeModel, decodeModel };
