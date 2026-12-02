"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { parseNewsArchive, selectStrategy, STRATEGIES } = require("../scripts/paper-strategy-selection");
const { buildArchive } = require("../scripts/paper-news-archive");

const from = "2026-09-01T00:00:00Z";
const to = "2026-10-01T00:00:00Z";

test("archived news becomes usable only once available and expires at the end of the pause", () => {
  const event = { knownAt: "2026-09-04T14:00:01Z", startsAt: "2026-09-04T13:30:00Z",
    endsAt: "2026-09-04T15:00:00Z", source: "https://example.com/archive" };
  const archive = { coverageFrom: from, coverageTo: to, events: [event] };
  const { newsAt } = parseNewsArchive(archive, Date.parse(from), Date.parse(to));
  assert.equal(newsAt(Date.parse(event.startsAt)), false);
  assert.equal(newsAt(Date.parse(event.knownAt)), true);
  assert.equal(newsAt(Date.parse(event.endsAt) - 1), true);
  assert.equal(newsAt(Date.parse(event.endsAt)), false);
  assert.throws(() => parseNewsArchive(archive, Date.parse(from) - 1, Date.parse(to)), /obejmować/);
  assert.throws(() => parseNewsArchive({ ...archive, events: [{ ...event, startsAt: "2026-09-31T14:00:00Z" }] },
    Date.parse(from), Date.parse(to)), /Nieprawidłowa data/);
});

function trial(name, overrides = {}) {
  const results = Object.fromEntries(STRATEGIES.flatMap(({ id }, index) => [6, 16].map(spread => {
    const key = id + "-" + spread;
    return [key, { returnPct: 2 - index / 4, maxDrawdownPct: 0.6, closed: 20, haltAt: null, ...overrides[key] }];
  })));
  return { name, results };
}

test("the leader must qualify under both spreads and confirm in the later window", () => {
  const reference = [trial("reference-1"), trial("reference-2", { "baseline-16": { closed: 9 } })];
  const passed = selectStrategy(reference, trial("confirmation"));
  assert.equal(passed.selected.id, "trend");
  assert.equal(passed.ranking.find(item => item.id === "baseline").passed, false);
  const failed = selectStrategy(reference, trial("confirmation", { "trend-16": { returnPct: -1 } }));
  assert.equal(failed.selected, null);
  assert.equal(failed.reason, "failed-confirmation");
  assert.equal(failed.confirmation.id, "trend");
});

test("a variant incorporating news can qualify using reference performance", () => {
  const reference = [trial("reference-1", { "breakout-news-6": { returnPct: 3 }, "breakout-news-16": { returnPct: 2.5 } }),
    trial("reference-2", { "breakout-news-6": { returnPct: 2.8 }, "breakout-news-16": { returnPct: 2.6 } })];
  assert.equal(selectStrategy(reference, trial("confirmation")).selected.id, "breakout-news");
});

test("the archive records delayed availability and keeps only supported publishers", async () => {
  const calls = [];
  const archive = await buildArchive(Date.parse(from), Date.parse(from) + 86_400_000, {
    now: () => Date.parse(to),
    pause: async () => {},
    fetch: async url => {
      calls.push(url);
      return Response.json({ articles: [
        { url: "https://www.reuters.com/market/a?track=true", seendate: "20260901T121500Z" },
        { url: "http://www.reuters.com/market/a#title", seendate: "20260901T123000Z" },
        { url: "https://bbc.com.example.org/news", seendate: "20260901T121500Z" }
      ] });
    }
  });
  assert.equal(calls[0].searchParams.get("startdatetime"), "20260831235959");
  assert.deepEqual(archive.events, [{ source: "https://www.reuters.com/market/a",
    knownAt: "2026-09-01T12:30:00Z", startsAt: "2026-09-01T12:30:00Z", endsAt: "2026-09-01T13:30:00Z" }]);
});
