"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { TradingService } = require("../backend/service");

function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), "poloqp-service-"));
  let service = new TradingService(root);
  t.after(() => { service.close(); rmSync(root, {recursive:true, force:true}); });
  return { root, get service() {return service;}, restart() {service.close(); service = new TradingService(root);} };
}
const command = (type, extra = {}) => ({ type, environment:"paper", market:"spot", ...extra });
const snapshot = service => service.dispatch({type:"snapshot",environment:"paper"});

test("activity snapshots separate stoppable trading from observation, account checks and other markets", t => {
  const { service } = setup(t);
  const activity = () => Object.fromEntries(service.dispatch({ type: "activitySnapshot" }).rows.map(row => [row.id, row]));
  const configureScalp = options => service.dispatch({ type: "scalpConfigure", options });
  const environment = "demo-trading";
  const market = "futures";
  service.dispatch({ type: "exchangeConfigure", market, environment, config: {
    orderLimit: 100, exposureLimit: 120, dailyLossLimit: 15, slippageBps: 10,
    stopLossPct: 2, trailActivationPct: 4, trailDistancePct: 1
  } });
  service.dispatch({ type: "exchangeRefresh", market, environment });
  service.dispatch({ type: "autoStart", environment: "paper-auto" });
  configureScalp({ enabled: true, observationOnly: true });
  let rows = activity();
  assert.equal(rows["paper-spot"].canStop, true);
  assert.equal(rows["paper-futures"].canStop, false);
  assert.equal(rows["paper-scalp"].active, true);
  assert.equal(rows["paper-scalp"].canStop, false);
  assert.equal(rows["demo-futures"].active, true);
  assert.equal(rows["demo-futures"].canStop, false);
  assert.equal(rows["demo-futures"].protecting, false);
  assert.equal(rows["live-futures"].active, false);
  assert.equal(rows["demo-manual"].group, "demo");

  configureScalp({ enabled: false });
  configureScalp({ enabled: true });
  service.dispatch({ type: "scalpDemoStart", market, horizonMinutes: 1, confirmed: true });
  rows = activity();
  assert.equal(rows["paper-scalp"].group, "paper");
  assert.equal(rows["paper-scalp"].canStop, true);
  assert.equal(rows["demo-futures"].scalping, true);
  assert.equal(rows["demo-futures"].canStop, true);

  service.dispatch({ type: "exchangeStop", market, environment });
  service.dispatch({ type: "autoStop", environment: "paper-auto" });
  rows = activity();
  assert.equal(rows["demo-futures"].canStop, false);
  assert.equal(rows["paper-spot"].canStop, false);
  assert.equal(rows["paper-scalp"].canStop, true);

  const book = service.exchangeTrading.books.get(environment + market);
  book.protecting = true;
  book.transition("waiting", "quote-stale");
  rows = activity();
  assert.equal(rows["demo-futures"].canStop, false);
  assert.equal(rows["demo-futures"].protecting, true);
  assert.equal(rows["demo-futures"].closing, false);
  assert.equal(rows["live-futures"].protecting, false);
  book.closeRequested = true;
  assert.equal(activity()["demo-futures"].closing, true);
});

test("resting manual Demo Spot orders still reserve the book after restart, while Futures can start independently", async t => {
  const f = setup(t);
  const manager = f.service.demoOrders;
  const time = Date.now();
  manager.save([{ account: "123", linkId: "poloqp-" + "0".repeat(28), orderId: "manual-id", side: "Buy",
    qty: "0.001", price: "50000", status: "New", filledQty: "0", avgPrice: null,
    createdAt: time, exchangeUpdatedAt: time, cancelRequestedAt: null }], "demo-reconcile");
  f.restart();
  const environment = "demo-trading";
  const config = { orderLimit: 100, exposureLimit: 120, dailyLossLimit: 15, slippageBps: 10, stopLossPct: 2,
    trailActivationPct: 4, trailDistancePct: 1 };
  for (const market of ["spot", "futures"]) f.service.dispatch({ type: "exchangeConfigure", market, environment, config });
  assert.throws(() => f.service.dispatch({ type: "exchangeStart", environment, market: "spot", confirmed: true }), { code: "QUOTE_WAIT" });
  assert.throws(() => f.service.dispatch({ type: "scalpDemoStart", market: "spot", horizonMinutes: 1, confirmed: true }), { code: "QUOTE_WAIT" });
  assert.throws(() => f.service.dispatch({ type: "exchangeConnection", environment, action: "remove" }), { code: "QUOTE_WAIT" });
  assert.equal(f.service.dispatch({ type: "scalpDemoStart", market: "futures", horizonMinutes: 1, confirmed: true }).running, true);
});

test("editing the shared Demo key and sending a manual ticket cannot overlap in either direction", async t => {
  const { service } = setup(t);
  const environment = "demo-trading";
  const keyDialog = Promise.withResolvers();
  const editing = service.exchangeTrading.changeConnection(environment, "save", () => keyDialog.promise);
  try {
    assert.throws(() => service.dispatch({ type: "demoPlaceOrder", order: { side: "Buy", qty: "0.001", price: "50000" } }),
      { code: "QUOTE_WAIT" });
  } finally { keyDialog.resolve(); await editing; }
  const sending = Promise.withResolvers();
  service.demoOrders.operation.start(0, 0, () => sending.promise);
  try {
    assert.throws(() => service.dispatch({ type: "exchangeConnection", environment, action: "save" }), { code: "QUOTE_WAIT" });
  } finally { sending.resolve(); }
});

test("open positions, configuration, fees and history survive restart with automation paused", t => {
  const f = setup(t);
  f.service.dispatch(command("configure", {patch:{strategy:"breakout",auto:true,size:500}}));
  f.service.dispatch(command("open", {side:"long"}));
  f.service.dispatch(command("run", {enabled:true}));
  const before = snapshot(f.service);
  assert.equal(before.accounts.spot.cash, 9499.5);
  assert.equal(before.accounts.spot.fees, 0.5);
  assert.equal(before.accounts.futures.cash, 10000);
  f.restart();
  const restored = snapshot(f.service);
  assert.deepEqual(restored.accounts, before.accounts);
  assert.equal(restored.configs.spot.strategy,"breakout");
  assert.equal(restored.configs.spot.auto,true);
  assert.deepEqual(restored.running,{spot:false,futures:false});
  f.service.dispatch(command("close"));
  f.restart();
  assert.equal(snapshot(f.service).accounts.spot.realized, -1);
  assert.equal(snapshot(f.service).accounts.spot.trades.length, 1);
});

test("Bybit Demo and Live have independent configurations and no executable accounts", t => {
  const {service} = setup(t);
  service.dispatch(command("configure", {environment:"bybit-demo",patch:{risk:"medium",size:123}}));
  service.dispatch(command("configure", {environment:"live",patch:{size:456}}));
  const demo = service.dispatch({type:"snapshot",environment:"bybit-demo"});
  const live = service.dispatch({type:"snapshot",environment:"live"});
  assert.equal(demo.accounts,null);
  assert.equal(live.accounts,null);
  assert.equal(demo.capabilities.canTrade,false);
  assert.equal(demo.configs.spot.size,123);
  assert.equal(demo.configs.futures.size,1000);
  assert.equal(live.configs.spot.size,456);
  assert.equal(snapshot(service).configs.spot.size,1000);
  for (const environment of ["bybit-demo","live"]) {
    for (const [type,extra] of [["open",{side:"long"}],["close",{}],["step",{}],["run",{enabled:true}]]) {
      assert.throws(() => service.dispatch(command(type,{environment,...extra})), {code:"ENVIRONMENT_BLOCKED"});
    }
    for (const type of ["arm","kill"]) {
      assert.throws(()=>service.dispatch({type,environment}),{code:"ENVIRONMENT_BLOCKED"});
    }
  }
  assert.equal(service.dispatch({type:"snapshot",environment:"bybit-demo"}).revision,demo.revision);
});

test("automatic Paper commands cannot route to other accounts and emergency halt persists", t => {
  const f = setup(t);
  const auto = (type, fields = {}) => ({ type, environment: "paper-auto", ...fields });
  assert.throws(() => f.service.dispatch(auto("autoConfigure", { risk: "high", secret: "invalid field" })), { code: "VALIDATION_ERROR" });
  assert.throws(() => f.service.dispatch(auto("autoStart", { environment: "live" })), { code: "VALIDATION_ERROR" });
  assert.throws(() => f.service.dispatch(command("open", { environment: "paper-auto", side: "long" })), { code: "VALIDATION_ERROR" });
  f.service.dispatch(auto("autoConfigure", { risk: "high" }));
  assert.equal(f.service.dispatch(auto("autoStart")).running, true);
  f.service.dispatch({ type: "kill", environment: "paper" });
  assert.equal(f.service.dispatch(auto("autoSnapshot")).running, false);
  f.restart();
  const halted = f.service.dispatch(auto("autoSnapshot"));
  assert.equal(halted.status, "halted");
  assert.equal(halted.risk, "high");
  assert.equal(halted.cash, 10_000);
  assert.equal(f.service.dispatch(auto("autoStart")).running, true);
  assert.equal(snapshot(f.service).halted, true);
});

test("risk halt survives restart and still permits stop-loss exits without new entries", t => {
  const f=setup(t);
  f.service.dispatch(command("configure", {market:"futures",patch:{risk:"high",size:100000,leverage:5,sessionLossPct:1}}));
  f.service.dispatch(command("open", {market:"futures",side:"short"}));
  for(let i=0;i<8 && snapshot(f.service).accounts.futures.position;i++) {
    f.service.dispatch(command("step",{market:"futures"}));
  }
  const before=snapshot(f.service);
  assert.equal(before.accounts.futures.position,null);
  assert.equal(before.accounts.futures.trades[0].reason,"Stop loss");
  assert.ok(before.accounts.futures.realized < -100);
  assert.ok(before.accounts.futures.haltReason);
  f.restart();
  assert.equal(snapshot(f.service).accounts.futures.haltReason,before.accounts.futures.haltReason);
  assert.throws(()=>f.service.dispatch(command("open",{market:"futures",side:"long"})),{code:"ORDER_REJECTED"});
  // A separate emergency arm must never clear an account's risk latch.
  f.service.dispatch({type:"arm",environment:"paper"});
  assert.equal(snapshot(f.service).accounts.futures.haltReason,before.accounts.futures.haltReason);
});

test("fees crossing the loss limit on automatic entry latch the halt through recovery and restart", t => {
  const f=setup(t);
  for(let i=0;i<49;i++) f.service.dispatch(command("step"));
  // Each flat round trip costs 2 USDT: 49 trips leave 9902 USDT.
  for(let i=0;i<49;i++) {
    f.service.dispatch(command("open",{side:"long"}));
    f.service.dispatch(command("close"));
  }
  assert.equal(snapshot(f.service).accounts.spot.cash,9902);
  f.service.dispatch(command("configure",{patch:{auto:true,sessionLossPct:1}}));
  f.service.dispatch(command("step")); // Cooldown after manual exit.
  f.service.dispatch(command("step")); // Strategy enters; two fees bring equity to 9900.
  const breached=snapshot(f.service);
  assert.equal(breached.figures.spot.equity,9900);
  assert.equal(breached.risks.spot.allowed,false);
  assert.ok(breached.accounts.spot.haltReason);
  f.service.dispatch(command("step")); // Price recovery must not clear the latch.
  const recovered=snapshot(f.service);
  assert.ok(recovered.figures.spot.equity>9900);
  assert.equal(recovered.risks.spot.allowed,false);
  assert.equal(recovered.accounts.spot.haltReason,breached.accounts.spot.haltReason);
  f.restart();
  assert.equal(snapshot(f.service).accounts.spot.haltReason,breached.accounts.spot.haltReason);
  assert.equal(snapshot(f.service).risks.spot.allowed,false);
});

test("malformed or secret-bearing IPC cannot bypass risk or alter state", t => {
  const {service} = setup(t);
  const initial = snapshot(service);
  const invalid = [
    command("open", {side:"short"}),
    command("configure", {patch:{sessionLossPct:NaN}}),
    command("configure", {patch:{size:Infinity}}),
    command("configure", {patch:{size:"500"}}),
    command("configure", {patch:{leverage:100}}),
    command("configure", {patch:{apiKey:"do-not-store"}}),
    command("open", {side:"long",apiSecret:"do-not-store"}),
    command("step", {price:70000}),
    command("open", {side:"long",market:"__proto__"}),
    command("open", {side:"long",environment:"constructor"}),
    command("configure", {patch:JSON.parse('{"__proto__":{"auto":true}}')}),
    {type:"snapshot",environment:"paper",endpoint:"https://api.bybit.com"},
    null
  ];
  for (const payload of invalid) assert.throws(()=>service.dispatch(payload));
  assert.deepEqual(snapshot(service),initial);
});

test("background ticks use saved settings per market without any renderer", t => {
  const {service} = setup(t);
  service.dispatch(command("configure",{patch:{auto:true}}));
  service.dispatch(command("run",{enabled:true}));
  for(let i=0;i<15;i++) service.tick();
  const s = snapshot(service);
  assert.equal(s.accounts.spot.step,15);
  assert.equal(s.accounts.futures.step,0);
  assert.ok(s.accounts.spot.position || s.accounts.spot.trades.length > 0);
  assert.ok(s.revision >= 16);
});

test("emergency stop is durable, prevents new positions, preserves manual closing", t => {
  const f=setup(t);
  f.service.dispatch(command("open",{side:"long"}));
  f.service.dispatch(command("run",{enabled:true}));
  f.service.dispatch({type:"kill",environment:"paper"});
  assert.equal(snapshot(f.service).halted,true);
  assert.throws(()=>f.service.dispatch(command("run",{enabled:true})),{code:"HALTED"});
  assert.throws(()=>f.service.dispatch(command("open",{market:"futures",side:"long"})),{code:"HALTED"});
  f.service.tick();
  assert.equal(snapshot(f.service).accounts.spot.step,0);
  f.restart();
  assert.equal(snapshot(f.service).halted,true);
  f.service.dispatch(command("close"));
  assert.equal(snapshot(f.service).accounts.spot.position,null);
  f.service.dispatch({type:"arm",environment:"paper"});
  assert.deepEqual(snapshot(f.service).running,{spot:false,futures:false});
  f.service.dispatch(command("open",{side:"long"}));
  assert.ok(snapshot(f.service).accounts.spot.position);
});

test("storage error publishes no uncommitted trade and stops all further mutations", t => {
  const {service,root}=setup(t);
  service.dispatch(command("run",{enabled:true}));
  const before=snapshot(service);
  const {DatabaseSync}=require("node:sqlite");
  const db=new DatabaseSync(path.join(root,"paper","state.sqlite"));
  db.exec("CREATE TRIGGER fail_snapshot BEFORE UPDATE ON snapshots BEGIN SELECT RAISE(ABORT, 'failure'); END");
  try {
    assert.throws(()=>service.dispatch(command("open",{side:"long"})),err=>err.fatal===true);
    const after=snapshot(service);
    assert.deepEqual(after.accounts,before.accounts);
    assert.equal(after.revision,before.revision);
    assert.deepEqual(after.running,{spot:false,futures:false});
    assert.equal(after.capabilities.canTrade,false);
    assert.throws(()=>service.dispatch(command("step")),err=>err.fatal===true);
  } finally { db.close(); }
});

test("unsupported persisted account shape fails closed on startup", t => {
  const f=setup(t);
  f.service.close();
  const {DatabaseSync}=require("node:sqlite");
  const db=new DatabaseSync(path.join(f.root,"paper","state.sqlite"));
  const row=db.prepare("SELECT snapshot_json FROM snapshots").get();
  const state=JSON.parse(row.snapshot_json);
  state.configs.spot.size="broken";
  db.prepare("UPDATE snapshots SET snapshot_json=?").run(JSON.stringify(state));
  db.close();
  assert.throws(()=>new TradingService(f.root),{code:"VALIDATION_ERROR"});
});
