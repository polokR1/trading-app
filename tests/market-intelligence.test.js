"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MarketIntelligence, INTELLIGENCE_SOURCES, HORIZONS, parseFeed, parseIcsTime, isIntelligenceUrl, fedCalendarUrl } = require("../backend/market-intelligence");

const T = Date.parse("2026-12-03T18:00:00Z"), M = 60_000, D = 24 * 60 * M;
const source = id => INTELLIGENCE_SOURCES.find(s => s.id === id);
const rss = (items = []) => `<?xml version="1.0"?><rss version="2.0"><channel>${items.map(({ title, url, time }) => `<item><title>${title}</title><link><![CDATA[${url}]]></link><pubDate><![CDATA[${new Date(time).toUTCString()}]]></pubDate></item>`).join("")}</channel></rss>`;
const fresh = { title: "FOMC &amp; Federal Reserve policy rate", url: "https://www.federalreserve.gov/news/1.htm", time: T - M };
const old = { title: "Historical release", url: "https://www.federalreserve.gov/news/2.htm", time: T - D };
const ics = body => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${body}\r\nEND:VCALENDAR`;
const scheduled = (uid, start, title) => `BEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART${start.startsWith(":") ? start : `;TZID=America/New_York:${start}`}\r\nSUMMARY:${title}\r\nEND:VEVENT`;
const panel = (time, title, day) => `<div class="panel-body"><div class="row"><div class="col-xs-2"><p>${time}</p></div><div class="col-xs-7"><p>${title}</p><p>Two day meeting 8 - 9</p></div><div class="col-xs-3"><p>${day}</p></div></div></div>`;
const fedHtml = `<html><head><title>Federal Reserve Board - Calendar: December 2026</title></head><body><h4>FOMC Meetings </h4>${panel("2:00 p.m.", "FOMC Meeting", "9")}${panel("2:30 p.m.", "<a href='/live'>FOMC Press Conference</a>", "9")}${panel("2:00 p.m.", "FOMC Minutes", "30")}<h4>Statistical Releases</h4>${panel("1:00 p.m.", "Unrelated release", "8")}</body></html>`;
const normalResponse = raw => new Response(raw, { status: 200 });
const bybitFixture = JSON.stringify({ retCode: 0, result: { list: [{ title: "BTC trading suspended", url: "https://announcements.bybit.com/en-US/article/example/", publishTime:T-M }] } });
const fixtureFetch = (url, opts) => {
  assert.equal(opts.method, "GET"); assert.equal(opts.credentials, "omit"); assert.equal(opts.redirect, "error");
  assert.equal(opts.body, undefined); assert.deepEqual(Object.keys(opts.headers).sort(), ["accept", "user-agent"]);
  assert.equal(isIntelligenceUrl(url), true);
  if (url === source("fed").url) return normalResponse(rss([fresh, old]));
  if (url === source("ecb").url) return normalResponse(rss());
  if (url === source("sec").url) return normalResponse(rss());
  if (url === source("bls").url) return new Response("Forbidden",{status:403});
  if (url === source("bybit").url) return normalResponse(bybitFixture);
  if (url === fedCalendarUrl(T)) return normalResponse(fedHtml);
  throw new Error("unexpected external URL");
};
function fixture(t, opts={}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "market-intelligence-"));
  let at = T, book, calls = 0;
  const options = { now:() => at, fetch:async (...args) => { calls++; return (opts.fetch ?? fixtureFetch)(...args); } };
  book = new MarketIntelligence(root, options);
  t.after(() => { book.close(); fs.rmSync(root,{recursive:true,force:true}); });
  return { get book(){return book;}, get calls(){return calls;}, setAt:v=>{at=v;}, reopen(){book.close();book=new MarketIntelligence(root,options);return book;} };
}
const only = (...ids) => Object.fromEntries(INTELLIGENCE_SOURCES.map(s=>[s.id,ids.includes(s.id)]));
const quote = price => new Map([["BTCUSDT", { bid:price-1, ask:price+1, turnover:10000, fundingRate:0.0001, openInterest:150, openInterestValue:8000,
  flow:{buyUsdt:1000,sellUsdt:400,deltaUsdt:600,imbalance:0.428571,trades:12} }]]);

test("RSS and Bybit public parsers retain safe titles/URLs and verified publication timestamps", () => {
  const events = parseFeed(source("fed"),rss([fresh, {title:"Attack",url:"https://other.invalid/foo",time:T}]),T);
  assert.equal(events.length,1);
  assert.equal(events[0].title,"FOMC & Federal Reserve policy rate");
  assert.equal(events[0].publishedAt,T-M);
  assert.equal(events[0].receivedAt,T);
  assert.equal(events[0].importance,"high");
  assert.equal(events[0].category,"Stopy procentowe");
  assert.throws(()=>parseFeed(source("fed"),"<html>forbidden</html>",T), {code:"VALIDATION_ERROR"});
  assert.throws(()=>parseFeed(source("fed"),`<!DOCTYPE rss [<!ENTITY a SYSTEM "file:///secret">]>${rss([fresh])}`,T), {code:"VALIDATION_ERROR"});
  const bybit = parseFeed(source("bybit"),bybitFixture,T);
  assert.deepEqual(bybit[0].assets,["BTCUSDT"]);
  assert.equal(bybit[0].category,"Komunikaty giełdy");
  assert.equal(bybit[0].official,true);
  assert.throws(()=>parseFeed(source("bybit"),JSON.stringify({retCode:10006,result:{list:[]}}),T),{code:"VALIDATION_ERROR"});
});

test("ICS timezone conversion handles winter, summer and rejects ambiguous/local dates", () => {
  assert.equal(parseIcsTime("20261204T083000","America/New_York"),Date.parse("2026-12-04T13:30:00Z"));
  assert.equal(parseIcsTime("20261204T083000","US-Eastern"),Date.parse("2026-12-04T13:30:00Z"));
  assert.equal(parseIcsTime("20260604T083000","US/Eastern"),Date.parse("2026-06-04T12:30:00Z"));
  assert.equal(parseIcsTime("20261101T013000","America/New_York"),null);
  assert.equal(parseIcsTime("20260308T023000","America/New_York"),null);
  assert.equal(parseIcsTime("20260230T083000Z"),null);
  assert.equal(parseIcsTime("20261204T083000"),null);
  const calendar = parseFeed(source("bls"),ics(scheduled("event-1","20261204T083000","Consumer Price Index")+"\r\n"+scheduled("all-day",":20261205","No time")),T);
  assert.equal(calendar.length,1);
  assert.equal(calendar[0].eventAt,Date.parse("2026-12-04T13:30:00Z"));
  assert.equal(calendar[0].publishedAt,null);
  assert.equal(calendar[0].category,"Inflacja");
  assert.equal(calendar[0].kind,"scheduled");
  const actualShape=ics("BEGIN:VEVENT\nSEQUENCE:1\nCLASS:PUBLIC\nUID:f65741ec-4080-474c-b2e3-1349fe430963\nDTSTART;TZID=US-Eastern:20261204T083000\nDURATION:PT0M\nSUMMARY:Employment Situation\nLOCATION:Washington\\, DC\nTRANSP:TRANSPARENT\nCATEGORIES:IMPORTANT, BLS\nEND:VEVENT");
  assert.equal(parseFeed(source("bls"),actualShape,T)[0].eventAt,Date.parse("2026-12-04T13:30:00Z"));
});

test("FED current-month calendar anchors FOMC titles to their release date columns", () => {
  const url=fedCalendarUrl(T), events=parseFeed(source("fed-calendar"),fedHtml,T,url);
  assert.equal(events.length,3);
  assert.equal(events.find(e=>e.title==="FOMC Meeting").eventAt,Date.parse("2026-12-09T19:00:00Z"));
  assert.equal(events.find(e=>e.title==="FOMC Press Conference").eventAt,Date.parse("2026-12-09T19:30:00Z"));
  assert.equal(events.find(e=>e.title==="FOMC Minutes").eventAt,Date.parse("2026-12-30T19:00:00Z"));
  assert.throws(()=>parseFeed(source("fed-calendar"),fedHtml,T,"https://www.federalreserve.gov/newsevents/2026-june.htm"),{code:"VALIDATION_ERROR"});
  assert.equal(isIntelligenceUrl(url),true);
  for(const u of [url+"?x=1",url+"#anything",url.replace("https:","http:"),url.replace("www.federalreserve.gov","www.federalreserve.gov.attacker.test"),"https://www.federalreserve.gov/newsevents/2026-invalid.htm","https://api.bybit.com/v5/order/create"]){assert.equal(isIntelligenceUrl(u),false);}
});

test("indexed news never claims its index time as publication time", () => {
  const article={title:"Bitcoin moves", url:"https://example.com/news", seendate:"20261203T175900Z"};
  const [event]=parseFeed(source("gdelt"),JSON.stringify({articles:[article]}),T);
  assert.equal(event.publishedAt,null); assert.equal(event.indexedAt,T-M);assert.equal(event.receivedAt,T);assert.equal(event.official,false);
  assert.equal(source("gdelt").defaultEnabled,false);
});

test("collector starts off, explicit refresh gets public sources, observes errors, and deduplicates on cadence",async t=>{
  const f=fixture(t);
  assert.equal(f.book.enabled,false);
  assert.equal(f.book.view().config.enabled,false);
  await f.book.refresh(); assert.equal(f.calls,0);
  const pending=f.book.refresh({manual:true});assert.equal(f.book.view().refreshing,true);
  const view=await pending;
  assert.equal(f.calls,6); assert.equal(view.refreshing,false);
  assert.equal(view.sources.find(s=>s.id==="bls").status,"error"); assert.match(view.sources.find(s=>s.id==="bls").detail,/403/);
  assert.equal(view.sources.find(s=>s.id==="gdelt").status,"disabled");
  assert.equal(view.sources.find(s=>s.id==="fed-calendar").status,"ok");
  assert.equal(view.summary.eventCount,6);
  const first=view.events.find(e=>e.title===fresh.title.replace("&amp;","&")); assert.equal(first.receivedAt,T);
  await f.book.refresh({manual:true}); assert.equal(f.calls,6);
  f.setAt(T+5*M); await f.book.refresh({manual:true}); assert.equal(f.calls,9);
  assert.equal(f.book.view().summary.eventCount,6); assert.equal(f.book.dataset().events.find(e=>e.id===first.id).receivedAt,T);
  assert.equal(f.reopen().view().summary.eventCount,6);
  const invalidPatches=[{enabled:"yes"},{symbols:[]},{symbols:["BTCUSDT","BTCUSDT"]},{symbols:["/private"]},{sources:{unknown:true}},{sources:{fed:1}},{secret:"x"}];
  for(const patch of invalidPatches)assert.throws(()=>f.book.configure(patch),{code:"VALIDATION_ERROR"});
});

test("news reactions require fresh received event, enabled observer and actual timely quotes; store metrics",async t=>{
  const f=fixture(t); f.book.configure({sources:only("fed"),symbols:["BTCUSDT"]});
  await f.book.refresh({manual:true});
  f.book.record("spot",quote(1000)); assert.equal(f.book.dataset().reactions.length,0);
  f.book.configure({enabled:true});
  f.book.record("spot",quote(1000));
  assert.equal(f.book.dataset().reactions.length,1);
  let row=f.book.dataset().reactions[0];
  assert.equal(row.baseline,1000); assert.equal(row.baselineAt,T); assert.equal(row.anchorAt,T);
  assert.equal(row.baselineMetrics.flow.deltaUsdt,600);assert.equal(row.baselineMetrics.openInterest,150);
  assert.deepEqual(row.returns.map(x=>x.minutes),HORIZONS);
  f.setAt(T+M); f.book.record("spot",quote(1100));
  f.setAt(T+6*M); f.book.record("spot",quote(1200)); // 5-minute window missed
  f.setAt(T+15*M); f.book.record("spot",quote(950));
  row=f.book.dataset().reactions[0]; assert.equal(row.returns[0].state,"measured"); assert.ok(Math.abs(row.returns[0].pct-10)<1e-9);
  assert.equal(row.returns[1].state,"missing");assert.equal(row.returns[1].pct,null);
  assert.equal(row.returns[2].state,"measured");assert.ok(Math.abs(row.returns[2].pct+5)<1e-9);
  assert.equal(row.returns[3].state,"pending");
  assert.equal(f.book.view().summary.measuredCount,2);
  f.reopen(); assert.equal(f.book.enabled,true);assert.equal(f.book.dataset().reactions[0].returns[0].state,"measured");
  f.book.configure({enabled:false}); f.setAt(T+30*M); f.book.record("spot",quote(2000));
  assert.equal(f.book.dataset().reactions[0].returns[3].state,"pending");
});

test("calendar observation needs a real pre-scheduled quote and uses latest pre-event baseline",async t=>{
  const eventAt=T+M;
  const f=fixture(t,{fetch:()=>normalResponse(ics(scheduled("one",":20261203T180100Z","Employment Situation")))});
  f.book.configure({enabled:true,sources:only("bls"),symbols:["BTCUSDT"]}); await f.book.refresh();
  f.book.record("futures",quote(1000),T);
  f.setAt(eventAt-20_000);f.book.record("futures",quote(1050));
  const row=f.book.dataset().reactions[0];assert.equal(row.baseline,1050);assert.equal(row.baselineAt,eventAt-20_000);assert.equal(row.anchorAt,eventAt);
  f.setAt(eventAt+M+20_000);f.book.record("futures",quote(1060));
  assert.equal(f.book.dataset().reactions[0].returns[0].state,"measured");
  // Spot never had a timely baseline; no retroactive fabricated observation.
  f.book.record("spot",quote(1060)); assert.equal(f.book.dataset().reactions.length,1);
});

test("stop and close abort in-flight adapters; failed feeds cannot fabricate success",async t=>{
  let signal;
  const f=fixture(t,{fetch:(_url,opts)=>{signal=opts.signal;return new Promise(()=>{});}});
  f.book.configure({sources:only("fed")});const pending=f.book.refresh({manual:true});
  await Promise.resolve(); assert.equal(signal.aborted,false);
  f.book.configure({enabled:false}); assert.equal(signal.aborted,true);
  const result=await pending; assert.equal(result.refreshing,false); assert.equal(result.sources.find(s=>s.id==="fed").status,"error");
  assert.equal(result.summary.eventCount,0);
});
