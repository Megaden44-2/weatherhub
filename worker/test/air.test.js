// Air quality (EPA data near a place), estimated pollen, and how both join the personalized score.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { makeScorer, niceScore, isDefaultPrefs, normalizePrefs } from "../../public/score.js";
import { estimatePollen, pollenLevel } from "../../public/pollen.js";
import { nearestAir, monthlyToDaily, withExtras } from "../air.js";
import { backfillExtras } from "../board.js";

const PUBLIC = new URL("../../public/", import.meta.url);
const air = JSON.parse(await readFile(new URL("data/air.json", PUBLIC)));
const ASSETS = { fetch: async (req) => new Response(await readFile(new URL(new URL(req.url).pathname.slice(1), PUBLIC))) };

// A smooth made-up year: highs and lows in °C peaking in mid July, dew point, wet-day chance.
function year({ hiJan, hiJul, spread = 10, dewJan, dewJul, wet = 30 }) {
  const days = { hi: [], lo: [], dew: [], wet: [], feels: [], cloud: [], wind: [] };
  for (let i = 0; i < 365; i++) {
    const s = (1 - Math.cos((2 * Math.PI * (i - 15)) / 365)) / 2; // 0 in mid Jan, 1 in mid Jul
    const hi = hiJan + (hiJul - hiJan) * s;
    days.hi.push(hi);
    days.lo.push(hi - spread);
    days.feels.push(hi);
    days.dew.push(dewJan + (dewJul - dewJan) * s);
    days.wet.push(wet);
    days.cloud.push(40);
    days.wind.push(12);
  }
  return days;
}
const chicago = year({ hiJan: 0, hiJul: 29, dewJan: -9, dewJul: 17, wet: 32 });
const monthOf = (i) => [31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365].findIndex((end) => i < end);
const peakMonth = (arr) => monthOf(arr.indexOf(Math.max(...arr)));

test("the standard score ignores air quality and pollen", () => {
  const input = { feelsF: 75, dewF: 55, wetPct: 20, cloudPct: 25, windMph: 8 };
  const standard = makeScorer(null);
  assert.equal(standard.score({ ...input, aqi: 150, pollen: 10 }), niceScore(input));
  assert.equal(standard.score({ ...input, aqi: null, pollen: null }), niceScore(input));
  assert.equal(normalizePrefs(null).weights.air, 0);
  assert.equal(normalizePrefs(null).weights.pollen, 0);
  assert.ok(isDefaultPrefs({ weights: { air: 0, pollen: 0 } }));
  assert.ok(!isDefaultPrefs({ weights: { air: 2 } }));
});

test("personal air and pollen weights move the score, and a missing reading drops out", () => {
  const input = { feelsF: 75, dewF: 55, wetPct: 0, cloudPct: 25, windMph: 8 }; // a perfect day otherwise
  const s = makeScorer({ weights: { air: 3.5, pollen: 3.5 } });
  assert.equal(s.score({ ...input, aqi: 30, pollen: 0 }), 100);
  assert.ok(s.score({ ...input, aqi: 120, pollen: 0 }) < 90);
  assert.ok(s.score({ ...input, aqi: 30, pollen: 9 }) < 90);
  // No monitor nearby: air's share goes to the other factors instead of counting as zero.
  assert.equal(s.score({ ...input, aqi: null, pollen: 0 }), 100);
});

test("air data covers big cities from nearby monitors and leaves remote places out", () => {
  assert.ok(air.stations.length > 1500);
  assert.equal(air.years[1] - air.years[0], 9);
  const seattle = nearestAir(air, 47.61, -122.34);
  assert.match(seattle.county, /King County, WA/);
  assert.equal(seattle.stations, 3, "blends the 3 nearest stations");
  assert.ok(seattle.farKm <= 25);
  assert.equal(seattle.months.length, 12);
  assert.equal(seattle.daily.length, 365);
  const la = nearestAir(air, 34.05, -118.25);
  assert.ok(Math.max(...la.months.map((m) => m.aqi)) > Math.max(...seattle.months.map((m) => m.aqi)), "LA's air is worse than Seattle's");
  assert.equal(nearestAir(air, 40, -140), null, "nothing within 250 km of the open Pacific");
  const rural = nearestAir(air, 47.3, -101.0); // central North Dakota, far from stations
  assert.ok(rural && rural.stations >= 1, "rural places borrow from stations up to 250 km away");
  assert.ok(nearestAir(air, 18.4, -66.06), "Puerto Rico has stations");
});

test("the blend leans toward the closest station", () => {
  const st = (lat, lon, aqi) => [lat, lon, "X County, ST", "ozone", Array(12).fill(aqi), Array(12).fill(50), Array(12).fill(1)];
  const data = { years: [2016, 2025], stations: [st(40, -100, 30), st(40, -100.5, 90), st(40, -101, 90), st(40, -101.2, 200)] };
  const a = nearestAir(data, 40, -100.05); // about 4 km from the first, 38 and 81 km from the others
  assert.equal(a.stations, 3);
  assert.ok(a.months[0].aqi < 33, `mostly the close station, got ${a.months[0].aqi}`);
  const mid = nearestAir(data, 40, -100.25); // halfway between the first two
  assert.ok(Math.abs(mid.months[0].aqi - 60) < 6, `about even, got ${mid.months[0].aqi}`);
});

test("monthly values become a smooth daily line through each mid-month value", () => {
  const d = monthlyToDaily([10, 20, 30, 40, 50, 60, 70, 60, 50, 40, 30, 20]);
  assert.equal(d.length, 365);
  assert.equal(Math.round(d[15]), 10);
  assert.equal(Math.round(d[196]), 70);
  for (let i = 1; i < 365; i++) assert.ok(Math.abs(d[i] - d[i - 1]) < 5, `no jump at day ${i}`);
});

test("pollen: trees in spring, grass in summer, ragweed in late summer; less in a dry, mild place", () => {
  const p = estimatePollen(chicago);
  assert.ok([3, 4].includes(peakMonth(p.tree)), `tree peak in Apr or May, got ${peakMonth(p.tree)}`);
  assert.ok([5, 6, 7].includes(peakMonth(p.grass)), `grass peak in summer, got ${peakMonth(p.grass)}`);
  assert.ok([7, 8].includes(peakMonth(p.weed)), `ragweed peak in Aug or Sep, got ${peakMonth(p.weed)}`);
  assert.ok(Math.max(...p.total.slice(0, 40)) < 1.5, "none in January");
  assert.equal(pollenLevel(p.total[10]), "None");
  const coast = estimatePollen(year({ hiJan: 19, hiJul: 25, spread: 7, dewJan: 6, dewJul: 16, wet: 2 }));
  assert.ok(Math.max(...coast.weed) < 2, "dry summers have little ragweed");
  assert.ok(peakMonth(coast.tree) <= 2, "mild winters bring trees early");
});

test("the climate answer gets air and pollen added without changing the standard score", async () => {
  const cell = { days: { ...chicago, score: chicago.hi.map(() => 50) }, months: [] };
  const out = await withExtras({ ASSETS }, cell, 41.88, -87.63);
  assert.match(out.air.county, /Cook County, IL/);
  assert.equal(out.days.aqi.length, 365);
  assert.equal(out.days.pollen.length, 365);
  assert.deepEqual(out.days.score, cell.days.score);
  assert.equal(out.pollen.tree.length, 365);
  const remote = await withExtras({ ASSETS }, cell, 40, -140);
  assert.equal(remote.air, null);
  assert.equal(remote.days.aqi, null);
});

test("leaderboard rows from before this change get air, pollen and great days filled in from stored cells", async () => {
  const updates = [];
  const DB = {
    prepare(sql) {
      const stmt = {
        sql,
        args: [],
        bind: (...a) => ((stmt.args = a), stmt),
        run: async () => ({}),
        all: async () => ({ results: sql.startsWith("SELECT cell")
          ? [{ cell: "41.75,-87.75", zip: "60608", version: "1.4", last_year: 2025 }, { cell: "1.00,1.00", zip: "00001", version: "1.4", last_year: 2025 }]
          : [] }),
      };
      return stmt;
    },
    batch: async (stmts) => updates.push(...stmts),
  };
  const CLIMATE = { get: async (key) => (key === "v1.4:2025:41.75,-87.75:60608" ? { days: chicago, counts: { year: { great: 93 } } } : null) };
  const n = await backfillExtras({ DB, CLIMATE, ASSETS });
  assert.equal(n, 1, "only the row whose cell is stored");
  const [aqi, pollen, version] = JSON.parse(updates[0].args[0]);
  assert.equal(version, 3, "marked with how it was made, so a later change can refresh it");
  assert.equal(aqi.length, 52);
  assert.equal(pollen.length, 52);
  assert.equal(updates[0].args[1], 93, "great days a year");
  assert.equal(updates[0].args[2], null, "no month summary from a cell without months");
  assert.equal(updates[0].args[3], "41.75,-87.75");
});
