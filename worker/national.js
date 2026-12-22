// How the country's big cities score each day this week, so a zip's live view can say how its day
// compares ("nicer than 84% of big US cities today").
//
// The cities are the live map's 150 (public/data/live-cities.json). Their daily forecasts come from the
// National Weather Service, a few per cron run, and are kept in the same D1 table the great-day alerts
// use (worker/alerts.js forecastFor), so a full round takes about 12 hours.

import { forecastFor, init, localDate } from "./alerts.js";
import { canScore, forecastInputs, niceScore } from "../public/score.js";

const RUN_MS = 900e3; // the cron calls this every 15 minutes
const FETCHES_PER_RUN = 3; // 150 cities in about 12 hours, and each run stays small
const KEEP_MS = 30 * 3600e3; // forecasts older than this aren't counted
export const MIN_CITIES = 40; // fewer than this and a day is left out
const SECONDS = 1800;

async function cityZips(env) {
  const res = await env.ASSETS.fetch(new Request("https://assets.local/data/live-cities.json"));
  return res.ok ? (await res.json()).map((c) => c[0]) : [];
}

// Cron: refreshes the next few cities in the list, going around it again and again. A city whose
// forecast is still fresh is left alone, and one that fails just waits for the next round.
export async function nationalTick(env, now = Date.now()) {
  if (!env.DB) return;
  await init(env.DB);
  const zips = await cityZips(env);
  if (!zips.length) return;
  const start = Math.floor(now / RUN_MS) * FETCHES_PER_RUN;
  const budget = { left: FETCHES_PER_RUN };
  for (let i = 0; i < FETCHES_PER_RUN; i++) await forecastFor(env, zips[(start + i) % zips.length], budget, now);
}

// { "2026-12-21": [sorted scores], … } from forecasts of { days } shaped like /api/now's.
export function scoresByDate(forecasts, from) {
  const days = {};
  for (const { days: d } of forecasts) {
    d.date.forEach((date, i) => {
      if (date >= from && canScore(d, i)) (days[date] ??= []).push(niceScore(forecastInputs(d, i)));
    });
  }
  for (const [date, scores] of Object.entries(days)) {
    if (scores.length < MIN_CITIES) delete days[date];
    else scores.sort((a, b) => a - b);
  }
  return days;
}

// The big cities' stored forecasts: [{ zip, tz, days }].
async function cityForecasts(env, now) {
  await init(env.DB);
  const cities = new Set(await cityZips(env));
  const { results } = await env.DB.prepare("SELECT zip, data FROM forecasts WHERE fetched > ?").bind(now - KEEP_MS).all();
  return results.filter((r) => cities.has(r.zip)).map((r) => ({ zip: r.zip, ...JSON.parse(r.data) }));
}

// Each big city's score for its own today, for the live map: Map(zip -> score). The same score its
// live view shows. Cities with no forecast for today yet are left out.
export async function todayScores(env, now = Date.now()) {
  const scores = new Map();
  if (!env.DB) return scores;
  const dates = new Map(); // by time zone
  for (const { zip, tz, days } of await cityForecasts(env, now)) {
    if (!dates.has(tz)) dates.set(tz, localDate(now, tz));
    const i = days.date.indexOf(dates.get(tz));
    if (i >= 0 && canScore(days, i)) scores.set(zip, niceScore(forecastInputs(days, i)));
  }
  return scores;
}

// GET /api/national
export async function national(request, url, env, ctx) {
  const slot = Math.floor(Date.now() / (SECONDS * 1000));
  const cacheKey = new Request(`${url.origin}/api/national?s=${slot}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;
  let days = {};
  if (env.DB) {
    const now = Date.now();
    // Yesterday in UTC is still today in Hawaii.
    const from = new Date(now - 86400000).toISOString().slice(0, 10);
    days = scoresByDate(await cityForecasts(env, now), from);
  }
  const response = new Response(JSON.stringify({ days }), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${SECONDS}` },
  });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}
