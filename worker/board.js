// The top 10 leaderboard. Every place lives in the D1 table `board`, one row per zip code. The
// key column `cell` is "<grid cell>:<zip>" ("47.50,-122.25:98101"): each zip has its own NOAA
// climate, so nearby zips in one ~25 km grid cell no longer share a row. Rows from before that
// were keyed by the grid cell alone ("47.50,-122.25"), and nearby cities overwrote each other
// (New York and Jersey City, Houston and Pasadena); the cron rebuilds those (legacyRows). Rows
// come from two sources:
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

// A row's key, and the grid cell ("lat,lon") inside one.
export const rowKey = (cell, zip) => `${cell}:${zip}`;
const cellOf = (key) => key.split(":")[0];
const LEGACY = "cell NOT LIKE '%:%'";

// Weekly samples of air quality and estimated pollen for a cell. `key` is the cell's "lat,lon".
export async function sampleExtras(env, key, days) {
  const [lat, lon] = cellOf(key).split(",").map(Number);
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
    const kvKey = `v${r.version}:${r.last_year}:${cellOf(r.cell)}:${r.zip}`;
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


// Adds a place (or refreshes it when its stored data is out of date). Searching a city's own zip
// never replaces the city's name. Also drops the old grid-cell row for the same cell, if any.
export async function recordPlace(env, place, got) {
  await init(env.DB);
  const r = row(got.cell);
  const extras = await sampleExtras(env, got.key, got.cell.days);
  const insert = env.DB.prepare(`INSERT INTO board (cell, zip, city, state, source, version, last_year, avg, peak, nice, poor, inputs, updated, extras, great, summary)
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
    .bind(rowKey(got.key, place.zip), place.zip, place.city || "", place.state || "", place.source, VERSION, got.lastYear,
      r.avg, r.peak, r.nice, r.poor, r.inputs, Date.now(), extras, r.great, r.summary);
  await env.DB.batch([insert, env.DB.prepare("DELETE FROM board WHERE cell = ?").bind(got.key)]);
}

// Old rows rebuilt per cron run at most: each costs a few reads when its zip is already in KV.
const LEGACY_PER_RUN = 8;

// Cron: load cities until one has to be built from the NOAA files (~10 ms of CPU), then stop.
// Cities already stored in KV (someone looked them up) cost almost nothing, so several can go in one run.
export async function seedNext(env, ctx, getCell) {
  if (!env.DB) return;
  await init(env.DB);
  const filled = await backfillExtras(env);
  if (filled) console.log("added air and pollen to", filled, "places");
  // Places from before the switch to NOAA data, or keyed by grid cell only: rebuild each from its
  // own zip. Stops after the first one that has to be built (~10 ms of CPU).
  const { results: old } = await env.DB.prepare(`SELECT cell, zip, city, state, source FROM board WHERE version != ? OR ${LEGACY} LIMIT ?`)
    .bind(VERSION, LEGACY_PER_RUN).all();
  for (const o of old) {
    const shard = await env.ASSETS.fetch(new Request(`https://assets.local/data/zips/${o.zip.slice(0, 3)}.json`));
    const place = shard.ok ? (await shard.json())[o.zip] : null;
    const got = place ? await getCell(env, ctx, { zip: o.zip, lat: place[0], lon: place[1] }) : { error: true };
    if (got.error) {
      // No NOAA data for it (Guam, say): drop it rather than retry every run.
      await env.DB.prepare("DELETE FROM board WHERE cell = ?").bind(o.cell).run();
      console.log("dropped old place", o.zip);
      continue;
    }
    await recordPlace(env, { zip: o.zip, city: o.city, state: o.state, source: o.source }, got);
    // recordPlace drops the old row when its key is this zip's grid cell; any other old key goes here.
    await env.DB.prepare(`DELETE FROM board WHERE cell = ? AND (version != ? OR ${LEGACY})`).bind(o.cell, VERSION).run();
    console.log("rebuilt old place", o.zip, o.city, got.fresh ? "(built)" : "(from KV)");
    if (got.fresh) return;
  }
  const res = await env.ASSETS.fetch(new Request("https://assets.local/data/cities.json"));
  const cities = await res.json();
  const lastYear = NOAA_LAST;
  const done = new Set(
    (await env.DB.prepare(`SELECT zip FROM board WHERE source = 'city' AND version = ? AND last_year = ? AND NOT (${LEGACY})`)
      .bind(VERSION, lastYear).all()).results.map((r) => r.zip)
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
  const cacheKey = new Request(`${url.origin}/api/leaderboard?v=${VERSION}.x5`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;
  await init(env.DB);
  const lastYear = NOAA_LAST;
  const { results } = await env.DB.prepare(
    `SELECT zip, city, state, source, avg, peak, nice, great, poor, inputs, extras FROM board
      WHERE version IN (${SHOWN_VERSIONS.map(() => "?").join(",")}) AND last_year = ? ORDER BY avg DESC`
  ).bind(...SHOWN_VERSIONS, lastYear).all();
  // One entry per place name: a big city's own row wins over searched zips in the same city, and
  // among searched zips the best one (rows come best first).
  const named = new Set(results.filter((r) => r.source === "city").map((r) => `${cityName(r.city)}|${r.state}`));
  const places = [];
  for (const r of results) {
    const name = `${cityName(r.city)}|${r.state}`;
    if (r.source !== "city") {
      if (named.has(name)) continue;
      named.add(name);
    } else if (places.some((p) => p.city_seed && p.zip === r.zip)) continue; // old and new row during the upgrade
    places.push({
      zip: r.zip, city: r.city && cityName(r.city), state: r.state, city_seed: r.source === "city",
      avg: r.avg, peak: r.peak, nice: r.nice, great: r.great, poor: r.poor, inputs: JSON.parse(r.inputs),
      extras: r.extras ? JSON.parse(r.extras) : null,
    });
  }
  const response = json({ total: places.length, cities: places.filter((p) => p.city_seed).length, places }, 200,
    { "Cache-Control": `public, max-age=${BOARD_SECONDS}` });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}
