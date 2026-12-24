// Live weather for a zip: current conditions, the next 24 hours and the next 7 days from the
// National Weather Service (worker/nws.js), with current conditions fitted to the zip (worker/spots.js), plus the current AQI from AirNow when a key is set
// (worker/airnow.js). Values stay metric (°C, km/h, mm, cm), like /api/climate; the page converts
// them. Answers are cached for 10 minutes at each Cloudflare location.

import { currentAqi } from "./airnow.js";
import { nwsLive, NwsError } from "./nws.js";
import { liveSource } from "./sources.js";

export const LIVE_SECONDS = 600;

async function asset(path, env) {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local${path}`));
  return res.ok ? res.json() : null;
}

// The zip's elevation from the NOAA build (for the UV estimate), or 0.
async function elevationOf(zip, env) {
  return (await asset(`/data/noaa/zips/${zip.slice(0, 3)}.json`, env))?.[zip]?.[0] ?? 0;
}

// A live-map city's airports, so its live view reads the very report the map shows; else none
// (the nearest reporting airport).
async function stationsOf(zip, env) {
  const row = ((await asset("/data/live-cities.json", env)) || []).find((r) => r[0] === zip);
  return row?.[5] || [];
}

// Returns { data: { tz, time, current, hours, week, days, source, aqi, aqiSource, aqiArea, aqiPollutant } } or { status } when NWS is down.
export async function zipLive(zip, lat, lon, env, { air: withAir = true } = {}) {
  try {
    const [weather, air] = await Promise.all([
      Promise.all([elevationOf(zip, env), stationsOf(zip, env)]).then(async ([elevation, stations]) => {
        const live = await nwsLive(zip, lat, lon, elevation, env, { stations });
        return { ...live, source: await liveSource(live.source, elevation, (path) => asset(path, env)) };
      }),
      withAir ? currentAqi(lat, lon, env) : null,
    ]);
    return { data: { ...weather, aqi: air?.aqi ?? null, aqiSource: air?.source, aqiArea: air?.area ?? null, aqiPollutant: air?.pollutant ?? null } };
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
