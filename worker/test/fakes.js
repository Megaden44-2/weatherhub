// Fake outside services for the Worker tests: the National Weather Service, NOAA's daily records
// (NCEI), aviationweather.gov's METAR API and AirNow. Not a test file itself.
import { DatabaseSync } from "node:sqlite";

// A forecast grid starting at today's 00:00 UTC: hourly temperatures from 4 °C to 15 °C, 20%
// cloud, rain likely (60%) on the third day.
// Reaches back a day, so a US city's today is whole at any hour the tests run.
export function fakeGrid(now = Date.now()) {
  const t0 = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const iso = (h) => new Date(t0 + h * 3600000).toISOString().replace(".000Z", "+00:00");
  const hourly = (f) => ({ values: Array.from({ length: 216 }, (_, i) => ({ validTime: `${iso(i - 24)}/PT1H`, value: f(i) })) });
  return {
    geometry: { type: "Polygon", coordinates: [[[-122.3017, 47.5996], [-122.3079, 47.6202], [-122.3383, 47.616], [-122.3321, 47.5954], [-122.3017, 47.5996]]] },
    properties: {
      updateTime: iso(-1), elevation: { unitCode: "wmoUnit:m", value: 73.152 }, forecastOffice: "https://api.weather.gov/offices/SEW", gridId: "SEW", gridX: 125, gridY: 68,
      validTimes: `${iso(-24)}/P9D`,
      temperature: hourly((h) => 4 + 11 * Math.max(0, Math.sin(((h % 24) - 14) * Math.PI / 12 + Math.PI / 2))),
      dewpoint: hourly(() => 2),
      apparentTemperature: hourly((h) => 3 + 11 * Math.max(0, Math.sin(((h % 24) - 14) * Math.PI / 12 + Math.PI / 2))),
      skyCover: hourly(() => 20),
      windSpeed: hourly(() => 10),
      windGust: hourly(() => 20),
      windDirection: hourly(() => 180),
      relativeHumidity: hourly(() => 70),
      probabilityOfPrecipitation: { values: [{ validTime: `${iso(-24)}/P3D`, value: 5 }, { validTime: `${iso(48)}/P1D`, value: 60 }, { validTime: `${iso(72)}/P5D`, value: 0 }] },
      quantitativePrecipitation: { values: [{ validTime: `${iso(48)}/PT6H`, value: 6 }] },
      snowfallAmount: { values: [{ validTime: `${iso(-24)}/P9D`, value: 0 }] },
      weather: { values: [{ validTime: `${iso(-24)}/P3D`, value: [{ coverage: null, weather: null, intensity: null }] }, { validTime: `${iso(48)}/P1D`, value: [{ coverage: "likely", weather: "rain", intensity: "light" }] }] },
    },
  };
}

export const json200 = (body) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });

// NOAA daily records (GHCN-Daily CSV) for the stations and dates asked: 18 °C / 8 °C, 3 m/s, 5 mm.
function fakeGhcn(url) {
  const u = new URL(url);
  const rows = ['"STATION","DATE","AWND","PRCP","TMAX","TMIN"'];
  for (const id of u.searchParams.get("stations").split(",")) {
    for (let t = Date.parse(u.searchParams.get("startDate")); t <= Date.parse(u.searchParams.get("endDate")); t += 86400000) {
      rows.push(`"${id}","${new Date(t).toISOString().slice(0, 10)}","3.0","5.0","18.0","8.0"`);
    }
  }
  return rows.join("\n") + "\n";
}

export function fakeOutside(url) {
  const u = new URL(String(url));
  if (u.hostname === "api.weather.gov") {
    if (u.pathname.startsWith("/points/")) {
      return json200({ properties: { forecastGridData: "https://api.weather.gov/gridpoints/SEW/125,68", timeZone: "America/Los_Angeles", observationStations: "https://api.weather.gov/gridpoints/SEW/125,68/stations" } });
    }
    if (u.pathname.endsWith("/stations")) return json200({ features: [{ properties: { stationIdentifier: "KBFI" } }] });
    if (u.pathname.startsWith("/gridpoints/")) return json200(fakeGrid());
    if (u.pathname.endsWith("/observations/latest")) {
      return json200({ properties: {
        timestamp: new Date(Date.now() - 20 * 60000).toISOString(),
        temperature: { value: 7.2 }, dewpoint: { value: 5 }, windSpeed: { value: 9 }, windGust: { value: null }, windDirection: { value: 200 },
        relativeHumidity: { value: 86 }, precipitationLastHour: { value: 0.5 }, presentWeather: [{ rawString: "-RA" }], cloudLayers: [{ amount: "OVC" }],
      } });
    }
  }
  if (u.hostname === "www.ncei.noaa.gov") return json200(fakeGhcn(url));
  if (u.hostname === "aviationweather.gov") return json200(fakeMetars(url));
  if (u.hostname === "api.tidesandcurrents.noaa.gov") return json200(fakeTides(u.searchParams));
  return new Response("unexpected " + url, { status: 500 });
}

// NOAA's predicted tides, high at midnight and noon and low at 6, for the days asked.
function fakeTides(q) {
  const day = (k) => Date.parse(q.get(k).replace(/(....)(..)(..)/, "$1-$2-$3"));
  const hilo = q.get("interval") === "hilo", step = hilo ? 6 * 60 : Number(q.get("interval"));
  const predictions = [];
  for (let t = day("begin_date"); t < day("end_date") + 86400000; t += step * 60000) {
    const angle = ((t / 3600000) % 12) / 12 * 2 * Math.PI;
    predictions.push({ t: new Date(t).toISOString().slice(0, 16).replace("T", " "), v: (1 + Math.cos(angle)).toFixed(3), ...(hilo && { type: Math.cos(angle) > 0 ? "H" : "L" }) });
  }
  return { predictions };
}

// METAR reports for the ids asked (aviationweather.gov JSON). KJRB (New York's first station)
// reports no temperature, like the real heliport, so the city falls back to its second.
// A bbox query (a zip's live view) gets two airports near the box's middle: the nearer one with a
// light-rain report, the other a little warmer.
export function fakeMetars(url) {
  const q = new URL(url).searchParams;
  const now = Math.floor(Date.now() / 1000);
  if (q.get("bbox")) {
    const [lat0, lon0, lat1, lon1] = q.get("bbox").split(",").map(Number);
    const lat = (lat0 + lat1) / 2, lon = (lon0 + lon1) / 2;
    return [
      { icaoId: "KFAR", lat: lat + 0.3, lon, obsTime: now - 300, temp: 9, dewp: 4, wspd: 3, clouds: [{ cover: "SCT" }] },
      // Chicago's airports (live-map city), at a farther distance than the box's own nearest.
      { ...cityReport("KMDW", now), lat: lat + 0.2, lon },
      { ...cityReport("KORD", now), lat: lat + 0.25, lon },
      { icaoId: "KNEAR", name: "Nearby/Test Fld, WA, US", elev: 7, lat: lat + 0.05, lon, obsTime: now - 1200, temp: 7.2, dewp: 5, wspd: 9 / 1.852, wdir: 200, wxString: "-RA", precip: 0.02, cover: "OVC", clouds: [{ cover: "OVC", base: 1500 }] },
    ];
  }
  return q.get("ids").split(",").map((id) => cityReport(id, now));
}

// The live map's fake report for an airport: the same for the same id (and minute), whoever asks.
function cityReport(id, now) {
  const n = [...id].reduce((a, c) => a + c.charCodeAt(0), 0);
  return {
    icaoId: id, obsTime: now - 600, temp: id === "KJRB" ? null : (n % 30) - 5, dewp: -8, wspd: 10, wxString: id === "KSEA" ? "-RA BR" : undefined,
    cover: "BKN", clouds: [{ cover: "FEW", base: 2000 }, { cover: "BKN", base: 8000 }],
  };
}

// Cloudflare D1, on node:sqlite in memory.
export function fakeD1() {
  const sql = new DatabaseSync(":memory:");
  const stmt = (q, args = []) => ({
    q,
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    run: async () => (sql.prepare(q).run(...args), { success: true }),
    all: async () => ({ results: sql.prepare(q).all(...args) }),
  });
  return {
    sql,
    prepare: (q) => stmt(q),
    batch: async (list) => Promise.all(list.map((s) => (/^\s*SELECT/i.test(s.q) ? s.all() : s.run().then(() => ({ results: [] }))))),
  };
}
