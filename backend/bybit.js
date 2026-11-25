"use strict";

const { createHmac } = require("node:crypto");

const SYMBOL = "BTCUSDT";
const PUBLIC_ORIGIN = "https://api.bybit.com";
const PUBLIC_TICKERS = `${PUBLIC_ORIGIN}/v5/market/tickers`;
const DEMO_ORIGIN = "https://api-demo.bybit.com";
const RECV_WINDOW = "5000";
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_BTC_PRICE = 10_000_000;
const USDT_SYMBOL = /^[A-Z0-9]{1,32}USDT$/;
const LINEAR_USDT_SYMBOL = /^[A-Z0-9]{1,32}USDT(?:-\d{2}[A-Z]{3}\d{2})?$/;
// Bybit leaves symbolType empty for standard crypto and labels its other crypto groups by market.
const SPOT_CRYPTO_TYPES = new Set(["", "adventure"]);
const LINEAR_CRYPTO_TYPES = new Set(["", "innovation"]);
const CANDLE_MINUTES = 15;
const CANDLE_MS = CANDLE_MINUTES * 60_000;
const CANDLE_LIMIT = 400;
const LINEAR_PAGE_LIMIT = 200;
const LINEAR_MAX_PAGES = 20;
const FUNDING_LIMIT = 200;
const DAY_MS = 86_400_000;
const NEWS_LIMIT = 20;
const RATE_LIMIT_CODES = new Set([429, 10006, 10018]);
const AUTH_CODES = new Set([-2015, -1, 10002, 10004, 10005, 10007, 10010, 33004]);
const ORDER_LINK_ID = /^[A-Za-z0-9_-]{1,36}$/;
const ORDER_ID = /^[A-Za-z0-9-]{1,64}$/;
const ORDER_STATUSES = new Set(["New", "PartiallyFilled", "Untriggered", "Rejected", "PartiallyFilledCanceled", "Filled", "Cancelled", "Triggered", "Deactivated"]);
const CREATE_REJECTION_CODES = new Set([
  170121, 170124, 170130, 170131, 170132, 170133, 170134, 170136, 170137, 170140,
  170192, 170193, 170194, 170210, 170371, 170372, 170381, 170382
]);
const ERROR_MESSAGES = {
  BYBIT_UNAVAILABLE: "Nie udało się połączyć z Bybit lub pobrać danych.",
  BYBIT_INVALID_RESPONSE: "Bybit zwrócił nieprawidłowe lub niepełne dane.",
  BYBIT_RATE_LIMITED: "Bybit ograniczył liczbę zapytań.",
  DEMO_AUTH: "Bybit Demo nie mógł uwierzytelnić odczytu. Sprawdź klucz i czas systemowy.",
  DEMO_KEY_ENVIRONMENT: "Klucz nie pasuje do Bybit Demo. Utwórz osobny klucz w Bybit → Demo Trading → API. Klucz Live nie działa w Demo.",
  DEMO_READ_ONLY_REQUIRED: "Odczyt konta wymaga klucza Bybit Demo z uprawnieniami tylko do odczytu.",
  DEMO_TRADE_PERMISSION_REQUIRED: "Handel Demo wymaga osobnego klucza Demo z uprawnieniem SpotTrade do zapisu.",
  DEMO_ORDER_REJECTED: "Bybit Demo odrzucił zlecenie. Sprawdź środki i parametry zlecenia.",
  LIVE_AUTH: "Bybit nie zaakceptował odczytu Live. Sprawdź klucz, region konta i czas systemowy.",
  LIVE_KEY_ENVIRONMENT: "Bybit Live nie zaakceptował klucza. Sprawdź, czy klucz jest poprawny i pochodzi z właściwego środowiska Live oraz regionu konta.",
  LIVE_READ_ONLY_REQUIRED: "Odczyt konta Live wymaga klucza z uprawnieniami tylko do odczytu.",
  VALIDATION_ERROR: "Wybrany rynek Bybit nie jest obsługiwany."
};

class BybitError extends Error {
  constructor(code) {
    super(ERROR_MESSAGES[code]);
    this.code = code;
  }
}

function requireResponse(valid) {
  if (!valid) throw new BybitError("BYBIT_INVALID_RESPONSE");
}

function validTimestamp(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validCredential(value) {
  return typeof value === "string" && /^[\x21-\x7e]{1,128}$/.test(value);
}

function requireCredentials(credentials) {
  const { key, secret } = credentials ?? {};
  if (!validCredential(key) || !validCredential(secret)) throw new BybitError("DEMO_AUTH");
  return { key, secret };
}

function positiveDecimal(value) {
  return typeof value === "string" && value.length <= 48 && /^\d+(?:\.\d+)?$/.test(value)
    && Number.isFinite(Number(value)) && Number(value) > 0;
}

function validLinkId(value) {
  return typeof value === "string" && ORDER_LINK_ID.test(value);
}

function orderAcknowledgement(result, linkId) {
  requireResponse(typeof result.orderId === "string" && ORDER_ID.test(result.orderId) && result.orderLinkId === linkId);
  return { orderId: result.orderId };
}

function demoOrder(result, linkId, time) {
  requireResponse(result.category === "spot" && Array.isArray(result.list) && result.list.length <= 1);
  requireResponse(result.nextPageCursor === undefined || result.nextPageCursor === "");
  if (result.list.length === 0) return null;
  const item = result.list[0];
  requireResponse(item?.symbol === SYMBOL && item.orderLinkId === linkId
    && typeof item.orderId === "string" && ORDER_ID.test(item.orderId) && ORDER_STATUSES.has(item.orderStatus));
  const filledQty = decimal(item.cumExecQty);
  requireResponse(Number.isFinite(Number(filledQty)) && Number(filledQty) >= 0 && !filledQty.startsWith("-"));
  let avgPrice = null;
  if (item.avgPrice !== "" && item.avgPrice != null) {
    decimal(item.avgPrice);
    requireResponse(Number.isFinite(Number(item.avgPrice)) && Number(item.avgPrice) >= 0);
    if (Number(item.avgPrice) > 0) avgPrice = item.avgPrice;
  }
  requireResponse(Number(filledQty) === 0 ? avgPrice === null : avgPrice !== null);
  requireResponse(item.orderStatus !== "Filled" || Number(filledQty) > 0);
  requireResponse(typeof item.updatedTime === "string" && /^\d{1,16}$/.test(item.updatedTime));
  const updatedAt = Number(item.updatedTime);
  requireResponse(validTimestamp(updatedAt) && updatedAt <= time + 2000);
  return { orderId: item.orderId, status: item.orderStatus, filledQty, avgPrice, updatedAt };
}

function decimal(value) {
  requireResponse(typeof value === "string" && value.length <= 64 && /^-?\d+(?:\.\d+)?$/.test(value));
  return value;
}

function btcPrice(value) {
  const price = Number(decimal(value));
  requireResponse(Number.isFinite(price) && price > 0 && price <= MAX_BTC_PRICE);
  return price;
}

function spotNumber(value) {
  return typeof value === "string" && value.length <= 64 && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
}

function spotList(result) {
  requireResponse(result.category === "spot" && Array.isArray(result.list));
  return result.list;
}

function linearList(result, limit) {
  requireResponse(result.category === "linear" && Array.isArray(result.list) && result.list.length <= limit);
  return result.list;
}

function strictNumber(value, signed = false) {
  const pattern = signed ? /^-?\d+(?:\.\d+)?$/ : /^\d+(?:\.\d+)?$/;
  if (typeof value !== "string" || value.length > 64 || !pattern.test(value)) return NaN;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

function stringTimestamp(value) {
  return typeof value === "string" && /^\d{1,16}$/.test(value) && validTimestamp(Number(value)) ? Number(value) : NaN;
}

function linearInstrument(row) {
  if (row?.status !== "Trading" || row.contractType !== "LinearPerpetual" || row.quoteCoin !== "USDT"
      || row.settleCoin !== "USDT" || typeof row.symbol !== "string" || !USDT_SYMBOL.test(row.symbol)
      || !LINEAR_CRYPTO_TYPES.has(row.symbolType)) return null;
  const { symbol, baseCoin: base, fundingInterval: fundingIntervalMinutes } = row;
  requireResponse(typeof base === "string" && /^[A-Z0-9]{1,32}$/.test(base) && symbol === base + "USDT");
  requireResponse(Number.isSafeInteger(fundingIntervalMinutes) && fundingIntervalMinutes > 0 && fundingIntervalMinutes <= 1440);
  const tickSize = strictNumber(row.priceFilter?.tickSize);
  const minOrderQty = strictNumber(row.lotSizeFilter?.minOrderQty);
  const qtyStep = strictNumber(row.lotSizeFilter?.qtyStep);
  const minNotional = strictNumber(row.lotSizeFilter?.minNotionalValue);
  requireResponse([tickSize, minOrderQty, qtyStep, minNotional].every(value => value > 0));
  return { symbol, base, quote: "USDT", settle: "USDT", fundingIntervalMinutes, tickSize, minOrderQty, qtyStep, minNotional };
}

function linearCompletedCandles(list, time) {
  // Validate even the still-open bar before excluding it from model input.
  for (const row of list) {
    requireResponse(Array.isArray(row) && row.length === 7);
    const [open, high, low, close, volume, turnover] = row.slice(1).map(value => strictNumber(value));
    requireResponse([open, high, low, close].every(value => value > 0) && volume >= 0 && turnover >= 0);
    requireResponse(low <= Math.min(open, close) && high >= Math.max(open, close));
  }
  const candles = completedCandles(list, time);
  for (let i = 1; i < candles.length; i++) requireResponse(candles[i].time - candles[i - 1].time === CANDLE_MS);
  return candles;
}

function uniqueUsdtRows(rows) {
  const symbols = new Map();
  for (const row of rows) {
    const { symbol } = row ?? {};
    if (typeof symbol !== "string" || !USDT_SYMBOL.test(symbol)) continue;
    symbols.set(symbol, symbols.has(symbol) ? null : row);
  }
  return [...symbols.values()].filter(row => row !== null);
}

function completedCandles(list, time) {
  requireResponse(list.length <= CANDLE_LIMIT);
  const candles = [];
  const startTimes = new Set();
  for (const row of list) {
    requireResponse(Array.isArray(row) && row.length === 7 && typeof row[0] === "string" && /^\d{1,16}$/.test(row[0]));
    const start = Number(row[0]);
    requireResponse(validTimestamp(start) && start % CANDLE_MS === 0 && !startTimes.has(start) && start <= time);
    startTimes.add(start);
    if (time - start < CANDLE_MS) continue;

    const open = spotNumber(row[1]);
    const high = spotNumber(row[2]);
    const low = spotNumber(row[3]);
    const close = spotNumber(row[4]);
    const turnover = spotNumber(row[6]);
    requireResponse(low > 0 && low <= Math.min(open, close) && high >= Math.max(open, close) && turnover >= 0);
    candles.push({ time: start, open, high, low, close, turnover });
  }
  return candles.sort((a, b) => a.time - b.time);
}

function headlineText(value, maxLength) {
  if (typeof value !== "string") return "";
  return value.slice(0, maxLength * 2)
    .replace(/&amp;/gi, "&")
    .replace(/<[^<>]{0,200}>/gu, " ")
    .replace(/[<>]/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim()
    .slice(0, maxLength);
}

function headlines(list, time) {
  requireResponse(Array.isArray(list) && list.length <= NEWS_LIMIT);
  const news = [];
  for (const row of list) {
    const title = headlineText(row?.title, 220);
    const publishedAt = row?.publishTime;
    if (!title || !validTimestamp(publishedAt) || publishedAt > time) continue;

    const key = row.type?.key;
    const type = typeof key === "string" && /^[A-Za-z0-9_-]{1,48}$/.test(key) ? key.toLowerCase() : "";
    const rawTags = Array.isArray(row.tags) ? row.tags.slice(0, 12) : [];
    const tags = [...new Set(rawTags.map(tag => headlineText(tag, 40)).filter(Boolean))];
    news.push({ source: "Bybit", title, time: publishedAt, type, tags });
  }
  return news.sort((a, b) => b.time - a.time);
}

function demoWallet(result) {
  requireResponse(Array.isArray(result.list) && result.list.length === 1);
  const wallet = result.list[0];
  requireResponse(wallet?.accountType === "UNIFIED" && Array.isArray(wallet.coin));
  const equityUsd = wallet.totalEquity == null || wallet.totalEquity === "" ? null : decimal(wallet.totalEquity);
  const coins = wallet.coin.map(asset => {
    const coin = asset?.coin;
    requireResponse(typeof coin === "string" && /^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(coin));
    return { coin, walletBalance: decimal(asset.walletBalance), equity: decimal(asset.equity) };
  });
  return { equityUsd, coins };
}

function demoPositions(result) {
  requireResponse(result.category === "linear" && result.nextPageCursor === "" && Array.isArray(result.list));
  const positions = [];
  for (const position of result.list) {
    requireResponse(position?.symbol === SYMBOL);
    const size = decimal(position.size);
    requireResponse(!size.startsWith("-"));
    if (Number(size) === 0) continue;
    const { side, avgPrice, markPrice, unrealisedPnl } = position;
    requireResponse(side === "Buy" || side === "Sell");
    btcPrice(avgPrice);
    btcPrice(markPrice);
    positions.push({ symbol: SYMBOL, side, size, avgPrice, markPrice, unrealisedPnl: decimal(unrealisedPnl) });
  }
  return positions;
}

function livePosition(position) {
  const { symbol, side, size, avgPrice, markPrice, unrealisedPnl } = position ?? {};
  requireResponse(typeof symbol === "string" && LINEAR_USDT_SYMBOL.test(symbol));
  const quantity = Number(decimal(size));
  requireResponse(Number.isFinite(quantity) && quantity >= 0 && !size.startsWith("-"));
  if (quantity === 0) return null;
  requireResponse(side === "Buy" || side === "Sell");
  for (const price of [avgPrice, markPrice]) {
    requireResponse(Number(decimal(price)) > 0 && Number.isFinite(Number(price)));
  }
  return { symbol, side, size, avgPrice, markPrice, unrealisedPnl: decimal(unrealisedPnl) };
}

async function readJson(response, signal) {
  requireResponse(response.body);
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks = [];
  let bytes = 0;
  let finished = false;
  try {
    while (!finished) {
      const { value, done } = await reader.read();
      finished = done;
      if (!finished) {
        bytes += value.byteLength;
        requireResponse(bytes <= MAX_RESPONSE_BYTES);
        chunks.push(value);
      }
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
    } catch {
      throw new BybitError("BYBIT_INVALID_RESPONSE");
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!finished) cancel();
    reader.releaseLock();
  }
}

class BybitClient {
  #fetch;
  #now;
  #timeoutMs;

  constructor({ fetch = globalThis.fetch, now = () => Date.now(), timeoutMs = 2500 } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new RangeError("Nieprawidłowy limit czasu połączenia z Bybit.");
    }
    this.#fetch = fetch;
    this.#now = now;
    this.#timeoutMs = timeoutMs;
  }

  async quote(market, { signal } = {}) {
    if (market !== "spot" && market !== "futures") throw new BybitError("VALIDATION_ERROR");
    const category = market === "spot" ? "spot" : "linear";
    const { result, time } = await this.#get(`${PUBLIC_TICKERS}?category=${category}&symbol=${SYMBOL}`, signal);
    requireResponse(result.category === category && Array.isArray(result.list) && result.list.length === 1);
    const ticker = result.list[0];
    requireResponse(ticker?.symbol === SYMBOL);
    const price = btcPrice(ticker.lastPrice);
    const bid = btcPrice(ticker.bid1Price);
    const ask = btcPrice(ticker.ask1Price);
    requireResponse(bid <= ask);
    return { price, bid, ask, time };
  }

  async spotTickers({ signal } = {}) {
    const { result, time } = await this.#get(`${PUBLIC_TICKERS}?category=spot`, signal);
    const tickers = [];
    for (const row of uniqueUsdtRows(spotList(result))) {
      const bid = spotNumber(row.bid1Price);
      const ask = spotNumber(row.ask1Price);
      const price = spotNumber(row.lastPrice);
      const turnover = spotNumber(row.turnover24h);
      if (bid > 0 && ask >= bid && price > 0 && turnover >= 0) {
        tickers.push({ symbol: row.symbol, bid, ask, price, turnover });
      }
    }
    return { time, tickers };
  }

  async spotInstruments({ signal } = {}) {
    const { result, time } = await this.#get(`${PUBLIC_ORIGIN}/v5/market/instruments-info?category=spot`, signal);
    requireResponse(result.nextPageCursor === undefined || result.nextPageCursor === "");
    const instruments = [];
    for (const row of uniqueUsdtRows(spotList(result))) {
      const { symbol, baseCoin: base, quoteCoin: quote, status, symbolType } = row;
      if (status === "Trading" && quote === "USDT" && typeof base === "string" && symbol === base + quote
          && SPOT_CRYPTO_TYPES.has(symbolType)) {
        instruments.push({ symbol, base, quote });
      }
    }
    return { time, instruments };
  }

  async spotCandles(symbol, { signal } = {}) {
    if (typeof symbol !== "string" || !USDT_SYMBOL.test(symbol)) throw new BybitError("VALIDATION_ERROR");
    const url = `${PUBLIC_ORIGIN}/v5/market/kline?category=spot&symbol=${symbol}&interval=${CANDLE_MINUTES}&limit=${CANDLE_LIMIT}`;
    const { result, time } = await this.#get(url, signal);
    requireResponse(result.symbol === symbol);
    return { time, candles: completedCandles(spotList(result), time) };
  }

  async spotNews({ signal } = {}) {
    const { result, time } = await this.#get(`${PUBLIC_ORIGIN}/v5/announcements/index?locale=en-US&limit=${NEWS_LIMIT}`, signal);
    return { time, news: headlines(result.list, time) };
  }

  async linearTickers({ signal } = {}) {
    const { result, time } = await this.#linearGet(`${PUBLIC_TICKERS}?category=linear`, signal);
    const tickers = [];
    for (const row of uniqueUsdtRows(linearList(result, 10_000))) {
      const price = strictNumber(row.lastPrice);
      const bid = strictNumber(row.bid1Price);
      const ask = strictNumber(row.ask1Price);
      const mark = strictNumber(row.markPrice);
      const turnover = strictNumber(row.turnover24h);
      const fundingRate = strictNumber(row.fundingRate, true);
      const nextFundingAt = stringTimestamp(row.nextFundingTime);
      if (price > 0 && bid > 0 && ask >= bid && mark > 0 && turnover >= 0 && Number.isFinite(fundingRate)
          && nextFundingAt >= time && nextFundingAt <= time + DAY_MS) {
        tickers.push({ symbol: row.symbol, price, bid, ask, mark, turnover, fundingRate, nextFundingAt });
      }
    }
    return { time, tickers };
  }

  async linearInstruments({ signal } = {}) {
    const instruments = [];
    const seenSymbols = new Set();
    const seenCursors = new Set();
    let cursor = "";
    let time = Infinity;
    for (let page = 0; page < LINEAR_MAX_PAGES; page++) {
      const suffix = cursor ? "&cursor=" + encodeURIComponent(cursor) : "";
      const response = await this.#linearGet(`${PUBLIC_ORIGIN}/v5/market/instruments-info?category=linear&limit=${LINEAR_PAGE_LIMIT}${suffix}`, signal);
      const list = linearList(response.result, LINEAR_PAGE_LIMIT);
      const { nextPageCursor } = response.result;
      requireResponse(typeof nextPageCursor === "string" && nextPageCursor.length <= 1024
        && !/[\u0000-\u001f\u007f]/.test(nextPageCursor) && !seenCursors.has(nextPageCursor));
      for (const row of list) {
        const item = linearInstrument(row);
        if (!item) continue;
        requireResponse(!seenSymbols.has(item.symbol));
        seenSymbols.add(item.symbol);
        instruments.push(item);
      }
      time = Math.min(time, response.time);
      if (!nextPageCursor) return { time, instruments };
      seenCursors.add(nextPageCursor);
      cursor = nextPageCursor;
    }
    throw new BybitError("BYBIT_INVALID_RESPONSE");
  }

  async linearCandles(symbol, { signal } = {}) {
    if (typeof symbol !== "string" || !USDT_SYMBOL.test(symbol)) throw new BybitError("VALIDATION_ERROR");
    const url = `${PUBLIC_ORIGIN}/v5/market/kline?category=linear&symbol=${symbol}&interval=${CANDLE_MINUTES}&limit=${CANDLE_LIMIT}`;
    const { result, time } = await this.#linearGet(url, signal);
    requireResponse(result.symbol === symbol);
    return { time, candles: linearCompletedCandles(linearList(result, CANDLE_LIMIT), time) };
  }

  async linearFundingHistory(symbol, { startTime, endTime, signal } = {}) {
    const now = this.#now();
    if (typeof symbol !== "string" || !USDT_SYMBOL.test(symbol) || !validTimestamp(startTime) || !validTimestamp(endTime)
        || !validTimestamp(now) || startTime > endTime || endTime - startTime > 7 * DAY_MS || endTime > now + 2000) {
      throw new BybitError("VALIDATION_ERROR");
    }
    const url = `${PUBLIC_ORIGIN}/v5/market/funding/history?category=linear&symbol=${symbol}&startTime=${startTime}&endTime=${endTime}&limit=${FUNDING_LIMIT}`;
    const { result, time } = await this.#linearGet(url, signal);
    requireResponse(endTime <= time);
    const list = linearList(result, FUNDING_LIMIT);
    const events = new Map();
    for (const row of list) {
      requireResponse(row?.symbol === symbol);
      const at = stringTimestamp(row.fundingRateTimestamp);
      const rate = strictNumber(row.fundingRate, true);
      requireResponse(Number.isFinite(rate) && at >= startTime && at <= endTime);
      requireResponse(!events.has(at) || events.get(at).rate === rate);
      events.set(at, { time: at, rate });
    }
    return { time, events: [...events.values()].sort((a, b) => a.time - b.time), complete: list.length < FUNDING_LIMIT };
  }

  async spotOrderRules({ signal } = {}) {
    const { result } = await this.#get(PUBLIC_ORIGIN + "/v5/market/instruments-info?category=spot&symbol=" + SYMBOL, signal);
    const list = spotList(result);
    requireResponse(list.length === 1);
    const item = list[0];
    requireResponse(item?.symbol === SYMBOL && item.status === "Trading" && item.baseCoin === "BTC" && item.quoteCoin === "USDT");
    const { tickSize } = item.priceFilter ?? {};
    const { basePrecision, minOrderAmt, maxOrderAmt } = item.lotSizeFilter ?? {};
    requireResponse([tickSize, basePrecision, minOrderAmt].every(positiveDecimal));
    if (maxOrderAmt != null) requireResponse(positiveDecimal(maxOrderAmt) && Number(maxOrderAmt) >= Number(minOrderAmt));
    return { tickSize, basePrecision, minOrderAmt, ...(maxOrderAmt == null ? {} : { maxOrderAmt }) };
  }

  async demoTradingIdentity(credentials, { signal } = {}) {
    const { key, secret } = requireCredentials(credentials);
    const { result } = await this.#demoGet("/v5/user/query-api", key, secret, signal);
    if (result.readOnly !== 0 || !Array.isArray(result.permissions?.Spot) || !result.permissions.Spot.includes("SpotTrade")) {
      throw new BybitError("DEMO_TRADE_PERMISSION_REQUIRED");
    }
    const uid = typeof result.userID === "number" && Number.isSafeInteger(result.userID)
      ? String(result.userID) : result.userID;
    requireResponse(typeof uid === "string" && /^[1-9]\d{0,31}$/.test(uid));
    return uid;
  }

  async demoCreateOrder(credentials, order, { signal } = {}) {
    const auth = requireCredentials(credentials);
    const keys = ["side", "qty", "price", "linkId"];
    if (!order || typeof order !== "object" || Array.isArray(order) || Reflect.ownKeys(order).length !== keys.length
        || !keys.every(key => Object.hasOwn(order, key)) || !["Buy", "Sell"].includes(order.side)
        || !positiveDecimal(order.qty) || !positiveDecimal(order.price) || !validLinkId(order.linkId)) {
      throw new BybitError("VALIDATION_ERROR");
    }
    const body = JSON.stringify({
      category: "spot", symbol: SYMBOL, side: order.side, orderType: "Limit", qty: order.qty, price: order.price,
      timeInForce: "GTC", orderLinkId: order.linkId, isLeverage: 0, orderFilter: "Order"
    });
    const { result } = await this.#demoPost("/v5/order/create", auth, body, signal);
    return orderAcknowledgement(result, order.linkId);
  }

  async demoCancelOrder(credentials, linkId, { signal } = {}) {
    const auth = requireCredentials(credentials);
    if (!validLinkId(linkId)) throw new BybitError("VALIDATION_ERROR");
    const body = JSON.stringify({ category: "spot", symbol: SYMBOL, orderLinkId: linkId, orderFilter: "Order" });
    const { result } = await this.#demoPost("/v5/order/cancel", auth, body, signal);
    return orderAcknowledgement(result, linkId);
  }

  async demoFindOrder(credentials, linkId, { signal } = {}) {
    const { key, secret } = requireCredentials(credentials);
    if (!validLinkId(linkId)) throw new BybitError("VALIDATION_ERROR");
    const query = "?category=spot&symbol=" + SYMBOL + "&orderLinkId=" + encodeURIComponent(linkId) + "&orderFilter=Order&limit=2";
    const realtime = await this.#demoGet("/v5/order/realtime" + query, key, secret, signal);
    const found = demoOrder(realtime.result, linkId, realtime.time);
    if (found) return found;
    const history = await this.#demoGet("/v5/order/history" + query, key, secret, signal);
    return demoOrder(history.result, linkId, history.time);
  }

  async demoAccount(credentials, { signal } = {}) {
    const { key, secret } = credentials ?? {};
    if (!validCredential(key) || !validCredential(secret)) throw new BybitError("DEMO_AUTH");

    const keyInfo = await this.#demoGet("/v5/user/query-api", key, secret, signal);
    requireResponse(keyInfo.result.readOnly === 0 || keyInfo.result.readOnly === 1);

    const [wallet, positions] = await Promise.all([
      this.#demoGet("/v5/account/wallet-balance?accountType=UNIFIED", key, secret, signal),
      this.#demoGet(`/v5/position/list?category=linear&symbol=${SYMBOL}`, key, secret, signal)
    ]);
    return {
      time: Math.min(wallet.time, positions.time),
      ...demoWallet(wallet.result),
      positions: demoPositions(positions.result)
    };
  }

  async liveAccount(credentials, { signal } = {}) {
    const { key, secret } = credentials ?? {};
    if (!validCredential(key) || !validCredential(secret)) throw new BybitError("LIVE_AUTH");
    try {
      const keyInfo = await this.#signedGet(PUBLIC_ORIGIN, "/v5/user/query-api", key, secret, signal);
      requireResponse(keyInfo.result.readOnly === 0 || keyInfo.result.readOnly === 1);
      const wallet = await this.#signedGet(PUBLIC_ORIGIN, "/v5/account/wallet-balance?accountType=UNIFIED", key, secret, signal);
      const positions = [];
      const seenCursors = new Set();
      const seenPositions = new Set();
      let cursor = "";
      let time = wallet.time;
      for (let page = 0; page < 10; page++) {
        const suffix = cursor ? "&cursor=" + encodeURIComponent(cursor) : "";
        const result = await this.#signedGet(PUBLIC_ORIGIN, "/v5/position/list?category=linear&settleCoin=USDT&limit=200" + suffix, key, secret, signal);
        const { category, list, nextPageCursor } = result.result;
        requireResponse(category === "linear" && Array.isArray(list) && list.length <= 200);
        requireResponse(typeof nextPageCursor === "string" && nextPageCursor.length <= 1024
          && !/[\u0000-\u001f\u007f]/.test(nextPageCursor) && !seenCursors.has(nextPageCursor));
        for (const item of list) {
          const position = livePosition(item);
          if (!position) continue;
          const identity = position.symbol + ":" + position.side;
          requireResponse(!seenPositions.has(identity));
          seenPositions.add(identity);
          positions.push(position);
        }
        time = Math.min(time, result.time);
        cursor = nextPageCursor;
        if (!cursor) return { time, ...demoWallet(wallet.result), positions };
        seenCursors.add(cursor);
      }
      throw new BybitError("BYBIT_INVALID_RESPONSE");
    } catch (error) {
      if (error.code === "DEMO_AUTH") throw new BybitError("LIVE_AUTH");
      if (error.code === "DEMO_KEY_ENVIRONMENT") throw new BybitError("LIVE_KEY_ENVIRONMENT");
      throw error;
    }
  }

  async #demoGet(endpoint, key, secret, signal) {
    return this.#signedGet(DEMO_ORIGIN, endpoint, key, secret, signal);
  }

  async #linearGet(url, signal) {
    const response = await this.#get(url, signal);
    const now = this.#now();
    requireResponse(validTimestamp(now) && response.time <= now + 2000 && response.time >= now - 60_000);
    return response;
  }

  async #signedGet(origin, endpoint, key, secret, signal) {
    const url = new URL(origin + endpoint);
    const now = this.#now();
    if (!validTimestamp(now)) throw new BybitError("DEMO_AUTH");
    const timestamp = String(now);
    const signature = createHmac("sha256", secret)
      .update(timestamp + key + RECV_WINDOW + url.search.slice(1))
      .digest("hex");
    return this.#get(url.href, signal, {
      "X-BAPI-API-KEY": key,
      "X-BAPI-TIMESTAMP": timestamp,
      "X-BAPI-RECV-WINDOW": RECV_WINDOW,
      "X-BAPI-SIGN": signature
    });
  }

  async #demoPost(endpoint, { key, secret }, body, signal) {
    if (endpoint !== "/v5/order/create" && endpoint !== "/v5/order/cancel") throw new BybitError("VALIDATION_ERROR");
    const now = this.#now();
    if (!validTimestamp(now)) throw new BybitError("DEMO_AUTH");
    const timestamp = String(now);
    const signature = createHmac("sha256", secret).update(timestamp + key + RECV_WINDOW + body).digest("hex");
    return this.#request(DEMO_ORIGIN + endpoint, signal, {
      "X-BAPI-API-KEY": key, "X-BAPI-TIMESTAMP": timestamp, "X-BAPI-RECV-WINDOW": RECV_WINDOW,
      "X-BAPI-SIGN": signature, "Content-Type": "application/json"
    }, body);
  }

  async #get(url, callerSignal, auth) {
    return this.#request(url, callerSignal, auth);
  }

  async #request(url, callerSignal, auth, body) {
    const deadline = new AbortController();
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal;
    if (signal.aborted) throw new BybitError("BYBIT_UNAVAILABLE");

    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(new BybitError("BYBIT_UNAVAILABLE"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const timer = setTimeout(() => deadline.abort(), this.#timeoutMs);
    try {
      return await Promise.race([aborted, this.#readResponse(url, signal, auth, body)]);
    } catch (error) {
      if (error instanceof BybitError) throw error;
      throw new BybitError("BYBIT_UNAVAILABLE");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  async #readResponse(url, signal, auth, body) {
    const response = await this.#fetch(url, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      headers: { Accept: "application/json", ...auth },
      ...(body === undefined ? {} : { body }),
      signal
    });
    if (signal.aborted || !response.ok || response.redirected) {
      if (response.body) void response.body.cancel().catch(() => {});
      if (response.status === 429) throw new BybitError("BYBIT_RATE_LIMITED");
      if (auth && response.status === 401) throw new BybitError("DEMO_AUTH");
      throw new BybitError("BYBIT_UNAVAILABLE");
    }

    const payload = await readJson(response, signal);
    requireResponse(payload && Number.isSafeInteger(payload.retCode));
    if (body !== undefined && url === DEMO_ORIGIN + "/v5/order/create" && CREATE_REJECTION_CODES.has(payload.retCode)) {
      throw Object.assign(new BybitError("DEMO_ORDER_REJECTED"), { exchangeCode: payload.retCode });
    }
    if (RATE_LIMIT_CODES.has(payload.retCode)) throw new BybitError("BYBIT_RATE_LIMITED");
    if (auth && payload.retCode === 10003) throw new BybitError("DEMO_KEY_ENVIRONMENT");
    if (auth && AUTH_CODES.has(payload.retCode)) throw new BybitError("DEMO_AUTH");
    if (payload.retCode !== 0) throw new BybitError("BYBIT_UNAVAILABLE");
    requireResponse(validTimestamp(payload.time) && payload.result &&
      typeof payload.result === "object" && !Array.isArray(payload.result));
    return { time: payload.time, result: payload.result };
  }
}

module.exports = { BybitClient, USDT_SYMBOL };
