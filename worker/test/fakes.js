// Fake outside services for the Worker tests: the National Weather Service, NOAA's daily records
// (NCEI), aviationweather.gov's METAR API and AirNow. Not a test file itself.

// A forecast grid starting at today's 00:00 UTC: hourly temperatures from 4 °C to 15 °C, 20%
// cloud, rain likely (60%) on the third day.
export function fakeGrid(now = Date.now()) {
  const t0 = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const iso = (h) => new Date(t0 + h * 3600000).toISOString().replace(".000Z", "+00:00");
  const hourly = (f) => ({ values: Array.from({ length: 192 }, (_, h) => ({ validTime: `${iso(h)}/PT1H`, value: f(h) })) });
  return {
    properties: {
      validTimes: `${iso(0)}/P8D`,
      temperature: hourly((h) => 4 + 11 * Math.max(0, Math.sin(((h % 24) - 14) * Math.PI / 12 + Math.PI / 2))),
      dewpoint: hourly(() => 2),
      apparentTemperature: hourly((h) => 3 + 11 * Math.max(0, Math.sin(((h % 24) - 14) * Math.PI / 12 + Math.PI / 2))),
      skyCover: hourly(() => 20),
      windSpeed: hourly(() => 10),
      windGust: hourly(() => 20),
      windDirection: hourly(() => 180),
      relativeHumidity: hourly(() => 70),
      probabilityOfPrecipitation: { values: [{ validTime: `${iso(0)}/P2D`, value: 5 }, { validTime: `${iso(48)}/P1D`, value: 60 }, { validTime: `${iso(72)}/P5D`, value: 0 }] },
      quantitativePrecipitation: { values: [{ validTime: `${iso(48)}/PT6H`, value: 6 }] },
      snowfallAmount: { values: [{ validTime: `${iso(0)}/P8D`, value: 0 }] },
      weather: { values: [{ validTime: `${iso(0)}/P2D`, value: [{ coverage: null, weather: null, intensity: null }] }, { validTime: `${iso(48)}/P1D`, value: [{ coverage: "likely", weather: "rain", intensity: "light" }] }] },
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

// NOAA hourly airport reports (global-hourly CSV) for the stations and dates asked: dew point 6 °C,
// broken cloud (GD1 3 = 75%) every hour.
function fakeHourly(url) {
  const u = new URL(url);
  const rows = ['"STATION","DATE","REPORT_TYPE","LONGITUDE","DEW","GD1"'];
  const end = Date.parse(u.searchParams.get("endDate").slice(0, 10));
  for (const id of u.searchParams.get("stations").split(",")) {
    for (let t = Date.parse(u.searchParams.get("startDate")); t <= end; t += 3600000) {
      rows.push(`"${id}","${new Date(t).toISOString().slice(0, 19)}","FM-15","-95.0","+0060,1","3,99,1,+01200,1,9"`);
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
  if (u.hostname === "www.ncei.noaa.gov") return json200(u.searchParams.get("dataset") === "global-hourly" ? fakeHourly(url) : fakeGhcn(url));
  if (u.hostname === "aviationweather.gov") return json200(fakeMetars(url));
  return new Response("unexpected " + url, { status: 500 });
}

// METAR reports for the ids asked (aviationweather.gov JSON). KJRB (New York's first station)
// reports no temperature, like the real heliport, so the city falls back to its second.
export function fakeMetars(url) {
  const ids = new URL(url).searchParams.get("ids").split(",");
  const now = Math.floor(Date.now() / 1000);
  return ids.map((id, i) => ({
    icaoId: id, obsTime: now - 600, temp: id === "KJRB" ? null : (i % 30) - 5, dewp: -8, wspd: 10, wxString: id === "KSEA" ? "-RA BR" : undefined,
    cover: "BKN", clouds: [{ cover: "FEW", base: 2000 }, { cover: "BKN", base: 8000 }],
  }));
}
