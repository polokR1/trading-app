"use strict";
const demo = window.TradingDemo;
const $ = id => document.getElementById(id);
const cash = value => new Intl.NumberFormat("pl-PL", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
const pct = value => cash(value) + "%";
const state = demo.createState();
const messages = { spot: "", futures: "" };
const sideName = side => side === "long" ? "Long" : "Short";
const fields = ["strategy", "risk", "size", "leverage", "session-limit", "drawdown-limit", "volatility-limit", "auto"];
const configs = {
  spot: { strategy: "trend", risk: "low", size: "1000", leverage: "1", "session-limit": "2", "drawdown-limit": "5", "volatility-limit": "3", auto: false },
  futures: { strategy: "trend", risk: "low", size: "1000", leverage: "1", "session-limit": "2", "drawdown-limit": "5", "volatility-limit": "3", auto: false }
};
let activeMarket = $("market").value;
let activeMode = "demo";
let timer = null;
const account = () => state[activeMarket];
const settings = () => [$("risk").value, $("size").valueAsNumber, $("leverage").value];
const limits = () => ({
  sessionLossPct: Number($("session-limit").value),
  drawdownPct: Number($("drawdown-limit").value),
  volatilityPct: Number($("volatility-limit").value)
});

function saveConfig() {
  for (const id of fields) configs[activeMarket][id] = id === "auto" ? $(id).checked : $(id).value;
}

function loadConfig() {
  for (const id of fields) {
    if (id === "auto") $(id).checked = configs[activeMarket][id];
    else $(id).value = configs[activeMarket][id];
  }
}

function draw(prices) {
  const canvas = $("chart");
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  const dpi = window.devicePixelRatio || 1;
  canvas.width = w * dpi;
  canvas.height = h * dpi;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpi, dpi);
  const low = Math.min(...prices) - 50;
  const high = Math.max(...prices) + 50;
  ctx.strokeStyle = "#283548";
  ctx.beginPath();
  for (let i = 0; i <= 4; i++) {
    const y = 12 + (h - 24) * i / 4;
    ctx.moveTo(8, y);
    ctx.lineTo(w - 8, y);
  }
  ctx.stroke();
  ctx.strokeStyle = "#75ebbb";
  ctx.fillStyle = "#75ebbb";
  ctx.lineWidth = 2;
  ctx.beginPath();
  prices.forEach((price, i) => {
    const x = 8 + (w - 16) * i / Math.max(prices.length - 1, 1);
    const y = 12 + (h - 24) * (high - price) / (high - low);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
    if (i === prices.length - 1) ctx.fillRect(x - 2, y - 2, 4, 4);
  });
  ctx.stroke();
}

function render() {
  if (activeMode !== "demo") return;
  const a = account();
  const m = activeMarket;
  const figures = demo.metrics(a, m);
  const assessment = demo.assessRisk(a, m, limits());

  for (const [id, value] of Object.entries({
    cash: a.cash, equity: figures.equity, realized: figures.realized,
    unrealized: figures.unrealized, fees: figures.fees, price: a.price
  })) $(id).textContent = cash(value) + " USDT";
  $("drawdown").textContent = pct(assessment.drawdownPct);
  for (const [id, value] of Object.entries({ realized: figures.realized, unrealized: figures.unrealized })) {
    $(id).className = value < 0 ? "negative" : value > 0 ? "positive" : "";
  }
  $("tick").textContent = "Krok symulacji: " + a.step;
  $("leverage-field").hidden = m === "spot";
  $("long").textContent = m === "spot" ? "Kup" : "Long";
  $("short").hidden = m === "spot";

  const longQuote = demo.quote(a, m, "long", ...settings(), limits());
  const shortQuote = m === "futures" ? demo.quote(a, m, "short", ...settings(), limits()) : null;
  $("long").disabled = Boolean(longQuote.error);
  $("short").disabled = !shortQuote || Boolean(shortQuote.error);
  $("close").disabled = !a.position;
  $("run").textContent = timer ? "Wstrzymaj rynek" : "Uruchom rynek";
  $("step").disabled = Boolean(timer);

  const p = a.position;
  $("position").textContent = p
    ? [
        m === "spot" ? "Kupno" : sideName(p.side) + " " + p.multiplier + "×",
        cash(p.size) + " USDT", "Wejście " + cash(p.entry),
        "SL " + cash(p.stop), "TP " + cash(p.take),
        "P&L netto* " + cash(figures.unrealized) + " USDT"
      ].join(" · ")
    : "Brak otwartej pozycji.";

  $("quote").textContent = p
    ? "Aby otworzyć kolejną pozycję, zamknij aktualną."
    : longQuote.error || (shortQuote && !shortQuote.error
      ? "Long " + cash(longQuote.size) + " / Short " + cash(shortQuote.size) + " USDT"
      : "Wartość pozycji po kontroli ryzyka: " + cash(longQuote.size) + " USDT")
      + (!longQuote.error ? " · planowana strata przy SL: " + cash(longQuote.plannedLoss) + " USDT" : "");

  $("risk-report").textContent = [
    assessment.allowed ? "Nowe zlecenia dozwolone" : "Nowe zlecenia wstrzymane: " + assessment.reasons.join(" "),
    "Strata sesji: " + pct(assessment.sessionLossPct) + " / " + limits().sessionLossPct + "%",
    "Obsunięcie: " + pct(assessment.drawdownPct) + " / " + limits().drawdownPct + "%",
    "Zmienność na krok: " + pct(assessment.volatilityPct) + " / " + limits().volatilityPct + "%"
  ].join(" · ");
  $("risk-report").className = "risk-report " + (assessment.allowed ? "risk-ok" : "risk-blocked");

  $("status").textContent = messages[m];
  const body = $("history").tBodies[0];
  body.replaceChildren();
  $("history").hidden = !a.trades.length;
  $("empty").hidden = Boolean(a.trades.length);
  for (const t of a.trades) {
    const row = body.insertRow();
    [t.step, m === "spot" ? "Kupno" : sideName(t.side), cash(t.entry), cash(t.exit),
      cash(t.grossPnl), cash(t.fees), cash(t.pnl), t.reason
    ].forEach(value => { row.insertCell().textContent = value; });
    row.cells[6].className = t.pnl < 0 ? "negative" : t.pnl > 0 ? "positive" : "";
  }
  draw(a.prices);
}

function openOrder(side, automated) {
  const order = demo.open(account(), activeMarket, side, ...settings(), limits());
  messages[activeMarket] = order.error
    ? order.error
    : (automated ? "Strategia otworzyła pozycję. " : "Otwarto pozycję. ")
      + "Planowana strata przy SL z prowizjami: " + cash(order.plannedLoss) + " USDT.";
}

function step() {
  if (activeMode !== "demo") return;
  const a = account();
  const m = activeMarket;
  const previousHalt = a.haltReason;
  const exit = demo.advance(a, m, demo.syntheticPrice(a.step + 1), limits());
  if (exit) messages[m] = "Zamknięto pozycję · " + exit.reason + " · netto: " + cash(exit.pnl) + " USDT";
  if (a.haltReason && !previousHalt) messages[m] = a.haltReason + " Nowe zlecenia są zablokowane.";
  if ($("auto").checked && !a.position && a.step > a.lastExit + 1) {
    const side = demo.signal(a.prices, $("strategy").value);
    if (side && !(m === "spot" && side === "short")) openOrder(side, true);
  }
  render();
}

function stopTimer() {
  window.clearInterval(timer);
  timer = null;
}

function changeMode(next) {
  stopTimer();
  activeMode = next;
  $("demo-panel").hidden = next !== "demo";
  $("live-panel").hidden = next !== "live";
  for (const mode of ["demo", "live"]) {
    $(mode + "-tab").classList.toggle("active", mode === next);
    $(mode + "-tab").setAttribute("aria-pressed", String(mode === next));
  }
  if (next === "demo") render();
}

$("demo-tab").onclick = () => changeMode("demo");
$("live-tab").onclick = () => changeMode("live");
$("run").onclick = () => {
  if (timer) stopTimer();
  else timer = window.setInterval(step, 700);
  render();
};
$("step").onclick = step;
$("market").onchange = () => {
  stopTimer();
  saveConfig();
  activeMarket = $("market").value;
  loadConfig();
  render();
};
for (const id of fields) $(id).addEventListener("input", () => { saveConfig(); render(); });
$("long").onclick = () => { openOrder("long", false); render(); };
$("short").onclick = () => { openOrder("short", false); render(); };
$("close").onclick = () => {
  const trade = demo.close(account(), activeMarket);
  if (trade) messages[activeMarket] = "Zamknięto pozycję ręcznie · netto: " + cash(trade.pnl) + " USDT.";
  render();
};
$("reset").onclick = () => {
  if (!window.confirm("Wyzerować saldo, pozycję, blokadę i historię wybranego rynku Demo?")) return;
  stopTimer();
  $("auto").checked = false;
  saveConfig();
  state[activeMarket] = demo.createState()[activeMarket];
  messages[activeMarket] = "Przywrócono stan początkowy rynku.";
  render();
};
window.addEventListener("resize", () => { if (activeMode === "demo") draw(account().prices); });
loadConfig();
render();
