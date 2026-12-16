// 10 years of daily weather for a zip code, built from free NOAA data instead of Open-Meteo.
//
// scripts/build-noaa.py picks, for every zip, the up to 3 nearest NOAA airport stations (hourly
// Integrated Surface Database, ~2,000 US stations), the nearest station that reports rain, and the
// 0.25° ERA5 cell for cloud cover, and writes their daily records to public/data/noaa/ (format at
// the top of that script). This module puts them back together into an object shaped like
// Open-Meteo's `daily`, so the rest of the pipeline (rain and snow correction, buildClimate) runs
// unchanged. It does exactly what synth() in build-noaa.py does; scripts/noaa-check.mjs compares them.

export const NOAA_FIRST = 2016;
export const NOAA_LAST = 2025;
const N_DAYS = 3653; // 2016-01-01 to 2025-12-31
const MISSING = -32768;
const WIND_SCALE = 0.86; // keeps wind at the level the site showed with ERA5
const SUN_SCALE = 0.81;
const LAPSE = 0.0065; // °C per m
const DEW_LAPSE = 0.002;
const MONTH_MID = [15.5, 45, 74.5, 105, 135.5, 166, 196.5, 227.5, 258, 288.5, 319, 349.5];

// The dates and day of year of n days from a start date (ms).
function calendar(start, n) {
  const time = [];
  const doy = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const d = new Date(start + i * 86400000);
    time.push(d.toISOString().slice(0, 10));
    doy[i] = Math.round((d - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000) + 1;
  }
  return { time, doy, n };
}
const CALENDAR = calendar(Date.UTC(NOAA_FIRST, 0, 1), N_DAYS); // 2016-01-01 to 2025-12-31

// 12 monthly values -> one per day, straight lines between mid-months (wrapping round the year).
function byDay(monthly, cal = CALENDAR) {
  const xs = [...MONTH_MID.map((x) => x - 365), ...MONTH_MID, ...MONTH_MID.map((x) => x + 365)];
  const ys = [...monthly, ...monthly, ...monthly];
  const perDoy = new Float64Array(367);
  for (let d = 1; d <= 366; d++) {
    const x = d - 0.5;
    let k = 0;
    while (xs[k + 1] < x) k++;
    perDoy[d] = ys[k] + ((ys[k + 1] - ys[k]) * (x - xs[k])) / (xs[k + 1] - xs[k]);
  }
  return Float64Array.from(cal.doy, (d) => perDoy[d]);
}

const vapour = (dew) => 6.105 * Math.exp((17.27 * dew) / (237.7 + dew));

// A station file: { elevation, tmax, tmin (12 monthly means), and daily arrays in °C, km/h, mm }.
export function parseStation(buffer) {
  const v = new Int16Array(buffer);
  const head = 25;
  const block = (k) => {
    const out = new Float64Array(N_DAYS);
    for (let i = 0; i < N_DAYS; i++) {
      const x = v[head + k * N_DAYS + i];
      out[i] = x === MISSING ? NaN : x / 10;
    }
    return out;
  };
  return {
    elevation: v[0],
    tmaxMonths: Array.from(v.slice(1, 13), (x) => x / 10),
    tminMonths: Array.from(v.slice(13, 25), (x) => x / 10),
    tmax: block(0), tmin: block(1), app: block(2), dew: block(3), wind: block(4), pr: block(5),
  };
}

// Daily cloud % for one cell from a cloud tile file.
export function parseCloud(buffer, slot) {
  const v = new Uint8Array(buffer, slot * N_DAYS, N_DAYS);
  return Float64Array.from(v, (x) => (x === 255 ? NaN : x));
}

function sunshine(lat, elevation, cloud, cal = CALENDAR) {
  const phi = (lat * Math.PI) / 180;
  const rso = new Float64Array(367);
  for (let doy = 1; doy <= 366; doy++) {
    const dr = 1 + 0.033 * Math.cos((2 * Math.PI * doy) / 365);
    const d = 0.409 * Math.sin((2 * Math.PI * doy) / 365 - 1.39);
    const ws = Math.acos(Math.max(-1, Math.min(1, -Math.tan(phi) * Math.tan(d))));
    const ra = ((24 * 60) / Math.PI) * 0.082 * dr * (ws * Math.sin(phi) * Math.sin(d) + Math.cos(phi) * Math.cos(d) * Math.sin(ws));
    rso[doy] = (0.75 + 2e-5 * elevation) * ra;
  }
  return Float64Array.from(cloud, (c, i) => {
    const sun = Math.max(0.1, Math.min(1, SUN_SCALE * (1 - 0.75 * (c / 100) ** 3.4)));
    return rso[cal.doy[i]] * sun;
  });
}

const SCALE = [1, 10, 100];
const r1 = (x, digits = 1) => (x === x ? Math.round(x * SCALE[digits]) / SCALE[digits] : null);

// info: the zip's entry from public/data/noaa/zips/ (see build-noaa.py). stations: { id: parsed
// station }, cloud: the cell's daily cloud. Returns Open-Meteo-shaped `daily`. cal: the days the
// station arrays cover (2016-2025 unless given).
export function synthDaily(lat, info, stations, cloud, cal = CALENDAR) {
  const [elevation, near, rainId, , , z24] = info;
  const N_DAYS = cal.n;
  const tmax = new Float64Array(N_DAYS), tmin = new Float64Array(N_DAYS), app = new Float64Array(N_DAYS);
  const dew = new Float64Array(N_DAYS), wind = new Float64Array(N_DAYS);
  const wT = new Float64Array(N_DAYS), wN = new Float64Array(N_DAYS), wA = new Float64Array(N_DAYS);
  const wD = new Float64Array(N_DAYS), wW = new Float64Array(N_DAYS);
  for (const [id, km10] of near) {
    const st = stations[id];
    if (!st) continue; // this year's records skip stations NOAA's daily service doesn't carry
    const w = 1 / Math.max(km10 / 10, 5) ** 2;
    const lapse = (st.elevation - elevation) * LAPSE;
    const dhi = z24 ? byDay(st.tmaxMonths.map((s, m) => z24[m] / 10 - s), cal) : null;
    const dlo = z24 ? byDay(st.tminMonths.map((s, m) => z24[12 + m] / 10 - s), cal) : null;
    const dewShift = (st.elevation - elevation) * DEW_LAPSE;
    for (let i = 0; i < N_DAYS; i++) {
      const hi = dhi ? dhi[i] : lapse;
      const lo = dlo ? dlo[i] : lapse;
      let v = st.tmax[i] + hi;
      if (v === v) { tmax[i] += w * v; wT[i] += w; }
      v = st.tmin[i] + lo;
      if (v === v) { tmin[i] += w * v; wN[i] += w; }
      const sd = st.dew[i];
      const d = sd + dewShift;
      if (d === d) { dew[i] += w * d; wD[i] += w; }
      v = st.app[i] + hi + (dewShift ? 0.33 * (vapour(d) - vapour(sd)) : 0);
      if (v === v) { app[i] += w * v; wA[i] += w; }
      v = st.wind[i] * WIND_SCALE;
      if (v === v) { wind[i] += w * v; wW[i] += w; }
    }
  }
  const precip = rainId && stations[rainId] ? stations[rainId].pr : new Float64Array(N_DAYS).fill(NaN);
  const out = {
    time: cal.time,
    temperature_2m_max: new Array(N_DAYS), temperature_2m_min: new Array(N_DAYS), apparent_temperature_max: new Array(N_DAYS),
    precipitation_sum: new Array(N_DAYS), wind_speed_10m_mean: new Array(N_DAYS), dew_point_2m_mean: new Array(N_DAYS),
    relative_humidity_2m_mean: new Array(N_DAYS), cloud_cover_mean: new Array(N_DAYS), snowfall_sum: new Array(N_DAYS),
    shortwave_radiation_sum: new Array(N_DAYS),
  };
  const shortwave = sunshine(lat, elevation, cloud, cal);
  for (let i = 0; i < N_DAYS; i++) {
    const t = wT[i] > 0 ? tmax[i] / wT[i] : NaN;
    const n = wN[i] > 0 ? tmin[i] / wN[i] : NaN;
    const dw = Math.min(wD[i] > 0 ? dew[i] / wD[i] : NaN, t); // NaN if either is
    const mean = (t + n) / 2;
    const p = precip[i];
    out.temperature_2m_max[i] = r1(t);
    out.temperature_2m_min[i] = r1(n);
    out.apparent_temperature_max[i] = r1(wA[i] > 0 ? app[i] / wA[i] : NaN);
    out.precipitation_sum[i] = r1(p);
    out.wind_speed_10m_mean[i] = r1(wW[i] > 0 ? wind[i] / wW[i] : NaN);
    out.dew_point_2m_mean[i] = r1(dw);
    out.relative_humidity_2m_mean[i] = r1(Math.max(0, Math.min(100, (100 * vapour(dw)) / vapour(mean))), 0);
    out.cloud_cover_mean[i] = r1(cloud[i], 0);
    out.snowfall_sum[i] = r1(p * Math.max(0, Math.min(1, (3 - mean) / 4)) * 0.7, 2);
    out.shortwave_radiation_sum[i] = r1(shortwave[i], 2);
  }
  return out;
}

// Loads what a zip needs from the static files (getAsset(path) -> ArrayBuffer or parsed JSON, or
// null) and returns { elevation, daily, stations } or null when the zip has no data (no station
// within 150 km, or outside the cloud data: Guam, American Samoa).
export async function noaaDaily(zip, lat, getJson, getBytes) {
  const shard = await getJson(`/data/noaa/zips/${zip.slice(0, 3)}.json`);
  const info = shard?.[zip];
  if (!info) return null;
  const [elevation, near, rainId, tile, slot] = info;
  const ids = [...new Set([...near.map(([id]) => id), ...(rainId ? [rainId] : [])])];
  const [cloudBytes, ...stationBytes] = await Promise.all([
    getBytes(`/data/noaa/cloud/${tile}.bin`),
    ...ids.map((id) => getBytes(`/data/noaa/st/${id}.bin`)),
  ]);
  if (!cloudBytes || stationBytes.some((b) => !b)) return null;
  const stations = Object.fromEntries(ids.map((id, k) => [id, parseStation(stationBytes[k])]));
  return {
    elevation,
    daily: synthDaily(lat, info, stations, parseCloud(cloudBytes, slot)),
    stations: near.map(([id, km10]) => [id, km10 / 10]),
  };
}

// ---------- this year so far ----------

// NOAA's daily records (GHCN-Daily, through NCEI's data service) for this year: highs, lows, wind
// and rain at the same stations, a day or two behind. GHCN ids for US airports are USW000 + the
// station's 5-digit WBAN number (the last 5 digits of its ISD id); RQW000/VQW000 in Puerto Rico
// and the Virgin Islands.
const NCEI = "https://www.ncei.noaa.gov/access/services/data/v1";
// Puerto Rico and the US Virgin Islands have their own GHCN country codes (RQ, VQ).
const VI_WBAN = new Set(["11624", "11640"]);
export const ghcnId = (isd) => {
  if (isd.endsWith("99999")) return null;
  const wban = isd.slice(-5);
  const country = isd.startsWith("785") ? (VI_WBAN.has(wban) ? "VQ" : "RQ") : "US";
  return `${country}W000${wban}`;
};

// CSV from the data service -> { ghcnId: { date: { TMAX, TMIN, AWND, PRCP } } }
export function parseGhcn(csv) {
  const lines = csv.trim().split("\n");
  const head = lines.shift()?.replace(/"/g, "").split(",") || [];
  const col = (k) => head.indexOf(k);
  const [S, D] = [col("STATION"), col("DATE")];
  const keys = ["TMAX", "TMIN", "AWND", "PRCP"].map((k) => [k, col(k)]);
  const out = {};
  for (const line of lines) {
    const f = line.replace(/"/g, "").split(",");
    const row = ((out[f[S]] ||= {})[f[D]] = {});
    for (const [k, i] of keys) {
      const v = i >= 0 && f[i] !== "" && f[i] != null ? Number(f[i]) : NaN;
      row[k] = Number.isFinite(v) ? v : NaN;
    }
  }
  return out;
}

// NOAA's hourly airport reports (ISD, "global-hourly" in NCEI's data service) carry dew point and
// ceilometer cloud cover, which the daily records don't. CSV -> { isdId: { date: { dew, cloud } } },
// daily means in local standard time (from the station's longitude, else `lon`), like
// scripts/isd-station.py: a day needs 12+ hours with a value. Cloud cover is the most covered of
// the GD1-GD4 layers, scored the same way as the typical year's station data.
const COVER = { 0: 0, 1: 19, 2: 44, 3: 75, 4: 100, 5: 100 };
export function parseHourly(csv, lon) {
  const lines = csv.split("\n");
  const head = splitCsv(lines[0] || "");
  const col = (k) => head.indexOf(k);
  const [S, D, R, X, W] = [col("STATION"), col("DATE"), col("REPORT_TYPE"), col("LONGITUDE"), col("DEW")];
  const G = ["GD1", "GD2", "GD3", "GD4"].map(col).filter((i) => i >= 0);
  if (S < 0 || D < 0 || (W < 0 && !G.length)) return {};
  const last = Math.max(S, D, R, X, W, ...G);
  const hours = {}; // id -> date -> hour -> [dew, cloud]
  for (let n = 1; n < lines.length; n++) {
    const line = lines[n];
    if (!line) continue;
    // Skip synoptic and summary reports before splitting the line.
    if (R >= 0 && !line.includes("FM-15") && !line.includes("FM-16")) continue;
    const f = splitCsv(line, last);
    if (R >= 0) {
      const type = f[R]?.trim();
      if (type !== "FM-15" && type !== "FM-16") continue;
    }
    const x = X >= 0 ? Number(f[X]) : NaN;
    const off = Math.round((f[X] && Number.isFinite(x) ? x : lon) / 15);
    const t = Date.parse(f[D] + "Z");
    if (!Number.isFinite(t)) continue;
    const local = new Date(t + off * 3600000);
    const date = local.toISOString().slice(0, 10);
    let dew = NaN;
    if (W >= 0 && f[W]) {
      const v = Number(f[W].slice(0, 5));
      if (Number.isFinite(v) && v !== 9999) dew = v / 10;
    }
    let cloud = NaN;
    for (const i of G) {
      const c = COVER[f[i]?.[0]];
      if (c != null && !(cloud >= c)) cloud = c;
    }
    if (dew !== dew && cloud !== cloud) continue;
    const day = ((hours[f[S]] ||= {})[date] ||= {});
    const h = (day[local.getUTCHours()] ||= [NaN, NaN]);
    if (dew === dew) h[0] = dew;
    if (cloud === cloud) h[1] = cloud;
  }
  const out = {};
  for (const [id, days] of Object.entries(hours)) {
    out[id] = {};
    for (const [date, hs] of Object.entries(days)) {
      const mean = (k) => {
        let sum = 0, count = 0;
        for (const h of Object.values(hs)) if (h[k] === h[k]) { sum += h[k]; count++; }
        return count >= 12 ? sum / count : NaN;
      };
      out[id][date] = { dew: mean(0), cloud: mean(1) };
    }
  }
  return out;
}

// One CSV line's fields (quoted or bare; quoted ones may hold commas), up to field `last`.
function splitCsv(line, last = Infinity) {
  const out = [];
  let i = 0;
  while (i <= line.length && out.length <= last) {
    if (line[i] === '"') {
      const j = line.indexOf('"', i + 1);
      const end = j < 0 ? line.length : j;
      out.push(line.slice(i + 1, end));
      i = end + 2; // past the closing quote and the comma
    } else {
      const j = line.indexOf(",", i);
      const end = j < 0 ? line.length : j;
      out.push(line.slice(i, end));
      i = end + 1;
    }
  }
  return out;
}

const DAY0_2025 = 3288; // 2025-01-01 in the 2016-2025 daily files

// This year from Jan 1 through `through` (an ISO date) at a zip, Open-Meteo-shaped like
// noaaDaily. Dew point and cloud cover come from the same stations' hourly reports (parseHourly).
// Airport ceilometers only see clouds below about 12,000 ft, while the typical year uses ERA5's
// total cloud, so this year's cloud is shifted by the gap between the two over 2025 at this zip
// (public/data/noaa/c25/<station>.bin, from scripts/isd-cloud-2025.py, against the zip's ERA5 cell).
// Where the hourly reports are missing or NOAA's hourly service fails, those come from the zip's
// typical year for the date (typical: its days.dew, days.cloud, days.hi, days.feels, days.wind;
// feels like is this year's high plus the typical feels-like gap). About 4 in 10 airports don't
// send daily average wind (AWND) to NOAA's daily records this year (Seattle area, Anchorage), so
// a day with no wind at any nearby station takes the typical wind for the date; without it no day
// could be scored and the whole overlay came back empty. windFilled counts those days. Returns
// { elevation, daily, measured, windFilled } or null when the zip has no stations; throws when
// NOAA's service fails.
export async function recentDaily(zip, lat, year, through, typical, getJson, getBytes, dayIndex, lon = -95) {
  const shard = await getJson(`/data/noaa/zips/${zip.slice(0, 3)}.json`);
  const info = shard?.[zip];
  if (!info) return null;
  const [elevation, near, rainId, tile, slot] = info;
  const ids = [...new Set([...near.map(([id]) => id), ...(rainId ? [rainId] : [])])];
  const wanted = ids.filter(ghcnId);
  if (!wanted.length) return null;
  const q = new URLSearchParams({
    dataset: "daily-summaries", stations: wanted.map(ghcnId).join(","), startDate: `${year}-01-01`, endDate: through,
    dataTypes: "TMAX,TMIN,AWND,PRCP", format: "csv", units: "metric",
  });
  // Hourly reports only from the nearest station: a year of them is a few MB per station, and the
  // Worker has little CPU time to parse them.
  const hourlyNear = near.slice(0, 1);
  const nearIds = hourlyNear.map(([id]) => id);
  const hq = new URLSearchParams({
    dataset: "global-hourly", stations: nearIds.join(","), startDate: `${year}-01-01`, endDate: `${through}T23:59:59`,
    dataTypes: "DEW,GD1,GD2,GD3,GD4", format: "csv",
  });
  const headers = { "User-Agent": "Fairweather (https://fairweather.megaden.cc)" };
  let hourlyNote = "";
  const [res, hourly, cloudBytes, c25, ...bins] = await Promise.all([
    fetch(`${NCEI}?${q}`, { headers }),
    // Optional: without it this year's dew point and cloud lines are left out.
    fetch(`${NCEI}?${hq}`, { headers })
      .then(async (r) => {
        const text = await r.text();
        const parsed = r.ok ? parseHourly(text, lon) : {};
        const days = Object.values(parsed).reduce((n, d) => n + Object.keys(d).length, 0);
        hourlyNote = `${r.status}, ${text.length} bytes, ${days} station-days` + (days ? "" : `: ${text.slice(0, 160).replace(/\s+/g, " ")}`);
        return parsed;
      })
      .catch((err) => {
        hourlyNote = `failed: ${err.message}`;
        return {};
      }),
    tile != null ? getBytes(`/data/noaa/cloud/${tile}.bin`).catch(() => null) : null,
    Promise.all(nearIds.map((id) => getBytes(`/data/noaa/c25/${id}.bin`).catch(() => null))),
    ...wanted.map((id) => getBytes(`/data/noaa/st/${id}.bin`)),
  ]);
  if (!res.ok) throw new Error(`NCEI ${res.status}`);
  const records = parseGhcn(await res.text());
  const start = Date.UTC(year, 0, 1);
  const cal = calendar(start, Math.round((Date.parse(through) - start) / 86400000) + 1);
  const n = cal.n;
  const nan = () => new Float64Array(n).fill(NaN);
  const stations = {};
  wanted.forEach((id, k) => {
    if (!bins[k]) return;
    const full = parseStation(bins[k]);
    const rec = records[ghcnId(id)] || {};
    const hrs = hourly[id] || {};
    const st = { elevation: full.elevation, tmaxMonths: full.tmaxMonths, tminMonths: full.tminMonths, tmax: nan(), tmin: nan(), app: nan(), dew: nan(), wind: nan(), pr: nan() };
    cal.time.forEach((date, i) => {
      if (hrs[date]) st.dew[i] = hrs[date].dew;
      const r = rec[date];
      if (!r) return;
      st.tmax[i] = r.TMAX;
      st.tmin[i] = r.TMIN;
      st.wind[i] = r.AWND * 3.6;
      st.pr[i] = r.PRCP;
    });
    stations[id] = st;
  });
  const idx = cal.time.map((d) => dayIndex(d));
  const measuredCloud = airportCloud(hourlyNear, hourly, cal, c25, cloudBytes, slot);
  const cloud = Float64Array.from(idx, (i, t) => (measuredCloud[t] === measuredCloud[t] ? measuredCloud[t] : i >= 0 ? typical.cloud[i] : NaN));
  const daily = synthDaily(lat, info, stations, cloud, cal);
  let measured = 0;
  let windFilled = 0;
  let dewMeasured = 0;
  const cloudMeasured = idx.filter((i, t) => i >= 0 && measuredCloud[t] === measuredCloud[t] && daily.temperature_2m_max[t] != null).length;
  cal.time.forEach((date, t) => {
    const i = idx[t];
    const hi = daily.temperature_2m_max[t];
    if (hi == null || i < 0) return;
    measured++;
    if (daily.wind_speed_10m_mean[t] == null && typical.wind?.[i] != null) {
      daily.wind_speed_10m_mean[t] = r1(typical.wind[i]);
      windFilled++;
    }
    const measuredDew = daily.dew_point_2m_mean[t];
    if (measuredDew != null) dewMeasured++;
    const dew = Math.min(measuredDew ?? typical.dew[i], hi);
    const mean = (hi + (daily.temperature_2m_min[t] ?? hi)) / 2;
    daily.dew_point_2m_mean[t] = r1(dew);
    daily.apparent_temperature_max[t] = r1(hi + typical.feels[i] - typical.hi[i]);
    daily.relative_humidity_2m_mean[t] = r1(Math.max(0, Math.min(100, (100 * vapour(dew)) / vapour(mean))), 0);
  });
  return { elevation, daily, measured, windFilled, dewMeasured, cloudMeasured, hourlyNote };
}

// This year's daily cloud cover at a zip from the given airports' hourly reports (weighted like
// temperature), shifted onto ERA5's scale: the shift is the average gap, over the 2025 days both
// have, between the zip's ERA5 cell (its cloud tile) and the same airports' 2025 ceilometer cloud
// (c25: one 365-byte file per station, 255 = none). NaN where there's no reading, or no 2025
// overlap to shift by (then the typical year's cloud is used).
function airportCloud(near, hourly, cal, c25, cloudBytes, slot) {
  const out = new Float64Array(cal.n).fill(NaN);
  if (!cloudBytes || slot == null) return out;
  const era = new Uint8Array(cloudBytes, slot * N_DAYS, N_DAYS);
  const ws = near.map(([, km10]) => 1 / Math.max(km10 / 10, 5) ** 2);
  const blend = (get) => {
    let sum = 0, w = 0;
    near.forEach((_, k) => {
      const v = get(k);
      if (v === v && v != null) { sum += ws[k] * v; w += ws[k]; }
    });
    return w > 0 ? sum / w : NaN;
  };
  let gap = 0, n = 0;
  for (let d = 0; d < 365; d++) {
    const e = era[DAY0_2025 + d];
    if (e === 255) continue;
    const a = blend((k) => (c25[k] && new Uint8Array(c25[k])[d] !== 255 ? new Uint8Array(c25[k])[d] : NaN));
    if (a === a) { gap += e - a; n++; }
  }
  if (n < 60) return out;
  gap /= n;
  cal.time.forEach((date, t) => {
    const a = blend((k) => hourly[near[k][0]]?.[date]?.cloud);
    if (a === a) out[t] = Math.max(0, Math.min(100, a + gap));
  });
  return out;
}
