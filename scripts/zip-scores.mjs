// Scores every zip with NOAA data the way its page does (scripts/zip-climate.mjs), for the map and YEAR_PERCENTILES.
// One line per zip: [zip, lat, lon, year-round score as the page shows it, 12 monthly scores, the unrounded year-round score].
// Usage: node scripts/zip-scores.mjs [shard-start] [shard-end] > out.jsonl
import fs from "node:fs";
import path from "node:path";
import { jsonCache, pub, readJson, zipClimate } from "./zip-climate.mjs";

const shards = fs.readdirSync(path.join(pub, "data/zips")).map((f) => f.slice(0, 3)).sort();
const [a = "000", b = "999"] = process.argv.slice(2);
for (const s of shards.filter((s) => s >= a && s <= b)) {
  for (const [zip, [lat, lon]] of Object.entries(readJson(`/data/zips/${s}.json`) || {})) {
    const c = await zipClimate(zip, lat, lon);
    if (!c) continue;
    // The page shows the average of the days' (rounded) scores, rounded (public/app.js average).
    const exact = c.days.score.reduce((x, y) => x + y, 0) / c.days.score.length;
    console.log(JSON.stringify([zip, lat, lon, Math.round(exact), c.months.map((m) => m.score), Math.round(exact * 100) / 100]));
  }
  jsonCache.clear();
}
