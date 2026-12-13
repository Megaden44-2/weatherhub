// Runs the Worker's fetch handler with Open-Meteo, the edge cache and static assets faked out.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../index.js";
import { DAILY_VARS } from "../climate.js";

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

function fakeArchive(url) {
  const u = new URL(url);
  const start = Date.parse(u.searchParams.get("start_date"));
  const end = Date.parse(u.searchParams.get("end_date"));
  const daily = { time: [] };
  for (const v of DAILY_VARS) daily[v] = [];
  for (let t = start; t <= end; t += 86400000) {
    daily.time.push(new Date(t).toISOString().slice(0, 10));
    for (const v of DAILY_VARS) daily[v].push(v === "precipitation_sum" ? 0 : 20);
  }
  return { latitude: 47.5, longitude: -122.25, elevation: 72, daily };
}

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
    return new Response(JSON.stringify(fakeArchive(String(url))), { status: 200 });
  };
});

const get = (path) => worker.fetch(new Request(`https://weather.megaden.cc${path}`), env, ctx);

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
  const first = await worker.fetch(new Request("https://weather.megaden.cc/api/climate?zip=98101"), withKv, ctx);
  assert.equal(first.status, 200);
  await Promise.all(waits);
  assert.equal(kv.size, 1);
  // 98104 is also downtown Seattle, in the same cell, but not yet in the per-zip edge cache.
  const second = await worker.fetch(new Request("https://weather.megaden.cc/api/climate?zip=98104"), withKv, ctx);
  const body = await second.json();
  assert.equal(body.zip, "98104");
  assert.equal(body.place.city, "Seattle");
  assert.equal(body.days.score.length, 365);
  assert.equal(upstreamCalls.length, 1, "the second zip reused the stored cell");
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
  assert.match(await res.text(), /WeatherHub/);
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
