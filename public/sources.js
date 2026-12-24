// "Where these numbers come from", at the bottom of the Historical, Live and Forecast views: the stations used, how far
// away and how much higher or lower they are, and what was corrected. One line until it's opened. The facts come
// from worker/sources.js: /api/climate's `sources` (typical year) and /api/now's `source` (live).

const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.5C5 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>';
let open = false; // stays as the visitor left it while the page redraws or switches views

function words(us) {
  const n = (v) => Math.round(v).toLocaleString("en-US");
  const w = {
    dist: (km) => { const v = us ? km / 1.609344 : km; return `${v < 10 ? v.toFixed(1) : n(v)} ${us ? "mi" : "km"}`; },
    height: (m) => `${n(us ? m * 3.28084 : m)} ${us ? "ft" : "m"}`,
    // How a station's height compares with the zip's: "181 ft lower than here".
    than(m, here) {
      const d = m - here;
      return Math.abs(us ? d * 3.28084 : d) < 20 ? "about the same height as here" : `${w.height(Math.abs(d))} ${d > 0 ? "higher" : "lower"} than here`;
    },
    shift(c) { const v = us ? c * 1.8 : c; return Math.abs(v) < 0.05 ? "no change" : `${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}°`; },
    speed(kmh) { const v = Math.round(us ? kmh / 1.609344 : kmh); return v ? `${v > 0 ? "+" : "−"}${Math.abs(v)} ${us ? "mph" : "km/h"}` : "no change"; },
    rain: (mm) => (us ? `${(mm / 25.4).toFixed(1)}″` : `${n(mm)} mm`),
  };
  return w;
}

const NSRDB = "from the US Department of Energy's National Solar Radiation Database";
const percent = (v) => (v ? `${v > 0 ? "+" : "−"}${Math.abs(v)}%` : "no change");
const list = (xs) => (xs.length < 3 ? xs.join(" and ") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const row = (title, side, lines) => `<li><p><b>${title}</b>${side ? `<span>${side}</span>` : ""}</p>${lines.filter(Boolean).map((l) => `<p>${l}</p>`).join("")}</li>`;
const part = (title, rows, note) => `<section><h3>${title}</h3>${rows.length ? `<ul>${rows.join("")}</ul>` : ""}${note ? `<p>${note}</p>` : ""}</section>`;

function card(line, parts) {
  return `<details class="card sources"${open ? " open" : ""}>
    <summary><span class="label">${ICON}Where these numbers come from</span><span class="src-line">${line}</span></summary>
    <div class="src-parts">${parts.join("")}</div>
    <p class="src-more"><a href="/about-data">More about the data and the score</a></p>
  </details>`;
}
globalThis.document?.addEventListener("toggle", (e) => { if (e.target.matches?.("details.sources") && e.target.isConnected) open = e.target.open; }, true);

// c: /api/climate's answer. Empty when it has no sources (they couldn't be read).
export function yearSourcesHtml(c, { us, esc }) {
  const s = c.sources;
  if (!s?.stations?.length) return "";
  const w = words(us), here = s.elevation;
  const name = (x) => `${esc(x.name)}${x.id ? ` (${esc(x.id)})` : ""}`;
  const years = `${c.years[0]} to ${c.years[1]}`;
  const parts = [];

  parts.push(part("Temperature, humidity and wind", s.stations.map((x) => row(name(x), s.stations.length > 1 ? `${x.share}% of the blend` : "", [
    `${w.dist(x.km)} away · at ${w.height(x.elevation)}, ${w.than(x.elevation, here)}`,
    `Corrected to this zip: highs ${w.shift(x.hi)}, lows ${w.shift(x.lo)}, dew point ${w.shift(x.dew)}, wind ${percent(x.wind)}`,
  ])), `Hourly airport readings, ${years}. ${s.stations.length > 1 ? "Closer stations count more, and the others fill in when one is missing a day. " : ""}` +
    `${s.grid
      ? `Highs and lows are shifted month by month to match NOAA's climate map at this zip (a ${us ? "3-mile" : "5 km"} grid that accounts for hills and coasts); the figures above are the average over the year.`
      : `Highs and lows are shifted for height, ${us ? "3.6° per 1,000 ft" : "6.5° per 1,000 m"}, since NOAA's climate map doesn't cover this area.`} ` +
    `Dew point is shifted ${us ? "1.1° per 1,000 ft" : "2° per 1,000 m"} of height. ${s.localWind
      ? `Wind is adjusted from each airport to where people in this zip live, using NOAA's 2-mile weather model (HRRR), then lowered 14%, since airports are more open than the places around them.`
      : "Wind is lowered 14%, since airport readings run windier than the area around them."}`));

  const r = s.rain;
  const rain = r.name ? [row(name(r), "", [
    `${w.dist(r.km)} away · at ${w.height(r.elevation)}, ${w.than(r.elevation, here)}`,
    r.normal != null && `Its hourly reports add up to ${w.rain(r.measured)} a year, scaled to this zip's normal of ${w.rain(r.normal)}`,
  ])] : [];
  const snow = s.snow?.length ? ` Snow is matched to ${s.snow.length === 1 ? "the NOAA snow station" : `the ${s.snow.length} NOAA snow stations`} nearest in distance and height: ${list(s.snow.map((x) => `${w.dist(x.km)} away at ${w.height(x.elevation)}`))}.` : "";
  parts.push(part("Rain and snow", rain, `${r.name ? "Which days were wet comes from this station" : "No station nearby measures rain every hour, so days are spread to match the normals"}${r.normal != null ? "; monthly totals are matched to NOAA's 1991 to 2020 normals for this zip" : ""}.${snow}`));

  if (s.gust) {
    parts.push(part("Wind gusts", [row(name(s.gust), "", [`${w.dist(s.gust.km)} away${s.gust.elevation == null ? "" : ` · at ${w.height(s.gust.elevation)}, ${w.than(s.gust.elevation, here)}`}`])], "The nearest airport that records each day's peak gust. Shown as measured."));
  }
  const a = c.air;
  if (a) {
    parts.push(part("Air quality", [], `EPA monitors: ${a.stations === 1 ? `one in ${esc(a.county)}, ${w.dist(a.km)} away` : `the ${a.stations} nearest, from ${w.dist(a.km)} (${esc(a.county)}) to ${w.dist(a.farKm)} away. Closer ones count more`}.`));
  }
  parts.push(part("Clouds, UV and pollen", [], (s.satellite
    ? `Daytime clouds and UV are from weather satellites, every 30 minutes within about ${us ? "5 miles" : "8 km"} of here, ${years} (${NSRDB}). Airport sensors miss clouds above ${us ? "12,000 ft" : "3,700 m"}. UV also counts the sun's height, the season's usual ozone and this zip's height.`
    : `Clouds are from ERA5, a worldwide weather reanalysis, for the ${us ? "17-mile" : "28 km"} square around this zip, since the satellite record we use stops south of here (contains modified Copernicus Climate Change Service information). UV is worked out from the sun's height, those clouds and this zip's height.`) +
    " Pollen is estimated from the weather above."));
  const [first, ...rest] = s.stations;
  return card(`${esc(first.name)}, ${w.dist(first.km)} away${rest.length ? `, and ${rest.length} more station${rest.length > 1 ? "s" : ""}` : ""}, corrected to this zip at ${w.height(here)}`, parts);
}

// live: /api/now's answer. forecast: for the Forecast view. clock(iso) -> "4:53 PM". normals: the typical year's sources, or null.
export function liveSourcesHtml(live, { us, esc, clock, normals, forecast = false }) {
  const s = live.source;
  if (!s) return "";
  const w = words(us), here = s.elevation, st = s.station, f = s.forecast;
  const parts = [];
  const stName = st && `${esc(st.name || "Weather station")}${st.id ? ` (${esc(st.id)})` : ""}`;
  const known = here || here === 0;
  if (forecast) {
    // The Forecast view shows nothing measured.
  } else if (st) {
    const gap = known && st.elevation != null ? st.elevation - here : 0;
    const fit = st.fit; // what was added to its reading
    const lapse = Math.abs(us ? gap * 0.0065 * 1.8 : gap * 0.0065);
    parts.push(part("Right now", [row(stName, live.time ? `${clock(live.time)} report` : "", [
      [st.km != null && `${w.dist(st.km)} away`, st.elevation != null && `at ${w.height(st.elevation)}${known ? `, ${w.than(st.elevation, here)}` : ""}`].filter(Boolean).join(" · "),
      fit && `Corrected to this zip: ${[`temperature ${w.shift(fit.temp)}`, fit.dew != null && `dew point ${w.shift(fit.dew)}`, fit.wind != null && `wind ${w.speed(fit.wind)}`].filter(Boolean).join(", ")}`,
    ])], `The nearest weather station with a report in the last 2 hours. ` + (fit
      ? `Its temperature, humidity and wind are corrected with NOAA's map of current conditions (${clock(fit.time)}), which accounts for hills and coasts about every ${us ? "1.5 miles" : "2.5 km"}. The farther the station, the more the map counts. Sky, rain and snow are as the station reported them.`
      : `Shown as measured, with no correction for distance or height.`) +
      (!fit && lapse >= 1 ? ` At that height difference, it's often about ${Math.round(lapse)}° ${gap > 0 ? "warmer" : "cooler"} here than at the station.` : "") +
      (fit && (fit.wind == null || fit.dew == null) ? ` It didn't report ${list([fit.dew == null && "humidity", fit.wind == null && "wind"].filter(Boolean))}, so ${fit.wind == null && fit.dew == null ? "those are" : "that's"} from the map.` : "") +
      (st.skyFromForecast ? " It didn't report clouds, so those are from the forecast." : "")));
  } else {
    parts.push(part("Right now", [], `No airport within ${us ? "37 miles" : "60 km"} has reported in the last 2 hours, so this is the forecast for the current hour.`));
  }
  const office = f.officeName ? `${esc(f.officeName)} office` : `${esc(f.office || "local")} office`;
  parts.push(part(forecast ? "The next 7 days" : "Next 24 hours", [row(`National Weather Service, ${office}`, f.issued ? `Updated ${clock(f.issued)}` : "", [
    [f.square && `Forecast square ${esc(f.square)}`, f.km != null && `centered ${w.dist(f.km)} away`].filter(Boolean).join(", "),
    f.elevation != null && `Made for ${w.height(f.elevation)}${known ? `, ${w.than(f.elevation, here)}` : ""}`,
  ])], `Forecasters there blend weather models with station, radar and satellite readings into a forecast for each ${us ? "1.5-mile" : "2.5 km"} square, already set for the square's own height, so it isn't tied to a single station and we don't correct it further.`));
  if (live.aqi != null && !forecast) {
    parts.push(part("Air quality", live.aqiArea ? [row(esc(live.aqiArea), "", [])] : [], `EPA AirNow's latest reading for ${live.aqiArea ? "this reporting area" : "the reporting area around this zip"}${live.aqiPollutant ? `. The highest pollutant now is ${esc({ O3: "ozone", OZONE: "ozone", "PM2.5": "fine particles (PM2.5)", PM10: "coarse particles (PM10)" }[live.aqiPollutant] || live.aqiPollutant)}` : ""}.`));
  }
  const names = normals?.stations?.map((x) => `${esc(x.name)} (${w.dist(x.km)})`);
  parts.push(part("UV and normals", [], `UV is worked out from the sun's height, the clouds, the season's usual ozone and this zip's height, in line with NOAA stations that measure it.${names?.length ? ` What's normal for the date comes from 10 years at ${list(names)}, corrected to this zip; Historical shows how.` : ""}`));
  const now = st ? `Right now from ${esc(st.name || st.id || "a weather station")}${st.km != null ? `, ${w.dist(st.km)} away` : ""}${st.fit ? ", corrected to this zip" : ""}` : "Right now from the forecast";
  return card(`${forecast ? "" : `${now}. `}Forecast from the Weather Service's ${office}${f.elevation != null ? `, for ${w.height(f.elevation)}` : ""}.`, parts);
}
