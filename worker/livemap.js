// Live weather for the map: current conditions at the biggest US cities, from the latest reports
// of each city's nearest airport weather station (aviationweather.gov's METAR API, NOAA, free, no
// key: one call for all the cities). Refreshed hourly by the cron (and on demand when the stored
// copy is stale), kept in KV so the whole site shares one copy. Air quality comes from AirNow
// when a key is set (worker/airnow.js), every 3 hours.

import { aqiAtPoints } from "./airnow.js";
import { feelsLike, layersCloud, metarCode, sunAltitude, uvAt } from "./nws.js";

export const LIVE_MAP_CITIES = 150;
const KV_KEY = "live-map:v2";
const STALE_MS = 70 * 60 * 1000; // the cron refreshes hourly; refresh on demand past this
const AIR_EVERY_MS = 3 * 3600 * 1000;
const EDGE_SECONDS = 300;
const METAR_API = "https://aviationweather.gov/api/data/metar";
const HEADERS = { "User-Agent": "Fairweather (https://fairweather.megaden.cc)" };
const KNOT_KMH = 1.852;
const MAX_AGE_S = 3 * 3600; // older reports are skipped (a station that's gone quiet)

async function asset(env, path) {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local${path}`));
  return res.ok ? res.json() : null;
}

// The cities, with their zip's location and nearest stations: [{ zip, city, state, lat, lon, icao }].
// One prebuilt file (scripts/build-cities.py, scripts/add-metar-stations.py), since reading a zip
// shard per city overran the subrequest limit.
async function cityPoints(env) {
  const rows = ((await asset(env, "/data/live-cities.json")) || []).slice(0, LIVE_MAP_CITIES);
  return rows.map(([zip, city, state, lat, lon, icao]) => ({ zip, city, state, lat, lon, icao: icao || [] }));
}

// One METAR report -> the map's fields (metric), or null if it has no temperature.
export function fromMetar(m, p, now = Date.now()) {
  if (m?.temp == null || now / 1000 - m.obsTime > MAX_AGE_S) return null;
  const wind = typeof m.wspd === "number" ? m.wspd * KNOT_KMH : null;
  let cloud = layersCloud(m.clouds);
  if (cloud == null && /^(CLR|SKC|CAVOK|NSC|NCD)$/.test(m.cover || "")) cloud = 0;
  const code = m.wxString || cloud != null ? metarCode(m.wxString, cloud) : null;
  const r = (v) => (v == null ? null : Math.round(v * 10) / 10);
  return {
    temp: r(m.temp),
    feels: r(feelsLike(m.temp, m.dewp, wind)),
    dew: r(m.dewp),
    wind: r(wind),
    cloud,
    precip: r(typeof m.precip === "number" ? m.precip * 25.4 : 0),
    code,
    isDay: sunAltitude(now, p.lat, p.lon) > 0 ? 1 : 0,
    uv: uvAt(now, p.lat, p.lon, 0, cloud),
  };
}

// Fetches fresh conditions and stores them. Keeps the last air quality when it isn't due.
export async function refreshLiveMap(env, prev = null) {
  const points = await cityPoints(env);
  const airDue = !prev?.airTime || Date.now() - Date.parse(prev.airTime) >= AIR_EVERY_MS;
  const ids = [...new Set(points.flatMap((p) => p.icao))];
  let [wx, air] = await Promise.all([
    fetch(`${METAR_API}?format=json&ids=${ids.join(",")}`, { headers: HEADERS }).catch(() => null),
    airDue ? aqiAtPoints(points, env) : null,
  ]);
  if (!wx?.ok) {
    console.error("metar", wx?.status);
    return prev ? { ...prev, stale: true } : null;
  }
  const reports = new Map();
  for (const m of await wx.json()) {
    const old = reports.get(m.icaoId);
    if (!old || m.obsTime > old.obsTime) reports.set(m.icaoId, m); // newest report per station
  }
  const airError = air?.error ?? null;
  if (airError) air = null;
  const oldAqi = new Map((prev?.points || []).map((p) => [p.zip, p.aqi]));
  const now = new Date().toISOString();
  const body = {
    time: now,
    airTime: air ? now : prev?.airTime ?? null,
    airStatus: air ? "AirNow" : airDue ? airError : prev?.airStatus ?? null, // why there's no AQI, if none
    points: points.map(({ icao, ...p }, i) => {
      let w = null;
      for (const id of icao) if (!w) w = fromMetar(reports.get(id), p);
      return {
        ...p,
        ...(w || { temp: null, feels: null, dew: null, wind: null, cloud: null, precip: null, code: null, isDay: null, uv: null }),
        aqi: air ? air[i] : oldAqi.get(p.zip) ?? null,
      };
    }),
  };
  if (env.CLIMATE) await env.CLIMATE.put(KV_KEY, JSON.stringify(body));
  return body;
}

// GET /api/live-map
export async function liveMap(request, url, env, ctx) {
  const slot = Math.floor(Date.now() / (EDGE_SECONDS * 1000));
  const cacheKey = new Request(`${url.origin}/api/live-map?s=${slot}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;
  let body = env.CLIMATE ? await env.CLIMATE.get(KV_KEY, "json") : null;
  if (!body || Date.now() - Date.parse(body.time) > STALE_MS) body = (await refreshLiveMap(env, body)) || body;
  if (!body) {
    return new Response(JSON.stringify({ error: "Live weather isn't available right now. Please try again in a minute." }), {
      status: 503, headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }
  const response = new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${EDGE_SECONDS}` },
  });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

// The hourly cron's part: refresh the stored copy.
export async function cronLiveMap(env) {
  const prev = env.CLIMATE ? await env.CLIMATE.get(KV_KEY, "json") : null;
  await refreshLiveMap(env, prev);
}
