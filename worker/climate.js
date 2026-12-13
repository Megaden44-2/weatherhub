// Turns 10 years of daily Open-Meteo history into an average year, and scores how nice each day is.
// Pure functions only, so they run the same in the Worker and in tests.

import { SCORE_VERSION, cToF, kmhToMph, niceScore, band } from "../public/score.js";

export { SCORE_VERSION };

// Bump when the shape of stored results changes, so cached cells are rebuilt.
export const DATA_VERSION = 2;

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH_START = MONTH_DAYS.reduce((acc, d, i) => (acc.push(i ? acc[i - 1] + MONTH_DAYS[i - 1] : 0), acc), []);
const SMOOTH_DAYS = 31; // same 31-day window WeatherSpark uses
const WET_DAY_MM = 1; // 1 mm (0.04 in) or more counts as a wet day

// "2024-07-15" -> 0..364 on a 365-day calendar. Feb 29 returns -1 and is skipped.
export function dayIndex(isoDate) {
  const month = Number(isoDate.slice(5, 7)) - 1;
  const day = Number(isoDate.slice(8, 10));
  if (month === 1 && day === 29) return -1;
  return MONTH_START[month] + day - 1;
}

// Circular moving average, so late December blends into early January.
export function smooth(values, window = SMOOTH_DAYS) {
  const n = values.length;
  const half = Math.floor(window / 2);
  return values.map((_, i) => {
    let sum = 0;
    let count = 0;
    for (let k = -half; k <= half; k++) {
      const v = values[(i + k + n) % n];
      if (v != null) {
        sum += v;
        count++;
      }
    }
    return count ? sum / count : null;
  });
}

// The Open-Meteo daily variables this module reads.
export const DAILY_VARS = [
  "temperature_2m_max",
  "temperature_2m_min",
  "apparent_temperature_max",
  "precipitation_sum",
  "wind_speed_10m_mean",
  "dew_point_2m_mean",
  "relative_humidity_2m_mean",
  "cloud_cover_mean",
  "snowfall_sum",
  "shortwave_radiation_sum",
];

const SNOW_DAY_CM = 1; // 1 cm (0.4 in) of new snow or more counts as a snow day

// Estimated daily peak UV index. Open-Meteo's history has no UV, so this takes the clear-sky
// UV index at solar noon (sun angle, typical ozone, elevation) and scales it by how much
// sunshine actually got through that day: measured shortwave radiation over the clear-sky amount.
export function uvEstimate(i, latDeg, elevationM, shortwaveMJ) {
  const rad = Math.PI / 180;
  const doy = i + 1;
  const decl = 23.44 * Math.sin((2 * Math.PI * (284 + doy)) / 365);
  const cosNoon = Math.cos((latDeg - decl) * rad);
  if (cosNoon <= 0) return 0;
  const elevBoost = 1 + 0.06 * Math.max(0, elevationM || 0) / 1000;
  const clearUv = 12.5 * cosNoon ** 2.42 * elevBoost;
  if (shortwaveMJ == null || Number.isNaN(shortwaveMJ)) return null;
  // FAO-56 extraterrestrial radiation, then clear-sky radiation at the surface.
  const phi = latDeg * rad;
  const dr = 1 + 0.033 * Math.cos((2 * Math.PI * doy) / 365);
  const d = 0.409 * Math.sin((2 * Math.PI * doy) / 365 - 1.39);
  const ws = Math.acos(Math.max(-1, Math.min(1, -Math.tan(phi) * Math.tan(d))));
  const ra = ((24 * 60) / Math.PI) * 0.082 * dr * (ws * Math.sin(phi) * Math.sin(d) + Math.cos(phi) * Math.cos(d) * Math.sin(ws));
  const rso = (0.75 + 2e-5 * (elevationM || 0)) * ra;
  if (rso <= 0) return 0;
  const sun = Math.max(0.1, Math.min(1, shortwaveMJ / rso));
  return clearUv * sun ** 0.75; // UV gets through clouds a little better than total sunlight
}

// daily: Open-Meteo's `daily` object (metric units). Returns the average year, all metric.
// lat and elevation are for the UV estimate.
export function buildClimate(daily, lat = 40, elevation = 0) {
  const fields = {
    hi: "temperature_2m_max",
    lo: "temperature_2m_min",
    feels: "apparent_temperature_max",
    precip: "precipitation_sum",
    wind: "wind_speed_10m_mean",
    dew: "dew_point_2m_mean",
    rh: "relative_humidity_2m_mean",
    cloud: "cloud_cover_mean",
  };
  const sums = {};
  const counts = {};
  for (const key of [...Object.keys(fields), "wet", "snow", "snowfall", "uv"]) {
    sums[key] = new Array(365).fill(0);
    counts[key] = new Array(365).fill(0);
  }
  const add = (key, i, v) => {
    if (v == null || Number.isNaN(v)) return;
    sums[key][i] += v;
    counts[key][i]++;
  };

  daily.time.forEach((date, t) => {
    const i = dayIndex(date);
    if (i < 0) return;
    for (const [key, src] of Object.entries(fields)) add(key, i, daily[src]?.[t]);
    const p = daily.precipitation_sum?.[t];
    if (p != null) add("wet", i, p >= WET_DAY_MM ? 100 : 0);
    const sn = daily.snowfall_sum?.[t];
    if (sn != null) {
      add("snowfall", i, sn);
      add("snow", i, sn >= SNOW_DAY_CM ? 100 : 0);
    }
    add("uv", i, uvEstimate(i, lat, elevation, daily.shortwave_radiation_sum?.[t]));
  });

  const avg = (key) => sums[key].map((s, i) => (counts[key][i] ? s / counts[key][i] : null));
  const days = {};
  for (const key of Object.keys(sums)) days[key] = smooth(avg(key));

  days.score = days.hi.map((_, i) =>
    niceScore({
      feelsF: cToF(days.feels[i]),
      dewF: cToF(days.dew[i]),
      wetPct: days.wet[i],
      cloudPct: days.cloud[i],
      windMph: kmhToMph(days.wind[i]),
    })
  );

  const months = MONTH_DAYS.map((len, m) => {
    const slice = (arr) => arr.slice(MONTH_START[m], MONTH_START[m] + len);
    const mean = (arr) => slice(arr).reduce((a, b) => a + b, 0) / len;
    return {
      hi: round(mean(days.hi), 1),
      lo: round(mean(days.lo), 1),
      precip: round(mean(days.precip) * len, 1), // average monthly total, mm
      wet: Math.round(mean(days.wet)),
      dew: round(mean(days.dew), 1),
      wind: round(mean(days.wind), 1),
      cloud: Math.round(mean(days.cloud)),
      score: Math.round(mean(days.score)),
      snow: round((mean(days.snowfall) || 0) * len, 1), // average monthly snowfall, cm
      snowDays: round(((mean(days.snow) || 0) / 100) * len, 1),
      uv: round(mean(days.uv) || 0, 1),
    };
  });

  const out = {};
  for (const [key, arr] of Object.entries(days)) {
    const digits = ["score", "wet", "cloud", "rh", "snow"].includes(key) ? 0 : key === "snowfall" ? 2 : 1;
    out[key] = arr.map((v) => round(v, digits));
  }

  return {
    days: out,
    months,
    counts: countDays(daily),
    year: {
      precip: round(months.reduce((a, m) => a + m.precip, 0), 0),
      wind: round(days.wind.reduce((a, b) => a + b, 0) / 365, 1),
      snow: round(months.reduce((a, m) => a + m.snow, 0), 1),
      snowDays: Math.round(months.reduce((a, m) => a + m.snowDays, 0)),
    },
    best: bestStretch(out.score),
  };
}

// One actual day's score. A wet day (1 mm or more) counts as 100% chance of rain, a dry day as 0%.
export function dayScore(daily, t) {
  const feels = daily.apparent_temperature_max?.[t];
  const dew = daily.dew_point_2m_mean?.[t];
  const precip = daily.precipitation_sum?.[t];
  const cloud = daily.cloud_cover_mean?.[t];
  const wind = daily.wind_speed_10m_mean?.[t];
  if ([feels, dew, precip, cloud, wind].some((v) => v == null || Number.isNaN(v))) return null;
  return niceScore({
    feelsF: cToF(feels),
    dewF: cToF(dew),
    wetPct: precip >= WET_DAY_MM ? 100 : 0,
    cloudPct: cloud,
    windMph: kmhToMph(wind),
  });
}

const BAND_KEYS = { Great: "great", Nice: "nice", Fair: "fair", Poor: "poor" };
const emptyCount = () => ({ great: 0, nice: 0, fair: 0, poor: 0 });

// How many actual days land in each score band: per year and per month, averaged over the years.
export function countDays(daily) {
  const months = MONTH_DAYS.map(emptyCount);
  const years = new Set();
  daily.time.forEach((date, t) => {
    const s = dayScore(daily, t);
    if (s == null) return;
    years.add(date.slice(0, 4));
    months[Number(date.slice(5, 7)) - 1][BAND_KEYS[band(s)]]++;
  });
  const n = years.size || 1;
  const perMonth = months.map((m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, round(v / n, 1)])));
  const year = emptyCount();
  for (const m of months) for (const k of Object.keys(year)) year[k] += m[k];
  for (const k of Object.keys(year)) year[k] = Math.round(year[k] / n);
  return { year, months: perMonth };
}

// This year so far, laid on the same 365-day calendar: actual values smoothed over 7 days so the
// line is readable, monthly rain totals, and how many days landed in each band.
export function buildRecent(daily, lat = 40, elevation = 0) {
  const fields = {
    hi: "temperature_2m_max",
    lo: "temperature_2m_min",
    wind: "wind_speed_10m_mean",
    dew: "dew_point_2m_mean",
    cloud: "cloud_cover_mean",
  };
  const raw = { score: new Array(365).fill(null), uv: new Array(365).fill(null) };
  for (const key of Object.keys(fields)) raw[key] = new Array(365).fill(null);
  const precip = new Array(12).fill(0);
  const snow = new Array(12).fill(0);
  const count = emptyCount();
  let last = -1;
  let through = null;
  daily.time.forEach((date, t) => {
    const i = dayIndex(date);
    if (i < 0) return;
    for (const [key, src] of Object.entries(fields)) {
      const v = daily[src]?.[t];
      if (v != null && !Number.isNaN(v)) raw[key][i] = v;
    }
    const s = dayScore(daily, t);
    if (s == null) return; // ERA5 runs about 5 days behind; later days come back empty
    raw.score[i] = s;
    raw.uv[i] = uvEstimate(i, lat, elevation, daily.shortwave_radiation_sum?.[t]);
    snow[Number(date.slice(5, 7)) - 1] += daily.snowfall_sum?.[t] || 0;
    count[BAND_KEYS[band(s)]]++;
    precip[Number(date.slice(5, 7)) - 1] += daily.precipitation_sum[t];
    if (i > last) {
      last = i;
      through = date;
    }
  });
  const days = {};
  for (const [key, arr] of Object.entries(raw)) {
    const digits = key === "score" || key === "cloud" ? 0 : 1; // uv keeps 1 decimal
    days[key] = centered(arr.slice(0, last + 1), 7).map((v) => round(v, digits));
  }
  return {
    through,
    days,
    precip: precip.map((p, m) => (MONTH_START[m] <= last ? round(p, 1) : null)),
    snow: snow.map((v, m) => (MONTH_START[m] <= last ? round(v, 1) : null)),
    counts: count,
  };
}

// Centered moving average that doesn't wrap and skips gaps.
function centered(values, window) {
  const half = Math.floor(window / 2);
  return values.map((v, i) => {
    if (v == null) return null;
    let sum = 0;
    let n = 0;
    for (let k = Math.max(0, i - half); k <= Math.min(values.length - 1, i + half); k++) {
      if (values[k] != null) {
        sum += values[k];
        n++;
      }
    }
    return sum / n;
  });
}

// The stretch of days around the year's peak that stay within 5 points of it.
export function bestStretch(scores) {
  const n = scores.length;
  let peak = 0;
  for (let i = 1; i < n; i++) if (scores[i] > scores[peak]) peak = i;
  const floor = scores[peak] - 5;
  let start = peak;
  let end = peak;
  let steps = 0;
  while (steps < n - 1 && scores[(start - 1 + n) % n] >= floor) {
    start = (start - 1 + n) % n;
    steps++;
  }
  while (steps < n - 1 && scores[(end + 1) % n] >= floor) {
    end = (end + 1) % n;
    steps++;
  }
  return { peak, start, end, score: scores[peak] };
}

function round(v, digits) {
  if (v == null) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
