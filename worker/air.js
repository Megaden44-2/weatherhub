// Air quality and pollen for a place, added to the climate answer at response time (they aren't
// stored with the grid cell, so adding them cost no new Open-Meteo calls).
// - Air: EPA's measured daily AQI at each monitoring station, averaged by month over 10 years
//   (public/data/air.json, built by scripts/build-air.py), blended from the 3 nearest stations.
// - Pollen: estimated from the cell's own average weather (public/pollen.js).

import { estimatePollen } from "../public/pollen.js";

export const EXTRAS_VERSION = 3; // bump when what this adds changes, to refresh cached answers
const MAX_KM = 250; // stations farther than this don't count (only remote Alaska has none this close)
const BLEND = 3; // how many of the nearest stations to blend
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

// The typical year of air quality near lat, lon: the 3 nearest stations within MAX_KM, weighted by
// 1 / distance squared (so a station next door counts far more than one 50 km away). Null when
// no station is in range.
export function nearestAir(data, lat, lon) {
  if (!data) return null;
  const near = [];
  for (const st of data.stations) {
    if (Math.abs(st[0] - lat) > 2.5) continue;
    const km = distanceKm(lat, lon, st[0], st[1]);
    if (km <= MAX_KM) near.push([km, st]);
  }
  if (!near.length) return null;
  near.sort((a, b) => a[0] - b[0]);
  const used = near.slice(0, BLEND);
  const w = used.map(([km]) => 1 / Math.max(km, 2) ** 2);
  const total = w.reduce((a, b) => a + b, 0);
  const blend = (col, m, digits) => {
    const v = used.reduce((sum, [, st], k) => sum + w[k] * st[col][m], 0) / total;
    const f = 10 ** digits;
    return Math.round(v * f) / f;
  };
  const votes = {};
  used.forEach(([, st], k) => (votes[st[3]] = (votes[st[3]] || 0) + w[k]));
  const months = Array.from({ length: 12 }, (_, m) => ({ aqi: blend(4, m, 0), good: blend(5, m, 0), bad: blend(6, m, 1) }));
  return {
    county: used[0][1][2], // where the nearest station is
    km: Math.round(used[0][0]),
    stations: used.length,
    farKm: Math.round(used[used.length - 1][0]),
    pollutant: Object.keys(votes).sort((a, b) => votes[b] - votes[a])[0],
    years: data.years,
    months,
    badDays: Math.round(months.reduce((a, m) => a + m.bad, 0)),
    daily: monthlyToDaily(months.map((m) => m.aqi)),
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
