// WeatherHub Worker: serves the static site, plus GET /api/climate?zip=98101.
// The climate for a zip code comes from 10 years of Open-Meteo history (ERA5), averaged into
// one year and scored.
//
// Open-Meteo bills long requests as many calls (about 1 call per 2 weeks of data, so ~260 per
// lookup), and its free tier allows 600 a minute and 10,000 a day. So results are stored per ERA5
// grid cell (0.25°, about 25 km): every zip in the same cell shares one lookup. With the optional
// CLIMATE KV namespace bound, a cell is fetched once ever; without it, the edge cache keeps each
// zip's answer for 30 days at each Cloudflare location.

import { accounts } from "./accounts.js";
import { leaderboard, recordPlace, seedNext } from "./board.js";
import { pages } from "./pages.js";
import { buildClimate, buildRecent, DAILY_VARS, DATA_VERSION, SCORE_VERSION } from "./climate.js";
import { EXTRAS_VERSION, withExtras } from "./air.js";

const ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive";
const YEARS = 10;
const CACHE_SECONDS = 30 * 24 * 3600;
const RECENT_SECONDS = 6 * 3600; // this year so far: refreshed a few times a day
const GRID = 0.25; // ERA5 resolution in degrees

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const account = await accounts(request, env);
    if (account) return account;
    const handler = { "/api/climate": climate, "/api/recent": recent, "/api/leaderboard": leaderboard }[url.pathname];
    if (handler) {
      try {
        return await handler(request, url, env, ctx);
      } catch (err) {
        console.error(url.pathname, "failed", err);
        return json({ error: "Something went wrong loading the weather data. Please try again." }, 500);
      }
    }
    try {
      const page = await pages(request, url, env, ctx);
      if (page) return page;
    } catch (err) {
      console.error(url.pathname, "page failed", err);
      return new Response("Something went wrong. Please try again.", { status: 500 });
    }
    return env.ASSETS.fetch(request);
  },

  // Hourly cron (wrangler.jsonc): loads the next big city onto the leaderboard.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(seedNext(env, ctx, getCell).catch((err) => console.error("seed failed", err)));
  },
};

async function climate(request, url, env, ctx) {
  const zip = (url.searchParams.get("zip") || "").trim();
  if (!/^\d{5}$/.test(zip)) return json({ error: "Enter a 5-digit US zip code." }, 400);

  // Cache key ignores any other query params, and changes when the score formula does.
  const cacheKey = new Request(`${url.origin}/api/climate?zip=${zip}&v=${SCORE_VERSION}.${DATA_VERSION}.${EXTRAS_VERSION}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;

  const place = await lookupZip(zip, url, env);
  if (!place) return json({ error: `We couldn't find zip code ${zip}. Try a nearby one.` }, 404);
  const [lat, lon, city, state] = place;

  const got = await getCell(env, ctx, lat, lon);
  if (got.error) return got.error;
  if (env.DB) ctx.waitUntil(recordPlace(env, { zip, city, state, lat, lon, source: "search" }, got).catch((err) => console.error("board", err)));
  return respond(cacheKey, ctx, zip, { city, state, lat, lon }, await withExtras(env, got.cell, lat, lon));
}

// The averaged year for the 0.25° grid cell around lat, lon: from KV, or fetched and stored.
// Returns { cell, key, lastYear, fresh } or { error: Response }.
export async function getCell(env, ctx, lat, lon) {
  const lastYear = new Date().getUTCFullYear() - 1;
  const cellLat = snap(lat);
  const cellLon = snap(lon);
  const key = `${cellLat.toFixed(2)},${cellLon.toFixed(2)}`;
  const kvKey = `v${SCORE_VERSION}.${DATA_VERSION}:${lastYear}:${key}`;
  const stored = env.CLIMATE ? await env.CLIMATE.get(kvKey, "json") : null;
  if (stored) return { cell: stored, key, lastYear, fresh: false };

  const params = new URLSearchParams({
    latitude: String(cellLat),
    longitude: String(cellLon),
    start_date: `${lastYear - YEARS + 1}-01-01`,
    end_date: `${lastYear}-12-31`,
    daily: DAILY_VARS.join(","),
    models: "era5",
    timezone: "auto",
  });
  const upstream = await archive(params);
  if (upstream.error) return { error: upstream.error };
  const data = upstream.data;
  const cell = { elevation: data.elevation, years: [lastYear - YEARS + 1, lastYear], ...buildClimate(data.daily, cellLat, data.elevation) };
  if (env.CLIMATE) ctx.waitUntil(env.CLIMATE.put(kvKey, JSON.stringify(cell)));
  return { cell, key, lastYear, fresh: true };
}

// GET /api/recent?zip=98101: this calendar year so far, to lay over the averages.
async function recent(request, url, env, ctx) {
  const zip = (url.searchParams.get("zip") || "").trim();
  if (!/^\d{5}$/.test(zip)) return json({ error: "Enter a 5-digit US zip code." }, 400);
  const today = new Date().toISOString().slice(0, 10);
  const cacheKey = new Request(`${url.origin}/api/recent?zip=${zip}&d=${today}&v=${SCORE_VERSION}.${DATA_VERSION}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;

  const place = await lookupZip(zip, url, env);
  if (!place) return json({ error: `We couldn't find zip code ${zip}.` }, 404);
  const cellLat = snap(place[0]);
  const cellLon = snap(place[1]);
  const year = Number(today.slice(0, 4));
  const kvKey = `recent:v${SCORE_VERSION}.${DATA_VERSION}:${today}:${cellLat.toFixed(2)},${cellLon.toFixed(2)}`;
  let body = env.CLIMATE ? await env.CLIMATE.get(kvKey, "json") : null;
  if (!body) {
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    if (yesterday < `${year}-01-01`) {
      body = { year, through: null, days: {}, precip: [], counts: null };
    } else {
      const upstream = await archive(new URLSearchParams({
        latitude: String(cellLat),
        longitude: String(cellLon),
        start_date: `${year}-01-01`,
        end_date: yesterday,
        daily: DAILY_VARS.join(","),
        models: "era5",
        timezone: "auto",
      }));
      if (upstream.error) return upstream.error;
      body = { year, ...buildRecent(upstream.data.daily, cellLat, upstream.data.elevation) };
    }
    if (env.CLIMATE) ctx.waitUntil(env.CLIMATE.put(kvKey, JSON.stringify(body), { expirationTtl: 2 * 86400 }));
  }
  const response = json({ zip, ...body }, 200, { "Cache-Control": `public, max-age=${RECENT_SECONDS}` });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

// One Open-Meteo archive request. Returns { data } or { error: Response }.
async function archive(params) {
  const upstream = await fetch(`${ARCHIVE_URL}?${params}`, { headers: { "User-Agent": "WeatherHub" } });
  if (!upstream.ok) {
    console.error("open-meteo", upstream.status, await upstream.text());
    const busy = upstream.status === 429;
    return {
      error: json(
        { error: busy ? "The weather service is busy. Please try again in a minute." : "The weather service didn't respond. Please try again." },
        503
      ),
    };
  }
  return { data: await upstream.json() };
}

function respond(cacheKey, ctx, zip, place, cell) {
  const { elevation, ...climate } = cell;
  const body = { zip, place: { ...place, elevation }, ...climate };
  const response = json(body, 200, { "Cache-Control": `public, max-age=${CACHE_SECONDS}` });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

const snap = (deg) => Math.round(deg / GRID) * GRID;

// Zip codes live in static files split by their first 3 digits (public/data/zips/981.json).
async function lookupZip(zip, url, env) {
  const res = await env.ASSETS.fetch(new Request(`${url.origin}/data/zips/${zip.slice(0, 3)}.json`));
  if (!res.ok) return null;
  const shard = await res.json();
  return shard[zip] || null;
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}
