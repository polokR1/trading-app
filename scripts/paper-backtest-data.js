"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { BAR_MS } = require("../backend/auto-model");

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const HISTORY_BARS = 399;
const ORIGIN = "https://api.bybit.com";
const MIRROR_ORIGIN = "https://api.bytick.com";
const SYMBOL = /^[A-Z0-9]{1,32}USDT$/;
const positive = n => Number.isFinite(n) && n > 0;

function createRequester({ mirror = false } = {}) {
  let nextRequest = 0;
  return async (endpoint, parameters) => {
    const url = new URL("/v5/market/" + endpoint, mirror ? MIRROR_ORIGIN : ORIGIN);
    url.search = new URLSearchParams(parameters);
    for (let attempt = 0; attempt < 3; attempt++) {
      await delay(Math.max(0, nextRequest - Date.now()));
      nextRequest = Date.now() + 450;
      let response, json;
      try {
        response = await fetch(url, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(15_000) });
        if (response.ok) json = await response.json();
      } catch (error) {
        if (attempt === 2) throw new Error("Nie udało się odczytać Bybit " + endpoint, { cause: error });
      }
      if (response?.ok && json?.retCode === 0) return json.result;
      if (response?.status === 403) throw new Error("Bybit zwrócił HTTP 403. Pobieranie zostało wstrzymane.");
      const limited = response?.status === 429 || [10006, 10429].includes(json?.retCode);
      if (limited) {
        const retry = response.headers.get("retry-after");
        const waitMs = retry ? (/^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now()) : 10_000;
        if (waitMs > 60_000) throw new Error("Bybit wymaga dłuższej przerwy w pobieraniu.");
        nextRequest = Math.max(nextRequest, Date.now() + Math.max(10_000, waitMs || 0));
      }
      const retryable = limited || !response || response.status >= 500 || json === undefined;
      if (attempt === 2 || !retryable) {
        throw new Error("Bybit nie zwrócił danych " + endpoint + " " + (json?.retCode ?? response?.status ?? ""));
      }
      nextRequest = Math.max(nextRequest, Date.now() + 1000 * (attempt + 1));
    }
  };
}

async function getCandles(request, category, symbol, from, to) {
  const series = [];
  for (let start = from; start < to; start += 1000 * BAR_MS) {
    const end = Math.min(start + 1000 * BAR_MS, to);
    const limit = (end - start) / BAR_MS;
    const result = await request("kline", { category, symbol, interval: "15", start, end: end - 1, limit });
    if (result?.symbol !== symbol || !Array.isArray(result.list) || result.list.length !== limit) {
      throw new Error("Nieciągłe świece " + category + " " + symbol + " " + new Date(start).toISOString());
    }
    const rows = result.list.map(row => {
      if (!Array.isArray(row) || row.length !== 7) throw new Error("Nieprawidłowa świeca " + symbol);
      const [time, open, high, low, close, , turnover] = row.map(Number);
      if (![open, high, low, close].every(positive) || high < Math.max(open, close) || low > Math.min(open, close)
          || !Number.isFinite(turnover) || turnover < 0) throw new Error("Nieprawidłowa świeca " + symbol);
      return { time, open, high, low, close, turnover };
    }).sort((a, b) => a.time - b.time);
    if (rows.some((row, i) => row.time !== start + i * BAR_MS)) throw new Error("Nieciągłe świece " + category + " " + symbol);
    series.push(...rows);
  }
  return series;
}

async function getFuturesSeries(request, symbol, from, to, kind) {
  const values = [];
  const funding = kind === "funding/history";
  for (let startTime = from; startTime < to; startTime += 7 * DAY) {
    const endTime = Math.min(startTime + 7 * DAY, to) - 1;
    const options = funding ? {} : { intervalTime: "1h" };
    const result = await request(kind, { category: "linear", symbol, startTime, endTime, limit: 200, ...options });
    if (!Array.isArray(result?.list) || result.list.length >= 200 || result.nextPageCursor) {
      throw new Error("Niepełna odpowiedź " + kind + " dla " + symbol);
    }
    const chunk = result.list.map(row => {
      const time = Number(funding ? row.fundingRateTimestamp : row.timestamp);
      const value = Number(funding ? row.fundingRate : row.singleOpenInterest ?? row.openInterest);
      if (!Number.isSafeInteger(time) || time < startTime || time > endTime
          || !Number.isFinite(value) || (funding ? Math.abs(value) > 1 : value < 0)) {
        throw new Error("Nieprawidłowe dane " + kind + " dla " + symbol);
      }
      return funding ? { time, rate: value } : { time, value };
    }).sort((a, b) => a.time - b.time);
    if (chunk.some((item, i) => i > 0 && item.time === chunk[i - 1].time)) throw new Error("Powtórzony czas " + symbol + " " + kind);
    values.push(...chunk);
  }
  if (funding && (!values.length || values[0].time - from > DAY || to - values.at(-1).time > DAY
      || values.some((row, i) => i > 0 && row.time - values[i - 1].time > DAY))) {
    throw new Error("Nieciągła historia fundingu " + symbol);
  }
  return values;
}

async function getInstrument(request, market, symbol) {
  const base = { symbol, base: symbol.slice(0, -4), quote: "USDT" };
  if (market === "spot") return base;
  const result = await request("instruments-info", { category: "linear", symbol });
  const spec = result?.list?.find(item => item.symbol === symbol);
  const qtyStep = Number(spec?.lotSizeFilter?.qtyStep);
  const minOrderQty = Number(spec?.lotSizeFilter?.minOrderQty);
  const minNotional = Number(spec?.lotSizeFilter?.minNotionalValue);
  const fundingIntervalMinutes = spec?.fundingInterval;
  if (spec?.contractType !== "LinearPerpetual" || spec?.settleCoin !== "USDT"
      || ![qtyStep, minOrderQty, minNotional, fundingIntervalMinutes].every(positive)) {
    throw new Error("Brak specyfikacji kontraktu " + symbol);
  }
  return { ...base, settle: "USDT", qtyStep, minOrderQty, minNotional, fundingIntervalMinutes };
}

async function downloadDataset({ request, directory, symbols, from, to, onProgress = () => {} }) {
  if (!symbols.length || new Set(symbols).size !== symbols.length || symbols.some(symbol => !SYMBOL.test(symbol))
      || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from >= to
      || from % BAR_MS !== 0 || to % BAR_MS !== 0 || to > Date.now()) throw new Error("Nieprawidłowy zakres danych.");
  await fs.mkdir(directory, { recursive: true });
  const candleFrom = from - HISTORY_BARS * BAR_MS;
  const data = { spot: [], linear: [] };
  for (const market of Object.keys(data)) {
    for (const symbol of symbols) {
      const filename = path.join(directory, `bybit-v1-${market}-${symbol}-${from}-${to}.json`);
      let series;
      try { series = JSON.parse(await fs.readFile(filename, "utf8")); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (!series) {
        const instrument = await getInstrument(request, market, symbol);
        const candles = await getCandles(request, market, symbol, candleFrom, to);
        const funding = market === "linear" ? await getFuturesSeries(request, symbol, candleFrom - DAY, to, "funding/history") : [];
        const interest = market === "linear" ? await getFuturesSeries(request, symbol, from - DAY, to, "open-interest") : [];
        series = { instrument, candles, funding, interest };
        const temporary = filename + "." + process.pid + ".tmp";
        await fs.writeFile(temporary, JSON.stringify(series), { flag: "wx" });
        await fs.rename(temporary, filename);
      }
      if (series.instrument?.symbol !== symbol || series.candles?.length !== (to - candleFrom) / BAR_MS
          || series.candles.some((bar, i) => bar.time !== candleFrom + i * BAR_MS)) {
        throw new Error("Nieprawidłowy zapis danych " + market + " " + symbol);
      }
      data[market].push(series);
      onProgress(market, symbol, series);
    }
  }
  return data;
}

function bookSide(rows, ascending) {
  if (!Array.isArray(rows) || !rows.length) throw new Error("Pusty arkusz zleceń.");
  const levels = rows.map(row => {
    if (!Array.isArray(row) || row.length !== 2) throw new Error("Nieprawidłowy poziom arkusza.");
    return row.map(Number);
  });
  if (levels.some(([price, size], index) => !positive(price) || !positive(size)
      || index > 0 && (price - levels[index - 1][0]) * (ascending ? 1 : -1) < 0)) {
    throw new Error("Nieprawidłowe ceny lub ilości w arkuszu.");
  }
  return levels;
}

function sweep(levels, qty) {
  let left = qty;
  let total = 0;
  for (const [price, size] of levels) {
    const amount = Math.min(size, left);
    total += amount * price;
    left -= amount;
    if (left === 0) break;
  }
  return { filled: qty - left, total, complete: left === 0 };
}

function measureBook(book, notional) {
  const bids = bookSide(book?.b, false);
  const asks = bookSide(book?.a, true);
  const bid = bids[0][0], ask = asks[0][0];
  if (ask < bid || !positive(notional)) throw new Error("Nieprawidłowy pomiar spreadu.");
  const mid = (ask + bid) / 2;
  const qty = notional / mid;
  const buy = sweep(asks, qty), sell = sweep(bids, qty);
  const topSpreadBps = (ask - bid) / mid * 10_000;
  const roundTripBps = buy.complete && sell.complete ? (buy.total - sell.total) / notional * 10_000 : null;
  return { mid, qty, buy, sell, topSpreadBps, roundTripBps };
}

module.exports = { BAR_MS, HOUR, DAY, HISTORY_BARS, createRequester, getCandles, downloadDataset, measureBook };
