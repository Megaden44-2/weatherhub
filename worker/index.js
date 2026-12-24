// Fairweather Worker: serves the static site, plus GET /api/climate?zip=98101.
// The climate for a zip code comes from 10 years (2016-2025) of free NOAA data: daily records from
// the nearest airport stations, shifted to the zip's own temperature normals, with satellite cloud cover
// (worker/noaa.js, files built by scripts/build-noaa.py). Rain and snow are then matched to NOAA's
// gauge normals (public/data/precip/), averaged into one year and scored. The zip's averaged year
// is kept in the optional CLIMATE KV namespace and in the edge cache. This year so far comes from
// NOAA's daily records, live weather from the National Weather Service (worker/live.js, nws.js) and
// the live map from NOAA airport reports (worker/livemap.js). Nothing here calls Open-Meteo.

import { accounts } from "./accounts.js";
import { alerts, alertsTick } from "./alerts.js";
import { emailAlerts, emailAlertsTick, weeklyTick } from "./emailalerts.js";
import { leaderboard, recordPlace, seedNext } from "./board.js";
import { notFound, pages, setCellBuilder } from "./pages.js";
import {
  applyPrecipFactors, buildClimate, buildRecent, DATA_VERSION, dayIndex, fillRain, precipFactors, SCORE_VERSION,
  snowFactors, snowTargets, wetCutoffs, withWetCutoffs,
} from "./climate.js";
import { EXTRAS_VERSION, withExtras } from "./air.js";
import { SOURCES_VERSION, yearSources } from "./sources.js";
import { liveError, LIVE_SECONDS, zipLive } from "./live.js";
import { cronLiveMap, liveMap } from "./livemap.js";
import { tidesFor } from "./tides.js";
import { forecastGrid, liveGrid } from "./livegrid.js";
import { national, nationalTick } from "./national.js";
import { ads, withAdsMeta } from "./ads.js";
import { billing } from "./billing.js";
import { placeMeta, withPlaceMeta } from "./placemeta.js";
import { countVisit, isPageView, pruneVisits } from "./stats.js";
import { NOAA_FIRST, NOAA_LAST, noaaDaily, recentDaily } from "./noaa.js";

const CACHE_SECONDS = 30 * 24 * 3600;
const RECENT_SECONDS = 6 * 3600; // this year so far: refreshed a few times a day
const HOST = "fairweather.megaden.cc";
const OLD_HOST = "weather.megaden.cc";
// The root domain only exists for Google AdSense, which approves root domains and reads megaden.cc/ads.txt.
const ROOT_HOST = "megaden.cc";
const GRID = 0.25; // ERA5 resolution in degrees

export default {
  async fetch(request, env, ctx) {
    const response = await handle(request, env, ctx);
    // Cookieless daily visitor count for the owner's stats (worker/stats.js), after the answer is sent.
    if (env.DB && isPageView(request, response)) ctx.waitUntil(countVisit(env, request).catch((err) => console.error("visit count", err)));
    return response;
  },

  // Cron every 5 minutes (wrangler.jsonc): sends due great-day alerts or loads the next big city onto the leaderboard. Once an
  // hour (the run at :15) it also refreshes the live map from NOAA airport reports.
  scheduled,
};

async function handle(request, env, ctx) {
  const url = new URL(request.url);
  // The site was renamed from WeatherHub (weather.megaden.cc) to Fairweather: send the old address,
  // path and query intact, to the new one so links and search rankings carry over.
  if (url.hostname === ROOT_HOST) {
    if (url.pathname === "/ads.txt") return (await ads(request, url, env)) || new Response("Not found\n", { status: 404 });
    return Response.redirect(`https://${HOST}${url.pathname}${url.search}`, 301);
  }
  if (url.hostname === OLD_HOST) return Response.redirect(`https://${HOST}${url.pathname}${url.search}`, 301);
  // Plain http on the live site: send it to https, where sign-in cookies (Secure, __Host-) work.
  if (url.protocol === "http:" && url.hostname === HOST) return Response.redirect(`https://${HOST}${url.pathname}${url.search}`, 301);
  const adRoute = await ads(request, url, env);
  if (adRoute) return adRoute;
  const billed = await billing(request, env, url);
  if (billed) return billed;
  const account = await accounts(request, env);
  if (account) return account;
  const alerted = (await alerts(request, env)) || (await emailAlerts(request, env));
  if (alerted) return alerted;
  const handler = { "/api/climate": climate, "/api/recent": recent, "/api/today": today, "/api/leaderboard": leaderboard, "/api/where": where, "/api/now": now, "/api/live-map": liveMap, "/api/national": national, "/api/forecast-grid": forecastGrid }[url.pathname] || (/^\/api\/live-grid(\/|$)/.test(url.pathname) ? liveGrid : null);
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
    if (page) return url.pathname.startsWith("/embed/") ? page : withAdsMeta(page, env);
  } catch (err) {
    console.error(url.pathname, "page failed", err);
    return new Response("Something went wrong. Please try again.", { status: 500 });
  }
  const file = await env.ASSETS.fetch(request);
  // An address with nothing behind it: a real page for people, the bare 404 for missing files and API calls.
  if (file.status === 404 && ["GET", "HEAD"].includes(request.method) && !url.pathname.startsWith("/api/") && !/\.\w+$/.test(url.pathname.replace(/\.html?$/i, ""))) return notFound(url);
  const page = withAdsMeta(file, env);
  // Shared place links (/?zip=80202, with &view=live, forecast or year) name the place in their preview.
  const zip = url.searchParams.get("zip") || "";
  if (url.pathname !== "/" || !/^\d{5}$/.test(zip)) return page;
  const place = await lookupZip(zip, url, env).catch(() => null);
  return place?.[2] ? withPlaceMeta(page, placeMeta(url.origin, { zip, city: place[2], state: place[3] }, url.searchParams.get("view"))) : page;
}

async function scheduled(event, env, ctx) {
  // Great-day alerts first (worker/alerts.js, then great-day and weekly emails in worker/emailalerts.js): when some 6 PM check is due, that's this
  // run's work and loading a city waits for the next run, so each run stays small.
  const alerted = (await alertsTick(env, event.scheduledTime).catch((err) => (console.error("alerts failed", err), false))) ||
    (await emailAlertsTick(env, event.scheduledTime).catch((err) => (console.error("email alerts failed", err), false))) ||
    (await weeklyTick(env, event.scheduledTime).catch((err) => (console.error("weekly email failed", err), false)));
  const minute = new Date(event.scheduledTime).getUTCMinutes();
  // Runs without alerts take turns: loading a city, and (between live map runs) refreshing big cities' forecasts.
  if (!alerted && minute % 15 === 5) ctx.waitUntil(nationalTick(env, event.scheduledTime).catch((err) => console.error("national failed", err)));
  else if (!alerted) ctx.waitUntil(seedNext(env, ctx, getCell).catch((err) => console.error("seed failed", err)));
  // Live map every 15 minutes: airports report just before the hour, plus extra reports when the
  // weather changes, so a zip's live view (10-minute cache) and the map stay close.
  if (minute % 15 === 0) ctx.waitUntil(cronLiveMap(env).catch((err) => console.error("live map failed", err)));
  if (minute === 15) ctx.waitUntil(pruneVisits(env, event.scheduledTime).catch((err) => console.error("visit prune failed", err)));
}

async function climate(request, url, env, ctx) {
  const zip = (url.searchParams.get("zip") || "").trim();
  if (!/^\d{5}$/.test(zip)) return json({ error: "Enter a 5-digit US zip code." }, 400);

  // Cache key ignores any other query params, and changes when the score formula does.
  const version = `${SCORE_VERSION}.${DATA_VERSION}.${EXTRAS_VERSION}.${SOURCES_VERSION}`;
  // Browsers only get to keep the answer for long when they asked for this version by name (climateUrl in
  // public/score.js): anyone else would hold on to it past the next change to the score.
  const forBrowser = (res) => {
    if (url.searchParams.get("v") === version) return res;
    const brief = new Response(res.body, res);
    brief.headers.set("Cache-Control", "public, max-age=3600");
    return brief;
  };
  const cacheKey = new Request(`${url.origin}/api/climate?zip=${zip}&v=${version}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return forBrowser(hit);

  const place = await lookupZip(zip, url, env);
  if (!place) return json({ error: `We couldn't find zip code ${zip}. Try a nearby one.` }, 404);
  const [lat, lon, city, state] = place;

  const got = await getCell(env, ctx, { zip, lat, lon });
  if (got.error) return got.error;
  if (env.DB) ctx.waitUntil(recordPlace(env, { zip, city, state, lat, lon, source: "search" }, got).catch((err) => console.error("board", err)));
  const [cell, sources] = await Promise.all([
    withExtras(env, got.cell, lat, lon),
    lookupPrecip(zip, env).then((p) => yearSources({ zip, lat, lon, cell: got.cell, normals: p?.[0] }, (path) => asset(env, path), (path) => assetBytes(env, path)))
      .catch((err) => (console.error("sources", err), null)), // the page leaves the section out
  ]);
  return forBrowser(respond(cacheKey, ctx, zip, { city, state, lat, lon }, { ...cell, sources }));
}

// The averaged year for a zip, built from NOAA data (worker/noaa.js) with rain and snow matched to
// the zip's NOAA normals. Kept in KV per zip, with the rain and snow factors so this year's
// records (/api/recent) can be matched the same way. Returns { cell, key, lastYear, fresh }
// (fresh: built now rather than read from KV) or { error: Response }. withFactors: rebuild a
// stored year that predates keeping the factors.
export async function getCell(env, ctx, { zip, lat, lon }, { withFactors = false } = {}) {
  const lastYear = NOAA_LAST;
  const key = cellKey(lat, lon);
  const kvKey = `v${SCORE_VERSION}.${DATA_VERSION}:${lastYear}:${key}:${zip}`;
  const stored = env.CLIMATE ? await env.CLIMATE.get(kvKey, "json") : null;
  if (stored && (!withFactors || "precipFactors" in stored)) return { cell: stored, key, lastYear, fresh: false };

  const built = await noaaDaily(zip, lat, (path) => asset(env, path), (path) => assetBytes(env, path), lon);
  if (!built) return { error: json({ error: `There's no weather station near zip code ${zip} yet. Try a nearby zip.` }, 404) };
  const [normals, wetTargets] = (await lookupPrecip(zip, env)) || [];
  built.daily = fillRain(built.daily, normals, wetTargets);
  const factors = precipFactors(built.daily, normals);
  const snow = snowFactors(built.daily, snowTargets(await asset(env, "/data/snow.json"), lat, lon, built.elevation), factors);
  const scaled = applyPrecipFactors(built.daily, factors, snow);
  const wetMm = wetCutoffs(scaled, wetTargets);
  const cell = {
    elevation: built.elevation,
    years: [NOAA_FIRST, NOAA_LAST],
    source: "noaa",
    stations: built.stations,
    gustStation: built.gustStation,
    precipFactors: factors,
    snowFactors: snow,
    wetMm,
    ...buildClimate(withWetCutoffs(scaled, wetMm)),
  };
  if (env.CLIMATE) await env.CLIMATE.put(kvKey, JSON.stringify(cell));
  return { cell, key, lastYear, fresh: !stored };
}

// GET /api/recent?zip=98101: this calendar year so far, to lay over the averages, from NOAA's
// daily records at the same stations as the zip's typical year, shifted and rain-matched the
// same way (worker/noaa.js recentDaily). Dew point and cloud cover come from the stations' hourly
// records (public/data/noaa/year.bin, rebuilt nightly); where those are missing the score uses the typical values, and with too few real
// ones the dew point and cloud charts get no line for this year.
async function recent(request, url, env, ctx) {
  const zip = (url.searchParams.get("zip") || "").trim();
  if (!/^\d{5}$/.test(zip)) return json({ error: "Enter a 5-digit US zip code." }, 400);
  const today = new Date().toISOString().slice(0, 10);
  const cacheKey = new Request(`${url.origin}/api/recent?zip=${zip}&d=${today}&v=${SCORE_VERSION}.${DATA_VERSION}.noaa8`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;

  const place = await lookupZip(zip, url, env);
  if (!place) return json({ error: `We couldn't find zip code ${zip}.` }, 404);
  const [lat, lon] = place;
  const year = Number(today.slice(0, 4));
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  let body;
  if (yesterday < `${year}-01-01`) {
    body = { year, through: null, days: {}, precip: [], counts: null };
  } else {
    const got = await getCell(env, ctx, { zip, lat, lon }, { withFactors: true });
    if (got.error) return got.error;
    const cell = got.cell;
    let built;
    try {
      built = await recentDaily(zip, lat, year, yesterday, cell.days, (path) => asset(env, path), (path) => assetBytes(env, path), dayIndex, cell.gustStation);
    } catch (err) {
      console.error("recent", err);
      return json({ error: "NOAA's daily records didn't respond. Please try again in a few minutes." }, 503);
    }
    if (!built) return json({ error: `There's no weather station near zip code ${zip} yet. Try a nearby zip.` }, 404);
    const daily = applyPrecipFactors(built.daily, cell.precipFactors, cell.snowFactors);
    body = { year, ...buildRecent(withWetCutoffs(daily, cell.wetMm)) };
    // Typical values stand in where this year's hourly reports are missing; with too few real
    // ones the line would just trace the typical one, so leave it off.
    if (built.dewMeasured * 2 < built.measured) delete body.days.dew;
    if (built.cloudMeasured * 2 < built.measured) delete body.days.cloud;
    if (built.windFilled * 2 > built.measured) delete body.days.wind; // nearby airports don't report daily wind
  }
  const response = json({ zip, ...body }, 200, { "Cache-Control": `public, max-age=${RECENT_SECONDS}` });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

// GET /api/now?zip=98101: live weather (current conditions, next 24 hours, next 7 days by day and by hour),
// and the tides near the coast (worker/tides.js).
// Cached for 10 minutes; the cache key moves on every 10 minutes so answers stay fresh.
async function now(request, url, env, ctx) {
  const zip = (url.searchParams.get("zip") || "").trim();
  if (!/^\d{5}$/.test(zip)) return json({ error: "Enter a 5-digit US zip code." }, 400);
  const slot = Math.floor(Date.now() / (LIVE_SECONDS * 1000));
  const cacheKey = new Request(`${url.origin}/api/now?zip=${zip}&v=3&s=${slot}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;
  const place = await lookupZip(zip, url, env);
  if (!place) return json({ error: `We couldn't find zip code ${zip}.` }, 404);
  const [lat, lon, city, state] = place;
  const [got, tides] = await Promise.all([zipLive(zip, lat, lon, env), tidesFor(lat, lon, env)]);
  if (!got.data) return json({ error: liveError(got.status) }, 503);
  const response = json({ zip, place: { city, state, lat, lon }, ...got.data, tides }, 200, { "Cache-Control": `public, max-age=${LIVE_SECONDS}` });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

// GET /api/today?zip=77002: today's forecast at the zip (its own local date, from the National
// Weather Service), so the Today card can show the actual day next to the typical one. Metric
// units, like the climate. Cached for an hour.
async function today(request, url, env, ctx) {
  const zip = (url.searchParams.get("zip") || "").trim();
  if (!/^\d{5}$/.test(zip)) return json({ error: "Enter a 5-digit US zip code." }, 400);
  const hour = new Date().toISOString().slice(0, 13);
  const cacheKey = new Request(`${url.origin}/api/today?zip=${zip}&h=${hour}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;

  const place = await lookupZip(zip, url, env);
  if (!place) return json({ error: `We couldn't find zip code ${zip}.` }, 404);
  const got = await zipLive(zip, place[0], place[1], env, { air: false });
  const d = got.data?.days;
  if (!d?.date?.length || d.hi[0] == null) return json({ error: "Today's forecast isn't available right now." }, 503);
  const body = {
    zip,
    date: d.date[0],
    hi: d.hi[0],
    lo: d.lo[0],
    feels: d.feels[0],
    rainChance: d.pop[0],
    precip: d.precip[0],
    snow: d.snow[0],
    wind: d.wind[0],
    dew: d.dew[0],
    cloud: d.cloud[0],
    uv: d.uv[0],
  };
  const response = json(body, 200, { "Cache-Control": "public, max-age=1800" });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

function respond(cacheKey, ctx, zip, place, cell) {
  const { elevation, gridElevation: _g, precipFactors: _f, snowFactors: _s, wetMm: _w, stations: _st, ...climate } = cell;
  const body = { zip, place: { ...place, elevation }, ...climate };
  const response = json(body, 200, { "Cache-Control": `public, max-age=${CACHE_SECONDS}` });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

const snap = (deg) => Math.round(deg / GRID) * GRID;
// City guides and comparison pages build a missing city's year the same way as /api/climate.
setCellBuilder(getCell);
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
// With ?lat=&lon= (the device's own location, which the visitor chose to share), answers the zip
// nearest that point instead, or { zip: null } when no zip is within NEAR_KM. Not stored or logged.
async function where(request, url, env) {
  const cf = request.cf || {};
  const noStore = { "Cache-Control": "private, no-store" };
  if (url.searchParams.has("lat")) {
    const lat = Number(url.searchParams.get("lat"));
    const lon = Number(url.searchParams.get("lon"));
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return json({ error: "Bad lat/lon" }, 400, noStore);
    const zip = await nearestZip(lat, lon, url, env).catch(() => null);
    return json({ zip }, 200, noStore);
  }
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

// Every zip's location (public/data/map/zips.json, also used by the map's pins), kept for the life
// of the Worker instance: { zips: "0060100602…" (5 digits each), lat: [lat×1000…], lon: [lon×1000…] }.
const NEAR_KM = 60; // farther than this from every zip (out at sea, outside the US): no answer
let zipPoints = null;
async function nearestZip(lat, lon, url, env) {
  if (!zipPoints) {
    zipPoints = env.ASSETS.fetch(new Request(`${url.origin}/data/map/zips.json`))
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`zips.json ${r.status}`))));
    zipPoints.catch(() => (zipPoints = null));
  }
  const z = await zipPoints;
  const coslat = Math.cos((lat * Math.PI) / 180);
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < z.lat.length; i++) {
    const dy = z.lat[i] / 1000 - lat;
    const dx = (z.lon[i] / 1000 - lon) * coslat;
    const d = dx * dx + dy * dy;
    if (d < bestD) [best, bestD] = [i, d];
  }
  if (best < 0 || Math.sqrt(bestD) * 111.2 > NEAR_KM) return null;
  return z.zips.slice(best * 5, best * 5 + 5);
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
