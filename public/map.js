// Fairweather US map: heat-map layers of a typical month (or the whole year) for the lower 48,
// Alaska, Hawaii and Puerto Rico, from the grids scripts/build-map.py builds into /data/map/.
// Click or tap anywhere to drop a pin, see that spot's numbers and open the nearest zip's page.

import "./shell.js?v=9"; // the shared header buttons and Favorites sidebar: first, before anything looks for them
import { band, canScore, climateUrl, forecastInputs, niceScore, scoreRing, yearPercentile } from "./score.js?v=10";
import { attachSearch } from "./search.js?v=2";
import { addLocateButton, devicePosition } from "./locate.js?v=3";
import { loadSaved, setupPlaces } from "./map-places.js?v=11";
import { TERRAIN_PX, detailField, heightIn, terrainTile, tileAt, tileLat, tileLng, valueAtHeight } from "./map-detail.js?v=1";
import { FREE_LIVE_LAYERS, LOCK_ICON, limited, upsell } from "./plus.js?v=5";

const maplibregl = window.maplibregl;
const $ = (id) => document.getElementById(id);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
// OpenFreeMap base maps, one for each site theme (public/theme.js).
const STYLE_URLS = { light: "https://tiles.openfreemap.org/styles/positron", dark: "https://tiles.openfreemap.org/styles/dark" };
const theme = () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");
const VIEWS = {
  conus: [[-124.7, 24.5], [-66.9, 49.4]],
  ak: [[-168, 54.5], [-130, 71.4]],
  hi: [[-160.3, 18.9], [-154.8, 22.3]],
  pr: [[-67.3, 17.9], [-65.2, 18.55]],
};
// Bump when the files in /data/map/ change, so browsers don't keep the old ones for hours.
const DATA_V = 7;
const PIN_MAX_KM = 60; // farther than this from any zip (open sea, wilderness): no zip page to offer

let units = localStorage.getItem("units") === "metric" ? "metric" : "us";
const us = () => units === "us";

// ---------- formatting ----------
const fToC = (f) => ((f - 32) * 5) / 9;
const cToF = (c) => (c * 9) / 5 + 32;
const tempText = (c) => (us() ? `${Math.round(cToF(c))}°F` : `${Math.round(c)}°C`);
const inches = (v) => (v < 10 ? v.toFixed(1) : Math.round(v));
const pick = (bands, v) => (bands.find((b) => v < b[0]) || bands[bands.length - 1])[1];

const DEW_BANDS = [[50, "Dry"], [60, "Comfortable"], [65, "Sticky"], [70, "Muggy"], [Infinity, "Oppressive"]];
const WIND_BANDS = [[4, "Calm"], [8, "Light breeze"], [13, "Breezy"], [19, "Windy"], [Infinity, "Very windy"]];
const CLOUD_BANDS = [[20, "Clear"], [40, "Mostly clear"], [60, "Partly cloudy"], [80, "Mostly cloudy"], [Infinity, "Overcast"]];
const UV_BANDS = [[3, "Low"], [6, "Moderate"], [8, "High"], [11, "Very high"], [Infinity, "Extreme"]];
const AQI_BANDS = [[51, "Good"], [101, "Moderate"], [151, "Unhealthy for some"], [Infinity, "Unhealthy"]];

// Radar echo strength (dBZ) in the National Weather Service's own colours, measured by matching its pictures
// against the raw radar grid of the same minute (60 and up are too rare to have been checked).
const RADAR_STOPS = [[-5, "#a8aeb4"], [0, "#8f98b4"], [5, "#6376a8"], [10, "#465f9f"], [15, "#5db1cb"], [20, "#52d6a2"], [25, "#0ece14"], [30, "#0b9110"], [35, "#0a680a"], [40, "#638f06"], [45, "#ffd300"], [50, "#ffa500"], [55, "#ff2200"], [60, "#710000"], [65, "#ff92ff"]];
const DRY = -Infinity; // nothing on the radar
const RADAR_BANDS = [[20, "Very light"], [35, "Light"], [45, "Moderate"], [55, "Heavy"], [Infinity, "Extreme"]];

// Each layer: grid name, how a year sums up, colour stops in US units (°F, inches, mph...),
// and how to show a value (v is in the grid's own units: °C, mm, cm, km/h, %).
const LAYERS = [
  {
    id: "score", label: "Fairweather score", note: "How nice the weather is, from 0 to 100. Higher is nicer.", grid: "score", year: "mean",
    stops: [[10, "#d9534f"], [32, "#ff9a76"], [50, "#ffcf6e"], [68, "#d7ec74"], [82, "#7fe3a5"], [95, "#2fb37a"]],
    // Most places average 40 to 60 over a year, so the year gets its own scale (colours by where a
    // score stands among US zip codes, as yearBand in score.js).
    yearStops: [[25, "#d9534f"], [43, "#ff9a76"], [48.5, "#ffcf6e"], [52, "#d7ec74"], [60, "#7fe3a5"], [80, "#2fb37a"]],
    toUS: (v) => v, text: (v, year) => (year ? `Score ${Math.round(v)} of 100` : `Score ${Math.round(v)} of 100 · ${band(Math.round(v))}`),
    ticks: [[30, "Poor"], [50, "Fair"], [70, "Nice"], [90, "Great"]],
    yearTicks: [[25, "25"], [43, "43"], [48.5, "48"], [52, "52"], [60, "60"], [80, "80+"]],
  },
  {
    id: "hi", label: "Daytime highs", grid: "hi", year: "mean", temp: true,
    stops: [[-10, "#3d2a8c"], [10, "#2f6db5"], [32, "#7fc4e8"], [50, "#a9dca0"], [65, "#f4e06d"], [80, "#f39c4a"], [95, "#d9452b"], [110, "#8e1b2f"]],
    toUS: cToF, text: tempText,
  },
  {
    id: "lo", label: "Overnight lows", grid: "lo", year: "mean", temp: true,
    stops: [[-20, "#3d2a8c"], [0, "#2f6db5"], [25, "#7fc4e8"], [40, "#a9dca0"], [55, "#f4e06d"], [68, "#f39c4a"], [80, "#d9452b"]],
    toUS: cToF, text: tempText,
  },
  {
    id: "feels", label: "Feels like", grid: "feels", year: "mean", temp: true,
    stops: [[-10, "#3d2a8c"], [10, "#2f6db5"], [32, "#7fc4e8"], [50, "#a9dca0"], [65, "#f4e06d"], [80, "#f39c4a"], [95, "#d9452b"], [110, "#8e1b2f"]],
    toUS: cToF, text: (v) => `${tempText(v)} afternoons`,
  },
  {
    // Live view only: NOAA's weather radar, drawn from its own picture tiles. Values are radar echo strength (dBZ).
    id: "radar", label: "Rain & snow", radar: true, only: "live",
    stops: RADAR_STOPS.slice(1),
    ticks: [[20, "Very light"], [32, "Light"], [47, "Moderate"], [57, "Heavy"]],
    toUS: (v) => v, text: (v) => (v === DRY ? "No rain or snow" : `${pick(RADAR_BANDS, v)} rain or snow`),
  },
  {
    id: "pop", label: "Chance of rain or snow", only: "forecast",
    stops: [[0, "#f2e3c2"], [15, "#dbe6bf"], [30, "#9fd3b4"], [50, "#55aec0"], [75, "#2f6fb0"], [100, "#2a2a78"]],
    toUS: (v) => v, text: (v) => `${Math.round(v)}% chance of rain or snow`, unit: () => "%",
  },
  {
    id: "precip", label: "Rain", grid: "precip", year: "sum",
    stops: [[0, "#f2e3c2"], [0.8, "#c8e3b0"], [1.7, "#7dc6a8"], [3, "#3f9fc2"], [4.5, "#2c6db0"], [7, "#3a3a8f"], [10, "#2a1a5e"]],
    yearStops: [[0, "#f2e3c2"], [10, "#c8e3b0"], [20, "#7dc6a8"], [35, "#3f9fc2"], [50, "#2c6db0"], [80, "#3a3a8f"], [120, "#2a1a5e"]],
    toUS: (mm) => mm / 25.4,
    text: (mm, year) => (us() ? `${inches(mm / 25.4)}″` : `${Math.round(mm)} mm`) + (year ? " a year" : " in the month"),
    unit: () => (us() ? "″" : " mm"), fromUS: (i) => i * 25.4,
  },
  {
    id: "wet", label: "Rainy days", grid: "wet", year: "days",
    stops: [[0, "#f2e3c2"], [2, "#c8e3b0"], [5, "#7dc6a8"], [8, "#3f9fc2"], [12, "#2c6db0"], [16, "#3a3a8f"], [20, "#2a1a5e"]],
    yearStops: [[0, "#f2e3c2"], [25, "#c8e3b0"], [55, "#7dc6a8"], [90, "#3f9fc2"], [125, "#2c6db0"], [160, "#3a3a8f"], [200, "#2a1a5e"]],
    toUS: (d) => d, text: (d, year) => `${Math.round(d)} rainy day${Math.round(d) === 1 ? "" : "s"}` + (year ? " a year" : ""),
    unit: () => "", note: "Days with 0.04″ (1 mm) or more",
  },
  {
    id: "snow", label: "Snow", grid: "snow", year: "sum",
    stops: [[0, "#efe7da"], [0.1, "#e3edf6"], [2, "#bcd6ee"], [6, "#84b3e0"], [12, "#4f86cc"], [24, "#3b4fa8"], [50, "#6a3d9e"]],
    yearStops: [[0, "#efe7da"], [1, "#e3edf6"], [10, "#bcd6ee"], [30, "#84b3e0"], [60, "#4f86cc"], [120, "#3b4fa8"], [250, "#6a3d9e"]],
    toUS: (cm) => cm / 2.54,
    text: (cm, year) => (cm < 0.25 ? "No snow" : (us() ? `${inches(cm / 2.54)}″` : `${Math.round(cm)} cm`) + (year ? " a year" : " in the month")),
    unit: () => (us() ? "″" : " cm"), fromUS: (i) => i * 2.54,
  },
  {
    id: "dew", label: "Humidity", grid: "dew", year: "mean", temp: true,
    stops: [[10, "#f6ecd2"], [35, "#e9d8a6"], [50, "#a8dcc0"], [58, "#7cc4a4"], [64, "#3f9fc2"], [70, "#3a5fb0"], [76, "#5b2a86"]],
    toUS: cToF, text: (v) => `Dew point ${tempText(v)} · ${pick(DEW_BANDS, cToF(v))}`,
    note: "Dew point: 60°F and up starts to feel sticky",
  },
  {
    id: "wind", label: "Wind", grid: "wind", year: "mean",
    stops: [[2, "#7fe3a5"], [5, "#c6ec74"], [8, "#ffcf6e"], [11, "#ff9a76"], [15, "#ff6b6b"], [19, "#b8336a"]],
    liveStops: [[3, "#7fe3a5"], [10, "#c6ec74"], [18, "#ffcf6e"], [28, "#ff6b6b"], [40, "#b8336a"]], // one day or hour can blow far harder than a month's average
    toUS: (k) => k / 1.609344,
    text: (k) => `${Math.round(us() ? k / 1.609344 : k)} ${us() ? "mph" : "km/h"} · ${pick(WIND_BANDS, k / 1.609344)}`,
    unit: () => (us() ? " mph" : " km/h"), fromUS: (m) => m * 1.609344, note: "Average wind speed",
  },
  {
    id: "gust", label: "Gusts", grid: "gust", year: "mean",
    stops: [[16, "#7fe3a5"], [21, "#c6ec74"], [26, "#ffcf6e"], [31, "#ff6b6b"], [36, "#b8336a"]],
    toUS: (k) => k / 1.609344,
    text: (k) => `Gusts to ${Math.round(us() ? k / 1.609344 : k)} ${us() ? "mph" : "km/h"} on a typical day`,
    unit: () => (us() ? " mph" : " km/h"), fromUS: (m) => m * 1.609344, note: "Typical daily peak gust (NOAA airports, 2016-2025)",
  },
  {
    id: "cloud", label: "Clouds", grid: "cloud", year: "mean",
    stops: [[10, "#ffd84d"], [30, "#ffe9a3"], [45, "#e4ebf2"], [60, "#b9c5d4"], [75, "#8996aa"]],
    toUS: (v) => v, text: (v) => `${Math.round(v)}% cloud cover · ${pick(CLOUD_BANDS, v)}`, unit: () => "%",
  },
  {
    id: "uv", label: "UV", grid: "uv", year: "mean",
    stops: [[0, "#7fe3a5"], [3, "#ffe066"], [6, "#ffad5c"], [8, "#ff6b6b"], [11, "#c88cff"]],
    toUS: (v) => v, text: (v) => `UV ${v.toFixed(v < 10 ? 1 : 0)} · ${pick(UV_BANDS, v)}`, unit: () => "",
    note: "Typical midday peak, estimated",
  },
  {
    id: "aqi", label: "Air quality", grid: "aqi", year: "mean",
    stops: [[15, "#3fbf7f"], [30, "#9bdc6a"], [45, "#f2d64b"], [60, "#ffad5c"], [80, "#ff6b6b"]],
    toUS: (v) => v, text: (v) => `AQI ${Math.round(v)} · ${pick(AQI_BANDS, v)}`, unit: () => "",
    note: "Typical daily air quality index (EPA)",
  },
];

// ---------- state ----------
const params = new URLSearchParams(location.search);
let layer = LAYERS.find((l) => l.id === params.get("layer")) || LAYERS[0];
let month = params.has("month") ? Math.max(0, Math.min(12, Number(params.get("month")) || 0)) : 0; // 0 = whole year, 1-12
// "live" (current conditions), "forecast" (one of the next 7 days) or "year" (Historical). The map opens on live, or on
// the year for an address that names a month or a layer only the typical year has. Older links say live=1.
let view = ["live", "forecast", "year"].includes(params.get("view")) ? params.get("view") : params.get("live") === "1" || !params.has("month") ? "live" : "year";
const openZip = /^\d{5}$/.test(params.get("zip") || "") ? params.get("zip") : null; // the pin to open with (setUrl keeps it)
let meta = null;
const grids = {}; // "region/grid" -> Promise<Float32Array[12]> (NaN = no data)
const years = {}; // "region/layer" -> Float32Array (days a month: "region/layer/month")
let map = null;
let pin = null;
let drawToken = 0;
const wrap = document.querySelector(".map-wrap");

// What to draw: a month (0 = whole year, 1-12), LIVE for current conditions, or a forecast day's date ("2026-12-25").
const LIVE = -1;
const cur = () => (view === "live" ? LIVE : view === "forecast" ? day : month);
const isDay = (m) => typeof m === "string";

// ---------- live conditions ----------
// Layers that have a live version, with what to read from each city's current conditions.
const LIVE_LAYERS = {
  score: { label: "Fairweather score", key: "score" },
  hi: { label: "Temperature", key: "temp" },
  feels: { label: "Feels like", key: "feels" },
  dew: { label: "Humidity", key: "dew" },
  wind: { label: "Wind", key: "wind" },
  cloud: { label: "Clouds", key: "cloud" },
  uv: { label: "UV", key: "uv" },
  aqi: { label: "Air quality", key: "aqi" },
  radar: { label: "Rain & snow" },
};
// And those with a forecast: the key is the day's own in a zip's forecast. A picture for each day comes from /api/forecast-grid.
const FORECAST_LAYERS = {
  score: { label: "Fairweather score" },
  hi: { label: "Daytime highs", key: "hi" },
  lo: { label: "Overnight lows", key: "lo" },
  pop: { label: "Chance of rain or snow", key: "pop" },
  wind: { label: "Wind", key: "wind" },
  cloud: { label: "Clouds", key: "cloud" },
};
const viewLayers = () => ({ live: LIVE_LAYERS, forecast: FORECAST_LAYERS })[view];
const inView = (l) => (view === "year" ? !l.only : viewLayers()[l.id]);
const shownLayers = () => LAYERS.filter(inView);
// Rain is a different layer in each view (a month's total, the radar, or a day's chance): switching views switches
// between them.
const RAIN = { year: "precip", live: "radar", forecast: "pop" };
const layerFor = (l) => (Object.values(RAIN).includes(l.id) ? LAYERS.find((x) => x.id === RAIN[view]) : l);
// Live and forecast layers beyond temperature and the score take Plus once it can be bought (public/plus.js).
const layerLocked = (l) => view !== "year" && limited() && !FREE_LIVE_LAYERS.has(l.id);
const layerOk = (l) => inView(l) && !layerLocked(l);
if (!params.has("view") && !params.has("live") && !LIVE_LAYERS[layer.id]) view = layer.only || "year";
layer = layerFor(layer);
if (!layerOk(layer)) layer = LAYERS.find((l) => l.id === "hi");
const labelOf = (l) => viewLayers()?.[l.id]?.label || l.label;

let liveData = null; // { time, points: [{ zip, city, state, lat, lon, temp, feels, dew, wind, cloud, precip, code, isDay, uv, score, aqi }] }
let liveLoading = null;
function loadLive(force = false) {
  if (liveData && !force) return Promise.resolve(liveData);
  // no-cache: the browser checks back each time (the site's browser cache could keep an old copy for hours).
  liveLoading ||= fetch("/api/live-map", { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`live map ${r.status}`))))
    .then((d) => {
      if (d.time !== liveData?.time) Object.keys(liveGrids).forEach((k) => delete liveGrids[k]);
      liveData = d;
      return d;
    })
    .finally(() => (liveLoading = null));
  return liveLoading;
}

// A place's live value for a layer, in grid units. The score is the whole day's, as in the live view;
// the rest are right-now conditions.
function pointValue(p, l) {
  const v = p[LIVE_LAYERS[l.id].key];
  return typeof v === "number" ? v : null;
}

// A zip's own current conditions and day's score, from the same source and cache as its live view (/api/now), so a
// pin or saved place on the map shows the very numbers its page does. Kept 5 minutes.
const zipLive = new Map();
function liveAtZip(zip) {
  const hit = zipLive.get(zip);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.p;
  const p = fetch(`/api/now?zip=${zip}`, { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`now ${r.status}`))))
    .then((d) => ({
      ...d.current,
      aqi: d.aqi ?? null,
      score: canScore(d.days, 0) ? niceScore(forecastInputs(d.days, 0)) : null,
      days: d.days,
      tomorrow: !!d.today && d.days.date[0] > d.today, // late at night the live view has moved on to tomorrow
    }));
  p.catch(() => zipLive.delete(zip));
  zipLive.set(zip, { at: Date.now(), p });
  return p;
}
async function liveValueAtZip(l, zip) {
  if (!zip || !LIVE_LAYERS[l.id]?.key) return null;
  const p = await liveAtZip(zip).catch(() => null);
  return p ? pointValue(p, l) : null;
}

// ---------- forecast ----------
// The zip's own forecast for a day, as its Forecast page shows it, or null when it has none.
async function dayValueAtZip(l, zip, date) {
  if (!zip || !FORECAST_LAYERS[l.id]) return null;
  const days = (await liveAtZip(zip).catch(() => null))?.days;
  const i = days ? days.date.indexOf(date) : -1;
  if (i < 0) return null;
  if (l.id === "score") return canScore(days, i) ? niceScore(forecastInputs(days, i)) : null;
  return days[FORECAST_LAYERS[l.id].key][i] ?? null;
}
const ownValue = (l, zip, m) => (isDay(m) ? dayValueAtZip(l, zip, m) : liveValueAtZip(l, zip));

// The days on offer: today in the Eastern time zone (the forecast maps' first day) and the 6 after it, less any the
// newest maps don't reach yet. Dates are plain "2026-12-25" strings, read as UTC so no time zone can move them.
const easternDay = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format();
const addDays = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
function forecastDays() {
  const week = Array.from({ length: 7 }, (_, i) => addDays(easternDay(), i));
  const have = forecastMeta ? week.filter((d) => forecastMeta.days.includes(d)) : week;
  return have.length ? have : week;
}
let forecastMeta = null; // { time, days: [dates], regions, layers: { id: { min, step, files: [one per day] } } }
let forecastAsked = 0;
let forecastLoading = null;
function loadForecast() {
  if (forecastMeta && Date.now() - forecastAsked < GRID_EVERY) return Promise.resolve(forecastMeta);
  forecastLoading ||= fetch("/api/forecast-grid", { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`forecast ${r.status}`))))
    .then((d) => (forecastMeta = d))
    .catch((err) => forecastMeta || Promise.reject(err)) // keep showing the last one
    .finally(() => {
      forecastAsked = Date.now();
      forecastLoading = null;
    });
  return forecastLoading;
}
// A day's pictures, by region. Kept for the last 14, two layers' weeks.
const forecastPictures = new Map(); // file -> Promise<{ region: Float32Array }>
function forecastPicture(l, date) {
  const { min, step, files } = forecastMeta.layers[l.id];
  const file = files[forecastMeta.days.indexOf(date)];
  if (!file) return Promise.reject(new Error(`no forecast for ${date}`));
  if (!forecastPictures.has(file)) {
    const regions = forecastMeta.regions;
    const p = loadPicture(file).then((pic) => Object.fromEntries(Object.entries(regions).map(([name, at]) => [name, readPicture(pic, at, min, step)])));
    p.catch(() => forecastPictures.delete(file));
    forecastPictures.set(file, p);
    if (forecastPictures.size > 14) forecastPictures.delete(forecastPictures.keys().next().value);
  }
  return forecastPictures.get(file);
}
async function forecastValues(region, l, date) {
  await loadForecast();
  const all = await forecastPicture(l, date);
  if (!all[region]) throw new Error(`no forecast map for ${region}`);
  return all[region];
}
let day = forecastDays().includes(params.get("day")) ? params.get("day") : forecastDays()[0]; // the forecast day on screen

// ---------- detailed live grids ----------
// The detailed grids (worker/livegrid.js), about every 3 miles: NOAA's map of current conditions, the day's score
// from the Weather Service's forecast maps, and air quality from EPA's monitors. A layer whose source is down is
// blended from the cities instead.
const GRID_LAYERS = { hi: "temp", feels: "feels", dew: "dew", wind: "wind", cloud: "cloud", uv: "uv", score: "score", aqi: "aqi" };
const GRID_NOTES = {
  uv: "NOAA's map of current conditions, about every 3 miles; UV estimated from sun and clouds",
  score: "How nice today is, from 0 to 100, by the National Weather Service forecast",
  aqi: "EPA's air quality monitors, with NOAA's air quality forecast filling in between them",
};
const FORECAST_NOTES = {
  score: "How nice the day looks, from 0 to 100, by the National Weather Service forecast",
  wind: "The day's average wind, by the National Weather Service forecast",
  cloud: "Daytime clouds, by the National Weather Service forecast",
};
const GRID_EVERY = 4 * 60 * 1000; // ask for a newer one at most this often
let gridMeta = null; // { time, regions: { name: { time, rows, cols, y } }, layers: { id: { file, min, step } } }; a layer may have its own time and regions
let gridTime = 0; // when it arrived
let gridAsked = 0;
let gridLoading = null;
function loadLiveGrid() {
  if (Date.now() - gridAsked < GRID_EVERY) return Promise.resolve(gridMeta);
  gridLoading ||= fetch("/api/live-grid", { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => gridMeta && Date.now() - gridTime < 3 * 3600 * 1000 ? gridMeta : null)
    .then((d) => {
      const files = Object.values(d?.layers || {}).map((x) => x.file);
      for (const k of Object.keys(liveGrids)) if (!files.includes(k.split("/")[2])) delete liveGrids[k];
      if (d !== gridMeta) gridTime = Date.now();
      if (d) for (const f of Object.keys(gridPictures)) if (!files.includes(f)) delete gridPictures[f];
      gridMeta = d;
      gridAsked = Date.now();
      return d;
    })
    .finally(() => (gridLoading = null));
  return gridLoading;
}
const gridLayer = (l) => gridMeta?.layers[GRID_LAYERS[l.id]];
const onGrid = (l) => Boolean(gridLayer(l)) && !gridBroken.has(gridLayer(l).file);
const gridWhen = (l) => gridLayer(l).time ?? gridMeta.time;

const gridPictures = {}; // file -> Promise<{ px, width }>
const gridBroken = new Set(); // pictures that wouldn't load: those layers use the cities
function gridPicture(file) {
  return (gridPictures[file] ||= loadPicture(file));
}
async function loadPicture(file) {
  const img = new Image();
  img.src = `/api/live-grid/${file}`;
  await img.decode();
  const canvas = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  return { px: ctx.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width };
}
// One region's values out of a picture (at: its rows, cols and first line there), with their rows and cols.
function readPicture({ px, width }, at, min, step) {
  const out = new Float32Array(at.rows * at.cols);
  for (let row = 0; row < at.rows; row++) {
    for (let col = 0; col < at.cols; col++) {
      const c = px[((at.y + row) * width + col) * 4];
      out[row * at.cols + col] = c ? min + (c - 1) * step : NaN;
    }
  }
  return Object.assign(out, { rows: at.rows, cols: at.cols });
}

// A region's values from the grid, or null to blend the cities. The array carries its own rows and cols
// (finer than the region's typical-year grids).
async function gridValues(region, l) {
  await loadLiveGrid();
  if (!onGrid(l)) return null;
  const { file, min, step, regions = gridMeta.regions } = gridLayer(l);
  const at = regions[region];
  if (!at) return null;
  let picture;
  try {
    picture = await gridPicture(file);
  } catch {
    // Blend the cities for now, and try this picture again in 20 seconds.
    gridBroken.add(file);
    delete gridPictures[file];
    setTimeout(() => {
      gridBroken.delete(file);
      Object.keys(liveGrids).forEach((k) => delete liveGrids[k]);
      if (view === "live" && GRID_LAYERS[layer.id]) draw();
    }, 20000);
    return null;
  }
  return readPicture(picture, at, min, step);
}

// Smooths the cities' values over a region (inverse distance weighting), on the land cells of the
// region's grid. Regions with no city nearby stay empty.
const liveGrids = {};
async function liveValues(region, l) {
  await loadLiveGrid();
  const key = `${region}/${l.id}/${gridLayer(l)?.file}`;
  if (liveGrids[key]) return liveGrids[key];
  const detailed = await gridValues(region, l);
  if (detailed) return (liveGrids[key] = detailed);
  const [data, mask] = await Promise.all([loadLive(), loadGrid(region, "hi").then((g) => g[0])]);
  const r = meta.regions[region];
  const pad = 4;
  const pts = data.points
    .filter((p) => p.lat <= r.north + pad && p.lat >= r.south - pad && p.lon >= r.west - pad && p.lon <= r.east + pad)
    .map((p) => [p.lon, p.lat, pointValue(p, l)])
    .filter((p) => p[2] != null);
  const out = new Float32Array(r.rows * r.cols).fill(NaN);
  if (pts.length) {
    const dLat = (r.north - r.south) / r.rows;
    const dLon = (r.east - r.west) / r.cols;
    for (let row = 0; row < r.rows; row++) {
      const lat = r.north - (row + 0.5) * dLat;
      const k = Math.cos((lat * Math.PI) / 180);
      for (let col = 0; col < r.cols; col++) {
        const i = row * r.cols + col;
        if (Number.isNaN(mask[i])) continue;
        const lon = r.west + (col + 0.5) * dLon;
        let sw = 0;
        let sv = 0;
        let exact = null;
        for (const [plon, plat, v] of pts) {
          const dx = (plon - lon) * k;
          const dy = plat - lat;
          const d2 = dx * dx + dy * dy;
          if (d2 < 1e-4) {
            exact = v;
            break;
          }
          const w = 1 / (d2 * d2); // power 4 on distance: nearby cities dominate
          sw += w;
          sv += w * v;
        }
        out[i] = exact ?? sv / sw;
      }
    }
  }
  liveGrids[key] = out;
  return out;
}

// ---------- radar ----------
// NOAA's radar mosaic (lower 48, Alaska, Hawaii, Puerto Rico; a new picture about every 5 minutes),
// loaded by the browser straight from the National Weather Service: free, no key.
const RADAR_URL = "https://mapservices.weather.noaa.gov/eventdriven/rest/services/radar/radar_base_reflectivity_time/ImageServer";
const RADAR_TILE = 512;
let radarTime = null; // ms: when the newest picture was taken
const radarTiles = () =>
  `${RADAR_URL}/exportImage?bbox={bbox-epsg-3857}&bboxSR=3857&imageSR=3857&size=${RADAR_TILE},${RADAR_TILE}&format=png32&transparent=true&f=image&v=${radarTime}`;

// When the newest lower 48 picture was taken. Asked for without a time, the service sends its newest one;
// the time in the tiles' addresses (v) only makes browsers fetch each new picture.
async function loadRadarTime() {
  const q = "where=category%3D1+AND+idp_subset%3D%27CONUS%27&outFields=idp_validtime&returnGeometry=false&orderByFields=idp_validtime+DESC&resultRecordCount=1&f=json";
  const res = await fetch(`${RADAR_URL}/query?${q}`, { cache: "no-cache" });
  const time = res.ok ? (await res.json()).features?.[0]?.attributes?.idp_validtime : null;
  if (!time) throw new Error(`radar ${res.status}`);
  radarTime = time;
}

async function drawRadar(token) {
  dropDetail(detail);
  hideDetail();
  detail = null;
  showOnly(true); // the last layer's colours mustn't sit under the radar's legend, even if the radar can't load
  await loadRadarTime();
  if (token !== drawToken) return;
  const src = map.getSource("radar");
  if (src) {
    if (src.tiles[0] !== radarTiles()) src.setTiles([radarTiles()]);
  } else {
    map.addSource("radar", { type: "raster", tiles: [radarTiles()], tileSize: RADAR_TILE, maxzoom: 8 });
    map.addLayer({ id: "radar", type: "raster", source: "radar", paint: { "raster-opacity": 0.8, "raster-fade-duration": 0 } }, beforeId());
  }
  // Its pictures may still be on their way: the message goes once they're in, or after a few seconds.
  const seen = (e) => {
    if (e && e.sourceId !== "radar") return;
    if (e && token === drawToken && !map.isSourceLoaded("radar")) return;
    map.off("sourcedata", seen);
    clearTimeout(late);
    if (token === drawToken) showLoading(null);
  };
  const late = setTimeout(seen, 4000);
  map.on("sourcedata", seen);
  if (map.isSourceLoaded("radar")) seen();
}

// The radar and the heat map take turns; null hides both.
function showOnly(radar) {
  for (const { id } of map.getStyle().layers) {
    if (id === "radar" || id.startsWith("heat-")) map.setLayoutProperty(id, "visibility", (id === "radar") === radar ? "visible" : "none");
  }
}

// The echo strength at a spot, read from the radar picture's own colours, so pins say what the map shows.
// DRY = nothing falling, null = the picture couldn't be read.
const RADAR_Z = 6; // about 1 km a pixel, as fine as the radar mosaic
const radarPixels = new Map(); // tile url -> Promise<ImageData>
async function radarAt(lng, lat) {
  if (!radarTime) return null;
  const n = 2 ** RADAR_Z;
  const x = ((lng + 180) / 360) * n;
  const y = ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n;
  const half = 20037508.342789244;
  const size = (2 * half) / n;
  const [tx, ty] = [Math.floor(x), Math.floor(y)];
  const bbox = [tx * size - half, half - (ty + 1) * size, (tx + 1) * size - half, half - ty * size].join(",");
  const url = radarTiles().replace("{bbox-epsg-3857}", bbox);
  if (!radarPixels.has(url)) {
    if (radarPixels.size > 24) radarPixels.clear();
    const p = fetch(url)
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`radar ${r.status}`))))
      .then((b) => createImageBitmap(b))
      .then((img) => {
        const ctx = new OffscreenCanvas(RADAR_TILE, RADAR_TILE).getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, RADAR_TILE, RADAR_TILE).data;
      });
    p.catch(() => radarPixels.delete(url));
    radarPixels.set(url, p);
  }
  const px = await radarPixels.get(url).catch(() => null);
  if (!px) return null;
  const i = (Math.floor((y - ty) * RADAR_TILE) * RADAR_TILE + Math.floor((x - tx) * RADAR_TILE)) * 4;
  return px[i + 3] < 128 ? DRY : radarValue(px[i], px[i + 1], px[i + 2]);
}
let radarColors = null; // [dBZ, colour], one per dBZ
function radarValue(r, g, b) {
  radarColors ||= Array.from({ length: 71 }, (_, i) => [i - 5, colorAt(RADAR_STOPS, i - 5)]);
  let best = 0;
  let bestD = Infinity;
  for (const [v, c] of radarColors) {
    const d = (r - c[0]) ** 2 + (g - c[1]) ** 2 + (b - c[2]) ** 2;
    if (d < bestD) [best, bestD] = [v, d];
  }
  return best;
}

// ---------- data ----------
function loadGrid(region, name) {
  const key = `${region}/${name}`;
  if (!grids[key]) {
    grids[key] = (async () => {
      const { rows, cols } = meta.regions[region];
      const enc = meta.layers[name];
      const img = new Image();
      img.src = `/data/map/${region}/${name}.png?v=${DATA_V}`;
      await img.decode();
      const canvas = new OffscreenCanvas(cols, rows * 12);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      const px = ctx.getImageData(0, 0, cols, rows * 12).data;
      const lut = new Float32Array(256);
      lut[0] = NaN;
      for (let c = 1; c < 256; c++) {
        const v = enc.min + (c - 1) * enc.step;
        lut[c] = enc.sqrt ? v * v : v;
      }
      const months = [];
      for (let m = 0; m < 12; m++) {
        const out = new Float32Array(rows * cols);
        const base = m * rows * cols;
        for (let i = 0; i < rows * cols; i++) out[i] = lut[px[(base + i) * 4]];
        months.push(out);
      }
      return months;
    })();
    grids[key].catch(() => delete grids[key]);
  }
  return grids[key];
}

// A zip's year-round score exactly as its page shows it: worked out from the same /api/climate
// answer the page uses (public/app.js render), so the two can't disagree. Until it
// arrives the pin shows the score stored with the zips (zips.json), which the API matches unless
// the zip's year was stored by older code. null when it can't be had.
const pageScores = {};
function pageScore(place) {
  if (!place) return Promise.resolve(null);
  pageScores[place.zip] ||= fetch(climateUrl(place.zip))
    .then((r) => (r.ok ? r.json() : null))
    .then((c) => {
      const d = c?.days;
      if (!d?.score?.length) return null;
      return Math.round(d.score.reduce((a, b) => a + b, 0) / d.score.length);
    })
    .catch(() => null);
  return pageScores[place.zip];
}

// A layer's values for one region in the chosen month (1-12) or the whole year (0), in grid units.
async function values(region, l, m) {
  if (m === LIVE) return liveValues(region, l);
  if (isDay(m)) return forecastValues(region, l, m);
  const months = await loadGrid(region, l.grid);
  const daysOf = (k, v) => (l.year === "days" ? (v * MONTH_DAYS[k]) / 100 : v);
  if (m > 0) {
    if (l.year !== "days") return months[m - 1];
    return (years[`${region}/${l.id}/${m}`] ||= months[m - 1].map((v) => daysOf(m - 1, v)));
  }
  const key = `${region}/${l.id}`;
  if (!years[key]) {
    const n = months[0].length;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let k = 0; k < 12; k++) s += l.year === "mean" ? months[k][i] * MONTH_DAYS[k] : daysOf(k, months[k][i]);
      out[i] = l.year === "mean" ? s / 365 : s;
    }
    years[key] = out;
  }
  return years[key];
}

// ---------- colour ----------
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const stopsFor = (l, m) => (m === 0 && l.yearStops) || ((m === LIVE || isDay(m)) && l.liveStops) || l.stops; // most live and forecast layers use the monthly scale
function colorAt(stops, v) {
  if (v <= stops[0][0]) return hex(stops[0][1]);
  for (let i = 1; i < stops.length; i++) {
    if (v <= stops[i][0]) {
      const t = (v - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0]);
      const a = hex(stops[i - 1][1]);
      const b = hex(stops[i][1]);
      return a.map((x, k) => Math.round(x + (b[k] - x) * t));
    }
  }
  return hex(stops[stops.length - 1][1]);
}

// Colours for a layer's values, from a 512-step table over the stops' range rather than interpolating per pixel.
function colorTable(l, m) {
  const stops = stopsFor(l, m);
  const lo = stops[0][0];
  const hi = stops[stops.length - 1][0];
  const table = Array.from({ length: 512 }, (_, i) => colorAt(stops, lo + ((hi - lo) * i) / 511));
  return (v) => table[Math.max(0, Math.min(511, Math.round(((l.toUS(v) - lo) / (hi - lo)) * 511)))];
}

// Draws a region's values into an image laid out in web Mercator rows, so it sits right on the map.
function paint(region, vals, l, m) {
  const r = meta.regions[region];
  const { rows, cols } = vals.rows ? vals : r;
  const height = Math.round(rows * 1.5);
  const merc = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  const yN = merc(r.north);
  const yS = merc(r.south);
  const canvas = document.createElement("canvas");
  canvas.width = cols;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(cols, height);
  const colorOf = colorTable(l, m);
  const step = (r.north - r.south) / rows;
  for (let y = 0; y < height; y++) {
    const my = yN + ((yS - yN) * (y + 0.5)) / height;
    const lat = (2 * Math.atan(Math.exp(my)) - Math.PI / 2) * (180 / Math.PI);
    const row = Math.min(rows - 1, Math.max(0, Math.floor((r.north - lat) / step)));
    for (let x = 0; x < cols; x++) {
      const v = vals[row * cols + x];
      const o = (y * cols + x) * 4;
      if (Number.isNaN(v)) continue;
      const c = colorOf(v);
      img.data[o] = c[0];
      img.data[o + 1] = c[1];
      img.data[o + 2] = c[2];
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL();
}

async function draw() {
  const token = ++drawToken;
  const l = layer;
  waitFor(l);
  if (view === "forecast") {
    try {
      await loadForecast();
      if (token !== drawToken) return;
      settleDay();
      await forecastPicture(l, day);
    } catch (err) {
      if (token !== drawToken) return;
      // No maps to show. The pin and saved places still have their own forecasts.
      showOnly(null);
      dropDetail(detail);
      hideDetail();
      detail = null;
      renderLegend();
      if (pin) updatePin();
      updateStars();
      throw err;
    }
    if (token !== drawToken) return;
  }
  const m = cur();
  renderLegend();
  if (l.radar) {
    await drawRadar(token);
    if (token !== drawToken) return;
    renderLegend();
    if (pin) updatePin();
    updateStars();
    return;
  }
  showOnly(false);
  const regions = Object.keys(meta.regions);
  // The lower 48 first, so the main view shows up without waiting for the rest.
  for (const region of regions) {
    let url;
    try {
      url = paint(region, await values(region, l, m), l, m);
    } catch (err) {
      console.error("map layer failed", region, err);
      if (token === drawToken && map.getLayer(`heat-${region}`)) map.setLayoutProperty(`heat-${region}`, "visibility", "none"); // not the last layer's colours
      if (region === "conus") showLoading("Couldn't load the map data. Please reload the page.");
      continue;
    }
    if (token !== drawToken) return;
    const r = meta.regions[region];
    const id = `heat-${region}`;
    const coordinates = [[r.west, r.north], [r.east, r.north], [r.east, r.south], [r.west, r.south]];
    const src = map.getSource(id);
    if (src) src.updateImage({ url, coordinates });
    else {
      map.addSource(id, { type: "image", url, coordinates });
      map.addLayer({ id, type: "raster", source: id, paint: { "raster-opacity": 0, "raster-opacity-transition": { duration: HEAT_FADE }, "raster-resampling": "linear", "raster-fade-duration": 0 } }, beforeId(true));
      map.once("render", setCoarse); // the first colours fade in
    }
    if (region === "conus") showLoading(null);
  }
  drawDetail(l, m);
  if (pin) updatePin();
  if (m === LIVE) renderLegend();
  updateStars();
}

// Draws, and says so when live weather or the forecast can't be had.
const drawSafe = () => draw().catch(() => view !== "year" && showLoading(`Couldn't load the ${view === "forecast" ? "forecast map" : layer.radar ? "radar" : "live weather"}. Please try again in a minute.`));

// The heat map goes under the water, so shores stay crisp, and over the rest of the land. The radar goes over
// the water too, under the outlines and the place names.
function beforeId(heat = false) {
  if (heat && map.getLayer("water")) return "water";
  if (map.getLayer("state-lines")) return "state-lines";
  return map.getStyle().layers.find((x) => x.type === "symbol")?.id;
}

// ---------- zoomed in ----------
// From this zoom on, the map is drawn in tiles that carry each square's value to the hills and valleys inside it
// (map-detail.js). The whole-region pictures stay underneath until the tiles are in, and whenever they can't be had.
const DETAIL_ZOOM = 6;
const HEAT_OPACITY = 0.86;
// How the layers that heights sharpen differ: steady as in map-detail.js slopes(), and the values' limits.
const DETAIL = {
  score: { min: 0, max: 100 }, hi: {}, lo: { steady: 300 }, feels: {}, dew: {}, wind: { min: 0 }, pop: { steady: 300, min: 0, max: 100 }, uv: { min: 0 },
  precip: { steady: 300, min: 0 }, wet: { steady: 300, min: 0 }, snow: { min: 0 },
};
let detail = null; // { id, l, m, colorOf, fields, ready }: the tiles on screen or on their way
let detailShown = null; // the one on screen

const HEAT_FADE = 400;
let waiting = false; // the colours on screen are faded back until the ones asked for arrive
const heatOpacity = () => (waiting ? 0.25 : HEAT_OPACITY);
const coarseOpacity = () => (detailShown ? ["step", ["zoom"], heatOpacity(), DETAIL_ZOOM, 0] : heatOpacity());

const elevations = {}; // region -> Promise<{ rows, cols, h }>, average height of each square in meters
function loadElevation(region) {
  elevations[region] ||= (async () => {
    const img = new Image();
    img.src = `/data/map/${region}/elev.png?v=1`;
    await img.decode();
    const [cols, rows] = [img.naturalWidth, img.naturalHeight];
    const ctx = new OffscreenCanvas(cols, rows).getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(0, 0, cols, rows).data;
    return { rows, cols, h: Float32Array.from({ length: rows * cols }, (_, i) => px[i * 4] * 20) };
  })();
  elevations[region].catch(() => delete elevations[region]);
  return elevations[region];
}
// The same on a grid of the given size (the live grids have twice the detail of the typical year's), or null.
async function elevationFor(region, rows, cols) {
  const e = await loadElevation(region).catch(() => null);
  if (!e || (e.rows === rows && e.cols === cols)) return e?.h ?? null;
  const k = e.rows / rows;
  if (!Number.isInteger(k) || e.cols !== cols * k) return null;
  const out = new Float32Array(rows * cols);
  for (let i = 0; i < e.h.length; i++) out[Math.floor(Math.floor(i / e.cols) / k) * cols + Math.floor((i % e.cols) / k)] += e.h[i] / (k * k);
  return out;
}

const fields = new Map(); // "region/layer/month" -> { from, field }: the values, and the promise of their detail field
async function fieldFor(region, l, m) {
  const vals = await values(region, l, m);
  const key = `${region}/${l.id}/${m}`;
  const hit = fields.get(key);
  if (hit?.from === vals) return hit.field;
  const field = (async () => {
    const box = meta.regions[region];
    const { rows, cols } = vals.rows ? vals : box;
    const how = m === LIVE && !vals.rows ? null : DETAIL[l.id]; // blended from cities: no heights to go by
    const elev = how && (await elevationFor(region, rows, cols));
    if (how && !elev) fields.delete(key); // the heights wouldn't load: smooth for now, and try again next time
    const rings = Math.max(1, Math.round(0.08 / ((box.north - box.south) / rows))); // about 5 miles
    return detailField({ vals, rows, cols, box, elev, sqrt: m >= 0 && meta.layers[l.grid].sqrt, ...how, rings });
  })();
  fields.set(key, { from: vals, field });
  if (fields.size > 30) fields.delete(fields.keys().next().value);
  return field;
}

// US land in a tile, with a couple of miles to spare for the outlines' own error at the shore: keeps the squares added
// along the edge of the data out of Canada and Mexico.
let outlines = null;
const loadOutlines = () => (outlines ||= fetch("/data/map/states.json").then((r) => r.json()).then((g) => g.geometry.coordinates.map((ring) => ({
  ring,
  west: Math.min(...ring.map((p) => p[0])), east: Math.max(...ring.map((p) => p[0])),
  south: Math.min(...ring.map((p) => p[1])), north: Math.max(...ring.map((p) => p[1])),
}))).catch(() => { outlines = null; return []; }));
async function landMask(z, x, y, size) {
  const ctx = new OffscreenCanvas(size, size).getContext("2d", { willReadFrequently: true });
  const [w, e, n, s] = [tileLng(z, x), tileLng(z, x + 1), tileLat(z, y), tileLat(z, y + 1)];
  ctx.lineWidth = 0.05 * (size / (e - w));
  ctx.lineJoin = "round";
  ctx.beginPath();
  for (const o of await loadOutlines()) {
    if (o.west > e + 0.1 || o.east < w - 0.1 || o.south > n + 0.1 || o.north < s - 0.1) continue;
    o.ring.forEach(([lng, lat], i) => {
      const [tx, ty] = tileAt(z, lng, lat);
      ctx[i ? "lineTo" : "moveTo"]((tx - x) * size, (ty - y) * size);
    });
    ctx.closePath();
  }
  ctx.fill();
  ctx.stroke();
  return ctx.getImageData(0, 0, size, size).data;
}

// Along the land borders the grid's own squares stick out in steps too, so there they're cut at the outline as well.
// Not everywhere: the outlines leave out small islands.
const LAND_BORDERS = [[-117.2, -97, 25.8, 32.8], [-122.75, -95.1, 48.9, 49.5], [-75.2, -67.7, 44.9, 47.6]]; // west, east, south, north
const byBorder = (lng, lat) => LAND_BORDERS.some(([w, e, s, n]) => lng > w && lng < e && lat > s && lat < n);

const DETAIL_PX = 512;
async function detailTile(d, z, x, y) {
  const [w, e, n, s] = [tileLng(z, x), tileLng(z, x + 1), tileLat(z, y), tileLat(z, y + 1)];
  const canvas = new OffscreenCanvas(DETAIL_PX, DETAIL_PX);
  const names = Object.entries(meta.regions).filter(([, r]) => r.west < e && r.east > w && r.south < n && r.north > s).map(([id]) => id);
  if (!names.length) return createImageBitmap(canvas);
  const [heights, mask, ...parts] = await Promise.all([
    DETAIL[d.l.id] ? terrainTile(z, x, y) : null,
    landMask(z, x, y, DETAIL_PX),
    ...names.map((id) => fieldFor(id, d.l, d.m).catch(() => null)),
  ]);
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(DETAIL_PX, DETAIL_PX);
  const scale = TERRAIN_PX / DETAIL_PX;
  let o = 0;
  const inside = () => mask[o + 3] > 127;
  for (let py = 0; py < DETAIL_PX; py++) {
    const lat = tileLat(z, y + (py + 0.5) / DETAIL_PX);
    for (let px = 0; px < DETAIL_PX; px++, o += 4) {
      const lng = w + ((e - w) * (px + 0.5)) / DETAIL_PX;
      const h = heights && heightIn(heights, (px + 0.5) * scale, (py + 0.5) * scale);
      let v = NaN;
      for (const f of parts) if (f && Number.isNaN(v)) v = valueAtHeight(f, lng, lat, h, inside);
      if (Number.isNaN(v) || (mask[o + 3] < 128 && byBorder(lng, lat))) continue;
      const c = d.colorOf(v);
      img.data[o] = c[0];
      img.data[o + 1] = c[1];
      img.data[o + 2] = c[2];
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return createImageBitmap(canvas);
}

const detailJobs = new Map(); // id -> detail, for the tiles' addresses (heat://<id>/<z>/<x>/<y>)
maplibregl.addProtocol("heat", async ({ url }) => {
  const [id, z, x, y] = url.slice("heat://".length).split("/");
  const d = detailJobs.get(id);
  if (!d) throw new Error("replaced");
  return { data: await detailTile(d, Number(z), Number(x), Number(y)) };
});

function dropDetail(d) {
  if (!d) return;
  detailJobs.delete(d.id);
  if (map.getLayer(d.id)) map.removeLayer(d.id);
  if (map.getSource(d.id)) map.removeSource(d.id);
}

// Loads the tiles for what's being drawn beside the ones on screen, which stay until the new ones are in.
let detailCount = 0;
function drawDetail(l, m) {
  if (detail !== detailShown) dropDetail(detail);
  detail = { id: `heat-detail-${++detailCount}`, l, m, colorOf: colorTable(l, m) };
  detailJobs.set(detail.id, detail);
  // Zoomed out nothing loads yet, and what was on screen for the last layer must go now.
  if (map.getZoom() < DETAIL_ZOOM) hideDetail();
  map.addSource(detail.id, { type: "raster", tiles: [`heat://${detail.id}/{z}/{x}/{y}`], tileSize: 512, minzoom: DETAIL_ZOOM, maxzoom: 11 });
  map.addLayer({
    id: detail.id, type: "raster", source: detail.id, minzoom: DETAIL_ZOOM,
    paint: { "raster-opacity": 0, "raster-opacity-transition": { duration: 0 }, "raster-fade-duration": 0 },
  }, beforeId(true));
  // Slow to arrive: the last layer's colours mustn't sit under this one's legend, so the whole-region picture takes over.
  const mine = detail;
  setTimeout(() => detail === mine && detailShown !== mine && hideDetail(), 1500);
}

// The new tiles are all in: swap them in for the old ones, or for the whole-region pictures.
function showDetail() {
  const d = detail;
  if (!d || d === detailShown || map.getZoom() < DETAIL_ZOOM || !map.getSource(d.id) || !map.isSourceLoaded(d.id)) return;
  const old = detailShown;
  detailShown = d;
  map.setPaintProperty(d.id, "raster-opacity", heatOpacity());
  setCoarse();
  dropDetail(old);
}

function hideDetail() {
  dropDetail(detailShown);
  if (detail === detailShown) detail = null;
  detailShown = null;
  setCoarse();
}

function setCoarse() {
  for (const region of Object.keys(meta.regions)) {
    if (map.getLayer(`heat-${region}`)) map.setPaintProperty(`heat-${region}`, "raster-opacity", coarseOpacity());
  }
}

// A spot's value as the zoomed-in map colours it.
const POINT_ZOOM = 10; // heights about every 100 m
let pointMask = null; // the last tile's land, as the mouse mostly stays in one
async function detailAt(l, m, lng, lat, zoom = POINT_ZOOM) {
  const region = regionAt(lng, lat);
  if (!region) return null;
  const [tx, ty] = tileAt(zoom, lng, lat);
  const [x, y] = [Math.floor(tx), Math.floor(ty)];
  const key = `${zoom}/${x}/${y}`;
  if (pointMask?.key !== key) pointMask = { key, land: landMask(zoom, x, y, 64) };
  const [f, heights, mask] = await Promise.all([fieldFor(region, l, m), DETAIL[l.id] ? terrainTile(zoom, x, y) : null, pointMask.land]);
  const inside = () => mask[(Math.floor((ty - y) * 64) * 64 + Math.floor((tx - x) * 64)) * 4 + 3] > 127;
  const v = valueAtHeight(f, lng, lat, heights && heightIn(heights, (tx - x) * TERRAIN_PX, (ty - y) * TERRAIN_PX), inside);
  return Number.isNaN(v) || (!inside() && byBorder(lng, lat)) ? null : v;
}

// ---------- reading a point ----------
function regionAt(lng, lat) {
  for (const [id, r] of Object.entries(meta.regions)) {
    if (lat <= r.north && lat >= r.south && lng >= r.west && lng <= r.east) return id;
  }
  return null;
}

async function valueAt(l, m, lng, lat) {
  if (l.radar) return radarAt(lng, lat);
  const region = regionAt(lng, lat);
  if (!region) return null;
  const r = meta.regions[region];
  const vals = await values(region, l, m);
  const { rows, cols } = vals.rows ? vals : r;
  const row = Math.floor(((r.north - lat) / (r.north - r.south)) * rows);
  const col = Math.floor(((lng - r.west) / (r.east - r.west)) * cols);
  if (row < 0 || col < 0 || row >= rows || col >= cols) return null;
  const v = vals[row * cols + col];
  return Number.isNaN(v) ? null : v;
}

// The value at the pin itself: sharpened to its height, or its grid square's.
const spotValue = async (l, m, lng, lat) =>
  (l.radar ? null : await detailAt(l, m, lng, lat).catch(() => null)) ?? (await valueAt(l, m, lng, lat).catch(() => null));

const localDay = () => new Intl.DateTimeFormat("en-CA").format(); // the visitor's own today
const weekday = (date) => (date === localDay() ? "Today" : WEEKDAYS[new Date(date).getUTCDay()]);
const dateText = (date) => `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8))}`;
const shortDay = (date) => (weekday(date) === "Today" ? "Today" : weekday(date).slice(0, 3));
const whenText = (m) => (isDay(m) ? `${shortDay(m)}, ${dateText(m)}` : m === 0 ? "Historical average" : `Typical ${MONTH_NAMES[m - 1]}`);

// ---------- nearest zip ----------
let zipPoints = null;
function loadZips() {
  if (!zipPoints) {
    zipPoints = fetch(`/data/map/zips.json?v=${DATA_V}`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))));
    zipPoints.catch(() => (zipPoints = null));
  }
  return zipPoints;
}
const km = (lat1, lon1, lat2, lon2) => {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
};
async function nearestZip(lng, lat) {
  const z = await loadZips();
  const coslat = Math.cos((lat * Math.PI) / 180);
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < z.lat.length; i++) {
    const dy = z.lat[i] / 1000 - lat;
    const dx = (z.lon[i] / 1000 - lng) * coslat;
    const d = dx * dx + dy * dy;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  if (best < 0) return null;
  const zip = z.zips.slice(best * 5, best * 5 + 5);
  const dist = km(lat, lng, z.lat[best] / 1000, z.lon[best] / 1000);
  if (dist > PIN_MAX_KM) return null;
  // the zip page still works without the name
  const p = await zipRow(zip).catch(() => null);
  return { zip, name: p ? `${p[2]}, ${p[3]}` : "", km: dist, score: z.score?.[best] ?? null };
}
// [lat, lon, city, state] of a zip, undefined when there's no such zip.
const zipRow = async (zip) => (await fetch(`/data/zips/${zip.slice(0, 3)}.json`).then((r) => (r.ok ? r.json() : r.status === 404 ? {} : Promise.reject(new Error(r.status)))))[zip];

// ---------- pin ----------
const PIN_GAP = 38; // from the spot up to its card, clearing the pin
const PIN_ZOOM = 4.6; // phones start zoomed far out: tapping comes in at least this close
const ESTIMATE_AFTER = 1500; // ms to wait for a zip's own live weather before showing the map's estimate

// Drops the pin and opens its card. zoom: come in at least this close (search, saved places, my location).
// place: the zip it's for, when that's known; otherwise the nearest one. jump: be there at once, without the move.
async function dropPin(lngLat, { zoom = 0, place: known, jump = false } = {}) {
  const { lng, lat } = lngLat;
  if (!pin) {
    const el = document.createElement("div");
    el.className = "pin";
    el.addEventListener("click", (e) => e.stopPropagation());
    const card = document.createElement("div");
    card.className = "pop";
    pin = {
      card,
      marker: new maplibregl.Marker({ element: el, anchor: "bottom" }),
      popup: new maplibregl.Popup({ anchor: "bottom", offset: PIN_GAP, maxWidth: "none", closeOnClick: false, className: "pin-popup" }).setDOMContent(card),
    };
    pin.popup.on("close", () => {
      if (pin && !pin.moving) {
        pin.marker.remove();
        pin.lngLat = null;
        pin.place = null;
        document.body.classList.remove("pin-open");
        setUrl();
      }
    });
  }
  pin.lngLat = { lng, lat };
  pin.place = undefined;
  const ask = pin.lngLat;
  pin.card.innerHTML = popupHtml();
  pin.moving = true;
  pin.marker.setLngLat(lngLat).addTo(map);
  pin.popup.setLngLat(lngLat).addTo(map);
  holdCard(pin.popup.getElement());
  pin.moving = false;
  document.body.classList.add("pin-open");
  showPin(lngLat, zoom, jump);
  const place = known ?? (await nearestZip(lng, lat).catch(() => null));
  if (!pin || pin.lngLat !== ask) return;
  pin.place = place;
  setUrl();
  updatePin();
}

// MapLibre keeps a popup outside the part of the map that takes gestures, so pinching on the card zoomed the
// whole page, card and all. Inside it, the map zooms and the card keeps its size.
function holdCard(el) {
  const focused = el.contains(document.activeElement) ? document.activeElement : null;
  map.getCanvasContainer().append(el);
  focused?.focus({ preventScroll: true }); // moving it dropped the focus MapLibre gave it
  // Presses on the card are for its buttons, not for the map under it.
  for (const type of ["mousedown", "click", "dblclick"]) el.addEventListener(type, (e) => e.stopPropagation());
}

// One smooth move that puts the pin and its whole card in the part of the map the controls leave free.
function showPin(lngLat, zoom, jump) {
  const box = $("map").getBoundingClientRect();
  const edge = (sel) => {
    const el = document.querySelector(sel);
    return el?.offsetHeight && getComputedStyle(el).visibility !== "hidden" ? el.getBoundingClientRect() : null;
  };
  const phone = innerWidth <= 760;
  const top = (edge(".regions")?.bottom ?? box.top) - box.top + 10;
  const bottom = box.height - 14;
  const cardW = pin.card.offsetWidth + 24;
  const room = pin.popup.getElement().offsetHeight + PIN_GAP; // what the card needs above the spot
  const highest = Math.min(top + room, Math.max(bottom, room + 6));
  const lowest = Math.max(highest, bottom);
  const to = Math.max(map.getZoom(), zoom, phone ? PIN_ZOOM : 0);
  const zooms = to > map.getZoom() + 0.01;
  const now = map.project(lngLat);
  const far = now.x < 0 || now.y < 0 || now.x > box.width || now.y > box.height || to - map.getZoom() > 2.5;
  const settle = zooms || far; // a new part of the map: put the pin in the middle of it, not at the near edge
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));
  const x = phone ? box.width / 2 : settle ? box.width / 2 : clamp(now.x, cardW / 2, box.width - cardW / 2);
  const y = phone || settle ? highest + (lowest - highest) * 0.4 : clamp(now.y, highest, lowest);
  if (!zooms && Math.hypot(x - now.x, y - now.y) < 2) return;
  const move = { center: lngLat, zoom: to, offset: [x - box.width / 2, y - box.height / 2] };
  if (jump) map.easeTo({ ...move, duration: 0 });
  else if (far) map.flyTo({ ...move, duration: 1300 });
  else map.easeTo({ ...move, duration: zooms ? 700 : 450, easing: (t) => 1 - (1 - t) ** 3 });
}

const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';

// The card. Its parts keep their places while the numbers load, so it never changes size under a finger.
// main: { badge, color, label, value, note }, or null while loading.
function popupHtml(main = null) {
  const p = pin.place;
  if (p === null && !main) {
    return `<div class="pop-head"><div class="pop-title">No zip code near here</div></div><p class="pop-empty">Tap a spot closer to a US town.</p>`;
  }
  const away = p && p.km > 8 ? ` · ${Math.round(us() ? p.km / 1.609 : p.km)} ${us() ? "mi" : "km"} away` : "";
  const head = p
    ? `<div class="pop-title">${esc(p.name || `Zip ${p.zip}`)}</div><div class="pop-sub">${p.zip}${away}</div>`
    : p === null
      ? `<div class="pop-title">No zip code near here</div><div class="pop-sub">Tap closer to a US town</div>`
      : `<div class="pop-title"><i class="pop-wait" style="width:9em"></i></div><div class="pop-sub"><i class="pop-wait" style="width:4em"></i></div>`;
  const body = main
    ? `${main.score ? scoreRing(main.badge, main.color, "md") : `<b class="pop-badge" style="--c:${main.color};--ink:${inkOn(main.color)}">${badgeHtml(main.badge)}</b>`}
       <div class="pop-text"><span>${esc(main.label)}</span><strong>${esc(main.value)}</strong><span>${esc(main.note)}</span></div>`
    : `<b class="pop-badge pop-wait"></b>
       <div class="pop-text"><span><i class="pop-wait" style="width:8em"></i></span><strong><i class="pop-wait" style="width:5em"></i></strong><span><i class="pop-wait" style="width:9em"></i></span></div>`;
  const go = { live: "See live weather", forecast: "See the 7-day forecast", year: "See the whole year" }[view];
  return (
    `<div class="pop-head">${head}</div><div class="pop-main"${main ? "" : ' aria-busy="true"'}>${body}</div>` +
    (p ? `<a class="pop-go" href="/?zip=${p.zip}&${viewQuery()}">${go}${ARROW}</a>` : p === undefined ? `<span class="pop-go" aria-hidden="true">${go}${ARROW}</span>` : "")
  );
}

// What the card says for the layer and month on screen. yearScore is the place's year-round score.
function pinMain(l, m, v, yearScore, { estimated, tomorrow }) {
  if (l.id === "score" && m === 0) {
    if (yearScore == null) return { badge: "–", color: "#c9d3e0", label: "Historical average", value: "No data here", note: "" };
    return { score: true, badge: Math.round(yearScore), color: stopColor(l, yearScore, true), label: "Fairweather score, year", value: `Nicer than ${yearPercentile(yearScore)}%`, note: "of US zip codes" };
  }
  const label = m === LIVE
    ? l.id === "score" ? (tomorrow ? "Fairweather score tomorrow" : "Fairweather score today") : `${labelOf(l)} now`
    : isDay(m) ? `${labelOf(l)} · ${weekday(m)}`
    : `${l.label} · ${m === 0 ? "historical average" : MONTH_NAMES[m - 1]}`;
  const note = estimated ? (isDay(m) ? "Forecast for this spot" : onGrid(l) ? `${l.id === "score" ? "Forecast" : l.id === "aqi" ? "EPA and NOAA estimate" : "NOAA's estimate"} for this spot` : "Estimated from nearby cities") : yearScore == null ? "" : `Year-round score ${Math.round(yearScore)}`;
  if (v == null) return { badge: "–", color: "#c9d3e0", label, value: "No data here", note };
  if (l.radar) return { badge: "drop", color: stopColor(l, v), label: "Rain or snow now", value: v === DRY ? "None" : pick(RADAR_BANDS, v), note };
  const words = l.temp && l.id !== "dew" && m === LIVE ? tempText(v) : l.id === "gust" ? `Up to ${shortValue(l, v, false).replace(/(\d)([a-z])/, "$1 $2")}` : l.text(v, m === 0).split(" · ").pop();
  return { score: l.id === "score", badge: shortValue(l, v, m === 0), color: stopColor(l, v, m === 0), label, value: words[0].toUpperCase() + words.slice(1), note };
}
const DROP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5c3.6 4.4 6 7.6 6 10.8a6 6 0 0 1-12 0c0-3.2 2.4-6.4 6-10.8z"/></svg>';
// "30mph" -> 30 with a small mph under it, so the badge stays square.
const badgeHtml = (text) => text === "drop" ? DROP : esc(text).replace(/^([\d.]+)(mph|km\/h|mm|cm|d)$/, (_, n, unit) => `${n}<small>${unit === "d" ? "days" : unit}</small>`);
// Dark text on light map colours, white on the deep blues and purples.
const inkOn = (rgb) => {
  const [r, g, b] = rgb.startsWith("#") ? [201, 211, 224] : rgb.match(/\d+/g).map(Number);
  return r * 0.299 + g * 0.587 + b * 0.114 < 120 ? "#fff" : "#14171f";
};
const stopColor = (l, v, year) => l.radar && v === DRY ? "#c9d3e0" : `rgb(${colorAt(stopsFor(l, year ? 0 : cur()), l.toUS(v)).join(",")})`;

async function updatePin() {
  if (!pin?.lngLat) return;
  const { lng, lat } = pin.lngLat;
  const l = layer;
  const m = cur();
  const run = (pin.run = {}); // a newer spot, layer, month or unit replaces this run
  const old = () => !pin?.lngLat || pin.run !== run;
  const place = pin.place;
  if (place === undefined) return; // dropPin calls again once it knows the nearest zip
  // The year-round score is the nearest zip's own (as on the page the card links to); until that's
  // known, the one stored with the zips, or the map's value here.
  let yearScore = place?.score || (await valueAt(LAYERS[0], 0, lng, lat).catch(() => null));
  let v = null;
  let extra = {};
  const show = () => {
    if (old()) return;
    if (!place && v == null && yearScore == null) pin.card.innerHTML = popupHtml();
    else pin.card.innerHTML = popupHtml(pinMain(l, m, v, yearScore, extra));
  };
  const jobs = [];
  if ((m === LIVE || isDay(m)) && place && !l.radar) {
    // Live and forecast: the nearest zip's own numbers (what its page shows). If they're slow or can't
    // load, the map's value for the spot.
    const own = ownValue(l, place.zip, m);
    const slow = Symbol("slow");
    const first = await Promise.race([own, new Promise((r) => setTimeout(r, ESTIMATE_AFTER, slow))]);
    if (old()) return;
    const use = async (val) => {
      if (val == null) return;
      const { tomorrow } = await liveAtZip(place.zip);
      v = val;
      extra = { tomorrow };
    };
    if (first !== slow) await use(first);
    if (v == null) {
      v = await spotValue(l, m, lng, lat).catch(() => null);
      extra = { estimated: v != null };
    }
    if (first === slow) jobs.push(own.then(use).then(show));
  } else v = await spotValue(l, m, lng, lat).catch((err) => (isDay(m) ? null : Promise.reject(err)));
  show();
  if (place) {
    jobs.push(pageScore(place).then((exact) => {
      if (exact == null || exact === yearScore) return;
      yearScore = exact;
      show();
    }));
  }
  await Promise.all(jobs);
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ---------- saved places on the map ----------
let stars = [];
async function zipPoint(zip) {
  const z = await loadZips();
  for (let i = 0; i < z.lat.length; i++) if (z.zips.startsWith(zip, i * 5)) return { lng: z.lon[i] / 1000, lat: z.lat[i] / 1000 };
  return null;
}
async function renderStars() {
  const list = loadSaved();
  stars.forEach((st) => st.marker.remove());
  stars = [];
  for (const p of list) {
    const at = await zipPoint(p.zip).catch(() => null);
    if (!at) continue;
    const name = p.city ? `${p.city}, ${p.state}` : `Zip ${p.zip}`;
    const el = document.createElement("button");
    el.type = "button";
    el.className = "star";
    el.title = name;
    el.innerHTML = `<span class="star-v"></span><span class="star-n">${esc(p.city || p.zip)}</span>`;
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      dropPin(at);
    });
    const marker = new maplibregl.Marker({ element: el, anchor: "left", offset: [-4, 0] }).setLngLat(at).addTo(map);
    stars.push({ marker, el, at, name, zip: p.zip });
  }
  updateStars();
}

// Each saved place shows its value for the layer and month on screen, coloured like the map.
async function updateStars() {
  const l = layer, m = cur();
  // All at once: one slow place mustn't leave the others blank.
  await Promise.all(stars.map(async (st) => {
    const v = (m === LIVE || isDay(m) ? await ownValue(l, st.zip, m) : null) ?? (await valueNear(l, m, st.at.lng, st.at.lat).catch(() => null));
    if (l !== layer || m !== cur()) return;
    const badge = st.el.querySelector(".star-v");
    const ring = l.id === "score" && v != null;
    badge.textContent = v == null ? "–" : shortValue(l, v, m === 0);
    badge.classList.toggle("ring", ring);
    if (ring) badge.innerHTML = `<b>${badge.textContent}</b>`;
    badge.style.setProperty("--v", ring ? Math.round(v) : 0);
    const color = v == null ? "#c9d3e0" : stopColor(l, v, m === 0);
    badge.style.setProperty("--c", color);
    badge.style.color = !ring && inkOn(color) === "#fff" ? "#fff" : "";
    st.el.setAttribute("aria-label", `${st.name}, saved place: ${v == null ? "no data" : l.text(v, m === 0)}`);
  }));
}

// Lakeshore and coastal zips can sit in a water cell: use the nearest land cell within about 15 miles.
async function valueNear(l, m, lng, lat) {
  if (l.radar) return radarAt(lng, lat); // the radar covers water too
  for (let ring = 0; ring <= 3; ring++) {
    for (let dy = -ring; dy <= ring; dy++) {
      for (let dx = -ring; dx <= ring; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const v = await valueAt(l, m, lng + dx / 12, lat + dy / 12);
        if (v != null) return v;
      }
    }
  }
  return null;
}

// The value in as few characters as it takes, for the place chips.
function shortValue(l, v, year) {
  if (l.temp) return `${Math.round(us() ? cToF(v) : v)}°`;
  if (l.id === "precip") return us() ? `${inches(v / 25.4)}″` : `${Math.round(v)}mm`;
  if (l.id === "snow") return v < 0.25 ? "0" : us() ? `${inches(v / 2.54)}″` : `${Math.round(v)}cm`;
  if (l.id === "wet") return `${Math.round(v)}d`;
  if (l.id === "wind" || l.id === "gust") return `${Math.round(us() ? v / 1.609344 : v)}${us() ? "mph" : "km/h"}`;
  if (l.id === "cloud" || l.id === "pop") return `${Math.round(v)}%`;
  if (l.radar) return v === DRY ? "None" : pick(RADAR_BANDS, v);
  if (l.id === "uv") return v.toFixed(v < 10 ? 1 : 0);
  return String(Math.round(v));
}
// Opens a zip's pin: a saved place, a search or the place the details were open on. False when there's no such zip.
async function showZip(zip, { zoom = 6.5, jump } = {}) {
  const [z, row] = await Promise.all([loadZips().catch(() => null), zipRow(zip)]);
  if (!row) return false;
  let i = 0;
  while (z && i < z.lat.length && !z.zips.startsWith(zip, i * 5)) i++;
  const [lat, lng, city, state] = row;
  dropPin({ lng, lat }, { zoom, jump, place: { zip, name: `${city}, ${state}`, km: 0, score: z?.score?.[i] ?? null } });
  return true;
}

// ---------- hover readout ----------
let tipFrame = 0;
function hover(e) {
  if (!meta || matchMedia("(hover: none)").matches) return;
  if (e.originalEvent.target.closest?.(".pin-popup")) return void ($("tip").hidden = true);
  const tip = $("tip");
  const ask = ++tipFrame;
  const m = cur();
  const { lng, lat } = e.lngLat;
  const zoomedIn = detailShown && map.getZoom() >= DETAIL_ZOOM;
  (zoomedIn ? detailAt(layer, m, lng, lat, Math.min(11, Math.round(map.getZoom()))) : valueAt(layer, m, lng, lat)).then((v) => {
    if (ask !== tipFrame) return;
    if (v == null) {
      tip.hidden = true;
      return;
    }
    tip.textContent = layer.text(v, m === 0) + (m === LIVE ? " now" : "");
    tip.style.transform = `translate(${e.point.x + 14}px, ${e.point.y + 14}px)`;
    tip.hidden = false;
  });
}

// ---------- controls ----------
function renderLayers() {
  $("layers").innerHTML = shownLayers().map(
    (l) => layerLocked(l)
      ? `<button type="button" role="radio" data-layer="${l.id}" aria-checked="false" class="locked" aria-label="${esc(labelOf(l))}, Plus">${LOCK_ICON}${esc(labelOf(l))}</button>`
      : `<button type="button" role="radio" data-layer="${l.id}" aria-checked="${l === layer}">${esc(labelOf(l))}</button>`
  ).join("");
  document.querySelectorAll(".map-view button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === view)));
  document.querySelector(".months").hidden = view === "live";
  document.body.classList.toggle("map-live", view === "live");
}

// The bar at the bottom: the months of the typical year, or the forecast's days.
function renderMonths() {
  const week = view === "forecast";
  document.querySelector(".months").classList.toggle("days", week);
  document.querySelector(".months").setAttribute("aria-label", week ? "Day" : "Month");
  $("months").setAttribute("aria-label", week ? "Day" : "Month");
  if (!playing) $("play").setAttribute("aria-label", playLabel());
  if (week) {
    $("months").innerHTML = forecastDays()
      .map((d) => `<button type="button" role="radio" data-month="${d}" aria-checked="${d === day}" aria-label="${weekday(d)}, ${dateText(d)}">${shortDay(d)}</button>`)
      .join("");
    return;
  }
  const labels = ["Year", ...MONTHS];
  $("months").innerHTML = labels
    .map((t, i) => `<button type="button" role="radio" data-month="${i}" aria-checked="${i === month}" aria-label="${i === 0 ? "Whole year" : MONTH_NAMES[i - 1]}">${t}</button>`)
    .join("");
  // Phones show about half the year at once: start on the picked month.
  const [list, on] = [$("months"), $("months").children[month]];
  if (on) list.scrollLeft = on.offsetLeft - list.offsetLeft - (list.clientWidth - on.offsetWidth) / 2;
}

function legendLabel(l, u) {
  if (l.temp) return us() ? `${Math.round(u)}°` : `${Math.round(fToC(u))}°`;
  if (l.fromUS && !us()) {
    const v = l.fromUS(u);
    return `${v < 10 && v > 0 ? v.toFixed(1) : Math.round(v)}${l.unit()}`;
  }
  return `${u}${l.unit ? l.unit() : ""}`;
}

// Phones show the current layer as one button; it opens the full list above it (map.css).
function pickLayers(open) {
  $("layerBtn").setAttribute("aria-expanded", String(open));
  document.querySelector(".map-panel").classList.toggle("picking", open);
}

function renderLegend() {
  const l = layer;
  const m = cur();
  const stops = stopsFor(l, m);
  // Stops sit evenly along the bar (colours blend linearly between neighbours, as on the map),
  // so uneven scales like rain and snow still get readable labels at the dry end.
  const pos = (v) => {
    const n = stops.length - 1;
    if (v <= stops[0][0]) return 0;
    for (let i = 1; i <= n; i++) {
      if (v <= stops[i][0]) return ((i - 1 + (v - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0])) / n) * 100;
    }
    return 100;
  };
  const gradient = stops.map(([v, c]) => `${c} ${pos(v).toFixed(1)}%`).join(", ");
  const words = m === 0 && l.yearTicks ? null : l.ticks;
  const ticks = (words || (m === 0 && l.yearTicks) || stops.map(([v]) => [v, legendLabel(l, v)]))
    .map(([v, t]) => `<span style="left:${pos(v).toFixed(1)}%">${esc(t)}</span>`)
    .join("");
  const unitNote = l.temp ? (us() ? "°F" : "°C") : "";
  const when = `${m === LIVE ? liveWhen() : whenText(m)}${unitNote ? `, ${unitNote}` : ""}`;
  $("layerName").textContent = labelOf(l);
  $("layerWhen").textContent = when;
  $("legend").innerHTML =
    `<div class="map-legend-head"><strong>${esc(labelOf(l))}</strong> <span>${when}</span></div>` +
    `<div class="map-legend-bar" style="background:linear-gradient(90deg, ${gradient})"></div>` +
    `<div class="map-legend-ticks${words ? " words" : ""}">${ticks}</div>` +
    (l.radar
      ? `<div class="map-legend-note">NOAA weather radar, updated about every 5 minutes</div>`
      : m === LIVE && onGrid(l)
      ? `<div class="map-legend-note">${GRID_NOTES[l.id] || "NOAA's map of current conditions, about every 3 miles"}</div>`
      : m === LIVE
      ? `<div class="map-legend-note">${l.id === "score" ? "Today's score" : "Live weather"} blended from ${liveCities(l)} big cities</div>`
      : isDay(m)
      ? `<div class="map-legend-note">${FORECAST_NOTES[l.id] || "National Weather Service forecast, about every 3 miles"}</div>`
      : l.note ? `<div class="map-legend-note">${esc(l.note)}</div>` : "");
}

// The view as an address says it, for this page and for the place page's links. The forecast's first day goes unsaid.
const viewQuery = () => new URLSearchParams({ view, ...(view === "forecast" && day !== forecastDays()[0] && { day }) });
function setUrl() {
  const q = new URLSearchParams();
  if (layer !== LAYERS[0]) q.set("layer", layer.id);
  if (month && view === "year") q.set("month", month);
  for (const [k, v] of viewQuery()) q.set(k, v);
  if (pin?.place) q.set("zip", pin.place.zip);
  linkDetails();
  history.replaceState(null, "", `${location.pathname}${q.toString() ? `?${q}` : ""}${location.hash}`);
}

// The header's "Detailed view" opens the pin's place, or without a pin the last one looked at, in the view the map is in.
const lastPlace = new URL($("detailBtn").href).searchParams.get("zip"); // from shell.js
function linkDetails() {
  const zip = pin?.place?.zip || lastPlace;
  $("detailBtn").href = `/?${zip ? `zip=${zip}&` : ""}${viewQuery()}`;
}

// How many cities have a value for a layer.
const liveCities = (l) => liveData?.points.filter((p) => pointValue(p, l) != null).length || "";

// "Live · 7:15 PM": when the cities' conditions were fetched, in the visitor's own time.
function liveWhen() {
  const time = layer.radar ? radarTime : onGrid(layer) ? gridWhen(layer) : liveData?.time;
  if (!time) return "Live";
  const t = new Date(time);
  return `Live · ${t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

function setView(next) {
  if (next === view) return;
  togglePlay(false);
  view = next;
  layer = layerFor(layer);
  if (!layerOk(layer)) layer = LAYERS.find((l) => l.id === "hi");
  renderLayers();
  renderMonths();
  setUrl();
  drawSafe();
}

function setLayer(id) {
  const next = shownLayers().find((l) => l.id === id);
  if (next && layerLocked(next)) return upsell("layers");
  layer = next || layer;
  renderLayers();
  setUrl();
  drawSafe();
}

function setMonth(m) {
  month = m;
  renderMonths();
  setUrl();
  draw();
}

function setDay(d) {
  day = d;
  renderMonths();
  setUrl();
  drawSafe();
}
// Midnight passed, or the maps don't reach that far: back to the first day there is. The bar follows.
function settleDay() {
  const days = forecastDays();
  const shown = [...$("months").children].map((b) => b.dataset.month);
  if (days.includes(day) && days.join() === shown.join()) return;
  if (!days.includes(day)) day = days[0];
  renderMonths();
  setUrl();
}
// A tap on the bar: a month or a day.
const pickWhen = (value) => {
  togglePlay(false);
  if (view === "forecast") setDay(value);
  else setMonth(Number(value));
};

const playLabel = () => (view === "forecast" ? "Play through the week" : "Play through the year");
let playing = null;
function togglePlay(on = !playing) {
  const btn = $("play");
  if (!on) {
    clearInterval(playing);
    playing = null;
    btn.setAttribute("aria-pressed", "false");
    btn.setAttribute("aria-label", playLabel());
    return;
  }
  btn.setAttribute("aria-pressed", "true");
  btn.setAttribute("aria-label", "Pause");
  const nextDay = () => {
    const days = forecastDays();
    return days[(days.indexOf(day) + 1) % days.length];
  };
  // The next day's picture may still be on its way: wait for it rather than skip a day.
  let waiting = false;
  const step = async () => {
    if (view === "year") return setMonth(month >= 12 ? 1 : month + 1);
    if (waiting) return;
    waiting = true;
    const l = layer;
    const next = nextDay();
    await loadForecast().then(() => forecastPicture(l, next)).catch(() => {});
    waiting = false;
    if (!playing || view !== "forecast") return;
    setDay(next);
    if (forecastMeta) forecastPicture(layer, nextDay()).catch(() => {}); // have the one after it ready
  };
  playing = setInterval(step, 1200);
  step();
}

function setUnits(u) {
  units = u;
  localStorage.setItem("units", u);
  document.querySelectorAll(".units button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.units === u)));
  renderLegend();
  if (pin) updatePin();
  updateStars();
}

// The message over the map: with a spinner while something loads (busy), plain for news and errors.
function showLoading(text, busy = false) {
  $("loading").hidden = !text;
  $("loading").classList.toggle("busy", busy);
  if (text) $("loadingText").textContent = text;
  if (busy) return;
  clearTimeout(waitTimer);
  setWaiting(false);
  wrap.classList.add("drawn"); // the first colours are in (or aren't coming): the loading picture fades away
}

// What's being drawn is usually ready at once. When it isn't, the last colours fade back and the message says what's coming.
let waitTimer = 0;
function waitFor(l) {
  clearTimeout(waitTimer);
  if (!wrap.classList.contains("drawn")) return; // the page opens with its own message
  const show = () => {
    setWaiting(true);
    showLoading(`Loading ${labelOf(l)}…`, true);
  };
  if (waiting) show();
  else waitTimer = setTimeout(show, 250);
}

function setWaiting(on) {
  if (waiting === on) return;
  waiting = on;
  wrap.classList.toggle("waiting", on);
  setCoarse();
  if (!detailShown || !map.getLayer(detailShown.id)) return;
  map.setPaintProperty(detailShown.id, "raster-opacity-transition", { duration: HEAT_FADE });
  map.setPaintProperty(detailShown.id, "raster-opacity", heatOpacity());
}

// ---------- map ----------
 const panel = document.querySelector(".map-panel").getBoundingClientRect();
async function baseStyle() {
  // OpenFreeMap's light or dark style (free, no key). If it can't load, a plain background still works.
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    const get = (url) => fetch(url, { signal: ctrl.signal }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.status))));
    const dark = theme() === "dark";
    const [style, light] = await Promise.all([get(STYLE_URLS[theme()]), dark ? get(STYLE_URLS.light) : null]);
    clearTimeout(timer);
    // Drop the base map's own borders: the state outlines below are drawn crisper on top.
    style.layers = style.layers.filter((x) => !/boundary/.test(x.id));
    if (dark) {
      // The dark style draws roads, railways and its own big gray labels. Keep only its land and water,
      // and use the light map's place labels instead, in light text on a dark halo, so both themes
      // name the same places at the same sizes.
      style.layers = style.layers.filter((x) => x.type !== "symbol" && !/^highway|^road|^railway|^aeroway/.test(x.id));
      for (const l of light.layers.filter((x) => x.id.startsWith("label_"))) {
        const layout = JSON.parse(JSON.stringify(l.layout || {}).replaceAll("circle_11_black", "circle-11"));
        style.layers.push({ ...l, layout, paint: { ...l.paint, "text-color": "#e6e8ec", "text-halo-color": "rgba(0,0,0,0.85)", "text-halo-width": 1.2 } });
      }
    }
    // Water goes over the heat map (see beforeId), so it comes last, just under the names.
    const water = style.layers.filter((x) => x.id === "water" || x.id === "waterway");
    style.layers = style.layers.filter((x) => !water.includes(x));
    // Zoomed in, the base map's exact state and country borders take over from our outlines, whose shores are rough.
    const borders = {
      id: "borders", type: "line", source: "openmaptiles", "source-layer": "boundary", minzoom: DETAIL_ZOOM,
      filter: ["all", ["==", ["typeof", ["get", "admin_level"]], "number"], ["<=", ["get", "admin_level"], 4], ["!=", ["get", "maritime"], 1]],
      paint: { "line-color": "#ffffff", "line-width": ["interpolate", ["linear"], ["zoom"], 6, 1.2, 8, 1.6], "line-opacity": 0.9 },
    };
    const names = style.layers.findIndex((x) => x.type === "symbol");
    style.layers.splice(names < 0 ? style.layers.length : names, 0, ...water, ...(style.sources.openmaptiles ? [borders] : []));
    return style;
  } catch {
    return { version: 8, sources: {}, layers: [{ id: "background", type: "background", paint: { "background-color": theme() === "dark" ? "#1a1c21" : "#dfe7ef" } }] };
  }
}

// Our own layers: the heat map images and the state outlines. Everything else comes from the base map.
const ours = (id) => id === "states" || id === "state-lines" || id === "radar" || id.startsWith("heat-");

// Theme switched: swap the base map under our layers, keeping them and their order.
window.addEventListener("themechange", async () => {
  if (!map) return;
  const next = await baseStyle();
  map.setStyle(next, {
    diff: false,
    transformStyle: (prev, style) => {
      if (!prev) return style;
      const sources = { ...style.sources };
      for (const [id, src] of Object.entries(prev.sources)) if (ours(id)) sources[id] = src;
      const mine = prev.layers.filter((l) => ours(l.id));
      const layers = [...style.layers];
      const put = (list, at) => layers.splice(at < 0 ? layers.length : at, 0, ...list);
      const heat = (l) => l.id.startsWith("heat-");
      put(mine.filter((l) => !heat(l)), layers.findIndex((l) => l.type === "symbol"));
      put(mine.filter(heat), layers.findIndex((l) => l.id === "water" || l.id === "state-lines")); // as beforeId()
      return { ...style, sources, layers };
    },
  });
});

async function init() {
  linkDetails();
  setUnits(units);
  renderLayers();
  renderMonths();
  const [m, style] = await Promise.all([fetch("/data/map/meta.json").then((r) => r.json()), baseStyle()]);
  meta = m;
  renderLegend();
  window.placeGhost();
  const placed = Boolean(location.hash); // the address says where to look (the map writes its own once it's up)
  map = new maplibregl.Map({
    container: "map",
    style,
    bounds: location.hash ? undefined : VIEWS.conus,
    fitBoundsOptions: { padding: window.mapRoom() },
    minZoom: 1,
    maxZoom: 11,
    hash: "at",
    attributionControl: false,
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
  });
  map.touchZoomRotate.disableRotation();
  // Coming from a place's details: its pin is open from the start. A map position in the address wins over the zoom.
  if (openZip) showZip(openZip, { zoom: placed ? 0 : 6.5, jump: true }).then(() => document.activeElement?.blur()).catch(() => {});
  // The base map fades in once it's whole, or as far as it has come on a slow connection.
  const showBase = () => wrap.classList.add("base");
  map.once("load", showBase);
  setTimeout(showBase, 2500);
  const phone = innerWidth < 760;
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
  map.addControl(
    new maplibregl.AttributionControl({
      compact: true,
      customAttribution: 'Climate: NOAA nClimGrid &amp; 1991-2020 normals, 30-year averages · Clouds and UV: <a href="https://nsrdb.nrel.gov/" target="_blank" rel="noopener">NSRDB</a> · Air: EPA AirData · Live: <a href="https://aviationweather.gov" target="_blank" rel="noopener">NOAA airport reports</a>, <a href="https://www.weather.gov/" target="_blank" rel="noopener">NWS radar and forecasts</a> · Heights: <a href="https://registry.opendata.aws/terrain-tiles/" target="_blank" rel="noopener">Mapzen terrain tiles</a> · <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a>',
    }),
    phone ? "top-right" : "bottom-right"
  );
  map.on("load", async () => {
    if (phone) document.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
    map.addSource("states", { type: "geojson", data: "/data/map/states.json" });
    map.addLayer(
      { id: "state-lines", type: "line", source: "states", ...(map.getLayer("borders") && { maxzoom: DETAIL_ZOOM }), paint: { "line-color": "#ffffff", "line-width": ["interpolate", ["linear"], ["zoom"], 3, 0.6, 8, 1.6], "line-opacity": 0.9 } },
      map.getStyle().layers.find((x) => x.type === "symbol")?.id
    );
    await drawSafe();
    renderStars();
  });
  // The strip of months or days comes and goes under the map: what's on screen stays put, only the bottom edge moves.
  let tall = map.getContainer().clientHeight;
  map.on("resize", () => {
    const grew = map.getContainer().clientHeight - tall;
    tall += grew;
    if (grew && !map.isMoving()) map.panBy([0, grew / 2], { duration: 0 });
  });
  // A tile that arrives may be the last one the zoomed-in map was waiting for.
  map.on("sourcedata", (e) => e.tile && e.sourceId === detail?.id && showDetail());
  map.on("idle", showDetail);
  map.on("mousemove", hover);
  map.on("mouseout", () => ($("tip").hidden = true));
  map.on("click", (e) => {
    $("tip").hidden = true;
    pickLayers(false);
    dropPin(e.lngLat);
  });
}

// ---------- events ----------
// Zooming with a trackpad pinch (or Ctrl and the wheel) is for the map, never the page around it.
wrap.addEventListener("wheel", (e) => e.ctrlKey && e.preventDefault(), { passive: false });
// Safari on a Mac reports a trackpad pinch only as gesture events, which MapLibre doesn't handle.
// Touch screens send them too, next to the touches MapLibre does handle.
let pinchFrom = null;
for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
  wrap.addEventListener(type, (e) => {
    e.preventDefault();
    if (!map || navigator.maxTouchPoints > 0) return;
    if (type === "gesturestart") {
      const box = $("map").getBoundingClientRect();
      pinchFrom = map.getCanvasContainer().contains(e.target)
        ? { zoom: map.getZoom(), around: map.unproject([e.clientX - box.left, e.clientY - box.top]) }
        : null;
    } else if (pinchFrom) map.easeTo({ zoom: pinchFrom.zoom + Math.log2(e.scale), around: pinchFrom.around, duration: 0 });
  });
}
document.querySelectorAll(".map-view button").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
// Live conditions refresh every 15 minutes on the server; check every 5 minutes while the page is open.
setInterval(async () => {
  if (view === "year" || document.hidden) return;
  if (view === "forecast") {
    if (playing) return;
    const had = forecastMeta?.time;
    await loadForecast().catch(() => null);
    if (view === "forecast" && (forecastMeta?.time !== had || !forecastDays().includes(day))) drawSafe();
    return;
  }
  if (layer.radar) return draw().catch(() => {}); // keep the last picture if a new one can't be had
  const shown = () => (onGrid(layer) ? gridWhen(layer) : liveData?.time);
  const before = shown();
  await Promise.all([loadLive(true).catch(() => null), loadLiveGrid()]);
  if (shown() !== before) draw();
}, 5 * 60 * 1000);
$("layers").addEventListener("click", (e) => {
  const b = e.target.closest("[data-layer]");
  if (!b) return;
  setLayer(b.dataset.layer);
  if ($("layerBtn").getAttribute("aria-expanded") === "true") {
    pickLayers(false);
    $("layerBtn").focus({ preventScroll: true });
  }
});
$("layerBtn").addEventListener("click", () => pickLayers($("layerBtn").getAttribute("aria-expanded") !== "true"));
document.querySelector(".map-panel").addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || $("layerBtn").getAttribute("aria-expanded") !== "true") return;
  pickLayers(false);
  $("layerBtn").focus({ preventScroll: true });
});
$("months").addEventListener("click", (e) => {
  const b = e.target.closest("[data-month]");
  if (!b) return;
  pickWhen(b.dataset.month);
});
// Plus status arrived or changed: lock or unlock live layers, and leave a layer that just got locked.
addEventListener("pluschange", () => {
  if (view === "year") return;
  const moved = !layerOk(layer);
  if (moved) layer = LAYERS.find((l) => l.id === "hi");
  renderLayers();
  if (moved) {
    setUrl();
    drawSafe();
  }
});
// Arrow keys move through a radio group, as screen reader users expect.
for (const [group, attr, set] of [["layers", "layer", (b) => setLayer(b.dataset.layer)], ["months", "month", (b) => pickWhen(b.dataset.month)]]) {
  $(group).addEventListener("keydown", (e) => {
    const dir = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!dir) return;
    e.preventDefault();
    const buttons = [...$(group).querySelectorAll(`[data-${attr}]:not(.locked)`)];
    const i = buttons.indexOf(document.activeElement);
    const next = buttons[(i + dir + buttons.length) % buttons.length];
    set(next);
    $(group).querySelector(`[data-${attr}="${next.dataset[attr]}"]`)?.focus();
  });
}
$("play").addEventListener("click", () => togglePlay());
document.querySelector(".regions").addEventListener("click", (e) => {
  const b = e.target.closest("[data-region]");
  if (b) pickLayers(false);
  if (b && pin?.lngLat) pin.popup.remove(); // its "close" clears the pin too
  if (b && map) map.fitBounds(VIEWS[b.dataset.region], { padding: window.mapRoom(), duration: 1200 });
});
document.querySelectorAll(".units button").forEach((b) => b.addEventListener("click", () => setUnits(b.dataset.units)));
// A search opens that place's pin, as tapping it on the map does.
attachSearch($("search"), $("zip"), {
  onPick: async ({ zip }) => {
    if (!map) return void (location.href = `/?zip=${zip}&${viewQuery()}`); // the map couldn't load
    $("zip").blur(); // puts a phone's keyboard away
    pickLayers(false);
    const found = await showZip(zip).catch(() => null);
    if (!found) flash(found === false ? `We couldn't find zip code ${zip}.` : "Couldn't look that up. Please try again.");
  },
});
// A message over the map that goes away by itself.
function flash(text) {
  showLoading(text);
  setTimeout(() => $("loadingText").textContent === text && showLoading(""), 6000);
}
// "Use my location" on the map: fly there and drop a pin, whose card names the nearest zip.
addLocateButton($("search"), async () => {
  try {
    const { lat, lon } = await devicePosition();
    if (!map) return;
    const at = { lng: lon, lat };
    dropPin(at, { zoom: 8 });
  } catch (err) {
    flash(err.message);
  }
});

setupPlaces({ onShow: (zip) => map && showZip(zip).catch(() => {}), onSavedChange: () => map && renderStars() });

init().catch((err) => {
  console.error(err);
  showLoading("Couldn't load the map. Please reload the page.");
});
