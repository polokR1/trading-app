"use strict";

const fs = require("node:fs/promises");
const { setTimeout: delay } = require("node:timers/promises");
const { dayAt } = require("./paper-backtest");
const { DAY } = require("./paper-backtest-data");

const ORIGIN = "https://api.gdeltproject.org/api/v2/doc/doc";
const TOPICS = '("Federal Reserve" OR "European Central Bank" OR "Bank of Japan" OR bitcoin OR cryptocurrency) '
  + '("rate cut" OR "rate hike" OR "exchange hack" OR "trading halted" OR "market crash")';
const SOURCES = ["reuters.com", "apnews.com", "bbc.com", "bbc.co.uk", "ft.com", "cnbc.com", "coindesk.com"];
const MAX_RESULTS = 250;
const REQUEST_GAP_MS = 6_000;
const INDEX_DELAY_MS = 15 * 60_000;
const PAUSE_MS = 60 * 60_000;
const MIN_QUERY_MS = 15 * 60_000;

const asUtc = time => new Date(time).toISOString().replace(".000Z", "Z");
const queryTime = time => asUtc(time).replace(/[-:TZ]/g, "");

function isSource(host) {
  return SOURCES.some(domain => host === domain || host.endsWith("." + domain));
}

function parseArticle(row) {
  if (typeof row?.url !== "string" || typeof row.seendate !== "string") {
    throw new Error("Niepełny artykuł w danych GDELT.");
  }
  const parts = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(row.seendate);
  if (!parts) throw new Error("Brak prawidłowego czasu zaindeksowania wiadomości.");
  const [, y, m, d, h, min, s] = parts;
  const iso = y + "-" + m + "-" + d + "T" + h + ":" + min + ":" + s + "Z";
  const seen = Date.parse(iso);
  if (!Number.isFinite(seen) || asUtc(seen) !== iso) throw new Error("Nieprawidłowy czas zaindeksowania wiadomości.");
  const url = new URL(row.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !isSource(url.hostname)) return null;
  url.protocol = "https:";
  url.hash = "";
  url.search = "";
  return { source: url.href, seen };
}

async function buildArchive(from, to, { fetch = globalThis.fetch, pause = delay, now = Date.now } = {}) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to || from % DAY || to % DAY ||
      to > now() - INDEX_DELAY_MS || from < now() - 85 * DAY) {
    throw new Error("GDELT wymaga pełnych dni UTC w ostatnich 85 dniach, z zakończonym indeksowaniem.");
  }
  const sourceQuery = "(" + SOURCES.map(domain => "domain:" + domain).join(" OR ") + ")";
  const query = TOPICS + " " + sourceQuery;
  const seenBySource = new Map();
  let nextRequest = 0;
  async function collect(start, end) {
    const url = new URL(ORIGIN);
    url.search = new URLSearchParams({ query, mode: "ArtList", format: "json", sort: "DateAsc",
      maxrecords: MAX_RESULTS, startdatetime: queryTime(start - 1_000), enddatetime: queryTime(end) });
    await pause(Math.max(0, nextRequest - now()));
    nextRequest = now() + REQUEST_GAP_MS;
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: "error", credentials: "omit" });
    if (!response.ok) throw new Error("GDELT zwrócił HTTP " + response.status + " dla " + asUtc(start));
    const payload = await response.json();
    const empty = payload && typeof payload === "object" && !Array.isArray(payload) && Object.keys(payload).length === 0;
    const rows = payload?.articles ?? (empty ? [] : null);
    if (!Array.isArray(rows) || rows.length > MAX_RESULTS) throw new Error("Nieprawidłowa odpowiedź GDELT.");
    if (rows.length === MAX_RESULTS) {
      const middle = Math.floor((start + end) / (2 * MIN_QUERY_MS)) * MIN_QUERY_MS;
      if (middle - start < MIN_QUERY_MS || end - middle < MIN_QUERY_MS) {
        throw new Error("Wynik GDELT może być ucięty dla " + asUtc(start));
      }
      await collect(start, middle);
      await collect(middle, end);
      return;
    }
    for (const row of rows) {
      const article = parseArticle(row);
      if (!article || article.seen < from || article.seen >= to) continue;
      const previous = seenBySource.get(article.source);
      if (previous === undefined || article.seen < previous) seenBySource.set(article.source, article.seen);
    }
  }
  for (let start = from; start < to; start += DAY) await collect(start, start + DAY);
  const events = [...seenBySource].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .map(([source, seen]) => ({ source, knownAt: asUtc(seen + INDEX_DELAY_MS),
      startsAt: asUtc(seen + INDEX_DELAY_MS), endsAt: asUtc(seen + INDEX_DELAY_MS + PAUSE_MS) }));
  return { coverageFrom: asUtc(from), coverageTo: asUtc(to), provider: "GDELT DOC 2.0", query, events };
}

async function main([start, end, output, ...extra]) {
  if (!output || extra.length) throw new Error("node scripts/paper-news-archive.js POCZĄTEK KONIEC WIADOMOŚCI.json");
  const archive = await buildArchive(dayAt(start), dayAt(end));
  await fs.writeFile(output, JSON.stringify(archive, null, 2) + "\n", { flag: "wx" });
  console.log(archive.events.length + " wiadomości · " + output);
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { buildArchive };
