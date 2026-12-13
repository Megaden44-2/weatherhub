// Turns 10 years of daily Open-Meteo history into an average year, and scores how nice each day is.
// Pure functions only, so they run the same in the Worker and in tests.

export const SCORE_VERSION = 1;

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

const cToF = (c) => (c * 9) / 5 + 32;
const kmhToMph = (k) => k / 1.609344;
const clamp10 = (x) => Math.max(0, Math.min(10, x));

// Each factor is rated 0 to 10. Inputs are in °F, %, and mph. See the README for the reasoning.
export const ratings = {
  // Feels-like daytime high: ideal 68 to 80°F, zero at 45°F and 95°F.
  temperature(f) {
    if (f >= 68 && f <= 80) return 10;
    return f < 68 ? clamp10(((f - 45) / 23) * 10) : clamp10(((95 - f) / 15) * 10);
  },
  // Dew point: 55°F or less is ideal, 75°F or more is oppressive.
  humidity(dewF) {
    return clamp10(((75 - dewF) / 20) * 10);
  },
  // Chance of a wet day: 0% is ideal, 60% or more scores zero.
  rain(wetPct) {
    return clamp10(10 * (1 - wetPct / 60));
  },
  // Cloud cover: a few clouds (10 to 30%) is ideal, clear is nearly as good, overcast still scores 3.
  clouds(pct) {
    if (pct < 10) return 8 + pct / 5;
    if (pct <= 30) return 10;
    return 10 - (7 * (pct - 30)) / 70;
  },
  // Mean wind: calm to 10 mph is ideal, 30 mph or more scores zero.
  wind(mph) {
    return mph <= 10 ? 10 : clamp10(((30 - mph) / 20) * 10);
  },
};

export const WEIGHTS = { temperature: 3.5, humidity: 1.5, rain: 2.5, clouds: 1.5, wind: 1 };

export function niceScore({ feelsF, dewF, wetPct, cloudPct, windMph }) {
  const s =
    WEIGHTS.temperature * ratings.temperature(feelsF) +
    WEIGHTS.humidity * ratings.humidity(dewF) +
    WEIGHTS.rain * ratings.rain(wetPct) +
    WEIGHTS.clouds * ratings.clouds(cloudPct) +
    WEIGHTS.wind * ratings.wind(windMph);
  return Math.round(s);
}

export function band(score) {
  if (score >= 80) return "Great";
  if (score >= 60) return "Nice";
  if (score >= 40) return "Fair";
  return "Poor";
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
];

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
  };
  const sums = {};
  const counts = {};
  for (const key of [...Object.keys(fields), "wet"]) {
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
    };
  });

  const out = {};
  for (const [key, arr] of Object.entries(days)) {
    const digits = key === "score" || key === "wet" || key === "cloud" || key === "rh" ? 0 : 1;
    out[key] = arr.map((v) => round(v, digits));
  }

  return {
    days: out,
    months,
    year: {
      precip: round(months.reduce((a, m) => a + m.precip, 0), 0),
      wind: round(days.wind.reduce((a, b) => a + b, 0) / 365, 1),
    },
    best: bestStretch(out.score),
  };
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
