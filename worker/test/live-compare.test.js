import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The browser modules import each other with ?v=, which Node resolves too.
const { momentOf, sharedDays, sharedHours } = await import("../../public/live-compare.js");

const place = (tz, time, date) => ({ tz, hours: { time }, days: { date } });

test("local times become the same moment in every zone", () => {
  const utc = Date.UTC(2026, 11, 22, 2);
  assert.equal(momentOf("2026-12-21T20:00", "America/Chicago"), utc);
  assert.equal(momentOf("2026-12-21T21:00", "America/New_York"), utc);
  assert.equal(momentOf("2026-12-21T16:00", "Pacific/Honolulu"), utc);
});

test("summer time counts, including just after the clocks change", () => {
  assert.equal(momentOf("2026-07-01T12:00", "America/Denver"), Date.UTC(2026, 6, 1, 18));
  assert.equal(momentOf("2026-03-08T03:00", "America/New_York"), Date.UTC(2026, 2, 8, 7));
  assert.equal(momentOf("2026-03-08T01:00", "America/New_York"), Date.UTC(2026, 2, 8, 6));
});

test("hours line up by moment, even when one answer is an hour older", () => {
  const ny = place("America/New_York", ["2026-12-21T21:00", "2026-12-21T22:00", "2026-12-21T23:00"], []);
  const la = place("America/Los_Angeles", ["2026-12-21T19:00", "2026-12-21T20:00", "2026-12-21T21:00"], []);
  assert.deepEqual(sharedHours(ny, la), [{ a: 1, b: 0 }, { a: 2, b: 1 }]);
});

test("days line up by date when one place's forecast starts tomorrow", () => {
  const a = place("America/New_York", [], ["2026-12-22", "2026-12-23", "2026-12-24"]);
  const b = place("Pacific/Honolulu", [], ["2026-12-21", "2026-12-22", "2026-12-23"]);
  assert.deepEqual(sharedDays(a, b), [{ date: "2026-12-22", a: 0, b: 1 }, { date: "2026-12-23", a: 1, b: 2 }]);
});

test("app.js and live-compare.js load the same copy of live.js", async () => {
  const src = (f) => readFile(new URL(`../../public/${f}`, import.meta.url), "utf8");
  const version = (s) => s.match(/\.\/live\.js\?v=(\d+)/)[1];
  assert.equal(version(await src("app.js")), version(await src("live-compare.js")));
});
