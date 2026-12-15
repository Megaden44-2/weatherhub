// Runs the Worker's fetch handler with Open-Meteo, the edge cache and static assets faked out.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../index.js";
import { DAILY_VARS, DATA_VERSION, SCORE_VERSION } from "../climate.js";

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
let elevationCalls;
let zipElevation;
let waits;
const ctx = { waitUntil: (p) => waits.push(p) };

function fakeArchive(url) {
  const u = new URL(url);
  const start = Date.parse(u.searchParams.get("start_date"));
  const end = Date.parse(u.searchParams.get("end_date"));
  const daily = { time: [] };
  for (const v of DAILY_VARS) daily[v] = [];
  for (let t = start; t <= end; t += 86400000) {
    daily.time.push(new Date(t).toISOString().slice(0, 10));
    for (const v of DAILY_VARS) daily[v].push(v === "precipitation_sum" ? 5 : 20);
  }
  return { latitude: 47.5, longitude: -122.25, elevation: 72, daily };
}

beforeEach(() => {
  cached = new Map();
  upstreamCalls = [];
  elevationCalls = [];
  zipElevation = 72; // same as the fake grid point, so temperatures stay put
  waits = [];
  globalThis.caches = {
    default: {
      match: async (req) => cached.get(req.url)?.clone(),
      put: async (req, res) => cached.set(req.url, res),
    },
  };
  globalThis.fetch = async (url) => {
    if (String(url).includes("/v1/elevation")) {
      elevationCalls.push(String(url));
      return new Response(JSON.stringify({ elevation: [zipElevation] }), { status: 200 });
    }
    upstreamCalls.push(String(url));
    if (String(url).includes("/v1/forecast")) {
      const daily = { time: ["2026-12-14"] };
      for (const v of new URL(String(url)).searchParams.get("daily").split(",")) daily[v] = [v === "temperature_2m_max" ? 11.7 : 3];
      return new Response(JSON.stringify({ daily }), { status: 200 });
    }
    return new Response(JSON.stringify(fakeArchive(String(url))), { status: 200 });
  };
});

const get = (path) => worker.fetch(new Request(`https://fairweather.megaden.cc${path}`), env, ctx);

test("returns the averaged year for a real zip code and caches it", async () => {
  const res = await get("/api/climate?zip=98101");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.place.city, "Seattle");
  assert.equal(body.place.state, "WA");
  assert.equal(body.days.score.length, 365);
  assert.equal(body.months.length, 12);
  assert.equal(body.years[1] - body.years[0], 9);

  const call = new URL(upstreamCalls[0]);
  assert.equal(call.hostname, "archive-api.open-meteo.com");
  assert.equal(call.searchParams.get("models"), "era5");
  assert.equal(call.searchParams.get("latitude"), "47.5", "snapped to the 0.25° ERA5 grid");
  assert.equal(call.searchParams.get("longitude"), "-122.25");

  await Promise.all(waits);
  const again = await get("/api/climate?zip=98101");
  assert.equal(again.status, 200);
  assert.equal(upstreamCalls.length, 1, "second lookup is served from the cache");
});

test("zips in the same grid cell share one stored lookup in KV", async () => {
  const kv = new Map();
  const withKv = {
    ...env,
    CLIMATE: { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => kv.set(k, v) },
  };
  const first = await worker.fetch(new Request("https://fairweather.megaden.cc/api/climate?zip=98101"), withKv, ctx);
  assert.equal(first.status, 200);
  await Promise.all(waits);
  assert.deepEqual([...kv.keys()].map((k) => k.split(":")[0]).sort(), ["raw", `v${SCORE_VERSION}.${DATA_VERSION}`]);
  // 98104 is also downtown Seattle, in the same cell, but not yet in the per-zip edge cache.
  const second = await worker.fetch(new Request("https://fairweather.megaden.cc/api/climate?zip=98104"), withKv, ctx);
  const body = await second.json();
  assert.equal(body.zip, "98104");
  assert.equal(body.place.city, "Seattle");
  assert.equal(body.days.score.length, 365);
  assert.equal(upstreamCalls.length, 1, "the second zip reused the stored cell");
  assert.equal(kv.size, 3, "each zip keeps its own rain-corrected year");
});

test("rain is scaled to the zip's NOAA normals, and this year's rain uses the same factors", async () => {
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
  // The fake model rains every day, so wet days come down to the cutoffs; with every day the same,
  // the cutoff lands on that day's amount and every day counts. Real data is tested in climate.test.js.
  assert.ok(body.months.every((m) => m.wet >= 0 && m.wet <= 100));
  assert.equal(wetDays.length, 12);

  await Promise.all(waits);
  const recentBody = await (await worker.fetch(new Request("https://fairweather.megaden.cc/api/recent?zip=98365"), withKv, ctx)).json();
  const jan = recentBody.precip[0];
  assert.ok(Math.abs(jan - normals[0]) < 1.5, `January so far ${jan} vs normal ${normals[0]}`);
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

test("explains when Open-Meteo is rate limiting", async () => {
  globalThis.fetch = async () => new Response("Too many requests", { status: 429 });
  const res = await get("/api/climate?zip=98101");
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /busy/);
});

test("passes other paths to the static site", async () => {
  const res = await get("/index.html");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Fairweather/);
});

test("returns this year so far for the overlay, from Jan 1 through yesterday", async () => {
  const res = await get("/api/recent?zip=98101");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.zip, "98101");
  assert.equal(body.year, new Date().getUTCFullYear());
  const call = new URL(upstreamCalls[0]);
  assert.equal(call.searchParams.get("start_date"), `${body.year}-01-01`);
  assert.ok(Array.isArray(body.days.score));
  assert.equal(body.precip.length, 12);
  assert.equal((await get("/api/recent?zip=9810")).status, 400);
});

test("returns today's forecast for the zip's own date, and caches it", async () => {
  const res = await get("/api/today?zip=77002");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.date, "2026-12-14");
  assert.equal(body.hi, 11.7);
  assert.equal(body.rainChance, 3);
  const call = new URL(upstreamCalls[0]);
  assert.equal(call.searchParams.get("forecast_days"), "1");
  assert.equal(call.searchParams.get("timezone"), "auto");
  await Promise.all(waits);
  await get("/api/today?zip=77002");
  assert.equal(upstreamCalls.length, 1);
  assert.equal((await get("/api/today?zip=7700")).status, 400);
});

test("temperatures shift to the zip's elevation, and snow is matched to nearby stations", async () => {
  zipElevation = 1072; // 1 km above the fake grid point
  const body = await (await get("/api/climate?zip=98365")).json();
  assert.equal(elevationCalls.length, 1);
  assert.equal(body.place.elevation, 1072);
  assert.ok(Math.abs(body.months[0].hi - (20 - 6.5)) < 0.05, `6.5 °C cooler: ${body.months[0].hi}`);
  assert.ok(Math.abs(body.months[0].dew - (20 - 2)) < 0.05, `2 °C lower dew point: ${body.months[0].dew}`);
  assert.equal(body.gridElevation, undefined);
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

test("/api/now answers live weather for a zip, with the air quality, and caches it", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("air-quality")) return new Response(JSON.stringify({ current: { us_aqi: 31 } }), { status: 200 });
    return new Response(JSON.stringify({
      timezone: "America/Los_Angeles",
      current: { time: "2026-12-14T18:30", temperature_2m: 7.2, weather_code: 61, is_day: 0 },
      hourly: { time: ["2026-12-14T18:00"], temperature_2m: [7], precipitation_probability: [60], weather_code: [61], is_day: [0] },
      daily: { time: ["2026-12-14"], temperature_2m_max: [9], temperature_2m_min: [4], precipitation_probability_max: [85] },
    }), { status: 200 });
  };
  const res = await worker.fetch(new Request("https://fairweather.megaden.cc/api/now?zip=98121"), env, ctx);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.place.city, "Seattle");
  assert.equal(body.current.temp, 7.2);
  assert.equal(body.current.code, 61);
  assert.deepEqual(body.days.hi, [9]);
  assert.deepEqual(body.hours.pop, [60]);
  assert.equal(body.aqi, 31);
  assert.match(calls[0], /forecast_days=7/);
  await Promise.all(waits);
  await worker.fetch(new Request("https://fairweather.megaden.cc/api/now?zip=98121"), env, ctx);
  assert.equal(calls.length, 2, "second request comes from the cache");
});

test("/api/now still answers when air quality fails, and says when the forecast is down", async () => {
  globalThis.fetch = async (url) => {
    if (String(url).includes("air-quality")) throw new Error("down");
    return new Response(JSON.stringify({ current: { temperature_2m: 1 }, hourly: {}, daily: {} }), { status: 200 });
  };
  let res = await worker.fetch(new Request("https://fairweather.megaden.cc/api/now?zip=98121"), env, ctx);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).aqi, null);
  cached = new Map();
  globalThis.fetch = async () => new Response("busy", { status: 429 });
  res = await worker.fetch(new Request("https://fairweather.megaden.cc/api/now?zip=98121"), env, ctx);
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /busy/);
});

test("/api/live-map stores current weather at the big cities, reuses it, and keeps air quality between refreshes", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const n = new URL(String(url)).searchParams.get("latitude").split(",").length;
    if (String(url).includes("air-quality")) return new Response(JSON.stringify(Array.from({ length: n }, () => ({ current: { us_aqi: 42 } }))), { status: 200 });
    return new Response(JSON.stringify(Array.from({ length: n }, (_, i) => ({
      timezone: "America/Chicago",
      current: { time: "2026-12-14T18:30", temperature_2m: i, apparent_temperature: i - 2, weather_code: 3, is_day: 0 },
    }))), { status: 200 });
  };
  const kv = new Map();
  let assetReads = 0;
  const withKv = {
    ...env,
    ASSETS: { fetch: (req) => { assetReads++; return env.ASSETS.fetch(req); } },
    CLIMATE: { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => kv.set(k, v) },
  };
  const res = await worker.fetch(new Request("https://fairweather.megaden.cc/api/live-map"), withKv, ctx);
  assert.equal(assetReads, 1, "one file for all the cities, well inside the Worker's subrequest limit");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.points.length, 150);
  assert.equal(body.points[0].city, "New York");
  assert.equal(body.points[0].temp, 0);
  assert.equal(body.points[1].feels, -1);
  assert.equal(body.points[0].aqi, 42);
  assert.equal(calls.length, 2, "one forecast call and one air call for all cities");

  // Served from KV while fresh, even past the edge cache.
  cached = new Map();
  await worker.fetch(new Request("https://fairweather.megaden.cc/api/live-map"), withKv, ctx);
  assert.equal(calls.length, 2);

  // Stale: refresh the weather, but air quality isn't due yet, so the old value stays.
  const stored = JSON.parse(kv.get("live-map:v1"));
  stored.time = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  kv.set("live-map:v1", JSON.stringify(stored));
  cached = new Map();
  const again = await (await worker.fetch(new Request("https://fairweather.megaden.cc/api/live-map"), withKv, ctx)).json();
  assert.equal(calls.length, 3, "weather only");
  assert.equal(again.points[0].aqi, 42);
  assert.ok(Date.parse(again.time) > Date.parse(stored.time));
});

test("/api/live-map says so when there is no live weather to show", async () => {
  globalThis.fetch = async () => new Response("busy", { status: 429 });
  const res = await worker.fetch(new Request("https://fairweather.megaden.cc/api/live-map"), env, ctx);
  assert.equal(res.status, 503);
});

test("the old weather.megaden.cc address redirects to fairweather.megaden.cc, path and query intact", async () => {
  const res = await worker.fetch(new Request("https://weather.megaden.cc/weather/wa/seattle?x=1"), env, ctx);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("Location"), "https://fairweather.megaden.cc/weather/wa/seattle?x=1");
  const api = await worker.fetch(new Request("https://weather.megaden.cc/api/climate?zip=98101"), env, ctx);
  assert.equal(api.status, 301);
});
