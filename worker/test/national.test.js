// How the country's big cities score each day, from the forecasts the cron keeps in D1.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../index.js";
import { nationalTick, scoresByDate, MIN_CITIES } from "../national.js";
import { percentBelow } from "../../public/live.js";
import { fakeD1, fakeOutside } from "./fakes.js";

const PUBLIC = new URL("../../public/", import.meta.url);
const ASSETS = { fetch: async (req) => new Response(await readFile(new URL(new URL(req.url).pathname.slice(1), PUBLIC))) };
const cities = JSON.parse(await readFile(new URL("data/live-cities.json", PUBLIC)));
const NOW = Date.now();
const date = new Date(NOW).toISOString().slice(0, 10);
const forecast = (hi) => ({ days: { date: [date], hi: [hi], lo: [12], dew: [5], pop: [0], precip: [0], cloud: [20], wind: [8] } });

const DB = fakeD1(); // one for the file: alerts.js makes its tables once per process
let env, waits;
const ctx = { waitUntil: (p) => waits.push(p) };
beforeEach(() => {
  waits = [];
  env = { ASSETS, DB };
  const cached = new Map();
  globalThis.caches = { default: { match: async (r) => cached.get(r.url)?.clone(), put: async (r, res) => cached.set(r.url, res) } };
  globalThis.fetch = async (url) => fakeOutside(url);
});

test("each cron run refreshes the next few cities, and a round covers them all", async () => {
  await nationalTick(env, NOW);
  await nationalTick(env, NOW + 900e3);
  const zips = DB.sql.prepare("SELECT zip FROM forecasts").all().map((r) => r.zip);
  assert.equal(zips.length, 6);
  assert.ok(zips.every((z) => cities.some((c) => c[0] === z)));
});

test("/api/national lists the cities' scores for each day, once enough have a forecast", async () => {
  DB.sql.exec("DELETE FROM forecasts");
  const add = DB.sql.prepare("INSERT OR REPLACE INTO forecasts (zip, fetched, data) VALUES (?, ?, ?)");
  cities.slice(0, 60).forEach((c, i) => add.run(c[0], NOW, JSON.stringify(forecast(i / 2))));
  add.run("00000", NOW, JSON.stringify(forecast(22))); // a saved place's forecast isn't a big city's
  add.run(cities[70][0], NOW - 48 * 3600e3, JSON.stringify(forecast(22))); // too old
  const res = await worker.fetch(new Request("https://fairweather.megaden.cc/api/national"), env, ctx);
  assert.equal(res.status, 200);
  const scores = (await res.json()).days[date];
  assert.equal(scores.length, 60);
  assert.ok(scores.every((s, i) => i === 0 || s >= scores[i - 1]), "sorted");
});

test("too few cities is no comparison, and a percentile counts half of ties", () => {
  assert.deepEqual(scoresByDate(Array.from({ length: MIN_CITIES - 1 }, () => forecast(20)), date), {});
  assert.equal(percentBelow([10, 20, 30, 40], 35), 75);
  assert.equal(percentBelow([10, 20, 20, 40], 20), 50);
});
