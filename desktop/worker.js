"use strict";

const { TradingService } = require("../backend/service");
const path = require("node:path");
const { DiagnosticLog, diagnosticErrorCode } = require("../backend/diagnostic-log");
const diagnosticLog = new DiagnosticLog(path.join(process.argv[2], "logs"));
const port = process.parentPort;
let service;
let timer;
let failed = false;

function fatal(error) {
  if (failed) return;
  diagnosticLog.record("worker-error", { errorCode: diagnosticErrorCode(error?.code) });
  failed = true;
  clearInterval(timer);
  try { service?.close(); } catch { /* A storage failure must not trigger a retry. */ }
  port.postMessage({ kind: "fatal" });
}

process.on("uncaughtException", fatal);
process.on("unhandledRejection", fatal);

try {
  diagnosticLog.record("worker-start");
  service = new TradingService(process.argv[2], { diagnosticsLog: diagnosticLog });
  timer = setInterval(() => {
    if (!failed) {
      try { service.tick(); }
      catch (error) { fatal(error); }
    }
  }, 700);
  port.on("message", async ({ data }) => {
    if (!data || typeof data !== "object") return fatal();
    if (data.kind === "stop") {
      diagnosticLog.record("worker-stop");
      clearInterval(timer);
      try { service.close(); }
      catch (error) { fatal(error); }
      port.postMessage({ kind: "stopped" });
      process.exit(0);
      return;
    }
    if (failed || data.kind !== "command" || !Number.isSafeInteger(data.id)) return;
    try {
      const snapshot = await service.dispatch(data.command);
      if (!["snapshot", "autoSnapshot", "futuresAutoSnapshot", "appSettings", "connectionStatus", "marketHistory", "demoOrdersSnapshot",
        "exchangeSnapshot", "exchangeRiskAdvice", "modelSettings", "suggestModelSettings", "strategySnapshot", "poloqTrainStatus", "diagnosticsStatus", "activitySnapshot", "researchSnapshot", "riskQuote", "riskInstrument", "intelligenceSnapshot", "intelligenceStudy"].includes(data.command?.type)) {
        const { type, environment, market } = data.command;
        diagnosticLog.record("operation-complete", { operation: type, environment, market, status: "ready",
          running: market && typeof snapshot?.running === "object" ? snapshot.running[market] : snapshot?.running });
      }
      port.postMessage({ kind: "reply", id: data.id, response: { ok: true, snapshot } });
    } catch (error) {
      diagnosticLog.record("operation-error", { operation: data.command?.type, environment: data.command?.environment,
        errorCode: diagnosticErrorCode(error?.code), status: "error" });
      if (error.fatal) return fatal(error);
      const expected = ["VALIDATION_ERROR", "ENVIRONMENT_BLOCKED", "HALTED", "ORDER_REJECTED", "QUOTE_REQUIRED",
        "QUOTE_WAIT", "BYBIT_RATE_LIMITED", "MARKET_UNAVAILABLE"];
      if (!expected.includes(error.code)) return fatal(error);
      port.postMessage({ kind: "reply", id: data.id, response: {
        ok: false, error: { code: error.code, message: error.message }
      } });
    }
  });
  port.postMessage({ kind: "ready" });
} catch (error) { fatal(error); }
