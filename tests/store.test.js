"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const engine = require("../engine.js");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "poloqp-store-test-"));
  const resources = [];
  t.after(() => {
    for (const resource of resources.reverse()) resource.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("poloqp-store-test-"));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    open(environment = "paper") {
      const { Store } = require("../backend/store.js");
      const store = new Store(root, environment);
      resources.push(store);
      return store;
    },
    inspect(environment = "paper") {
      fs.mkdirSync(path.join(root, environment), { recursive: true });
      const db = new DatabaseSync(path.join(root, environment, "state.sqlite"));
      resources.push({ close() { if (db.isOpen) db.close(); } });
      return db;
    }
  };
}

function snapshot(environment = "paper") {
  return {
    environment,
    accounts: environment === "paper" ? engine.createState() : null,
    configs: { spot: { size: 1000 }, futures: { size: 2000 } },
    halted: false
  };
}

test("a new store has no snapshot; committed positions and risk state survive reopening", t => {
  const f = fixture(t);
  const store = f.open();
  assert.equal(store.load(), null);
  const saved = snapshot();
  engine.open(saved.accounts.spot, "spot", "long", "low", 1000, 1);
  saved.accounts.futures.haltReason = "Risk halt";
  saved.halted = true;
  assert.equal(store.save(saved, 0, { type: "order.open", market: "spot" }), 1);
  store.close();
  const loaded = f.open().load();
  assert.deepEqual(loaded, { revision: 1, snapshot: saved });
  loaded.snapshot.accounts.spot.cash = 0;
  assert.ok(f.open().load().snapshot.accounts.spot.cash > 0);
});

test("Paper, Bybit Demo and Live persist independently without fictional exchange balances", t => {
  const f = fixture(t);
  for (const environment of ["paper", "bybit-demo", "live"]) {
    const value = snapshot(environment);
    value.configs.spot.size = environment === "paper" ? 100 : environment === "bybit-demo" ? 200 : 300;
    f.open(environment).save(value, 0, { type: "settings.update", market: "spot" });
  }
  assert.equal(f.open("paper").load().snapshot.configs.spot.size, 100);
  assert.equal(f.open("bybit-demo").load().snapshot.configs.spot.size, 200);
  assert.equal(f.open("live").load().snapshot.configs.spot.size, 300);
  assert.equal(f.open("bybit-demo").load().snapshot.accounts, null);
  assert.equal(f.open("live").load().snapshot.accounts, null);
});

test("invalid environment identifiers cannot select paths or create databases", t => {
  const f = fixture(t);
  for (const environment of ["../paper", "toString", "bybit-live", "PAPER", "", null]) {
    assert.throws(() => f.open(environment), { code: "STORE_INVALID" });
  }
  assert.deepEqual(fs.readdirSync(f.root), []);
});

test("stale revisions cannot overwrite a competing writer or append audit events", t => {
  const f = fixture(t);
  const first = f.open();
  const second = f.open();
  first.save(snapshot(), 0, { type: "initialize" });
  const next = snapshot();
  next.configs.spot.size = 400;
  assert.equal(first.save(next, 1, { type: "settings.update", market: "spot" }), 2);
  const stale = snapshot();
  stale.configs.spot.size = 900;
  assert.throws(() => second.save(stale, 1, { type: "settings.update" }), { code: "STORE_CONFLICT" });
  assert.equal(second.load().revision, 2);
  assert.equal(second.load().snapshot.configs.spot.size, 400);
  assert.equal(f.inspect().prepare("SELECT count(*) AS count FROM audit_events").get().count, 2);
});

test("an audit write failure rolls back the snapshot and revision in the same transaction", t => {
  const f = fixture(t);
  const store = f.open();
  store.save(snapshot(), 0, { type: "initialize" });
  const db = f.inspect();
  db.exec("CREATE TRIGGER reject_tick BEFORE INSERT ON audit_events WHEN NEW.type = 'tick' BEGIN SELECT RAISE(ABORT, 'induced failure'); END");
  const next = snapshot();
  next.accounts.spot.cash = 1234;
  assert.throws(() => store.save(next, 1, { type: "tick", market: "spot" }), { code: "STORE_INVALID" });
  assert.equal(store.load().revision, 1);
  assert.equal(store.load().snapshot.accounts.spot.cash, 10000);
  assert.equal(db.prepare("SELECT count(*) AS count FROM audit_events").get().count, 1);
  assert.equal(store.save(next, 1, { type: "manual.update" }), 2);
});

test("snapshot identity, expected revision and audit metadata are validated before saving", t => {
  const f = fixture(t);
  const store = f.open();
  const cases = [
    [snapshot("live"), 0, { type: "initialize" }],
    [snapshot(), -1, { type: "initialize" }],
    [snapshot(), NaN, { type: "initialize" }],
    [snapshot(), Number.MAX_SAFE_INTEGER, { type: "initialize" }],
    [snapshot(), 0, { type: "" }],
    [snapshot(), 0, { type: "x".repeat(65) }],
    [snapshot(), 0, { type: "initialize", market: "toString" }],
    [snapshot(), 0, { type: "initialize", apiKey: "never persist this" }]
  ];
  for (const args of cases) assert.throws(() => store.save(...args), { code: "STORE_INVALID" });
  assert.equal(store.load(), null);
  assert.equal(f.inspect().prepare("SELECT count(*) AS count FROM audit_events").get().count, 0);
});

test("an existing database with a different environment identity is rejected", t => {
  const f = fixture(t);
  const store = f.open();
  store.save(snapshot(), 0, { type: "initialize" });
  store.close();
  const db = f.inspect();
  db.exec("UPDATE metadata SET environment = 'live' WHERE id = 1");
  db.close();
  assert.throws(() => f.open(), { code: "STORE_INVALID" });
});

for (const version of [0, 2, 999]) {
  test("an existing database with unsupported schema version " + version + " is rejected", t => {
    const f = fixture(t);
    const store = f.open();
    store.save(snapshot(), 0, { type: "initialize" });
    store.close();
    const db = f.inspect();
    db.exec("PRAGMA user_version = " + version);
    db.close();
    assert.throws(() => f.open(), { code: "STORE_INVALID" });
  });
}

test("corrupt SQLite and unrelated existing databases are rejected without replacement", t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, "paper"));
  const target = path.join(f.root, "paper", "state.sqlite");
  const original = Buffer.from("this is not a SQLite database");
  fs.writeFileSync(target, original);
  assert.throws(() => f.open(), { code: "STORE_INVALID" });
  assert.deepEqual(fs.readFileSync(target), original);
  const db = f.inspect("live");
  db.exec("CREATE TABLE unrelated (value TEXT); PRAGMA user_version = 1");
  db.close();
  assert.throws(() => f.open("live"), { code: "STORE_INVALID" });
});

test("invalid persisted snapshot data is rejected instead of being reset", t => {
  const f = fixture(t);
  const store = f.open();
  store.save(snapshot(), 0, { type: "initialize" });
  const db = f.inspect();
  db.prepare("UPDATE snapshots SET snapshot_json = ? WHERE id = 1").run('{"environment":"live"}');
  assert.throws(() => store.load(), { code: "STORE_INVALID" });
  db.prepare("UPDATE snapshots SET snapshot_json = ? WHERE id = 1").run("{broken");
  assert.throws(() => store.load(), { code: "STORE_INVALID" });
});

test("matching column names without required schema constraints are rejected", t => {
  const f = fixture(t);
  const store = f.open();
  store.save(snapshot(), 0, { type: "initialize" });
  store.close();
  const db = f.inspect();
  db.exec(`
    ALTER TABLE snapshots RENAME TO previous_snapshots;
    CREATE TABLE snapshots (id INTEGER, revision INTEGER, snapshot_json TEXT);
    INSERT INTO snapshots SELECT * FROM previous_snapshots;
    DROP TABLE previous_snapshots;
  `);
  db.close();
  assert.throws(() => f.open(), { code: "STORE_INVALID" });
});
