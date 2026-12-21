// Writes public/data/city-scores.json: the big cities' scores with the current formula, which city guides
// and rankings use until the cron has rebuilt each city (worker/cityscores.js).
// Rerun after changing SCORE_VERSION, DATA_VERSION, cities.json or the NOAA files. Usage: node scripts/city-scores.mjs
import fs from "node:fs";
import path from "node:path";
import { DATA_VERSION, SCORE_VERSION } from "../worker/climate.js";
import { pub, readJson, zipClimate } from "./zip-climate.mjs";

const cities = {};
for (const [zip] of readJson("/data/cities.json")) {
  const place = readJson(`/data/zips/${zip.slice(0, 3)}.json`)?.[zip];
  const c = place && (await zipClimate(zip, place[0], place[1]));
  if (!c) continue;
  const { great, nice, poor } = c.counts.year;
  cities[zip] = {
    avg: Math.round(c.days.score.reduce((x, y) => x + y, 0) / c.days.score.length),
    nice: great + nice, great, poor, best: c.best, months: c.months.map((m) => m.score),
  };
}
fs.writeFileSync(path.join(pub, "data/city-scores.json"), JSON.stringify({ version: `${SCORE_VERSION}.${DATA_VERSION}`, cities }));
console.log(Object.keys(cities).length, "cities");
