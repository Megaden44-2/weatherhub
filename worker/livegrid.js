// The live map's detailed layers, prepared by GitHub Actions and kept as files on the repository's "live-data"
// release. Current conditions: NOAA's RTMA maps, every 15 minutes (scripts/build-live-grid.py, live-grid.json).
// The day's score and air quality: every half hour (scripts/build-live-day.py, live-day.json).
//   GET /api/live-grid                      which pictures are newest, and how to read them. The day's layers
//                                           carry their own `time` and `regions`
//   GET /api/live-grid/<layer>-<stamp>      one picture (PNG; no .png in the address, since wrangler.jsonc
//                                           sends those straight to the static files)
// Layers that are too old are left out (503 when none are left), and the map blends its 150 cities for them
// instead (worker/livemap.js).

const RELEASE = "https://github.com/Megaden44-2/weatherhub/releases/download/live-data";
const MAX_AGE_MS = 3 * 3600 * 1000;
const DAY_MAX_AGE_MS = 6 * 3600 * 1000; // forecasts and monitor readings are an hour or two old when they come out
const META_SECONDS = 120;
const FILE = /^(temp|feels|dew|wind|cloud|uv|score|aqi)-\d{12}$/;
const JSON_TYPE = "application/json; charset=utf-8";

const fail = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": JSON_TYPE, "Cache-Control": "no-store" } });

export async function liveGrid(request, url, env, ctx) {
  const file = url.pathname.slice("/api/live-grid/".length);
  if (file) return picture(file, url, ctx);
  const slot = Math.floor(Date.now() / (META_SECONDS * 1000));
  const cacheKey = new Request(`${url.origin}/api/live-grid?s=${slot}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;
  const [now, day] = await Promise.all([newest("live-grid", env, ctx), newest("live-day", env, ctx)]);
  const fresh = now && Date.now() - now.time <= MAX_AGE_MS ? now : { regions: {}, layers: {} };
  const dayLayers = Object.entries(day?.layers || {}).filter(([, l]) => Date.now() - l.time <= DAY_MAX_AGE_MS);
  const meta = { ...fresh, layers: { ...fresh.layers, ...Object.fromEntries(dayLayers) } };
  if (!Object.keys(meta.layers).length) return fail(503, "Detailed live weather isn't available right now.");
  const response = new Response(JSON.stringify(meta), { headers: { "Content-Type": JSON_TYPE, "Cache-Control": `public, max-age=${META_SECONDS}` } });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

// A release's list of pictures, or null. The file is gone for a moment each time it's replaced: then the last one
// we saw. A layer missing from a new list (its source was down) keeps its last picture.
async function newest(name, env, ctx) {
  const key = `${name}:v1`;
  const old = env.CLIMATE ? await env.CLIMATE.get(key, "json") : null;
  const res = await fetch(`${RELEASE}/${name}.json`).catch(() => null);
  const got = res?.ok ? await res.json().catch(() => null) : null;
  if (!got?.layers || (old && old.time >= got.time)) return old || (got?.layers ? got : null);
  const meta = name === "live-day" ? { ...got, layers: { ...old?.layers, ...got.layers } } : got;
  if (env.CLIMATE) ctx.waitUntil(env.CLIMATE.put(key, JSON.stringify(meta)));
  return meta;
}

async function picture(file, url, ctx) {
  if (!FILE.test(file)) return fail(404, "Not found");
  const cacheKey = new Request(`${url.origin}/api/live-grid/${file}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;
  // GitHub can answer 404 for a file uploaded a minute ago: try again before giving up.
  let res = null;
  for (const wait of [0, 400, 1000]) {
    if (wait) await new Promise((r) => setTimeout(r, wait));
    res = await fetch(`${RELEASE}/${file}.png`).catch(() => null);
    if (res?.ok) break;
  }
  if (!res?.ok) return fail(res?.status === 404 ? 404 : 502, "Couldn't load the live map.");
  // A picture never changes: each new map has its own name.
  const response = new Response(res.body, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400, immutable" } });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}
