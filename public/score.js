// The nice weather score, 0 to 100. Shared by the Worker (worker/climate.js) and the pages, so what
// a page explains always matches what the API computed. Everyone sees the same score.
//
// A day starts from its actual high, on a 0 to 100 curve that tops out from 68 to 78°F. Rain, clouds,
// humidity, wind and the overnight low then each take a share away. Multiplying, rather than adding
// points up, means one awful thing makes for a poor day however good the rest is, which is how people
// judge weather. The curves were set to Derek's ratings of 15 sample days and checked against a
// published "nice day" definition (see the README).
//
// To change the formula, edit here, mirror it in scripts/map_score.py, bump SCORE_VERSION (with
// CLIMATE_VERSION and SAVED_VERSION below) so stored results refresh, and rebuild YEAR_PERCENTILES (scripts/year-percentiles.mjs).

export const SCORE_VERSION = 3; // 3: the universal score, averaged over real days (Dec 2026)

// Where the pages get a zip's typical year. Browsers keep the answer for 30 days, so the address names the
// score, data and extras versions (a test checks they match the Worker's) and changes when any of them does.
export const CLIMATE_VERSION = "3.7.3.3";
export const climateUrl = (zip) => `/api/climate?zip=${encodeURIComponent(zip)}&v=${CLIMATE_VERSION}`;

// Marks a saved place's stored numbers as current; any other mark gets them fetched again. Bump it with
// SCORE_VERSION. 3.1: some marked 3 had been refreshed from a browser's old copy of the year. 3.2: local wind.
// 3.3: satellite clouds.
export const SAVED_VERSION = 3.3;

// A score as every page draws it: a ring filled to the score, never a plain number or a coloured tile, so it
// can't be mistaken for a temperature. size: "" beside text, "md" or "lg" with "/100" under the number.
export const scoreRing = (score, color, size = "", attrs = "") =>
  `<span class="ring${size ? ` ${size}` : ""}" style="--v:${score ?? 0};--c:${color}"${attrs && ` ${attrs}`}><b>${score ?? "…"}</b>${size ? "<small>/100</small>" : ""}</span>`;

export const cToF = (c) => (c * 9) / 5 + 32;
export const kmhToMph = (k) => k / 1.609344;

// Straight lines between [input, output] points, flat past the ends.
function curve(points, x) {
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const b = points[i];
    if (x <= b[0]) {
      const a = points[i - 1];
      return a[1] + ((b[1] - a[1]) * (x - a[0])) / (b[0] - a[0]);
    }
  }
  return points[points.length - 1][1];
}

export const CURVES = {
  // The day's high, °F: the score a dry, calm, sunny day with a mild night gets.
  high: [[15, 0], [32, 12], [40, 27], [45, 38], [50, 52], [55, 70], [60, 86], [65, 96], [68, 100], [78, 100], [82, 94], [84, 81], [88, 57], [92, 41], [97, 22], [105, 5], [112, 0]],
  // The rest are the share of the score a day keeps.
  rain: [[1, 0.8], [2, 0.73], [6, 0.6], [12, 0.45], [25, 0.32]], // mm, on a wet day
  clouds: [[40, 1], [50, 0.97], [75, 0.88], [100, 0.76]], // % cover
  humidity: [[60, 1], [64, 0.9], [68, 0.72], [72, 0.58], [76, 0.48]], // dew point, °F
  wind: [[11, 1], [15, 0.84], [20, 0.55], [28, 0.3]], // average mph
  night: [[30, 0.9], [50, 1], [68, 1], [78, 0.9]], // overnight low, °F
};

// What each factor does to a day. x: { hiF, lowF, dewF, rainPct, rainMm, cloudPct, windMph }.
// rainPct is 0 or 100 for a day that has happened, or a forecast's chance of rain; rainMm is how much
// falls if it rains. A missing low (a live reading has none) costs nothing.
export function factors({ hiF, lowF, dewF, rainPct = 0, rainMm = 0, cloudPct, windMph }) {
  // Humid air only bothers people once it's warm: the effect fades in from a 66 to a 74°F high.
  const warm = Math.max(0, Math.min(1, (hiF - 66) / 8));
  return {
    temperature: curve(CURVES.high, hiF) / 100,
    rain: 1 - (rainPct / 100) * (1 - curve(CURVES.rain, rainMm)),
    clouds: curve(CURVES.clouds, cloudPct),
    humidity: 1 - warm * (1 - curve(CURVES.humidity, dewF)),
    wind: curve(CURVES.wind, windMph),
    night: lowF == null || Number.isNaN(lowF) ? 1 : curve(CURVES.night, lowF),
  };
}

export const FACTORS = ["temperature", "rain", "clouds", "humidity", "wind", "night"];

const product = (f) => f.temperature * f.rain * f.clouds * f.humidity * f.wind * f.night;

export function niceScore(x) {
  return Math.round(100 * product(factors(x)));
}

// How the points a day falls short of 100 split between the factors: { temperature: 12, rain: 3, … }.
// They add up to 100 minus the (unrounded) score. Each factor's part is its share of the total cut,
// on a log scale, so the order they're applied in doesn't matter.
export function pointsLost(x) {
  const f = factors(x);
  const cut = (v) => (v === 1 ? 0 : -Math.log(Math.max(0.001, v)));
  const c = { temperature: cut(f.temperature), rain: cut(f.rain), clouds: cut(f.clouds), humidity: cut(f.humidity), wind: cut(f.wind), night: cut(f.night) };
  const total = c.temperature + c.rain + c.clouds + c.humidity + c.wind + c.night;
  const per = total > 0 ? (100 * (1 - product(f))) / total : 0;
  for (const k of FACTORS) c[k] *= per;
  return c;
}

// Score inputs for day i of a daily forecast (/api/now days, metric).
export function forecastInputs(d, i) {
  const rainPct = d.pop?.[i] ?? (d.precip[i] >= 1 ? 100 : 0);
  return {
    hiF: cToF(d.hi[i]),
    lowF: d.lo?.[i] == null ? null : cToF(d.lo[i]),
    dewF: cToF(d.dew[i]),
    rainPct,
    // The forecast amount already allows for the chance it stays dry; the score wants the amount if it rains.
    rainMm: rainPct > 0 ? (d.precip?.[i] ?? 0) / (rainPct / 100) : 0,
    cloudPct: d.cloud[i],
    windMph: kmhToMph(d.wind[i]),
  };
}

// Whether a forecast day has everything the score needs.
export const canScore = (d, i) => [d.hi, d.dew, d.cloud, d.wind].every((a) => a?.[i] != null);

// The word for a day's or a month's score. A whole year has no word: nearly every place averages
// 40 to 60, so years are compared with the rest of the country instead (yearPercentile).
export function band(score) {
  if (score >= 80) return "Great";
  if (score >= 60) return "Nice";
  if (score >= 40) return "Fair";
  return "Poor";
}

// Year-round averages of US zip codes: the score at every 5th percentile, 0 to 100, from
// scripts/year-percentiles.mjs (the lowest is set to 40, where nearly none fall below).
export const YEAR_PERCENTILES = [40, 43.3, 44.6, 45.8, 46.6, 47.2, 47.7, 48.3, 48.8, 49.3, 49.7, 50.1, 50.5, 51, 51.6, 52.4, 53.5, 54.7, 56, 60, 89];

// The share of US zip codes (1 to 99%) whose year-round average is below this one. Rounds first, so every
// page says the same about the same score.
export function yearPercentile(avg) {
  const q = YEAR_PERCENTILES;
  const pts = q.map((v, i) => [v, i * 5]);
  return Math.max(1, Math.min(99, Math.round(curve(pts, Math.round(avg)))));
}

// The band whose color a year-round average takes, by where it stands in the country.
export function yearBand(avg) {
  const p = yearPercentile(avg);
  return p >= 75 ? "Great" : p >= 50 ? "Nice" : p >= 25 ? "Fair" : "Poor";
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
