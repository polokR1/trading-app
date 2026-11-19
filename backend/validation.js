"use strict";

const PAPER_ENVIRONMENTS = Object.freeze(["paper", "paper-market"]);
const ENVIRONMENTS = Object.freeze([...PAPER_ENVIRONMENTS, "bybit-demo", "live"]);
const MARKETS = Object.freeze(["spot", "futures"]);
const DEFAULT_CONFIG = Object.freeze({
  strategy:"trend", risk:"low", size:1000, leverage:1,
  sessionLossPct:2, drawdownPct:5, volatilityPct:3, auto:false
});

function fail() {
  throw Object.assign(new Error("Nieprawidłowe dane lub nieobsługiwana konfiguracja."), {code:"VALIDATION_ERROR"});
}
function object(value, allowed, required = allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail();
  if (Reflect.ownKeys(value).some(key=>typeof key!=="string" || !allowed.includes(key)) ||
      required.some(key=>!Object.hasOwn(value,key))) fail();
}
function member(value, choices) { if (!choices.includes(value)) fail(); }
function number(value, min=-Number.MAX_VALUE, max=Number.MAX_VALUE) {
  if (typeof value!=="number" || !Number.isFinite(value) || value<min || value>max) fail();
}
function integer(value,min) { number(value,min,Number.MAX_SAFE_INTEGER); if(!Number.isSafeInteger(value)) fail(); }
function text(value,max=2048) { if(typeof value!=="string" || value.length>max) fail(); }
function config(value, partial=false) {
  object(value,Object.keys(DEFAULT_CONFIG),partial?[]:Object.keys(DEFAULT_CONFIG));
  if(partial && !Object.keys(value).length) fail();
  for(const [key,item] of Object.entries(value)) {
    if(key==="size") number(item,1,1e8);
    else if(key==="auto") { if(typeof item!=="boolean") fail(); }
    else member(item,{
      strategy:["trend","breakout"], risk:["low","medium","high"], leverage:[1,2,3,5],
      sessionLossPct:[1,2,3], drawdownPct:[3,5,10], volatilityPct:[1,2,3,5]
    }[key]);
  }
}
function assessment(value) {
  object(value,["allowed","reasons","equity","sessionLossPct","drawdownPct","volatilityPct"]);
  if(typeof value.allowed!=="boolean" || !Array.isArray(value.reasons)) fail();
  if(value.reasons.length>10) fail();
  value.reasons.forEach(reason=>text(reason));
  for(const key of ["equity","sessionLossPct","drawdownPct","volatilityPct"]) number(value[key]);
}
function position(value,market) {
  if(value===null) return;
  const fields=["side","size","multiplier","stop","take","entry","entryFee","reserved","qty","plannedLoss","assessment"];
  object(value,fields);
  member(value.side,market==="spot"?["long"]:["long","short"]);
  member(value.multiplier,market==="spot"?[1]:[1,2,3,5]);
  for(const key of ["size","stop","take","entry","reserved","qty"]) number(value[key],Number.MIN_VALUE);
  for(const key of ["entryFee","plannedLoss"]) number(value[key],0);
  assessment(value.assessment);
}
function account(value,market) {
  object(value,["cash","price","step","prices","position","trades","fees","realized","lastExit","peakEquity","haltReason"]);
  number(value.cash); number(value.price,Number.MIN_VALUE); integer(value.step,0);
  if(!Array.isArray(value.prices) || value.prices.length<1 || value.prices.length>80) fail();
  value.prices.forEach(price=>number(price,Number.MIN_VALUE));
  if(value.prices.at(-1)!==value.price) fail();
  position(value.position,market);
  if(!Array.isArray(value.trades) || value.trades.length>100000) fail();
  for(const trade of value.trades) {
    object(trade,["side","entry","exit","grossPnl","pnl","entryFee","exitFee","fees","funding","reason","step"]);
    member(trade.side,market==="spot"?["long"]:["long","short"]);
    for(const key of ["entry","exit"]) number(trade[key],Number.MIN_VALUE);
    for(const key of ["grossPnl","pnl","funding"]) number(trade[key]);
    for(const key of ["entryFee","exitFee","fees"]) number(trade[key],0);
    integer(trade.step,0); text(trade.reason);
  }
  number(value.fees,0); number(value.realized); integer(value.lastExit,-1);
  number(value.peakEquity,Number.MIN_VALUE); text(value.haltReason);
}
function marketQuote(value) {
  object(value, ["price", "bid", "ask", "time"]);
  for(const key of ["price", "bid", "ask"]) number(value[key], Number.MIN_VALUE, 1e7);
  integer(value.time, 1);
  if (value.bid > value.ask) fail();
}
function persisted(value,environment) {
  const marketPaper = environment === "paper-market";
  const fields = ["environment", "accounts", "configs", "halted"];
  if (marketPaper) fields.push("quotes");
  object(value, fields);
  if(value.environment!==environment) fail();
  if(typeof value.halted!=="boolean") fail();
  object(value.configs,MARKETS);
  MARKETS.forEach(market=>config(value.configs[market]));
  if(PAPER_ENVIRONMENTS.includes(environment)) {
    object(value.accounts,MARKETS);
    if (marketPaper) object(value.quotes, MARKETS);
    for (const market of MARKETS) {
      const data = value.accounts[market];
      if (marketPaper) {
        const quote = value.quotes[market];
        if (data === null && quote === null) continue;
        marketQuote(quote);
        if (!data || data.price !== quote.price) fail();
      }
      account(data, market);
    }
  } else if(value.accounts!==null) fail();
}
function command(value) {
  const fields={
    snapshot:["type","environment"], configure:["type","environment","market","patch"],
    open:["type","environment","market","side"], close:["type","environment","market"],
    step:["type","environment","market"],run:["type","environment","market","enabled"],
    kill:["type","environment"],arm:["type","environment"],refreshDemo:["type","environment"]
  };
  if(!value || !Object.hasOwn(fields,value.type)) fail();
  object(value,fields[value.type]);
  member(value.environment,ENVIRONMENTS);
  if(Object.hasOwn(value,"market")) member(value.market,MARKETS);
  if(value.type==="configure") config(value.patch,true);
  if(value.type==="open") member(value.side,["long","short"]);
  if(value.type==="run" && typeof value.enabled!=="boolean") fail();
}
module.exports={ENVIRONMENTS,PAPER_ENVIRONMENTS,MARKETS,DEFAULT_CONFIG,marketQuote,persisted,command};
