// Live weather (National Weather Service), the live map (METAR reports), this year so far (NOAA's
// daily records) and live air quality (AirNow), with every outside service faked (./fakes.js).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../index.js";
import { buildLive, metarCode, uvAt } from "../nws.js";
import { parseGhcn, ghcnId } from "../noaa.js";
import { init as initForecasts } from "../alerts.js";
import { forecastInputs, niceScore } from "../../public/score.js";
import { fakeD1, fakeGrid, fakeOutside, json200 } from "./fakes.js";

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
  assert.equal(body.week.time[0], body.hours.time[0], "the week's hours start now too");
  assert.equal(body.week.time.at(-1).slice(0, 10), body.days.date.at(-1), "and run through the last day shown");
  assert.ok(Object.values(body.week).every((v) => v.length === body.week.time.length));
  assert.ok(body.days.hi[1] > 14 && body.days.hi[1] < 16, `high ${body.days.hi[1]}`);
  assert.ok(body.days.pop.includes(60), "the rainy day is in the week");
  assert.ok(body.days.code.includes(61), "and shows light rain");
  assert.ok(body.days.precip.some((p) => p > 0));
  assert.match(body.days.sunrise[1], /T0[78]:\d\d$/, "Seattle sunrise is around 7 to 8 AM");
  assert.equal(body.aqi, null, "no AirNow key, no live AQI");
  assert.equal(body.aqiSource, "no key");
  assert.ok(calls.every((u) => ["api.weather.gov", "aviationweather.gov", "api.tidesandcurrents.noaa.gov"].includes(new URL(u).hostname) || u.endsWith("/live-data/live-spots.bin")));
  assert.ok(calls.some((u) => u.includes("/points/")));
  assert.ok(calls.some((u) => u.includes("bbox=")), "current conditions from the nearest airport's report");
  assert.ok(!calls.some((u) => u.includes("/observations/latest")), "the NWS station only when no airport reports");
  assert.equal(body.current.precip, 0.5);
  assert.match(body.tides.station.name, /^Seattle/, "tides from the station on Elliott Bay");
  assert.equal(body.tides.times.filter((x) => x.time.startsWith(body.days.date[6] ?? body.days.date.at(-1))).length, 4, "through the last day shown");
  assert.equal(body.tides.curve.m.length, 4 * 48);

  await Promise.all(waits);
  const before = calls.length;
  await get("/api/now?zip=98121");
  assert.equal(calls.length, before, "second request comes from the cache");
  // A new 10-minute slot: the grid point comes from KV, so only the grid, airport reports, NOAA's map values and the tides (kept at the edge for a day) are fetched.
  cached = new Map();
  await get("/api/now?zip=98121");
  assert.equal(calls.length - before, 5);
});

test("/api/now has no tides inland, and doesn't ask NOAA for them", async () => {
  const body = await (await get("/api/now?zip=80202")).json();
  assert.equal(body.tides, null);
  assert.ok(!calls.some((u) => u.includes("tidesandcurrents")));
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

  assert.equal(ncei.searchParams.get("startDate"), `${year}-01-01`);
  assert.match(ncei.searchParams.get("stations"), /^USW000\d{5}(,USW000\d{5})*$/);
  assert.equal(body.through, new Date(Date.now() - 86400000).toISOString().slice(0, 10));
  assert.ok(body.days.score.length > 0 && body.days.hi.length > 0);
  assert.equal(nceiCalls.length, 1, "one call to NOAA's daily records; the hourly ones are in year.bin");
  // year.bin holds the real 2026 records, so the lines show only while the test runs in that year.
  if (year === 2026) {
    assert.ok(body.days.dew.length > 0 && body.days.cloud.every((v) => v >= 0 && v <= 100));
  }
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
  const stored = JSON.parse(kv.get("live-map:v3"));
  stored.time = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  kv.set("live-map:v3", JSON.stringify(stored));
  cached = new Map();
  const again = await (await get("/api/live-map", e)).json();
  assert.equal(calls.filter((u) => u.includes("airnowapi")).length, 1, "weather only");
  assert.equal(again.points[0].aqi, 42);
});

test("/api/live-map keeps a city's last report for up to 2 hours when an answer leaves it out", async () => {
  const first = await (await get("/api/live-map")).json();
  const la = first.points[1];
  assert.equal(typeof la.temp, "number");
  const refresh = async (reportAge) => {
    const stored = JSON.parse(kv.get("live-map:v3"));
    stored.time = new Date(Date.now() - 3600 * 1000).toISOString();
    Object.assign(stored.points[1], la, { at: Date.now() - reportAge });
    kv.set("live-map:v3", JSON.stringify(stored));
    cached = new Map();
    globalThis.fetch = async (url) => (String(url).includes("aviationweather.gov") ? json200([]) : fakeOutside(url));
    return (await (await get("/api/live-map")).json()).points[1];
  };
  const kept = await refresh(90 * 60 * 1000);
  for (const k of ["temp", "feels", "dew", "wind", "cloud", "uv"]) assert.equal(kept[k], la[k], k);
  assert.equal((await refresh(150 * 60 * 1000)).temp, null, "too old to show as live");
});

test("/api/live-grid passes on the newest detailed map, keeps the last one through a gap, and drops an old one", async () => {
  const meta = { time: Date.now() - 20 * 60000, regions: {}, layers: { temp: { file: "temp-202612231600", min: -38, step: 0.3 } } };
  let up = true;
  globalThis.fetch = async (u) => {
    calls.push(String(u));
    if (!up) return new Response("gone", { status: 404 });
    return String(u).endsWith("/live-grid.json") ? json200(meta) : new Response("png");
  };
  assert.deepEqual(await (await get("/api/live-grid")).json(), meta);
  const pic = await get("/api/live-grid/temp-202612231600");
  assert.equal(pic.headers.get("Content-Type"), "image/png");
  assert.match(calls.at(-1), /live-data\/temp-202612231600\.png$/);
  assert.equal((await get("/api/live-grid/../secret")).status, 404);
  assert.equal((await get("/api/live-grid/other-202612231600")).status, 404);
  // A picture GitHub doesn't have ready yet is asked for again.
  const answer = globalThis.fetch;
  let misses = 1;
  globalThis.fetch = async (u) => (String(u).includes("/dew-") && misses-- > 0 ? new Response("not yet", { status: 404 }) : answer(u));
  assert.equal((await get("/api/live-grid/dew-202612231600")).status, 200);
  globalThis.fetch = answer;
  await Promise.all(waits);
  up = false;
  cached = new Map();
  assert.deepEqual(await (await get("/api/live-grid")).json(), meta, "the stored copy");
  kv.set("live-grid:v1", JSON.stringify({ ...meta, time: Date.now() - 4 * 3600 * 1000 }));
  cached = new Map();
  assert.equal((await get("/api/live-grid")).status, 503);
});

test("/api/live-grid adds the day's score and air quality, each with its own time and age limit", async () => {
  const hours = (n) => Date.now() - n * 3600 * 1000;
  const now = { time: hours(0.3), regions: { conus: { rows: 1, cols: 1, y: 0 } }, layers: { temp: { file: "temp-202612231600", min: -38, step: 0.3 } } };
  const layer = (id, time) => ({ file: `${id}-202612231610`, min: 0, step: 0.4, time, regions: { conus: { rows: 2, cols: 2, y: 0 } } });
  let day = { time: hours(0.2), layers: { score: layer("score", hours(1)), aqi: layer("aqi", hours(2)) } };
  globalThis.fetch = async (u) => (String(u).endsWith("/live-grid.json") ? json200(now) : String(u).endsWith("/live-day.json") ? json200(day) : new Response("png"));
  const ask = async () => {
    cached = new Map();
    const res = await get("/api/live-grid");
    await Promise.all(waits);
    return res;
  };
  kv.clear();
  assert.deepEqual(await (await ask()).json(), { ...now, layers: { ...now.layers, ...day.layers } });
  assert.equal((await get("/api/live-grid/score-202612231610")).status, 200);
  // Air quality couldn't be built this time: its last picture stays.
  const aqi = day.layers.aqi;
  day = { time: hours(0.1), layers: { score: layer("score", hours(0.5)) } };
  assert.deepEqual((await (await ask()).json()).layers, { ...now.layers, score: day.layers.score, aqi });
  // Too old: left out, whichever file it's in.
  day = { time: hours(0), layers: { score: layer("score", hours(1)), aqi: layer("aqi", hours(7)) } };
  now.time = hours(4);
  kv.clear();
  assert.deepEqual(Object.keys((await (await ask()).json()).layers), ["score"]);
  kv.clear();
});

test("/api/forecast-grid passes on the week's maps, and drops them when they're too old", async () => {
  let week = { time: Date.now() - 2 * 3600 * 1000, days: ["2026-12-24"], regions: {}, layers: { hi: { min: -40, step: 0.3, files: ["fcst-hi-0-202612241516"] } } };
  globalThis.fetch = async (u) => (String(u).endsWith("/forecast-grid.json") ? json200(week) : new Response("png"));
  kv.clear();
  cached = new Map();
  assert.deepEqual(await (await get("/api/forecast-grid")).json(), week);
  assert.equal((await get("/api/live-grid/fcst-hi-0-202612241516")).status, 200);
  assert.equal((await get("/api/live-grid/fcst-uv-0-202612241516")).status, 404);
  assert.equal((await get("/api/live-grid/fcst-hi-7-202612241516")).status, 404);
  await Promise.all(waits);
  week = { ...week, time: Date.now() - 13 * 3600 * 1000 };
  kv.clear();
  cached = new Map();
  assert.equal((await get("/api/forecast-grid")).status, 503);
  kv.clear();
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

test("a live-map city's live view reads the same airport report the map shows", async () => {
  const map = await (await get("/api/live-map")).json();
  const cities = JSON.parse(await readFile(new URL("data/live-cities.json", PUBLIC)));
  const row = cities.find((r) => r[1] === "Chicago");
  const point = map.points.find((p) => p.zip === row[0]);
  const now = await (await get(`/api/now?zip=${row[0]}`)).json();
  for (const k of ["temp", "feels", "dew", "wind", "cloud", "uv"]) assert.equal(now.current[k], point[k], k);
});

test("live UV follows the sun through the day and is zero at night", () => {
  const at = (h) => uvAt(Date.UTC(2026, 6, 1, h), 33.45, -112.07, 340, 0); // Phoenix, clear July day
  const noon = at(19); // about solar noon
  assert.ok(noon > 9 && noon < 13, `noon ${noon}`);
  assert.ok(at(15) < noon * 0.3, `8 AM ${at(15)} is far below noon`);
  assert.ok(at(16) < noon * 0.6 && at(16) > noon * 0.2, `9 AM ${at(16)}`);
  assert.equal(at(7), 0, "midnight");
  assert.ok(uvAt(Date.UTC(2026, 6, 1, 19), 33.45, -112.07, 340, 100) < noon / 2, "overcast cuts it");
  assert.ok(uvAt(Date.UTC(2026, 6, 1, 18), 39.74, -104.99, 1600, 0) > uvAt(Date.UTC(2026, 6, 1, 18), 39.74, -104.99, 0, 0), "higher up, more UV");
});

test("an old observation is ignored in favor of the forecast grid", () => {
  const grid = fakeGrid().properties;
  const obs = { timestamp: new Date(Date.now() - 5 * 3600000).toISOString(), temperature: { value: 30 } };
  const live = buildLive(grid, obs, { tz: "America/Chicago", lat: 41.9, lon: -87.6, elevation: 180 });
  assert.notEqual(live.current.temp, 30);
  assert.equal(live.hours.time.length, 24);
  assert.ok(live.days.uv.every((v) => v >= 0 && v < 4), "December UV in Chicago is low");
});

test("the live map scores a city's whole day, the same as its live view", async () => {
  const DB = fakeD1();
  const e = { ...env, DB };
  const now = await (await get("/api/now?zip=11213", e)).json();
  await initForecasts(DB);
  const add = (zip, days) => DB.sql.prepare("INSERT INTO forecasts (zip, fetched, data) VALUES (?, ?, ?)").run(zip, Date.now(), JSON.stringify({ tz: now.tz, days }));
  add("11213", now.days);
  const old = { ...now.days, date: now.days.date.map(() => "2020-01-01") };
  add("60608", old); // no forecast for today
  const { points } = await (await get("/api/live-map", e)).json();
  const score = (zip) => points.find((p) => p.zip === zip).score;
  assert.equal(now.days.date[0], now.today);
  assert.equal(score("11213"), niceScore(forecastInputs(now.days, 0)));
  assert.equal(score("60608"), null, "left out, not scored on something else");
});

test("today stays the first day into the evening, then the live view says tomorrow", () => {
  const start = Date.UTC(2026, 11, 21, 21); // 3 PM in Chicago
  const at = (from) => {
    const series = (value) => ({ values: [{ validTime: `${new Date(from).toISOString().slice(0, 19)}+00:00/P5D`, value }] });
    const grid = { validTimes: `${new Date(from).toISOString().slice(0, 19)}+00:00/P5D`, temperature: series(10), dewpoint: series(2), skyCover: series(20), windSpeed: series(8) };
    return buildLive(grid, null, { tz: "America/Chicago", lat: 41.9, lon: -87.6, elevation: 180, now: Date.UTC(2026, 11, 22, 4) }); // 10 PM
  };
  const kept = at(start);
  assert.equal(kept.today, "2026-12-21");
  assert.equal(kept.days.date[0], "2026-12-21");
  const gone = at(start + 3 * 3600e3);
  assert.equal(gone.today, "2026-12-21");
  assert.equal(gone.days.date[0], "2026-12-22");
});
