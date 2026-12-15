// Live air quality (US AQI) from EPA's AirNow API. It needs a free key (docs.airnowapi.org),
// kept as the Cloudflare secret AIRNOW_KEY; without one, live AQI is simply left out and the
// page says there's no reading. The typical-year air quality comes from EPA AirData files and
// doesn't need this.

const API = "https://www.airnowapi.org";
const HEADERS = { "User-Agent": "Fairweather (https://fairweather.megaden.cc)" };

// Current AQI near a point (the worst pollutant reported within 50 miles): { aqi, source }. aqi
// is null when there's none, and source says why (no key, AirNow's error status, no monitor
// nearby), so a missing reading can be told apart from a setup problem.
export async function currentAqi(lat, lon, env) {
  if (!env.AIRNOW_KEY) return { aqi: null, source: "no key" };
  const q = new URLSearchParams({
    format: "application/json", latitude: lat.toFixed(4), longitude: lon.toFixed(4), distance: "50", API_KEY: env.AIRNOW_KEY,
  });
  try {
    const res = await fetch(`${API}/aq/observation/latLong/current/?${q}`, { headers: HEADERS });
    if (!res.ok) {
      console.error("airnow", res.status, (await res.text()).slice(0, 200));
      return { aqi: null, source: `AirNow ${res.status}` };
    }
    const rows = await res.json();
    const aqis = (Array.isArray(rows) ? rows : []).map((r) => r.AQI).filter((v) => typeof v === "number" && v >= 0);
    return aqis.length ? { aqi: Math.max(...aqis), source: "AirNow" } : { aqi: null, source: "no monitor nearby" };
  } catch (err) {
    console.error("airnow", err);
    return { aqi: null, source: "AirNow unreachable" };
  }
}

const km = (aLat, aLon, bLat, bLon) => {
  const x = (bLon - aLon) * Math.cos(((aLat + bLat) / 2) * (Math.PI / 180));
  return 111.2 * Math.hypot(bLat - aLat, x);
};

// Current AQI at many points from one call (every US monitor's last hour): for each point the
// worst reading among monitors within 25 km, else the nearest within 75 km. Returns an array
// in the points' order (null where none), or null when there's no key or the call fails.
export async function aqiAtPoints(points, env, now = Date.now()) {
  if (!env.AIRNOW_KEY) return null;
  const hour = new Date(now - 3600000).toISOString().slice(0, 13);
  const q = new URLSearchParams({
    startDate: hour, endDate: hour, parameters: "OZONE,PM25,PM10", BBOX: "-170,15,-60,72", dataType: "A",
    format: "application/json", verbose: "0", monitorType: "0", includerawconcentrations: "0", API_KEY: env.AIRNOW_KEY,
  });
  let rows;
  try {
    const res = await fetch(`${API}/aq/data/?${q}`, { headers: HEADERS });
    if (!res.ok) {
      console.error("airnow map", res.status, (await res.text()).slice(0, 200));
      return null;
    }
    rows = await res.json();
  } catch (err) {
    console.error("airnow map", err);
    return null;
  }
  const sites = (Array.isArray(rows) ? rows : []).filter((r) => typeof r.AQI === "number" && r.AQI >= 0);
  return points.map((p) => {
    let worst = null;
    let nearest = null;
    let nearestKm = 75;
    for (const s of sites) {
      if (Math.abs(s.Latitude - p.lat) > 1 || Math.abs(s.Longitude - p.lon) > 1.5) continue;
      const d = km(p.lat, p.lon, s.Latitude, s.Longitude);
      if (d <= 25) worst = Math.max(worst ?? 0, s.AQI);
      if (d < nearestKm) [nearest, nearestKm] = [s.AQI, d];
    }
    return worst ?? nearest;
  });
}
