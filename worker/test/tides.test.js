import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { curveOf, nearestTide, tidesFor } from "../tides.js";

const { tideAt, tideCard, tideFacts } = await import("../../public/tides.js");
const stations = JSON.parse(await readFile(new URL("../../public/data/tides.json", import.meta.url), "utf8"));
const T = (time, m, high) => ({ time, m, high });
const seattle = {
  station: { id: "9447130", name: "Seattle", km: 0.9 },
  times: [T("2026-12-24T05:58", 3.872, true), T("2026-12-24T11:00", 2.601, false), T("2026-12-24T15:34", 3.588, true), T("2026-12-24T22:58", -1.197, false), T("2026-12-25T06:40", 3.93, true)],
  curve: null,
};

test("the nearest station within 10 miles, and none inland", () => {
  assert.equal(nearestTide(stations, 47.6114, -122.3305)[0], "9447130", "Seattle");
  assert.equal(nearestTide(stations, 39.75, -104.99), null, "Denver");
  assert.equal(nearestTide(stations, 41.88, -87.62), null, "Chicago: the lakes have no tides");
  assert.equal(nearestTide(stations, 34.0614, -118.2385), null, "downtown Los Angeles is 15 miles away");
});

test("the water sits on its highs and lows and between them otherwise", () => {
  const at = (iso) => Date.parse(`${iso}:00Z`);
  assert.equal(tideAt(seattle, at("2026-12-24T11:00")), 2.601);
  assert.ok(Math.abs(tideAt(seattle, at("2026-12-24T08:29")) - (3.872 + 2.601) / 2) < 0.001, "halfway");
  assert.equal(tideAt(seattle, at("2026-12-24T05:00")), null, "before the first one");
  const curve = { from: "2026-12-24T08:00", step: 30, m: [3, 4, null] };
  assert.equal(tideAt({ ...seattle, curve }, at("2026-12-24T08:15")), 3.5, "NOAA's own curve wins");
  assert.notEqual(tideAt({ ...seattle, curve }, at("2026-12-24T08:45")), null, "a gap in it falls back");
});

test("the card names the next tide in the page's units, and is left out without tides", () => {
  const card = (t, o) => tideCard(t, { time: "2026-12-24T07:53", us: true, esc: String, ...o });
  assert.match(card(seattle), /Falling[\s\S]*11:00 AM<\/b><span>Low tide, in 3h 7m/);
  assert.match(card(seattle), /High 11\.8 ft/);
  assert.match(card(seattle, { us: false }), /Low -1\.2 m/);
  assert.equal(card(null), "");
  assert.equal(card(seattle, { time: undefined }), "");
  assert.equal(card(seattle, { time: "2026-12-26T00:00" }), "", "past the last one");
});

test("now is the clock where the place is, not the airport's last report", async () => {
  const { localNow } = await import("../../public/live.js");
  const at = Date.parse("2026-12-25T05:07:30Z");
  assert.equal(localNow("America/Los_Angeles", at), "2026-12-24T21:07");
  assert.equal(localNow("America/New_York", at), "2026-12-25T00:07", "midnight is 00, not 24");
});

test("a day lists its own highs and lows", () => {
  const [high, low] = tideFacts(seattle, "2026-12-24", true);
  assert.equal(high[0], "High tide");
  assert.match(high[1], /^5:58 AM.*<br>3:34 PM/);
  assert.match(low[1], /^11:00 AM.*<br>10:58 PM/);
  assert.deepEqual(tideFacts(null, "2026-12-24", true), []);
});

test("the curve keeps its times when the clocks change", () => {
  const p = (time, m) => ({ time, m });
  const spring = curveOf([p("2027-03-14T01:30", 1), p("2027-03-14T03:00", 2)]);
  assert.deepEqual(spring.m, [1, null, null, 2]);
  const fall = curveOf([p("2026-11-01T01:00", 1), p("2026-11-01T01:30", 2), p("2026-11-01T01:00", 3), p("2026-11-01T01:30", 4), p("2026-11-01T02:00", 5)]);
  assert.deepEqual(fall.m, [3, 4, 5]);
});

test("NOAA not answering means no tides, not an error", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async () => new Response("busy", { status: 503 }));
  const env = { ASSETS: { fetch: async () => Response.json(stations) } };
  assert.equal(await tidesFor(47.6114, -122.3305, env), null);
});
