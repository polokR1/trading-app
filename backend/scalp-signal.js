"use strict";

const SCALP_TARGET_PCT = 0.55;
const { MAX_HOLD_MINUTES } = require("./hold-duration");
const validScalpMinutes = value => [1, 3, 5, 15, 30, 60, 120, 240, 480, 720, 1440, MAX_HOLD_MINUTES].includes(value);
const direction = side => side === "long" ? 1 : -1;

function scalpSignal(market, short, long, book, notionalUsdt) {
  const side = short?.imbalance < 0 ? "short" : "long";
  const d = direction(side);
  const fresh = short?.ready && long?.ready && Number.isFinite(short.lastPrice) && short.lastPrice > 0;
  let reason = null;
  if (!fresh) reason = "Czekam na pełne i świeże okna 15/60 s.";
  else if (market === "spot" && side === "short") reason = "Spot nie ma pozycji Short.";
  else if (short.trades < 10 || long.trades < 20) reason = "Za mało wykonanych transakcji w krótkich oknach.";
  else if (short.buyUsdt + short.sellUsdt < 1000) reason = "Niewielka wartość krótkiego przepływu.";
  else if (!(d * short.imbalance >= 0.35 && d * long.imbalance >= 0.20)) reason = "Brak zgodnej agresji 15/60 s.";
  else if (!book) reason = "Brak świeżego publicznego arkusza zleceń.";
  else if (!(book.spreadPct <= 0.12)) reason = "Zbyt szeroki spread w arkuszu.";
  else if (!(d * book.imbalance >= 0.05)) reason = "Brak zgodności przepływu i głębokości arkusza.";
  else if (!((side === "long" ? book.askTopUsdt : book.bidTopUsdt) >= notionalUsdt)) reason = "Za mało wartości na najlepszej cenie.";
  return { side, reason, imbalance15: short?.imbalance ?? null, imbalance60: long?.imbalance ?? null };
}

module.exports = { scalpSignal, SCALP_TARGET_PCT, validScalpMinutes };
