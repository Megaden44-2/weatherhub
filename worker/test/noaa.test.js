// This year's NOAA daily records (worker/noaa.js recentDaily) at zips whose nearby stations NOAA's
// daily service doesn't carry, and GHCN ids outside the 50 states. Static files come from disk.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { synthDaily, ghcnId, recentDaily, noaaDaily, parseUv, nearestGust } from "../noaa.js";
import { dayIndex, buildClimate, buildRecent } from "../climate.js";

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
  assert.ok(cloud.length === 1 && cloud[0] > 50 && cloud[0] <= 100, `75% cloud at O'Hare and Midway, shifted onto the typical year's scale: ${cloud}`);
  const wind = [...new Set(got.daily.wind_speed_10m_mean)];
  const near = (await getJson("/data/noaa/zips/606.json"))["60601"][1];
  const w = near.map(([, km10]) => 1 / Math.max(km10 / 10, 5) ** 2);
  const expected = near.reduce((a, [, , local], k) => a + (w[k] * 20 * 0.86 * local) / 100, 0) / w.reduce((a, b) => a + b, 0);
  assert.ok(wind.length === 1 && Math.abs(wind[0] - expected) < 0.2, `wind ${wind}, expected ${expected}`);
});

test("wind is adjusted from the airports to the zip in the lower 48, and only lowered 14% elsewhere", async () => {
  const day = (over) => ({ elevation: 0, tmaxMonths: new Array(12).fill(20), tminMonths: new Array(12).fill(10), tmax: [20], tmin: [10], app: [20], dew: [5], wind: [10], pr: [0], ...over });
  const cal = { time: ["2016-01-01"], doy: [1], n: 1 };
  const wind = (near, stations) => synthDaily(40, [0, near, null, null, null, null], stations, [50], cal).wind_speed_10m_mean[0];
  assert.equal(wind([["a", 100]], { a: day() }), 8.6);
  assert.equal(wind([["a", 100, 50]], { a: day() }), 4.3);
  // Same distance, so an even blend of 10 x 1.5 and 20 x 0.5, each x0.86.
  assert.equal(wind([["a", 100, 150], ["b", 100, 50]], { a: day(), b: day({ wind: [20] }) }), 10.8);
  for (const [zip, local] of [["98101", true], ["33139", true], ["96813", false], ["99501", false]]) {
    const near = (await getJson(`/data/noaa/zips/${zip.slice(0, 3)}.json`))[zip][1];
    assert.ok(near.every((s) => (s[2] != null) === local && (!local || (s[2] > 20 && s[2] < 400))), `${zip} ${JSON.stringify(near)}`);
  }
});

test("daily peak gusts: Chicago's come from the nearest gust station and sit well above the mean wind", async () => {
  const [lat, lon] = (await getJson("/data/zips/606.json"))["60601"];
  const built = await noaaDaily("60601", lat, getJson, getBytes, lon);
  assert.ok(built.gustStation, "has a gust station");
  assert.ok(built.gustStation[1] < 30, `gust station ${built.gustStation[1]} km away`);
  const g = built.daily.wind_gusts_10m_max;
  assert.equal(g.length, built.daily.time.length);
  assert.ok(g.filter((v) => v != null).length > 0.9 * g.length, "gusts on most days");
  assert.ok(g.every((v, i) => v == null || v >= (built.daily.wind_speed_10m_mean[i] ?? 0)), "a gust is never below the mean wind");
  const c = buildClimate(built.daily);
  assert.ok(c.year.gust > 2.5 * c.year.wind, `gust ${c.year.gust} vs wind ${c.year.wind}`);
  assert.ok(c.year.gustyDays > 10 && c.year.gustyDays < 80, `${c.year.gustyDays} gusty days`);
  assert.ok(c.months[3].gustyDays > c.months[7].gustyDays, "April gustier than August");
  for (const i of [0, 104, 200]) assert.ok(c.days.gustLo[i] < c.days.gust[i] && c.days.gust[i] < c.days.gustHi[i], `range at day ${i}`);
  // Without a gust station within reach, no gusts (and nothing breaks).
  assert.equal(nearestGust(await getJson("/data/noaa/gust.json"), 13.48, 144.8), null);
  const none = await noaaDaily("60601", lat, getJson, getBytes); // no longitude: gusts skipped
  assert.equal(none.gustStation, null);
  const c2 = buildClimate(none.daily);
  assert.equal(c2.year.gust, null);
  assert.equal(c2.year.gustyDays, null);
});

test("this year's gusts come from the gust station's daily records, day by day", async () => {
  const [lat, lon] = (await getJson("/data/zips/606.json"))["60601"];
  const built = await noaaDaily("60601", lat, getJson, getBytes, lon);
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    assert.match(u.searchParams.get("dataTypes"), /WSF5/);
    const rows = ['"STATION","DATE","TMAX","TMIN","AWND","PRCP","WSF5"'];
    for (const id of u.searchParams.get("stations").split(",")) {
      asked.push(id);
      for (let d = 1; d <= 20; d++) rows.push(`"${id}","2026-01-${String(d).padStart(2, "0")}","10","2","3","0","${d === 10 ? 25 : 10}"`);
    }
    return new Response(rows.join("\n"));
  };
  const r = await recentDaily("60601", lat, 2026, "2026-01-20", typical, getJson, getBytes, dayIndex, built.gustStation);
  assert.ok(asked.includes(ghcnId(built.gustStation[0])), "asks for the gust station");
  const g = r.daily.wind_gusts_10m_max;
  assert.equal(g[9], 90); // 25 m/s
  assert.equal(g[0], 36);
  const recent = buildRecent(r.daily);
  assert.equal(recent.days.gust[9], 90, "not smoothed");
});

test("typical UV comes from the satellites' record, and from the clouds in northern Alaska, which has none", async () => {
  const [zip, lat] = ["85004", 33.45];
  const info = (await getJson(`/data/noaa/zips/${zip.slice(0, 3)}.json`))[zip];
  const share = parseUv(await getBytes(`/data/noaa/uv/${info[3]}.bin`), info[4]);
  assert.ok(share.length === 365 && share.every((v) => v > 0.3 && v <= 1), "a share of the clear-sky peak");
  const phoenix = buildClimate((await noaaDaily(zip, lat, getJson, getBytes)).daily);
  assert.ok(phoenix.months[5].uv > 9 && phoenix.months[5].uv < 11.5, `June in Phoenix ${phoenix.months[5].uv}`);
  const north = (await getJson("/data/noaa/zips/997.json"))["99701"];
  assert.equal(parseUv(await getBytes(`/data/noaa/uv/${north[3]}.bin`), north[4]), null);
  const fairbanks = buildClimate((await noaaDaily("99701", 64.8, getJson, getBytes)).daily);
  assert.ok(fairbanks.months[5].uv > 2 && fairbanks.months[5].uv < 6, `June in Fairbanks ${fairbanks.months[5].uv}`);
});
