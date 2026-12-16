// Live weather (National Weather Service), the live map (METAR reports), this year so far (NOAA's
// daily records) and live air quality (AirNow), with every outside service faked (./fakes.js).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../index.js";
import { buildLive, metarCode } from "../nws.js";
import { parseGhcn, ghcnId } from "../noaa.js";
import { fakeGrid, fakeOutside, json200 } from "./fakes.js";

const PUBLIC = new URL("../../public/", import.meta.url);
const base = {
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

let cached, calls, waits, kv, env;
const ctx = { waitUntil: (p) => waits.push(p) };
const get = (path, e = env) => worker.fetch(new Request(`https://fairweather.megaden.cc${path}`), e, ctx);

beforeEach(() => {
  cached = new Map();
  calls = [];
  waits = [];
  kv = new Map();
  env = { ...base, CLIMATE: { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => kv.set(k, v) } };
  globalThis.caches = { default: { match: async (r) => cached.get(r.url)?.clone(), put: async (r, res) => cached.set(r.url, res) } };
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return fakeOutside(url);
  };
});

test("/api/now answers live weather from the National Weather Service, and caches it", async () => {
  const res = await get("/api/now?zip=98121");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.place.city, "Seattle");
  assert.equal(body.tz, "America/Los_Angeles");
  assert.equal(body.current.temp, 7.2, "from the station's latest report");
  assert.equal(body.current.code, 61, "light rain from the report's weather");
  assert.equal(body.current.cloud, 100);
  assert.equal(body.current.dir, 200);
  assert.equal(body.hours.time.length, 24);
  assert.match(body.hours.time[0], /^\d{4}-\d\d-\d\dT\d\d:00$/, "local times, like the page expects");
  assert.equal(body.days.date.length >= 6, true);
  assert.ok(body.days.hi[1] > 14 && body.days.hi[1] < 16, `high ${body.days.hi[1]}`);
  assert.ok(body.days.pop.includes(60), "the rainy day is in the week");
  assert.ok(body.days.code.includes(61), "and shows light rain");
  assert.ok(body.days.precip.some((p) => p > 0));
  assert.match(body.days.sunrise[1], /T0[78]:\d\d$/, "Seattle sunrise is around 7 to 8 AM");
  assert.equal(body.aqi, null, "no AirNow key, no live AQI");
  assert.equal(body.aqiSource, "no key");
  assert.ok(calls.every((u) => new URL(u).hostname === "api.weather.gov"));
  assert.ok(calls.some((u) => u.includes("/points/")));

  await Promise.all(waits);
  const before = calls.length;
  await get("/api/now?zip=98121");
  assert.equal(calls.length, before, "second request comes from the cache");
  // A new 10-minute slot: the grid point and station come from KV, so only grid + report are fetched.
  cached = new Map();
  await get("/api/now?zip=98121");
  assert.equal(calls.length - before, 2);
});

test("/api/now adds AirNow's current AQI when a key is set, and says when NWS is down", async () => {
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("airnowapi.org")) return json200([{ parameterName: "O3", nowcastAQI: 31 }, { parameterName: "PM2.5", nowcastAQI: 48 }]);
    return fakeOutside(url);
  };
  const keyed = { ...env, AIRNOW_KEY: "k" };
  const body = await (await get("/api/now?zip=98121", keyed)).json();
  assert.equal(body.aqi, 48, "the worst pollutant");
  assert.equal(body.aqiSource, "AirNow");
  assert.ok(calls.some((u) => u.includes("/aq/observation/current/ziplatlong/") && u.includes("API_KEY=k")));

  cached = new Map();
  kv = new Map();
  globalThis.fetch = async () => new Response("busy", { status: 503 });
  const res = await get("/api/now?zip=98121");
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /didn't respond/);
});

test("/api/today gives today's forecast at the zip's own date", async () => {
  const res = await get("/api/today?zip=77002");
  assert.equal(res.status, 200);
  const body = await res.json();
  const local = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
  assert.equal(body.date, local);
  assert.equal(typeof body.hi, "number");
  assert.equal(body.cloud, 20);
  assert.equal((await get("/api/today?zip=7700")).status, 400);
});

test("/api/recent lays this year from NOAA's daily records over the typical year", async () => {
  const res = await get("/api/recent?zip=98101");
  assert.equal(res.status, 200);
  const body = await res.json();
  const year = new Date().getUTCFullYear();
  assert.equal(body.year, year);
  const nceiCalls = calls.map((u) => new URL(u)).filter((u) => u.hostname === "www.ncei.noaa.gov");
  const ncei = nceiCalls.find((u) => u.searchParams.get("dataset") === "daily-summaries");
  const hourly = nceiCalls.find((u) => u.searchParams.get("dataset") === "global-hourly");
  assert.match(hourly.searchParams.get("stations"), /^\d{11}$/, "hourly reports from the nearest station only");
  assert.equal(ncei.searchParams.get("startDate"), `${year}-01-01`);
  assert.match(ncei.searchParams.get("stations"), /^USW000\d{5}(,USW000\d{5})*$/);
  assert.equal(body.through, new Date(Date.now() - 86400000).toISOString().slice(0, 10));
  assert.ok(body.days.score.length > 0 && body.days.hi.length > 0);
  assert.ok(body.days.dew.every((v) => Math.abs(v - 6) < 1), "dew point from the hourly reports (6 °C), not the typical year");
  assert.ok(body.days.cloud.length > 0 && body.days.cloud.every((v) => v >= 0 && v <= 100));
  assert.equal(body.precip.length, 12);
  assert.equal((await get("/api/recent?zip=9810")).status, 400);
});

test("/api/recent says so when NOAA's records don't answer", async () => {
  globalThis.fetch = async (url) => (String(url).includes("ncei") ? new Response("down", { status: 503 }) : fakeOutside(url));
  const res = await get("/api/recent?zip=98101");
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /NOAA/);
});

test("/api/live-map reads all cities' airport reports in one call, and keeps air quality between refreshes", async () => {
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("airnowapi.org/aq/data")) return json200([{ Latitude: 40.7, Longitude: -73.95, Parameter: "PM2.5", AQI: 42 }]);
    return fakeOutside(url);
  };
  let assetReads = 0;
  const e = { ...env, AIRNOW_KEY: "k", ASSETS: { fetch: (req) => { assetReads++; return base.ASSETS.fetch(req); } } };
  const res = await get("/api/live-map", e);
  assert.equal(res.status, 200);
  assert.equal(assetReads, 1, "one file for all the cities");
  const body = await res.json();
  assert.equal(body.points.length, 150);
  const ny = body.points[0];
  assert.equal(ny.city, "New York");
  assert.equal(typeof ny.temp, "number", "falls back to the second station when the first has no temperature");
  assert.equal(ny.cloud, 75);
  assert.equal(ny.aqi, 42);
  assert.equal(ny.icao, undefined);
  assert.equal(body.points[1].aqi, null, "no monitor near LA in the fake");
  assert.equal(calls.filter((u) => u.includes("aviationweather.gov")).length, 1);
  assert.equal(calls.filter((u) => u.includes("airnowapi")).length, 1);

  // Stale: refresh the weather, but air quality isn't due yet, so the old value stays.
  const stored = JSON.parse(kv.get("live-map:v2"));
  stored.time = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  kv.set("live-map:v2", JSON.stringify(stored));
  cached = new Map();
  const again = await (await get("/api/live-map", e)).json();
  assert.equal(calls.filter((u) => u.includes("airnowapi")).length, 1, "weather only");
  assert.equal(again.points[0].aqi, 42);
});

test("/api/live-map says so when there is no live weather to show", async () => {
  globalThis.fetch = async () => new Response("busy", { status: 429 });
  const res = await get("/api/live-map", { ...env, CLIMATE: undefined });
  assert.equal(res.status, 503);
});

test("weather words and codes", () => {
  assert.equal(metarCode("-RA BR", 100), 61);
  assert.equal(metarCode("+TSRA", 100), 95);
  assert.equal(metarCode("SN", 100), 73);
  assert.equal(metarCode("-SHSN", 100), 85);
  assert.equal(metarCode("FZRA", 100), 66);
  assert.equal(metarCode("BR", 10), 0);
  assert.equal(metarCode([], 50), 2);
  assert.equal(ghcnId("72793024233"), "USW00024233");
  assert.equal(ghcnId("72793099999"), null);
  const recs = parseGhcn('"STATION","DATE","AWND","PRCP","TMAX","TMIN"\n"USW00024233","2026-01-01","2.1","0.0",,"1.5"\n');
  assert.equal(recs.USW00024233["2026-01-01"].AWND, 2.1);
  assert.ok(Number.isNaN(recs.USW00024233["2026-01-01"].TMAX));
});

test("an old observation is ignored in favor of the forecast grid", () => {
  const grid = fakeGrid().properties;
  const obs = { timestamp: new Date(Date.now() - 5 * 3600000).toISOString(), temperature: { value: 30 } };
  const live = buildLive(grid, obs, { tz: "America/Chicago", lat: 41.9, lon: -87.6, elevation: 180 });
  assert.notEqual(live.current.temp, 30);
  assert.equal(live.hours.time.length, 24);
  assert.ok(live.days.uv.every((v) => v >= 0 && v < 4), "December UV in Chicago is low");
});
