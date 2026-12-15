// Fairweather Worker: serves the static site, plus GET /api/climate?zip=98101.
// The climate for a zip code comes from 10 years (2016-2025) of free NOAA data: daily records from
// the nearest airport stations, shifted to the zip's own temperature normals, with ERA5 cloud cover
// (worker/noaa.js, files built by scripts/build-noaa.py). Rain and snow are then matched to NOAA's
// gauge normals (public/data/precip/), averaged into one year and scored. The zip's averaged year
// is kept in the optional CLIMATE KV namespace and in the edge cache. Nothing here calls Open-Meteo;
// it's still used for this year so far (/api/recent) and the live views until those move too.

import { accounts } from "./accounts.js";
import { leaderboard, recordPlace, seedNext } from "./board.js";
import { pages } from "./pages.js";
import {
  adjustForElevation, applyPrecipFactors, buildClimate, buildRecent, DAILY_VARS, DATA_VERSION, precipFactors, SCORE_VERSION,
  snowFactors, snowTargets, wetCutoffs, withWetCutoffs,
} from "./climate.js";
import { EXTRAS_VERSION, withExtras } from "./air.js";
import { fetchLive, liveError, LIVE_SECONDS } from "./live.js";
import { cronLiveMap, liveMap } from "./livemap.js";
import { ads, withAdsMeta } from "./ads.js";
import { billing } from "./billing.js";
import { omUrl, useOpenMeteoKey } from "./openmeteo.js";
import { NOAA_FIRST, NOAA_LAST, noaaDaily } from "./noaa.js";

const CACHE_SECONDS = 30 * 24 * 3600;
const RECENT_SECONDS = 6 * 3600; // this year so far: refreshed a few times a day
const HOST = "fairweather.megaden.cc";
const OLD_HOST = "weather.megaden.cc";
const GRID = 0.25; // ERA5 resolution in degrees

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // The site was renamed from WeatherHub (weather.megaden.cc) to Fairweather: send the old address,
    // path and query intact, to the new one so links and search rankings carry over.
    if (url.hostname === OLD_HOST) return Response.redirect(`https://${HOST}${url.pathname}${url.search}`, 301);
    // Plain http on the live site: send it to https, where sign-in cookies (Secure, __Host-) work.
    if (url.protocol === "http:" && url.hostname === HOST) return Response.redirect(`https://${HOST}${url.pathname}${url.search}`, 301);
    useOpenMeteoKey(env);
    const adRoute = await ads(request, url, env);
    if (adRoute) return adRoute;
    const billed = await billing(request, env, url);
    if (billed) return billed;
    const account = await accounts(request, env);
    if (account) return account;
    const handler = { "/api/climate": climate, "/api/recent": recent, "/api/today": today, "/api/leaderboard": leaderboard, "/api/where": where, "/api/now": now, "/api/live-map": liveMap }[url.pathname];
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
      if (page) return withAdsMeta(page, env);
    } catch (err) {
      console.error(url.pathname, "page failed", err);
      return new Response("Something went wrong. Please try again.", { status: 500 });
    }
    return withAdsMeta(await env.ASSETS.fetch(request), env);
  },

  // Cron every 5 minutes (wrangler.jsonc): loads the next big city onto the leaderboard. Once an
  // hour (the run at :15) it also refreshes the live map, which calls Open-Meteo.
  async scheduled(event, env, ctx) {
    useOpenMeteoKey(env);
    ctx.waitUntil(seedNext(env, ctx, getCell).catch((err) => console.error("seed failed", err)));
    if (new Date(event.scheduledTime).getUTCMinutes() === 15) {
      ctx.waitUntil(cronLiveMap(env).catch((err) => console.error("live map failed", err)));
    }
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

  const got = await getCell(env, ctx, { zip, lat, lon });
  if (got.error) return got.error;
  if (env.DB) ctx.waitUntil(recordPlace(env, { zip, city, state, lat, lon, source: "search" }, got).catch((err) => console.error("board", err)));
  return respond(cacheKey, ctx, zip, { city, state, lat, lon }, await withExtras(env, got.cell, lat, lon));
}

// The averaged year for a zip, built from NOAA data (worker/noaa.js) with rain and snow matched to
// the zip's NOAA normals. Kept in KV per zip. Returns { cell, key, lastYear, fresh } (fresh: built
// now rather than read from KV) or { error: Response }.
export async function getCell(env, ctx, { zip, lat, lon }) {
  const lastYear = NOAA_LAST;
  const key = cellKey(lat, lon);
  const kvKey = `v${SCORE_VERSION}.${DATA_VERSION}:${lastYear}:${key}:${zip}`;
  const stored = env.CLIMATE ? await env.CLIMATE.get(kvKey, "json") : null;
  if (stored) return { cell: stored, key, lastYear, fresh: false };

  const built = await noaaDaily(zip, lat, (path) => asset(env, path), (path) => assetBytes(env, path));
  if (!built) return { error: json({ error: `There's no weather station near zip code ${zip} yet. Try a nearby zip.` }, 404) };
  const [normals, wetTargets] = (await lookupPrecip(zip, env)) || [];
  const factors = precipFactors(built.daily, normals);
  const snow = snowFactors(built.daily, snowTargets(await asset(env, "/data/snow.json"), lat, lon, built.elevation), factors);
  const scaled = applyPrecipFactors(built.daily, factors, snow);
  const wetMm = wetCutoffs(scaled, wetTargets);
  const cell = {
    elevation: built.elevation,
    years: [NOAA_FIRST, NOAA_LAST],
    source: "noaa",
    stations: built.stations,
    ...buildClimate(withWetCutoffs(scaled, wetMm), snap(lat), built.elevation),
  };
  if (env.CLIMATE) await env.CLIMATE.put(kvKey, JSON.stringify(cell));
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
  const key = cellKey(place[0], place[1]);
  // This year's raw days are kept per cell for the day; the rain correction is per zip, using the
  // factors stored with the zip's averaged year (the page loads that first).
  const kvKey = `recent-raw:${today}:${key}`;
  let raw = env.CLIMATE ? await env.CLIMATE.get(kvKey, "json") : null;
  let body;
  let settled = true;
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  if (yesterday < `${year}-01-01`) {
    body = { year, through: null, days: {}, precip: [], counts: null };
  } else {
    if (!raw) {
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
      raw = { elevation: upstream.data.elevation, daily: upstream.data.daily };
      if (env.CLIMATE) ctx.waitUntil(env.CLIMATE.put(kvKey, JSON.stringify(raw), { expirationTtl: 2 * 86400 }));
    }
    // The zip's averaged year gives the elevation to shift to. Its rain factors (older ERA5-based
    // years only) scale ERA5's rain; years built from NOAA have none, so this year's rain stays as
    // ERA5 has it until this view moves to NOAA data too.
    const averaged = env.CLIMATE ? await env.CLIMATE.get(`v${SCORE_VERSION}.${DATA_VERSION}:${NOAA_LAST}:${key}:${zip}`, "json") : null;
    const factors = averaged?.precipFactors || null;
    const wetMm = averaged?.wetMm || null;
    const daily = adjustForElevation(applyPrecipFactors(raw.daily, factors, averaged?.snowFactors || null), raw.elevation, averaged?.elevation);
    // Without the zip's averaged year yet, rain stays uncorrected: answer, but don't keep it.
    settled = Boolean(averaged) || !env.CLIMATE;
    body = { year, ...buildRecent(withWetCutoffs(daily, wetMm), cellLat, averaged?.elevation ?? raw.elevation) };
  }
  const response = json({ zip, ...body }, 200, { "Cache-Control": `public, max-age=${settled ? RECENT_SECONDS : 60}` });
  if (settled) ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

// GET /api/now?zip=98101: live weather (current conditions, next 24 hours, next 7 days).
// Cached for 10 minutes; the cache key moves on every 10 minutes so answers stay fresh.
async function now(request, url, env, ctx) {
  const zip = (url.searchParams.get("zip") || "").trim();
  if (!/^\d{5}$/.test(zip)) return json({ error: "Enter a 5-digit US zip code." }, 400);
  const slot = Math.floor(Date.now() / (LIVE_SECONDS * 1000));
  const cacheKey = new Request(`${url.origin}/api/now?zip=${zip}&s=${slot}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;
  const place = await lookupZip(zip, url, env);
  if (!place) return json({ error: `We couldn't find zip code ${zip}.` }, 404);
  const [lat, lon, city, state] = place;
  const got = await fetchLive([{ lat, lon }]);
  if (!got.data) return json({ error: liveError(got.status) }, 503);
  const response = json({ zip, place: { city, state, lat, lon }, ...got.data[0] }, 200, { "Cache-Control": `public, max-age=${LIVE_SECONDS}` });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

// GET /api/today?zip=77002: today's forecast at the zip (its own local date), so the Today card can
// show the actual day next to the typical one. Metric units, like the climate. Cached for an hour.
export const FORECAST_VARS = [
  "temperature_2m_max",
  "temperature_2m_min",
  "apparent_temperature_max",
  "precipitation_probability_max",
  "precipitation_sum",
  "snowfall_sum",
  "wind_speed_10m_mean",
  "dew_point_2m_mean",
  "cloud_cover_mean",
  "uv_index_max",
];
async function today(request, url, env, ctx) {
  const zip = (url.searchParams.get("zip") || "").trim();
  if (!/^\d{5}$/.test(zip)) return json({ error: "Enter a 5-digit US zip code." }, 400);
  const hour = new Date().toISOString().slice(0, 13);
  const cacheKey = new Request(`${url.origin}/api/today?zip=${zip}&h=${hour}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;

  const place = await lookupZip(zip, url, env);
  if (!place) return json({ error: `We couldn't find zip code ${zip}.` }, 404);
  const params = new URLSearchParams({
    latitude: String(place[0]),
    longitude: String(place[1]),
    daily: FORECAST_VARS.join(","),
    timezone: "auto",
    forecast_days: "1",
  });
  const upstream = await fetch(omUrl("api", "/v1/forecast", params), { headers: { "User-Agent": "Fairweather" } });
  if (!upstream.ok) {
    console.error("open-meteo forecast", upstream.status, await upstream.text());
    return json({ error: "Today's forecast isn't available right now." }, 503);
  }
  const d = (await upstream.json()).daily || {};
  const v = (key) => {
    const x = d[key]?.[0];
    return typeof x === "number" && !Number.isNaN(x) ? x : null;
  };
  const body = {
    zip,
    date: d.time?.[0] || null,
    hi: v("temperature_2m_max"),
    lo: v("temperature_2m_min"),
    feels: v("apparent_temperature_max"),
    rainChance: v("precipitation_probability_max"),
    precip: v("precipitation_sum"),
    snow: v("snowfall_sum"),
    wind: v("wind_speed_10m_mean"),
    dew: v("dew_point_2m_mean"),
    cloud: v("cloud_cover_mean"),
    uv: v("uv_index_max"),
  };
  if (body.hi == null) return json({ error: "Today's forecast isn't available right now." }, 503);
  const response = json(body, 200, { "Cache-Control": "public, max-age=1800" });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

// One Open-Meteo archive request. Returns { data } or { error: Response }.
async function archive(params) {
  const upstream = await fetch(omUrl("archive-api", "/v1/archive", params), { headers: { "User-Agent": "Fairweather" } });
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
  const { elevation, gridElevation: _g, precipFactors: _f, snowFactors: _s, wetMm: _w, stations: _st, ...climate } = cell;
  const body = { zip, place: { ...place, elevation }, ...climate };
  const response = json(body, 200, { "Cache-Control": `public, max-age=${CACHE_SECONDS}` });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

const snap = (deg) => Math.round(deg / GRID) * GRID;
export const cellKey = (lat, lon) => `${snap(lat).toFixed(2)},${snap(lon).toFixed(2)}`;

async function asset(env, path) {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local${path}`));
  return res.ok ? res.json() : null;
}

async function assetBytes(env, path) {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local${path}`));
  return res.ok ? res.arrayBuffer() : null;
}

// NOAA's normals for a zip: [12 monthly precipitation totals in mm, 12 monthly counts of days
// with 1 mm or more (or null)], or null where there's no data nearby.
async function lookupPrecip(zip, env) {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local/data/precip/${zip.slice(0, 3)}.json`));
  if (!res.ok) return null;
  const shard = await res.json();
  return shard[zip] || null;
}

// GET /api/where: the visitor's own zip code, from the location Cloudflare attaches to each request
// (request.cf, from the IP address), so the home page can open on it. Answers { zip: null } outside
// the US or when Cloudflare can't place the visitor. If the postal code isn't one we have (a PO box
// zip, say), picks the nearest zip with the same first 3 digits. Never cached: it differs per visitor.
async function where(request, url, env) {
  const cf = request.cf || {};
  const noStore = { "Cache-Control": "private, no-store" };
  const postal = String(cf.postalCode || "").trim().slice(0, 5);
  if (cf.country !== "US" || !/^\d{5}$/.test(postal)) return json({ zip: null }, 200, noStore);
  const res = await env.ASSETS.fetch(new Request(`${url.origin}/data/zips/${postal.slice(0, 3)}.json`));
  if (!res.ok) return json({ zip: null }, 200, noStore);
  const shard = await res.json();
  if (shard[postal]) return json({ zip: postal }, 200, noStore);
  const lat = Number(cf.latitude);
  const lon = Number(cf.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return json({ zip: null }, 200, noStore);
  let best = null;
  let bestD = Infinity;
  for (const [zip, [zlat, zlon]] of Object.entries(shard)) {
    const d = (zlat - lat) ** 2 + ((zlon - lon) * Math.cos((lat * Math.PI) / 180)) ** 2;
    if (d < bestD) [best, bestD] = [zip, d];
  }
  return json({ zip: best }, 200, noStore);
}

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
