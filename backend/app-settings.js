"use strict";
const { Store } = require("./store");
const { version } = require("../package.json");
const { marketHoldLimit, validHoldMinutes } = require("./hold-duration");

const SCAN_DEFAULTS = Object.freeze({ minTurnover: 1_000_000, maxSpreadPct: 0.2, analysisSize: 8 });
const GOAL_DEFAULTS = Object.freeze({ dailyProfitTargetPct: 0, dailyGoalAction: "pause" });
const PAPER_HOLD_DEFAULTS = Object.freeze({ paperSpotHoldMinutes: marketHoldLimit("spot"), paperFuturesHoldMinutes: marketHoldLimit("futures") });
const PREVIOUS_SETTING_NAMES = [...Object.keys(SCAN_DEFAULTS), ...Object.keys(GOAL_DEFAULTS)];
const SETTING_NAMES = [...PREVIOUS_SETTING_NAMES, ...Object.keys(PAPER_HOLD_DEFAULTS)];
const MODEL_RULES = Object.freeze({ stopPct: 2, takePct: 4, maxHoldMinutes: 60 });

function invalid() {
  throw Object.assign(new Error("Nieprawidłowe ustawienia aplikacji."), { code: "VALIDATION_ERROR" });
}
function fields(value, names) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
      || Reflect.ownKeys(value).some(key => !names.includes(key))) invalid();
}
function validatePatch(patch) {
  fields(patch, ["language", "settings"]);
  if (Object.hasOwn(patch, "language") && !["pl", "en"].includes(patch.language)) invalid();
  if (!Object.hasOwn(patch, "settings")) return;
  fields(patch.settings, [...SETTING_NAMES, ...Object.keys(MODEL_RULES)]);
  for (const [key, value] of Object.entries(patch.settings)) {
    if (key === "dailyGoalAction") {
      if (!["pause", "observe"].includes(value)) invalid();
      continue;
    }
    if (!Number.isFinite(value)) invalid();
    if (Object.hasOwn(MODEL_RULES, key)) {
      if (value !== MODEL_RULES[key]) invalid();
    } else if (Object.hasOwn(PAPER_HOLD_DEFAULTS, key) && !validHoldMinutes(value, key === "paperSpotHoldMinutes" ? "spot" : "futures")) invalid();
    else if (key === "minTurnover" && (value < 100_000 || value > 1e10)) invalid();
    else if (key === "maxSpreadPct" && (value < 0.01 || value > 1)) invalid();
    else if (key === "analysisSize" && (!Number.isInteger(value) || value < 1 || value > 24)) invalid();
    else if (key === "dailyProfitTargetPct" && value !== 0 && (value < 0.1 || value > 100)) invalid();
  }
}

class AppSettings {
  constructor(root) {
    this.store = new Store(root, "app-settings");
    try {
      const loaded = this.store.load();
      this.state = loaded?.snapshot ?? { environment: "app-settings", language: "pl", settings: { ...SCAN_DEFAULTS, ...GOAL_DEFAULTS } };
      fields(this.state, ["environment", "language", "settings"]);
      const legacy = this.state.settings && Object.keys(this.state.settings).length === 3
        && Object.keys(SCAN_DEFAULTS).every(key => Object.hasOwn(this.state.settings, key));
      const current = this.state.settings && PREVIOUS_SETTING_NAMES.every(key => Object.hasOwn(this.state.settings, key))
        && Object.keys(this.state.settings).every(key => SETTING_NAMES.includes(key));
      if (this.state.environment !== "app-settings" || (!legacy && !current)
          || !["pl", "en"].includes(this.state.language)) invalid();
      validatePatch({ language: this.state.language, settings: this.state.settings });
      if (legacy) this.state = { ...this.state, settings: { ...this.state.settings, ...GOAL_DEFAULTS } };
      this.revision = legacy && loaded ? this.store.save(this.state, loaded.revision, { type: "daily-settings-migration" })
        : loaded?.revision ?? this.store.save(this.state, 0, { type: "initialize" });
    } catch (error) { this.store.close(); throw error; }
  }
  snapshot() {
    return { language: this.state.language, version, settings: { ...PAPER_HOLD_DEFAULTS, ...this.state.settings, ...MODEL_RULES } };
  }
  save(patch) {
    validatePatch(patch);
    const settings = { ...this.state.settings };
    for (const name of SETTING_NAMES) {
      if (!Object.hasOwn(patch.settings ?? {}, name)) continue;
      if (Object.hasOwn(PAPER_HOLD_DEFAULTS, name) && patch.settings[name] === PAPER_HOLD_DEFAULTS[name]) delete settings[name];
      else settings[name] = patch.settings[name];
    }
    const next = { ...this.state, language: patch.language ?? this.state.language, settings };
    try { this.revision = this.store.save(next, this.revision, { type: "configure" }); }
    catch {
      throw Object.assign(new Error("Nie zapisano ustawień. Sprawdź katalog danych i uruchom program ponownie."),
        { code: "STORAGE_ERROR", fatal: true });
    }
    this.state = next;
    return this.snapshot();
  }
  close() { this.store.close(); }
}
module.exports = { AppSettings, SCAN_DEFAULTS, validatePatch };
