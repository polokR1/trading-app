"use strict";

const { createHmac } = require("node:crypto");

const SYMBOL = "BTCUSDT";
const PUBLIC_TICKERS = "https://api.bybit.com/v5/market/tickers";
const DEMO_ORIGIN = "https://api-demo.bybit.com";
const RECV_WINDOW = "5000";
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_BTC_PRICE = 10_000_000;
const RATE_LIMIT_CODES = new Set([429, 10006, 10018]);
const AUTH_CODES = new Set([-2015, -1, 10002, 10003, 10004, 10005, 10007, 10010, 33004]);
const ERROR_MESSAGES = {
  BYBIT_UNAVAILABLE: "Nie udało się połączyć z Bybit lub pobrać danych.",
  BYBIT_INVALID_RESPONSE: "Bybit zwrócił nieprawidłowe lub niepełne dane.",
  BYBIT_RATE_LIMITED: "Bybit ograniczył liczbę zapytań.",
  DEMO_AUTH: "Bybit Demo nie mógł uwierzytelnić odczytu. Sprawdź klucz i czas systemowy.",
  DEMO_READ_ONLY_REQUIRED: "Odczyt konta wymaga klucza Bybit Demo z uprawnieniami tylko do odczytu.",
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

function decimal(value) {
  requireResponse(typeof value === "string" && value.length <= 64 && /^-?\d+(?:\.\d+)?$/.test(value));
  return value;
}

function btcPrice(value) {
  const price = Number(decimal(value));
  requireResponse(Number.isFinite(price) && price > 0 && price <= MAX_BTC_PRICE);
  return price;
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

  async demoAccount(credentials, { signal } = {}) {
    const { key, secret } = credentials ?? {};
    if (!validCredential(key) || !validCredential(secret)) throw new BybitError("DEMO_AUTH");

    const keyInfo = await this.#demoGet("/v5/user/query-api", key, secret, signal);
    if (keyInfo.result.readOnly !== 1) throw new BybitError("DEMO_READ_ONLY_REQUIRED");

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

  async #demoGet(endpoint, key, secret, signal) {
    const url = new URL(DEMO_ORIGIN + endpoint);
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

  async #get(url, callerSignal, auth) {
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
      return await Promise.race([aborted, this.#readResponse(url, signal, auth)]);
    } catch (error) {
      if (error instanceof BybitError) throw error;
      throw new BybitError("BYBIT_UNAVAILABLE");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  async #readResponse(url, signal, auth) {
    const response = await this.#fetch(url, {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      headers: { Accept: "application/json", ...auth },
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
    if (RATE_LIMIT_CODES.has(payload.retCode)) throw new BybitError("BYBIT_RATE_LIMITED");
    if (auth && AUTH_CODES.has(payload.retCode)) throw new BybitError("DEMO_AUTH");
    if (payload.retCode !== 0) throw new BybitError("BYBIT_UNAVAILABLE");
    requireResponse(validTimestamp(payload.time) && payload.result &&
      typeof payload.result === "object" && !Array.isArray(payload.result));
    return { time: payload.time, result: payload.result };
  }
}

module.exports = { BybitClient };
