// Right after a formula change: pages use the bundled current scores for cities the cron hasn't rebuilt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DATA_VERSION, SCORE_VERSION } from "../climate.js";
import { currentCell, currentRow, currentScores, yearScore } from "../cityscores.js";
import { loadedCities, storedCell } from "../pages.js";

const PUBLIC = new URL("../../public/", import.meta.url);
const file = JSON.parse(await readFile(new URL("data/city-scores.json", PUBLIC)));
const ASSETS = { fetch: async (req) => new Response(await readFile(new URL(new URL(req.url).pathname.slice(1), PUBLIC))) };
const NOW = `${SCORE_VERSION}.${DATA_VERSION}`;
const month = [20, 10, 5, 50, 30, 40, 99, 0]; // score 99 is the old one
const summary = JSON.stringify({ m: Array(12).fill(month), wind: 10, best: { start: 0, end: 9, peak: 4, score: 99 } });
const row = (zip, city, state, version, avg) => ({ zip, city, state, version, avg, nice: 200, great: 150, poor: 10, updated: 1, summary });

test("the bundled scores are for the current formula and cover every big city", async () => {
  assert.equal(file.version, NOW, "run node scripts/city-scores.mjs");
  const cities = JSON.parse(await readFile(new URL("data/cities.json", PUBLIC)));
  assert.deepEqual(cities.map((c) => c[0]).filter((z) => !file.cities[z]), []);
});

test("rankings never mix old and new scores", async () => {
  const rows = [row("60608", "Chicago", "IL", "2.5", 99), row("92101", "San Diego", "CA", NOW, 84), row("00000", "Nowhere", "IL", "2.5", 98)];
  const env = { ASSETS, DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: rows }) }) }) } };
  const got = await loadedCities(env);
  assert.deepEqual(got.map((c) => c.city), ["San Diego", "Chicago"], "ranked by current scores; a city without one is left out");
  const chicago = got[1];
  assert.equal(chicago.avg, file.cities["60608"].avg);
  assert.equal(chicago.great, file.cities["60608"].great);
  assert.deepEqual(chicago.summary.m.map((m) => m[6]), file.cities["60608"].months);
  assert.equal(chicago.summary.m[0][0], 20, "the weather itself is unchanged");
});

test("a city guide shows an older stored year with current scores", async () => {
  const old = { months: Array(12).fill({ hi: 20, score: 99 }), days: { score: Array(365).fill(99) }, best: {}, years: [2016, 2025] };
  const env = { ASSETS, CLIMATE: { get: async (k) => (k.startsWith("v2.5:") ? old : null) } };
  const cell = await storedCell(env, "60608", 41.85, -87.67);
  assert.equal(yearScore(cell), file.cities["60608"].avg);
  assert.deepEqual(cell.months.map((m) => m.score), file.cities["60608"].months);
  assert.equal(cell.months[0].hi, 20);
  assert.equal(currentCell(old, undefined), null);
  assert.equal(currentRow({ zip: "1", version: NOW, avg: 5 }, {}).avg, 5);
  assert.ok((await currentScores(env))["60608"]);
});
