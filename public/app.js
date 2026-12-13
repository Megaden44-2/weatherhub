import { band, factorPoints, WEIGHTS, cToF, kmhToMph } from "./score.js?v=2";

// WeatherHub front end: looks up /api/climate?zip=… and draws the widgets.
// The API returns metric values; everything shown is converted here for the °F/°C toggle.

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH_START = MONTH_DAYS.reduce((acc, d, i) => (acc.push(i ? acc[i - 1] + MONTH_DAYS[i - 1] : 0), acc), []);
const BAND_COLORS = { Great: "#7fe3a5", Nice: "#d7ec74", Fair: "#ffcf6e", Poor: "#ff9a76" };

const $ = (id) => document.getElementById(id);
let units = localStorage.getItem("units") === "metric" ? "metric" : "us";
let climate = null;
let lastZip = "";
let selectedDay = null;

// ---------- units ----------
const fmt = {
  temp: (c) => Math.round(units === "us" ? (c * 9) / 5 + 32 : c),
  tempF: (c) => (c * 9) / 5 + 32,
  precip(mm, digits = 1) {
    return units === "us" ? `${(mm / 25.4).toFixed(digits)}″` : `${Math.round(mm)} mm`;
  },
  wind: (kmh) => Math.round(units === "us" ? kmh / 1.609344 : kmh),
  windUnit: () => (units === "us" ? "mph" : "km/h"),
  deg: () => (units === "us" ? "°F" : "°C"),
};

function dayName(i) {
  let m = 11;
  while (MONTH_START[m] > i) m--;
  return `${MONTHS[m].slice(0, 3)} ${i - MONTH_START[m] + 1}`;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Color for a temperature, by how it feels in °F.
function tempColor(c) {
  const f = fmt.tempF(c);
  if (f < 32) return "#a9c8ff";
  if (f < 45) return "#6fb6ff";
  if (f < 55) return "#79d4e6";
  if (f < 65) return "#9be58a";
  if (f < 75) return "#f3dc5c";
  if (f < 85) return "#ffb04f";
  return "#ff7a52";
}

// ---------- charts ----------
const W = 730; // 2 units per day

function monthTicks(h, k, short) {
  return MONTH_START.map((d, m) => {
    if (short && m % 3) return "";
    const x = (d + MONTH_DAYS[m] / 2) * 2;
    const name = short ? MONTHS[m].slice(0, 3) : MONTHS[m][0];
    return `<text x="${x}" y="${h + 16 * k}" text-anchor="middle" font-size="${12 * k}">${name}</text>`;
  }).join("") +
    MONTH_START.slice(1).map((d) => `<line x1="${d * 2}" x2="${d * 2}" y1="0" y2="${h}" stroke="rgba(255,255,255,0.10)"/>`).join("");
}

// A 365-day chart. opts: values, min, max, height (CSS px), kind ("bars" | "line"), color(v,i), bands [{from,to,color}]
// The SVG is 730 units wide (2 per day) and scales to the card, so text and height are sized by k.
function dailyChart(el, opts, onHover) {
  const k = W / (el.clientWidth || W);
  const h = opts.height * k;
  const short = el.clientWidth < 320;
  const y = (v) => h - ((Math.max(opts.min, Math.min(opts.max, v)) - opts.min) / (opts.max - opts.min)) * h;
  let body = "";
  if (opts.bands) {
    body += opts.bands
      .map((b) => `<rect x="0" width="${W}" y="${y(b.to)}" height="${Math.max(0, y(b.from) - y(b.to))}" fill="${b.color}"/>`)
      .join("");
  }
  if (opts.kind === "bars") {
    body += opts.values
      .map((v, i) => `<rect x="${i * 2}" width="2.2" y="${y(v)}" height="${h - y(v)}" fill="${opts.color(v, i)}"/>`)
      .join("");
  } else {
    const pts = opts.values.map((v, i) => `${i * 2 + 1},${y(v).toFixed(1)}`).join(" ");
    body += `<polygon points="1,${h} ${pts} ${W - 1},${h}" fill="rgba(255,255,255,0.12)"/>`;
    body += `<polyline points="${pts}" fill="none" stroke="#fff" stroke-width="2.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
  }
  el.innerHTML =
    `<svg viewBox="0 0 ${W} ${h + 22 * k}" role="img" aria-label="${esc(opts.label)}">` +
    monthTicks(h, k, short) + body +
    `<line class="cursor" x1="0" x2="0" y1="0" y2="${h}" stroke="#fff" stroke-width="1.5" vector-effect="non-scaling-stroke" visibility="hidden"/>` +
    `<circle class="dot" r="${5 * k}" fill="#fff" visibility="hidden"/>` +
    `</svg>`;

  const svg = el.querySelector("svg");
  const cursor = svg.querySelector(".cursor");
  const dot = svg.querySelector(".dot");
  const move = (e) => {
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(364, Math.floor(((e.clientX - r.left) / r.width) * 365)));
    const x = i * 2 + 1;
    cursor.setAttribute("x1", x);
    cursor.setAttribute("x2", x);
    cursor.setAttribute("visibility", "visible");
    dot.setAttribute("cx", x);
    dot.setAttribute("cy", y(opts.values[i]));
    dot.setAttribute("visibility", "visible");
    onHover(i);
  };
  svg.onpointermove = move;
  svg.onpointerdown = move;
  svg.onpointerleave = () => {
    cursor.setAttribute("visibility", "hidden");
    dot.setAttribute("visibility", "hidden");
  };
}

// ---------- render ----------
function render() {
  const c = climate;
  if (!c) return;
  const { days, months, best, place } = c;

  $("place").textContent = place.city ? `${place.city}, ${place.state}` : `Zip ${c.zip}`;
  $("heroScore").textContent = best.score;
  $("heroBest").textContent = best.start === best.end
    ? `Best around ${dayName(best.peak)}`
    : `Best from ${dayName(best.start)} to ${dayName(best.end)}`;
  $("heroNote").textContent = `Peak nice weather score, 0 to 100 · average of ${c.years[0]} to ${c.years[1]}`;

  // Nice weather score
  const ranked = months.map((m, i) => ({ ...m, i })).sort((a, b) => b.score - a.score);
  const worst = ranked[ranked.length - 1];
  $("scoreSummary").textContent =
    `Nicest in ${MONTHS[ranked[0].i]} (${ranked[0].score}, ${band(ranked[0].score)}). ` +
    `Least nice in ${MONTHS[worst.i]} (${worst.score}, ${band(worst.score)}).`;
  dailyChart($("scoreChart"), {
    label: "Nice weather score for each day of the year",
    values: days.score, min: 0, max: 100, height: 200, kind: "bars",
    color: (v) => BAND_COLORS[band(v)],
  }, (i) => {
    selectedDay = i;
    showBreakdown(i);
    $("scoreReadout").textContent =
      `${dayName(i)}: ${days.score[i]} (${band(days.score[i])}) · ` +
      `${fmt.temp(days.hi[i])}° / ${fmt.temp(days.lo[i])}° · ${days.wet[i]}% chance of rain · ` +
      `${days.cloud[i]}% cloud · ${fmt.wind(days.wind[i])} ${fmt.windUnit()} wind`;
  });

  showBreakdown(selectedDay ?? best.peak);

  // Temperature: Apple-style range bars per month
  const lows = months.map((m) => m.lo);
  const highs = months.map((m) => m.hi);
  const min = Math.min(...lows) - 2;
  const max = Math.max(...highs) + 2;
  $("tempRows").innerHTML = months.map((m, i) => {
    const left = ((m.lo - min) / (max - min)) * 100;
    const width = ((m.hi - m.lo) / (max - min)) * 100;
    return `<div class="temp-row"><span>${MONTHS[i].slice(0, 3)}</span>` +
      `<span class="lo">${fmt.temp(m.lo)}°</span>` +
      `<div class="track"><div style="left:${left}%;width:${width}%;background:linear-gradient(90deg,${tempColor(m.lo)},${tempColor(m.hi)})"></div></div>` +
      `<span class="hi">${fmt.temp(m.hi)}°</span></div>`;
  }).join("");

  // Precipitation
  $("precipBig").innerHTML = `${fmt.precip(c.year.precip, 1)} <small>per year</small>`;
  $("wetThreshold").textContent = units === "us" ? "0.04″" : "1 mm";
  const wetMax = Math.max(60, ...months.map((m) => m.wet));
  $("precipChart").innerHTML = months.map((m, i) =>
    `<div><span>${m.wet}%</span><div class="bar" style="height:${Math.max(2, (m.wet / wetMax) * 120)}px" title="${MONTHS[i]}: ${fmt.precip(m.precip)}"></div><span class="m">${MONTHS[i][0]}</span></div>`
  ).join("");
  const byRain = months.map((m, i) => ({ ...m, i })).sort((a, b) => b.precip - a.precip);
  const dry = byRain[11];
  $("precipNote").textContent =
    `Wettest: ${MONTHS[byRain[0].i]}, ${fmt.precip(byRain[0].precip)}. Driest: ${MONTHS[dry.i]}, ${fmt.precip(dry.precip)}.`;

  // Humidity: dew point over comfort bands (bands are defined in °F)
  const toUnit = (f) => (units === "us" ? f : ((f - 32) * 5) / 9);
  const dewShown = days.dew.map((d) => (units === "us" ? fmt.tempF(d) : d));
  const muggyDays = days.dew.filter((d) => fmt.tempF(d) >= 65).length;
  $("humSummary").textContent = muggyDays === 0
    ? "Comfortable all year. Muggy days are rare."
    : `Muggy on average for about ${Math.round(muggyDays / 7)} weeks a year.`;
  dailyChart($("humChart"), {
    label: "Average dew point for each day of the year",
    values: dewShown, min: toUnit(10), max: toUnit(80), height: 150, kind: "line",
    bands: [
      { from: toUnit(55), to: toUnit(60), color: "rgba(159,224,201,0.18)" },
      { from: toUnit(60), to: toUnit(65), color: "rgba(255,210,122,0.18)" },
      { from: toUnit(65), to: toUnit(70), color: "rgba(255,176,79,0.22)" },
      { from: toUnit(70), to: toUnit(80), color: "rgba(255,122,82,0.26)" },
    ],
  }, (i) => {
    const f = fmt.tempF(days.dew[i]);
    const feel = f < 55 ? "dry" : f < 60 ? "comfortable" : f < 65 ? "humid" : f < 70 ? "muggy" : "oppressive";
    $("humReadout").textContent = `${dayName(i)}: dew point ${fmt.temp(days.dew[i])}${fmt.deg()}, ${feel} · ${days.rh[i]}% relative humidity`;
  });

  // Wind
  const windy = months.map((m, i) => ({ ...m, i })).sort((a, b) => b.wind - a.wind)[0];
  $("windBig").innerHTML = `${fmt.wind(c.year.wind)} <small>${fmt.windUnit()} average</small>`;
  $("windSummary").textContent = `Windiest in ${MONTHS[windy.i]}`;
  const windVals = days.wind.map(fmt.wind);
  dailyChart($("windChart"), {
    label: "Average wind speed for each day of the year",
    values: days.wind.map((k) => (units === "us" ? k / 1.609344 : k)),
    min: 0, max: Math.max(...windVals) * 1.25 || 1, height: 110, kind: "line",
  }, (i) => { $("windReadout").textContent = `${dayName(i)}: ${fmt.wind(days.wind[i])} ${fmt.windUnit()}`; });
  $("windReadout").textContent = "";

  // Clouds
  const clearest = months.map((m, i) => ({ ...m, i })).sort((a, b) => a.cloud - b.cloud)[0];
  $("cloudBig").innerHTML = `${clearest.cloud}% <small>in ${MONTHS[clearest.i]}</small>`;
  $("cloudSummary").textContent = `Clearest in ${MONTHS[clearest.i]}`;
  dailyChart($("cloudChart"), {
    label: "Average cloud cover for each day of the year",
    values: days.cloud, min: 0, max: 100, height: 110, kind: "line",
  }, (i) => { $("cloudReadout").textContent = `${dayName(i)}: ${days.cloud[i]}% cloud cover`; });
  $("cloudReadout").textContent = "";
}

// Why a day scores what it does: each factor's points out of its weight.
function showBreakdown(i) {
  const { days } = climate;
  const pts = factorPoints({
    feelsF: cToF(days.feels[i]),
    dewF: cToF(days.dew[i]),
    wetPct: days.wet[i],
    cloudPct: days.cloud[i],
    windMph: kmhToMph(days.wind[i]),
  });
  const f = fmt.tempF(days.dew[i]);
  const rows = [
    ["temperature", "Temperature", `feels like ${fmt.temp(days.feels[i])}° at the warmest`],
    ["rain", "Rain", `${days.wet[i]}% chance of a wet day`],
    ["humidity", "Humidity", `dew point ${fmt.temp(days.dew[i])}°, ${f < 55 ? "dry" : f < 60 ? "comfortable" : f < 65 ? "humid" : f < 70 ? "muggy" : "oppressive"}`],
    ["clouds", "Clouds", `${days.cloud[i]}% cloud cover`],
    ["wind", "Wind", `${fmt.wind(days.wind[i])} ${fmt.windUnit()} average`],
  ];
  $("whyTitle").textContent = `Why ${dayName(i)} scores ${days.score[i]}`;
  $("whyRows").innerHTML = rows.map(([key, name, value]) => {
    const max = WEIGHTS[key] * 10;
    const got = pts[key];
    return `<div class="why-row"><span><strong>${name}</strong><span class="val">${esc(value)}</span></span>` +
      `<div class="why-bar" role="img" aria-label="${Math.round(got)} of ${max} points"><div style="width:${(got / max) * 100}%"></div></div>` +
      `<span class="pts">${Math.round(got)} of ${max}</span></div>`;
  }).join("");
}

// ---------- loading ----------
function showStatus(text, canRetry) {
  $("status").hidden = false;
  $("statusText").textContent = text;
  $("retry").hidden = !canRetry;
}

async function load(zip) {
  lastZip = zip;
  selectedDay = null;
  $("welcome").hidden = true;
  $("results").hidden = true;
  $("skeleton").hidden = false;
  showStatus(`Loading 10 years of weather for ${zip}… The first lookup for an area takes a few seconds.`, false);
  try {
    let res;
    try {
      res = await fetch(`/api/climate?zip=${encodeURIComponent(zip)}`);
    } catch {
      throw Object.assign(new Error("Couldn't reach WeatherHub. Check your connection and try again."), { retry: true });
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(body.error || "Something went wrong. Please try again."), { retry: res.status >= 500 });
    }
    if (zip !== lastZip) return; // a newer search started meanwhile
    climate = body;
    $("status").hidden = true;
    $("skeleton").hidden = true;
    $("results").hidden = false;
    document.title = `${body.place.city ? `${body.place.city}, ${body.place.state}` : zip} weather all year · WeatherHub`;
    render();
  } catch (err) {
    if (zip !== lastZip) return;
    climate = null;
    $("skeleton").hidden = true;
    showStatus(err.message, Boolean(err.retry));
  }
}

$("retry").addEventListener("click", () => load(lastZip));

function setUnits(next) {
  units = next;
  localStorage.setItem("units", units);
  document.querySelectorAll(".units button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.units === units)));
  render();
}

$("search").addEventListener("submit", (e) => {
  e.preventDefault();
  const zip = $("zip").value.trim();
  if (!/^\d{5}$/.test(zip)) {
    showStatus("Enter a 5-digit US zip code.", false);
    return;
  }
  history.pushState(null, "", `?zip=${zip}`);
  load(zip);
});

document.querySelectorAll(".units button").forEach((b) => b.addEventListener("click", () => setUnits(b.dataset.units)));

function fromUrl() {
  const zip = new URLSearchParams(location.search).get("zip");
  if (zip && /^\d{5}$/.test(zip)) {
    $("zip").value = zip;
    load(zip);
  } else {
    climate = null;
    $("results").hidden = true;
    $("skeleton").hidden = true;
    $("status").hidden = true;
    $("welcome").hidden = false;
    document.title = "WeatherHub: what the weather is like all year, by zip code";
  }
}

window.addEventListener("popstate", fromUrl);
let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(render, 150);
});
setUnits(units);
fromUrl();
