"use strict";
const demo = window.TradingDemo;
const $ = id => document.getElementById(id);
const cash = value => new Intl.NumberFormat("pl-PL", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
const market = () => $("market").value;
const settings = () => [$("risk").value, $("size").valueAsNumber, $("leverage").value];
const state = demo.createState();
let timer = null;
const messages = { spot: "", futures: "" };
const sideName = side => side === "long" ? "Long" : "Short";
const account = () => state[market()];

function draw(prices) {
  const canvas = $("chart");
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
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
  prices.forEach((p, i) => {
    const x = 8 + (w - 16) * i / Math.max(prices.length - 1, 1);
    const y = 12 + (h - 24) * (high - p) / (high - low);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
    if (i === prices.length - 1) ctx.fillRect(x - 2, y - 2, 4, 4);
  });
  ctx.stroke();
}

function render() {
  const a = account();
  const m = market();
  for (const [id, value] of Object.entries({
    cash: a.cash, equity: demo.equity(a, m), realized: a.realized, fees: a.fees, price: a.price
  })) $(id).textContent = cash(value) + " USDT";
  $("realized").className = a.realized < 0 ? "negative" : a.realized > 0 ? "positive" : "";
  $("tick").textContent = "Krok " + a.step;
  $("leverage-field").hidden = m === "spot";
  $("long").textContent = m === "spot" ? "Kup" : "Long";
  $("short").hidden = m === "spot";
  const longQuote = demo.quote(a, m, "long", ...settings());
  const shortQuote = m === "futures" ? demo.quote(a, m, "short", ...settings()) : null;
  $("long").disabled = Boolean(longQuote.error);
  $("short").disabled = !shortQuote || Boolean(shortQuote.error);
  $("close").disabled = !a.position;
  $("run").textContent = timer ? "Wstrzymaj rynek" : "Uruchom rynek";
  $("step").disabled = Boolean(timer);
  const p = a.position;
  $("position").textContent = p ? [
    m === "spot" ? "Kupno" : sideName(p.side) + " " + p.multiplier + "×",
    cash(p.size) + " USDT", "Wejście " + cash(p.entry), "SL " + cash(p.stop), "TP " + cash(p.take),
    "P&L przy zamknięciu " + cash(demo.equity(a, m) - (demo.INITIAL + a.realized)) + " USDT"
  ].join(" · ") : "Brak otwartej pozycji.";
  $("quote").textContent = p ? "Wolumen zmienia się przy otwieraniu kolejnej pozycji."
    : longQuote.error || (shortQuote && !shortQuote.error
      ? "Long " + cash(longQuote.size) + " / Short " + cash(shortQuote.size) + " USDT"
      : "Wartość po sprawdzeniu limitów " + cash(longQuote.size) + " USDT");
  $("status").textContent = messages[m];
  const body = $("history").tBodies[0];
  body.replaceChildren();
  $("history").hidden = !a.trades.length;
  $("empty").hidden = Boolean(a.trades.length);
  for (const t of a.trades) {
    const row = body.insertRow();
    const values = [t.step, m === "spot" ? "Kupno" : sideName(t.side), cash(t.entry), cash(t.exit), cash(t.fees), cash(t.pnl), t.reason];
    values.forEach(value => { row.insertCell().textContent = value; });
    row.cells[5].className = t.pnl < 0 ? "negative" : t.pnl > 0 ? "positive" : "";
  }
  draw(a.prices);
}

function openOrder(side, automated) {
  const order = demo.open(account(), market(), side, ...settings());
  messages[market()] = order.error || (automated ? "Strategia otworzyła pozycję. " : "Otwarto pozycję. ")
    + "Planowana strata przy SL z prowizjami: " + cash(order.plannedLoss) + " USDT.";
}

function step() {
  const a = account();
  const m = market();
  const exit = demo.advance(a, m, demo.syntheticPrice(a.step + 1));
  if (exit) messages[m] = "Zamknięto pozycję · " + exit.reason;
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
$("run").onclick = () => {
  if (timer) stopTimer();
  else timer = window.setInterval(step, 700);
  render();
};
$("step").onclick = step;
$("market").onchange = () => { stopTimer(); $("auto").checked = false; render(); };
for (const id of ["strategy", "risk", "size", "leverage"]) $(id).oninput = render;
$("long").onclick = () => { openOrder("long", false); render(); };
$("short").onclick = () => { openOrder("short", false); render(); };
$("close").onclick = () => {
  if (demo.close(account(), market())) messages[market()] = "Zamknięto pozycję ręcznie.";
  render();
};
$("reset").onclick = () => {
  if (!window.confirm("Wyzerować saldo, pozycję i historię symulacji na wybranym rynku?")) return;
  stopTimer();
  $("auto").checked = false;
  state[market()] = demo.createState()[market()];
  messages[market()] = "Przywrócono stan początkowy rynku.";
  render();
};
window.addEventListener("resize", () => draw(account().prices));
render();
