// WeatherHub Worker: serves the static site, plus GET /api/climate?zip=98101.
// The climate for a zip code comes from 10 years of Open-Meteo history (ERA5), averaged into
// one year and scored.
//
// Open-Meteo bills long requests as many calls (about 1 call per 2 weeks of data, so ~260 per
// lookup), and its free tier allows 600 a minute and 10,000 a day. So results are stored per ERA5
// grid cell (0.25°, about 25 km): every zip in the same cell shares one lookup. With the optional
// CLIMATE KV namespace bound, a cell is fetched once ever; without it, the edge cache keeps each
// zip's answer for 30 days at each Cloudflare location.

import { buildClimate, DAILY_VARS, SCORE_VERSION } from "./climate.js";

const ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive";
const YEARS = 10;
const CACHE_SECONDS = 30 * 24 * 3600;
const GRID = 0.25; // ERA5 resolution in degrees

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/climate") {
      try {
        return await climate(request, url, env, ctx);
      } catch (err) {
        console.error("climate failed", err);
        return json({ error: "Something went wrong loading the weather data. Please try again." }, 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};

async function climate(request, url, env, ctx) {
  const zip = (url.searchParams.get("zip") || "").trim();
  if (!/^\d{5}$/.test(zip)) return json({ error: "Enter a 5-digit US zip code." }, 400);

  // Cache key ignores any other query params, and changes when the score formula does.
  const cacheKey = new Request(`${url.origin}/api/climate?zip=${zip}&v=${SCORE_VERSION}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;

  const place = await lookupZip(zip, url, env);
  if (!place) return json({ error: `We couldn't find zip code ${zip}. Try a nearby one.` }, 404);
  const [lat, lon, city, state] = place;

  const lastYear = new Date().getUTCFullYear() - 1;
  const cellLat = snap(lat);
  const cellLon = snap(lon);
  const kvKey = `v${SCORE_VERSION}:${lastYear}:${cellLat.toFixed(2)},${cellLon.toFixed(2)}`;
  const stored = env.CLIMATE ? await env.CLIMATE.get(kvKey, "json") : null;
  if (stored) return respond(cacheKey, ctx, zip, { city, state, lat, lon }, stored);

  const params = new URLSearchParams({
    latitude: String(cellLat),
    longitude: String(cellLon),
    start_date: `${lastYear - YEARS + 1}-01-01`,
    end_date: `${lastYear}-12-31`,
    daily: DAILY_VARS.join(","),
    models: "era5",
    timezone: "auto",
  });
  const upstream = await fetch(`${ARCHIVE_URL}?${params}`, { headers: { "User-Agent": "WeatherHub" } });
  if (!upstream.ok) {
    console.error("open-meteo", upstream.status, await upstream.text());
    const busy = upstream.status === 429;
    return json(
      { error: busy ? "The weather service is busy. Please try again in a minute." : "The weather service didn't respond. Please try again." },
      503
    );
  }
  const data = await upstream.json();
  const cell = { elevation: data.elevation, years: [lastYear - YEARS + 1, lastYear], ...buildClimate(data.daily) };
  if (env.CLIMATE) ctx.waitUntil(env.CLIMATE.put(kvKey, JSON.stringify(cell)));
  return respond(cacheKey, ctx, zip, { city, state, lat, lon }, cell);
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
