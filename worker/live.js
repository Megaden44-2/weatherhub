// Live weather for a zip: current conditions, the next 24 hours and the next 7 days from the
// National Weather Service (worker/nws.js), plus the current AQI from AirNow when a key is set
// (worker/airnow.js). Values stay metric (°C, km/h, mm, cm), like /api/climate; the page converts
// them. Answers are cached for 10 minutes at each Cloudflare location.

import { currentAqi } from "./airnow.js";
import { nwsLive, NwsError } from "./nws.js";

export const LIVE_SECONDS = 600;

// The zip's elevation from the NOAA build (for the UV estimate), or 0.
async function elevationOf(zip, env) {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local/data/noaa/zips/${zip.slice(0, 3)}.json`));
  if (!res.ok) return 0;
  return (await res.json())[zip]?.[0] ?? 0;
}

// Returns { data: { tz, time, current, hours, days, aqi, aqiSource } } or { status } when NWS is down.
export async function zipLive(zip, lat, lon, env, { air: withAir = true } = {}) {
  try {
    const [weather, air] = await Promise.all([
      elevationOf(zip, env).then((elevation) => nwsLive(zip, lat, lon, elevation, env)),
      withAir ? currentAqi(lat, lon, env) : null,
    ]);
    return { data: { ...weather, aqi: air?.aqi ?? null, aqiSource: air?.source } };
  } catch (err) {
    if (err instanceof NwsError) return { status: err.status };
    console.error("live", err);
    return { status: 500 };
  }
}

export function liveError(status) {
  return status === 429
    ? "The weather service is busy. Please try again in a minute."
    : "The live weather service didn't respond. Please try again.";
}
