"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const { downloadAndTrain } = require("./poloq-history");

(async () => {
  try {
    const model = await downloadAndTrain(workerData.options, {
      now: workerData.now,
      progress: value => parentPort.postMessage({ kind: "progress", value })
    });
    parentPort.postMessage({ kind: "complete", model });
  } catch (error) {
    const allowed = ["TRAIN_MISSING_DAY", "TRAIN_NETWORK", "TRAIN_LIMIT", "TRAIN_INSUFFICIENT",
      "TRAIN_DATA_INVALID", "TRAIN_CANCELLED", "VALIDATION_ERROR"];
    parentPort.postMessage({
      kind: "error", code: allowed.includes(error?.code) ? error.code : "TRAIN_DATA_INVALID",
      message: allowed.includes(error?.code) ? error.message
        : "Nie udało się przeanalizować publicznych transakcji historycznych."
    });
  }
})();
