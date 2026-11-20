"use strict";

const { TradingService } = require("../backend/service");
const port = process.parentPort;
let service;
let timer;
let failed = false;

function fatal() {
  if (failed) return;
  failed = true;
  clearInterval(timer);
  try { service?.close(); } catch { /* A storage failure must not trigger a retry. */ }
  port.postMessage({ kind: "fatal" });
}

process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);

try {
  service = new TradingService(process.argv[2]);
  timer = setInterval(() => {
    if (!failed) {
      try { service.tick(); }
      catch { fatal(); }
    }
  }, 700);
  port.on("message", async ({ data }) => {
    if (!data || typeof data !== "object") return fatal();
    if (data.kind === "stop") {
      clearInterval(timer);
      try { service.close(); }
      catch { fatal(); }
      port.postMessage({ kind: "stopped" });
      process.exit(0);
      return;
    }
    if (failed || data.kind !== "command" || !Number.isSafeInteger(data.id)) return;
    try {
      const snapshot = await service.dispatch(data.command);
      port.postMessage({ kind: "reply", id: data.id, response: { ok: true, snapshot } });
    } catch (error) {
      if (error.fatal) return fatal();
      const expected = ["VALIDATION_ERROR", "ENVIRONMENT_BLOCKED", "HALTED", "ORDER_REJECTED", "QUOTE_REQUIRED",
        "QUOTE_WAIT", "BYBIT_RATE_LIMITED", "MARKET_UNAVAILABLE"];
      if (!expected.includes(error.code)) return fatal();
      port.postMessage({ kind: "reply", id: data.id, response: {
        ok: false, error: { code: error.code, message: error.message }
      } });
    }
  });
  port.postMessage({ kind: "ready" });
} catch { fatal(); }
