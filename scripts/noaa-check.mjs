// Runs the site's own climate pipeline (worker/climate.js, as getCell in worker/index.js does) on the
// NOAA-built daily histories from scripts/build-noaa.py, and prints one summary line per zip as JSON.
// Usage: node scripts/noaa-check.mjs <dir of <zip>.json> > results.jsonl
import fs from "node:fs";
import path from "node:path";
import {
  precipFactors, applyPrecipFactors, snowTargets, snowFactors, wetCutoffs, withWetCutoffs, buildClimate,
} from "../worker/climate.js";

const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "public", "data");
const snowStations = JSON.parse(fs.readFileSync(path.join(root, "snow.json"), "utf8"));
const shards = {};
function precipFor(zip) {
  const p = zip.slice(0, 3);
  if (!(p in shards)) {
    const f = path.join(root, "precip", `${p}.json`);
    shards[p] = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
  }
  return shards[p][zip] || null;
}

const dir = process.argv[2];
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  const { zip, lat, lon, elevation } = raw;
  const [normals, wetTargets] = precipFor(zip) || [];
  const factors = precipFactors(raw.daily, normals);
  const snow = snowFactors(raw.daily, snowTargets(snowStations, lat, lon, elevation), factors);
  const scaled = applyPrecipFactors(raw.daily, factors, snow);
  const wetMm = wetCutoffs(scaled, wetTargets);
  const c = buildClimate(withWetCutoffs(scaled, wetMm), Math.round(lat * 4) / 4, elevation);
  const avg = Math.round(c.days.score.reduce((a, b) => a + b, 0) / c.days.score.length);
  console.log(JSON.stringify({
    zip, elevation, stations: raw.stations, grid: raw.grid, avg, great: c.counts.year.great,
    year: c.year, best: c.best,
    m: c.months.map((m) => [m.hi, m.lo, m.precip, m.wet, m.dew, m.wind, m.cloud, m.score, m.snow]),
  }));
}
