"use strict";

const { Readable, Transform, PassThrough } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { createGunzip } = require("node:zlib");
const readline = require("node:readline");
const { USDT_SYMBOL } = require("./bybit");

const DAY_MS = 86_400_000;
const FIVE_MIN_MS = 300_000;
const FLOW_WINDOW_MS = 180_000;
const SUPPORTED_DAYS = Object.freeze([1, 3, 7, 30]);
const SUPPORTED_HORIZONS = Object.freeze([1, 3, 5, 15, 30, 60]);
const SCALP_BUCKET_MS = 15_000;
const MAX_ARCHIVE_COMPRESSED = 512 * 1024 * 1024;
const MAX_ARCHIVE_EXPANDED = 3 * 1024 * 1024 * 1024;
const MAX_ROWS_PER_DAY = 12_000_000;
const MAX_SAMPLES = 3000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const plain = x => Boolean(x) && typeof x === "object" && !Array.isArray(x);
const finite = n => typeof n === "number" && Number.isFinite(n);
const fail = (code, message) => Object.assign(new Error(message), { code });
const safeNumber = str => typeof str === "string" && str.length <= 40
  && /^(?:0|[1-9]\d*)(?:\.\d{1,15})?(?:[eE][+-]?\d{1,3})?$/.test(str)
  && finite(Number(str)) ? Number(str) : null;

function validateOptions(input, now = Date.now()) {
  if (!plain(input) || Reflect.ownKeys(input).length !== 6
      || !["market", "symbol", "days", "endDate", "horizonMinutes", "costPct"]
        .every(k => Object.hasOwn(input, k))
      || !["spot", "futures"].includes(input.market)
      || typeof input.symbol !== "string" || !USDT_SYMBOL.test(input.symbol)
      || !SUPPORTED_DAYS.includes(input.days) || !SUPPORTED_HORIZONS.includes(input.horizonMinutes)
      || !finite(input.costPct) || input.costPct < .05 || input.costPct > 3
      || typeof input.endDate !== "string" || !DATE.test(input.endDate)) {
    throw fail("VALIDATION_ERROR", "Sprawdź parę, datę zakończenia, okres, horyzont i koszt transakcji.");
  }
  const timestamp = Date.parse(input.endDate + "T00:00:00Z");
  if (!Number.isSafeInteger(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== input.endDate
      || timestamp < Date.UTC(2022, 0, 1)
      || timestamp + DAY_MS > Math.floor(now / DAY_MS) * DAY_MS
      || timestamp < now - 370 * DAY_MS) {
    throw fail("VALIDATION_ERROR", "Wybierz ostatni zakończony dzień UTC w ciągu minionego roku.");
  }
  const start = timestamp - (input.days - 1) * DAY_MS;
  if (start < Date.UTC(2022, 0, 1)) throw fail("VALIDATION_ERROR", "Za mało danych dla wybranego okresu.");
  return Object.freeze({ ...input, costPct: Number(input.costPct), start, endExclusive: timestamp + DAY_MS });
}

function archiveUrl(market, symbol, date) {
  if (!["spot", "futures"].includes(market) || typeof symbol !== "string" || !USDT_SYMBOL.test(symbol)
      || typeof date !== "string" || !DATE.test(date)) {
    throw fail("VALIDATION_ERROR", "Nieprawidłowy symbol archiwalny.");
  }
  const file = market === "spot" ? symbol + "_" + date + ".csv.gz" : symbol + date + ".csv.gz";
  const category = market === "spot" ? "spot" : "trading";
  return "https://public.bybit.com/" + category + "/" + symbol + "/" + file;
}

function schema(header, market) {
  const names = header.toLowerCase().split(",").map(x => x.trim());
  if (names.length > 20 || names.length < 5 || new Set(names).size !== names.length) {
    throw fail("TRAIN_DATA_INVALID", "Archiwum ma nieobsługiwane kolumny.");
  }
  const required = market === "spot" ? ["timestamp", "price", "volume", "side", "id"]
    : ["timestamp", "price", "size", "side", "symbol", "trdmatchid"];
  if (required.some(x => !names.includes(x))) {
    throw fail("TRAIN_DATA_INVALID", "Archiwum nie zawiera wymaganych danych o wykonanych transakcjach.");
  }
  return Object.fromEntries([...required, "rpi"].map(x => [x, names.indexOf(x)]));
}

function parseRow(line, columns, market, symbol, start, end) {
  if (line.length > 4096) throw fail("TRAIN_DATA_INVALID", "Archiwum zawiera zbyt długi rekord.");
  const parts = line.split(",");
  const timestamp = safeNumber(parts[columns.timestamp]);
  const time = market === "spot" ? timestamp : timestamp * 1000;
  if (timestamp === null || (market === "spot" && !Number.isInteger(time)) || time < start || time >= end) {
    throw fail("TRAIN_DATA_INVALID", "Archiwum zawiera czas spoza daty lub nieprawidłowy znacznik.");
  }
  if (columns.rpi >= 0 && ["1", "true"].includes((parts[columns.rpi] ?? "").toLowerCase())) return null;
  if (market === "futures" && parts[columns.symbol] !== symbol) {
    throw fail("TRAIN_DATA_INVALID", "Archiwum zawiera inny symbol.");
  }
  const side = parts[columns.side]?.trim().toLowerCase();
  const price = safeNumber(parts[columns.price]);
  const volume = safeNumber(parts[market === "spot" ? columns.volume : columns.size]);
  if (!["buy", "sell"].includes(side) || !price || !volume
      || price * volume > 1e14 || price * volume < 1e-10) {
    throw fail("TRAIN_DATA_INVALID", "Archiwum zawiera nieprawidłową transakcję.");
  }
  return { time, side, price, notional: price * volume };
}

function addRow(buckets, row, bucketMs = FIVE_MIN_MS) {
  const stamp = Math.floor(row.time / bucketMs) * bucketMs;
  let bucket = buckets.get(stamp);
  if (!bucket) {
    bucket = { time: stamp, trades: 0, buyUsdt: 0, sellUsdt: 0,
      flowTrades: 0, flowBuyUsdt: 0, flowSellUsdt: 0, lastAt: -1, lastPrice: null, firstPriceAtClose: null };
    buckets.set(stamp, bucket);
  }
  bucket.trades++;
  if (row.side === "buy") bucket.buyUsdt += row.notional;
  else bucket.sellUsdt += row.notional;
  if (row.time >= stamp + bucketMs - FLOW_WINDOW_MS) {
    bucket.flowTrades++;
    if (row.side === "buy") bucket.flowBuyUsdt += row.notional;
    else bucket.flowSellUsdt += row.notional;
  }
  if (row.time > bucket.lastAt) bucket.firstPriceAtClose = row.price;
  if (row.time >= bucket.lastAt) {
    bucket.lastAt = row.time;
    bucket.lastPrice = row.price;
  }
}

function limiter(max) {
  let total = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.byteLength;
      if (total > max) callback(fail("TRAIN_LIMIT", "Plik jest zbyt duży do bezpiecznego lokalnego przetwarzania."));
      else callback(null, chunk);
    }
  });
}

async function readArchive(options, date, { fetchImpl = globalThis.fetch, signal } = {}) {
  const url = archiveUrl(options.market, options.symbol, date);
  let response;
  try { response = await fetchImpl(url, { signal, redirect: "error", cache: "no-store" }); }
  catch {
    if (signal?.aborted) throw fail("TRAIN_CANCELLED", "Przerwano pobieranie.");
    throw fail("TRAIN_NETWORK", "Nie można pobrać publicznego archiwum Bybit.");
  }
  if (response.status !== 200 || !response.body) {
    try { await response.body?.cancel(); } catch { /* response already closed */ }
    if (response.status === 404) throw fail("TRAIN_MISSING_DAY", "Brak kompletnego archiwum Bybit dla dnia " + date + ".");
    throw fail("TRAIN_NETWORK", "Bybit nie udostępnia pełnego archiwum dla dnia " + date + ".");
  }
  if (Number(response.headers.get("content-length")) > MAX_ARCHIVE_COMPRESSED) {
    try { await response.body.cancel(); } catch { /* no retry */ }
    throw fail("TRAIN_LIMIT", "Archiwum dnia " + date + " przekracza limit 512 MB; wybierz mniej aktywną parę.");
  }

  const buckets = new Map(), start = Date.parse(date + "T00:00:00Z"), end = start + DAY_MS;
  const source = Readable.fromWeb(response.body);
  const decoded = new PassThrough({ highWaterMark: 64 * 1024 });
  const task = pipeline(source, limiter(MAX_ARCHIVE_COMPRESSED), createGunzip(),
    limiter(MAX_ARCHIVE_EXPANDED), decoded, { signal });
  const lines = readline.createInterface({ input: decoded, crlfDelay: Infinity });
  let columns = null, count = 0, previousTime = null, newestFirst = null;
  try {
    for await (const line of lines) {
      if (!columns) { columns = schema(line.replace(/^\uFEFF/, ""), options.market); continue; }
      if (!line) continue;
      if (++count > MAX_ROWS_PER_DAY) throw fail("TRAIN_LIMIT", "Dzienny limit liczby transakcji został przekroczony.");
      const row = parseRow(line, columns, options.market, options.symbol, start, end);
      if (!row) continue;
      if (newestFirst === null && previousTime !== null && row.time !== previousTime) {
        newestFirst = row.time < previousTime;
      }
      previousTime = row.time;
      addRow(buckets, row, options.horizonMinutes < 15 ? SCALP_BUCKET_MS : FIVE_MIN_MS);
    }
    await task;
  } catch (error) {
    decoded.destroy(error);
    await task.catch(() => {});
    if (signal?.aborted) throw fail("TRAIN_CANCELLED", "Przerwano pobieranie.");
    if (error.code === "TRAIN_DATA_INVALID" || error.code === "TRAIN_LIMIT") throw error;
    throw fail("TRAIN_DATA_INVALID", "Uszkodzone lub niekompletne archiwum dzienne: " + date + ".");
  } finally { lines.close(); }
  if (!columns || !count || !buckets.size) throw fail("TRAIN_DATA_INVALID", "Puste archiwum dnia " + date + ".");
  // Older Futures archives are newest-first even when executions share a timestamp.
  for (const bucket of buckets.values()) {
    if (newestFirst) bucket.lastPrice = bucket.firstPriceAtClose;
    delete bucket.firstPriceAtClose;
  }
  return { buckets, records: count };
}

const MODEL_VERSION = 2;
const MAX_CLOSE_AGE_MS = 60_000;

function mean(rows) {
  return rows.length ? rows.reduce((sum, row) => sum + row.netPct, 0) / rows.length : null;
}
function featureGroup(sample, grouping = "period") {
  const date = new Date(sample.time);
  const weekday = date.getUTCDay();
  const weekend = weekday === 0 || weekday === 6 ? "weekend" : "weekday";
  const hour = date.getUTCHours();
  const time = grouping === "period" ? Math.floor(hour / 6) * 6 : hour;
  const day = grouping === "week-hour" ? "day-" + weekday : weekend;
  return [day, time, sample.side, sample.strength].join("/");
}
function tableFor(samples, trainCount, testStart, grouping, allowEntry) {
  const groups = new Map();
  for (const [index, sample] of samples.entries()) {
    const key = featureGroup(sample, grouping);
    const [kind, hour] = key.split("/");
    const item = groups.get(key) ?? { key, kind, hour: Number(hour),
      side: sample.side, strength: sample.strength, observations: [], training: [], validation: [] };
    item.observations.push(sample);
    if (index < trainCount) item.training.push(sample);
    if (index >= testStart) item.validation.push(sample);
    groups.set(key, item);
  }
  return [...groups.values()].map(({ observations, training, validation, ...item }) => {
    const trainNetPct = mean(training), testNetPct = mean(validation);
    const wins = validation.filter(row => row.netPct > 0).length;
    const valid = allowEntry && training.length >= (grouping === "period" ? 12 : 6)
      && validation.length >= (grouping === "period" ? 8 : 4) && trainNetPct > 0 && testNetPct > 0
      && wins / validation.length > .55;
    const meanMovement = observations.reduce((sum, row) => sum + row.movementPct, 0) / observations.length;
    const upRate = observations.filter(row => row.movementPct > 0).length / observations.length;
    return { ...item, trainSamples: training.length, testSamples: validation.length,
      trainNetPct, testNetPct, testWins: wins, testWinRate: validation.length ? wins / validation.length : null,
      movementSamples: observations.length, priceChangePct: meanMovement, priceUpRate: upRate,
      ready: valid, edgeNetPct: valid ? Math.min(trainNetPct, testNetPct, 2) : null };
  }).sort((a, b) => a.kind.localeCompare(b.kind) || a.hour - b.hour
    || a.side.localeCompare(b.side) || a.strength.localeCompare(b.strength));
}

// A sampling stride equal to the chosen 15/30/60-minute outcome horizon
// avoids overlapping position windows. A chronological embargo also separates
// the train and validation regimes.
function buildModel(options, buckets, generatedAt = Date.now()) {
  if (options.horizonMinutes < 15) return buildScalpModel(options, buckets, generatedAt);
  const horizon = options.horizonMinutes * 60_000;
  const keys = [...buckets.keys()].sort((a, b) => a - b);
  const samples = [];
  for (const stamp of keys) {
    const close = stamp + FIVE_MIN_MS;
    if (stamp < options.start || close % horizon !== 0 || close + horizon > options.endExclusive) continue;
    const current = buckets.get(stamp), future = buckets.get(stamp + horizon);
    const volume = current.flowBuyUsdt + current.flowSellUsdt;
    if (!finite(current.flowTrades) || current.flowTrades < 36 || !finite(volume) || volume < 10_000
        || !current.lastPrice || !future?.lastPrice || !finite(current.lastAt) || !finite(future.lastAt)
        || current.lastAt < close - MAX_CLOSE_AGE_MS
        || future.lastAt < close + horizon - MAX_CLOSE_AGE_MS) continue;
    const imbalance = (current.flowBuyUsdt - current.flowSellUsdt) / volume;
    if (Math.abs(imbalance) < .3) continue;
    const side = imbalance > 0 ? "long" : "short";
    const movementPct = 100 * (future.lastPrice / current.lastPrice - 1);
    const netPct = (side === "long" ? movementPct : -movementPct) - options.costPct;
    // Attribute the sample to the UTC slot containing the pre-close trades.
    samples.push({ time: close - 1, exitAt: future.lastAt, side,
      strength: Math.abs(imbalance) >= .6 ? "high" : "medium", netPct, movementPct });
    if (samples.length > MAX_SAMPLES) throw fail("TRAIN_LIMIT", "Zbyt dużo obserwacji w modelu.");
  }
  return summarizeModel(options, samples, generatedAt, FLOW_WINDOW_MS);
}

// Distinct observational scalp model: executed-trade flow only, measured at
// 15 and 60 seconds and sampled at a non-overlapping 1/3/5 minute horizon.
// Does not claim order-book reconstruction or use the later exit as a feature.
function buildScalpModel(options, buckets, generatedAt = Date.now()) {
  const horizon = options.horizonMinutes * 60_000, samples = [];
  const keys = [...buckets.keys()].sort((a, b) => a - b);
  for (const stamp of keys) {
    const close = stamp + SCALP_BUCKET_MS;
    if (close - 60_000 < options.start || close % horizon !== 0 || close + horizon > options.endExclusive) continue;
    const short = buckets.get(stamp), future = buckets.get(stamp + horizon);
    if (!short || !future || short.trades < 10 || !short.lastPrice || !future.lastPrice
        || short.lastAt < close - 12_000 || future.lastAt < close + horizon - 12_000) continue;
    const shortVolume = short.buyUsdt + short.sellUsdt;
    if (shortVolume < 1000) continue;
    let buy = 0, sell = 0, trades = 0;
    for (let j = 0; j < 4; j++) {
      const prev = buckets.get(stamp - j * SCALP_BUCKET_MS);
      if (prev) { buy += prev.buyUsdt; sell += prev.sellUsdt; trades += prev.trades; }
    }
    if (trades < 20 || buy + sell <= 0) continue;
    const imbalance = (short.buyUsdt - short.sellUsdt) / shortVolume, longer = (buy - sell) / (buy + sell);
    const side = imbalance > 0 ? "long" : "short", d = side === "long" ? 1 : -1;
    if (d * imbalance < .35 || d * longer < .20 || (options.market === "spot" && side === "short")) continue;
    const movementPct = 100 * (future.lastPrice / short.lastPrice - 1);
    samples.push({ time: close - 1, exitAt: future.lastAt, side,
      strength: Math.abs(imbalance) >= .6 ? "high" : "medium", movementPct, netPct: d * movementPct - options.costPct });
    if (samples.length > 43_200) throw fail("TRAIN_LIMIT", "Zbyt dużo obserwacji scalpingu.");
  }
  return { ...summarizeModel(options, samples, generatedAt, 60_000), kind: "scalping",
    note: "Scalping — raport obserwacyjny przepływu 15/60 s i wyniku po 1/3/5 min. Bez arkusza zleceń, SL/TP i rzeczywistych wykonań. Nie uruchamia wejść Poloq ani Live." };
}

function summarizeModel(options, samples, generatedAt, featureWindowMs) {
  if (samples.length < 6) throw fail("TRAIN_INSUFFICIENT",
    "Za mało niezależnych sygnałów historycznych nawet do raportu opisowego (minimum 6).");
  const split = Math.floor(samples.length * .7);
  const test = samples.slice(split);
  const firstTestWindowStart = test[0].time + 1 - featureWindowMs;
  const train = samples.slice(0, split).filter(row => row.exitAt < firstTestWindowStart);
  const allowEntry = options.days > 1;
  const byTime = tableFor(samples, train.length, split, "period", allowEntry);
  const byHour = tableFor(samples, train.length, split, "hour", allowEntry);
  const byWeekHour = tableFor(samples, train.length, split, "week-hour", allowEntry);
  const validGroups = [...byTime, ...byHour, ...byWeekHour].filter(group => group.ready).length;
  return {
    version: MODEL_VERSION, market: options.market, symbol: options.symbol, days: options.days,
    endDate: options.endDate, horizonMinutes: options.horizonMinutes, costPct: options.costPct,
    generatedAt, startAt: options.start, endAt: options.endExclusive,
    totalSamples: samples.length, trainSamples: train.length, testSamples: test.length,
    trainNetPct: mean(train), testNetPct: mean(test),
    testWinRate: test.filter(x => x.netPct > 0).length / test.length,
    validatedGroups: validGroups, byTime, byHour, byWeekHour,
    note: "Model obserwacyjny na podstawie agresywnych transakcji. Podział chronologiczny z embargo nie eliminuje ryzyka przeuczenia."
  };
}

async function downloadAndTrain(input, { fetchImpl = globalThis.fetch, signal, progress = () => {}, now = Date.now() } = {}) {
  const options = validateOptions(input, now);
  const all = new Map();
  let totalRows = 0;
  for (let i = 0; i < options.days; i++) {
    if (signal?.aborted) throw fail("TRAIN_CANCELLED", "Trening przerwany.");
    const date = new Date(options.start + i * DAY_MS).toISOString().slice(0, 10);
    progress({ finished: i, total: options.days, date, rows: totalRows });
    const batch = await readArchive(options, date, { fetchImpl, signal });
    for (const [key, value] of batch.buckets) {
      if (all.has(key)) throw fail("TRAIN_DATA_INVALID", "Powtarzające się przedziały czasowe archiwum.");
      all.set(key, value);
    }
    totalRows += batch.records;
    progress({ finished: i + 1, total: options.days, date, rows: totalRows });
  }
  const model = buildModel(options, all, now);
  model.historicalTrades = totalRows;
  return model;
}

module.exports = { validateOptions, archiveUrl, parseRow, schema, addRow, readArchive, buildModel,
  downloadAndTrain, SUPPORTED_DAYS, SUPPORTED_HORIZONS, FIVE_MIN_MS, SCALP_BUCKET_MS, DAY_MS, MODEL_VERSION };
