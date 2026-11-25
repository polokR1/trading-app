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
  const DEFAULT_LIMITS = Object.freeze({
    sessionLossPct: 2, drawdownPct: 5, volatilityPct: 3
  });
  const round = value => Math.round(value * 1e8) / 1e8;

  function createAccount() {
    return {
      cash: INITIAL, price: 65000, step: 0, prices: [65000],
      position: null, trades: [], fees: 0, realized: 0, lastExit: -1,
      peakEquity: INITIAL, haltReason: ""
    };
  }

  function createState() {
    return { spot: createAccount(), futures: createAccount() };
  }

  function gross(position, price) {
    return (price - position.entry) * position.qty * (position.side === "long" ? 1 : -1);
  }

  function exitPrice(account, side, ticker) {
    if (!ticker) return account.price;
    return side === "long" ? ticker.bid : ticker.ask;
  }

  function equity(account, market, ticker) {
    const p = account.position;
    if (!p) return account.cash;
    const price = exitPrice(account, p.side, ticker);
    return account.cash + p.reserved + gross(p, price) - price * p.qty * MARKETS[market].fee;
  }

  function volatility(prices) {
    const recent = prices.slice(-13);
    if (recent.length < 3) return 0;
    const returns = recent.slice(1).map((value, i) => value / recent[i] - 1);
    const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
    return Math.sqrt(returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / returns.length) * 100;
  }

  function assessRisk(account, market, limits = DEFAULT_LIMITS, ticker) {
    if (!MARKETS[market]) return { allowed: false, reasons: ["Nieprawidłowy rynek."] };
    const config = { ...DEFAULT_LIMITS, ...limits };
    const value = equity(account, market, ticker);
    const sessionLossPct = Math.max(0, (INITIAL - value) / INITIAL * 100);
    const drawdownPct = Math.max(0, (account.peakEquity - value) / account.peakEquity * 100);
    const volatilityPct = volatility(account.prices);
    const reasons = [];
    if (account.haltReason) reasons.push(account.haltReason);
    if (sessionLossPct >= config.sessionLossPct) reasons.push("Przekroczony limit straty sesji.");
    if (drawdownPct >= config.drawdownPct) reasons.push("Przekroczony limit obsunięcia kapitału.");
    if (volatilityPct >= config.volatilityPct) reasons.push("Zmienność przekracza ustawiony próg.");
    return {
      allowed: reasons.length === 0, reasons, equity: value,
      sessionLossPct, drawdownPct, volatilityPct
    };
  }

  function quote(account, market, side, risk, requested, leverage, limits = DEFAULT_LIMITS, ticker) {
    if (!MARKETS[market] || !RISK[risk] || !["long", "short"].includes(side)) {
      return { error: "Nieprawidłowe ustawienia zlecenia." };
    }
    if (market === "spot" && side === "short") return { error: "Spot obsługuje tylko kupno." };
    if (account.position) return { error: "Zamknij bieżącą pozycję przed otwarciem następnej." };
    if (!Number.isFinite(requested) || requested <= 0) return { error: "Wpisz dodatnią wartość pozycji." };
    const assessment = assessRisk(account, market, limits, ticker);
    if (!assessment.allowed) return { error: assessment.reasons[0], assessment };
    const multiplier = market === "spot" ? 1 : Number(leverage);
    if (![1, 2, 3, 5].includes(multiplier)) return { error: "Nieprawidłowa dźwignia." };
    const feeRate = MARKETS[market].fee;
    const sign = side === "long" ? 1 : -1;
    const entry = ticker ? (side === "long" ? ticker.ask : ticker.bid) : account.price;
    const stop = entry * (1 - STOP * sign);
    const take = entry * (1 + TAKE * sign);
    const immediateExit = exitPrice(account, side, ticker);
    if (sign * (immediateExit - stop) <= 0) return { error: "Spread sięga poziomu Stop Loss." };
    const riskPerDollar = STOP + feeRate * (1 + stop / entry);
    const maxByBalance = account.cash / (1 / multiplier + feeRate);
    const maxByRisk = Math.max(0, assessment.equity) * RISK[risk] / riskPerDollar;
    const size = Math.floor(Math.min(requested, maxByBalance, maxByRisk) * 100) / 100;
    if (size < 1) return { error: "Dostępna wartość pozycji jest mniejsza niż 1 USDT." };
    return {
      side, size, multiplier, stop, take, entry,
      entryFee: round(size * feeRate), reserved: round(size / multiplier),
      qty: size / entry, plannedLoss: round(size * riskPerDollar),
      assessment
    };
  }

  function open(account, market, side, risk, requested, leverage, limits = DEFAULT_LIMITS, ticker) {
    const order = quote(account, market, side, risk, requested, leverage, limits, ticker);
    if (order.error) return order;
    account.cash = round(account.cash - order.reserved - order.entryFee);
    account.fees = round(account.fees + order.entryFee);
    account.position = order;
    return order;
  }

  function close(account, market, reason = "Ręcznie", ticker) {
    const p = account.position;
    if (!p) return null;
    const exit = exitPrice(account, p.side, ticker);
    const exitFee = round(exit * p.qty * MARKETS[market].fee);
    const grossPnl = round(gross(p, exit));
    const pnl = round(grossPnl - p.entryFee - exitFee);
    account.cash = round(account.cash + p.reserved + grossPnl - exitFee);
    account.fees = round(account.fees + exitFee);
    account.realized = round(account.realized + pnl);
    const trade = {
      side: p.side, entry: p.entry, exit,
      grossPnl, pnl, entryFee: p.entryFee, exitFee, fees: round(p.entryFee + exitFee),
      funding: 0, reason, step: account.step
    };
    account.trades.unshift(trade);
    account.position = null;
    account.lastExit = account.step;
    account.peakEquity = Math.max(account.peakEquity, account.cash);
    return trade;
  }

  function metrics(account, market, ticker) {
    const p = account.position;
    const exit = p ? exitPrice(account, p.side, ticker) : 0;
    const openGross = p ? gross(p, exit) : 0;
    const estimatedExitFee = p ? exit * p.qty * MARKETS[market].fee : 0;
    const unrealized = p ? openGross - p.entryFee - estimatedExitFee : 0;
    const grossRealized = account.trades.reduce((sum, trade) => sum + trade.grossPnl, 0);
    return {
      equity: round(equity(account, market, ticker)),
      realized: round(account.realized),
      unrealized: round(unrealized),
      grossRealized: round(grossRealized),
      fees: round(account.fees),
      estimatedExitFee: round(estimatedExitFee)
    };
  }

  function enforceLimits(account, market, limits = DEFAULT_LIMITS, ticker) {
    const risk = assessRisk(account, market, limits, ticker);
    if (!account.haltReason) {
      const critical = risk.reasons.find(reason =>
        reason.includes("straty sesji") || reason.includes("obsunięcia kapitału"));
      if (critical) account.haltReason = critical;
    }
    return assessRisk(account, market, limits, ticker);
  }

  function advance(account, market, price, limits = DEFAULT_LIMITS, ticker) {
    if (!Number.isFinite(price) || price <= 0) return null;
    account.step++;
    account.price = price;
    account.prices = [...account.prices.slice(-79), price];
    account.peakEquity = Math.max(account.peakEquity, equity(account, market, ticker));
    const p = account.position;
    let trade = null;
    if (p) {
      const isLong = p.side === "long";
      const exit = exitPrice(account, p.side, ticker);
      if (isLong ? exit <= p.stop : exit >= p.stop) trade = close(account, market, "Stop loss", ticker);
      else if (isLong ? exit >= p.take : exit <= p.take) trade = close(account, market, "Take profit", ticker);
    }
    enforceLimits(account, market, limits, ticker);
    return trade;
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

  const api = {
    INITIAL, MARKETS, RISK, DEFAULT_LIMITS, createState, quote, open,
    close, equity, metrics, volatility, assessRisk, enforceLimits,
    advance, syntheticPrice, signal
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TradingDemo = api;
})(globalThis);
