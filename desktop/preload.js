"use strict";

const { contextBridge, ipcRenderer } = require("electron");

if (process.isMainFrame) {
  const invoke = (method, ...args) => ipcRenderer.invoke("poloqp:" + method, ...args);
  contextBridge.exposeInMainWorld("poloqp", Object.freeze({
    snapshot: environment => invoke("snapshot", environment),
    configure: (environment, market, patch) => invoke("configure", environment, market, patch),
    open: (environment, market, side) => invoke("open", environment, market, side),
    close: (environment, market) => invoke("close", environment, market),
    step: (environment, market) => invoke("step", environment, market),
    run: (environment, market, enabled) => invoke("run", environment, market, enabled),
    kill: environment => invoke("kill", environment),
    arm: environment => invoke("arm", environment),
    refreshDemo: environment => invoke("refreshDemo", environment),
    autoSnapshot: () => invoke("autoSnapshot"),
    autoConfigure: risk => invoke("autoConfigure", risk),
    autoStart: () => invoke("autoStart"),
    autoStop: () => invoke("autoStop"),
    spotStudySnapshot: () => invoke("spotStudySnapshot"),
    spotStudyStart: () => invoke("spotStudyStart"),
    spotStudyStop: () => invoke("spotStudyStop"),
    futuresAutoSnapshot: () => invoke("futuresAutoSnapshot"),
    futuresAutoConfigure: risk => invoke("futuresAutoConfigure", risk),
    futuresAutoStart: () => invoke("futuresAutoStart"),
    futuresAutoStop: () => invoke("futuresAutoStop"),
    futuresAutoNewRiskSession: confirmed => invoke("futuresAutoNewRiskSession", confirmed),
    diagnosticsStatus: () => invoke("diagnosticsStatus"),
    activitySnapshot: () => invoke("activitySnapshot"),
    openDiagnosticLogs: () => invoke("openDiagnosticLogs"),
    appSettings: () => invoke("appSettings"),
    saveAppSettings: patch => invoke("saveAppSettings", patch),
    modelSettings: (environment, market) => invoke("modelSettings", environment, market),
    saveModelSettings: (environment, market, settings) => invoke("saveModelSettings", environment, market, settings),
    suggestModelSettings: (environment, market) => invoke("suggestModelSettings", environment, market),
    poloqTrainStatus: () => invoke("poloqTrainStatus"),
    poloqTrainStart: options => invoke("poloqTrainStart", options),
    poloqTrainCancel: () => invoke("poloqTrainCancel"),
    poloqModelSaveFile: modelId => invoke("poloqModelSaveFile", modelId),
    poloqModelLoadFile: () => invoke("poloqModelLoadFile"),
    researchSnapshot: () => invoke("researchSnapshot"),
    researchConfigure: options => invoke("researchConfigure", options),
    intelligenceSnapshot: () => invoke("intelligenceSnapshot"),
    intelligenceConfigure: options => invoke("intelligenceConfigure", options),
    intelligenceRefresh: () => invoke("intelligenceRefresh"),
    intelligenceStudy: options => invoke("intelligenceStudy", options),
    scalpConfigure: options => invoke("scalpConfigure", options),
    scalpDemoStart: (market, horizonMinutes, confirmed) => invoke("scalpDemoStart", market, horizonMinutes, confirmed),
    riskQuote: input => invoke("riskQuote", input),
    riskInstrument: (symbol, notionalUsdt) => invoke("riskInstrument", symbol, notionalUsdt),
    futuresPaperLeverage: leverage => invoke("futuresPaperLeverage", leverage),
    strategySnapshot: (environment, market) => invoke("strategySnapshot", environment, market),
    saveStrategySelection: (environment, market, selection) => invoke("saveStrategySelection", environment, market, selection),
    saveStrategyLearning: (environment, market, strategy, mode) => invoke("saveStrategyLearning", environment, market, strategy, mode),
    connectionStatus: environment => invoke("connectionStatus", environment),
    manageConnection: (environment, action) => invoke("manageConnection", environment, action),
    refreshAccount: environment => invoke("refreshAccount", environment),
    marketHistory: symbol => invoke("marketHistory", symbol),
    demoOrdersSnapshot: () => invoke("demoOrdersSnapshot"),
    demoOrderConnection: action => invoke("demoOrderConnection", action),
    demoPlaceOrder: order => invoke("demoPlaceOrder", order),
    demoCancelOrder: linkId => invoke("demoCancelOrder", linkId),
    demoResolveUnknown: linkId => invoke("demoResolveUnknown", linkId),
    demoRefreshOrders: () => invoke("demoRefreshOrders"),
    exchangeSnapshot: (environment, market) => invoke("exchangeSnapshot", environment, market),
    exchangeRiskAdvice: (environment, market, config) => invoke("exchangeRiskAdvice", environment, market, config),
    exchangeConfigure: (environment, market, config) => invoke("exchangeConfigure", environment, market, config),
    exchangeStart: (environment, market, confirmed, poloqConfirmed) =>
      invoke("exchangeStart", environment, market, confirmed, poloqConfirmed),
    exchangeStop: (environment, market) => invoke("exchangeStop", environment, market),
    exchangeRefresh: (environment, market) => invoke("exchangeRefresh", environment, market),
    exchangeClose: (environment, market, confirmed) => invoke("exchangeClose", environment, market, confirmed),
    exchangeConnection: (environment, action) => invoke("exchangeConnection", environment, action),
    status: () => invoke("status"),
    onStatus: callback => {
      if (typeof callback !== "function") throw new TypeError("Wymagana funkcja.");
      const listener = (_event, status) => callback(status);
      ipcRenderer.on("poloqp:status-changed", listener);
      return () => ipcRenderer.removeListener("poloqp:status-changed", listener);
    }
  }));
}
