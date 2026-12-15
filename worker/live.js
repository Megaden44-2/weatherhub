// Live weather: current conditions, the next 24 hours and the next 7 days from Open-Meteo's
// forecast API, plus the current US AQI from its air-quality API. Values stay metric (°C, km/h, mm,
// cm), like /api/climate; the page converts them.
//
// Forecast calls are cheap (1 call per location), and answers are cached for 10 minutes at each
// Cloudflare location, so a busy zip costs at most about 150 calls a day.

const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const AIR_URL = "https://air-quality-api.open-meteo.com/v1/air-quality";
export const LIVE_SECONDS = 600;

const CURRENT = [
  "temperature_2m", "apparent_temperature", "relative_humidity_2m", "dew_point_2m", "wind_speed_10m", "wind_gusts_10m",
  "wind_direction_10m", "cloud_cover", "precipitation", "weather_code", "is_day", "uv_index",
];
const HOURLY = ["temperature_2m", "precipitation_probability", "weather_code", "is_day"];
const DAILY = [
  "temperature_2m_max", "temperature_2m_min", "apparent_temperature_max", "dew_point_2m_mean", "cloud_cover_mean",
  "wind_speed_10m_mean", "precipitation_sum", "precipitation_probability_max", "snowfall_sum", "weather_code",
  "uv_index_max", "sunrise", "sunset",
];

// Shorter names for the page.
const CURRENT_KEYS = {
  temperature_2m: "temp", apparent_temperature: "feels", relative_humidity_2m: "rh", dew_point_2m: "dew",
  wind_speed_10m: "wind", wind_gusts_10m: "gust", wind_direction_10m: "dir", cloud_cover: "cloud",
  precipitation: "precip", weather_code: "code", is_day: "isDay", uv_index: "uv",
};
const HOURLY_KEYS = { time: "time", temperature_2m: "temp", precipitation_probability: "pop", weather_code: "code", is_day: "isDay" };
const DAILY_KEYS = {
  time: "date", temperature_2m_max: "hi", temperature_2m_min: "lo", apparent_temperature_max: "feels", dew_point_2m_mean: "dew",
  cloud_cover_mean: "cloud", wind_speed_10m_mean: "wind", precipitation_sum: "precip", precipitation_probability_max: "pop",
  snowfall_sum: "snow", weather_code: "code", uv_index_max: "uv", sunrise: "sunrise", sunset: "sunset",
};

const rename = (obj, keys) => Object.fromEntries(Object.entries(keys).filter(([k]) => k in obj).map(([k, v]) => [v, obj[k]]));

// Live weather at one or more points, in the same order. Returns { data: [...] } or { status }.
// detail "full" (the zip page) adds hourly and daily; "current" (the map) is current conditions only.
export async function fetchLive(points, { detail = "full", air: withAir = true } = {}) {
  const params = new URLSearchParams({
    latitude: points.map((p) => p.lat.toFixed(3)).join(","),
    longitude: points.map((p) => p.lon.toFixed(3)).join(","),
    current: CURRENT.join(","),
    timezone: "auto",
  });
  if (detail === "full") {
    params.set("hourly", HOURLY.join(","));
    params.set("forecast_hours", "24");
    params.set("daily", DAILY.join(","));
    params.set("forecast_days", "7");
  }
  const airParams = new URLSearchParams({ latitude: params.get("latitude"), longitude: params.get("longitude"), current: "us_aqi" });
  const headers = { "User-Agent": "Fairweather" };
  const [wx, air] = await Promise.all([
    fetch(`${FORECAST_URL}?${params}`, { headers }),
    withAir ? fetch(`${AIR_URL}?${airParams}`, { headers }).catch(() => null) : null,
  ]);
  if (!wx.ok) {
    console.error("open-meteo forecast", wx.status, await wx.text());
    return { status: wx.status };
  }
  const list = [].concat(await wx.json());
  let airList = [];
  if (air?.ok) airList = [].concat(await air.json().catch(() => []));
  return {
    data: list.map((w, i) => {
      const aqi = airList[i]?.current?.us_aqi;
      const out = {
        tz: w.timezone,
        time: w.current?.time,
        current: rename(w.current || {}, CURRENT_KEYS),
        aqi: typeof aqi === "number" ? aqi : null,
      };
      if (detail === "full") {
        out.hours = rename(w.hourly || {}, HOURLY_KEYS);
        out.days = rename(w.daily || {}, DAILY_KEYS);
      }
      return out;
    }),
  };
}

export function liveError(status) {
  return status === 429
    ? "The weather service is busy. Please try again in a minute."
    : "The live weather service didn't respond. Please try again.";
}
