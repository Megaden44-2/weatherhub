// Tides for places within 10 miles of a NOAA tide station: the predicted highs and lows for the days the Live and
// Forecast views show, and the water's curve around now (api.tidesandcurrents.noaa.gov, free, no key). Heights are
// meters above the average low tide (MLLW), times are local. Stations: public/data/tides.json (scripts/build-tides.py).

import { distanceKm } from "./air.js";

const API = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter";
const NEAR_KM = 16.1; // the same as scripts/build-tides.py
const STEP = 30; // minutes between the curve's points
const DAY = 86400000;

// The nearest station, [id, name, km, has a curve], or null away from the coast.
export function nearestTide(stations, lat, lon) {
  let best = null;
  for (const [id, [name, slat, slon, curve]] of Object.entries(stations || {})) {
    if (Math.abs(slat - lat) > 0.2) continue;
    const km = distanceKm(lat, lon, slat, slon);
    if (km <= NEAR_KM && (!best || km < best[2])) best = [id, name, km, Boolean(curve)];
  }
  return best;
}

// Predictions never change, so each day's answer is kept at Cloudflare's edge for a day.
async function predictions(station, interval, from, days) {
  const ymd = (ms) => new Date(ms).toISOString().slice(0, 10).replaceAll("-", "");
  const q = new URLSearchParams({
    product: "predictions", datum: "MLLW", time_zone: "lst_ldt", units: "metric", format: "json", interval, station,
    begin_date: ymd(from), end_date: ymd(from + (days - 1) * DAY),
  });
  const res = await fetch(`${API}?${q}`, { signal: AbortSignal.timeout(5000), cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 86400, "300-599": 0 } } });
  const list = res.ok ? (await res.json()).predictions : null;
  if (!list?.length) throw new Error(`tides ${station} ${interval} ${res.status}`);
  return list.map((p) => ({ time: p.t.replace(" ", "T"), m: Number(p.v), high: p.type === "H" }));
}

// Points on a fixed step from the first one. An hour the clocks skip in spring stays null.
export function curveOf(points) {
  const ms = (iso) => Date.parse(`${iso}:00Z`), from = points[0].time;
  const m = [];
  for (const p of points) m[(ms(p.time) - ms(from)) / (STEP * 60000)] = p.m;
  return { from, step: STEP, m: Array.from(m, (v) => v ?? null) };
}

// The answer public/tides.js draws, or null: away from the coast, or when NOAA doesn't answer (the page then
// just has no tides).
export async function tidesFor(lat, lon, env, now = Date.now()) {
  try {
    const list = await env.ASSETS.fetch(new Request("https://assets.local/data/tides.json"));
    const near = list.ok ? nearestTide(await list.json(), lat, lon) : null;
    if (!near) return null;
    const [id, name, km, hasCurve] = near;
    // Two days back: with one small tide a day on the Gulf coast, the last one can be a day ago.
    const today = Math.floor(now / DAY) * DAY;
    const [times, curve] = await Promise.all([
      predictions(id, "hilo", today - 2 * DAY, 11),
      hasCurve ? predictions(id, String(STEP), today - DAY, 4).then(curveOf).catch(() => null) : null,
    ]);
    return { station: { id, name, km: Math.round(km * 10) / 10 }, times, curve };
  } catch (err) {
    console.error("tides", err);
    return null;
  }
}
