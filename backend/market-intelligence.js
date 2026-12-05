"use strict";

// Public headline/calendar observer. This module cannot access credentials,
// submit orders, or influence any strategy's eligibility decision.
const { Store } = require("./store");
const ENV = "market-intelligence";
const MIN = 60_000, DAY = 24 * 60 * MIN;
const HORIZONS = Object.freeze([1, 5, 15, 30, 60]);
const MAX_EVENTS = 700, MAX_REACTIONS = 1600, MAX_FEED_BYTES = 2 * 1024 * 1024;
const MAX_AGE = 365 * DAY, TIMEOUT = 8_000;
const NEWS_MAX_AGE = 15 * MIN, BASELINE_LATE = 45_000, BASELINE_BEFORE = MIN;
const MARKETS = ["spot", "futures"];
const SYMBOL = /^[A-Z0-9]{1,32}USDT$/;
const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];
const FED_CALENDAR_RE = /^https:\/\/www\.federalreserve\.gov\/newsevents\/(20\d{2})-(january|february|march|april|may|june|july|august|september|october|november|december)\.htm$/;
const INTELLIGENCE_SOURCES = Object.freeze([
  { id: "fed", label: "FED – polityka monetarna", url: "https://www.federalreserve.gov/feeds/press_monetary.xml", kind: "rss", interval: 5 * MIN, official: true, defaultEnabled: true },
  { id: "fed-calendar", label: "FED – kalendarz FOMC", url: "https://www.federalreserve.gov/newsevents/calendar.htm", kind: "html", interval: 6 * 60 * MIN, official: true, defaultEnabled: true },
  { id: "ecb", label: "EBC – komunikaty", url: "https://www.ecb.europa.eu/rss/press.html", kind: "rss", interval: 5 * MIN, official: true, defaultEnabled: true },
  { id: "bls", label: "BLS – kalendarz USA", url: "https://www.bls.gov/schedule/news_release/bls.ics", kind: "ics", interval: 6 * 60 * MIN, official: true, defaultEnabled: true },
  { id: "sec", label: "SEC – komunikaty", url: "https://www.sec.gov/news/pressreleases.rss", kind: "rss", interval: 10 * MIN, official: true, defaultEnabled: true },
  { id: "bybit", label: "Bybit – komunikaty giełdy", url: "https://api.bybit.com/v5/announcements/index?locale=en-US&limit=20", kind: "json", interval: 5 * MIN, official: true, defaultEnabled: true },
  { id: "gdelt", label: "GDELT – indeks wiadomości", url: "https://api.gdeltproject.org/api/v2/doc/doc?query=%28bitcoin%20OR%20cryptocurrency%29&mode=artlist&format=json&maxrecords=25&timespan=24h", kind: "json", interval: 15 * MIN, official: false, defaultEnabled: false }
].map(Object.freeze));
const SOURCE_IDS = INTELLIGENCE_SOURCES.map(s => s.id);
const DEFAULT_SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "BNBUSDT"];
const UNCONNECTED_SOURCES = Object.freeze([
  { id: "reddit", label: "Reddit", detail: "Niepodłączony. Wymagana zgoda na Data API i osobne uprawnienia do treningu na danych." },
  { id: "x", label: "X", detail: "Niepodłączony. Wymagany dostęp przez oficjalne API i sprawdzenie warunków dostępu." },
  { id: "telegram", label: "Telegram", detail: "Niepodłączony. Wymagany autoryzowany bot i dostęp do konkretnych kanałów." }
]);
const DISCLAIMER = "Wyłącznie obserwacja. Wiadomość nie dowodzi przyczyny ruchu ceny ani nie jest sygnałem kupna lub sprzedaży. Skutki mierzone są od chwili odbioru wiadomości albo od planowanej godziny (nie od potwierdzonej publikacji). Brakujące notowania nie są uzupełniane. Wyniki to zmiany ceny, bez kosztów, nie zysk z transakcji.";
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const stamp = v => Number.isSafeInteger(v) && v > 0;
const finite = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e15;
const validSymbol = v => typeof v === "string" && SYMBOL.test(v);
const number = v => finite(v) ? v : null;
const invalid = message => Object.assign(new Error(message), { code: "VALIDATION_ERROR" });
const initialConfig = () => ({ enabled: false, symbols: [...DEFAULT_SYMBOLS], sources: Object.fromEntries(INTELLIGENCE_SOURCES.map(s => [s.id, s.defaultEnabled])) });
const initialSource = () => ({ lastAttempt: null, lastSuccess: null, nextPoll: null, status: "idle", detail: "Nie pobierano jeszcze danych." });
const initialState = () => ({ environment: ENV, config: initialConfig(), sources: Object.fromEntries(SOURCE_IDS.map(id => [id, initialSource()])), events: [], reactions: [] });

function fedCalendarUrl(at) {
  const date = new Date(at);
  return `https://www.federalreserve.gov/newsevents/${date.getUTCFullYear()}-${MONTHS[date.getUTCMonth()]}.htm`;
}
function isIntelligenceUrl(input) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : "";
  return FED_CALENDAR_RE.test(url) || INTELLIGENCE_SOURCES.some(source => source.id !== "fed-calendar" && source.url === url);
}

// Decode only the standard XML entities and numeric references; never expand
// arbitrary entities, resolve DTDs, or parse feed content as executable markup.
function cleanText(input, limit = 300) {
  return (typeof input === "string" ? input : "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, ref) => {
      const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
      if (Object.hasOwn(named, ref.toLowerCase())) return named[ref.toLowerCase()];
      const cp = ref[1]?.toLowerCase() === "x" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      return Number.isInteger(cp) && cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : "";
    })
    .replace(/<[^>]*>/g, " ").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, limit);
}
function safeUrl(input, source) {
  try {
    const url = new URL(cleanText(input, 2000).replace(/ /g, "%20"));
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    if (source.official && url.hostname !== (source.id === "bybit" ? "announcements.bybit.com" : new URL(source.url).hostname)) return null;
    return url.href;
  } catch { return null; }
}
function xmlTag(item, tag) {
  return new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}\\s*>`, "i").exec(item)?.[1] ?? "";
}
function parseTime(value) {
  if (!value) return null;
  const time = Date.parse(cleanText(value, 100));
  return stamp(time) ? time : null;
}
function classify(source, title) {
  const t = title.toLowerCase();
  const assets = [];
  for (const [pattern, symbol] of [[/\b(?:bitcoin|btc)\b/, "BTCUSDT"], [/\b(?:ethereum|ether|eth)\b/, "ETHUSDT"], [/\b(?:solana|sol)\b/, "SOLUSDT"], [/\b(?:ripple|xrp)\b/, "XRPUSDT"], [/\b(?:binance coin|bnb)\b/, "BNBUSDT"]]) {
    if (pattern.test(t)) assets.push(symbol);
  }
  let category = "Inne", importance = "normal";
  if (/\b(?:interest rate|discount rate|rate decision|policy rate|key ecb interest rates|monetary policy decisions)\b/.test(t)) category = "Stopy procentowe", importance = "high";
  else if (/\b(?:consumer price index|producer price index|inflation|cpi|ppi|price pressures)\b/.test(t)) category = "Inflacja", importance = "high";
  else if (/\b(?:employment situation|nonfarm payrolls|job openings|unemployment|employment cost index|labor market|labour market)\b/.test(t)) category = "Rynek pracy", importance = "high";
  else if (source.id === "fed" || /\b(?:fomc|monetary policy|quantitative easing|central bank balance sheet)\b/.test(t)) category = "Polityka monetarna", importance = "high";
  else if (source.id === "sec") category = "Regulacje", importance = /\b(?:crypto|cryptocurrency|bitcoin|digital asset|exchange-traded|spot etf)\b/.test(t) ? "high" : "normal";
  else if (source.id === "bybit") category = "Komunikaty giełdy", importance = /\b(?:delist(?:ing)?|suspend|suspension|maintenance|upgrade|listing)\b/.test(t) ? "high" : "normal";
  else if (source.id === "gdelt" || assets.length || /\b(?:cryptocurrency|crypto|digital assets?)\b/.test(t)) category = "Kryptowaluty";
  else if (source.id === "ecb" || source.id === "bls") category = "Makroekonomia";
  return { category, importance, assets };
}
// IDs derived from source + canonical URL or stable calendar UID. Unlike title
// or collection time they survive a feed refresh, even when a title is edited.
function eventId(source, key) {
  // The full canonical identifier is retained (collision-free within source).
  return `${source.id}:${key}`;
}
function newsEvent(source, item, receivedAt) {
  const title = cleanText(item.title), url = safeUrl(item.url, source), publishedAt = item.publishedAt;
  if (!title || !url || !stamp(publishedAt) || publishedAt > receivedAt + 2 * MIN || publishedAt < receivedAt - MAX_AGE) return null;
  return { id: eventId(source, url), source: source.id, title, url, publishedAt, eventAt: null, receivedAt,
    ...classify(source, title), kind: "news", official: source.official };
}
function parseRss(source, raw, now) {
  if (!/<rss\b/i.test(raw) || !/<channel\b/i.test(raw) || /<!DOCTYPE|<!ENTITY/i.test(raw)) throw invalid("Nieprawidłowy RSS.");
  const items = [...raw.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item\s*>/gi)];
  const events = items.slice(0, 300).map(([, item]) => newsEvent(source, {
    title: xmlTag(item, "title"), url: xmlTag(item, "link"), publishedAt: parseTime(xmlTag(item, "pubDate"))
  }, now)).filter(Boolean);
  if (items.length && !events.length) throw invalid("Brak poprawnych wpisów RSS.");
  return events;
}

// ICS timestamps with UTC suffix or an explicit timezone only. Eastern wall
// time requires conversion using the platform timezone table, including DST.
function parseIcsTime(value, timezone) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!m) return null; // all-day or unqualified local timestamps cannot anchor an observation
  const components = m.slice(1, 7).map(Number), [year, month, day, hour, minute, second] = components;
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const isoWall = new Date(wall).toISOString().slice(0, 19).replace(/[-:]/g, "");
  if (isoWall !== value.slice(0, 15)) return null;
  if (m[7] === "Z") return wall;
  // BLS currently declares the custom iCalendar TZID `US-Eastern`.
  const easternAliases = ["America/New_York", "US/Eastern", "US-Eastern", "Eastern Standard Time"];
  if (!easternAliases.includes(timezone)) return null;
  try {
    const format = new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    const matches = [wall + 4 * 60 * MIN, wall + 5 * 60 * MIN].filter(candidate => {
      const parts = Object.fromEntries(format.formatToParts(new Date(candidate)).map(({type,value}) => [type, value]));
      return [parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second].map(Number).every((v, i) => v === components[i]);
    });
    return matches.length === 1 ? matches[0] : null; // DST gaps/ambiguities: never guess a time
  } catch { return null; }
}
function parseIcs(source, raw, now) {
  const body = raw.replace(/\r\n[ \t]|\n[ \t]/g, "");
  if (!/BEGIN:VCALENDAR/i.test(body) || !/END:VCALENDAR/i.test(body)) throw invalid("Nieprawidłowy kalendarz ICS.");
  const entries = [...body.matchAll(/BEGIN:VEVENT\s*\r?\n([\s\S]*?)\r?\nEND:VEVENT/gi)];
  const events = [];
  for (const [, entry] of entries.slice(0, 1000)) {
    const fields = {};
    let zone;
    for (const line of entry.split(/\r?\n/)) {
      const match = /^(UID|SUMMARY|STATUS|DTSTART|URL)(?:;([^:]+))?:(.*)$/i.exec(line);
      if (!match) continue;
      const key = match[1].toUpperCase();
      fields[key] = match[3];
      if (key === "DTSTART") zone = /(?:^|;)TZID="?([^;\"]+)/i.exec(match[2] ?? "")?.[1];
    }
    const eventAt = parseIcsTime(fields.DTSTART ?? "", zone);
    const title = cleanText((fields.SUMMARY ?? "").replace(/\\[nN]/g, " ").replace(/\\([,;\\])/g, "$1"));
    const key = cleanText(fields.UID, 300);
    if (!key || !title || !stamp(eventAt) || eventAt < now - DAY || eventAt > now + MAX_AGE) continue;
    const cancelled = fields.STATUS?.toUpperCase() === "CANCELLED";
    events.push({ id: eventId(source, key), source: source.id, title, url: safeUrl(fields.URL, source) ?? "https://www.bls.gov/schedule/", publishedAt: null,
      eventAt, receivedAt: now, ...classify(source, title), kind: "scheduled", official: true, cancelled });
  }
  if (entries.length && !events.length) throw invalid("Brak wydarzeń z poprawną strefą czasową w kalendarzu.");
  return events;
}
function parseGdelt(source, raw, now) {
  let json;
  try { json = JSON.parse(raw); } catch { throw invalid("Nieprawidłowy JSON indeksu wiadomości."); }
  if (!Array.isArray(json?.articles)) throw invalid("Brak listy wiadomości w indeksie.");
  const events = json.articles.slice(0, 100).map(item => {
    // GDELT's seendate is the index's observation time, NOT the article's
    // actual publication time. Do not pretend to have a publication timestamp.
    const d = typeof item?.seendate === "string" && /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.test(item.seendate) ? parseIcsTime(item.seendate) : null;
    const event = newsEvent(source, { title: item?.title, url: item?.url, publishedAt: d }, now);
    return event && { ...event, publishedAt: null, indexedAt: d };
  }).filter(Boolean);
  if (json.articles.length && !events.length) throw invalid("Brak poprawnych wpisów indeksu wiadomości.");
  return events;
}
function parseBybit(source, raw, now) {
  let json;
  try { json = JSON.parse(raw); } catch { throw invalid("Nieprawidłowy JSON komunikatów giełdy."); }
  if (json?.retCode !== 0 || !Array.isArray(json?.result?.list) || json.result.list.length > 20) throw invalid("Brak poprawnej listy komunikatów giełdy.");
  const events = json.result.list.map(item => newsEvent(source, { title: item?.title, url: item?.url, publishedAt: item?.publishTime }, now)).filter(Boolean);
  if (json.result.list.length && !events.length) throw invalid("Brak poprawnych komunikatów giełdy.");
  return events;
}
function parseFedCalendar(source, raw, now, requestedUrl) {
  const m = FED_CALENDAR_RE.exec(requestedUrl ?? fedCalendarUrl(now));
  if (!m) throw invalid("Nieprawidłowy adres kalendarza FED.");
  const month = MONTHS.indexOf(m[2]) + 1, year = Number(m[1]);
  if (!new RegExp(`Calendar:\\s*${m[2]}\\s+${year}`, "i").test(raw)) throw invalid("Kalendarz FED nie odpowiada żądanemu miesiącowi.");
  // FED's server-rendered calendar provides a FOMC section with three
  // columns: time, event name, release date number. No dates inferred from
  // the surrounding human-readable paragraphs. Only known FOMC event names.
  const section = /<h4\b[^>]*>\s*FOMC Meetings\s*<\/h4>([\s\S]*?)(?=<h4\b|$)/i.exec(raw)?.[1];
  if (!section) return []; // some months have no scheduled FOMC event
  const groups = [...section.matchAll(/<div\s+class=["']col-xs-2["']>\s*<p>([^<]+)<\/p>\s*<\/div>\s*<div\s+class=["']col-xs-7["']>\s*<p>([\s\S]*?)<\/p>[\s\S]*?<div\s+class=["']col-xs-3["']>\s*<p>([^<]+)<\/p>/gi)];
  const events = [];
  const pad = n => String(n).padStart(2,"0");
  for (const [, timeText, titleText, dayText] of groups) {
    const title = cleanText(titleText), time = /^(\d{1,2})(?::(\d{2}))?\s+([ap])\.m\.$/i.exec(cleanText(timeText));
    const day = /^\d{1,2}$/.test(cleanText(dayText)) ? Number(cleanText(dayText)) : 0;
    if (!["FOMC Meeting", "FOMC Press Conference", "FOMC Minutes"].includes(title) || !time || !day) continue;
    const hour = Number(time[1]), minute = Number(time[2] ?? 0);
    if (hour < 1 || hour > 12 || minute > 59) continue;
    const hour24 = hour % 12 + (time[3].toLowerCase() === "p" ? 12 : 0);
    const eventAt = parseIcsTime(`${year}${pad(month)}${pad(day)}T${pad(hour24)}${pad(minute)}00`, "America/New_York");
    if (!stamp(eventAt)) continue;
    events.push({ id: eventId(source, `${year}-${pad(month)}:${title}`), source: source.id, title, url: requestedUrl ?? fedCalendarUrl(now), publishedAt: null,
      eventAt, receivedAt: now, category: "Polityka monetarna", importance: "high", assets: [], kind: "scheduled", official: true, cancelled: false });
  }
  if (!events.length) throw invalid("Nie rozpoznano wydarzeń w sekcji FOMC kalendarza.");
  return events;
}
function parseFeed(source, raw, now, requestedUrl) {
  return source.kind === "rss" ? parseRss(source, raw, now) : source.kind === "ics" ? parseIcs(source, raw, now)
    : source.kind === "html" ? parseFedCalendar(source, raw, now, requestedUrl)
    : source.id === "bybit" ? parseBybit(source, raw, now) : parseGdelt(source, raw, now);
}

async function readFeed(response) {
  const claimed = Number(response.headers?.get("content-length"));
  if (claimed > MAX_FEED_BYTES) throw invalid("Zbyt duża odpowiedź źródła.");
  if (response.body?.getReader) {
    const reader = response.body.getReader(), decoder = new TextDecoder("utf-8");
    let size = 0, content = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return content + decoder.decode();
        size += value.byteLength;
        if (size > MAX_FEED_BYTES) { await reader.cancel(); throw invalid("Zbyt duża odpowiedź źródła."); }
        content += decoder.decode(value, { stream: true });
      }
    } finally { reader.releaseLock(); }
  }
  const raw = await response.text();
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX_FEED_BYTES) throw invalid("Zbyt duża odpowiedź źródła.");
  return raw;
}
function validConfig(c) {
  return plain(c) && typeof c.enabled === "boolean" && Array.isArray(c.symbols) && c.symbols.length >= 1 && c.symbols.length <= 5
    && c.symbols.every(validSymbol) && new Set(c.symbols).size === c.symbols.length && plain(c.sources)
    && Object.keys(c.sources).length === SOURCE_IDS.length && SOURCE_IDS.every(id => typeof c.sources[id] === "boolean");
}
function quoteMetrics(quote) {
  if (!finite(quote?.bid) || !finite(quote?.ask) || quote.bid <= 0 || quote.ask < quote.bid) return null;
  const flow = quote.flow;
  const readyFlow = finite(flow?.buyUsdt) && flow.buyUsdt >= 0 && finite(flow?.sellUsdt) && flow.sellUsdt >= 0
    && finite(flow?.deltaUsdt) && finite(flow?.imbalance) && Math.abs(flow.imbalance) <= 1 && Number.isSafeInteger(flow?.trades) && flow.trades > 0;
  const l = quote.liquidations;
  const readyLiquidations = l?.windowMs === 180_000 && Number.isSafeInteger(l.longCount) && l.longCount >= 0 && Number.isSafeInteger(l.shortCount) && l.shortCount >= 0
    && finite(l.longNotional) && l.longNotional >= 0 && finite(l.shortNotional) && l.shortNotional >= 0;
  return { price: (quote.bid + quote.ask) / 2, bid: quote.bid, ask: quote.ask,
    turnover: finite(quote.turnover) && quote.turnover >= 0 ? quote.turnover : null, fundingRate: number(quote.fundingRate),
    openInterest: finite(quote.openInterest) && quote.openInterest >= 0 ? quote.openInterest : null,
    openInterestValue: finite(quote.openInterestValue) && quote.openInterestValue >= 0 ? quote.openInterestValue : null,
    liquidations: readyLiquidations ? { windowMs: l.windowMs, longCount: l.longCount, shortCount: l.shortCount, longNotional: l.longNotional, shortNotional: l.shortNotional } : null,
    flow: readyFlow ? {
      buyUsdt: flow.buyUsdt, sellUsdt: flow.sellUsdt, deltaUsdt: flow.deltaUsdt, imbalance: flow.imbalance, trades: flow.trades
    } : null };
}
function retained(state, now) {
  const events = state.events.filter(e => e.receivedAt >= now - MAX_AGE)
    .sort((a, b) => Math.max(b.receivedAt, b.eventAt ?? 0) - Math.max(a.receivedAt, a.eventAt ?? 0)).slice(0, MAX_EVENTS);
  const ids = new Set(events.map(e => e.id));
  const reactions = state.reactions.filter(r => ids.has(r.eventId) && r.anchorAt >= now - MAX_AGE)
    .sort((a, b) => b.anchorAt - a.anchorAt).slice(0, MAX_REACTIONS);
  return { ...state, events, reactions };
}
function summarize(events, reactions) {
  const byId = new Map(events.map(e => [e.id, e])), groups = new Map();
  let measuredCount = 0, pendingCount = 0, missingCount = 0;
  for (const r of reactions) for (const ret of r.returns) {
    if (ret.state !== "measured") { if (ret.state === "pending") pendingCount++; else missingCount++; continue; }
    measuredCount++;
    const category = byId.get(r.eventId)?.category ?? "Inne", key = `${category}/${r.market}/${r.symbol}/${ret.minutes}`;
    if (!groups.has(key)) groups.set(key, { category, market: r.market, symbol: r.symbol, minutes: ret.minutes, samples: 0, sum: 0, positiveCount: 0, negativeCount: 0 });
    const row = groups.get(key);
    row.samples++; row.sum += ret.pct;
    if (ret.pct > 0) row.positiveCount++; else if (ret.pct < 0) row.negativeCount++;
  }
  const scheduledCount = events.filter(e => e.kind === "scheduled").length;
  return { eventCount: events.length, scheduledCount, newsCount: events.length - scheduledCount, reactionCount: reactions.length,
    measuredCount, pendingCount, missingCount, byCategory: [...groups.values()].map(({sum, ...g}) => ({ ...g, meanPct: sum / g.samples })), maxRetentionDays: 365, maxEvents: MAX_EVENTS, maxReactions: MAX_REACTIONS };
}

function withAbort(signal, work) {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    // Handle late resolution/rejection as well as timeout; an injected adapter
    // that ignored AbortSignal must not leave the collector busy forever.
    Promise.resolve().then(work).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

class MarketIntelligence {
  constructor(root, { now = Date.now, fetchImpl = globalThis.fetch, fetch = fetchImpl } = {}) {
    this.now = now; this.fetch = fetch; this.closed = false; this.controllers = new Set();
    this.active = null; this.loading = new Set();
    this.store = new Store(root, ENV);
    try {
      const loaded = this.store.load();
      this.state = loaded?.snapshot ?? initialState();
      if (this.state.environment !== ENV || !validConfig(this.state.config) || !plain(this.state.sources)
        || !SOURCE_IDS.every(id => plain(this.state.sources[id])) || !Array.isArray(this.state.events) || this.state.events.length > MAX_EVENTS
        || !this.state.events.every(e => plain(e) && typeof e.id === "string" && SOURCE_IDS.includes(e.source) && stamp(e.receivedAt)
          && typeof e.title === "string" && typeof e.url === "string" && typeof e.category === "string" && ["news", "scheduled"].includes(e.kind))
        || !Array.isArray(this.state.reactions) || this.state.reactions.length > MAX_REACTIONS
        || !this.state.reactions.every(r => plain(r) && MARKETS.includes(r.market) && validSymbol(r.symbol) && stamp(r.anchorAt)
          && stamp(r.baselineAt) && finite(r.baseline) && r.baseline > 0 && Array.isArray(r.returns) && r.returns.length === HORIZONS.length
          && r.returns.every((o,i) => o.minutes === HORIZONS[i] && ["pending","measured","missing"].includes(o.state) && (o.state !== "measured" || finite(o.pct))))) {
        throw invalid("Nieprawidłowa lokalna baza Market Intelligence.");
      }
      this.revision = loaded?.revision ?? this.store.save(this.state, 0, { type: "initialize" });
    } catch (error) { this.store.close(); throw error; }
  }
  get enabled() { return !this.closed && this.state.config.enabled; }
  get symbols() { return [...this.state.config.symbols]; }
  save(state, type) {
    this.revision = this.store.save(state, this.revision, { type });
    this.state = state;
  }
  configure(patch) {
    if (this.closed || !plain(patch) || !Object.keys(patch).length
        || Reflect.ownKeys(patch).some(k => !["enabled","symbols","sources"].includes(k))
        || (Object.hasOwn(patch, "sources") && (!plain(patch.sources) || Reflect.ownKeys(patch.sources).some(k => !SOURCE_IDS.includes(k))))) throw invalid("Nieprawidłowe ustawienia Market Intelligence.");
    const config = { ...this.state.config, ...patch, sources: { ...this.state.config.sources, ...patch.sources } };
    if (!validConfig(config)) throw invalid("Wybierz do pięciu unikalnych par USDT i poprawne źródła.");
    this.save({ ...this.state, config: structuredClone(config) }, "configure");
    if (patch.enabled === false) this.abort();
    return this.view();
  }
  abort() { for (const controller of this.controllers) controller.abort(); }
  refresh({ manual = false, force = false } = {}) {
    if (this.closed || (!manual && !force && !this.enabled)) return Promise.resolve(this.view());
    if (this.active) return this.active;
    const at = this.now(), due = INTELLIGENCE_SOURCES.filter(s => this.state.config.sources[s.id]
      && !(this.state.sources[s.id].nextPoll > at));
    if (!due.length) return Promise.resolve(this.view());
    // No retries inside a refresh, even when a user presses refresh repeatedly.
    for (const source of due) this.loading.add(source.id);
    this.active = Promise.allSettled(due.map(async source => {
      try { await this.poll(source); } finally { this.loading.delete(source.id); }
    })).finally(() => { this.active = null; }).then(results => {
      if (results.some(result => result.status === "rejected")) throw invalid("Nie udało się zachować danych źródeł.");
      return this.view();
    });
    return this.active;
  }
  async poll(source) {
    const started = this.now(), controller = new AbortController();
    const requestedUrl = source.id === "fed-calendar" ? fedCalendarUrl(started) : source.url;
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), TIMEOUT);
    let events = null, detail = "Nie udało się pobrać danych.", rateLimit = false;
    try {
      if (!isIntelligenceUrl(requestedUrl)) throw invalid("Niedozwolone źródło danych.");
      const response = await withAbort(controller.signal, () => this.fetch(requestedUrl, { method: "GET", headers: { accept: source.kind === "rss" ? "application/rss+xml, application/xml, text/xml" : source.kind === "ics" ? "text/calendar, text/plain" : source.kind === "html" ? "text/html" : "application/json", "user-agent": "PoloqP Trading AI Market Intelligence" },
        signal: controller.signal, redirect: "error", credentials: "omit", cache: "no-store" }));
      if (!response?.ok) {
        if (Number.isInteger(response?.status)) detail = `Źródło zwróciło HTTP ${response.status}.`;
        rateLimit = response?.status === 429;
      } else {
        const raw = await withAbort(controller.signal, () => readFeed(response));
        if (!controller.signal.aborted) {
          events = parseFeed(source, raw, this.now(), requestedUrl);
          detail = `Pobrano ${events.length} poprawnych pozycji.`;
        }
      }
    } catch (error) {
      if (controller.signal.aborted) detail = "Pobieranie przerwano lub upłynął limit czasu.";
      else if (error?.code === "VALIDATION_ERROR") detail = error.message;
    } finally { clearTimeout(timer); this.controllers.delete(controller); }
    if (this.closed) return;
    const at = this.now(), previous = this.state.sources[source.id];
    const status = { lastAttempt: started, lastSuccess: events ? at : previous.lastSuccess,
      nextPoll: at + Math.max(source.interval, rateLimit ? 30 * MIN : 0), status: events ? "ok" : "error", detail };
    let next = { ...this.state, sources: { ...this.state.sources, [source.id]: status } };
    if (events && this.state.config.sources[source.id]) {
      const merged = new Map(next.events.map(event => [event.id, event]));
      const seen = new Set(events.map(e => e.id));
      // If an official, successfully parsed calendar drops a still-future item
      // in the same scope, treat that schedule as cancelled, not as confirmed.
      if (source.kind === "ics" || source.id === "fed-calendar") for (const old of merged.values()) {
        if (old.source === source.id && old.kind === "scheduled" && old.eventAt >= at && !seen.has(old.id)
          && (source.kind === "ics" || old.url === requestedUrl)) merged.set(old.id, { ...old, cancelled: true });
      }
      for (const event of events) {
        const old = merged.get(event.id);
        // Keep first availability timestamp; a re-scheduled calendar item has
        // a changed planned time and may not share a reaction with the old one.
        if (old && old.kind === "scheduled" && old.eventAt !== event.eventAt) {
          const oldID = `${old.id}@${old.eventAt}`;
          merged.set(oldID, { ...old, id: oldID, cancelled: true });
          next.reactions = next.reactions.map(r => r.eventId === old.id ? { ...r, eventId: oldID,
            returns: r.returns.map(o => o.state === "pending" ? { ...o, state: "missing" } : o) } : r);
          merged.set(event.id, event);
        } else merged.set(event.id, old ? { ...event, receivedAt: old.receivedAt } : event);
      }
      next.events = [...merged.values()];
    }
    this.save(retained(next, at), "source-refresh");
  }
  record(market, tickers, at = this.now()) {
    if (!this.enabled || !MARKETS.includes(market) || !stamp(at) || (!this.state.events.length && !this.state.reactions.length)) return;
    const quotes = tickers instanceof Map ? tickers : new Map(Array.isArray(tickers) ? tickers.map(q => [q.symbol, q]) : []);
    const reactions = structuredClone(this.state.reactions);
    const existing = new Map(reactions.map(r => [`${r.eventId}|${r.market}|${r.symbol}`, r]));
    const eventsById = new Map(this.state.events.map(e => [e.id, e]));
    let dirty = false;
    for (const r of reactions) {
      if (r.market !== market) continue;
      const event = eventsById.get(r.eventId);
      const quote = quoteMetrics(quotes.get(r.symbol));
      if (quote && event?.kind === "scheduled" && !event.cancelled && at <= r.anchorAt && at >= r.anchorAt - BASELINE_BEFORE && at > r.baselineAt) {
        r.baseline = quote.price; r.baselineAt = at; r.baselineMetrics = quote; dirty = true;
      }
      for (const ret of r.returns) {
        if (ret.state !== "pending") continue;
        const due = r.anchorAt + ret.minutes * MIN;
        if (!event || event.cancelled || at > due + BASELINE_LATE) { ret.state = "missing"; dirty = true; continue; }
        if (at >= due && quote) {
          const pct = (quote.price / r.baseline - 1) * 100;
          if (!finite(pct)) { ret.state = "missing"; dirty = true; continue; }
          Object.assign(ret, { state: "measured", pct, observedAt: at, metrics: quote }); dirty = true;
        }
      }
    }
    for (const e of this.state.events) {
      if (e.cancelled || !this.state.config.sources[e.source]) continue;
      const scheduled = e.kind === "scheduled";
      const anchorAt = scheduled ? e.eventAt : e.receivedAt;
      if (!stamp(anchorAt) || (scheduled ? e.receivedAt > anchorAt || at > anchorAt || at < anchorAt - BASELINE_BEFORE
        : at < anchorAt || at > anchorAt + BASELINE_LATE || anchorAt - (e.publishedAt ?? e.indexedAt ?? 0) > NEWS_MAX_AGE)) continue;
      for (const symbol of this.state.config.symbols) {
        const key = `${e.id}|${market}|${symbol}`;
        if (existing.has(key) || (e.assets.length && !e.assets.includes(symbol))) continue;
        const metrics = quoteMetrics(quotes.get(symbol));
        if (!metrics) continue;
        const row = { eventId: e.id, market, symbol, anchorAt, baselineAt: at, baseline: metrics.price, baselineMetrics: metrics,
          returns: HORIZONS.map(minutes => ({ minutes, state: "pending", pct: null, observedAt: null, metrics: null })) };
        reactions.push(row); existing.set(key, row); dirty = true;
      }
    }
    if (dirty) this.save(retained({ ...this.state, reactions }, at), "record-reaction");
  }
  dataset() { return structuredClone({ events: this.state.events, reactions: this.state.reactions }); }
  view() {
    const sources = INTELLIGENCE_SOURCES.map(source => ({ ...source, ...(source.id === "fed-calendar" ? {url: fedCalendarUrl(this.now())} : {}), ...this.state.sources[source.id],
      status: this.state.config.sources[source.id] ? this.loading.has(source.id) ? "loading" : this.state.sources[source.id].status : "disabled" }));
    const reactions = this.state.reactions.slice(0, 100);
    const wantedIds = new Set(reactions.map(r => r.eventId));
    const news = this.state.events.filter(e => e.kind === "news").sort((a,b) => (b.publishedAt ?? b.indexedAt ?? b.receivedAt) - (a.publishedAt ?? a.indexedAt ?? a.receivedAt)).slice(0, 100);
    const calendar = this.state.events.filter(e => e.kind === "scheduled" && !e.cancelled && e.eventAt >= this.now() - DAY).sort((a,b) => a.eventAt - b.eventAt).slice(0, 100);
    const events = [...new Map([...news, ...calendar, ...this.state.events.filter(e => wantedIds.has(e.id))].map(e => [e.id, e])).values()];
    return structuredClone({ config: this.state.config, refreshing: Boolean(this.active), sources, events, unconnectedSources: UNCONNECTED_SOURCES,
      reactions, summary: summarize(this.state.events, this.state.reactions), disclaimer: DISCLAIMER });
  }
  close() { if (this.closed) return; this.closed = true; this.abort(); this.store.close(); }
}

module.exports = { MarketIntelligence, INTELLIGENCE_SOURCES, HORIZONS, parseFeed, parseIcsTime, isIntelligenceUrl, fedCalendarUrl };
