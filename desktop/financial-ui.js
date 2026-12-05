"use strict";

(() => {
  const valid = value => typeof value === "number" && Number.isFinite(value);
  function tone(node, value, category = "pnl") {
    if (!node) return;
    const good = valid(value) && (category === "cost" || category === "drawdown" ? false : value > 0);
    const bad = valid(value) && (category === "cost" || category === "drawdown" ? value > 0 : value < 0);
    node.classList.toggle("positive", good);
    node.classList.toggle("negative", bad);
    node.classList.toggle("financial-unavailable", !valid(value));
    node.dataset.financial = category;
  }
  function metric(id, value, category = "pnl") {
    tone(document.getElementById(id), value, category);
  }
  function sumOpen(positions) {
    if (!Array.isArray(positions)) return null;
    if (positions.some(p => typeof p?.net !== "number" || !Number.isFinite(p.net))) return null;
    return positions.reduce((sum, p) => sum + p.net, 0);
  }
  function table(tableId, column, values, category = "pnl") {
    const body = document.getElementById(tableId)?.tBodies?.[0];
    if (!body || !Array.isArray(values)) return;
    for (let i = 0; i < body.rows.length; i++) tone(body.rows[i]?.cells?.[column], values[i], category);
  }
  window.poloqpFinancial = Object.freeze({ metric, tone, table, sumOpen });
})();
