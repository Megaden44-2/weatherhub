// The nice weather score. Shared by the Worker (worker/climate.js) and the page (app.js),
// so what the page explains always matches what the API computed.
// To change the formula, edit here and bump SCORE_VERSION so cached results refresh.

export const SCORE_VERSION = 2; // 2: the overnight low counts too (Dec 2026)

export const cToF = (c) => (c * 9) / 5 + 32;
export const kmhToMph = (k) => k / 1.609344;
const clamp10 = (x) => Math.max(0, Math.min(10, x));
// The overnight low range that rates 10 (°F).
export const NIGHT_LO = 55;
export const NIGHT_HI = 68;
// Each factor is rated 0 to 10. Inputs are in °F, %, and mph. See the README for the reasoning.
export const ratings = {
  // Feels-like daytime high: ideal 68 to 80°F, zero at 45°F and 95°F.
  temperature(f) {
    if (f >= 68 && f <= 80) return 10;
    return f < 68 ? clamp10(((f - 45) / 23) * 10) : clamp10(((95 - f) / 15) * 10);
  },
  // Overnight low: cool, comfortable nights of 55 to 68°F are ideal, zero at 35°F (frosty) and 80°F (muggy).
  night(f) {
    return nightRating(f, NIGHT_LO, NIGHT_HI);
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
  // Typical air quality index (EPA AQI): 35 or less is ideal, 110 or more scores zero.
  // Only counts when personalized (its standard weight is 0).
  air(aqi) {
    return clamp10(((110 - aqi) / 75) * 10);
  },
  // Estimated pollen level, 0 (none) to 10 (very high). Only counts when personalized.
  pollen(level) {
    return clamp10(10 - level);
  },
};

// The standard score leaves out air quality and pollen (weight 0); people can add them.
// Temperature's 35% share is split: 25% daytime high ("temperature"), 10% overnight low ("night").
export const WEIGHTS = { temperature: 2.5, night: 1, humidity: 1.5, rain: 2.5, clouds: 1.5, wind: 1, air: 0, pollen: 0 };

// The standard score, from inputs in °F, %, and mph (lowF is the overnight low).
export function niceScore(x) {
  return STANDARD.score(x);
}

// Points each factor earns with the standard weights (rating × weight).
export function factorPoints(x) {
  return STANDARD.points(x);
}

export function band(score) {
  if (score >= 80) return "Great";
  if (score >= 60) return "Nice";
  if (score >= 40) return "Fair";
  return "Poor";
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

// ---------- personalized scores ----------
// prefs: { weights: { temperature, humidity, rain, clouds, wind, air, pollen } (any scale, 0 = ignore),
//          idealLoF, idealHiF (the feels-like range that rates 10) }. Missing parts use the defaults.
// Weights are rescaled to add up to 10, so a score still runs 0 to 100.
//          nightLoF, nightHiF (the overnight low range that rates 10).
export const DEFAULT_PREFS = { weights: { ...WEIGHTS }, idealLoF: 68, idealHiF: 80, nightLoF: NIGHT_LO, nightHiF: NIGHT_HI };

export function normalizePrefs(prefs) {
  const saved = { ...(prefs?.weights || {}) };
  // Weights saved before the overnight low existed: split their temperature weight 5 to 2
  // between the daytime high and the low, as the standard weights do.
  if (prefs?.weights && saved.night == null && saved.temperature != null) {
    const t = Math.max(0, Number(saved.temperature) || 0);
    saved.temperature = (t * 5) / 7;
    saved.night = (t * 2) / 7;
  }
  const w = { ...WEIGHTS, ...saved };
  const total = Object.values(w).reduce((a, b) => a + Math.max(0, b), 0);
  const weights = {};
  for (const k of Object.keys(WEIGHTS)) weights[k] = total > 0 ? (Math.max(0, w[k]) / total) * 10 : WEIGHTS[k];
  let lo = Number(prefs?.idealLoF ?? 68);
  let hi = Number(prefs?.idealHiF ?? 80);
  if (!(lo <= hi)) [lo, hi] = [68, 80];
  let nLo = Number(prefs?.nightLoF ?? NIGHT_LO);
  let nHi = Number(prefs?.nightHiF ?? NIGHT_HI);
  if (!(nLo <= nHi)) [nLo, nHi] = [NIGHT_LO, NIGHT_HI];
  return { weights, idealLoF: lo, idealHiF: hi, nightLoF: nLo, nightHiF: nHi };
}

export function isDefaultPrefs(prefs) {
  if (!prefs) return true;
  const n = normalizePrefs(prefs);
  return n.idealLoF === 68 && n.idealHiF === 80 && n.nightLoF === NIGHT_LO && n.nightHiF === NIGHT_HI &&
    Object.keys(WEIGHTS).every((k) => Math.abs(n.weights[k] - WEIGHTS[k]) < 0.01);
}

// Temperature rating for a custom ideal range: 10 inside it, falling to 0 at 23°F below and 15°F above,
// the same slopes as the default 68 to 80°F range.
function tempRating(f, lo, hi) {
  if (f >= lo && f <= hi) return 10;
  return f < lo ? clamp10(((f - (lo - 23)) / 23) * 10) : clamp10((((hi + 15) - f) / 15) * 10);
}

// Overnight low rating for an ideal range: 10 inside it, falling to 0 at 20°F below and 12°F above.
function nightRating(f, lo, hi) {
  if (f >= lo && f <= hi) return 10;
  return f < lo ? clamp10(((f - (lo - 20)) / 20) * 10) : clamp10((((hi + 12) - f) / 12) * 10);
}

// lowF, aqi and pollen are optional inputs: where one is missing (no air monitor nearby, or no
// overnight low for a live reading), that factor drops out and the rest are scaled up to fill its share.
export function makeScorer(prefs) {
  const { weights, idealLoF, idealHiF, nightLoF, nightHiF } = normalizePrefs(prefs);
  const has = (v) => v != null && !Number.isNaN(v);
  const points = ({ feelsF, lowF, dewF, wetPct, cloudPct, windMph, aqi, pollen }) => ({
    temperature: weights.temperature * tempRating(feelsF, idealLoF, idealHiF),
    night: has(lowF) ? weights.night * nightRating(lowF, nightLoF, nightHiF) : null,
    humidity: weights.humidity * ratings.humidity(dewF),
    rain: weights.rain * ratings.rain(wetPct),
    clouds: weights.clouds * ratings.clouds(cloudPct),
    wind: weights.wind * ratings.wind(windMph),
    air: has(aqi) ? weights.air * ratings.air(aqi) : null,
    pollen: has(pollen) ? weights.pollen * ratings.pollen(pollen) : null,
  });
  const score = (x) => {
    const p = points(x);
    let sum = 0;
    let missing = 0;
    for (const [k, v] of Object.entries(p)) {
      if (v == null) missing += weights[k];
      else sum += v;
    }
    return Math.round(missing > 0 && missing < 10 ? (sum * 10) / (10 - missing) : sum);
  };
  return { weights, points, score };
}

const STANDARD = makeScorer(null);
