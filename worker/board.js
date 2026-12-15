// The top 10 leaderboard. Every place lives in the D1 table `board`, one row per weather grid
// cell (zip codes in the same ~25 km cell have the same weather). Rows come from two sources:
// - "city": a cron every 5 minutes loads public/data/cities.json (the ~300 biggest US cities) one
//   by one, so each run stays well inside the Worker's CPU limit;
// - "search": any zip anyone looks up joins too.
// Each row keeps the standard score and 52 weekly samples of the score inputs, so the page can
// re-rank everything with personalized weights without asking the server. The `extras` column adds
// 52 weekly samples of typical air quality (AQI, or null with no monitor nearby) and estimated pollen.

import { SCORE_VERSION, DATA_VERSION, SHOWN_VERSIONS } from "./climate.js";
import { NOAA_LAST } from "./noaa.js";
import { cToF, kmhToMph } from "../public/score.js";
import { estimatePollen } from "../public/pollen.js";
import { cityName } from "../public/visit.js";
import { EXTRAS_VERSION, loadAir, nearestAir } from "./air.js";

const VERSION = `${SCORE_VERSION}.${DATA_VERSION}`;
const BOARD_SECONDS = 600; // new places show up within 10 minutes

let ready = null;
function init(db) {
  ready ??= db.prepare(`CREATE TABLE IF NOT EXISTS board (
      cell TEXT PRIMARY KEY,
      zip TEXT NOT NULL,
      city TEXT,
      state TEXT,
      source TEXT NOT NULL,
      version TEXT NOT NULL,
      last_year INTEGER NOT NULL,
      avg INTEGER NOT NULL,
      peak INTEGER NOT NULL,
      nice INTEGER,
      poor INTEGER,
      inputs TEXT NOT NULL,
      updated INTEGER NOT NULL)`).run()
    // Added after launch: existing tables get the column, new ones already have it after this.
    .then(() => db.prepare("ALTER TABLE board ADD COLUMN extras TEXT").run().catch(() => {}))
    .then(() => db.prepare("ALTER TABLE board ADD COLUMN great INTEGER").run().catch(() => {}))
    .then(() => db.prepare("ALTER TABLE board ADD COLUMN summary TEXT").run().catch(() => {}))
    .catch((e) => {
      ready = null;
      throw e;
    });
  return ready;
}

// Weekly samples of air quality and estimated pollen for a cell. `key` is the cell's "lat,lon".
export async function sampleExtras(env, key, days) {
  const [lat, lon] = key.split(",").map(Number);
  const air = nearestAir(await loadAir(env), lat, lon);
  const pollen = estimatePollen(days).total;
  const pick = (arr) => Array.from({ length: 52 }, (_, k) => Math.round(arr[3 + 7 * k]));
  // The last entry marks how these were made, so the cron can refresh rows when that changes.
  return JSON.stringify([air ? pick(air.daily) : null, pick(pollen), EXTRAS_VERSION]);
}

// Rows from before air quality and pollen (or the great-day count) were added, or made the older
// way: fill in a few per run from the stored cells.
export async function backfillExtras(env, limit = 20) {
  if (!env.DB || !env.CLIMATE) return 0;
  await init(env.DB);
  const { results } = await env.DB.prepare(
    `SELECT cell, zip, version, last_year FROM board WHERE (extras IS NULL OR extras NOT LIKE ? OR great IS NULL OR summary IS NULL)
      AND version IN (${SHOWN_VERSIONS.map(() => "?").join(",")}) LIMIT ?`
  ).bind(`%,${EXTRAS_VERSION}]`, ...SHOWN_VERSIONS, limit).all();
  const updates = [];
  for (const r of results) {
    // Results are stored per zip (since version 1.3).
    const kvKey = `v${r.version}:${r.last_year}:${r.cell}:${r.zip}`;
    const cell = await env.CLIMATE.get(kvKey, "json");
    if (!cell) continue;
    updates.push(env.DB.prepare("UPDATE board SET extras = ?, great = ?, summary = ? WHERE cell = ?")
      .bind(await sampleExtras(env, r.cell, cell.days), cell.counts ? cell.counts.year.great : null, summarize(cell), r.cell));
  }
  if (updates.length) await env.DB.batch(updates);
  return updates.length;
}

// Weekly samples (days 3, 10, ... 360) of feels-like high °F, dew point °F, wet-day %, cloud %,
// wind mph, rounded. The inputs are already smoothed over 31 days, so weekly loses almost nothing.
export function sampleInputs(days) {
  const pick = (arr, conv) => Array.from({ length: 52 }, (_, k) => Math.round(conv(arr[3 + 7 * k] ?? 0)));
  const same = (v) => v;
  return [pick(days.feels, cToF), pick(days.dew, cToF), pick(days.wet, same), pick(days.cloud, same), pick(days.wind, kmhToMph)];
}

// The month figures the ranking pages (worker/rankings.js) need, so a ranking reads one D1 query
// instead of every city's full year from KV. Metric, as stored: per month [high °C, low °C,
// dew point °C, precipitation mm, wet-day %, cloud %, score, snowfall cm]; wind km/h.
// null for a cell without month figures, so one odd cell never stops the cron.
export function summarize(cell) {
  if (!Array.isArray(cell?.months) || cell.months.length !== 12) return null;
  const m = cell.months.map((x) => [x.hi, x.lo, x.dew, x.precip, x.wet, x.cloud, x.score, x.snow || 0]);
  return JSON.stringify({ m, wind: cell.year?.wind ?? 0, best: cell.best ?? null });
}

function row(cell) {
  const avg = Math.round(cell.days.score.reduce((a, b) => a + b, 0) / cell.days.score.length);
  return {
    avg,
    peak: cell.best.score,
    nice: cell.counts ? cell.counts.year.great + cell.counts.year.nice : null,
    great: cell.counts ? cell.counts.year.great : null,
    poor: cell.counts ? cell.counts.year.poor : null,
    inputs: JSON.stringify(sampleInputs(cell.days)),
    summary: summarize(cell),
  };
}


// Adds a place (or refreshes it when its stored data is out of date). A searched zip never
// replaces a city's name for the same cell.
export async function recordPlace(env, place, got) {
  await init(env.DB);
  const r = row(got.cell);
  const extras = await sampleExtras(env, got.key, got.cell.days);
  await env.DB.prepare(`INSERT INTO board (cell, zip, city, state, source, version, last_year, avg, peak, nice, poor, inputs, updated, extras, great, summary)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
      ON CONFLICT(cell) DO UPDATE SET
        zip = CASE WHEN board.source = 'city' AND excluded.source = 'search' THEN board.zip ELSE excluded.zip END,
        city = CASE WHEN board.source = 'city' AND excluded.source = 'search' THEN board.city ELSE excluded.city END,
        state = CASE WHEN board.source = 'city' AND excluded.source = 'search' THEN board.state ELSE excluded.state END,
        source = CASE WHEN board.source = 'city' THEN 'city' ELSE excluded.source END,
        version = excluded.version, last_year = excluded.last_year, avg = excluded.avg, peak = excluded.peak,
        nice = excluded.nice, poor = excluded.poor, inputs = excluded.inputs, updated = excluded.updated, extras = excluded.extras, great = excluded.great,
        summary = excluded.summary
      WHERE board.version != excluded.version OR board.last_year != excluded.last_year OR excluded.source = 'city' OR board.extras IS NULL
        OR board.great IS NULL OR board.summary IS NULL`)
    .bind(got.key, place.zip, place.city || "", place.state || "", place.source, VERSION, got.lastYear,
      r.avg, r.peak, r.nice, r.poor, r.inputs, Date.now(), extras, r.great, r.summary)
    .run();
}

// Cron: load cities until one has to be built from the NOAA files (~10 ms of CPU), then stop.
// Cities already stored in KV (someone looked them up) cost almost nothing, so several can go in one run.
export async function seedNext(env, ctx, getCell) {
  if (!env.DB) return;
  await init(env.DB);
  const filled = await backfillExtras(env);
  if (filled) console.log("added air and pollen to", filled, "places");
  // A place from before the switch to NOAA data: rebuild it (one per run, ~10 ms of CPU).
  const old = await env.DB.prepare("SELECT zip, city, state, source FROM board WHERE version != ? LIMIT 1").bind(VERSION).first();
  if (old) {
    const shard = await env.ASSETS.fetch(new Request(`https://assets.local/data/zips/${old.zip.slice(0, 3)}.json`));
    const place = shard.ok ? (await shard.json())[old.zip] : null;
    const got = place ? await getCell(env, ctx, { zip: old.zip, lat: place[0], lon: place[1] }) : { error: true };
    if (got.error) {
      // No NOAA data for it (Guam, say): drop it rather than retry every run.
      await env.DB.prepare("DELETE FROM board WHERE zip = ? AND version != ?").bind(old.zip, VERSION).run();
      console.log("dropped old place", old.zip);
    } else {
      await recordPlace(env, { zip: old.zip, city: old.city, state: old.state, source: old.source }, got);
      console.log("rebuilt old place", old.zip, old.city, got.fresh ? "(built)" : "(from KV)");
    }
    if (!got.error && got.fresh) return;
  }
  const res = await env.ASSETS.fetch(new Request("https://assets.local/data/cities.json"));
  const cities = await res.json();
  const lastYear = NOAA_LAST;
  const done = new Set(
    (await env.DB.prepare("SELECT zip FROM board WHERE source = 'city' AND version = ? AND last_year = ?").bind(VERSION, lastYear).all())
      .results.map((r) => r.zip)
  );
  for (const [zip, city, state] of cities) {
    if (done.has(zip)) continue;
    const shard = await env.ASSETS.fetch(new Request(`https://assets.local/data/zips/${zip.slice(0, 3)}.json`));
    const place = shard.ok ? (await shard.json())[zip] : null;
    if (!place) continue;
    const got = await getCell(env, ctx, { zip, lat: place[0], lon: place[1] });
    if (got.error) {
      console.error("seed", zip, got.error.status);
      return;
    }
    await recordPlace(env, { zip, city, state, source: "city" }, got);
    console.log("seeded", zip, city, state, got.fresh ? "(fetched)" : "(from KV)");
    if (got.fresh) return;
  }
}

// GET /api/leaderboard: every place with current data, best first by the standard score.
export async function leaderboard(request, url, env, ctx) {
  const json = (body, status = 200, headers = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
  if (!env.DB) return json({ places: [], total: 0 });
  const cacheKey = new Request(`${url.origin}/api/leaderboard?v=${VERSION}.x3`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;
  await init(env.DB);
  const lastYear = NOAA_LAST;
  const { results } = await env.DB.prepare(
    `SELECT zip, city, state, source, avg, peak, nice, great, poor, inputs, extras FROM board
      WHERE version IN (${SHOWN_VERSIONS.map(() => "?").join(",")}) AND last_year = ? ORDER BY avg DESC`
  ).bind(...SHOWN_VERSIONS, lastYear).all();
  const places = results.map((r) => ({
    zip: r.zip, city: r.city && cityName(r.city), state: r.state, city_seed: r.source === "city",
    avg: r.avg, peak: r.peak, nice: r.nice, great: r.great, poor: r.poor, inputs: JSON.parse(r.inputs),
    extras: r.extras ? JSON.parse(r.extras) : null,
  }));
  const response = json({ total: places.length, cities: places.filter((p) => p.city_seed).length, places }, 200,
    { "Cache-Control": `public, max-age=${BOARD_SECONDS}` });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}
