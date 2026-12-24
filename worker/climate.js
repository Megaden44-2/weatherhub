// Turns 10 years of daily weather (Open-Meteo-shaped; see worker/noaa.js) into an average year, and
// scores how nice each day is.
// Pure functions only, so they run the same in the Worker and in tests.

import { SCORE_VERSION, FACTORS, cToF, kmhToMph, niceScore, pointsLost, band, bestStretch } from "../public/score.js";

export { SCORE_VERSION, bestStretch };

// Bump when the shape of stored results changes, so cached cells are rebuilt.
// 3: rain, rainy days and snow matched to NOAA normals (precipFactors, wetCutoffs, snowFactors),
//    temperatures shifted to the zip's elevation (adjustForElevation).
// 4: built from NOAA station data instead of ERA5 via Open-Meteo (worker/noaa.js).
// 5: daily peak wind gusts (days.gust, gustLo, gustHi; months.gust, gustyDays; year.gust, gustyDays).
// 6: wind adjusted from the airports to the zip (scripts/build-wind-local.py).
// 7: daytime clouds and UV from satellites (scripts/build-sun.py), instead of ERA5's day and night clouds.
export const DATA_VERSION = 7;
// Stored results the leaderboard and city pages may show. Older rows are rebuilt by the cron
// (worker/board.js seedNext), one per run, and hidden until then.
// Rows from before the universal score (3.x) stay visible until the cron has rebuilt each place, with
// current scores filled in (worker/cityscores.js).
export const SHOWN_VERSIONS = [`${SCORE_VERSION}.${DATA_VERSION}`, "3.6", "3.5", "2.5", "2.4", "1.4"];

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH_START = MONTH_DAYS.reduce((acc, d, i) => (acc.push(i ? acc[i - 1] + MONTH_DAYS[i - 1] : 0), acc), []);
const SMOOTH_DAYS = 31; // same 31-day window WeatherSpark uses
const WET_DAY_MM = 1; // 1 mm (0.04 in) or more counts as a wet day

// Whether day t was wet. daily.wet_mm (set by withWetCutoffs) holds a cutoff per month that makes
// ERA5's wet days as common as 1 mm days are at the zip's rain gauges; without it, 1 mm.
function isWet(daily, t) {
  const p = daily.precipitation_sum?.[t];
  if (p == null || Number.isNaN(p)) return null;
  const cutoff = daily.wet_mm ? daily.wet_mm[Number(daily.time[t].slice(5, 7)) - 1] : WET_DAY_MM;
  return p >= cutoff;
}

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
  "uv_index_max",
  "wind_gusts_10m_max",
];

const SNOW_DAY_CM = 1; // 1 cm (0.4 in) of new snow or more counts as a snow day

// Peak UV index under a clear sky on day i (0..364): sun height at noon, the season's usual ozone, the Earth's
// distance from the sun, and height. Fitted, like the cloud curve below, to UV measured at 14 of NOAA's
// SURFRAD and SOLRAD stations (scripts/check-sun.py): clear days are off by 0.4 on average.
const OZONE_40N = [332, 333, 346, 350, 336, 314, 304, 297, 285, 280, 282, 297]; // Dobson units, by month
const OZONE_PER_DEG = [4.5, 4.5, 4.6, 3.8, 2.2, 2.2, 2, 1.1, 0.4, 0.9, 2.7, 3.1]; // more per degree north
export const UV_SUN = 2.581; // UV ~ sine of the sun's height to this power
export function clearSkyUv(i, latDeg, elevationM) {
  const rad = Math.PI / 180;
  const doy = i + 1;
  const decl = 23.44 * Math.sin((2 * Math.PI * (284 + doy)) / 365);
  const cosNoon = Math.cos((latDeg - decl) * rad);
  if (cosNoon <= 0) return 0;
  const m = (doy / 30.42 + 11.5) % 12; // months since mid-January
  const between = (xs) => xs[Math.floor(m)] * (1 - (m % 1)) + xs[(Math.floor(m) + 1) % 12] * (m % 1);
  const ozone = between(OZONE_40N) + between(OZONE_PER_DEG) * (Math.min(65, latDeg) - 40);
  const distance = 1 + 0.033 * Math.cos((2 * Math.PI * doy) / 365);
  return 10.86 * (1 + (0.131 * Math.max(0, elevationM || 0)) / 1000) * (300 / ozone) ** 1.23 * distance * cosNoon ** UV_SUN;
}

// The day's peak UV index with this much of the daytime sky covered (%). Peaks come through gaps, so clouds
// only cut them much on overcast days (by about half).
export function uvEstimate(i, latDeg, elevationM, cloudPct) {
  if (cloudPct == null || Number.isNaN(cloudPct)) return null;
  return clearSkyUv(i, latDeg, elevationM) * (1 - 0.487 * (Math.max(0, Math.min(100, cloudPct)) / 100) ** 5.42);
}

// A few dozen zips have weather stations nearby but none that measured rain. Stand in days that match the
// zip's NOAA normals: each month's usual number of wet days, evenly spaced, sharing its usual rain.
// Where there are no normals either (parts of Alaska) the days count as dry, so the zip still gets a score.
// normals: mm per month; wetDays: wet days per month.
export function fillRain(daily, normals, wetDays) {
  if (daily.precipitation_sum?.some((v) => v != null)) return daily;
  const precipitation_sum = daily.time.map((date) => {
    const m = Number(date.slice(5, 7)) - 1;
    const d = Number(date.slice(8, 10));
    const perDay = (normals && wetDays?.[m] || 0) / MONTH_DAYS[m];
    return Math.floor(d * perDay) > Math.floor((d - 1) * perDay) ? normals[m] / wetDays[m] : 0;
  });
  const snowfall_sum = precipitation_sum.map((p, t) => {
    const mean = (daily.temperature_2m_max[t] + daily.temperature_2m_min[t]) / 2;
    return p * Math.max(0, Math.min(1, (3 - mean) / 4)) * 0.7; // as synthDaily in noaa.js
  });
  return { ...daily, precipitation_sum, snowfall_sum };
}

// ERA5 spreads rain over a ~25 km grid cell, so near mountains and water it can be badly off
// (Port Ludlow, WA: ~58 in a year in ERA5, ~30 in at nearby gauges). normals are NOAA's average
// monthly totals in mm for the zip (public/data/precip/, from scripts/build-precip.py). Returns
// 12 multipliers that bring ERA5's average for each month to the normal, or null without normals.
// A month ERA5 has almost no rain in (deserts) uses the yearly ratio, so one stray storm can't
// blow up the factor.
export function precipFactors(daily, normals) {
  if (!Array.isArray(normals) || normals.length !== 12) return null;
  const sums = new Array(12).fill(0);
  const days = new Array(12).fill(0);
  daily.time.forEach((date, t) => {
    const p = daily.precipitation_sum?.[t];
    if (p == null || Number.isNaN(p)) return;
    const m = Number(date.slice(5, 7)) - 1;
    sums[m] += p;
    days[m]++;
  });
  const model = sums.map((s, m) => (days[m] ? (s / days[m]) * MONTH_DAYS[m] : null));
  if (model.some((v) => v == null)) return null;
  const modelYear = model.reduce((a, b) => a + b, 0);
  const normalYear = normals.reduce((a, b) => a + b, 0);
  if (modelYear < 1) return null;
  const yearly = normalYear / modelYear;
  const clamp = (f) => Math.min(5, Math.max(0.1, f));
  return model.map((v, m) => round(clamp(v >= 5 ? normals[m] / v : yearly), 3));
}

// A copy of daily with rain multiplied by each month's factor, and snow by snowFactors (or, without
// them, the rain factors).
export function applyPrecipFactors(daily, factors, snowFactors = factors) {
  if (!factors && !snowFactors) return daily;
  const scale = (arr, f) =>
    arr && f ? daily.time.map((date, t) => (arr[t] == null ? arr[t] : arr[t] * f[Number(date.slice(5, 7)) - 1])) : arr;
  return { ...daily, precipitation_sum: scale(daily.precipitation_sum, factors), snowfall_sum: scale(daily.snowfall_sum, snowFactors) };
}

// Open-Meteo turns ERA5's snow water into centimetres at 7 cm per cm of water, but US snow averages
// about 10 to 12 to one, so its snowfall reads ~30% low in snowy cities (Boston: 32 in a year
// against 49 at Logan). 10:1, the usual rule of thumb, brings it in line.
const SNOW_RATIO = 10 / 7;
const SNOW_KM = 50; // stations this close...
const SNOW_ELEV_M = 200; // ...and this close in height count for a zip's snow
const SNOW_STATIONS = 3;

// The zip's monthly snowfall normals (cm), from NOAA stations near it and at about its height:
// up to 3 within 50 km and 200 m, weighted by 1 / distance squared. stations: public/data/snow.json.
// Null when there's none, or when the zip's elevation is unknown.
export function snowTargets(stations, lat, lon, elevation) {
  const use = snowStations(stations, lat, lon, elevation);
  if (!use) return null;
  const weights = use.map(([km]) => 1 / Math.max(km, 1) ** 2);
  const total = weights.reduce((a, b) => a + b, 0);
  return Array.from({ length: 12 }, (_, m) => round(use.reduce((a, [, vals], k) => a + weights[k] * vals[m], 0) / total, 1));
}

// The stations snowTargets blends, nearest first: [km, monthly normals, elevation m], or null.
export function snowStations(stations, lat, lon, elevation) {
  if (!Array.isArray(stations) || elevation == null) return null;
  const near = [];
  const cos = Math.cos((lat * Math.PI) / 180);
  for (const [slat, slon, selev, vals] of stations) {
    if (Math.abs(slat - lat) > 0.5 || Math.abs(selev - elevation) > SNOW_ELEV_M) continue;
    const km = 111.2 * Math.hypot(slat - lat, (slon - lon) * cos);
    if (km <= SNOW_KM) near.push([km, vals, selev]);
  }
  if (!near.length) return null;
  near.sort((a, b) => a[0] - b[0]);
  return near.slice(0, SNOW_STATIONS);
}

// Multipliers for ERA5's monthly snowfall: to the station normals where there are some and ERA5
// has snow that month to scale, else the rain factor times the 10:1 snow ratio.
export function snowFactors(daily, targets, rainFactors) {
  const sums = new Array(12).fill(0);
  const days = new Array(12).fill(0);
  daily.time.forEach((date, t) => {
    const v = daily.snowfall_sum?.[t];
    if (v == null || Number.isNaN(v)) return;
    const m = Number(date.slice(5, 7)) - 1;
    sums[m] += v;
    days[m]++;
  });
  return sums.map((s, m) => {
    const base = (rainFactors?.[m] ?? 1) * SNOW_RATIO;
    const model = days[m] ? (s / days[m]) * MONTH_DAYS[m] : 0;
    if (!targets || model < 0.5) return round(base, 3);
    return round(Math.min(5, targets[m] / model), 3);
  });
}

// ERA5 comes at the grid point's height; a zip in a valley or up a hill is warmer or cooler.
// Shift temperatures by the standard lapse rate (6.5 °C per km) and dew point by 2 °C per km.
const LAPSE_C_PER_M = 0.0065;
const DEW_LAPSE_C_PER_M = 0.002;
export function adjustForElevation(daily, fromM, toM) {
  if (fromM == null || toM == null || Math.abs(fromM - toM) < 1) return daily;
  const rise = fromM - toM;
  const shift = (arr, by) => arr && arr.map((v) => (v == null ? v : round(v + by, 2)));
  return {
    ...daily,
    temperature_2m_max: shift(daily.temperature_2m_max, rise * LAPSE_C_PER_M),
    temperature_2m_min: shift(daily.temperature_2m_min, rise * LAPSE_C_PER_M),
    apparent_temperature_max: shift(daily.apparent_temperature_max, rise * LAPSE_C_PER_M),
    dew_point_2m_mean: shift(daily.dew_point_2m_mean, rise * DEW_LAPSE_C_PER_M),
  };
}

// ERA5 drizzles: it has 30 to 60% more days with 1 mm of rain than gauges record, even once the
// totals are right. targets are the zip's average wet days (1 mm or more) per month at nearby
// gauges. For each month, returns the rain amount that ERA5's targets[m]-th wettest day per year
// reaches, so counting days at or above it gives the gauges' number. Run on corrected rain.
export function wetCutoffs(daily, targets) {
  if (!Array.isArray(targets) || targets.length !== 12 || targets.some((v) => v == null)) return null;
  const byMonth = Array.from({ length: 12 }, () => []);
  daily.time.forEach((date, t) => {
    const p = daily.precipitation_sum?.[t];
    if (p != null && !Number.isNaN(p)) byMonth[Number(date.slice(5, 7)) - 1].push(p);
  });
  return byMonth.map((vals, m) => {
    if (!vals.length) return WET_DAY_MM;
    vals.sort((a, b) => b - a);
    const years = vals.length / MONTH_DAYS[m];
    const k = Math.round(targets[m] * years);
    const cutoff = k <= 0 ? vals[0] + 0.01 : vals[Math.min(k, vals.length) - 1];
    return round(Math.min(10, Math.max(0.2, cutoff)), 2);
  });
}

// A copy of daily that counts wet days with these monthly cutoffs (null: the plain 1 mm).
export function withWetCutoffs(daily, cutoffs) {
  return cutoffs ? { ...daily, wet_mm: cutoffs } : daily;
}

// daily: Open-Meteo's `daily` object (metric units). Returns the average year, all metric.
export function buildClimate(daily) {
  const fields = {
    hi: "temperature_2m_max",
    lo: "temperature_2m_min",
    feels: "apparent_temperature_max",
    precip: "precipitation_sum",
    wind: "wind_speed_10m_mean",
    dew: "dew_point_2m_mean",
    rh: "relative_humidity_2m_mean",
    cloud: "cloud_cover_mean",
    gust: "wind_gusts_10m_max",
  };
  const sums = {};
  const counts = {};
  const lostSums = Object.fromEntries(FACTORS.map((k) => [k, new Array(365).fill(0)]));
  for (const key of [...Object.keys(fields), "wet", "snow", "snowfall", "uv", "gusty", "score"]) {
    sums[key] = new Array(365).fill(0);
    counts[key] = new Array(365).fill(0);
  }
  const add = (key, i, v) => {
    if (v == null || Number.isNaN(v)) return;
    sums[key][i] += v;
    counts[key][i]++;
  };

  const gustsByDay = Array.from({ length: 365 }, () => []);
  const scoresByDay = Array.from({ length: 365 }, () => []);
  daily.time.forEach((date, t) => {
    const i = dayIndex(date);
    if (i < 0) return;
    for (const [key, src] of Object.entries(fields)) add(key, i, daily[src]?.[t]);
    const p = daily.precipitation_sum?.[t];
    if (p != null) add("wet", i, isWet(daily, t) ? 100 : 0);
    const sn = daily.snowfall_sum?.[t];
    if (sn != null) {
      add("snowfall", i, sn);
      add("snow", i, sn >= SNOW_DAY_CM ? 100 : 0);
    }
    add("uv", i, daily.uv_index_max?.[t]);
    const inputs = dayInputs(daily, t);
    if (inputs) {
      const s = niceScore(inputs);
      add("score", i, s);
      scoresByDay[i].push(s);
      const lost = pointsLost(inputs);
      for (const k of FACTORS) lostSums[k][i] += lost[k];
    }
    const g = daily.wind_gusts_10m_max?.[t];
    if (g != null && !Number.isNaN(g)) {
      add("gusty", i, g >= GUSTY_KMH ? 100 : 0);
      gustsByDay[i].push(g);
    }
  });

  const avg = (key) => sums[key].map((s, i) => (counts[key][i] ? s / counts[key][i] : null));
  const days = {};
  const raw = {};
  for (const key of Object.keys(sums)) {
    raw[key] = avg(key);
    days[key] = smooth(raw[key]);
  }

  // The usual range of a day's peak gust: 10th to 90th percentile of the actual days within 15
  // days of the date, over all the years (so most days' peaks fall inside it).
  const [gustLo, gustHi] = gustRange(gustsByDay);
  days.gustLo = gustLo;
  days.gustHi = gustHi;

  // The typical score of a date is the average of its actual days' scores, not the score of its average
  // weather: a mix of lovely and washed-out days isn't the same as a string of drizzly ones.
  // days.lost says where the missing points went, by factor (they add up to 100 minus the score).
  const lost = {};
  for (const k of FACTORS) {
    lost[k] = smooth(lostSums[k].map((v, i) => (counts.score[i] ? v / counts.score[i] : null))).map((v) => round(v, 1));
  }

  const months = MONTH_DAYS.map((len, m) => {
    // Month figures average the month's own days, before the 31-day smoothing that the charts use,
    // so a dry July isn't topped up by a wet June (and a hot July not cooled by June).
    const slice = (arr) => arr.slice(MONTH_START[m], MONTH_START[m] + len).filter((v) => v != null);
    const mean = (arr) => {
      const vals = slice(arr);
      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };
    return {
      hi: round(mean(raw.hi), 1),
      lo: round(mean(raw.lo), 1),
      precip: round(mean(raw.precip) * len, 1), // average monthly total, mm
      wet: Math.round(mean(raw.wet)),
      dew: round(mean(raw.dew), 1),
      wind: round(mean(raw.wind), 1),
      cloud: Math.round(mean(raw.cloud)),
      score: Math.round(mean(raw.score)),
      snow: round((mean(raw.snowfall) || 0) * len, 1), // average monthly snowfall, cm
      snowDays: round(((mean(raw.snow) || 0) / 100) * len, 1),
      uv: round(mean(raw.uv) || 0, 1),
      gust: round(mean(raw.gust), 1),
      gustyDays: raw.gusty.some((v) => v != null) ? round(((mean(raw.gusty) || 0) / 100) * len, 1) : null,
    };
  });

  const out = {};
  for (const [key, arr] of Object.entries(days)) {
    const digits = ["score", "wet", "cloud", "rh", "snow", "gusty"].includes(key) ? 0 : key === "snowfall" ? 2 : 1;
    out[key] = arr.map((v) => round(v, digits));
  }

  out.lost = lost;

  return {
    days: out,
    scoreRange: scoreRange(scoresByDay),
    months,
    counts: countDays(daily),
    year: {
      precip: round(months.reduce((a, m) => a + m.precip, 0), 0),
      wind: round(days.wind.reduce((a, b) => a + b, 0) / 365, 1),
      snow: round(months.reduce((a, m) => a + m.snow, 0), 1),
      snowDays: Math.round(months.reduce((a, m) => a + m.snowDays, 0)),
      gust: days.gust.every((v) => v == null) ? null : round(days.gust.reduce((a, b) => a + (b ?? 0), 0) / days.gust.filter((v) => v != null).length, 1),
      gustyDays: months.some((m) => m.gustyDays != null) ? Math.round(months.reduce((a, m) => a + (m.gustyDays || 0), 0)) : null,
    },
    best: bestStretch(out.score),
  };
}

// A day counts as gusty when its peak gust reaches 40 mph, the usual threshold of a wind advisory's
// gusts (45 mph) less a little, and where loose things start to blow around.
export const GUSTY_KMH = 64.4; // 40 mph
const GUST_WINDOW = 15;

// 10th and 90th percentile of the daily peaks within GUST_WINDOW days of each date, then smoothed
// like the other lines. Nulls without gust data.
function gustRange(byDay) {
  const lo = new Array(365).fill(null);
  const hi = new Array(365).fill(null);
  for (let i = 0; i < 365; i++) {
    const vals = [];
    for (let k = -GUST_WINDOW; k <= GUST_WINDOW; k++) vals.push(...byDay[(i + k + 365) % 365]);
    if (vals.length < 20) continue;
    vals.sort((a, b) => a - b);
    const q = (p) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))];
    lo[i] = q(0.1);
    hi[i] = q(0.9);
  }
  return [smooth(lo, 15), smooth(hi, 15)];
}

// How a week's scores spread, so a page can say how unusual a day is: for each of 52 weeks, the score
// at every 5th percentile (21 numbers) of the actual days within RANGE_DAYS of day 3 + 7 × week.
const RANGE_DAYS = 10;
function scoreRange(byDay) {
  return Array.from({ length: 52 }, (_, w) => {
    const vals = [];
    for (let k = -RANGE_DAYS; k <= RANGE_DAYS; k++) vals.push(...byDay[(3 + 7 * w + k + 365) % 365]);
    if (vals.length < 40) return null;
    vals.sort((a, b) => a - b);
    return Array.from({ length: 21 }, (_, q) => vals[Math.round((q / 20) * (vals.length - 1))]);
  });
}

// The score inputs of one actual day, or null when something is missing. A wet day (at the zip's
// cutoff, isWet) scores by how much rain fell; any other day is dry.
function dayInputs(daily, t) {
  const hi = daily.temperature_2m_max?.[t];
  const low = daily.temperature_2m_min?.[t];
  const dew = daily.dew_point_2m_mean?.[t];
  const precip = daily.precipitation_sum?.[t];
  const cloud = daily.cloud_cover_mean?.[t];
  const wind = daily.wind_speed_10m_mean?.[t];
  if ([hi, dew, precip, cloud, wind].some((v) => v == null || Number.isNaN(v))) return null;
  return {
    hiF: cToF(hi),
    lowF: low == null || Number.isNaN(low) ? null : cToF(low), // a missing low costs nothing
    dewF: cToF(dew),
    rainPct: isWet(daily, t) ? 100 : 0,
    rainMm: precip,
    cloudPct: cloud,
    windMph: kmhToMph(wind),
  };
}

// One actual day's score.
export function dayScore(daily, t) {
  const inputs = dayInputs(daily, t);
  return inputs && niceScore(inputs);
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
export function buildRecent(daily) {
  const fields = {
    hi: "temperature_2m_max",
    lo: "temperature_2m_min",
    wind: "wind_speed_10m_mean",
    dew: "dew_point_2m_mean",
    cloud: "cloud_cover_mean",
    feels: "apparent_temperature_max",
    gust: "wind_gusts_10m_max",
  };
  const raw = { score: new Array(365).fill(null), uv: new Array(365).fill(null), wet: new Array(365).fill(null) };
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
    raw.wet[i] = isWet(daily, t) ? 100 : 0;
    raw.uv[i] = daily.uv_index_max?.[t] ?? null;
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
    const digits = key === "score" || key === "cloud" || key === "wet" ? 0 : 1; // uv keeps 1 decimal
    // Gusts stay day by day: the point of them is the spikes a 7-day average would flatten.
    const shown = key === "gust" ? arr.slice(0, last + 1) : centered(arr.slice(0, last + 1), 7);
    days[key] = shown.map((v) => round(v, digits));
  }
  if (days.gust?.every((v) => v == null)) delete days.gust;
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

function round(v, digits) {
  if (v == null) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
