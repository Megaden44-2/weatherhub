// This year's NOAA daily records (worker/noaa.js recentDaily) at zips whose nearby stations NOAA's
// daily service doesn't carry, and GHCN ids outside the 50 states. Static files come from disk.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ghcnId, recentDaily } from "../noaa.js";
import { dayIndex } from "../climate.js";

const PUBLIC = new URL("../../public/", import.meta.url);
const getJson = async (p) => JSON.parse(await readFile(new URL(p.slice(1), PUBLIC)));
const getBytes = async (p) => {
  const b = await readFile(new URL(p.slice(1), PUBLIC));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
};
const typical = { cloud: new Array(366).fill(50), dew: new Array(366).fill(5), hi: new Array(366).fill(12), feels: new Array(366).fill(12) };

// GHCN-Daily CSV for whatever stations are asked: 10 °C / 2 °C every day.
function fakeNcei(asked) {
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const rows = ['"STATION","DATE","TMAX","TMIN","AWND","PRCP"'];
    for (const id of u.searchParams.get("stations").split(",")) {
      asked.push(id);
      for (let d = 1; d <= 20; d++) rows.push(`"${id}","2026-01-${String(d).padStart(2, "0")}","10","2","3","0"`);
    }
    return new Response(rows.join("\n"));
  };
}

test("New York's year so far works although one nearby station has no daily records", async () => {
  // 10001's nearest stations include 720553-99999, which has no WBAN number, so no GHCN id.
  const info = (await getJson("/data/noaa/zips/100.json"))["10001"];
  assert.ok(info[1].some(([id]) => id.endsWith("99999")));
  const asked = [];
  fakeNcei(asked);
  const got = await recentDaily("10001", 40.75, 2026, "2026-01-20", typical, getJson, getBytes, dayIndex);
  assert.ok(asked.includes("USW00094728"), "Central Park");
  assert.equal(got.daily.temperature_2m_max.filter((v) => v != null).length, 20);
});

test("Puerto Rico and Virgin Islands airports use their own GHCN country codes", async () => {
  assert.equal(ghcnId("72505394728"), "USW00094728");
  assert.equal(ghcnId("78526011641"), "RQW00011641"); // San Juan
  assert.equal(ghcnId("78543011640"), "VQW00011640"); // St. Thomas
  assert.equal(ghcnId("72055399999"), null);
  const asked = [];
  fakeNcei(asked);
  const got = await recentDaily("00901", 18.47, 2026, "2026-01-20", typical, getJson, getBytes, dayIndex);
  assert.ok(asked.includes("RQW00011641"));
  assert.equal(got.daily.temperature_2m_max.filter((v) => v != null).length, 20);
});

test("Seattle-area zips still get this year's scores when no nearby airport reports daily wind", async () => {
  // About 4 in 10 airports (Paine Field, Boeing Field, Anchorage's) send no AWND to NOAA's daily
  // records in 2026. Without wind no day could be scored, so the 2026 overlay came back empty.
  globalThis.fetch = async (url) => {
    const rows = ['"STATION","DATE","TMAX","TMIN","PRCP"'];
    for (const id of new URL(url).searchParams.get("stations").split(","))
      for (let d = 1; d <= 20; d++) rows.push(`"${id}","2026-01-${String(d).padStart(2, "0")}","10","2","0"`);
    return new Response(rows.join("\n"));
  };
  const withWind = { ...typical, wind: new Array(366).fill(12) };
  const noYear = async (p) => (p.startsWith("/data/noaa/year") ? null : getJson(p));
  const got = await recentDaily("98365", 48, 2026, "2026-01-20", withWind, noYear, getBytes, dayIndex);
  assert.equal(got.measured, 20);
  assert.equal(got.windFilled, 20);
  assert.deepEqual([...new Set(got.daily.wind_speed_10m_mean)], [12]);
});

test("this year's dew point, cloud and missing wind come from the airports' hourly records (year.bin)", async () => {
  const days = 20;
  globalThis.fetch = async (url) => {
    const ids = new URL(url).searchParams.get("stations").split(",");
    const rows = ['"STATION","DATE","TMAX","TMIN","PRCP"']; // no AWND, like many airports this year
    for (const id of ids) for (let d = 1; d <= days; d++) rows.push(`"${id}","2026-01-${String(d).padStart(2, "0")}","15","4","0"`);
    return new Response(rows.join("\n"));
  };
  const index = await getJson("/data/noaa/year.json");
  // A fake year.bin: every station has dew point 6 °C, 75% cloud and 20 km/h wind every day.
  const bin = new Int16Array(index.ids.length * 366 * 3);
  for (let k = 0; k < bin.length; k += 3) bin.set([60, 75, 200], k);
  const fakeBytes = async (p) => (p === "/data/noaa/year.bin" ? bin.buffer : getBytes(p));
  const fakeJson = async (p) => (p === "/data/noaa/year.json" ? { ...index, year: 2026 } : getJson(p));
  const got = await recentDaily("60601", 41.88, 2026, "2026-01-20", { ...typical, wind: new Array(366).fill(12) }, fakeJson, fakeBytes, dayIndex);
  assert.equal(got.measured, days);
  assert.equal(got.dewMeasured, days);
  assert.equal(got.cloudMeasured, days);
  assert.equal(got.windFilled, 0, "the hourly wind fills in for the missing daily wind");
  const dew = [...new Set(got.daily.dew_point_2m_mean)];
  assert.ok(dew.length === 1 && Math.abs(dew[0] - 6) < 0.5, `dew ${dew}`);
  const cloud = [...new Set(got.daily.cloud_cover_mean)];
  assert.ok(cloud.length === 1 && cloud[0] > 50 && cloud[0] <= 100, `75% cloud at O'Hare and Midway, shifted onto ERA5's scale: ${cloud}`);
  const wind = [...new Set(got.daily.wind_speed_10m_mean)];
  assert.ok(wind.length === 1 && Math.abs(wind[0] - 20 * 0.86) < 0.2, `wind ${wind}`);
});
