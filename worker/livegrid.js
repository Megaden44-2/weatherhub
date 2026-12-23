// The live map's detailed current conditions: NOAA's RTMA maps, prepared every 15 minutes by a GitHub Action
// (scripts/build-live-grid.py) and kept as files on the repository's "live-data" release.
//   GET /api/live-grid                      which pictures are newest, and how to read them
//   GET /api/live-grid/<layer>-<stamp>      one picture (PNG; no .png in the address, since wrangler.jsonc
//                                           sends those straight to the static files)
// Past MAX_AGE_MS the answer is 503 and the map blends its 150 cities instead (worker/livemap.js).

const RELEASE = "https://github.com/Megaden44-2/weatherhub/releases/download/live-data";
const KV_KEY = "live-grid:v1";
const MAX_AGE_MS = 3 * 3600 * 1000;
const META_SECONDS = 120;
const FILE = /^(temp|feels|dew|wind|cloud|uv)-\d{12}$/;
const JSON_TYPE = "application/json; charset=utf-8";

const fail = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": JSON_TYPE, "Cache-Control": "no-store" } });

export async function liveGrid(request, url, env, ctx) {
  const file = url.pathname.slice("/api/live-grid/".length);
  if (file) return picture(file, url, ctx);
  const slot = Math.floor(Date.now() / (META_SECONDS * 1000));
  const cacheKey = new Request(`${url.origin}/api/live-grid?s=${slot}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;
  const old = env.CLIMATE ? await env.CLIMATE.get(KV_KEY, "json") : null;
  const res = await fetch(`${RELEASE}/live-grid.json`).catch(() => null);
  let meta = res?.ok ? await res.json().catch(() => null) : null;
  // The file is gone for a moment each time it's replaced: use the last one we saw.
  if (!meta?.layers || (old && old.time > meta.time)) meta = old;
  else if (env.CLIMATE && meta.layers.temp?.file !== old?.layers?.temp?.file) ctx.waitUntil(env.CLIMATE.put(KV_KEY, JSON.stringify(meta)));
  if (!meta || Date.now() - meta.time > MAX_AGE_MS) return fail(503, "Detailed live weather isn't available right now.");
  const response = new Response(JSON.stringify(meta), { headers: { "Content-Type": JSON_TYPE, "Cache-Control": `public, max-age=${META_SECONDS}` } });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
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
