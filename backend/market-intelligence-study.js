"use strict";

// Research-only retrospective. The sample is the measured reaction to a known
// event (not a fill, prediction, or control period). Unavailable measurements
// are excluded; label direction is learned on historical rows only.
const DAYS = Object.freeze([1, 3, 7, 30, 90, 180, 365]);
const HORIZONS = Object.freeze([1, 5, 15, 30, 60]);
const MIN_TRAIN = 20, MIN_VALIDATION = 10;
const DAY_MS = 86_400_000;
const validTime = value => Number.isSafeInteger(value) && value > 0;
const mean = rows => rows.length ? rows.reduce((sum, row) => sum + row.pct, 0) / rows.length : null;
const round = value => Number.isFinite(value) ? Number(value.toFixed(4)) : null;
const validSymbol = value => typeof value === "string" && /^[A-Z0-9]{1,32}USDT$/.test(value);

function wilsonLower(success, total) {
  if (!total) return 0;
  const z = 1.96, p = success / total, z2 = z * z;
  return (p + z2 / (2 * total) - z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / (1 + z2 / total);
}

function studyIntelligence(dataset, options, now = Date.now()) {
  if (!options || typeof options !== "object" || Array.isArray(options)
      || Reflect.ownKeys(options).length !== 2 || !DAYS.includes(options.days) || !HORIZONS.includes(options.horizonMinutes)
      || !validTime(now)) throw Object.assign(new Error("Wybierz prawidłowy okres i horyzont badania Market Intelligence."), { code: "VALIDATION_ERROR" });
  const { days, horizonMinutes } = options;
  const since = now - days * DAY_MS;
  const events = new Map((dataset?.events ?? []).filter(event => typeof event?.id === "string" && typeof event.category === "string" && !event.cancelled)
    .map(event => [event.id, event]));
  const buckets = new Map();
  const eventIds = new Set();
  const unique = new Set();
  let totalMeasurements = 0;
  for (const row of dataset?.reactions ?? []) {
    const event = events.get(row?.eventId);
    if (!event || !["spot", "futures"].includes(row.market) || !validSymbol(row.symbol)
        || !validTime(row.anchorAt) || row.anchorAt < since || row.anchorAt > now || !validTime(row.baselineAt)) continue;
    const result = row.returns?.find(item => item.minutes === horizonMinutes);
    if (result?.state !== "measured" || typeof result.pct !== "number" || !Number.isFinite(result.pct)
        || Math.abs(result.pct) > 1e6 || !validTime(result.observedAt) || result.observedAt > now
        || result.observedAt < row.anchorAt + horizonMinutes * 60_000 || row.baselineAt >= result.observedAt) continue;
    const identity = JSON.stringify([row.eventId, row.market, row.symbol]);
    if (unique.has(identity)) continue;
    unique.add(identity);
    eventIds.add(row.eventId);
    totalMeasurements++;
    const key = JSON.stringify([event.category, row.market, row.symbol]);
    if (!buckets.has(key)) buckets.set(key, { category: event.category, market: row.market, symbol: row.symbol, rows: [] });
    buckets.get(key).rows.push({ anchorAt: row.anchorAt, baselineAt: row.baselineAt, observedAt: result.observedAt, pct: result.pct });
  }
  const groups = [...buckets.values()].map(({ category, market, symbol, rows }) => {
    const sorted = rows.sort((a, b) => a.baselineAt - b.baselineAt || a.observedAt - b.observedAt);
    // Closely clustered headlines can describe one market move. Keep only
    // non-overlapping observation windows within each cohort, avoiding duplicates
    // and overlapping market information at the train/validation boundary.
    const distinct = [];
    let previousEnd = -Infinity;
    for (const row of sorted) {
      if (row.baselineAt <= previousEnd) continue;
      distinct.push(row);
      previousEnd = row.observedAt;
    }
    const split = Math.min(Math.floor(distinct.length * 2 / 3), Math.max(0, distinct.length - MIN_VALIDATION));
    const train = distinct.slice(0, split), validation = distinct.slice(split);
    const trainMean = mean(train), validationMean = mean(validation);
    const enough = train.length >= MIN_TRAIN && validation.length >= MIN_VALIDATION;
    const direction = enough ? Math.sign(trainMean) : 0;
    const hits = direction ? validation.filter(row => direction * row.pct > 0).length : 0;
    const accuracy = direction ? 100 * hits / validation.length : null;
    const lower = direction ? 100 * wilsonLower(hits, validation.length) : null;
    const confirmed = enough && direction !== 0 && direction * validationMean > 0 && lower > 50;
    return { category, market, symbol, count: distinct.length, excludedOverlap: rows.length - distinct.length,
      trainCount: train.length, validationCount: validation.length,
      trainMeanPct: round(trainMean), validationMeanPct: round(validationMean),
      validationDirectionAccuracyPct: round(accuracy), validationLower95Pct: round(lower),
      trainDirection: direction > 0 ? "up" : direction < 0 ? "down" : null,
      trainFrom: train[0]?.anchorAt ?? null, trainUntil: train.at(-1)?.observedAt ?? null,
      validationFrom: validation[0]?.anchorAt ?? null, validationUntil: validation.at(-1)?.observedAt ?? null,
      status: !enough ? "insufficient" : confirmed ? "validated" : "not-confirmed" };
  }).sort((a, b) => b.count - a.count || a.category.localeCompare(b.category) || a.market.localeCompare(b.market) || a.symbol.localeCompare(b.symbol));
  return { days, horizonMinutes, since, until: now, totalEvents: eventIds.size, totalMeasurements, groups,
    disclaimer: "Badanie lokalnie zapisanych reakcji, nie archiwum wiadomości. Grupy wymagają co najmniej 20 wcześniejszych i 10 późniejszych, niepokrywających się pomiarów. Potwierdzenie kierunku: zgodna średnia oraz dolna granica Wilsona 95% trafności powyżej 50%. To opis współwystępowania, nie dowód związku przyczynowego, prognoza, zysk po kosztach ani sygnał zlecenia. Wielokrotne porównania nie są korygowane." };
}

module.exports = { studyIntelligence, DAYS, HORIZONS };
