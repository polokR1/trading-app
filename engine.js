(function (root) {
  "use strict";
  const INITIAL = 10000;
  const MARKETS = {
    spot: { name: "Spot", fee: 0.001 },
    futures: { name: "Futures USDT", fee: 0.00055 }
  };
  const RISK = { low: 0.005, medium: 0.01, high: 0.02 };
  const STOP = 0.02;
  const TAKE = 0.04;
  const round = value => Math.round(value * 1e8) / 1e8;

  function createAccount() {
    return { cash: INITIAL, price: 65000, step: 0, prices: [65000], position: null, trades: [], fees: 0, realized: 0, lastExit: -1 };
  }

  function createState() {
    return { spot: createAccount(), futures: createAccount() };
  }

  function quote(account, market, side, risk, requested, leverage) {
    if (!MARKETS[market] || !RISK[risk] || !["long", "short"].includes(side)) {
      return { error: "Nieprawidłowe ustawienia zlecenia." };
    }
    if (market === "spot" && side === "short") return { error: "Spot obsługuje tylko kupno." };
    if (account.position) return { error: "Zamknij bieżącą pozycję przed otwarciem następnej." };
    if (!Number.isFinite(requested) || requested <= 0) return { error: "Wpisz dodatnią wartość pozycji." };
    if (account.cash <= INITIAL * 0.95) return { error: "Limit straty 5% od salda startowego blokuje nowe pozycje." };

    const multiplier = market === "spot" ? 1 : Number(leverage);
    if (![1, 2, 3, 5].includes(multiplier)) return { error: "Nieprawidłowa dźwignia." };
    const feeRate = MARKETS[market].fee;
    const sign = side === "long" ? 1 : -1;
    const stop = account.price * (1 - STOP * sign);
    const take = account.price * (1 + TAKE * sign);
    const riskPerDollar = STOP + feeRate * (1 + stop / account.price);
    const max = Math.min(account.cash / (1 / multiplier + feeRate), account.cash * RISK[risk] / riskPerDollar);
    const size = Math.floor(Math.min(requested, max) * 100) / 100;
    if (size < 1) return { error: "Dostępna wartość pozycji jest mniejsza niż 1 USDT." };
    return { side, size, multiplier, stop, take, entry: account.price, entryFee: round(size * feeRate),
      reserved: round(size / multiplier), qty: size / account.price, plannedLoss: size * riskPerDollar };
  }

  function open(account, market, side, risk, requested, leverage) {
    const order = quote(account, market, side, risk, requested, leverage);
    if (order.error) return order;
    account.cash = round(account.cash - order.reserved - order.entryFee);
    account.fees = round(account.fees + order.entryFee);
    account.position = order;
    return order;
  }

  function gross(position, price) {
    return (price - position.entry) * position.qty * (position.side === "long" ? 1 : -1);
  }

  function close(account, market, reason = "Ręcznie") {
    const p = account.position;
    if (!p) return null;
    const exitFee = round(account.price * p.qty * MARKETS[market].fee);
    const pnl = round(gross(p, account.price) - p.entryFee - exitFee);
    account.cash = round(account.cash + p.reserved + gross(p, account.price) - exitFee);
    account.fees = round(account.fees + exitFee);
    account.realized = round(account.realized + pnl);
    const trade = { side: p.side, entry: p.entry, exit: account.price, pnl,
      fees: round(p.entryFee + exitFee), reason, step: account.step };
    account.trades.unshift(trade);
    account.position = null;
    account.lastExit = account.step;
    return trade;
  }

  function equity(account, market) {
    const p = account.position;
    return p ? account.cash + p.reserved + gross(p, account.price) - account.price * p.qty * MARKETS[market].fee : account.cash;
  }

  function advance(account, market, price) {
    if (!Number.isFinite(price) || price <= 0) return;
    account.step++;
    account.price = price;
    account.prices = [...account.prices.slice(-79), price];
    const p = account.position;
    if (!p) return;
    const long = p.side === "long";
    if (long ? price <= p.stop : price >= p.stop) return close(account, market, "Stop loss");
    if (long ? price >= p.take : price <= p.take) return close(account, market, "Take profit");
  }

  function syntheticPrice(step) {
    return 65000 * (1 + 0.052 * Math.sin(step / 8) + 0.018 * Math.sin(step / 2.7));
  }

  function signal(prices, strategy) {
    if (strategy === "trend" && prices.length >= 12) {
      const avg = count => prices.slice(-count).reduce((sum, price) => sum + price, 0) / count;
      const spread = avg(5) / avg(12) - 1;
      if (Math.abs(spread) > 0.003) return spread > 0 ? "long" : "short";
    }
    if (strategy === "breakout" && prices.length >= 9) {
      const recent = prices.slice(-9, -1);
      const current = prices.at(-1);
      if (current > Math.max(...recent) * 1.001) return "long";
      if (current < Math.min(...recent) * 0.999) return "short";
    }
    return null;
  }

  const api = { INITIAL, MARKETS, RISK, createState, quote, open, close, equity, advance, syntheticPrice, signal };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TradingDemo = api;
})(globalThis);
