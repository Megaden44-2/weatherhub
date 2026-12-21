// Runs the zip page's own pipeline (getCell in worker/index.js: worker/noaa.js + worker/climate.js)
// for every zip with NOAA data, and writes what the map needs to match the zip pages:
// one line per zip: [zip, lat, lon, year-round score as the page shows it, 12 monthly scores, the unrounded year-round score]. Usage: node scripts/zip-scores.mjs [shard-start] [shard-end] > out.jsonl
import fs from "node:fs";
import path from "node:path";
import { noaaDaily } from "../worker/noaa.js";
import {
  precipFactors, applyPrecipFactors, snowTargets, snowFactors, wetCutoffs, withWetCutoffs, buildClimate,
} from "../worker/climate.js";

const pub = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "public");
const readJson = (p) => {
  const f = path.join(pub, p);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
};
const bytes = new Map();
const readBytes = (p) => {
  if (!bytes.has(p)) {
    const f = path.join(pub, p);
    if (bytes.size > 400) bytes.clear();
    bytes.set(p, fs.existsSync(f) ? new Uint8Array(fs.readFileSync(f)).buffer : null);
  }
  return bytes.get(p);
};
const jsonCache = new Map();
const getJson = async (p) => (jsonCache.has(p) ? jsonCache.get(p) : (jsonCache.set(p, readJson(p)), jsonCache.get(p)));
const snap = (deg) => Math.round(deg / 0.25) * 0.25;
const snowStations = readJson("/data/snow.json");

const shards = fs.readdirSync(path.join(pub, "data/zips")).map((f) => f.slice(0, 3)).sort();
const [a = "000", b = "999"] = process.argv.slice(2);
for (const s of shards.filter((s) => s >= a && s <= b)) {
  const zips = readJson(`/data/zips/${s}.json`) || {};
  const precip = readJson(`/data/precip/${s}.json`) || {};
  for (const [zip, [lat, lon]] of Object.entries(zips)) {
    const built = await noaaDaily(zip, lat, getJson, async (p) => readBytes(p));
    if (!built) continue;
    const [normals, wetTargets] = precip[zip] || [];
    const factors = precipFactors(built.daily, normals);
    const snow = snowFactors(built.daily, snowTargets(snowStations, lat, lon, built.elevation), factors);
    const scaled = applyPrecipFactors(built.daily, factors, snow);
    const wetMm = wetCutoffs(scaled, wetTargets);
    const c = buildClimate(withWetCutoffs(scaled, wetMm), snap(lat), built.elevation);
    // The page shows the average of the days' (rounded) scores, rounded (public/app.js average).
    const exact = c.days.score.reduce((x, y) => x + y, 0) / c.days.score.length;
    console.log(JSON.stringify([zip, lat, lon, Math.round(exact), c.months.map((m) => m.score), Math.round(exact * 100) / 100]));
  }
  jsonCache.clear();
}
