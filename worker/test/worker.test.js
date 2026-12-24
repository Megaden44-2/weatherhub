// Runs the Worker's fetch handler with the outside services (National Weather Service, NOAA's
// data services, AirNow) and the edge cache faked out; static assets (including the NOAA files in
// public/data/noaa/) are read from disk.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../index.js";
import { DATA_VERSION, SCORE_VERSION } from "../climate.js";
import { EXTRAS_VERSION } from "../air.js";
import { SOURCES_VERSION } from "../sources.js";
import { CLIMATE_VERSION, climateUrl } from "../../public/score.js";
import { placeMeta } from "../placemeta.js";
import { fakeOutside } from "./fakes.js";

const PUBLIC = new URL("../../public/", import.meta.url);

const env = {
  ASSETS: {
    async fetch(req) {
      const path = new URL(req.url ?? req).pathname.slice(1);
      try {
        return new Response(await readFile(new URL(path, PUBLIC)));
      } catch {
        return new Response("not found", { status: 404 });
      }
    },
  },
};

let cached;
let upstreamCalls;
let waits;
const ctx = { waitUntil: (p) => waits.push(p) };

beforeEach(() => {
  cached = new Map();
  upstreamCalls = [];
  waits = [];
  globalThis.caches = {
    default: {
      match: async (req) => cached.get(req.url)?.clone(),
      put: async (req, res) => cached.set(req.url, res),
    },
  };
  globalThis.fetch = async (url) => {
    upstreamCalls.push(String(url));
    return fakeOutside(url);
  };
});

const get = (path) => worker.fetch(new Request(`https://fairweather.megaden.cc${path}`), env, ctx);

test("builds the averaged year for a real zip code from NOAA data, without calling Open-Meteo, and caches it", async () => {
  const res = await get("/api/climate?zip=98101");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.place.city, "Seattle");
  assert.equal(body.place.state, "WA");
  assert.equal(body.days.score.length, 365);
  assert.equal(body.months.length, 12);
  assert.deepEqual(body.years, [2016, 2025]);
  assert.equal(body.stations, undefined, "station picks stay server-side");
  assert.equal(upstreamCalls.length, 0, "no outside calls at all");
  const july = body.months[6];
  assert.ok(july.hi > 22 && july.hi < 28, `Seattle July highs are about 25 °C, got ${july.hi}`);
  assert.ok(body.counts.year.great > 100 && body.counts.year.great < 170, `great days ${body.counts.year.great}`);

  await Promise.all(waits);
  const again = await get("/api/climate?zip=98101");
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), body, "second lookup is served from the cache");
});

test("browsers keep a year for long only when they ask for its version, so a new score reaches them", async () => {
  assert.equal(CLIMATE_VERSION, `${SCORE_VERSION}.${DATA_VERSION}.${EXTRAS_VERSION}.${SOURCES_VERSION}`, "bump CLIMATE_VERSION in public/score.js");
  const kept = async (path) => (await get(path)).headers.get("Cache-Control");
  assert.equal(await kept(climateUrl("98101")), "public, max-age=2592000");
  assert.equal(await kept("/api/climate?zip=98101"), "public, max-age=3600");
  assert.equal(await kept("/api/climate?zip=98101&v=2.5.3"), "public, max-age=3600");
  for (const file of ["app.js", "map.js", "map-places.js"]) {
    assert.doesNotMatch(await readFile(new URL(file, PUBLIC), "utf8"), /fetch\([`"']\/api\/climate/, `${file} should use climateUrl()`);
  }
});

test("each zip keeps its own year in KV", async () => {
  const kv = new Map();
  const withKv = {
    ...env,
    CLIMATE: { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => kv.set(k, v) },
  };
  const first = await worker.fetch(new Request("https://fairweather.megaden.cc/api/climate?zip=98101"), withKv, ctx);
  assert.equal(first.status, 200);
  await Promise.all(waits);
  assert.deepEqual([...kv.keys()], [`v${SCORE_VERSION}.${DATA_VERSION}:2025:47.50,-122.25:98101`]);
  const stored = JSON.parse([...kv.values()][0]);
  assert.equal(stored.source, "noaa");
  assert.ok(stored.stations.length >= 1 && stored.stations.length <= 3);
  // 98104 is also downtown Seattle, in the same 0.25° cell, but built from its own position.
  const second = await worker.fetch(new Request("https://fairweather.megaden.cc/api/climate?zip=98104"), withKv, ctx);
  const body = await second.json();
  assert.equal(body.zip, "98104");
  assert.equal(body.place.city, "Seattle");
  assert.equal(kv.size, 2);
});

test("rain is scaled to the zip's NOAA normals, this year's too", async () => {
  const kv = new Map();
  const withKv = {
    ...env,
    CLIMATE: { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => kv.set(k, v) },
  };
  const [normals, wetDays] = JSON.parse(await readFile(new URL("data/precip/983.json", PUBLIC)))["98365"];
  const body = await (await worker.fetch(new Request("https://fairweather.megaden.cc/api/climate?zip=98365"), withKv, ctx)).json();
  assert.equal(body.precipFactors, undefined, "factors stay server-side");
  body.months.forEach((m, i) => assert.ok(Math.abs(m.precip - normals[i]) <= 0.02 * normals[i] + 0.5, `month ${i}: ${m.precip} vs ${normals[i]}`));
  const inches = body.year.precip / 25.4;
  assert.ok(inches > 28 && inches < 32, `Port Ludlow gets about 30 in a year, got ${inches}`);
  assert.equal(body.wetMm, undefined);
  // Wet days come from the station's real rain, with the cutoff matched to the gauges' 1 mm days.
  const len = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  body.months.forEach((m, i) => assert.ok(Math.abs(m.wet - (100 * wetDays[i]) / len[i]) < 6, `month ${i} wet ${m.wet}%`));

  await Promise.all(waits);
  const stored = JSON.parse([...kv.values()][0]);
  assert.equal(stored.precipFactors.length, 12, "the factors are kept for this year's rain");
  const recentBody = await (await worker.fetch(new Request("https://fairweather.megaden.cc/api/recent?zip=98365"), withKv, ctx)).json();
  if (new Date().getUTCMonth() > 0) {
    assert.ok(Math.abs(recentBody.precip[0] - 5 * 31 * stored.precipFactors[0]) < 1, "the fake station rains 5 mm a day, scaled like the typical year");
  }
});

test("rejects a malformed zip code", async () => {
  const res = await get("/api/climate?zip=98a01");
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /5-digit/);
});

test("says when a zip code doesn't exist", async () => {
  const res = await get("/api/climate?zip=00000");
  assert.equal(res.status, 404);
  assert.equal(upstreamCalls.length, 0);
});

test("says when a zip has no weather station nearby", async () => {
  const res = await get("/api/climate?zip=96910"); // Guam
  assert.equal(res.status, 404);
  assert.match((await res.json()).error, /no weather station/);
});

test("passes other paths to the static site", async () => {
  const res = await get("/index.html");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Fairweather/);
});

test("temperatures follow the zip's own NOAA normals, and snow is matched to nearby stations", async () => {
  const info = JSON.parse(await readFile(new URL("data/noaa/zips/802.json", PUBLIC)))["80202"];
  const body = await (await get("/api/climate?zip=80202")).json();
  assert.equal(body.place.elevation, info[0], "elevation from the build, no elevation API");
  assert.equal(upstreamCalls.length, 0);
  const z24 = info[5];
  body.months.forEach((m, i) => {
    assert.ok(Math.abs(m.hi - z24[i] / 10) < 0.8, `month ${i} high ${m.hi} vs nClimGrid ${z24[i] / 10}`);
    assert.ok(Math.abs(m.lo - z24[12 + i] / 10) < 0.8, `month ${i} low ${m.lo} vs nClimGrid ${z24[12 + i] / 10}`);
  });
  const snowInches = body.year.snow / 2.54;
  assert.ok(snowInches > 35 && snowInches < 70, `Denver gets about 50 in of snow, got ${snowInches}`);
});

test("/api/where answers the visitor's zip from Cloudflare's location, never cached", async () => {
  const ask = async (cf) => {
    const req = new Request("https://fairweather.megaden.cc/api/where");
    if (cf) Object.defineProperty(req, "cf", { value: cf });
    const res = await worker.fetch(req, env, ctx);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    return (await res.json()).zip;
  };
  assert.equal(await ask({ country: "US", postalCode: "98103", latitude: "47.67", longitude: "-122.33" }), "98103");
  // A PO box zip we don't have: nearest zip with the same first 3 digits.
  assert.equal(await ask({ country: "US", postalCode: "98111", latitude: "47.6109", longitude: "-122.3364" }), "98101");
  assert.equal(await ask({ country: "CA", postalCode: "M5V" }), null);
  assert.equal(await ask({ country: "US" }), null);
  assert.equal(await ask(null), null);
});

test("/api/where?lat=&lon= answers the zip nearest the device's own location", async () => {
  const ask = async (q) => {
    const res = await worker.fetch(new Request(`https://fairweather.megaden.cc/api/where?${q}`), env, ctx);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    return { status: res.status, zip: (await res.json()).zip };
  };
  // Ignores Cloudflare's IP guess when coordinates are given.
  assert.deepEqual(await ask("lat=47.674&lon=-122.335"), { status: 200, zip: "98103" });
  assert.match((await ask("lat=40.758&lon=-73.986")).zip, /^100\d\d$/);
  // Out at sea or abroad: nothing within 60 km.
  assert.deepEqual(await ask("lat=51.5&lon=-0.12"), { status: 200, zip: null });
  assert.equal((await ask("lat=abc&lon=1")).status, 400);
});

test("the old weather.megaden.cc address redirects to fairweather.megaden.cc, path and query intact", async () => {
  const res = await worker.fetch(new Request("https://weather.megaden.cc/weather/wa/seattle?x=1"), env, ctx);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("Location"), "https://fairweather.megaden.cc/weather/wa/seattle?x=1");
  const api = await worker.fetch(new Request("https://weather.megaden.cc/api/climate?zip=98101"), env, ctx);
  assert.equal(api.status, 301);
});

test("a shared place link names the place, and a live link opens and previews as live", () => {
  const denver = { zip: "80202", city: "Denver", state: "CO" };
  const year = placeMeta("https://fairweather.megaden.cc", denver, "year");
  assert.equal(year.url, "https://fairweather.megaden.cc/?zip=80202&view=year");
  assert.match(year.title, /^Denver, CO weather all year$/);
  const live = placeMeta("https://fairweather.megaden.cc", denver, "live");
  assert.equal(live.url, "https://fairweather.megaden.cc/?zip=80202&view=live");
  assert.match(live.title, /^Denver, CO weather right now$/);
  const bare = placeMeta("https://fairweather.megaden.cc", denver, null);
  assert.deepEqual([bare.url, bare.title], ["https://fairweather.megaden.cc/?zip=80202", "Denver, CO weather"]);
  const week = placeMeta("https://fairweather.megaden.cc", denver, "forecast");
  assert.equal(week.url, "https://fairweather.megaden.cc/?zip=80202&view=forecast");
  assert.match(week.title, /^Denver, CO 7-day forecast$/);
});
