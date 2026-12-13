// The nice weather score. Shared by the Worker (worker/climate.js) and the page (app.js),
// so what the page explains always matches what the API computed.
// To change the formula, edit here and bump SCORE_VERSION so cached results refresh.

export const SCORE_VERSION = 1;

export const cToF = (c) => (c * 9) / 5 + 32;
export const kmhToMph = (k) => k / 1.609344;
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

// Points each factor earns (rating × weight), from inputs in °F, %, and mph.
export function factorPoints({ feelsF, dewF, wetPct, cloudPct, windMph }) {
  return {
    temperature: WEIGHTS.temperature * ratings.temperature(feelsF),
    humidity: WEIGHTS.humidity * ratings.humidity(dewF),
    rain: WEIGHTS.rain * ratings.rain(wetPct),
    clouds: WEIGHTS.clouds * ratings.clouds(cloudPct),
    wind: WEIGHTS.wind * ratings.wind(windMph),
  };
}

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
