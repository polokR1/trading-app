"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { BybitClient } = require("../backend/bybit");

const NOW = 1795200000000;
const FAKE = { key: "fixture-key", secret: "fixture-secret" };
const DEMO = "demo-trading";
const LIVE = "live-trading";
const SYMBOL = "ETHUSDT";
const LINK = "poloqp-auto-test-1";
const ORDER = "7b10e30f-4c19-4cd3-8afc-fceb2482a55b";
const FIND = { symbol: SYMBOL, linkId: LINK };
const payload = (result, retCode = 0) => Response.json({ retCode, result, retMsg: "sensitive response text", time: NOW });
const list = (category, rows, nextPageCursor = "") => payload({ category, list: rows, nextPageCursor });

function fixture(respond, { environment, timeoutMs } = {}) {
  const calls = [];
  const clockCalls = [];
  const client = new BybitClient({ now: () => NOW, monotonicNow: () => NOW, timeoutMs, fetch: async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, environment === DEMO ? "https://api-demo.bybit.com" : "https://api.bybit.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const headers = new Headers(init.headers);
    if (url.pathname === "/v5/market/time") {
      clockCalls.push(url.href);
      assert.equal(init.method, "GET");
      assert.equal(init.body, undefined);
      assert.equal(headers.has("x-bapi-api-key"), false);
      return payload({});
    }
    calls.push({ url, init });
    if (environment) {
      const signed = init.method === "POST" ? init.body : url.search.slice(1);
      assert.equal(headers.get("x-bapi-api-key"), FAKE.key);
      assert.equal(headers.get("x-bapi-timestamp"), String(NOW));
      assert.equal(headers.get("x-bapi-recv-window"), "5000");
      assert.equal(headers.get("x-bapi-sign"), createHmac("sha256", FAKE.secret)
        .update(String(NOW) + FAKE.key + "5000" + signed).digest("hex"));
      assert.doesNotMatch(url.href + (init.body || ""), /fixture-key|fixture-secret/);
    } else {
      assert.equal(headers.has("x-bapi-api-key"), false);
    }
    return respond(url, init);
  } });
  return { client, calls, clockCalls };
}

test("automatic trading identity verifies the bounded UID and the selected market's write permissions", async () => {
  for (const [environment, market, response] of [
    [DEMO, "spot", { userID: 123456, permissions: { Spot: ["SpotTrade"], Wallet: ["SubMemberTransfer"] } }],
    [LIVE, "futures", { userID: "123456", permissions: { ContractTrade: ["Position", "Order"], Spot: ["SpotTrade"] } }]
  ]) {
    const f = fixture(url => {
      assert.equal(url.pathname, "/v5/user/query-api");
      return payload({ ...response, readOnly: 0, apiKey: FAKE.key });
    }, { environment });
    assert.deepEqual(await f.client.tradingIdentity(environment, market, FAKE), { uid: "123456" });
  }
  for (const patch of [
    { readOnly: 1 }, { readOnly: "0" }, { permissions: { ContractTrade: ["Order"] } }
  ]) {
    const f = fixture(() => payload({ userID: 123456, readOnly: 0, permissions: { ContractTrade: ["Order", "Position"] }, ...patch }),
      { environment: LIVE });
    await assert.rejects(f.client.tradingIdentity(LIVE, "futures", FAKE), { code: "BYBIT_TRADE_PERMISSION_REQUIRED" });
  }
  for (const userID of [Number.MAX_SAFE_INTEGER + 1, "01", "0", "-1", "123\n", "1e3"]) {
    const f = fixture(() => payload({ userID, readOnly: 0, permissions: { Spot: ["SpotTrade"] } }), { environment: LIVE });
    await assert.rejects(f.client.tradingIdentity(LIVE, "spot", FAKE), { code: "BYBIT_INVALID_RESPONSE" });
  }
  const badEnvironment = fixture(() => payload({}, 10003), { environment: LIVE });
  await assert.rejects(badEnvironment.client.tradingIdentity(LIVE, "spot", FAKE), { code: "LIVE_KEY_ENVIRONMENT" });
});

const spotInstrument = {
  symbol: SYMBOL, baseCoin: "ETH", quoteCoin: "USDT", status: "Trading", symbolType: "",
  lotSizeFilter: { basePrecision: "0.00010000", minOrderAmt: "005.00", maxLimitOrderQty: "100.0000", maxOrderAmt: "0", minOrderQty: "0" },
  priceFilter: { tickSize: "0.010000" }
};
const futuresInstrument = {
  ...spotInstrument, symbolType: "innovation", contractType: "LinearPerpetual", settleCoin: "USDT", isPreListing: false,
  lotSizeFilter: { qtyStep: "0.01", minOrderQty: "0.01", maxOrderQty: "900", minNotionalValue: "5.00" },
  priceFilter: { tickSize: "0.010", minPrice: "0.010", maxPrice: "10000.0" }
};

test("automatic instrument rules use exact canonical decimals and exclude other asset and contract types", async () => {
  const f = fixture(url => {
    assert.equal(url.pathname, "/v5/market/instruments-info");
    assert.equal(url.searchParams.get("symbol"), SYMBOL);
    const category = url.searchParams.get("category");
    return list(category, [category === "spot" ? spotInstrument : futuresInstrument]);
  });
  assert.deepEqual(await f.client.tradingInstrument("spot", SYMBOL), {
    base: "ETH", tickSize: "0.01", qtyStep: "0.0001", minQty: "0.0001", maxQty: "100", minNotional: "5",
    maxNotional: null, minPrice: null, maxPrice: null
  });
  assert.deepEqual(await f.client.tradingInstrument("futures", SYMBOL), {
    base: "ETH", tickSize: "0.01", qtyStep: "0.01", minQty: "0.01", maxQty: "900", minNotional: "5",
    maxNotional: null, minPrice: "0.01", maxPrice: "10000"
  });
  for (const patch of [
    { symbolType: "stock" }, { contractType: "LinearFutures" }, { settleCoin: "USDC" }, { isPreListing: true },
    { priceFilter: { tickSize: "1e-3" } }, { symbol: "BTCUSDT" }, { baseCoin: "BTC" }
  ]) {
    const bad = fixture(() => list("linear", [{ ...futuresInstrument, ...patch }]));
    await assert.rejects(bad.client.tradingInstrument("futures", SYMBOL), { code: "BYBIT_INVALID_RESPONSE" });
  }
  const stock = fixture(() => list("spot", [{ ...spotInstrument, symbolType: "xstocks" }]));
  await assert.rejects(stock.client.tradingInstrument("spot", SYMBOL), { code: "BYBIT_INVALID_RESPONSE" });
});

test("automatic ticker uses mainnet public bid/ask, mark and the next Futures funding time", async () => {
  const nextFundingAt = NOW + 60000;
  const ticker = { symbol: SYMBOL, bid1Price: "2000.1", ask1Price: "2000.2", lastPrice: "2000.14",
    markPrice: "2000.16", nextFundingTime: String(nextFundingAt) };
  const f = fixture(url => {
    assert.equal(url.pathname, "/v5/market/tickers");
    return list(url.searchParams.get("category"), [ticker]);
  });
  assert.deepEqual(await f.client.tradingQuote("spot", SYMBOL), {
    symbol: SYMBOL, bid: 2000.1, ask: 2000.2, mark: 2000.14, time: NOW, nextFundingAt: null
  });
  assert.deepEqual(await f.client.tradingQuote("futures", SYMBOL), {
    symbol: SYMBOL, bid: 2000.1, ask: 2000.2, mark: 2000.16, time: NOW, nextFundingAt
  });
  for (const patch of [{ bid1Price: "2000.3" }, { nextFundingTime: String(NOW - 1) }, { markPrice: "0" }, { symbol: "BTCUSDT" }]) {
    const bad = fixture(() => list("linear", [{ ...ticker, ...patch }]));
    await assert.rejects(bad.client.tradingQuote("futures", SYMBOL), { code: "BYBIT_INVALID_RESPONSE" });
  }
});

function walletCoin(coin, walletBalance, patch) {
  return { coin, walletBalance, locked: "0", bonus: "0", spotBorrow: "0", borrowAmount: "0", accruedInterest: "0",
    totalOrderIM: "0", totalPositionIM: "0", unrealisedPnl: "0", spotHedgingQty: "0", ...patch };
}

test("account verification bounds unborrowed coin balances and checks the empty Futures symbol settings", async () => {
  const emptyPosition = { symbol: SYMBOL, positionIdx: 0, size: "0", side: "", leverage: "1.00", autoAddMargin: 0, seq: -1 };
  const account = (market, positionRows = [emptyPosition], positionPatch = {}) => fixture(url => {
    const category = market === "spot" ? "spot" : "linear";
    switch (url.pathname) {
      case "/v5/account/wallet-balance":
        assert.equal(url.searchParams.get("accountType"), "UNIFIED");
        assert.equal(url.searchParams.get("coin"), market === "spot" ? "USDT,ETH" : "USDT");
        return payload({ list: [{ accountType: "UNIFIED", totalAvailableBalance: "10000", coin: [
          walletCoin("USDT", "110", { locked: "10", spotBorrow: "5", borrowAmount: "6", accruedInterest: "1",
            totalOrderIM: "15", totalPositionIM: "16", bonus: "12", unrealisedPnl: "-10" }),
          ...(market === "spot" ? [walletCoin("ETH", "2", { locked: "1", borrowAmount: "1" })] : [])
        ] }] });
      case "/v5/order/realtime":
        assert.equal(url.searchParams.get("symbol"), SYMBOL);
        assert.equal(url.searchParams.get("openOnly"), "0");
        assert.equal(url.searchParams.has("orderFilter"), false);
        return list(category, market === "spot" ? [{ symbol: SYMBOL, orderId: ORDER, orderStatus: "Untriggered" }] : []);
      case "/v5/account/info":
        assert.equal(market, "futures");
        return payload({ marginMode: "ISOLATED_MARGIN", ...positionPatch });
      case "/v5/position/list":
        assert.equal(market, "futures");
        assert.equal(url.searchParams.get("symbol"), SYMBOL);
        return list("linear", positionRows);
      default: assert.fail("Unexpected account endpoint");
    }
  }, { environment: DEMO });
  const spot = await account("spot").client.tradingAccount(DEMO, "spot", FAKE, SYMBOL);
  assert.deepEqual(spot, { availableQuote: 40, baseBalance: 0, baseHeld: 2, baseBorrowed: true,
    hasOpenOrders: true, position: null });
  const futures = await account("futures").client.tradingAccount(DEMO, "futures", FAKE, SYMBOL);
  assert.deepEqual(futures, { ...spot, baseBalance: 0, baseHeld: 0, baseBorrowed: false, hasOpenOrders: false, marginMode: "ISOLATED_MARGIN",
    position: { qty: 0, side: null, positionIdx: 0, leverage: 1, autoAddMargin: false, averagePrice: null, seq: null } });
  const portfolio = account("futures", [{ ...emptyPosition, size: "1", side: "Sell", leverage: "", avgPrice: "2000.10", seq: "9007199254741002" }],
    { marginMode: "PORTFOLIO_MARGIN" });
  const changed = await portfolio.client.tradingAccount(DEMO, "futures", FAKE, SYMBOL);
  assert.equal(changed.availableQuote, 0);
  assert.deepEqual(changed.position, { qty: 1, side: "short", positionIdx: 0, leverage: null, autoAddMargin: false,
    averagePrice: 2000.1, seq: "9007199254741002" });
  for (const rows of [[], [{ ...emptyPosition, symbol: "BTCUSDT" }], [{ ...emptyPosition, leverage: "" }],
    [{ ...emptyPosition, leverage: "1.00000000000000001" }],
    [{ ...emptyPosition, seq: Number.MAX_SAFE_INTEGER + 1 }],
    [{ ...emptyPosition, size: "1", side: "Buy", avgPrice: "0", seq: 2 }],
    [{ ...emptyPosition, autoAddMargin: "0" }], [emptyPosition, { ...emptyPosition, positionIdx: 1 }]]) {
    await assert.rejects(account("futures", rows).client.tradingAccount(DEMO, "futures", FAKE, SYMBOL),
      { code: "BYBIT_INVALID_RESPONSE" });
  }
});

const flatPosition = { symbol: SYMBOL, positionIdx: 0, size: "0", side: "", leverage: "1", autoAddMargin: 0, seq: -1 };
function readFuturesAccount(environment, { marginMode = "ISOLATED_MARGIN", timestamps = {},
  positionRows = [flatPosition], positionCursor = "" } = {}) {
  const responses = {
    "/v5/account/wallet-balance": { list: [{ accountType: "UNIFIED", coin: [walletCoin("USDT", "110")] }] },
    "/v5/order/realtime": { category: "linear", nextPageCursor: "", list: [] },
    "/v5/account/info": { marginMode, updatedTime: "1697078946000" },
    "/v5/position/list": { category: "linear", nextPageCursor: positionCursor, list: positionRows }
  };
  const f = fixture((url, init) => {
    assert.equal(init.method, "GET");
    assert.ok(Object.hasOwn(responses, url.pathname));
    return Response.json({ retCode: 0, result: responses[url.pathname], time: NOW, ...timestamps[url.pathname] });
  }, { environment });
  return f.client.tradingAccount(environment, "futures", FAKE, SYMBOL);
}

test("Futures accepts a missing timestamp on account info while requiring valid timestamps elsewhere", async () => {
  const missingAccountTime = { "/v5/account/info": { time: undefined } };
  const demo = await readFuturesAccount(DEMO, { marginMode: "REGULAR_MARGIN", timestamps: missingAccountTime });
  assert.equal(demo.marginMode, "REGULAR_MARGIN");
  assert.equal(demo.availableQuote, 0);
  const live = await readFuturesAccount(LIVE, { timestamps: missingAccountTime });
  assert.equal(live.marginMode, "ISOLATED_MARGIN");
  assert.equal(live.availableQuote, 110);

  await assert.rejects(readFuturesAccount(DEMO, { timestamps: { "/v5/account/info": { time: null } } }),
    { code: "BYBIT_INVALID_RESPONSE" });
  await assert.rejects(readFuturesAccount(LIVE, { timestamps: { "/v5/account/wallet-balance": { time: undefined } } }),
    { code: "BYBIT_INVALID_RESPONSE" });
  await assert.rejects(readFuturesAccount(DEMO, { marginMode: "UNKNOWN", timestamps: missingAccountTime }),
    { code: "BYBIT_INVALID_RESPONSE" });
});

test("Futures verifies both Hedge slots individually and permits isolated trading capacity", async () => {
  const buy = { ...flatPosition, positionIdx: 1 };
  const sell = { ...flatPosition, positionIdx: 2 };
  const positionCursor = "page_args%3DETHUSDT%26";
  const live = await readFuturesAccount(LIVE, { positionRows: [sell, buy], positionCursor });
  assert.equal(live.positionMode, "hedge");
  assert.equal(live.position, null);
  assert.equal(live.availableQuote, 110);
  assert.deepEqual(live.positions.map(p => [p.positionIdx, p.qty, p.side]), [[1,0,null],[2,0,null]]);

  for (const positionRows of [[buy, buy], [buy, { ...sell, symbol: "BTCUSDT" }], [flatPosition, sell]]) {
    await assert.rejects(readFuturesAccount(LIVE, { positionRows, positionCursor }),
      { code: "BYBIT_INVALID_RESPONSE" });
  }
  await assert.rejects(readFuturesAccount(LIVE, { positionRows: [flatPosition], positionCursor }),
    { code: "BYBIT_INVALID_RESPONSE" });
  await assert.rejects(readFuturesAccount(LIVE, { positionRows: [buy, { ...sell, size: "1", side: "Buy", avgPrice: "25", seq: "3" }] }),
    { code: "BYBIT_INVALID_RESPONSE" });
});

test("Hedge IOC orders use the correct side-specific position index and forbid inconsistent index/side combinations", async () => {
  for (const [positionIdx, side, reduceOnly] of [[1,"Buy",false],[1,"Sell",true],[2,"Sell",false],[2,"Buy",true]]) {
    const f = fixture((url, init) => {
      const body = JSON.parse(init.body);
      assert.deepEqual([body.positionIdx, body.side, body.reduceOnly], [positionIdx, side, reduceOnly]);
      return payload({ orderId: ORDER, orderLinkId: LINK });
    }, { environment: DEMO });
    await f.client.tradingSubmit(DEMO, "futures", FAKE, { ...order, positionIdx, side, reduceOnly });
    assert.equal(f.calls.length, 1);
    await assert.rejects(f.client.tradingSubmit(DEMO, "futures", FAKE, { ...order, positionIdx, side: side === "Buy" ? "Sell" : "Buy", reduceOnly }),
      { code: "VALIDATION_ERROR" });
    assert.equal(f.calls.length, 1);
  }
});

test("pre-submit reads identify the failed endpoint stage without exposing upstream details", async () => {
  const stages = [
    ["identity", "/v5/user/query-api", client => client.tradingIdentity(LIVE, "futures", FAKE)],
    ["instrument", "/v5/market/instruments-info", client => client.tradingInstrument("futures", SYMBOL)],
    ["quote", "/v5/market/tickers", client => client.tradingQuote("futures", SYMBOL)],
    ["wallet", "/v5/account/wallet-balance"],
    ["open-orders", "/v5/order/realtime"],
    ["account-info", "/v5/account/info"],
    ["position", "/v5/position/list"]
  ];
  const results = {
    "/v5/account/wallet-balance": { list: [{ accountType: "UNIFIED", coin: [walletCoin("USDT", "110")] }] },
    "/v5/order/realtime": { category: "linear", nextPageCursor: "", list: [] },
    "/v5/account/info": { marginMode: "ISOLATED_MARGIN" },
    "/v5/position/list": { category: "linear", nextPageCursor: "", list: [flatPosition] }
  };
  for (const [readStage, failedPath, operation] of stages) {
    for (const failure of ["api", "parser", "network"]) {
      const { client } = fixture(url => {
        if (url.pathname !== failedPath) return payload(results[url.pathname]);
        if (failure === "network") throw new Error("sensitive-url-and-credentials");
        const malformed = readStage === "identity" ? { userID: "invalid", readOnly: 0,
          permissions: { ContractTrade: ["Order", "Position"] } } : {};
        return payload(failure === "parser" ? malformed : { sensitive: "private-response" }, failure === "api" ? 10001 : 0);
      }, ["instrument", "quote"].includes(readStage) ? {} : { environment: LIVE });
      await assert.rejects(operation ? operation(client) : client.tradingAccount(LIVE, "futures", FAKE, SYMBOL), error => {
        assert.equal(error.readStage, readStage, readStage + "/" + failure);
        assert.equal(error.code, failure === "parser" ? "BYBIT_INVALID_RESPONSE" : "BYBIT_UNAVAILABLE");
        assert.equal(error.exchangeCode, failure === "api" ? 10001 : undefined);
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(String(error) + JSON.stringify(error), /sensitive|private-response|retMsg|https:|fixture-key|fixture-secret/);
        return true;
      });
    }
  }
});

test("pre-submit diagnostics preserve safe numeric Bybit failures and reject untrusted code values", async () => {
  for (const [retCode, code, exchangeCode] of [
    [10006, "BYBIT_RATE_LIMITED", 10006],
    [10003, "LIVE_KEY_ENVIRONMENT", 10003],
    [10004, "LIVE_AUTH", 10004],
    [-1, "LIVE_AUTH", -1],
    [10001, "BYBIT_UNAVAILABLE", 10001],
    ["10001", "BYBIT_INVALID_RESPONSE", undefined],
    [10001.25, "BYBIT_INVALID_RESPONSE", undefined],
    [2_147_483_648, "BYBIT_UNAVAILABLE", undefined]
  ]) {
    const { client } = fixture(() => payload({}, retCode), { environment: LIVE });
    await assert.rejects(client.tradingIdentity(LIVE, "futures", FAKE), error => {
      assert.equal(error.readStage, "identity");
      assert.equal(error.code, code);
      assert.equal(error.exchangeCode, exchangeCode);
      assert.doesNotMatch(JSON.stringify(error), /sensitive response text|fixture-key|fixture-secret/);
      return true;
    });
  }
});

test("USDT Futures verifies settlement collateral without requesting a contract base coin from the wallet", async () => {
  for (const symbol of ["AVAAIUSDT", "BTWUSDT", "ZORAUSDT", "ETHUSDT"]) {
    const f = fixture(url => {
      switch (url.pathname) {
        case "/v5/account/wallet-balance":
          // A derivatives contract base is not necessarily a supported wallet currency.
          if (url.searchParams.get("coin") !== "USDT") return payload({}, 10001);
          return payload({ list: [{ accountType: "UNIFIED", totalAvailableBalance: "", coin: [walletCoin("USDT", "110")] }] });
        case "/v5/order/realtime": return list("linear", []);
        case "/v5/account/info": return payload({ marginMode: "ISOLATED_MARGIN" });
        case "/v5/position/list": return list("linear", [{ ...flatPosition, symbol }]);
        default: assert.fail("Unexpected pre-submit endpoint");
      }
    }, { environment: LIVE });
    const account = await f.client.tradingAccount(LIVE, "futures", FAKE, symbol);
    assert.equal(account.availableQuote, 110);
    assert.equal(account.baseBalance, 0);
    assert.equal(account.baseHeld, 0);
    assert.equal(account.baseBorrowed, false);
    assert.equal(account.position.qty, 0);
    assert.equal(f.calls.find(call => call.url.pathname === "/v5/account/wallet-balance").url.searchParams.get("coin"), "USDT");
  }
});

test("Futures rejects unrequested wallet currencies while Spot still verifies base holdings", async () => {
  for (const market of ["spot", "futures"]) {
    const f = fixture(url => {
      switch (url.pathname) {
        case "/v5/account/wallet-balance":
          return payload({ list: [{ accountType: "UNIFIED", coin: [walletCoin("USDT", "110"), walletCoin("ETH", "2")] }] });
        case "/v5/order/realtime": return list(market === "spot" ? "spot" : "linear", []);
        case "/v5/account/info": return payload({ marginMode: "ISOLATED_MARGIN" });
        case "/v5/position/list": return list("linear", [flatPosition]);
        default: assert.fail("Unexpected pre-submit endpoint");
      }
    }, { environment: LIVE });
    if (market === "futures") {
      await assert.rejects(f.client.tradingAccount(LIVE, market, FAKE, SYMBOL), {
        code: "BYBIT_INVALID_RESPONSE", readStage: "wallet"
      });
    } else {
      const account = await f.client.tradingAccount(LIVE, market, FAKE, SYMBOL);
      assert.equal(account.baseBalance, 2);
      assert.equal(account.baseHeld, 2);
      assert.equal(f.calls[0].url.searchParams.get("coin"), "USDT,ETH");
    }
  }
});

const order = { ...FIND, side: "Buy", qty: "0.01", price: "2000.00", reduceOnly: false };

test("automatic order submits only signed Limit IOC with unleveraged Spot or one-way reduce-only Futures", async () => {
  for (const [environment, market, reduceOnly, specific] of [
    [DEMO, "spot", false, { isLeverage: 0, orderFilter: "Order" }],
    [LIVE, "spot", false, { isLeverage: 0, orderFilter: "Order" }],
    [DEMO, "futures", false, { positionIdx: 0, reduceOnly: false }],
    [LIVE, "futures", true, { positionIdx: 0, reduceOnly: true }]
  ]) {
    const f = fixture((url, init) => {
      assert.equal(url.pathname + url.search, "/v5/order/create");
      assert.equal(init.method, "POST");
      assert.equal(new Headers(init.headers).get("content-type"), "application/json");
      assert.deepEqual(JSON.parse(init.body), { category: market === "spot" ? "spot" : "linear", symbol: SYMBOL,
        side: "Buy", qty: order.qty, price: order.price, orderType: "Limit", timeInForce: "IOC", orderLinkId: LINK, ...specific });
      return payload({ orderId: ORDER, orderLinkId: LINK });
    }, { environment });
    assert.deepEqual(await f.client.tradingSubmit(environment, market, FAKE, { ...order, reduceOnly }), { orderId: ORDER });
    assert.equal(f.calls.length, 1);
  }
  const f = fixture(() => assert.fail("Unexpected outbound request"), { environment: LIVE });
  for (const args of [
    ["live", "spot", order], ["https://invalid.example", "spot", order], [LIVE, "linear", order],
    [LIVE, "spot", { ...order, reduceOnly: true }], [LIVE, "spot", { ...order, symbol: "ETHUSDT&price=0" }],
    [LIVE, "futures", { ...order, symbol: "ETHUSDT-30NOV26" }], [LIVE, "futures", { ...order, qty: "0" }],
    [LIVE, "futures", { ...order, qty: "1e-3" }], [LIVE, "futures", { ...order, linkId: "a/b" }],
    [LIVE, "futures", { ...order, endpoint: "/v5/order/cancel" }]
  ]) {
    await assert.rejects(f.client.tradingSubmit(args[0], args[1], FAKE, args[2]), { code: "VALIDATION_ERROR" });
  }
  await assert.rejects(f.client.tradingSubmit(LIVE, "futures", FAKE, order, { signal: AbortSignal.abort() }),
    { code: "BYBIT_UNAVAILABLE" });
  assert.equal(f.calls.length, 0);
  assert.equal(f.clockCalls.length, 0);
});

test("automatic order timeouts, duplicate IDs and malformed acknowledgements stay indeterminate", async () => {
  for (const [market, code] of [["spot", 170131], ["spot", 170157], ["futures", 110094], ["futures", 110132]]) {
    const f = fixture(() => payload({}, code), { environment: LIVE });
    await assert.rejects(f.client.tradingSubmit(LIVE, market, FAKE, order), { code: "BYBIT_ORDER_REJECTED", exchangeCode: code });
    assert.equal(f.calls.length, 1);
  }
  for (const reply of [() => payload({}, 110072), () => payload({}, 170141), () => payload({}, 10016),
    () => payload({ orderId: ORDER, orderLinkId: "foreign" }), () => new Promise(() => {}),
    () => { throw new Error("fixture-secret"); }]) {
    const f = fixture(reply, { environment: LIVE, timeoutMs: 15 });
    await assert.rejects(f.client.tradingSubmit(LIVE, "futures", FAKE, order), error => error.code !== "BYBIT_ORDER_REJECTED"
      && !/fixture-secret|sensitive response text/.test(error.message));
    assert.equal(f.calls.length, 1);
  }
});

const closed = patch => ({ symbol: SYMBOL, orderId: ORDER, orderLinkId: LINK, side: "Buy", orderType: "Limit", timeInForce: "IOC",
  qty: "0.5", cumExecQty: "0.3", orderStatus: "PartiallyFilledCanceled", createdTime: String(NOW - 500), ...patch });
const execution = patch => ({ symbol: SYMBOL, orderId: ORDER, orderLinkId: LINK, side: "Buy", orderType: "Limit",
  execId: "trade-1", execQty: "0.1", execPrice: "2000.02", execFee: "0.0001", feeCurrency: "ETH",
  execTime: String(NOW - 400), execType: "Trade", ...patch });

test("IOC lookup verifies side, exact limit, quantity, ownership and exposure flags against the saved intent", async () => {
  for (const market of ["spot", "futures"]) {
    const category = market === "spot" ? "spot" : "linear";
    const expected = { side: "Buy", qty: "0.50", price: "2000.02", orderId: ORDER, reduceOnly: market === "futures" };
    const row = closed({ orderStatus: "New", cumExecQty: "0", price: "2000.0200", isLeverage: "0",
      positionIdx: 0, reduceOnly: true });
    const check = patch => fixture(() => list(category, [{ ...row, ...patch }]), { environment: DEMO })
      .client.tradingFind(DEMO, market, FAKE, { ...FIND, expected });
    assert.equal((await check({})).status, "New");
    for (const patch of [{ side: "Sell" }, { qty: "0.500000000000000001" }, { price: "2000.02000000000001" },
      { orderId: "another" }, { cumExecQty: "0.1" }, ...(market === "spot" ? [{ isLeverage: "1" }]
        : [{ positionIdx: 1 }, { reduceOnly: false }])]) {
      await assert.rejects(check(patch), { code: "BYBIT_INVALID_RESPONSE" });
    }
  }
});

test("a recent cancelled IOC can be recovered when Bybit omits closed statuses from default history", async () => {
  const f = fixture(url => {
    const cancelled = url.pathname.endsWith("/history") && url.searchParams.get("orderStatus")?.split(",").includes("Cancelled");
    return list("linear", cancelled ? [closed({ orderStatus: "Cancelled", cumExecQty: "0" })] : []);
  }, { environment: DEMO });
  const order = await f.client.tradingFind(DEMO, "futures", FAKE, { ...FIND, time: NOW });
  assert.equal(order?.status, "Cancelled");
  assert.deepEqual(order.fills, []);
});

test("lookup verifies realtime then history and sums fully paginated executions without float rounding", async () => {
  const f = fixture(url => {
    assert.equal(url.searchParams.get("orderLinkId"), LINK);
    assert.equal(url.searchParams.get("symbol"), SYMBOL);
    if (url.pathname === "/v5/order/realtime") return list("spot", []);
    if (url.pathname === "/v5/order/history") return list("spot", [closed()]);
    assert.equal(url.pathname, "/v5/execution/list");
    assert.equal(url.searchParams.get("orderId"), ORDER);
    const cursor = url.searchParams.get("cursor");
    if (!cursor) return list("spot", [execution({ execId: "trade-2", execQty: "0.2", execFee: "-0.0003", execTime: String(NOW - 399) })], "page%3D2");
    assert.equal(cursor, "page%3D2");
    return list("spot", [execution()]);
  }, { environment: DEMO });
  assert.deepEqual(await f.client.tradingFind(DEMO, "spot", FAKE, FIND), {
    orderId: ORDER, status: "PartiallyFilledCanceled", filledQty: 0.3, fills: [
      { id: "trade-1", qty: 0.1, price: 2000.02, fee: 0.0001, feeCurrency: "ETH", time: NOW - 400 },
      { id: "trade-2", qty: 0.2, price: 2000.02, fee: -0.0003, feeCurrency: "ETH", time: NOW - 399 }
    ]
  });
  assert.deepEqual(f.calls.map(call => call.url.pathname),
    ["/v5/order/realtime", "/v5/order/history", "/v5/execution/list", "/v5/execution/list"]);
});

test("Live lookup recovers old Futures executions using the persisted order time", async () => {
  const time = NOW - 9 * 86_400_000;
  const createdTime = time + 125;
  const filledAt = time + 250;
  const f = fixture(url => {
    const start = url.searchParams.get("startTime");
    const end = url.searchParams.get("endTime");
    if (url.pathname === "/v5/order/realtime") {
      assert.equal(start, null);
      assert.equal(end, null);
      return list("linear", []);
    }
    assert.equal(Number(start), time - 30_000);
    assert.equal(Number(end), time + 300_000);
    if (url.pathname === "/v5/order/history") {
      return list("linear", [closed({ orderStatus: "Filled", qty: "0.3", createdTime: String(createdTime) })]);
    }
    assert.equal(url.pathname, "/v5/execution/list");
    return list("linear", [execution({ execTime: String(filledAt), execQty: "0.3", feeCurrency: "USDT", seq: 98765432 })]);
  }, { environment: LIVE });
  assert.deepEqual(await f.client.tradingFind(LIVE, "futures", FAKE, { ...FIND, time }), {
    orderId: ORDER, status: "Filled", filledQty: 0.3,
    fills: [{ id: "trade-1", qty: 0.3, price: 2000.02, fee: 0.0001, feeCurrency: "USDT", time: filledAt, seq: "98765432" }]
  });
  assert.deepEqual(f.calls.map(call => call.url.pathname), ["/v5/order/realtime", "/v5/order/history", "/v5/execution/list"]);
  await assert.rejects(f.client.tradingFind(LIVE, "futures", FAKE, { ...FIND, time: NOW + 300_000 }), { code: "VALIDATION_ERROR" });
  assert.equal(f.calls.length, 3);

  const recent = fixture(url => {
    if (url.pathname === "/v5/order/realtime") return Response.json({ retCode: 0,
      result: { category: "linear", list: [], nextPageCursor: "" }, time: NOW - 30 });
    assert.equal(url.searchParams.get("endTime"), String(NOW - 30));
    return list("linear", []);
  }, { environment: LIVE });
  assert.equal(await recent.client.tradingFind(LIVE, "futures", FAKE, { ...FIND, time: NOW }), null);
});

test("lookup leaves missing executions or fee currency pending and rejects identity or cursor anomalies", async () => {
  function findWith(orderRow, fills, cursor = "") {
    return fixture(url => url.pathname === "/v5/order/realtime" ? list("spot", [orderRow]) : list("spot", fills, cursor),
      { environment: LIVE });
  }
  for (const fills of [[execution()], [execution({ execQty: "0.3000000000000000001" })],
    [execution({ execQty: "0.3", feeCurrency: "" })], [execution({ execQty: "0.3", extraFees: "[{}]" })]]) {
    assert.deepEqual(await findWith(closed(), fills).client.tradingFind(LIVE, "spot", FAKE, FIND),
      { orderId: ORDER, status: "PartiallyFilledCanceled", filledQty: 0.3, fills: null });
  }
  for (const patch of [{ symbol: "BTCUSDT" }, { orderId: "foreign" }, { orderLinkId: "foreign" }, { execQty: "0" },
    { execTime: "not a date" }]) {
    await assert.rejects(findWith(closed(), [execution(patch)]).client.tradingFind(LIVE, "spot", FAKE, FIND),
      { code: "BYBIT_INVALID_RESPONSE" });
  }
  await assert.rejects(findWith(closed(), [execution()], "repeat").client.tradingFind(LIVE, "spot", FAKE, FIND),
    { code: "BYBIT_INVALID_RESPONSE" });
  const open = findWith(closed({ orderStatus: "New", cumExecQty: "0" }), []);
  assert.deepEqual(await open.client.tradingFind(LIVE, "spot", FAKE, FIND), { orderId: ORDER, status: "New", filledQty: 0, fills: null });
  assert.equal(open.calls.length, 1);
  const futures = fixture(url => url.pathname === "/v5/order/realtime" ? list("linear", [closed({ orderStatus: "Cancelled" })])
    : list("linear", [execution({ execQty: "0.3", feeCurrency: "" })]), { environment: DEMO });
  const [fill] = (await futures.client.tradingFind(DEMO, "futures", FAKE, FIND)).fills;
  assert.equal(fill.feeCurrency, "USDT");
  assert.equal(fill.seq, null);
});

test("lookup verifies published order fee totals and an empty terminal order against its executions", async () => {
  const f = (record, rows) => fixture(url => url.pathname === "/v5/order/realtime" ? list("spot", [record]) : list("spot", rows),
    { environment: LIVE });
  const withFeeDetail = closed({ cumFeeDetail: { ETH: "0.0003" } });
  const match = f(withFeeDetail, [execution({ execQty: "0.3", execFee: "0.0003", feeCurrency: "" })]);
  assert.equal((await match.client.tradingFind(LIVE, "spot", FAKE, FIND)).fills[0].feeCurrency, "ETH");
  const stale = f(withFeeDetail, [execution({ execQty: "0.3", execFee: "0.0002" })]);
  assert.equal((await stale.client.tradingFind(LIVE, "spot", FAKE, FIND)).fills, null);
  const cancelled = closed({ orderStatus: "Cancelled", cumExecQty: "0" });
  assert.deepEqual((await f(cancelled, []).client.tradingFind(LIVE, "spot", FAKE, FIND)).fills, []);
  assert.equal((await f(cancelled, [execution()]).client.tradingFind(LIVE, "spot", FAKE, FIND)).fills, null);
});

test("funding reads actual signed USDT settlements by symbol and a bounded time window", async () => {
  const startTime = NOW - 1000;
  const endTime = NOW - 100;
  const row = { id: "32_ETHUSDT_1", category: "linear", symbol: SYMBOL, type: "SETTLEMENT", currency: "USDT",
    transactionTime: String(NOW - 600), funding: "-1.02" };
  const f = fixture(url => {
    assert.equal(url.pathname, "/v5/account/transaction-log");
    for (const [key, value] of Object.entries({ accountType: "UNIFIED", type: "SETTLEMENT", currency: "USDT", category: "linear",
      baseCoin: "ETH", startTime: String(startTime), endTime: String(endTime) })) assert.equal(url.searchParams.get(key), value);
    if (url.searchParams.has("cursor")) return payload({ list: [row], nextPageCursor: "" });
    return payload({ list: [{ ...row, id: "32_ETHUSDT_2", funding: "0.3", transactionTime: String(NOW - 400) },
      { ...row, symbol: "ETHUSDT-30NOV26", funding: "83" }], nextPageCursor: "funding:%3D2" });
  }, { environment: DEMO });
  assert.deepEqual(await f.client.tradingFunding(DEMO, FAKE, { symbol: SYMBOL, startTime, endTime }), [
    { id: row.id, time: NOW - 600, amount: -1.02 }, { id: "32_ETHUSDT_2", time: NOW - 400, amount: 0.3 }
  ]);
  await assert.rejects(f.client.tradingFunding(DEMO, FAKE, { symbol: SYMBOL, startTime: endTime, endTime: startTime }),
    { code: "VALIDATION_ERROR" });
  const none = fixture(() => payload({ list: [], nextPageCursor: "" }), { environment: LIVE });
  assert.deepEqual(await none.client.tradingFunding(LIVE, FAKE, { symbol: SYMBOL, startTime, endTime }), []);
  for (const patch of [{ currency: "USDC" }, { transactionTime: String(NOW) }, { funding: "NaN" }]) {
    const bad = fixture(() => payload({ list: [{ ...row, ...patch }], nextPageCursor: "" }), { environment: LIVE });
    await assert.rejects(bad.client.tradingFunding(LIVE, FAKE, { symbol: SYMBOL, startTime, endTime }),
      { code: "BYBIT_INVALID_RESPONSE" });
  }
});
