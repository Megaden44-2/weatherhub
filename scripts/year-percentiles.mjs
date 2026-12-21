// Prints YEAR_PERCENTILES for public/score.js: the year-round average score at every 5th percentile
// of US zip codes. Reads the output of scripts/zip-scores.mjs (one [zip, lat, lon, year, months, exact] per line).
// Usage: node scripts/zip-scores.mjs > out.jsonl && node scripts/year-percentiles.mjs out.jsonl
import fs from "node:fs";

const avgs = fs.readFileSync(process.argv[2], "utf8").trim().split("\n").map((l) => JSON.parse(l)[5])
  .filter(Number.isFinite).sort((a, b) => a - b);
const at = (q) => avgs[Math.round(q * (avgs.length - 1))];
console.log(JSON.stringify(Array.from({ length: 21 }, (_, i) => Math.round(at(i / 20) * 10) / 10)));
