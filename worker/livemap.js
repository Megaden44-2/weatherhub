// Live weather for the map: current conditions at the biggest US cities, from the latest reports
// of each city's nearest airport weather station (aviationweather.gov's METAR API, NOAA, free, no
// key: one call for all the cities). Refreshed every 15 minutes by the cron (and on demand when the stored
// copy is stale), kept in KV so the whole site shares one copy. Air quality comes from AirNow
// when a key is set (worker/airnow.js), every 3 hours. The score is the whole day's, from each city's
// forecast (worker/national.js), as in a zip's live view.

import { aqiAtPoints } from "./airnow.js";
import { todayScores } from "./national.js";
import { distanceKm } from "./air.js";
import { METAR_API, metarNow } from "./nws.js";
import { fitToZip, loadSpots } from "./spots.js";

export const LIVE_MAP_CITIES = 150;
const KV_KEY = "live-map:v3";
const STALE_MS = 20 * 60 * 1000; // the cron refreshes every 15 minutes; refresh on demand past this
const KEEP_MS = 2 * 3600 * 1000; // a city missing from one answer keeps its last report this long
const AIR_EVERY_MS = 3 * 3600 * 1000;
const EDGE_SECONDS = 300;
const HEADERS = { "User-Agent": "Fairweather (https://fairweather.megaden.cc)" };

async function asset(env, path) {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local${path}`));
  return res.ok ? res.json() : null;
}

// The cities, with their zip's location and nearest stations: [{ zip, city, state, lat, lon, icao }].
// One prebuilt file (scripts/build-cities.py, scripts/add-metar-stations.py), since reading a zip
// shard per city overran the subrequest limit.
async function cityPoints(env) {
  const rows = ((await asset(env, "/data/live-cities.json")) || []).slice(0, LIVE_MAP_CITIES);
  return rows.map(([zip, city, state, lat, lon, icao, elevation]) => ({ zip, city, state, lat, lon, icao: icao || [], elevation: elevation || 0 }));
}

// One METAR report -> the map's fields (metric), or null if it has no temperature. The same
// reading as a zip's live view (worker/nws.js metarNow), fitted to the city's zip and rounded the same way.
export function fromMetar(m, p, now = Date.now(), spots = null) {
  const report = metarNow(m, { lat: p.lat, lon: p.lon, elevation: p.elevation || 0, now });
  if (!report) return null;
  const km = typeof m.lat === "number" ? distanceKm(p.lat, p.lon, m.lat, m.lon) : null;
  const w = fitToZip(report, spots, { zip: p.zip, station: m.icaoId, km, at: report.time, now });
  const r = (v) => (v == null ? null : Math.round(v * 10) / 10);
  return { temp: r(w.temp), feels: r(w.feels), dew: r(w.dew), wind: r(w.wind), cloud: w.cloud, precip: r(w.precip), code: w.code, isDay: w.isDay, uv: w.uv, at: w.time };
}

const NOTHING = { temp: null, feels: null, dew: null, wind: null, cloud: null, precip: null, code: null, isDay: null, uv: null, at: null };
// A city's last stored conditions, while its report is still recent enough to show.
function lastConditions(old, now) {
  if (old?.temp == null || !old.at || now - old.at > KEEP_MS) return null;
  return Object.fromEntries(Object.keys(NOTHING).map((k) => [k, old[k] ?? null]));
}

// Fetches fresh conditions and stores them. The METAR service sometimes answers with only some of the
// stations, so a city it leaves out keeps its last report for a while. Keeps the last air quality when it isn't due.
export async function refreshLiveMap(env, prev = null) {
  const points = await cityPoints(env);
  const airDue = !prev?.airTime || Date.now() - Date.parse(prev.airTime) >= AIR_EVERY_MS;
  const ids = [...new Set(points.flatMap((p) => p.icao))];
  let [wx, air, scores, spots] = await Promise.all([
    fetch(`${METAR_API}?format=json&ids=${ids.join(",")}`, { headers: HEADERS }).catch(() => null),
    airDue ? aqiAtPoints(points, env) : null,
    todayScores(env).catch((err) => (console.error("live map scores", err), new Map())),
    loadSpots().catch(() => null),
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
  const before = new Map((prev?.points || []).map((p) => [p.zip, p]));
  const oldAqi = new Map((prev?.points || []).map((p) => [p.zip, p.aqi]));
  const now = new Date().toISOString();
  const body = {
    time: now,
    airTime: air ? now : prev?.airTime ?? null,
    airStatus: air ? "AirNow" : airDue ? airError : prev?.airStatus ?? null, // why there's no AQI, if none
    points: points.map(({ icao, elevation, ...p }, i) => {
      let w = null;
      for (const id of icao) if (!w) w = fromMetar(reports.get(id), { ...p, elevation }, Date.now(), spots);
      return {
        ...p,
        ...(w || lastConditions(before.get(p.zip), Date.now()) || NOTHING),
        score: scores.get(p.zip) ?? null,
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
