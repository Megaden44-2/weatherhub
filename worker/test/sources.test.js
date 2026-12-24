// "Where these numbers come from": the stations, distances, heights and corrections behind both views.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../index.js";
import { noaaDaily, synthDaily, parseStation, parseCloud } from "../noaa.js";
import { tidyName, yearSources } from "../sources.js";
import { liveSourcesHtml, yearSourcesHtml } from "../../public/sources.js";
import { fakeOutside, json200 } from "./fakes.js";

const PUBLIC = new URL("../../public/", import.meta.url);
const file = (path) => readFile(new URL(path.replace(/^\//, ""), PUBLIC));
const getJson = async (path) => JSON.parse(await file(path));
const getBytes = async (path) => { const b = await file(path); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
const ASSETS = { fetch: async (req) => file(new URL(req.url ?? req).pathname).then((b) => new Response(b), () => new Response("", { status: 404 })) };
const ctx = { waitUntil() {} };
const get = async (path, env = {}) => (await worker.fetch(new Request(`https://fairweather.megaden.cc${path}`), { ASSETS, ...env }, ctx)).json();
const esc = (s) => String(s).replace(/</g, "&lt;");
const text = (html) => html.replace(/<svg.*?<\/svg>/gs, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

beforeEach(() => {
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
  globalThis.fetch = async (url) => fakeOutside(url);
});

test("a typical year names its stations with distance, height, share and correction", async () => {
  const c = await get("/api/climate?zip=98101");
  const s = c.sources;
  assert.equal(s.elevation, 62);
  assert.deepEqual(s.stations.map((x) => x.id), ["KBFI", "KRNT", "KSEA"]);
  assert.match(s.stations[0].name, /Boeing Field/);
  assert.equal(s.stations[0].km, 7.4);
  assert.ok(Math.abs(s.stations.reduce((a, x) => a + x.share, 0) - 100) <= 2);
  assert.equal(s.rain.id, "KBFI");
  assert.ok(s.rain.km > 6 && s.rain.km < 9 && s.rain.measured > 600 && s.rain.normal > 900, JSON.stringify(s.rain));
  assert.ok(s.snow.length >= 1 && s.gust.km < 153);
  const html = yearSourcesHtml(c, { us: true, esc });
  assert.match(text(html), /4\.6 mi away · at 26 ft, 177 ft lower than here/);
  assert.match(text(yearSourcesHtml(c, { us: false, esc })), /7\.4 km away · at 8 m, 54 m lower than here/);
  assert.doesNotMatch(html, /undefined|NaN|null/);
});

test("the corrections shown are the ones the typical year is made with", async () => {
  for (const [zip, lat, lon] of [["80202", 39.75, -105.0], ["96813", 21.31, -157.85]]) { // NOAA's grid, then height alone
    const got = await noaaDaily(zip, lat, getJson, getBytes, lon);
    const s = await yearSources({ zip, lat, lon, cell: { gustStation: got.gustStation }, normals: null }, getJson, getBytes);
    const info = (await getJson(`/data/noaa/zips/${zip.slice(0, 3)}.json`))[zip];
    const [id] = info[1][0];
    const station = parseStation(await getBytes(`/data/noaa/st/${id}.bin`));
    const alone = synthDaily(lat, [info[0], [info[1][0]], null, info[3], info[4], info[5]], { [id]: station }, parseCloud(await getBytes(`/data/noaa/cloud/${info[3]}.bin`), info[4]));
    const gap = (key, raw) => { const d = alone[key].flatMap((v, i) => (v == null || !(raw[i] === raw[i]) ? [] : [v - raw[i]])); return d.reduce((a, b) => a + b, 0) / d.length; };
    assert.equal(s.grid, zip === "80202");
    assert.ok(Math.abs(gap("temperature_2m_max", station.tmax) - s.stations[0].hi) < 0.15, `${zip} highs`);
    assert.ok(Math.abs(gap("temperature_2m_min", station.tmin) - s.stations[0].lo) < 0.15, `${zip} lows`);
  }
});

test("every station behind a zip has a name", async () => {
  const names = await getJson("/data/noaa/stations.json");
  for (const prefix of ["006", "100", "598", "900", "967", "995"]) {
    for (const [zip, info] of Object.entries(await getJson(`/data/noaa/zips/${prefix}.json`))) {
      for (const id of [...info[1].map(([x]) => x), info[2]].filter(Boolean)) assert.ok(names[id]?.[0], `${zip} ${id}`);
    }
  }
  for (const id of (await getJson("/data/noaa/gust.json")).ids) assert.ok(names[id]?.[0], id);
});

test("the short snow station list matches the snow normals it stands for", async () => {
  assert.deepEqual(await getJson("/data/noaa/snow-stations.json"), (await getJson("/data/snow.json")).map((s) => s.slice(0, 3)));
});

test("live weather names the reporting airport and the forecast square", async () => {
  globalThis.fetch = async (url) => (String(url).includes("airnowapi.org")
    ? json200([{ parameterName: "O3", nowcastAQI: 31, reportingArea: "Seattle", stateCode: "WA" }, { parameterName: "PM2.5", nowcastAQI: 48, reportingArea: "Seattle", stateCode: "WA" }])
    : fakeOutside(url));
  const live = await get("/api/now?zip=98121", { AIRNOW_KEY: "k" });
  const { station, forecast } = live.source;
  assert.deepEqual([station.id, station.name, station.elevation, station.skyFromForecast], ["KNEAR", "Nearby/Test Field", 7, false]);
  assert.ok(Math.abs(station.km - 6.1) < 0.3, `${station.km}`);
  assert.deepEqual([forecast.officeName, forecast.square, Math.round(forecast.elevation)], ["Seattle/Tacoma, WA", "SEW 125,68", 73]);
  assert.ok(forecast.km < 4);
  const html = text(liveSourcesHtml(live, { us: true, esc, clock: () => "4:53 PM", normals: null }));
  assert.match(html, /Nearby\/Test Field \(KNEAR\) 4:53 PM report 3\.8 mi away · at 23 ft/);
  assert.match(html, /Seattle, WA .*highest pollutant now is fine particles/);
  assert.doesNotMatch(html, /undefined|NaN|null/);
});

test("live weather says when no airport is reporting, and AirNow without an area still reads right", async () => {
  globalThis.fetch = async (url) => (String(url).includes("aviationweather.gov") ? json200([]) : String(url).includes("/observations/latest") ? new Response("", { status: 404 }) : fakeOutside(url));
  const live = await get("/api/now?zip=98121");
  assert.equal(live.source.station, null);
  const html = text(liveSourcesHtml({ ...live, aqi: 40 }, { us: true, esc, clock: () => "", normals: null }));
  assert.match(html, /No airport within 37 miles has reported/);
  assert.match(html, /the reporting area around this zip/);
  assert.doesNotMatch(html, /undefined|NaN|null/);
});

test("the Weather Service's own station stands in, named, when airports don't answer", async () => {
  globalThis.fetch = async (url) => (String(url).includes("aviationweather.gov") ? json200([]) : fakeOutside(url));
  const live = await get("/api/now?zip=98121");
  assert.equal(live.source.station.id, "KBFI");
  assert.match(live.source.station.name, /Boeing Field/);
  assert.doesNotMatch(liveSourcesHtml(live, { us: true, esc, clock: () => "", normals: null }), /undefined|NaN|null/);
});

test("NOAA's short airport names are spelled out", () => {
  assert.equal(tidyName("Seattle/Boeing Fld, WA, US"), "Seattle/Boeing Field");
  assert.equal(tidyName("Renton Muni, WA, US"), "Renton Municipal");
});
