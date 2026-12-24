// Where a zip's numbers come from, in enough detail to check them: which stations, how far away and how much
// higher or lower they are, how much each counts, and what was corrected. public/sources.js shows it at the
// bottom of the Typical year and Live views. The numbers here follow worker/noaa.js synthDaily (typical year)
// and worker/nws.js (live); change them together. Metric, like the rest of the API.

import { snowStations } from "./climate.js";
import { parseUv, windFactor } from "./noaa.js";

export const SOURCES_VERSION = 3; // bump when what yearSources answers changes, to refresh cached answers (with CLIMATE_VERSION in public/score.js)

const N_DAYS = 3653;
const MISSING = -32768;
const round = (v, digits = 0) => Math.round(v * 10 ** digits) / 10 ** digits;
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

// A year's rain (mm) as the station measured it, from its daily file.
function rainPerYear(file) {
  const days = new Int16Array(file, (25 + 5 * N_DAYS) * 2, N_DAYS);
  let sum = 0, n = 0;
  for (const v of days) if (v !== MISSING) { sum += v / 10; n++; }
  return n ? (sum / n) * 365.25 : null;
}

// Returns { elevation, grid, stations: [{ name, id, km, elevation, share, hi, lo, dew, wind }], rain, snow, gust, satellite }, or
// null for a zip without data. share: % of the blend on a day all of them report. hi, lo: the average shift made
// to that station's highs and lows (°C); wind: the change made to its wind, in %; grid: whether that's to NOAA's climate grid or by height alone. satellite: whether clouds and UV
// come from satellites (scripts/build-sun.py) or, in northern Alaska, from ERA5.
export async function yearSources({ zip, lat, lon, cell, normals }, getJson, getBytes) {
  const [shard, names, snow] = await Promise.all([
    getJson(`/data/noaa/zips/${zip.slice(0, 3)}.json`), getJson("/data/noaa/stations.json"), getJson("/data/noaa/snow-stations.json"),
  ]);
  const info = shard?.[zip];
  if (!info || !names) return null;
  const [elevation, near, rainId, tile, slot, z24] = info;
  const label = (id) => ({ name: names[id]?.[0] || "NOAA station", state: names[id]?.[1] || null, id: names[id]?.[5] || null });
  const [rainFile, ...files] = await Promise.all([rainId, ...near.map(([id]) => id)].map((id) => (id ? getBytes(`/data/noaa/st/${id}.bin`) : null)));
  const weights = near.map(([, km10]) => 1 / Math.max(km10 / 10, 5) ** 2);
  const total = weights.reduce((a, b) => a + b, 0);
  const stations = near.flatMap(([id, km10, local], k) => {
    if (!files[k]) return [];
    const head = new Int16Array(files[k], 0, 25);
    const height = head[0] - elevation;
    const shift = (from) => (z24 ? mean(Array.from({ length: 12 }, (_, m) => z24[from + m] - head[1 + from + m])) / 10 : height * 0.0065);
    return [{ ...label(id), km: km10 / 10, elevation: head[0], share: round((100 * weights[k]) / total), hi: round(shift(0), 1), lo: round(shift(12), 1), dew: round(height * 0.002, 1), wind: round(100 * windFactor(local) - 100) }];
  });
  const uv = await getBytes(`/data/noaa/uv/${tile}.bin`);
  const at = names[rainId];
  const deg = Math.PI / 180;
  const snowNear = snowStations(snow, lat, lon, elevation);
  return {
    elevation,
    grid: Boolean(z24),
    localWind: near.every((s) => s[2] != null),
    stations,
    rain: {
      ...(rainFile && at ? { ...label(rainId), km: round(111.2 * Math.hypot(at[2] - lat, (at[3] - lon) * Math.cos(lat * deg)), 1), elevation: at[4], measured: round(rainPerYear(rainFile)) } : {}),
      normal: normals ? round(normals.reduce((a, b) => a + b, 0)) : null,
    },
    satellite: Boolean(uv && parseUv(uv, slot)),
    snow: snowNear && snowNear.map(([km, , height]) => ({ km: round(km, 1), elevation: height })),
    gust: cell.gustStation ? { ...label(cell.gustStation[0]), km: round(cell.gustStation[1], 1), elevation: names[cell.gustStation[0]]?.[4] ?? null } : null,
  };
}

// NOAA's short airport name ("Seattle/Boeing Fld, WA, US") in full words.
const WORDS = {
  Fld: "Field", Intl: "International", Muni: "Municipal", Rgnl: "Regional", Arpt: "Airport", Apt: "Airport", Co: "County", Cnty: "County",
  Mem: "Memorial", Natl: "National", Ntl: "National", Exec: "Executive", Metro: "Metropolitan", AFB: "Air Force Base", AAF: "Army Airfield", NAS: "Naval Air Station",
};
export const tidyName = (name) => name.split(",")[0].replace(/[A-Za-z]+/g, (w) => WORDS[w] || w);

// The live answer's source (worker/nws.js buildLive) with readable names and the zip's own elevation.
export async function liveSource(source, elevation, getJson) {
  const { station, forecast } = source;
  let named = station;
  if (station) {
    const known = Object.values((await getJson("/data/noaa/stations.json").catch(() => null)) || {}).find((s) => s[5] === station.id);
    named = { ...station, name: known?.[0] || (station.name ? tidyName(station.name) : null) };
  }
  return { elevation, station: named, forecast: { ...forecast, officeName: OFFICES[forecast.office] || null } };
}

// National Weather Service forecast offices (api.weather.gov/offices/<id>).
const OFFICES = {
  ABQ: "Albuquerque, NM", ABR: "Aberdeen, SD", AFC: "Anchorage, AK", AER: "Anchorage, AK", ALU: "Anchorage, AK", AFG: "Fairbanks, AK", AJK: "Juneau, AK",
  AKQ: "Wakefield, VA", ALY: "Albany, NY", AMA: "Amarillo, TX", APX: "Gaylord, MI", ARX: "La Crosse, WI",
  BGM: "Binghamton, NY", BIS: "Bismarck, ND", BMX: "Birmingham, AL", BOI: "Boise, ID", BOU: "Denver/Boulder, CO",
  BOX: "Boston/Norton, MA", BRO: "Brownsville/Rio Grande Valley, TX", BTV: "Burlington, VT", BUF: "Buffalo, NY", BYZ: "Billings, MT",
  CAE: "Columbia, SC", CAR: "Caribou, ME", CHS: "Charleston, SC", CLE: "Cleveland, OH", CRP: "Corpus Christi, TX",
  CTP: "State College, PA", CYS: "Cheyenne, WY", DDC: "Dodge City, KS", DLH: "Duluth, MN", DMX: "Des Moines, IA",
  DTX: "Detroit/Pontiac, MI", DVN: "Quad Cities, IA/IL", EAX: "Kansas City/Pleasant Hill, MO", EKA: "Eureka, CA", EPZ: "El Paso, TX",
  EWX: "Austin/San Antonio, TX", FFC: "Atlanta/Peachtree City, GA", FGF: "Grand Forks, ND", FGZ: "Flagstaff, AZ", FSD: "Sioux Falls, SD",
  FWD: "Fort Worth/Dallas, TX", GGW: "Glasgow, MT", GID: "Hastings, NE", GJT: "Grand Junction, CO", GLD: "Goodland, KS",
  GRB: "Green Bay, WI", GRR: "Grand Rapids, MI", GSP: "Greenville-Spartanburg, SC", GUM: "Tiyan, GU", GYX: "Gray/Portland, ME",
  HFO: "Honolulu, HI", HGX: "Houston/Galveston, TX", HNX: "San Joaquin Valley, CA", HUN: "Huntsville, AL", ICT: "Wichita, KS",
  ILM: "Wilmington, NC", ILN: "Wilmington, OH", ILX: "Lincoln, IL", IND: "Indianapolis, IN", IWX: "Northern Indiana",
  JAN: "Jackson, MS", JAX: "Jacksonville, FL", JKL: "Jackson, KY", KEY: "Key West, FL", LBF: "North Platte, NE",
  LCH: "Lake Charles, LA", LIX: "New Orleans/Baton Rouge, LA", LKN: "Elko, NV", LMK: "Louisville, KY", LOT: "Chicago, IL",
  LOX: "Los Angeles, CA", LSX: "St. Louis, MO", LUB: "Lubbock, TX", LWX: "Baltimore/Washington", LZK: "Little Rock, AR",
  MAF: "Midland/Odessa, TX", MEG: "Memphis, TN", MFL: "Miami, FL", MFR: "Medford, OR", MHX: "Newport/Morehead City, NC",
  MKX: "Milwaukee/Sullivan, WI", MLB: "Melbourne, FL", MOB: "Mobile/Pensacola", MPX: "Twin Cities, MN", MQT: "Marquette, MI",
  MRX: "Morristown, TN", MSO: "Missoula, MT", MTR: "San Francisco Bay Area, CA", OAX: "Omaha/Valley, NE", OHX: "Nashville, TN",
  OKX: "New York, NY", OTX: "Spokane, WA", OUN: "Norman, OK", PAH: "Paducah, KY", PBZ: "Pittsburgh, PA",
  PDT: "Pendleton, OR", PHI: "Philadelphia/Mount Holly", PIH: "Pocatello, ID", PPG: "Pago Pago, AS", PQR: "Portland, OR",
  PSR: "Phoenix, AZ", PUB: "Pueblo, CO", RAH: "Raleigh, NC", REV: "Reno, NV", RIW: "Riverton, WY",
  RLX: "Charleston, WV", RNK: "Blacksburg, VA", SEW: "Seattle/Tacoma, WA", SGF: "Springfield, MO", SGX: "San Diego, CA",
  SHV: "Shreveport, LA", SJT: "San Angelo, TX", SJU: "San Juan, PR", SLC: "Salt Lake City, UT", STO: "Sacramento, CA",
  TAE: "Tallahassee, FL", TBW: "Tampa Bay Area, FL", TFX: "Great Falls, MT", TOP: "Topeka, KS", TSA: "Tulsa, OK",
  TWC: "Tucson, AZ", UNR: "Rapid City, SD", VEF: "Las Vegas, NV",
};
