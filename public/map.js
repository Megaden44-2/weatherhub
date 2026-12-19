// Fairweather US map: heat-map layers of a typical month (or the whole year) for the lower 48,
// Alaska, Hawaii and Puerto Rico, from the grids scripts/build-map.py builds into /data/map/.
// Click or tap anywhere to drop a pin, see that spot's numbers and open the nearest zip's page.

import "./shell.js?v=3"; // the shared header buttons and Favorites sidebar: first, before anything looks for them
import { band, isDefaultPrefs, makeScorer } from "./score.js?v=6";
import { attachSearch } from "./search.js?v=2";
import { addLocateButton, devicePosition } from "./locate.js?v=3";
import { loadSaved, setupPlaces } from "./map-places.js?v=7";
import { FREE_LIVE_LAYERS, LOCK_ICON, limited, upsell } from "./plus.js?v=1";

const maplibregl = window.maplibregl;
const $ = (id) => document.getElementById(id);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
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
const DATA_V = 4;
const PIN_MAX_KM = 60; // farther than this from any zip (open sea, wilderness): no zip page to offer

let units = localStorage.getItem("units") === "metric" ? "metric" : "us";
// Your score settings from the home page (Personalize), if any: the score layer uses them too.
const prefs = (() => {
  try {
    const p = JSON.parse(localStorage.getItem("prefs") || "null");
    return p && typeof p === "object" && !isDefaultPrefs(p) ? p : null;
  } catch {
    return null;
  }
})();
const personal = Boolean(prefs);
const scorer = makeScorer(prefs);
const standard = makeScorer(null);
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

// Each layer: grid name, how a year sums up, colour stops in US units (°F, inches, mph...),
// and how to show a value (v is in the grid's own units: °C, mm, cm, km/h, %).
const LAYERS = [
  {
    id: "score", label: "Nice weather", grid: "score", year: "mean",
    stops: [[30, "#d9534f"], [45, "#ff9a76"], [55, "#ffcf6e"], [65, "#d7ec74"], [78, "#7fe3a5"], [90, "#2fb37a"]],
    toUS: (v) => v, text: (v) => `${Math.round(v)} · ${band(Math.round(v))}`,
    ticks: [[40, "Poor"], [60, "Fair"], [80, "Nice"], [90, "Great"]],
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
let live = params.get("live") === "1"; // live view: current conditions instead of the typical year
let meta = null;
const grids = {}; // "region/grid" -> Promise<Float32Array[12]> (NaN = no data)
const years = {}; // "region/layer" -> Float32Array
let map = null;
let pin = null;
let drawToken = 0;

// The month to draw: 0 = whole year, 1-12, or LIVE for current conditions.
const LIVE = -1;
const cur = () => (live ? LIVE : month);

// ---------- live conditions ----------
// Layers that have a live version, with what to read from each city's current conditions.
const LIVE_LAYERS = {
  score: { label: "Nice weather now" },
  hi: { label: "Temperature", key: "temp" },
  feels: { label: "Feels like", key: "feels" },
  dew: { label: "Humidity", key: "dew" },
  wind: { label: "Wind", key: "wind" },
  cloud: { label: "Clouds", key: "cloud" },
  uv: { label: "UV", key: "uv" },
  aqi: { label: "Air quality", key: "aqi" },
};
const shownLayers = () => (live ? LAYERS.filter((l) => LIVE_LAYERS[l.id]) : LAYERS);
// Live layers beyond temperature and the score take Plus once it can be bought (public/plus.js).
const layerLocked = (l) => live && limited() && !FREE_LIVE_LAYERS.has(l.id);
const liveOk = (l) => LIVE_LAYERS[l.id] && !layerLocked(l);
if (live && !liveOk(layer)) layer = LAYERS.find((l) => l.id === "hi");
const labelOf = (l) => (live ? LIVE_LAYERS[l.id]?.label || l.label : l.label);

let liveData = null; // { time, points: [{ zip, city, state, lat, lon, temp, feels, dew, wind, cloud, precip, code, isDay, uv, aqi }] }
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

// A city's live value for a layer, in grid units. The score uses right-now conditions: it's wet if
// it's raining or snowing now.
function pointValue(p, l) {
  if (l.id === "score") {
    if ([p.feels, p.dew, p.cloud, p.wind].some((v) => v == null)) return null;
    return scorer.score({
      feelsF: cToF(p.feels), dewF: cToF(p.dew), wetPct: p.precip >= 0.1 ? 100 : 0, cloudPct: p.cloud, windMph: p.wind / 1.609344,
      aqi: p.aqi ?? null, pollen: null,
    });
  }
  const v = p[LIVE_LAYERS[l.id].key];
  return typeof v === "number" ? v : null;
}

// A zip's own current conditions, from the same source and cache as its live view (/api/now), so a
// pin or saved place on the map shows the very numbers its page does. Kept 5 minutes.
const zipLive = new Map();
function liveAtZip(zip) {
  const hit = zipLive.get(zip);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.p;
  const p = fetch(`/api/now?zip=${zip}`, { cache: "no-cache" })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`now ${r.status}`))))
    .then((d) => ({ ...d.current, aqi: d.aqi ?? null }));
  p.catch(() => zipLive.delete(zip));
  zipLive.set(zip, { at: Date.now(), p });
  return p;
}
async function liveValueAtZip(l, zip) {
  if (!zip || !LIVE_LAYERS[l.id]) return null;
  const p = await liveAtZip(zip).catch(() => null);
  return p ? pointValue(p, l) : null;
}

// Smooths the cities' values over a region (inverse distance weighting), on the land cells of the
// region's grid. Regions with no city nearby stay empty.
const liveGrids = {};
async function liveValues(region, l) {
  const key = `${region}/${l.id}`;
  if (liveGrids[key]) return liveGrids[key];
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

// Your personalized score, from the month's typical feels-like high, low, dew point, rainy days, clouds,
// wind and air quality (pollen isn't on the map, so its share goes to the rest). The score layer is
// shifted onto the zip pages' numbers (scripts/match-map-scores.py), so the same shift (the layer
// minus the standard score of these inputs) is added here too.
async function personalScore(region) {
  const [feels, lo, dew, wet, cloud, wind, aqi, base] = await Promise.all(["feels", "lo", "dew", "wet", "cloud", "wind", "aqi", "score"].map((g) => loadGrid(region, g)));
  return feels.map((f, m) => {
    const out = new Float32Array(f.length);
    for (let i = 0; i < f.length; i++) {
      if (Number.isNaN(f[i])) {
        out[i] = NaN;
        continue;
      }
      const x = {
        feelsF: cToF(f[i]), lowF: Number.isNaN(lo[m][i]) ? null : cToF(lo[m][i]), dewF: cToF(dew[m][i]), wetPct: wet[m][i], cloudPct: cloud[m][i], windMph: wind[m][i] / 1.609344,
        aqi: Number.isNaN(aqi[m][i]) ? null : aqi[m][i], pollen: null,
      };
      const shift = Number.isNaN(base[m][i]) ? 0 : base[m][i] - standard.score(x);
      out[i] = Math.max(0, Math.min(100, scorer.score(x) + shift));
    }
    return out;
  });
}

// A zip's year-round score exactly as its page shows it: worked out from the same /api/climate
// answer the page uses (public/app.js render and scoredView), so the two can't disagree. Until it
// arrives the pin shows the score stored with the zips (zips.json), which the API matches unless
// the zip's year was stored by older code. null when it can't be had.
const pageScores = {};
function pageScore(place) {
  if (!place) return Promise.resolve(null);
  pageScores[place.zip] ||= fetch(`/api/climate?zip=${place.zip}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((c) => {
      const d = c?.days;
      if (!d?.score?.length) return null;
      let sum = 0;
      for (let i = 0; i < d.score.length; i++) {
        sum += personal
          ? scorer.score({
            feelsF: cToF(d.feels[i]), lowF: d.lo?.[i] == null ? null : cToF(d.lo[i]), dewF: cToF(d.dew[i]), wetPct: d.wet[i], cloudPct: d.cloud[i], windMph: d.wind[i] / 1.609344,
            aqi: d.aqi?.[i] ?? null, pollen: d.pollen?.[i] ?? null,
          })
          : d.score[i];
      }
      return Math.round(sum / d.score.length);
    })
    .catch(() => null);
  return pageScores[place.zip];
}

// A layer's values for one region in the chosen month (1-12) or the whole year (0), in grid units.
async function values(region, l, m) {
  if (m === LIVE) return liveValues(region, l);
  const months = l.id === "score" && personal ? await (grids[`${region}/mine`] ||= personalScore(region)) : await loadGrid(region, l.grid);
  const daysOf = (k, v) => (l.year === "days" ? (v * MONTH_DAYS[k]) / 100 : v);
  if (m > 0) {
    if (l.year !== "days") return months[m - 1];
    return months[m - 1].map((v) => daysOf(m - 1, v));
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
const stopsFor = (l, m) => (m === 0 && l.yearStops ? l.yearStops : l.stops); // live uses the monthly scale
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

// Draws a region's values into an image laid out in web Mercator rows, so it sits right on the map.
function paint(region, vals, l, m) {
  const r = meta.regions[region];
  const { rows, cols } = r;
  const height = Math.round(rows * 1.5);
  const merc = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  const yN = merc(r.north);
  const yS = merc(r.south);
  const canvas = document.createElement("canvas");
  canvas.width = cols;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(cols, height);
  const stops = stopsFor(l, m);
  // 512-step colour table over the stops' range, rather than interpolating per pixel.
  const lo = stops[0][0];
  const hi = stops[stops.length - 1][0];
  const table = [];
  for (let i = 0; i < 512; i++) table.push(colorAt(stops, lo + ((hi - lo) * i) / 511));
  const step = (r.north - r.south) / rows;
  for (let y = 0; y < height; y++) {
    const my = yN + ((yS - yN) * (y + 0.5)) / height;
    const lat = (2 * Math.atan(Math.exp(my)) - Math.PI / 2) * (180 / Math.PI);
    const row = Math.min(rows - 1, Math.max(0, Math.floor((r.north - lat) / step)));
    for (let x = 0; x < cols; x++) {
      const v = vals[row * cols + x];
      const o = (y * cols + x) * 4;
      if (Number.isNaN(v)) continue;
      const u = l.toUS(v);
      const c = table[Math.max(0, Math.min(511, Math.round(((u - lo) / (hi - lo)) * 511)))];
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
  const m = cur();
  renderLegend();
  const regions = Object.keys(meta.regions);
  // The lower 48 first, so the main view shows up without waiting for the rest.
  for (const region of regions) {
    let url;
    try {
      url = paint(region, await values(region, l, m), l, m);
    } catch (err) {
      console.error("map layer failed", region, err);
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
      map.addLayer({ id, type: "raster", source: id, paint: { "raster-opacity": 0.86, "raster-resampling": "linear", "raster-fade-duration": 0 } }, beforeId());
    }
    if (region === "conus") showLoading(null);
  }
  if (pin) updatePin();
  if (m === LIVE) renderLegend();
  updateStars();
}

// Heat goes under the outlines and the place names, over everything else.
function beforeId() {
  if (map.getLayer("state-lines")) return "state-lines";
  return map.getStyle().layers.find((x) => x.type === "symbol")?.id;
}

// ---------- reading a point ----------
function regionAt(lng, lat) {
  for (const [id, r] of Object.entries(meta.regions)) {
    if (lat <= r.north && lat >= r.south && lng >= r.west && lng <= r.east) return id;
  }
  return null;
}

async function valueAt(l, m, lng, lat) {
  const region = regionAt(lng, lat);
  if (!region) return null;
  const r = meta.regions[region];
  const row = Math.floor(((r.north - lat) / (r.north - r.south)) * r.rows);
  const col = Math.floor(((lng - r.west) / (r.east - r.west)) * r.cols);
  if (row < 0 || col < 0 || row >= r.rows || col >= r.cols) return null;
  const v = (await values(region, l, m))[row * r.cols + col];
  return Number.isNaN(v) ? null : v;
}

const whenText = (m) => (m === 0 ? "Typical year" : `Typical ${MONTH_NAMES[m - 1]}`);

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
  let name = "";
  try {
    const places = await fetch(`/data/zips/${zip.slice(0, 3)}.json`).then((r) => r.json());
    const p = places[zip];
    if (p) name = `${p[2]}, ${p[3]}`;
  } catch {
    // the zip page still works without the name
  }
  return { zip, name, km: dist, score: z.score?.[best] ?? null };
}

// ---------- pin ----------
async function dropPin(lngLat) {
  const { lng, lat } = lngLat;
  if (!pin) {
    const el = document.createElement("div");
    el.className = "pin";
    pin = { marker: new maplibregl.Marker({ element: el, anchor: "bottom" }), popup: new maplibregl.Popup({ offset: 34, maxWidth: "300px", closeOnClick: false, className: "pin-popup" }) };
    pin.popup.on("close", () => {
      if (pin && !pin.moving) {
        pin.marker.remove();
        pin.lngLat = null;
      }
    });
  }
  pin.lngLat = { lng, lat };
  pin.place = undefined;
  // On phones, bring the pin to the middle so its card fits above it.
  if (innerWidth < 760) map.easeTo({ center: lngLat, offset: [0, 90], duration: 400 });
  pin.marker.setLngLat(lngLat).addTo(map);
  pin.moving = true;
  pin.popup.setLngLat(lngLat).setHTML(popupHtml()).addTo(map);
  pin.moving = false;
  updatePin();
  const ask = pin.lngLat;
  const place = await nearestZip(lng, lat).catch(() => null);
  if (!pin || pin.lngLat !== ask) return;
  pin.place = place;
  updatePin();
}

function popupHtml(rows = [], score = null) {
  const p = pin.place;
  const title = p === undefined ? "Finding the nearest town…" : p ? esc(p.name || `Zip ${p.zip}`) : "No zip code near here";
  const sub = p ? `${p.zip}${p.km > 8 ? ` · ${Math.round(us() ? p.km / 1.609 : p.km)} ${us() ? "mi" : "km"} away` : ""}` : "";
  return (
    `<div class="pop-title">${title}</div>` +
    (sub ? `<div class="pop-sub">${sub}</div>` : "") +
    (rows.length ? `<dl class="pop-rows">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>` : "") +
    (score != null ? `<div class="pop-score" style="--c:${scoreColor(score)}"><span>${Math.round(score)}</span> ${band(Math.round(score))} year-round${personal ? " (yours)" : ""}</div>` : "") +
    (p ? `<a class="pop-go" href="/?zip=${p.zip}${live ? "&view=live" : ""}">${live ? "See live weather →" : "See the whole year →"}</a>` : "")
  );
}
const scoreColor = (s) => `rgb(${colorAt(LAYERS[0].stops, s).join(",")})`;

async function updatePin() {
  if (!pin?.lngLat) return;
  const { lng, lat } = pin.lngLat;
  const ask = pin.lngLat;
  const m = cur();
  // Live: the nearest zip's own conditions (what its live page shows) once it's known; until
  // then, or if they can't load, the map's estimate from nearby cities.
  const exactLive = m === LIVE && pin.place ? await liveValueAtZip(layer, pin.place.zip) : null;
  const v = exactLive ?? (await valueAt(layer, m, lng, lat));
  // The year-round score is the nearest zip's own (as on the page the card links to); until that's
  // known, the map's value here.
  const quick = (!personal && pin.place?.score) || (await valueAt(LAYERS[0], 0, lng, lat));
  if (!pin || pin.lngLat !== ask) return;
  const show = (yearScore) => {
    const scoreOnly = layer.id === "score" && m === 0 && yearScore != null;
    pin.popup.setHTML(popupHtml(scoreOnly ? [] : rows, yearScore));
  };
  const rows = [];
  const when = m === LIVE ? `${layer.id === "score" ? "" : " now"}${exactLive != null ? "" : ", estimated from nearby cities"}` : `, ${m === 0 ? "year" : MONTH_NAMES[m - 1]}`;
  if (v != null) rows.push([`${labelOf(layer)}${when}`, layer.text(v, m === 0)]);
  else rows.push([layer.label, "No data here"]);
  // The year-round score is always shown, so the score layer's own year view needs no extra row.
  show(quick);
  if (!pin.place) return;
  const exact = await pageScore(pin.place);
  if (exact != null && pin && pin.lngLat === ask) show(exact);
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
  for (const st of stars) {
    const v = (m === LIVE ? await liveValueAtZip(l, st.zip) : null) ?? (await valueNear(l, m, st.at.lng, st.at.lat).catch(() => null));
    if (l !== layer || m !== cur()) return;
    const badge = st.el.querySelector(".star-v");
    badge.textContent = v == null ? "–" : shortValue(l, v, m === 0);
    badge.style.setProperty("--c", v == null ? "#c9d3e0" : `rgb(${colorAt(m === 0 && l.yearStops ? l.yearStops : l.stops, l.toUS(v)).join(",")})`);
    st.el.setAttribute("aria-label", `${st.name}, saved place: ${v == null ? "no data" : l.text(v, m === 0)}`);
  }
}

// Lakeshore and coastal zips can sit in a water cell: use the nearest land cell within about 15 miles.
async function valueNear(l, m, lng, lat) {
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
  if (l.id === "cloud") return `${Math.round(v)}%`;
  if (l.id === "uv") return v.toFixed(v < 10 ? 1 : 0);
  return String(Math.round(v));
}
async function showZip(zip) {
  const at = await zipPoint(zip).catch(() => null);
  if (!at) return;
  map.flyTo({ center: at, zoom: Math.max(map.getZoom(), 6.5), padding: viewPadding(), duration: 1200 });
  dropPin(at);
}

// ---------- hover readout ----------
let tipFrame = 0;
function hover(e) {
  if (!meta || matchMedia("(hover: none)").matches) return;
  const tip = $("tip");
  const ask = ++tipFrame;
  const m = cur();
  valueAt(layer, m, e.lngLat.lng, e.lngLat.lat).then((v) => {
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
  document.querySelectorAll(".map-view button").forEach((b) => b.setAttribute("aria-pressed", String((b.dataset.view === "live") === live)));
  document.querySelector(".months").hidden = live;
  document.body.classList.toggle("map-live", live);
}

function renderMonths() {
  const labels = ["Year", ...MONTHS];
  $("months").innerHTML = labels
    .map((t, i) => `<button type="button" role="radio" data-month="${i}" aria-checked="${i === month}" aria-label="${i === 0 ? "Whole year" : MONTH_NAMES[i - 1]}">${t}</button>`)
    .join("");
}

function legendLabel(l, u) {
  if (l.temp) return us() ? `${Math.round(u)}°` : `${Math.round(fToC(u))}°`;
  if (l.fromUS && !us()) {
    const v = l.fromUS(u);
    return `${v < 10 && v > 0 ? v.toFixed(1) : Math.round(v)}${l.unit()}`;
  }
  return `${u}${l.unit ? l.unit() : ""}`;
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
  const ticks = (l.ticks || stops.map(([v]) => [v, legendLabel(l, v)]))
    .map(([v, t]) => `<span style="left:${pos(v).toFixed(1)}%">${esc(t)}</span>`)
    .join("");
  const unitNote = l.temp ? (us() ? "°F" : "°C") : "";
  $("legend").innerHTML =
    `<div class="map-legend-head"><strong>${esc(l.id === "score" && personal ? (live ? "Your nice weather now" : "Your nice weather") : labelOf(l))}</strong> <span>${m === LIVE ? liveWhen() : whenText(m)}${unitNote ? `, ${unitNote}` : ""}</span></div>` +
    `<div class="map-legend-bar" style="background:linear-gradient(90deg, ${gradient})"></div>` +
    `<div class="map-legend-ticks${l.ticks ? " words" : ""}">${ticks}</div>` +
    (l.id === "score" && personal ? `<div class="map-legend-note">Using your score settings · <a href="/#personalize">Edit</a></div>` : "") +
    (m === LIVE
      ? `<div class="map-legend-note">Live weather blended from the ${liveData?.points.length || ""} biggest cities</div>`
      : l.note ? `<div class="map-legend-note">${esc(l.note)}</div>` : "");
}

function setUrl() {
  const q = new URLSearchParams();
  if (layer !== LAYERS[0]) q.set("layer", layer.id);
  if (month && !live) q.set("month", month);
  if (live) q.set("live", "1");
  history.replaceState(null, "", `${location.pathname}${q.toString() ? `?${q}` : ""}${location.hash}`);
}

// "Live · 7:15 PM": when the cities' conditions were fetched, in the visitor's own time.
function liveWhen() {
  if (!liveData) return "Live";
  const t = new Date(liveData.time);
  return `Live · ${t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

function setLive(on) {
  if (on === live) return;
  live = on;
  togglePlay(false);
  if (live && !liveOk(layer)) layer = LAYERS.find((l) => l.id === "hi");
  renderLayers();
  setUrl();
  if (live) showLoading("Loading live weather…");
  draw().catch(() => showLoading("Couldn't load live weather. Please try again in a minute."));
}

function setLayer(id) {
  const next = shownLayers().find((l) => l.id === id);
  if (next && layerLocked(next)) return upsell("layers");
  layer = next || layer;
  renderLayers();
  setUrl();
  draw();
}

function setMonth(m) {
  month = m;
  renderMonths();
  setUrl();
  draw();
}

let playing = null;
function togglePlay(on = !playing) {
  const btn = $("play");
  if (!on) {
    clearInterval(playing);
    playing = null;
    btn.setAttribute("aria-pressed", "false");
    btn.setAttribute("aria-label", "Play through the year");
    return;
  }
  btn.setAttribute("aria-pressed", "true");
  btn.setAttribute("aria-label", "Pause");
  const step = () => setMonth(month >= 12 ? 1 : month + 1);
  step();
  playing = setInterval(step, 1200);
}

function setUnits(u) {
  units = u;
  localStorage.setItem("units", u);
  document.querySelectorAll(".units button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.units === u)));
  renderLegend();
  if (pin) updatePin();
  updateStars();
}

function showLoading(text) {
  const el = $("loading");
  el.hidden = !text;
  if (text) el.textContent = text;
}

// ---------- map ----------
// Room for the floating controls, so a region fits in the part of the map you can see.
const viewPadding = () =>
  innerWidth < 760 ? { top: 50, bottom: 175, left: 4, right: 4 } : { top: 70, bottom: 90, left: 340, right: 30 };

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
    return style;
  } catch {
    return { version: 8, sources: {}, layers: [{ id: "background", type: "background", paint: { "background-color": theme() === "dark" ? "#1a1c21" : "#dfe7ef" } }] };
  }
}

// Our own layers: the heat map images and the state outlines. Everything else comes from the base map.
const ours = (id) => id === "states" || id === "state-lines" || id.startsWith("heat-");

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
      const at = layers.findIndex((l) => l.type === "symbol");
      layers.splice(at < 0 ? layers.length : at, 0, ...mine);
      return { ...style, sources, layers };
    },
  });
});

async function init() {
  setUnits(units);
  renderLayers();
  renderMonths();
  const [m, style] = await Promise.all([fetch("/data/map/meta.json").then((r) => r.json()), baseStyle()]);
  meta = m;
  renderLegend();
  map = new maplibregl.Map({
    container: "map",
    style,
    bounds: location.hash ? undefined : VIEWS.conus,
    fitBoundsOptions: { padding: viewPadding() },
    minZoom: 1,
    maxZoom: 11,
    hash: "at",
    attributionControl: false,
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
  });
  map.touchZoomRotate.disableRotation();
  const phone = innerWidth < 760;
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
  map.addControl(
    new maplibregl.AttributionControl({
      compact: true,
      customAttribution: 'Climate: NOAA nClimGrid &amp; 1991-2020 normals, 30-year averages · Air: EPA AirData · Live: <a href="https://aviationweather.gov" target="_blank" rel="noopener">NOAA airport reports</a> · <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a>',
    }),
    phone ? "top-right" : "bottom-right"
  );
  map.on("load", async () => {
    if (phone) document.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
    map.addSource("states", { type: "geojson", data: "/data/map/states.json" });
    map.addLayer(
      { id: "state-lines", type: "line", source: "states", paint: { "line-color": "#ffffff", "line-width": ["interpolate", ["linear"], ["zoom"], 3, 0.6, 8, 1.6], "line-opacity": 0.9 } },
      map.getStyle().layers.find((x) => x.type === "symbol")?.id
    );
    await draw().catch(() => live && showLoading("Couldn't load live weather. Please try again in a minute."));
    renderStars();
  });
  map.on("mousemove", hover);
  map.on("mouseout", () => ($("tip").hidden = true));
  map.on("click", (e) => {
    $("tip").hidden = true;
    dropPin(e.lngLat);
  });
}

// ---------- events ----------
document.querySelectorAll(".map-view button").forEach((b) => b.addEventListener("click", () => setLive(b.dataset.view === "live")));
// Live conditions refresh every 15 minutes on the server; check every 5 minutes while the page is open.
setInterval(async () => {
  if (!live || document.hidden) return;
  const before = liveData?.time;
  await loadLive(true).catch(() => null);
  if (liveData?.time !== before) draw();
}, 5 * 60 * 1000);
$("layers").addEventListener("click", (e) => {
  const b = e.target.closest("[data-layer]");
  if (b) setLayer(b.dataset.layer);
});
$("months").addEventListener("click", (e) => {
  const b = e.target.closest("[data-month]");
  if (!b) return;
  togglePlay(false);
  setMonth(Number(b.dataset.month));
});
// Arrow keys move through a radio group, as screen reader users expect.
// Plus status arrived or changed: lock or unlock live layers, and leave a layer that just got locked.
addEventListener("pluschange", () => {
  if (!live) return;
  const moved = !liveOk(layer);
  if (moved) layer = LAYERS.find((l) => l.id === "hi");
  renderLayers();
  if (moved) {
    setUrl();
    draw();
  }
});
for (const [group, attr, set] of [["layers", "layer", (b) => setLayer(b.dataset.layer)], ["months", "month", (b) => { togglePlay(false); setMonth(Number(b.dataset.month)); }]]) {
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
  if (b && map) map.fitBounds(VIEWS[b.dataset.region], { padding: viewPadding(), duration: 1200 });
});
document.querySelectorAll(".units button").forEach((b) => b.addEventListener("click", () => setUnits(b.dataset.units)));
attachSearch($("search"), $("zip"), { onPick: ({ zip }) => { location.href = `/?zip=${zip}`; } });
// "Use my location" on the map: fly there and drop a pin, whose card names the nearest zip.
addLocateButton($("search"), async () => {
  try {
    const { lat, lon } = await devicePosition();
    if (!map) return;
    const at = { lng: lon, lat };
    dropPin(at); // first: its phone easeTo would otherwise cut the flyTo short
    map.flyTo({ center: at, zoom: Math.max(map.getZoom(), 8), padding: viewPadding(), offset: innerWidth < 760 ? [0, 90] : [0, 0], duration: 1200 });
  } catch (err) {
    showLoading(err.message);
    setTimeout(() => $("loading").textContent === err.message && showLoading(""), 6000);
  }
});

setupPlaces({ scorer, personal, onShow: (zip) => map && showZip(zip), onSavedChange: () => map && renderStars() });

init().catch((err) => {
  console.error(err);
  showLoading("Couldn't load the map. Please reload the page.");
});
