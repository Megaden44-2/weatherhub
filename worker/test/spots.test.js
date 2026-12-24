// "Right now" fitted to the zip with NOAA's map of current conditions (worker/spots.js).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../index.js";
import { buildLive } from "../nws.js";
import { fitToZip, loadSpots, parseSpots } from "../spots.js";
import { liveSourcesHtml } from "../../public/sources.js";
import { fakeGrid, fakeOutside } from "./fakes.js";

const PUBLIC = new URL("../../public/", import.meta.url);
const ASSETS = { fetch: async (req) => readFile(new URL(new URL(req.url ?? req).pathname.slice(1), PUBLIC)).then((b) => new Response(b), () => new Response("", { status: 404 })) };
const get = async (path) => (await worker.fetch(new Request(`https://fairweather.megaden.cc${path}`), { ASSETS }, { waitUntil() {} })).json();
const MIN = 60000;
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.011, `${msg ?? ""} ${a} ~ ${b}`);

// live-spots.bin as scripts/build-live-grid.py writes it. places: { id: [temp, dew, wind, minutes older] }
function file(places, time = Date.now() - 20 * MIN) {
  const key = (id) => parseInt(id, /^\d{5}$/.test(id) ? 10 : 36);
  const rows = Object.entries(places).sort((a, b) => key(a[0]) - key(b[0]));
  const n = rows.length, bytes = new ArrayBuffer(16 + n * 12), v = new DataView(bytes);
  v.setFloat64(0, time, true);
  v.setUint32(8, n, true);
  rows.forEach(([id, [t, d, w, older]], i) => {
    v.setUint32(16 + i * 4, key(id), true);
    [t * 100, d * 100, w * 100, older].forEach((x, k) => v.setInt16(16 + n * 4 + (k * n + i) * 2, x, true));
  });
  return bytes;
}

let cached, spotsFile, asked;
beforeEach(() => {
  cached = new Map();
  asked = 0;
  spotsFile = null;
  globalThis.caches = { default: { match: async (r) => cached.get(r.url)?.clone(), put: async (r, res) => cached.set(r.url, res) } };
  globalThis.fetch = async (url) => {
    if (!String(url).endsWith("/live-spots.bin")) return fakeOutside(url);
    asked++;
    return spotsFile ? new Response(spotsFile) : new Response("gone", { status: 404 });
  };
});

test("the file is read by zip and airport id, and a bad one is refused", () => {
  const time = Date.UTC(2026, 11, 24, 2, 45);
  const spots = parseSpots(file({ "00601": [21.5, 18, 5, 45], 98121: [6, 4, 12, 0], KSEA: [8.25, 5, 20, 0], PHNL: [-327.68, -327.68, -327.68, -32768] }, time));
  assert.deepEqual(spots("98121"), { temp: 6, dew: 4, wind: 12, time });
  assert.deepEqual(spots("00601"), { temp: 21.5, dew: 18, wind: 5, time: time - 45 * MIN });
  assert.equal(spots("KSEA").temp, 8.25);
  assert.equal(spots("KXYZ"), null);
  assert.equal(spots("99999"), null);
  assert.equal(spots("PHNL"), null, "off the map");
  assert.equal(parseSpots(new ArrayBuffer(4)), null);
  assert.equal(parseSpots(file({ KSEA: [1, 1, 1, 0] }).slice(0, 20)), null, "cut short");
});

test("a report moves toward the map with distance, and counts more when the map is older", () => {
  const now = Date.now();
  const map = (age) => (id) => ({ ...{ 80439: { temp: 0, dew: -6, wind: 20 }, KBJC: { temp: 8, dew: -2, wind: 10 } }[id], time: now - age * MIN });
  const cur = { temp: 10, dew: -1, wind: 12, gust: 30, cloud: 40, code: 2 };
  const at = (km, age = 0) => fitToZip(cur, map(age), { zip: "80439", station: "KBJC", km, at: now, now });
  near(at(0).temp, 2, "at the airport all of its own warmth above the map is kept");
  near(at(40).temp, 2 / Math.E);
  near(at(40, 60).temp, 2 * Math.exp(-0.5), "an hour-old map");
  near(at(0).wind, 22);
  near(at(0).gust, 40, "gusts move with the wind");
  assert.deepEqual([at(30).cloud, at(30).code], [40, 2], "sky as reported");
  assert.ok(at(30).feels < at(30).temp, "feels like is worked out again");
  near(at(0).fit.temp, -8);
  assert.equal(at(30, 200), cur, "too old a map");
  assert.equal(fitToZip(cur, null, { zip: "80439", station: "KBJC", km: 5, at: now }), cur);
  const alone = (age) => fitToZip({ ...cur, wind: null, gust: null }, (id) => (id === "80439" ? map(age)(id) : null), { zip: "80439", station: "KC99", km: 28, at: now, now });
  assert.deepEqual([alone(20).temp, alone(20).dew, alone(20).wind], [0, -6, 20], "an airport the file doesn't have: the map itself");
  assert.equal(alone(20).fit.wind, null, "nothing to add to");
  assert.equal(alone(90).temp, 10, "unless the map is getting old");
  assert.equal(fitToZip(cur, () => null, { zip: "80439", station: "KBJC", km: 5, at: now }), cur);
  const dry = fitToZip({ ...cur, dew: 9.9, wind: 0, gust: null }, () => ({ temp: 5, dew: 9, wind: 5, time: now }), { zip: "80439", station: "KBJC", km: 0, at: now, now });
  assert.ok(dry.dew <= dry.temp && dry.wind >= 0 && dry.gust === null);
});

test("/api/now is fitted to the zip, says by how much, and is as measured without the map", async () => {
  const plain = await get("/api/now?zip=98121");
  assert.equal(plain.current.temp, 7.2);
  assert.equal(plain.source.station.fit, undefined);
  const options = { us: true, esc: String, clock: () => "4:45 PM", normals: null };
  assert.match(liveSourcesHtml(plain, options), /Shown as measured/);

  cached = new Map();
  spotsFile = file({ 98121: [4, 3, 20, 0], KNEAR: [7, 5, 10, 0] }); // KNEAR is too long for a real id, but reads the same
  const { current, source } = await get("/api/now?zip=98121");
  assert.ok(current.temp > 4.1 && current.temp < 4.3, `${current.temp}`);
  assert.ok(current.wind > 18 && current.wind < 20);
  assert.ok(current.feels < current.temp && current.gust >= current.wind);
  assert.deepEqual([current.cloud, current.code, current.precip], [100, 61, 0.5]);
  assert.equal(source.station.fit.temp, -3);
  const html = liveSourcesHtml({ current, source, time: "x" }, options).replace(/<[^>]+>/g, " ");
  assert.match(html, /Corrected to this zip: temperature −5\.4°, dew point −3\.\d°, wind \+6 mph/);
  assert.match(html, /map of current conditions \(4:45 PM\)/);
  assert.doesNotMatch(html, /undefined|NaN|null|as measured/);
});

test("the map file is fetched at most every 2 minutes, and the last one is kept through a gap", async () => {
  const now = Date.now();
  spotsFile = file({ KSEA: [8, 5, 20, 0] });
  assert.equal((await loadSpots(now))("KSEA").temp, 8);
  await loadSpots(now + MIN);
  assert.equal(asked, 1);
  spotsFile = null;
  assert.equal((await loadSpots(now + 3 * MIN))("KSEA").temp, 8);
  assert.equal(asked, 2);
  spotsFile = file({ KSEA: [9, 5, 20, 0] });
  assert.equal((await loadSpots(now + 6 * MIN))("KSEA").temp, 9);
});

test("rain at a warmer airport becomes snow when the forecast says so", () => {
  const now = Date.now();
  const grid = fakeGrid().properties;
  const all = { validTime: `${new Date(now - 6 * 3600000).toISOString().slice(0, 13)}:00:00+00:00/P3D` };
  grid.weather = { values: [{ ...all, value: [{ weather: "snow", intensity: "light" }] }] };
  grid.probabilityOfPrecipitation = { values: [{ ...all, value: 90 }] };
  const spots = (id) => ({ KSLC: { temp: 3, dew: 1, wind: 5 }, 84060: { temp: -4, dew: -5, wind: 9 } })[id] && { ...{ KSLC: { temp: 3, dew: 1, wind: 5 }, 84060: { temp: -4, dew: -5, wind: 9 } }[id], time: now };
  const metar = (code) => ({ time: now, station: "KSLC", at: { name: "Salt Lake City", km: 35, elevation: 1288 }, temp: 3, dew: 1, wind: 5, gust: null, dir: 90, cloud: 100, precip: 0.3, code });
  const at = (code, s = spots) => buildLive(grid, null, { zip: "84060", tz: "America/Denver", lat: 40.65, lon: -111.5, elevation: 2100, now, metar: metar(code), spots: s }).current;
  assert.equal(at(61).code, 71);
  assert.equal(at(61, null).code, 61);
  assert.equal(at(3).code, 71, "rain measured with no words: the forecast's kind, as before");
  assert.equal(at(95).code, 95, "thunder stays");
});
