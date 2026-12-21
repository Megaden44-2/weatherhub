// The zip page's own pipeline (getCell in worker/index.js: worker/noaa.js + worker/climate.js) run from
// the files in public/data, for the scripts that need many zips' scores.
import fs from "node:fs";
import path from "node:path";
import { noaaDaily } from "../worker/noaa.js";
import {
  fillRain, precipFactors, applyPrecipFactors, snowTargets, snowFactors, wetCutoffs, withWetCutoffs, buildClimate,
} from "../worker/climate.js";

export const pub = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "public");
export const readJson = (p) => {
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
export const jsonCache = new Map();
const getJson = async (p) => (jsonCache.has(p) ? jsonCache.get(p) : (jsonCache.set(p, readJson(p)), jsonCache.get(p)));
const snap = (deg) => Math.round(deg / 0.25) * 0.25;
const snowStations = readJson("/data/snow.json");

// A zip's average year, or null without a weather station nearby.
export async function zipClimate(zip, lat, lon) {
  const built = await noaaDaily(zip, lat, getJson, async (p) => readBytes(p));
  if (!built) return null;
  const [normals, wetTargets] = (await getJson(`/data/precip/${zip.slice(0, 3)}.json`))?.[zip] || [];
  const daily = fillRain(built.daily, normals, wetTargets);
  const factors = precipFactors(daily, normals);
  const snow = snowFactors(daily, snowTargets(snowStations, lat, lon, built.elevation), factors);
  const scaled = applyPrecipFactors(daily, factors, snow);
  return buildClimate(withWetCutoffs(scaled, wetCutoffs(scaled, wetTargets)), snap(lat), built.elevation);
}
