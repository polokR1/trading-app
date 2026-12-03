"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const { ENVIRONMENTS } = require("./validation");
const SCHEMA_VERSION = 1;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const SCHEMA = {
  metadata: `CREATE TABLE metadata (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    environment TEXT NOT NULL CHECK (environment IN ('paper', 'bybit-demo', 'live'))
  ) STRICT`,
  snapshots: `CREATE TABLE snapshots (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL CHECK (revision > 0),
    snapshot_json TEXT NOT NULL
  ) STRICT`,
  audit_events: `CREATE TABLE audit_events (
    revision INTEGER PRIMARY KEY CHECK (revision > 0),
    type TEXT NOT NULL CHECK (length(type) BETWEEN 1 AND 64),
    market TEXT CHECK (market IN ('spot', 'futures')),
    created_at TEXT NOT NULL
  ) STRICT`
};
// Keep the exact original schema for the three older databases.
const MARKET_PAPER_SCHEMA = {
  ...SCHEMA,
  metadata: `CREATE TABLE metadata (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    environment TEXT NOT NULL CHECK (environment = 'paper-market')
  ) STRICT`
};
const AUTO_PAPER_SCHEMA = {
  ...SCHEMA,
  metadata: MARKET_PAPER_SCHEMA.metadata.replace("'paper-market'", "'paper-auto'")
};
const FUTURES_PAPER_SCHEMA = {
  ...SCHEMA,
  metadata: MARKET_PAPER_SCHEMA.metadata.replace("'paper-market'", "'paper-futures'")
};
const SETTINGS_SCHEMA = {
  ...SCHEMA,
  metadata: MARKET_PAPER_SCHEMA.metadata.replace("'paper-market'", "'app-settings'")
};
const DEMO_ORDERS_SCHEMA = {
  ...SCHEMA,
  metadata: MARKET_PAPER_SCHEMA.metadata.replace("'paper-market'", "'demo-orders'")
};
const ADDITIONAL_BOOKS = ["model-settings", "strategy-memory", "poloq-orderflow", "poloq-history", "poloq-insights", "poloq-scalping", "market-intelligence", "paper-spot-study", "exchange-demo-spot", "exchange-demo-futures", "exchange-live-spot", "exchange-live-futures"];

function invalid(message = "Local trading data is invalid or unavailable.") {
  return Object.assign(new Error(message), { code: "STORE_INVALID" });
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

class Store {
  constructor(rootDir, environment) {
    if ((!ENVIRONMENTS.includes(environment)
          && !["paper-auto", "paper-futures", "app-settings", "demo-orders", ...ADDITIONAL_BOOKS].includes(environment))
        || typeof rootDir !== "string" || !rootDir) throw invalid();
    this.environment = environment;
    this.schema = environment === "paper-futures" ? FUTURES_PAPER_SCHEMA : environment === "demo-orders" ? DEMO_ORDERS_SCHEMA
      : environment === "app-settings" ? SETTINGS_SCHEMA : environment === "paper-auto" ? AUTO_PAPER_SCHEMA
      : environment === "paper-market" ? MARKET_PAPER_SCHEMA : SCHEMA;
    if (ADDITIONAL_BOOKS.includes(environment)) {
      this.schema = { ...SCHEMA, metadata: MARKET_PAPER_SCHEMA.metadata.replace("paper-market", environment) };
    }
    this.db = null;
    try {
      const directory = path.join(path.resolve(rootDir), environment);
      const target = path.join(directory, "state.sqlite");
      fs.mkdirSync(directory, { recursive: true });
      const existed = fs.existsSync(target);
      this.db = new DatabaseSync(target);
      this.db.exec("PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;");
      if (!existed) this.initialize();
      this.validateSchema();
      // Full synchronous commits keep a successful response behind SQLite durability.
      this.db.exec("PRAGMA synchronous = FULL;");
      this.load();
    } catch {
      if (this.db) {
        try { this.db.close(); } catch { /* Preserve the safe construction error. */ }
      }
      this.db = null;
      throw invalid("Local trading database could not be opened safely.");
    }
  }

  initialize() {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Another process may have initialized the previously absent file first.
      const version = this.db.prepare("PRAGMA user_version").get().user_version;
      const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      if (version === 0 && tables.length === 0) {
        this.db.exec(Object.values(this.schema).join(";\n") + "; PRAGMA user_version = 1;");
        this.db.prepare("INSERT INTO metadata (id, environment) VALUES (1, ?)").run(this.environment);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  validateSchema() {
    if (this.db.prepare("PRAGMA user_version").get().user_version !== SCHEMA_VERSION) throw invalid();
    const integrity = this.db.prepare("PRAGMA quick_check").all();
    if (integrity.length !== 1 || integrity[0].quick_check !== "ok") throw invalid();
    const tables = this.db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    if (tables.map(row => row.name).join(",") !== Object.keys(this.schema).sort().join(",")) throw invalid();
    // A version alone cannot establish the presence of required constraints.
    const normalize = sql => sql.replace(/\s+/g, " ").trim();
    for (const table of tables) {
      if (normalize(table.sql) !== normalize(this.schema[table.name])) throw invalid();
    }
    const metadata = this.db.prepare("SELECT id, environment FROM metadata").all();
    if (metadata.length !== 1 || metadata[0].id !== 1 || metadata[0].environment !== this.environment) throw invalid();
  }

  load() {
    if (!this.db) throw invalid("Local trading database is closed.");
    try {
      const rows = this.db.prepare("SELECT id, revision, snapshot_json FROM snapshots").all();
      const audit = this.db.prepare("SELECT count(*) AS count, max(revision) AS revision FROM audit_events").get();
      if (rows.length === 0 && audit.count === 0) return null;
      if (rows.length !== 1) throw invalid();
      const row = rows[0];
      if (row.id !== 1 || !Number.isSafeInteger(row.revision) || row.revision < 1
          || audit.count !== row.revision || audit.revision !== row.revision
          || Buffer.byteLength(row.snapshot_json, "utf8") > MAX_SNAPSHOT_BYTES) throw invalid();
      const snapshot = JSON.parse(row.snapshot_json);
      if (!isObject(snapshot) || !Object.hasOwn(snapshot, "environment") || snapshot.environment !== this.environment) throw invalid();
      return { revision: row.revision, snapshot };
    } catch {
      // Never include persisted JSON, SQL parameters or native error details.
      throw invalid("Local trading snapshot could not be read safely.");
    }
  }

  save(snapshot, expectedRevision, event) {
    if (!this.db) throw invalid("Local trading database is closed.");
    if (!isObject(snapshot) || !Object.hasOwn(snapshot, "environment") || snapshot.environment !== this.environment
        || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER
        || !isObject(event) || !Object.hasOwn(event, "type")
        || typeof event.type !== "string" || !/^[a-zA-Z][a-zA-Z0-9_.:-]{0,63}$/.test(event.type)
        || Reflect.ownKeys(event).some(key => key !== "type" && key !== "market")
        || (event.market !== undefined && event.market !== "spot" && event.market !== "futures")) throw invalid();
    let json;
    try {
      json = JSON.stringify(snapshot);
      if (typeof json !== "string" || Buffer.byteLength(json, "utf8") > MAX_SNAPSHOT_BYTES
          || JSON.parse(json).environment !== this.environment) throw invalid();
    } catch { throw invalid("Local trading snapshot could not be serialized."); }

    let transaction = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      transaction = true;
      const previous = this.load();
      const currentRevision = previous ? previous.revision : 0;
      if (currentRevision !== expectedRevision) {
        throw Object.assign(new Error("Local trading revision changed; reload the current state."), { code: "STORE_CONFLICT" });
      }
      const nextRevision = expectedRevision + 1;
      if (currentRevision === 0) {
        this.db.prepare("INSERT INTO snapshots (id, revision, snapshot_json) VALUES (1, ?, ?)").run(nextRevision, json);
      } else {
        const result = this.db.prepare("UPDATE snapshots SET revision = ?, snapshot_json = ? WHERE id = 1 AND revision = ?")
          .run(nextRevision, json, expectedRevision);
        if (result.changes !== 1) throw invalid();
      }
      // Only bounded operation metadata is stored, never command payloads or keys.
      this.db.prepare("INSERT INTO audit_events (revision, type, market, created_at) VALUES (?, ?, ?, ?)")
        .run(nextRevision, event.type, event.market === undefined ? null : event.market, new Date().toISOString());
      this.db.exec("COMMIT");
      return nextRevision;
    } catch (error) {
      if (transaction) {
        try { this.db.exec("ROLLBACK"); } catch { /* The connection remains unusable rather than resetting data. */ }
      }
      if (error.code === "STORE_CONFLICT") throw error;
      throw invalid("Local trading update could not be committed.");
    }
  }

  close() {
    if (!this.db) return;
    const db = this.db;
    this.db = null;
    try { db.close(); } catch { throw invalid("Local trading database could not be closed."); }
  }
}

module.exports = { Store };
