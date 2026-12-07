"use strict";

const { Store } = require("./store");
const { SCAN_DEFAULTS, validatePatch } = require("./app-settings");
const { HOLD_MS, STOP_PCT, TAKE_PCT } = require("./auto-model");
const { marketHoldLimit } = require("./hold-duration");
const { validTrailingTakeProfitPct } = require("./trailing-take-profit");

const ENVIRONMENT = "model-settings";
const SCAN_FIELDS = Object.keys(SCAN_DEFAULTS);
const FIELDS = Object.freeze({
  "paper-auto/spot": [...SCAN_FIELDS, "maxHoldMinutes", "dailyProfitTargetPct", "dailyGoalAction"],
  "paper-futures/futures": [...SCAN_FIELDS, "maxHoldMinutes"],
  "demo-trading/spot": SCAN_FIELDS,
  "demo-trading/futures": SCAN_FIELDS,
  "live-trading/spot": SCAN_FIELDS,
  "live-trading/futures": SCAN_FIELDS
});
const FORECAST = Object.freeze({ forecastMinutes: HOLD_MS / 60_000 });
const PAPER_RULES = Object.freeze({ ...FORECAST, stopLossPct: STOP_PCT * 100, takeProfitPct: TAKE_PCT * 100 });
const COMMANDS = Object.freeze({
  modelSettings: ["type", "environment", "market"],
  saveModelSettings: ["type", "environment", "market", "settings"],
  suggestModelSettings: ["type", "environment", "market"]
});

const isPlain = value => value !== null && typeof value === "object"
  && [null, Object.prototype].includes(Object.getPrototypeOf(value));
const hasFields = (value, fields) => isPlain(value) && Reflect.ownKeys(value).length === fields.length
  && fields.every(field => Object.hasOwn(value, field));
const invalid = () => Object.assign(new Error("Nieprawidłowe ustawienia automatu."), { code: "VALIDATION_ERROR" });
const stopFirst = () => Object.assign(new Error("Zatrzymaj wybrany automat przed zapisaniem ustawień."), { code: "VALIDATION_ERROR" });
const paper = key => key.startsWith("paper-");

function modelKey(environment, market) {
  if (typeof environment !== "string" || typeof market !== "string") throw invalid();
  const key = `${environment}/${market}`;
  if (!Object.hasOwn(FIELDS, key)) throw invalid();
  return key;
}

function modelCommand(command) {
  if (!isPlain(command) || !Object.hasOwn(COMMANDS, command.type) || !hasFields(command, COMMANDS[command.type])) throw invalid();
  modelKey(command.environment, command.market);
}

function validateProfile(key, settings) {
  const futuresPaper = key === "paper-futures/futures";
  const hasTrailing = isPlain(settings) && Object.hasOwn(settings, "trailingTakeProfitPct");
  const fields = futuresPaper && hasTrailing ? [...FIELDS[key], "trailingTakeProfitPct"] : FIELDS[key];
  if (!hasFields(settings, fields) || hasTrailing && !validTrailingTakeProfitPct(settings.trailingTakeProfitPct)) throw invalid();
  const { maxHoldMinutes, trailingTakeProfitPct, ...values } = settings;
  if (paper(key)) values[key === "paper-auto/spot" ? "paperSpotHoldMinutes" : "paperFuturesHoldMinutes"] = maxHoldMinutes;
  validatePatch({ settings: values });
}

function inheritedSettings(key, old) {
  const values = { ...old, maxHoldMinutes: key === "paper-auto/spot"
    ? old.paperSpotHoldMinutes ?? marketHoldLimit("spot") : old.paperFuturesHoldMinutes ?? marketHoldLimit("futures") };
  return Object.fromEntries(FIELDS[key].map(field => [field, values[field]]));
}

class ModelSettings {
  constructor(root, { legacy }) {
    this.legacy = legacy;
    this.store = new Store(root, ENVIRONMENT);
    try {
      const loaded = this.store.load();
      this.state = loaded?.snapshot ?? { environment: ENVIRONMENT, profiles: {} };
      const { environment, profiles } = this.state;
      if (!hasFields(this.state, ["environment", "profiles"]) || environment !== ENVIRONMENT || !isPlain(profiles)) throw invalid();
      for (const [key, settings] of Object.entries(profiles)) {
        if (!Object.hasOwn(FIELDS, key)) throw invalid();
        validateProfile(key, settings);
      }
      this.revision = loaded?.revision ?? this.store.save(this.state, 0, { type: "initialize" });
    } catch (error) { this.store.close(); throw error; }
  }

  settingsFor(environment, market) {
    const key = modelKey(environment, market);
    const settings = this.state.profiles[key] ?? inheritedSettings(key, this.legacy());
    return key === "paper-futures/futures" ? { trailingTakeProfitPct: 0, ...settings } : { ...settings };
  }

  hasActiveInheritors(isActive) {
    return Object.keys(FIELDS).some(key => {
      if (Object.hasOwn(this.state.profiles, key)) return false;
      const [environment, market] = key.split("/");
      return isActive(environment, market);
    });
  }

  snapshot(environment, market, running) {
    const key = modelKey(environment, market);
    return { environment, market, settings: this.settingsFor(environment, market), running,
      rules: { ...(paper(key) ? PAPER_RULES : FORECAST) } };
  }

  save(environment, market, settings, running) {
    const key = modelKey(environment, market);
    validateProfile(key, settings);
    if (running) throw stopFirst();
    const previousTrailing = this.state.profiles[key]?.trailingTakeProfitPct;
    const saved = key === "paper-futures/futures" && previousTrailing !== undefined
      ? { trailingTakeProfitPct: previousTrailing, ...settings } : { ...settings };
    const next = { ...this.state, profiles: { ...this.state.profiles, [key]: saved } };
    try { this.revision = this.store.save(next, this.revision, { type: "configure-model", market }); }
    catch {
      throw Object.assign(new Error("Nie zapisano ustawień automatu. Sprawdź lokalny katalog danych."), { code: "STORAGE_ERROR", fatal: true });
    }
    this.state = next;
    return this.snapshot(environment, market, running);
  }

  close() { this.store.close(); }
}

module.exports = { ModelSettings, modelCommand, MODEL_COMMANDS: Object.keys(COMMANDS) };
