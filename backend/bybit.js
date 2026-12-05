"use strict";

const { createHmac } = require("node:crypto");
const { BybitClock, BYBIT_TIME_SYNC_MESSAGE } = require("./bybit-clock");

const SYMBOL = "BTCUSDT";
const PUBLIC_ORIGIN = "https://api.bybit.com";
const PUBLIC_TICKERS = `${PUBLIC_ORIGIN}/v5/market/tickers`;
const DEMO_ORIGIN = "https://api-demo.bybit.com";
const ACCOUNT_INFO_PATH = "/v5/account/info";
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
const AUTH_CODES = new Set([-2015, -1, 10004, 10005, 10007, 10010, 33004]);
const CLOCK_REJECTED = 10002;
const ORDER_LINK_ID = /^[A-Za-z0-9_-]{1,36}$/;
const ORDER_ID = /^[A-Za-z0-9-]{1,64}$/;
const TRADE_RECORD_ID = /^[A-Za-z0-9_-]{1,128}$/;
const COIN_NAME = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;
const ORDER_STATUSES = new Set(["New", "PartiallyFilled", "Untriggered", "Rejected", "PartiallyFilledCanceled", "Filled", "Cancelled", "Triggered", "Deactivated"]);
const TERMINAL_STATUSES = new Set(["Rejected", "PartiallyFilledCanceled", "Filled", "Cancelled", "Deactivated"]);
const MARGIN_MODES = new Set(["ISOLATED_MARGIN", "REGULAR_MARGIN", "PORTFOLIO_MARGIN"]);
const TRADING_PAGE_LIMIT = 50;
const EXECUTIONS_PAGE_LIMIT = 100;
const TRADING_MAX_PAGES = 10;
const IOC_CLOCK_TOLERANCE_MS = 30_000;
const IOC_HISTORY_AFTER_MS = 300_000;
const CREATE_REJECTION_CODES = new Set([
  170121, 170124, 170130, 170131, 170132, 170133, 170134, 170136, 170137, 170140,
  170151, 170157, 170192, 170193, 170194, 170209, 170210, 170371, 170372, 170381, 170382
]);
const FUTURES_CREATE_REJECTION_CODES = new Set([
  110003, 110004, 110006, 110007, 110012, 110017, 110020, 110021, 110023, 110032, 110040,
  110042, 110044, 110045, 110066, 110074, 110086, 110089, 110090, 110094, 110120, 110121,
  110123, 110124, 110125, 110131, 110132, 110134
]);
const TRADING_READ_STAGES = Object.freeze(["identity", "instrument", "wallet", "open-orders", "account-info", "position", "quote"]);
const RESPONSE_CODES = new WeakMap();
const ERROR_MESSAGES = {
  BYBIT_UNAVAILABLE: "Nie udało się połączyć z Bybit lub pobrać danych.",
  BYBIT_INVALID_RESPONSE: "Bybit zwrócił nieprawidłowe lub niepełne dane.",
  BYBIT_RATE_LIMITED: "Bybit ograniczył liczbę zapytań.",
  BYBIT_TIME_SYNC: BYBIT_TIME_SYNC_MESSAGE,
  BYBIT_TRADE_PERMISSION_REQUIRED: "Handel automatyczny wymaga klucza z prawem zapisu na wybranym rynku.",
  BYBIT_ORDER_REJECTED: "Bybit odrzucił zlecenie. Sprawdź środki i warunki handlu.",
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
  constructor(code, exchangeCode) {
    super(ERROR_MESSAGES[code]);
    this.code = code;
    if (Number.isSafeInteger(exchangeCode) && exchangeCode !== 0 && Math.abs(exchangeCode) <= 2_147_483_647) {
      RESPONSE_CODES.set(this, exchangeCode);
    }
  }
}

async function tradingRead(readStage, read) {
  try { return await read(); }
  catch (error) {
    // Attribute transport and parser failures without retaining URLs, raw responses or causes.
    const safe = error instanceof BybitError ? error : new BybitError("BYBIT_INVALID_RESPONSE");
    safe.readStage = readStage;
    if (RESPONSE_CODES.has(safe)) safe.exchangeCode = RESPONSE_CODES.get(safe);
    throw safe;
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

function accountUid(value) {
  const uid = Number.isSafeInteger(value) ? String(value) : value;
  requireResponse(typeof uid === "string" && /^[1-9]\d{0,31}$/.test(uid));
  return uid;
}

function orderAcknowledgement(result, linkId) {
  requireResponse(typeof result.orderId === "string" && ORDER_ID.test(result.orderId) && result.orderLinkId === linkId);
  return { orderId: result.orderId };
}

function demoOrder(result, linkId, time, expected) {
  requireResponse(result.category === "spot" && Array.isArray(result.list) && result.list.length <= 1);
  requireResponse(result.nextPageCursor === undefined || result.nextPageCursor === "");
  if (result.list.length === 0) return null;
  const item = result.list[0];
  requireResponse(item?.symbol === SYMBOL && item.orderLinkId === linkId
    && typeof item.orderId === "string" && ORDER_ID.test(item.orderId) && ORDER_STATUSES.has(item.orderStatus));
  const filledQty = decimal(item.cumExecQty);
  requireResponse(Number.isFinite(Number(filledQty)) && Number(filledQty) >= 0 && !filledQty.startsWith("-"));
  if (expected) {
    verifyTicket(item, expected, "spot", "GTC");
    verifyExecutedQty(item.orderStatus, decimalUnits(filledQty), decimalUnits(expected.qty), "spot");
  }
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
  if (expected) {
    const created = stringTimestamp(item.createdTime);
    requireResponse(created >= expected.createdAt - IOC_CLOCK_TOLERANCE_MS && created <= updatedAt);
    if (avgPrice !== null) {
      const average = decimalUnits(avgPrice), limit = decimalUnits(expected.price);
      requireResponse(expected.side === "Buy" ? average <= limit : average >= limit);
    }
  }
  return { orderId: item.orderId, status: item.orderStatus, filledQty: Number(filledQty) === 0 ? "0" : exactDecimal(filledQty), avgPrice, updatedAt };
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

function tradingCategory(market) {
  if (market === "spot") return "spot";
  if (market === "futures") return "linear";
  throw new BybitError("VALIDATION_ERROR");
}

function tradingBase(symbol) {
  if (typeof symbol !== "string" || !USDT_SYMBOL.test(symbol) || symbol === "USDTUSDT") {
    throw new BybitError("VALIDATION_ERROR");
  }
  return symbol.slice(0, -4);
}

function tradingConnection(environment, credentials) {
  if (environment !== "demo-trading" && environment !== "live-trading") throw new BybitError("VALIDATION_ERROR");
  const { key, secret } = credentials ?? {};
  const demo = environment === "demo-trading";
  if (!validCredential(key) || !validCredential(secret)) throw new BybitError(demo ? "DEMO_AUTH" : "LIVE_AUTH");
  return { origin: demo ? DEMO_ORIGIN : PUBLIC_ORIGIN, key, secret };
}

function responseList(result, category, maxRows) {
  requireResponse((category === undefined || result.category === category)
    && Array.isArray(result.list) && result.list.length <= maxRows);
  return result.list;
}

function pageCursor(cursor) {
  requireResponse(typeof cursor === "string" && cursor.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(cursor));
  return cursor;
}

function exactDecimal(value) {
  requireResponse(positiveDecimal(value));
  const [whole, fraction = ""] = value.split(".");
  const integer = whole.replace(/^0+(?=\d)/, "");
  const remainder = fraction.replace(/0+$/, "");
  return remainder ? integer + "." + remainder : integer;
}

function decimalUnits(value) {
  // Exchange decimals are bounded to 64 characters. A common scale keeps size comparisons exact.
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(64, "0"));
}

function tradingRules(result, category, symbol, base) {
  const [item] = responseList(result, category, 1);
  requireResponse((result.nextPageCursor === undefined || result.nextPageCursor === "") && item?.symbol === symbol
    && item.baseCoin === base && item.quoteCoin === "USDT" && item.status === "Trading");
  const { lotSizeFilter: lot = {}, priceFilter: price = {} } = item;
  const tickSize = exactDecimal(price?.tickSize);
  if (category === "spot") {
    requireResponse(SPOT_CRYPTO_TYPES.has(item.symbolType));
    // Spot now enforces minOrderAmt and maxLimitOrderQty. Its old min quantity and max notional are deprecated.
    const qtyStep = exactDecimal(lot?.basePrecision);
    const maxQty = exactDecimal(lot?.maxLimitOrderQty);
    requireResponse(decimalUnits(maxQty) >= decimalUnits(qtyStep));
    return { base, tickSize, qtyStep, minQty: qtyStep, maxQty, minNotional: exactDecimal(lot.minOrderAmt),
      maxNotional: null, minPrice: null, maxPrice: null };
  }
  requireResponse(LINEAR_CRYPTO_TYPES.has(item.symbolType) && item.contractType === "LinearPerpetual"
    && item.settleCoin === "USDT" && (item.isPreListing === undefined || item.isPreListing === false));
  const qtyStep = exactDecimal(lot?.qtyStep);
  const minQty = exactDecimal(lot?.minOrderQty);
  const maxQty = exactDecimal(lot?.maxOrderQty);
  const minPrice = exactDecimal(price?.minPrice);
  const maxPrice = exactDecimal(price?.maxPrice);
  requireResponse(decimalUnits(qtyStep) <= decimalUnits(minQty) && decimalUnits(minQty) <= decimalUnits(maxQty)
    && decimalUnits(minPrice) <= decimalUnits(maxPrice));
  return { base, tickSize, qtyStep, minQty, maxQty, minNotional: exactDecimal(lot.minNotionalValue),
    maxNotional: null, minPrice, maxPrice };
}

function coinBalances(asset) {
  const cash = strictNumber(asset.walletBalance, true);
  const pnl = strictNumber(asset.unrealisedPnl, true);
  const locked = strictNumber(asset.locked);
  const bonus = strictNumber(asset.bonus);
  const interest = strictNumber(asset.accruedInterest);
  const borrow = strictNumber(asset.borrowAmount);
  const spotBorrow = asset.spotBorrow === undefined ? 0 : strictNumber(asset.spotBorrow);
  const hedged = asset.spotHedgingQty === undefined ? 0 : strictNumber(asset.spotHedgingQty);
  requireResponse([cash, pnl, locked, bonus, interest, borrow, spotBorrow, hedged].every(Number.isFinite));
  const debt = Math.max(borrow, spotBorrow) + interest;
  const held = Math.max(0, cash);
  const borrowed = cash < 0 || debt > 0;
  // Portfolio margin omits per-coin initial margins. A balance alone cannot prove free cash there.
  const margins = [asset.totalOrderIM, asset.totalPositionIM];
  const reserve = margins.map(value => value === "" ? 0 : strictNumber(value));
  requireResponse(reserve.every(Number.isFinite));
  const available = margins.includes("") ? 0 : Math.max(0,
    cash - locked - bonus - debt - hedged - reserve[0] - reserve[1] + Math.min(0, pnl));
  return { available, held, borrowed };
}

function tradingWallet(result, base, futures = false) {
  requireResponse(Array.isArray(result.list) && result.list.length === 1);
  const wallet = result.list[0];
  requireResponse(wallet?.accountType === "UNIFIED" && Array.isArray(wallet.coin) && wallet.coin.length <= (futures ? 1 : 2));
  const coins = new Map();
  for (const asset of wallet.coin) {
    requireResponse((asset?.coin === "USDT" || (!futures && asset?.coin === base)) && !coins.has(asset.coin));
    coins.set(asset.coin, coinBalances(asset));
  }
  const empty = { available: 0, held: 0, borrowed: false };
  const quote = coins.get("USDT") ?? empty;
  const holding = futures ? empty : coins.get(base) ?? empty;
  return { availableQuote: quote.available, baseBalance: holding.available, baseHeld: holding.held, baseBorrowed: holding.borrowed };
}

function tradingOpenOrders(result, category, symbol) {
  const list = responseList(result, category, 1);
  const cursor = pageCursor(result.nextPageCursor);
  if (list.length === 0) {
    requireResponse(cursor === "");
    return false;
  }
  const [item] = list;
  requireResponse(item?.symbol === symbol && typeof item.orderId === "string" && ORDER_ID.test(item.orderId)
    && ORDER_STATUSES.has(item.orderStatus) && !TERMINAL_STATUSES.has(item.orderStatus));
  return true;
}

function tradingSequence(value) {
  if (value == null) return null;
  const seq = Number.isSafeInteger(value) ? String(value) : value;
  requireResponse(typeof seq === "string" && /^(?:0|[1-9]\d{0,18})$/.test(seq) && BigInt(seq) <= 9_223_372_036_854_775_807n);
  return seq;
}

function readTradingPosition(item, symbol, marginMode) {
  requireResponse(item?.symbol === symbol && [0, 1, 2].includes(item.positionIdx)
    && [0, 1].includes(item.autoAddMargin));
  const qty = strictNumber(item.size);
  requireResponse(Number.isFinite(qty) && (qty === 0 ? item.side === "" : ["Buy", "Sell"].includes(item.side)));
  const side = qty === 0 ? null : item.side === "Buy" ? "long" : "short";
  requireResponse(qty === 0 || item.positionIdx === 0 || side === (item.positionIdx === 1 ? "long" : "short"));
  const exactLeverage = marginMode === "PORTFOLIO_MARGIN" && item.leverage === "" ? null : exactDecimal(item.leverage);
  const leverage = exactLeverage === null ? null : Number(exactLeverage);
  requireResponse(leverage === null || (leverage >= 1 && (leverage !== 1 || exactLeverage === "1")));
  const averagePrice = qty === 0 ? null : strictNumber(item.avgPrice);
  requireResponse(averagePrice === null || averagePrice > 0);
  const seq = qty === 0 && (item.seq === -1 || item.seq === "-1") ? null : tradingSequence(item.seq);
  return { qty, side, positionIdx: item.positionIdx, leverage, autoAddMargin: item.autoAddMargin === 1, averagePrice, seq };
}

function tradingPositionState(result, symbol, marginMode) {
  const rows = responseList(result, "linear", 2);
  const cursor = pageCursor(result.nextPageCursor);
  if (rows.length === 2 && rows.some(row => row.positionIdx === 1) && rows.some(row => row.positionIdx === 2)) {
    const positions = rows.map(row => readTradingPosition(row, symbol, marginMode)).sort((a, b) => a.positionIdx - b.positionIdx);
    return { positionMode: "hedge", position: null, positions };
  }
  requireResponse(rows.length === 1 && cursor === "");
  return { position: readTradingPosition(rows[0], symbol, marginMode) };
}

function tradingFeeDetail(value) {
  const totals = new Map();
  if (value == null || value === "") return totals;
  requireResponse(typeof value === "object" && !Array.isArray(value));
  for (const [coin, fee] of Object.entries(value)) {
    requireResponse(COIN_NAME.test(coin) && Number.isFinite(strictNumber(fee, true)));
    totals.set(coin, decimalUnits(fee));
  }
  return totals;
}

function verifyTicket(item, expected, category, timeInForce) {
  requireResponse(item.orderType === "Limit" && item.timeInForce === timeInForce && item.side === expected.side
    && (!expected.orderId || item.orderId === expected.orderId)
    && exactDecimal(item.qty) === exactDecimal(expected.qty) && exactDecimal(item.price) === exactDecimal(expected.price)
    && (category === "spot" ? item.isLeverage === "0" : item.positionIdx === (expected.positionIdx ?? 0) && item.reduceOnly === expected.reduceOnly)
    && !["Untriggered", "Triggered"].includes(item.orderStatus));
}

function verifyExecutedQty(status, filled, requested, category) {
  requireResponse(filled <= requested && (status !== "Filled" || filled === requested)
    && (status !== "PartiallyFilled" || (filled > 0n && filled < requested))
    && (status !== "PartiallyFilledCanceled" || (category === "spot" && filled > 0n && filled < requested))
    && (!["New", "Rejected", "Deactivated"].includes(status) || filled === 0n));
}

function historyStatuses(category) {
  // Bybit excludes cancellations, deactivations and rejections from unfiltered history.
  return category === "spot" ? "New,PartiallyFilled,Filled,PartiallyFilledCanceled,Cancelled,Rejected,Deactivated"
    : "New,PartiallyFilled,Filled,Cancelled,Rejected";
}

function tradingOrder(rows, category, symbol, linkId, time, expected) {
  requireResponse(rows.length <= 1);
  if (rows.length === 0) return null;
  const [item] = rows;
  requireResponse(item?.symbol === symbol && item.orderLinkId === linkId && typeof item.orderId === "string"
    && ORDER_ID.test(item.orderId) && ORDER_STATUSES.has(item.orderStatus) && item.orderType === "Limit"
    && item.timeInForce === "IOC" && ["Buy", "Sell"].includes(item.side));
  const { orderStatus: status, cumExecQty, orderId, side } = item;
  const filledQty = strictNumber(cumExecQty);
  const createdTime = stringTimestamp(item.createdTime);
  requireResponse(filledQty >= 0 && createdTime <= time + 2000 && positiveDecimal(item.qty));
  const filled = decimalUnits(cumExecQty);
  const requested = decimalUnits(item.qty);
  if (expected) verifyTicket(item, expected, category, "IOC");
  verifyExecutedQty(status, filled, requested, category);
  const feeTotals = TERMINAL_STATUSES.has(status) ? tradingFeeDetail(item.cumFeeDetail) : null;
  return { orderId, status, side, createdTime, filledQty, filled, feeTotals };
}

function tradingFills(rows, latestTime, category, symbol, linkId, order) {
  const fills = new Map();
  const fees = new Map();
  const expectedFees = order.feeTotals;
  // Prefer the matching order's fee denomination. Standard USDT perpetual API orders use USDT.
  let defaultFeeCurrency = null;
  if (expectedFees.size === 1) defaultFeeCurrency = expectedFees.keys().next().value;
  else if (expectedFees.size === 0 && category === "linear") defaultFeeCurrency = "USDT";
  let totalQty = 0n;
  let feesKnown = true;
  for (const row of rows) {
    requireResponse(row?.symbol === symbol && row.orderId === order.orderId && row.orderLinkId === linkId
      && row.side === order.side && row.orderType === "Limit" && row.execType === "Trade"
      && typeof row.execId === "string" && TRADE_RECORD_ID.test(row.execId) && !fills.has(row.execId));
    const qty = strictNumber(row.execQty);
    const price = strictNumber(row.execPrice);
    const fee = strictNumber(row.execFee, true);
    const at = stringTimestamp(row.execTime);
    requireResponse(qty > 0 && price > 0 && Number.isFinite(fee) && at >= order.createdTime && at <= latestTime);
    requireResponse(row.feeCurrency === undefined || row.feeCurrency === "" ||
      (typeof row.feeCurrency === "string" && COIN_NAME.test(row.feeCurrency)));
    const feeCurrency = row.feeCurrency || defaultFeeCurrency;
    if (feeCurrency === null || (row.extraFees !== undefined && row.extraFees !== "")) feesKnown = false;
    if (feeCurrency !== null) fees.set(feeCurrency, (fees.get(feeCurrency) ?? 0n) + decimalUnits(row.execFee));
    totalQty += decimalUnits(row.execQty);
    const fill = { id: row.execId, qty, price, fee, feeCurrency, time: at };
    if (category === "linear") fill.seq = tradingSequence(row.seq);
    fills.set(row.execId, fill);
  }
  if (totalQty !== order.filled || !feesKnown) return null;
  if (expectedFees.size > 0) {
    const currencies = new Set([...fees.keys(), ...expectedFees.keys()]);
    for (const coin of currencies) if ((fees.get(coin) ?? 0n) !== (expectedFees.get(coin) ?? 0n)) return null;
  }
  return [...fills.values()].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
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
  #publicReads = new Map();
  #now;
  #timeoutMs;
  #clock;

  constructor({ fetch = globalThis.fetch, now = () => Date.now(), monotonicNow = () => performance.now(), timeoutMs = 2500 } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new RangeError("Nieprawidłowy limit czasu połączenia z Bybit.");
    }
    this.#fetch = fetch;
    this.#now = now;
    this.#timeoutMs = timeoutMs;
    this.#clock = new BybitClock({ now, monotonicNow, readTime: origin => this.#get(origin + "/v5/market/time") });
  }

  accountNow(environment) {
    return this.#clock.estimatedNow(environment === "live" ? PUBLIC_ORIGIN : DEMO_ORIGIN);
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
        // Optional public metrics for Market Intelligence; an absent field is
        // not zero and does not affect the existing trading eligibility rules.
        const openInterest = strictNumber(row.openInterest), openInterestValue = strictNumber(row.openInterestValue);
        tickers.push({ symbol: row.symbol, price, bid, ask, mark, turnover, fundingRate, nextFundingAt,
          ...(openInterest >= 0 && openInterest <= 1e15 ? { openInterest } : {}),
          ...(openInterestValue >= 0 && openInterestValue <= 1e15 ? { openInterestValue } : {}) });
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
      const nextPageCursor = pageCursor(response.result.nextPageCursor);
      requireResponse(!seenCursors.has(nextPageCursor));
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

  // Public risk information for the calculator only. No account or leverage
  // setting is changed by this request. Select the tier by nominal USDT size.
  async linearRiskSpec(symbol, notionalUsdt, { signal } = {}) {
    if (typeof symbol !== "string" || !USDT_SYMBOL.test(symbol) || typeof notionalUsdt !== "number"
        || !Number.isFinite(notionalUsdt) || notionalUsdt <= 0 || notionalUsdt > 1e9) throw new BybitError("VALIDATION_ERROR");
    const instrumentReply = await this.#linearGet(`${PUBLIC_ORIGIN}/v5/market/instruments-info?category=linear&symbol=${symbol}`, signal);
    const instruments = linearList(instrumentReply.result, 1), instrument = instruments[0];
    requireResponse(instruments.length === 1 && instrument?.symbol === symbol && linearInstrument(instrument));
    const filter = instrument.leverageFilter;
    const minLeverage = strictNumber(filter?.minLeverage), instrumentMaxLeverage = strictNumber(filter?.maxLeverage);
    const leverageStep = strictNumber(filter?.leverageStep);
    requireResponse(minLeverage >= 1 && instrumentMaxLeverage >= minLeverage && leverageStep > 0);
    let cursor = "", time = instrumentReply.time;
    const tiers = [], cursors = new Set();
    const numeric = value => typeof value === "number" && Number.isFinite(value) ? value : strictNumber(value);
    for (let page = 0; page < 8; page++) {
      const suffix = cursor ? "&cursor=" + encodeURIComponent(cursor) : "";
      const reply = await this.#linearGet(`${PUBLIC_ORIGIN}/v5/market/risk-limit?category=linear&symbol=${symbol}${suffix}`, signal);
      time = Math.min(time, reply.time);
      for (const row of linearList(reply.result, 200)) {
        const riskLimitValue = numeric(row?.riskLimitValue), rate = numeric(row?.maintenanceMargin), initial = numeric(row?.initialMargin);
        const maxLeverage = numeric(row?.maxLeverage);
        // Bybit returns an empty deduction string on the lowest tier.
        const deduction = row?.isLowestRisk === 1 && row.mmDeduction === "" ? 0 : numeric(row?.mmDeduction ?? 0);
        requireResponse(row?.symbol === symbol && riskLimitValue > 0 && rate > 0 && rate < 1 && initial >= rate
          && initial <= 1 && maxLeverage >= 1 && deduction >= 0);
        tiers.push({ riskLimitValue, maintenanceMarginPct: 100 * rate, initialMarginPct: 100 * initial,
          maxLeverage, maintenanceDeductionUsdt: deduction });
      }
      const next = pageCursor(reply.result.nextPageCursor ?? "");
      requireResponse(!cursors.has(next));
      if (!next) break;
      requireResponse(page < 7);
      cursors.add(next); cursor = next;
    }
    const tier = tiers.sort((a, b) => a.riskLimitValue - b.riskLimitValue).find(t => t.riskLimitValue >= notionalUsdt);
    if (!tier) throw new BybitError("VALIDATION_ERROR");
    const maxLeverage = Math.min(instrumentMaxLeverage, tier.maxLeverage);
    requireResponse(maxLeverage >= minLeverage);
    return { symbol, time, ...tier, minLeverage, instrumentMaxLeverage, maxLeverage, leverageStep,
      source: "public-bybit-v5", notionalUsdt, estimateOnly: true };
  }

  async publicOrderbook(market, symbol, { signal } = {}) {
    const category = tradingCategory(market);
    tradingBase(symbol);
    const { result, time } = await this.#get(`${PUBLIC_ORIGIN}/v5/market/orderbook?category=${category}&symbol=${symbol}&limit=5`, signal);
    const side = (rows, bid) => {
      requireResponse(Array.isArray(rows) && rows.length > 0 && rows.length <= 5);
      const levels = rows.map(pair => {
        requireResponse(Array.isArray(pair) && pair.length === 2);
        const price = strictNumber(pair[0]), size = strictNumber(pair[1]);
        requireResponse(price > 0 && size > 0 && Number.isFinite(price * size));
        return { price, size };
      });
      requireResponse(levels.every((level, i) => i === 0 || (bid ? level.price < levels[i - 1].price : level.price > levels[i - 1].price)));
      return { best: levels[0].price, topUsdt: levels[0].price * levels[0].size,
        totalUsdt: levels.reduce((sum, level) => sum + level.price * level.size, 0) };
    };
    requireResponse(result.s === symbol && validTimestamp(result.ts) && validTimestamp(time)
      && result.ts <= time + 2000 && time - result.ts <= 10_000);
    const bids = side(result.b, true), asks = side(result.a, false);
    requireResponse(asks.best >= bids.best && Number.isFinite(bids.totalUsdt + asks.totalUsdt));
    const mid = (asks.best + bids.best) / 2;
    return { symbol, market, time: result.ts, bid: bids.best, ask: asks.best, bidTopUsdt: bids.topUsdt, askTopUsdt: asks.topUsdt,
      spreadPct: 100 * (asks.best - bids.best) / mid,
      imbalance: (bids.totalUsdt - asks.totalUsdt) / (bids.totalUsdt + asks.totalUsdt) };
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
    const { tickSize, qtyStep, minNotional, maxQty } = await this.tradingInstrument("spot", SYMBOL, { signal });
    return { tickSize, basePrecision: qtyStep, minOrderAmt: minNotional, maxLimitOrderQty: maxQty };
  }

  async tradingIdentity(environment, market, credentials, { signal } = {}) {
    return tradingRead("identity", async () => {
      const category = tradingCategory(market);
      const connection = tradingConnection(environment, credentials);
      const { result } = await this.#tradingGet(connection, "/v5/user/query-api", null, signal);
      const permissions = category === "spot" ? result.permissions?.Spot : result.permissions?.ContractTrade;
      const required = category === "spot" ? ["SpotTrade"] : ["Order", "Position"];
      if (result.readOnly !== 0 || !Array.isArray(permissions) || !required.every(value => permissions.includes(value))) {
        throw new BybitError("BYBIT_TRADE_PERMISSION_REQUIRED");
      }
      return { uid: accountUid(result.userID) };
    });
  }

  async tradingInstrument(market, symbol, { signal } = {}) {
    return tradingRead("instrument", async () => {
      const category = tradingCategory(market);
      const base = tradingBase(symbol);
      const { result } = await this.#get(`${PUBLIC_ORIGIN}/v5/market/instruments-info?category=${category}&symbol=${symbol}`, signal);
      return tradingRules(result, category, symbol, base);
    });
  }

  async tradingQuote(market, symbol, { signal } = {}) {
    return tradingRead("quote", async () => {
      const category = tradingCategory(market);
      tradingBase(symbol);
      const { result, time } = await this.#get(`${PUBLIC_TICKERS}?category=${category}&symbol=${symbol}`, signal);
      const [ticker] = responseList(result, category, 1);
      requireResponse(ticker?.symbol === symbol);
      const bid = strictNumber(ticker.bid1Price);
      const ask = strictNumber(ticker.ask1Price);
      const mark = strictNumber(category === "spot" ? ticker.lastPrice : ticker.markPrice);
      requireResponse(bid > 0 && ask >= bid && mark > 0);
      const nextFundingAt = category === "linear" ? stringTimestamp(ticker.nextFundingTime) : null;
      requireResponse(nextFundingAt === null || (nextFundingAt >= time && nextFundingAt <= time + DAY_MS));
      return { symbol, bid, ask, mark, time, nextFundingAt };
    });
  }

  async tradingAccount(environment, market, credentials, symbol, { signal } = {}) {
    const category = tradingCategory(market);
    const base = tradingBase(symbol);
    const connection = tradingConnection(environment, credentials);
    const futures = category === "linear";
    const [balances, hasOpenOrders, marginMode, position] = await Promise.all([
      tradingRead("wallet", async () => {
        // USDT-settled contracts need USDT collateral; their base can be absent from the wallet currency catalog.
        const { result } = await this.#tradingGet(connection, "/v5/account/wallet-balance",
          { accountType: "UNIFIED", coin: futures ? "USDT" : "USDT," + base }, signal);
        return tradingWallet(result, base, futures);
      }),
      tradingRead("open-orders", async () => {
        const { result } = await this.#tradingGet(connection, "/v5/order/realtime", { category, symbol, openOnly: 0, limit: 1 }, signal);
        return tradingOpenOrders(result, category, symbol);
      }),
      futures ? tradingRead("account-info", async () => {
        const { result } = await this.#tradingGet(connection, ACCOUNT_INFO_PATH, null, signal);
        requireResponse(MARGIN_MODES.has(result.marginMode));
        return result.marginMode;
      }) : null,
      futures ? tradingRead("position", () => this.#tradingGet(connection, "/v5/position/list", { category, symbol }, signal)) : null
    ]);
    if (!futures) return { ...balances, hasOpenOrders, position: null };
    const positionState = await tradingRead("position", () => tradingPositionState(position.result, symbol, marginMode));
    // Futures entries require isolated cash. The book separately checks the
    // leverage, ownership, and all position slots before submitting.
    if (marginMode !== "ISOLATED_MARGIN") balances.availableQuote = 0;
    return { ...balances, hasOpenOrders, marginMode, ...positionState };
  }

  async tradingLeverage(environment, credentials, symbol, leverage, { signal } = {}) {
    tradingBase(symbol);
    if (!Number.isInteger(leverage) || leverage < 2 || leverage > 10) throw new BybitError("VALIDATION_ERROR");
    const connection = tradingConnection(environment, credentials);
    const body = JSON.stringify({ category: "linear", symbol, buyLeverage: String(leverage), sellLeverage: String(leverage) });
    await this.#signedRequest(connection.origin, "/v5/position/set-leverage", connection, signal, body);
  }

  async tradingSubmit(environment, market, credentials, order, { signal } = {}) {
    const category = tradingCategory(market);
    const connection = tradingConnection(environment, credentials);
    const keys = ["symbol", "side", "qty", "price", "linkId", "reduceOnly",
      ...(category === "linear" && Object.hasOwn(order ?? {}, "positionIdx") ? ["positionIdx"] : [])];
    if (!order || typeof order !== "object" || Array.isArray(order) || Reflect.ownKeys(order).length !== keys.length
        || !keys.every(key => Object.hasOwn(order, key))) throw new BybitError("VALIDATION_ERROR");
    const { symbol, side, qty, price, linkId, reduceOnly, positionIdx = 0 } = order;
    tradingBase(symbol);
    if (!["Buy", "Sell"].includes(side) || !positiveDecimal(qty) || !positiveDecimal(price) || !validLinkId(linkId)
        || typeof reduceOnly !== "boolean" || (category === "spot" && reduceOnly)
        || ![0, 1, 2].includes(positionIdx) || (positionIdx !== 0
          && (side === "Buy") !== (positionIdx === 1 ? !reduceOnly : reduceOnly))) throw new BybitError("VALIDATION_ERROR");

    const specific = category === "spot" ? { isLeverage: 0, orderFilter: "Order" } : { positionIdx, reduceOnly };
    const body = JSON.stringify({ category, symbol, side, orderType: "Limit", qty, price, timeInForce: "IOC",
      orderLinkId: linkId, ...specific });
    const rejection = { code: "BYBIT_ORDER_REJECTED", codes: category === "spot" ? CREATE_REJECTION_CODES : FUTURES_CREATE_REJECTION_CODES };
    const { result } = await this.#signedRequest(connection.origin, "/v5/order/create", connection, signal, body, rejection);
    return orderAcknowledgement(result, linkId);
  }

  async tradingFind(environment, market, credentials, lookup, { signal } = {}) {
    const category = tradingCategory(market);
    const connection = tradingConnection(environment, credentials);
    const { symbol, linkId, time: sentAt, expected } = lookup ?? {};
    tradingBase(symbol);
    const now = this.#now();
    if (!validLinkId(linkId) || (sentAt !== undefined && (!validTimestamp(sentAt) || !validTimestamp(now) || sentAt > now + 2000))) {
      throw new BybitError("VALIDATION_ERROR");
    }
    const params = { category, symbol, orderLinkId: linkId, orderFilter: "Order" };
    const realtime = await this.#tradingPages(connection, "/v5/order/realtime", params, signal);
    requireResponse(realtime);
    // IOC executions occur near the saved intent. Its time targets the historical search after the rolling window moves on.
    const window = sentAt === undefined ? {} : {
      startTime: Math.max(1, sentAt - IOC_CLOCK_TOLERANCE_MS),
      endTime: Math.min(realtime.time, now, sentAt + IOC_HISTORY_AFTER_MS)
    };
    requireResponse(window.startTime === undefined || window.startTime <= window.endTime);
    let order = tradingOrder(realtime.rows, category, symbol, linkId, realtime.time, expected);
    if (!order) {
      const history = await this.#tradingPages(connection, "/v5/order/history", { ...params, ...window, orderStatus: historyStatuses(category) }, signal);
      requireResponse(history);
      order = tradingOrder(history.rows, category, symbol, linkId, history.time, expected);
    }
    if (!order) return null;
    requireResponse(window.startTime === undefined || (order.createdTime >= window.startTime && order.createdTime <= window.endTime));
    const { orderId, status, filledQty } = order;
    let fills = null;
    if (TERMINAL_STATUSES.has(status)) {
      const page = await this.#tradingPages(connection, "/v5/execution/list",
        { category, symbol, orderId, orderLinkId: linkId, execType: "Trade", ...window }, signal);
      if (page) fills = tradingFills(page.rows, Math.min(page.time + 2000, window.endTime ?? Infinity), category, symbol, linkId, order);
    }
    return { orderId, status, filledQty, fills };
  }

  async tradingFunding(environment, credentials, range, { signal } = {}) {
    const connection = tradingConnection(environment, credentials);
    const { symbol, startTime, endTime } = range ?? {};
    const baseCoin = tradingBase(symbol);
    const now = this.#now();
    if (!validTimestamp(startTime) || !validTimestamp(endTime) || !validTimestamp(now) || startTime > endTime
        || endTime - startTime > 7 * DAY_MS || endTime > now + 2000) throw new BybitError("VALIDATION_ERROR");
    const result = await this.#tradingPages(connection, "/v5/account/transaction-log", {
      accountType: "UNIFIED", category: "linear", currency: "USDT", baseCoin, type: "SETTLEMENT", startTime, endTime
    }, signal);
    requireResponse(result && endTime <= result.time);
    const events = new Map();
    for (const row of result.rows) {
      requireResponse(typeof row?.symbol === "string" && row.symbol.length > 0);
      if (row.symbol !== symbol) continue;
      const { id } = row;
      const time = stringTimestamp(row.transactionTime);
      const amount = strictNumber(row.funding, true);
      requireResponse(row.category === "linear" && row.type === "SETTLEMENT" && row.currency === "USDT"
        && typeof id === "string" && TRADE_RECORD_ID.test(id) && !events.has(id)
        && time >= startTime && time <= endTime && Number.isFinite(amount));
      events.set(id, { id, time, amount });
    }
    return [...events.values()].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
  }

  async demoTradingIdentity(credentials, { signal } = {}) {
    const { key, secret } = requireCredentials(credentials);
    const { result } = await this.#demoGet("/v5/user/query-api", key, secret, signal);
    if (result.readOnly !== 0 || !Array.isArray(result.permissions?.Spot) || !result.permissions.Spot.includes("SpotTrade")) {
      throw new BybitError("DEMO_TRADE_PERMISSION_REQUIRED");
    }
    return accountUid(result.userID);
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

  async demoFindOrder(credentials, linkId, { signal, expected } = {}) {
    const { key, secret } = requireCredentials(credentials);
    if (!validLinkId(linkId) || (expected && !validTimestamp(expected.createdAt))) throw new BybitError("VALIDATION_ERROR");
    const query = "?category=spot&symbol=" + SYMBOL + "&orderLinkId=" + encodeURIComponent(linkId) + "&orderFilter=Order&limit=2";
    const realtime = await this.#demoGet("/v5/order/realtime" + query, key, secret, signal);
    const found = demoOrder(realtime.result, linkId, realtime.time, expected);
    if (found) return found;
    let path = "/v5/order/history" + query + "&orderStatus=" + encodeURIComponent(historyStatuses("spot"));
    if (expected) {
      const end = realtime.time;
      const start = Math.max(1, expected.createdAt - IOC_CLOCK_TOLERANCE_MS, end - 7 * DAY_MS);
      requireResponse(start <= end);
      path += "&startTime=" + start + "&endTime=" + end;
    }
    const history = await this.#demoGet(path, key, secret, signal);
    return demoOrder(history.result, linkId, history.time, expected);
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
      const list = linearList(result.result, 200);
      cursor = pageCursor(result.result.nextPageCursor);
      requireResponse(!seenCursors.has(cursor));
      for (const item of list) {
        const position = livePosition(item);
        if (!position) continue;
        const identity = position.symbol + ":" + position.side;
        requireResponse(!seenPositions.has(identity));
        seenPositions.add(identity);
        positions.push(position);
      }
      time = Math.min(time, result.time);
      if (!cursor) return { time, ...demoWallet(wallet.result), positions };
      seenCursors.add(cursor);
    }
    throw new BybitError("BYBIT_INVALID_RESPONSE");
  }

  async #demoGet(endpoint, key, secret, signal) {
    return this.#signedGet(DEMO_ORIGIN, endpoint, key, secret, signal);
  }

  async #tradingGet(connection, endpoint, params, signal) {
    const query = params ? "?" + new URLSearchParams(params) : "";
    return this.#signedRequest(connection.origin, endpoint + query, connection, signal);
  }

  async #tradingPages(connection, endpoint, params, signal) {
    const rows = [];
    const seen = new Set();
    let time = Infinity;
    let cursor = "";
    const hasCategory = endpoint !== "/v5/account/transaction-log";
    const limit = endpoint === "/v5/execution/list" ? EXECUTIONS_PAGE_LIMIT : TRADING_PAGE_LIMIT;
    for (let page = 0; page < TRADING_MAX_PAGES; page++) {
      const response = await this.#tradingGet(connection, endpoint,
        { ...params, limit, ...(cursor ? { cursor } : {}) }, signal);
      const result = response.result;
      requireResponse(hasCategory || result.category === undefined || result.category === params.category);
      rows.push(...responseList(result, hasCategory ? params.category : undefined, limit));
      time = Math.min(time, response.time);
      cursor = pageCursor(result.nextPageCursor);
      if (!cursor) return { rows, time };
      requireResponse(!seen.has(cursor));
      seen.add(cursor);
    }
    return null;
  }

  async #linearGet(url, signal) {
    const response = await this.#get(url, signal);
    const now = this.#now();
    requireResponse(validTimestamp(now) && response.time <= now + 2000 && response.time >= now - 60_000);
    return response;
  }

  async #signedGet(origin, endpoint, key, secret, signal) {
    return this.#signedRequest(origin, endpoint, { key, secret }, signal);
  }

  async #demoPost(endpoint, credentials, body, signal) {
    if (endpoint !== "/v5/order/create" && endpoint !== "/v5/order/cancel") throw new BybitError("VALIDATION_ERROR");
    const rejection = endpoint === "/v5/order/create" ? { code: "DEMO_ORDER_REJECTED", codes: CREATE_REJECTION_CODES } : undefined;
    return this.#signedRequest(DEMO_ORIGIN, endpoint, credentials, signal, body, rejection);
  }

  async #signedRequest(origin, endpoint, credentials, signal, body, rejection) {
    const url = new URL(origin + endpoint);
    const send = async () => {
      let clock;
      try { clock = await this.#clock.timestamp(origin, signal); }
      catch (error) {
        if (signal?.aborted) throw new BybitError("BYBIT_UNAVAILABLE");
        if (body === undefined && error.code === "BYBIT_RATE_LIMITED") throw error;
        throw Object.assign(new BybitError("BYBIT_TIME_SYNC"), { clockDetail: error.clockDetail ?? (error.code === "BYBIT_INVALID_RESPONSE" ? "invalid-time" : "unavailable") });
      }
      if (!validTimestamp(clock.time)) throw new BybitError("BYBIT_TIME_SYNC");
      try { return await this.#sendSigned(url, credentials, clock.time, signal, body, rejection); }
      catch (error) {
        if (error.code === "BYBIT_TIME_SYNC") this.#clock.invalidate(origin, clock.sample);
        throw error;
      }
    };
    try { return await send(); }
    catch (error) {
      // Only a read may be repeated after an explicit timestamp rejection.
      if (body !== undefined || error.exchangeCode !== CLOCK_REJECTED || signal?.aborted) throw error;
      return send();
    }
  }

  #sendSigned(url, { key, secret }, time, signal, body, rejection) {
    const timestamp = String(time);
    const signature = createHmac("sha256", secret)
      .update(timestamp + key + RECV_WINDOW + (body ?? url.search.slice(1))).digest("hex");
    return this.#request(url.href, signal, {
      "X-BAPI-API-KEY": key, "X-BAPI-TIMESTAMP": timestamp, "X-BAPI-RECV-WINDOW": RECV_WINDOW,
      "X-BAPI-SIGN": signature, ...(body === undefined ? {} : { "Content-Type": "application/json" })
    }, body, rejection);
  }

  async #get(url, callerSignal) {
    const route = new URL(url);
    const shared = route.origin === PUBLIC_ORIGIN && (
      route.pathname === "/v5/announcements/index" || route.pathname === "/v5/market/kline" ||
      !route.searchParams.has("symbol") && ["/v5/market/tickers", "/v5/market/instruments-info"].includes(route.pathname));
    if (!shared) return this.#request(url, callerSignal);
    if (callerSignal?.aborted) throw new BybitError("BYBIT_UNAVAILABLE");
    let read = this.#publicReads.get(url);
    if (!read) {
      read = this.#request(url).finally(() => this.#publicReads.delete(url));
      this.#publicReads.set(url, read);
    }
    if (!callerSignal) return read;
    let abort;
    try {
      return await Promise.race([read, new Promise((_, reject) => {
        abort = () => reject(new BybitError("BYBIT_UNAVAILABLE"));
        callerSignal.addEventListener("abort", abort, {once:true});
      })]);
    } finally { callerSignal.removeEventListener("abort", abort); }
  }

  async #request(url, callerSignal, auth, body, rejection) {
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
      return await Promise.race([aborted, this.#readResponse(url, signal, auth, body, rejection)]);
    } catch (error) {
      if (error instanceof BybitError) throw error;
      throw new BybitError("BYBIT_UNAVAILABLE");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  async #readResponse(url, signal, auth, body, rejection) {
    const live = url.startsWith(PUBLIC_ORIGIN + "/");
    const authError = live ? "LIVE_AUTH" : "DEMO_AUTH";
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
      if (auth && response.status === 401) throw new BybitError(authError);
      throw new BybitError("BYBIT_UNAVAILABLE");
    }

    const payload = await readJson(response, signal);
    requireResponse(payload && Number.isSafeInteger(payload.retCode));
    if (rejection?.codes.has(payload.retCode)) {
      requireResponse(validTimestamp(payload.time));
      throw Object.assign(new BybitError(rejection.code), { exchangeCode: payload.retCode });
    }
    if (RATE_LIMIT_CODES.has(payload.retCode)) throw new BybitError("BYBIT_RATE_LIMITED", payload.retCode);
    if (auth && payload.retCode === CLOCK_REJECTED) {
      requireResponse(validTimestamp(payload.time));
      throw Object.assign(new BybitError("BYBIT_TIME_SYNC", CLOCK_REJECTED), { exchangeCode: CLOCK_REJECTED });
    }
    if (auth && payload.retCode === 10003) throw new BybitError(live ? "LIVE_KEY_ENVIRONMENT" : "DEMO_KEY_ENVIRONMENT", payload.retCode);
    if (auth && AUTH_CODES.has(payload.retCode)) throw new BybitError(authError, payload.retCode);
    if (payload.retCode !== 0) throw new BybitError("BYBIT_UNAVAILABLE", payload.retCode);
    // Bybit can omit the response timestamp when returning account settings.
    const accountInfoWithoutTime = auth && body === undefined && !Object.hasOwn(payload, "time")
      && url === (live ? PUBLIC_ORIGIN : DEMO_ORIGIN) + ACCOUNT_INFO_PATH;
    requireResponse((validTimestamp(payload.time) || accountInfoWithoutTime) && payload.result &&
      typeof payload.result === "object" && !Array.isArray(payload.result));
    return { time: payload.time, result: payload.result };
  }
}

module.exports = { BybitClient, USDT_SYMBOL, TRADING_READ_STAGES };
