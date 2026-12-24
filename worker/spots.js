// Fits an airport's report to the exact spot asked about. The nearest airport can be on the other side of a hill
// or much closer to the water, so its reading is combined with NOAA's map of current conditions (RTMA, 2.5 km),
// which knows about height and coast. scripts/build-live-grid.py reads that map at every zip and airport every
// 15 minutes and puts the values in one small file, live-spots.bin, on the "live-data" release.
//
//   value here = the map here + share * (the airport's report - the map at the airport)
//
// The share is how much of the airport's own disagreement with the map to pass on: all of it at the airport, less
// with distance. An airport the file doesn't have passes on nothing, and what a report leaves out is the map's.
// An older map says less about now, so the share then falls off more slowly and the report counts more.
//
// Checked on 22 hours across Jan-Nov 2026 at 170 lower-48 airports, each predicted from its nearest neighbor (up to
// 60 km) and a map that hadn't seen its report: average miss 2.4 -> 1.6 °F for temperature (5.4 -> 2.0 °F where
// heights differ by 100 m or more), 2.4 -> 1.9 °F for dew point and 3.2 -> 2.7 mph for wind. Clouds got worse, so
// they, the weather and the rain stay as the airport reported them.

import { feelsLike } from "./nws.js";

const FILE = "https://github.com/Megaden44-2/weatherhub/releases/download/live-data/live-spots.bin";
const CACHE_KEY = "https://fairweather.megaden.cc/api/live-grid/spots";
const REFRESH_MS = 2 * 60 * 1000; // ask for a newer file at most this often at each Cloudflare location
const MAX_AGE_MS = 3 * 3600 * 1000; // older maps aren't used
const TIMEOUT_MS = 4000;
const ALONE_HOURS = 1; // the map stands in for an airport it doesn't have only while it's this new
const SHARE_KM = 40;
const NONE = -32768;

// The newest file, or null. It's gone for a moment each time it's replaced: then the last one we saw.
export async function loadSpots(now = Date.now()) {
  const key = new Request(CACHE_KEY);
  const hit = await caches.default.match(key);
  if (hit && now - Number(hit.headers.get("X-Checked")) < REFRESH_MS) return parseSpots(await hit.arrayBuffer());
  const res = await fetch(FILE, { signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);
  const bytes = res?.ok ? await res.arrayBuffer().catch(() => null) : null;
  const fresh = parseSpots(bytes);
  if (!fresh) return hit ? parseSpots(await hit.arrayBuffer()) : null;
  await caches.default.put(key, new Response(bytes, { headers: { "Cache-Control": `public, max-age=${MAX_AGE_MS / 1000}`, "X-Checked": String(now) } }));
  return fresh;
}

// The file (format: write_spots in scripts/build-live-grid.py) as a lookup by zip or ICAO id:
// { temp, dew (°C), wind (km/h), time (ms) }, or null where the map has nothing.
export function parseSpots(bytes) {
  if (!bytes || bytes.byteLength < 16) return null;
  const head = new DataView(bytes);
  const time = head.getFloat64(0, true), n = head.getUint32(8, true);
  if (bytes.byteLength !== 16 + n * 12) return null;
  const keys = new Uint32Array(bytes, 16, n);
  const column = (k) => new Int16Array(bytes, 16 + n * 4 + k * n * 2, n);
  const [temp, dew, wind, older] = [0, 1, 2, 3].map(column);
  return (id) => {
    const key = parseInt(id, /^\d{5}$/.test(id) ? 10 : 36);
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] < key) lo = mid + 1;
      else hi = mid;
    }
    if (keys[lo] !== key || older[lo] === NONE) return null;
    return { temp: temp[lo] / 100, dew: dew[lo] / 100, wind: wind[lo] / 100, time: time - older[lo] * 60000 };
  };
}

// cur: a report's { temp, dew, wind, gust, ... } from `station`, km away, made at `at` (ms). Returns it fitted to the
// zip, plus `fit`: { temp, dew, wind (what was added; null: the map's own), time (the map's) }; or cur itself when the map can't help.
export function fitToZip(cur, spots, { zip, station, km, at, now = Date.now() }) {
  const here = spots?.(zip), there = station && spots?.(station);
  if (!here || cur.temp == null || km == null || now - here.time > MAX_AGE_MS) return cur;
  const hoursOlder = Math.max(0, (at - here.time) / 3600000);
  if (!there && hoursOlder > ALONE_HOURS) return cur;
  const share = !there ? 0 : Math.exp(-Math.round(km * 10) / 10 / (SHARE_KM * 2 ** hoursOlder));
  const fit = (k) => (share && cur[k] != null ? here[k] + share * (cur[k] - there[k]) : here[k]);
  const temp = fit("temp");
  const dew = Math.min(temp, fit("dew"));
  const wind = Math.max(0, fit("wind"));
  const added = (v, was) => (was == null ? null : v - was);
  return {
    ...cur, temp, dew, wind,
    gust: cur.gust == null ? null : Math.max(wind, cur.gust + (added(wind, cur.wind) ?? 0)),
    feels: feelsLike(temp, dew, wind),
    fit: { temp: added(temp, cur.temp), dew: added(dew, cur.dew), wind: added(wind, cur.wind), time: here.time },
  };
}
