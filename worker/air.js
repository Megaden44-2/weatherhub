// Air quality and pollen for a place, added to the climate answer at response time (they aren't
// stored with the grid cell, so adding them cost no new Open-Meteo calls).
// - Air: EPA's measured daily AQI by county, averaged by month over 10 years
//   (public/data/air.json, built by scripts/build-air.py), from the nearest county with a monitor.
// - Pollen: estimated from the cell's own average weather (public/pollen.js).

import { estimatePollen } from "../public/pollen.js";

export const EXTRAS_VERSION = 1; // bump when what this adds changes, to refresh cached answers
const MAX_KM = 100; // farther than this from any monitor, we don't show air quality
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH_MID = MONTH_DAYS.reduce((acc, d, i) => (acc.push((i ? acc[i - 1] + MONTH_DAYS[i - 1] / 2 : 0) + d / 2), acc), []);

let airData = null; // the parsed file, kept for the life of the Worker instance
export async function loadAir(env) {
  if (!airData) {
    airData = env.ASSETS.fetch(new Request("https://assets.local/data/air.json"))
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  }
  const data = await airData;
  if (!data) airData = null;
  return data;
}

export function distanceKm(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

// Monthly values -> 365 daily values, eased between mid-months so the line has no steps.
export function monthlyToDaily(months) {
  const out = [];
  for (let i = 0; i < 365; i++) {
    let m = MONTH_MID.findIndex((mid) => mid > i + 0.5) - 1;
    if (m === -2) m = 11; // after mid-December
    const a = (m + 12) % 12;
    const b = (m + 1) % 12;
    const from = m < 0 ? MONTH_MID[11] - 365 : MONTH_MID[a];
    const to = b === 0 && m >= 0 ? MONTH_MID[0] + 365 : MONTH_MID[b];
    const t = (i + 0.5 - from) / (to - from);
    const ease = (1 - Math.cos(Math.PI * t)) / 2;
    out.push(Math.round((months[a] + (months[b] - months[a]) * ease) * 10) / 10);
  }
  return out;
}

// The typical year of air quality near lat, lon, or null when no monitor is within MAX_KM.
export function nearestAir(data, lat, lon) {
  if (!data) return null;
  let best = null;
  let bestKm = Infinity;
  for (const c of data.counties) {
    if (Math.abs(c[0] - lat) > 1.5) continue;
    const km = distanceKm(lat, lon, c[0], c[1]);
    if (km < bestKm) {
      bestKm = km;
      best = c;
    }
  }
  if (!best || bestKm > MAX_KM) return null;
  const [, , county, pollutant, aqi, good, bad] = best;
  return {
    county,
    km: Math.round(bestKm),
    pollutant,
    years: data.years,
    months: aqi.map((v, m) => ({ aqi: v, good: good[m], bad: bad[m] })),
    badDays: Math.round(bad.reduce((a, b) => a + b, 0)),
    daily: monthlyToDaily(aqi),
  };
}

// Adds air and pollen to a stored cell: days.aqi and days.pollen (for scoring), plus `air`
// (monthly detail, or null) and `pollen` (tree, grass and weed by day).
export async function withExtras(env, cell, lat, lon) {
  const air = nearestAir(await loadAir(env), lat, lon);
  const pollen = estimatePollen(cell.days);
  const { daily, ...airInfo } = air || {};
  return {
    ...cell,
    days: { ...cell.days, aqi: air ? daily : null, pollen: pollen.total },
    air: air ? airInfo : null,
    pollen: { tree: pollen.tree, grass: pollen.grass, weed: pollen.weed },
  };
}
