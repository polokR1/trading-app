"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { isTrustedSender, localResourceAllowed, pageURL } = require("../desktop/security");
const { ServiceClient } = require("../desktop/service-client");

test("IPC accepts only the exact current main frame of the application window", () => {
  const mainFrame = { url: "file:///C:/app/desktop/index.html" };
  const contents = { mainFrame, isDestroyed: () => false };
  const url = mainFrame.url;
  assert.equal(isTrustedSender({ sender: contents, senderFrame: mainFrame }, contents, url), true);
  assert.equal(isTrustedSender({ sender: contents, senderFrame: { url } }, contents, url), false);
  assert.equal(isTrustedSender({ sender: { mainFrame }, senderFrame: mainFrame }, contents, url), false);
  assert.equal(isTrustedSender({ sender: contents, senderFrame: { ...mainFrame, url: url + "?other" } }, contents, url), false);
  mainFrame.url = "https://example.com/";
  assert.equal(isTrustedSender({ sender: contents, senderFrame: mainFrame }, contents, url), false);
});

test("resource allowlist rejects arbitrary local files, query strings and all network requests", () => {
  const allowed = new Set(["file:///C:/app/desktop/index.html", "file:///C:/app/style.css"]);
  assert.equal(localResourceAllowed("file:///C:/app/style.css", allowed), true);
  for (const url of ["https://example.com/", "file:///C:/secrets.txt", "file:///C:/app/style.css?x", "data:text/html,hi"]) {
    assert.equal(localResourceAllowed(url, allowed), false);
  }
});
test("desktop HTML scripts are permitted by the local resource allowlist", () => {
  const html = readFileSync(new URL(pageURL), "utf8");
  const scripts = [...html.matchAll(/<script[^>]+\bsrc="([^"]+)"/g)];
  assert.ok(scripts.length > 0);
  for (const [, source] of scripts) assert.equal(localResourceAllowed(new URL(source, pageURL).href), true, source);
});

class Child extends EventEmitter {
  constructor() { super(); this.sent = []; this.kills = 0; }
  postMessage(message) { this.sent.push(message); }
  kill() { this.kills++; this.emit("exit", 1); return true; }
}

test("an unresponsive engine fails closed without retrying a state changing command", async () => {
  const child = new Child();
  const client = new ServiceClient(child, { timeoutMs: 25 });
  child.emit("message", { kind: "ready" });
  const answer = await client.command({ type: "open", environment: "paper", market: "spot", side: "long" });
  assert.equal(answer.ok, false);
  assert.equal(answer.error.code, "SERVICE_UNAVAILABLE");
  assert.equal(client.status.state, "failed");
  assert.equal(child.kills, 1);
  assert.equal(child.sent.length, 1);
  assert.equal((await client.command({ type: "step", environment: "paper", market: "spot" })).ok, false);
  assert.equal(child.sent.length, 1);
});

test("engine replies are correlated to requests and worker exit blocks further commands", async () => {
  const child = new Child();
  const client = new ServiceClient(child, { timeoutMs: 100 });
  child.emit("message", { kind: "ready" });
  const first = client.command({ type: "snapshot", environment: "paper" });
  const second = client.command({ type: "snapshot", environment: "live" });
  child.emit("message", { kind: "reply", id: child.sent[1].id, response: { ok: true, snapshot: { environment: "live" } } });
  child.emit("message", { kind: "reply", id: child.sent[0].id, response: { ok: true, snapshot: { environment: "paper" } } });
  assert.equal((await first).snapshot.environment, "paper");
  assert.equal((await second).snapshot.environment, "live");
  child.emit("exit", 1);
  assert.equal(client.status.state, "failed");
  assert.equal((await client.command({ type: "snapshot", environment: "paper" })).ok, false);
});

test("explicit shutdown waits for worker acknowledgement and never restarts it", async () => {
  const child = new Child();
  const client = new ServiceClient(child, { timeoutMs: 100 });
  child.emit("message", { kind: "ready" });
  const stopping = client.stop();
  assert.equal(client.status.state, "stopping");
  assert.equal(child.sent[0].kind, "stop");
  child.emit("message", { kind: "stopped" });
  child.emit("exit", 0);
  await stopping;
  assert.equal(child.kills, 0);
  assert.equal((await client.command({ type: "snapshot", environment: "paper" })).ok, false);
});

test("shutdown waits for actual engine exit after an unresponsive worker is terminated", async () => {
  const child = new Child();
  child.kill = function () { this.kills++; return true; };
  const client = new ServiceClient(child, { timeoutMs: 20 });
  child.emit("message", { kind: "ready" });
  let completed = false;
  const stopping = client.stop().then(() => { completed = true; });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(child.kills, 1);
  assert.equal(completed, false);
  child.emit("exit", 0);
  await stopping;
  assert.equal(completed, true);
});
