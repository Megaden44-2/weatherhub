// Live weather for the map: current conditions at the biggest US cities, refreshed hourly by the
// cron (and on demand when the stored copy is stale), kept in KV so the whole site shares one copy.
//
// Open-Meteo counts each location as a call: 150 cities hourly is 3,600 forecast calls a day, and
// air quality every 3 hours adds 1,200, well inside the free 10,000 a day alongside the rest.

import { fetchLive } from "./live.js";

export const LIVE_MAP_CITIES = 150;
const KV_KEY = "live-map:v1";
const STALE_MS = 70 * 60 * 1000; // the cron refreshes hourly; refresh on demand past this
const AIR_EVERY_MS = 3 * 3600 * 1000;
const EDGE_SECONDS = 300;

async function asset(env, path) {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local${path}`));
  return res.ok ? res.json() : null;
}

// The cities, with their zip's location: [{ zip, city, state, lat, lon }].
async function cityPoints(env) {
  const cities = ((await asset(env, "/data/cities.json")) || []).slice(0, LIVE_MAP_CITIES);
  const shards = {};
  const out = [];
  for (const [zip, city, state] of cities) {
    const p = zip.slice(0, 3);
    shards[p] ??= await asset(env, `/data/zips/${p}.json`);
    const z = shards[p]?.[zip];
    if (z) out.push({ zip, city, state, lat: z[0], lon: z[1] });
  }
  return out;
}

// Fetches fresh conditions and stores them. Keeps the last air quality when it isn't due.
export async function refreshLiveMap(env, prev = null) {
  const points = await cityPoints(env);
  const airDue = !prev?.airTime || Date.now() - Date.parse(prev.airTime) >= AIR_EVERY_MS;
  const got = await fetchLive(points, { detail: "current", air: airDue });
  if (!got.data) return prev ? { ...prev, stale: true } : null;
  const oldAqi = new Map((prev?.points || []).map((p) => [p.zip, p.aqi]));
  const now = new Date().toISOString();
  const body = {
    time: now,
    airTime: airDue ? now : prev.airTime,
    points: points.map((p, i) => {
      const c = got.data[i].current;
      return {
        ...p,
        temp: c.temp, feels: c.feels, dew: c.dew, wind: c.wind, cloud: c.cloud, precip: c.precip,
        code: c.code, isDay: c.isDay, uv: c.uv,
        aqi: airDue ? got.data[i].aqi : oldAqi.get(p.zip) ?? null,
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
