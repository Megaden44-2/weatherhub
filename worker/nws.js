// Live weather for a zip from the National Weather Service (api.weather.gov, free, no key):
// current conditions from the nearest observing station, the next 24 hours and the next 7 days
// from the forecast grid. Answers in the same shape the Live view and Today card already use
// (metric: °C, km/h, mm, cm; times are local to the zip, like "2026-12-15T09:00").
//
// NWS has no UV forecast, so UV is estimated from the sun's height, ozone, elevation and cloud cover
// (clearSkyUv in worker/climate.js). Weather icons are worked out from the grid's weather and sky cover and mapped to
// WMO codes, which is what the page draws.

import { distanceKm } from "./air.js";
import { clearSkyUv, dayIndex, uvEstimate, UV_SUN } from "./climate.js";
import { fitToZip, loadSpots } from "./spots.js";

const API = "https://api.weather.gov";
const HEADERS = { "User-Agent": "Fairweather (https://fairweather.megaden.cc)", Accept: "application/geo+json" };
const POINT_DAYS = 30; // grid cell and nearest station for a zip, kept in KV this long
const HOURS = 24;
// Hours of a day the grid must cover to count it. The grid drops hours as they pass, so by evening
// today is only partly there: it still counts while the grid reaches back to 3 PM, about its high.
const DAY_HOURS = 12;
const TODAY_HOURS = 9;
const DAYS = 7;

export class NwsError extends Error {
  constructor(status) {
    super(`api.weather.gov ${status}`);
    this.status = status;
  }
}

async function nwsJson(url) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: HEADERS });
    if (res.ok) return res.json();
    // The grid endpoint now and then answers 500 while it rebuilds; one retry usually gets it.
    if (attempt === 0 && res.status >= 500) continue;
    console.error("nws", url, res.status, (await res.text()).slice(0, 200));
    throw new NwsError(res.status);
  }
}

// The zip's forecast grid cell, time zone and nearest observing station, kept in KV.
async function point(zip, lat, lon, env) {
  const key = `nws-point:v1:${zip}`;
  const stored = env.CLIMATE ? await env.CLIMATE.get(key, "json") : null;
  if (stored) return stored;
  const p = (await nwsJson(`${API}/points/${lat.toFixed(4)},${lon.toFixed(4)}`)).properties;
  let station = null;
  try {
    const list = await nwsJson(`${p.observationStations}?limit=1`);
    station = list.features?.[0]?.properties?.stationIdentifier || null;
  } catch {
    // Live view still works from the forecast grid alone.
  }
  const out = { grid: p.forecastGridData, tz: p.timeZone, station };
  if (env.CLIMATE) await env.CLIMATE.put(key, JSON.stringify(out), { expirationTtl: POINT_DAYS * 86400 });
  return out;
}

// ---------- time helpers ----------

// "2026-12-15T06:00:00+00:00/P1DT18H" -> [start ms, hours]
function interval(validTime) {
  const [start, dur] = validTime.split("/");
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(dur || "");
  const hours = m ? Number(m[1] || 0) * 24 + Number(m[2] || 0) + (m[3] ? 1 : 0) : 1;
  return [Date.parse(start), Math.max(1, hours)];
}

// A grid series as one value per hour from t0 (ms, on the hour) for n hours. spread: amounts
// over an interval (rain, snow) are split evenly over its hours; otherwise the value holds.
function hourly(series, t0, n, spread = false) {
  const out = new Array(n).fill(null);
  for (const { validTime, value } of series?.values || []) {
    if (value == null) continue;
    const [start, hours] = interval(validTime);
    const v = spread ? value / hours : value;
    const first = Math.round((start - t0) / 3600000);
    for (let h = Math.max(0, first); h < Math.min(n, first + hours); h++) out[h] = v;
  }
  return out;
}

function hourlyWeather(series, t0, n) {
  const out = new Array(n).fill(null);
  for (const { validTime, value } of series?.values || []) {
    const [start, hours] = interval(validTime);
    const first = Math.round((start - t0) / 3600000);
    for (let h = Math.max(0, first); h < Math.min(n, first + hours); h++) out[h] = value;
  }
  return out;
}

// Local "YYYY-MM-DDTHH:MM" for a time in the zip's time zone.
function localFormatter(tz) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  return (ms) => {
    const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  };
}

// ---------- sun ----------

const RAD = Math.PI / 180;

// Sun's declination (degrees) and equation of time (minutes) for a UTC time (NOAA's approximation).
function sunAt(ms) {
  const d = new Date(ms);
  const doy = Math.floor((ms - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000) + 1;
  const g = ((2 * Math.PI) / 365) * (doy - 1 + (d.getUTCHours() - 12) / 24);
  const eqTime = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  return { decl, eqTime };
}

// Sun's height above the horizon in degrees.
export function sunAltitude(ms, lat, lon) {
  const { decl, eqTime } = sunAt(ms);
  const d = new Date(ms);
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes() + eqTime + 4 * lon;
  const ha = (minutes / 4 - 180) * RAD;
  const cosZ = Math.sin(lat * RAD) * Math.sin(decl) + Math.cos(lat * RAD) * Math.cos(decl) * Math.cos(ha);
  return 90 - Math.acos(Math.max(-1, Math.min(1, cosZ))) / RAD;
}

// Sunrise and sunset (ms) on the UTC calendar day containing noonMs, or null in polar day/night.
function sunTimes(noonMs, lat, lon) {
  const { decl, eqTime } = sunAt(noonMs);
  const cosH = (Math.cos(90.833 * RAD) - Math.sin(lat * RAD) * Math.sin(decl)) / (Math.cos(lat * RAD) * Math.cos(decl));
  if (cosH < -1 || cosH > 1) return null;
  const h = Math.acos(cosH) / RAD;
  const day = Date.UTC(new Date(noonMs).getUTCFullYear(), new Date(noonMs).getUTCMonth(), new Date(noonMs).getUTCDate());
  const noon = 720 - 4 * lon - eqTime; // minutes after UTC midnight
  return [day + (noon - 4 * h) * 60000, day + (noon + 4 * h) * 60000];
}

// ---------- weather codes ----------

const CLOUD_PCT = { SKC: 0, CLR: 0, NCD: 0, NSC: 0, FEW: 19, SCT: 44, BKN: 75, OVC: 100, VV: 100 };

export function skyCode(cloud) {
  if (cloud == null) return 3;
  return cloud < 13 ? 0 : cloud < 38 ? 1 : cloud < 70 ? 2 : 3;
}

// A weather type (NWS words, or a METAR code) and intensity -> WMO code, or null if it's
// nothing the icons show.
const RANK = { 95: 9, 75: 8, 73: 7, 71: 6, 85: 6, 66: 6, 56: 5, 65: 5, 82: 5, 63: 4, 80: 3, 81: 3, 61: 3, 51: 2, 45: 1 };
function typeCode(type, intensity) {
  const heavy = intensity === "heavy";
  const light = intensity === "light" || intensity === "very_light";
  switch (type) {
    case "thunderstorms": return 95;
    case "snow": case "blowing_snow": return heavy ? 75 : light ? 71 : 73;
    case "snow_showers": return 85;
    case "freezing_rain": case "sleet": case "ice_pellets": return 66;
    case "freezing_drizzle": return 56;
    case "rain_showers": return heavy ? 82 : 80;
    case "rain": return heavy ? 65 : light ? 61 : 63;
    case "drizzle": return 51;
    case "fog": case "freezing_fog": case "ice_fog": return 45;
    default: return null;
  }
}
const better = (a, b) => (b != null && (a == null || (RANK[b] || 0) > (RANK[a] || 0)) ? b : a);

// Grid weather for one hour: show rain, snow or storms only when they're likely (chance of
// rain 40% or more, as the NWS's own icons do); fog whenever it's forecast.
function gridCode(entries, pop, cloud) {
  let code = null;
  for (const e of entries || []) {
    const c = typeCode(e?.weather, e?.intensity);
    if (c == null) continue;
    if (c !== 45 && pop != null && pop < 40) continue;
    code = better(code, c);
  }
  return code ?? skyCode(cloud);
}

// METAR present-weather (an observation's presentWeather, or a raw "wxString" like "-RA BR").
export function metarCode(wx, cloud) {
  let code = null;
  for (const raw of [].concat(wx || [])) {
    const s = typeof raw === "string" ? raw : raw.rawString || "";
    for (const token of s.split(/\s+/).filter(Boolean)) {
      const intensity = token.startsWith("+") ? "heavy" : token.startsWith("-") ? "light" : "";
      let c = null;
      if (/TS/.test(token)) c = 95;
      else if (/FZ(RA|DZ)/.test(token) || /PL/.test(token)) c = /DZ/.test(token) ? 56 : 66;
      else if (/SN|SG/.test(token)) c = /SH/.test(token) ? 85 : typeCode("snow", intensity);
      else if (/RA/.test(token)) c = /SH/.test(token) ? typeCode("rain_showers", intensity) : typeCode("rain", intensity);
      else if (/DZ/.test(token)) c = 51;
      else if (/FG/.test(token)) c = 45;
      code = better(code, c);
    }
  }
  return code ?? skyCode(cloud);
}

export function layersCloud(layers) {
  let best = null;
  for (const l of layers || []) {
    const v = CLOUD_PCT[l.amount ?? l.cover];
    if (v != null) best = Math.max(best ?? 0, v);
  }
  return best;
}

// ---------- feels like, UV ----------

// NWS heat index and wind chill (°C in, °C out; wind km/h), else the air temperature.
export function feelsLike(t, dew, wind) {
  if (t == null) return null;
  if (t <= 10 && wind != null && wind > 4.8) {
    const v = wind ** 0.16;
    return 13.12 + 0.6215 * t - 11.37 * v + 0.3965 * t * v;
  }
  if (t >= 26.7 && dew != null) {
    const f = t * 1.8 + 32;
    const rh = 100 * Math.exp((17.625 * dew) / (243.04 + dew) - (17.625 * t) / (243.04 + t));
    const hi = -42.379 + 2.04901523 * f + 10.14333127 * rh - 0.22475541 * f * rh - 0.00683783 * f * f - 0.05481717 * rh * rh +
      0.00122874 * f * f * rh + 0.00085282 * f * rh * rh - 0.00000199 * f * f * rh * rh;
    return (Math.max(f, hi) - 32) / 1.8;
  }
  return t;
}

const rh = (t, dew) => (t == null || dew == null ? null : Math.min(100, 100 * Math.exp((17.625 * dew) / (243.04 + dew) - (17.625 * t) / (243.04 + t))));

const solarDay = (date) => { const i = dayIndex(date); return i < 0 ? 58 : i; }; // Feb 29 as Feb 28

// Peak UV for a local date, from the sun, height and the day's cloud cover (the typical year's estimate).
function peakUv(date, lat, elevation, cloud) {
  return uvEstimate(solarDay(date), lat, elevation, cloud ?? 50);
}

// UV right now: the clear-sky peak scaled by how high the sun is compared with noon, then cut by the clouds
// overhead. An overcast moment loses more than an overcast day's peak does, hence its own curve (fitted to
// the same stations' half-hour readings, scripts/check-sun.py).
function uvNow(ms, lat, lon, elevation, cloud) {
  const alt = sunAltitude(ms, lat, lon);
  if (alt <= 0) return 0;
  const i = solarDay(new Date(ms + lon * 240000).toISOString().slice(0, 10));
  const { decl } = sunAt(ms);
  const noonAlt = 90 - Math.abs(lat - decl / RAD);
  const sun = Math.min(1, (Math.sin(alt * RAD) / Math.sin(Math.max(1, noonAlt) * RAD)) ** UV_SUN);
  return clearSkyUv(i, lat, elevation) * sun * (1 - 0.556 * ((cloud ?? 50) / 100) ** 2.87);
}

// ---------- the answer ----------

const WET = new Set([51, 56, 61, 63, 65, 66, 71, 73, 75, 80, 82, 85]); // rain or snow of any kind, no thunder
const freezing = (t) => t <= 0;

const round = (v, digits = 1) => (v == null || Number.isNaN(v) ? null : Math.round(v * 10 ** digits) / 10 ** digits);
const max = (xs) => { const v = xs.filter((x) => x != null); return v.length ? Math.max(...v) : null; };
const min = (xs) => { const v = xs.filter((x) => x != null); return v.length ? Math.min(...v) : null; };
const mean = (xs) => { const v = xs.filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const sum = (xs) => { const v = xs.filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) : null; };

// Builds the live answer from the grid forecast and the latest observation (null if none).
// now: ms. Exported for tests.
// source says where it came from, for the page's "Where these numbers come from" (public/sources.js).
// spots: NOAA's map of current conditions (worker/spots.js), to fit the station's reading to the zip.
export function buildLive(grid, obs, { zip = null, tz, lat, lon, elevation, now = Date.now(), metar = null, obsAt = null, square = null, spots = null }) {
  const local = localFormatter(tz);
  const t0 = Date.parse(grid.validTimes?.split("/")[0]) || Math.floor(now / 3600000) * 3600000 - 12 * 3600000;
  const n = Math.max(48, Math.ceil((now - t0) / 3600000) + (DAYS + 1) * 24);
  const s = (key, spread) => hourly(grid[key], t0, n, spread);
  const temp = s("temperature"), dew = s("dewpoint"), app = s("apparentTemperature"), sky = s("skyCover");
  const wind = s("windSpeed"), gust = s("windGust"), dir = s("windDirection"), pop = s("probabilityOfPrecipitation");
  const qpf = s("quantitativePrecipitation", true), snowMm = s("snowfallAmount", true), humid = s("relativeHumidity");
  const wx = hourlyWeather(grid.weather, t0, n);
  const times = Array.from({ length: n }, (_, h) => t0 + h * 3600000);
  const code = times.map((_, h) => gridCode(wx[h], pop[h], sky[h]));
  const isDay = times.map((t) => (sunAltitude(t + 1800000, lat, lon) > 0 ? 1 : 0));

  // Next 24 hours, starting with the current hour.
  const nowH = Math.max(0, Math.floor((now - t0) / 3600000));
  const hours = { time: [], temp: [], pop: [], code: [], isDay: [] };
  for (let h = nowH; h < Math.min(n, nowH + HOURS); h++) {
    if (temp[h] == null) continue;
    hours.time.push(local(times[h]));
    hours.temp.push(round(temp[h]));
    hours.pop.push(pop[h] ?? 0);
    hours.code.push(code[h]);
    hours.isDay.push(isDay[h]);
  }

  // Every hour from now through the last day below, for the Forecast view. Amounts and gusts are null past
  // where the forecasters stop issuing them (about 3 days out).
  const week = { time: [], temp: [], feels: [], dew: [], pop: [], wind: [], gust: [], cloud: [], precip: [], code: [], isDay: [] };

  // Next 7 local days, today first (late at night, tomorrow first). Each hour belongs to its local date.
  const byDate = new Map();
  times.forEach((t, h) => {
    const date = local(t).slice(0, 10);
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(h);
  });
  const today = local(now).slice(0, 10);
  const days = {
    date: [], hi: [], lo: [], feels: [], dew: [], cloud: [], wind: [], precip: [], pop: [], snow: [], code: [], uv: [], sunrise: [], sunset: [],
  };
  for (const [date, hs] of byDate) {
    if (date < today || days.date.length >= DAYS) continue;
    const hi = max(hs.map((h) => temp[h]));
    if (hi == null || hs.filter((h) => temp[h] != null).length < (date === today ? TODAY_HOURS : DAY_HOURS)) continue; // or the grid's ragged last day
    const daytime = hs.filter((h) => isDay[h]);
    const dayHours = daytime.length ? daytime : hs;
    const cloud = mean(dayHours.map((h) => sky[h]));
    let dayCode = null;
    for (const h of dayHours) dayCode = better(dayCode, code[h] > 3 ? code[h] : null);
    const [y, m, d] = date.split("-").map(Number);
    const sun = sunTimes(Date.UTC(y, m - 1, d, 12) - lon * 240000, lat, lon);
    days.date.push(date);
    days.hi.push(round(hi));
    days.lo.push(round(min(hs.map((h) => temp[h]))));
    days.feels.push(round(max(hs.map((h) => app[h] ?? temp[h]))));
    days.dew.push(round(mean(hs.map((h) => dew[h]))));
    days.cloud.push(round(cloud, 0));
    days.wind.push(round(mean(hs.map((h) => wind[h]))));
    days.precip.push(round(sum(hs.map((h) => qpf[h])) ?? 0));
    days.pop.push(max(hs.map((h) => pop[h])) ?? 0);
    days.snow.push(round((sum(hs.map((h) => snowMm[h])) ?? 0) / 10, 1));
    days.code.push(dayCode ?? skyCode(cloud));
    days.uv.push(round(peakUv(date, lat, elevation, cloud)));
    days.sunrise.push(sun ? local(sun[0]) : `${date}T00:00`);
    days.sunset.push(sun ? local(sun[1]) : `${date}T23:59`);
  }

  const lastDay = days.date[days.date.length - 1];
  for (let h = nowH; h < n; h++) {
    const time = local(times[h]);
    if (temp[h] == null || !lastDay || time.slice(0, 10) > lastDay) continue;
    week.time.push(time);
    week.temp.push(round(temp[h]));
    week.feels.push(round(app[h] ?? temp[h]));
    week.dew.push(round(dew[h]));
    week.pop.push(pop[h] ?? 0);
    week.wind.push(round(wind[h], 0));
    week.gust.push(round(gust[h], 0));
    week.cloud.push(round(sky[h], 0));
    week.precip.push(round(qpf[h], 2));
    week.code.push(code[h]);
    week.isDay.push(isDay[h]);
  }

  // Current conditions: the nearest airport's latest report (metar, from metarNow, the same reading
  // the live map uses), else the NWS station's latest observation when it's recent, else the grid's hour.
  // A station's temperature, dew point and wind are then fitted to the zip (worker/spots.js).
  const h = Math.min(nowH, n - 1);
  let cur;
  let obsTime = null;
  let from = null; // the station the current conditions are from; null: the forecast's own hour
  if (metar) {
    const { time, station, at, ...m } = metar;
    obsTime = time;
    from = { id: station, ...at, skyFromForecast: m.cloud == null };
    cur = { ...m, cloud: m.cloud ?? sky[h] };
    if (m.cloud == null) cur.uv = uvAt(now, lat, lon, elevation, cur.cloud);
    cur.code ??= code[h];
    cur.gust = Math.max(cur.gust ?? 0, cur.wind ?? 0);
  } else {
    const o = obs && now - Date.parse(obs.timestamp) < 2 * 3600000 ? obs : null;
    if (o) {
      obsTime = Date.parse(o.timestamp);
      from = { ...obsAt, skyFromForecast: layersCloud(o.cloudLayers) == null };
    }
    const val = (k) => (o?.[k] && o[k].value != null ? o[k].value : null);
    cur = {
      temp: val("temperature") ?? temp[h],
      dew: val("dewpoint") ?? dew[h],
      wind: val("windSpeed") ?? wind[h],
      gust: val("windGust") ?? gust[h] ?? val("windSpeed") ?? wind[h],
      dir: val("windDirection") ?? dir[h],
      cloud: (o ? layersCloud(o.cloudLayers) : null) ?? sky[h],
    };
    if (cur.gust != null && cur.wind != null) cur.gust = Math.max(cur.gust, cur.wind);
    cur.rh = val("relativeHumidity");
    cur.feels = o ? feelsLike(cur.temp, cur.dew, cur.wind) : app[h] ?? cur.temp;
    cur.precip = val("precipitationLastHour") ?? qpf[h] ?? 0;
    cur.code = o && (o.presentWeather?.length || cur.cloud != null) ? metarCode(o.presentWeather, cur.cloud) : code[h];
    if (!cur.wind) cur.dir = null; // calm: no direction
    cur.isDay = sunAltitude(now, lat, lon) > 0 ? 1 : 0;
    cur.uv = uvAt(now, lat, lon, elevation, cur.cloud);
  }
  if (from) {
    const { fit, ...fitted } = fitToZip(cur, spots, { zip, station: from.id, km: from.km, at: obsTime, now });
    if (fit) {
      // Rain at the airport can be snow up here, or the other way around: then the forecast says which.
      if (freezing(cur.temp) !== freezing(fitted.temp) && WET.has(fitted.code) && WET.has(code[h])) fitted.code = code[h];
      from.fit = { temp: round(fit.temp), dew: round(fit.dew), wind: round(fit.wind), time: local(fit.time) };
      cur = { ...fitted, rh: null };
      if (!cur.wind) cur.dir = null;
    }
  }
  cur.rh ??= rh(cur.temp, cur.dew) ?? humid[h];
  // A report with rain in the last hour but no weather words: say rain, as the grid has it if it can.
  if (cur.code <= 3 && cur.precip >= 0.2) cur.code = code[h] > 3 ? code[h] : 61;
  const current = Object.fromEntries(Object.entries(cur).map(([k, v]) => [k, k === "code" || k === "isDay" ? v : round(v, k === "rh" || k === "dir" || k === "cloud" ? 0 : 1)]));
  const issued = Date.parse(grid.updateTime);
  const source = {
    station: from,
    forecast: {
      office: grid.forecastOffice?.split("/").pop() || grid.gridId || null,
      square: grid.gridId ? `${grid.gridId} ${grid.gridX},${grid.gridY}` : null,
      elevation: grid.elevation?.value ?? null,
      km: square ? round(distanceKm(lat, lon, ...square)) : null, // to the middle of the square
      issued: issued ? local(issued) : null,
    },
  };
  return { tz, today, time: local(obsTime ?? now), current, hours, week, days, source };
}

// Live weather at a zip: { tz, today, time, current, hours, week, days }. Throws NwsError when NWS is down.
// observation: false skips current conditions (the forecast alone is enough for alerts).
// stations: preferred airports (ICAO ids, nearest first), as the live map uses for its cities.
export async function nwsLive(zip, lat, lon, elevation, env, { observation = true, stations = [] } = {}) {
  const p = await point(zip, lat, lon, env);
  const [grid, spots, metar] = await Promise.all([
    nwsJson(p.grid),
    observation ? loadSpots().catch((err) => (console.error("spots", err.message), null)) : null,
    observation ? nearestMetar(lat, lon, elevation, stations).catch((err) => (console.error("metar", err.message), null)) : null,
  ]);
  // No airport report near: the NWS's own station, then the forecast grid.
  const obs = !metar && p.station && observation
    ? await nwsJson(`${API}/stations/${p.station}/observations/latest`).catch(() => null)
    : null;
  return buildLive(grid.properties, obs?.properties, {
    zip, tz: p.tz, lat, lon, elevation, metar, spots, square: middle(grid.geometry), obsAt: obs && {
      id: p.station, name: obs.properties?.stationName || null, elevation: obs.properties?.elevation?.value ?? null,
      km: obs.geometry?.coordinates ? round(distanceKm(lat, lon, obs.geometry.coordinates[1], obs.geometry.coordinates[0])) : null,
    },
  });
}

// [lat, lon] of the middle of a forecast square (a GeoJSON polygon whose last corner repeats the first).
function middle(geometry) {
  const ring = geometry?.coordinates?.[0]?.slice(0, -1);
  if (!ring?.length) return null;
  return [1, 0].map((k) => ring.reduce((a, c) => a + c[k], 0) / ring.length);
}

// Estimated UV index at a place right now, given the cloud cover now.
export function uvAt(ms, lat, lon, elevation, cloud) {
  return round(uvNow(ms, lat, lon, elevation, cloud));
}

// ---------- airport reports (METAR) ----------
// Current conditions come from aviationweather.gov's METAR API (NOAA, free, no key) for both the
// live map and a zip's live view, read the same way (metarNow), so the two always agree.

export const METAR_API = "https://aviationweather.gov/api/data/metar";
const METAR_HEADERS = { "User-Agent": "Fairweather (https://fairweather.megaden.cc)" };
const KNOT_KMH = 1.852;
const METAR_MAX_AGE_S = 2 * 3600; // older reports are skipped (a station that's gone quiet)

// GET the METAR API (query: "ids=KSEA,KBFI" or "bbox=..."): the newest report per station, by id.
export async function fetchMetars(query) {
  const res = await fetch(`${METAR_API}?format=json&${query}`, { headers: METAR_HEADERS });
  if (!res.ok) throw new NwsError(res.status);
  const reports = new Map();
  for (const m of (await res.json()) || []) {
    const old = reports.get(m.icaoId);
    if (!old || m.obsTime > old.obsTime) reports.set(m.icaoId, m);
  }
  return reports;
}

// One report -> current conditions (metric: °C, km/h, mm), or null if it has no temperature or is old.
export function metarNow(m, { lat, lon, elevation = 0, now = Date.now() }) {
  if (typeof m?.temp !== "number" || now / 1000 - m.obsTime > METAR_MAX_AGE_S) return null;
  const knots = (v) => (typeof v === "number" ? v * KNOT_KMH : null);
  const wind = knots(m.wspd);
  let cloud = layersCloud(m.clouds);
  if (cloud == null && /^(CLR|SKC|CAVOK|NSC|NCD)$/.test(m.cover || "")) cloud = 0;
  return {
    time: m.obsTime * 1000,
    temp: m.temp,
    feels: feelsLike(m.temp, m.dewp, wind),
    dew: typeof m.dewp === "number" ? m.dewp : null,
    wind,
    gust: knots(m.wgst),
    dir: typeof m.wdir === "number" && wind ? m.wdir : null,
    cloud,
    // An airport adds a precipitation group only when it has measured some.
    precip: typeof m.precip === "number" ? m.precip * 25.4 : 0,
    code: m.wxString || cloud != null ? metarCode(m.wxString, cloud) : null,
    isDay: sunAltitude(now, lat, lon) > 0 ? 1 : 0,
    uv: uvAt(now, lat, lon, elevation, cloud),
  };
}

// The first of the preferred stations (ids, nearest first) with a usable report, else the nearest
// reporting station within about 60 km. Returns metarNow's answer plus { station, at: { name, km, elevation } }, or null.
export async function nearestMetar(lat, lon, elevation, ids = [], now = Date.now()) {
  const d = 0.6;
  const box = [lat - d, lon - d / Math.cos(lat * RAD), lat + d, lon + d / Math.cos(lat * RAD)].map((v) => v.toFixed(2)).join(",");
  const reports = await fetchMetars(`bbox=${box}`);
  const at = { lat, lon, elevation, now };
  const found = (w, m) => ({
    ...w, station: m.icaoId,
    at: { name: m.name || null, km: typeof m.lat === "number" ? round(distanceKm(lat, lon, m.lat, m.lon)) : null, elevation: m.elev ?? null },
  });
  for (const id of ids) {
    const w = metarNow(reports.get(id), at);
    if (w) return found(w, reports.get(id));
  }
  let best = null;
  for (const m of reports.values()) {
    if (typeof m.lat !== "number" || typeof m.lon !== "number") continue;
    const km = 111.2 * Math.hypot(m.lat - lat, (m.lon - lon) * Math.cos(lat * RAD));
    if (km > 60 || (best && km >= best.km)) continue;
    const w = metarNow(m, at);
    if (w) best = { km, w: found(w, m) };
  }
  return best?.w ?? null;
}
