import { band, factorPoints, WEIGHTS, cToF, kmhToMph } from "./score.js?v=3";

// WeatherHub front end: looks up /api/climate?zip=… and draws the widgets.
// The API returns metric values; everything shown is converted here for the °F/°C toggle.

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH_START = MONTH_DAYS.reduce((acc, d, i) => (acc.push(i ? acc[i - 1] + MONTH_DAYS[i - 1] : 0), acc), []);
const BAND_COLORS = { Great: "#7fe3a5", Nice: "#d7ec74", Fair: "#ffcf6e", Poor: "#ff9a76" };
const SAVED_KEY = "savedPlaces";

const $ = (id) => document.getElementById(id);
let units = localStorage.getItem("units") === "metric" ? "metric" : "us";
let climate = null;
let lastZip = "";

// Today's position on the 365-day calendar the API uses (Feb 29 counts as Feb 28).
const now = new Date();
const TODAY = MONTH_START[now.getMonth()] + Math.min(now.getDate(), MONTH_DAYS[now.getMonth()]) - 1;
const THIS_MONTH = now.getMonth();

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

const average = (arr) => Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);

function dewFeel(c) {
  const f = fmt.tempF(c);
  return f < 55 ? "dry" : f < 60 ? "comfortable" : f < 65 ? "humid" : f < 70 ? "muggy" : "oppressive";
}

// Wind categories, in mph (converted for metric).
const WIND_BANDS = [
  { from: 0, to: 4, label: "Calm" },
  { from: 4, to: 8, label: "Light breeze" },
  { from: 8, to: 13, label: "Breezy" },
  { from: 13, to: 19, label: "Windy" },
  { from: 19, to: 40, label: "Very windy" },
];
function windFeel(kmh) {
  const mph = kmhToMph(kmh);
  return (WIND_BANDS.find((b) => mph < b.to) ?? WIND_BANDS[4]).label.toLowerCase();
}

// Cloud categories, the same bands WeatherSpark uses.
const CLOUD_BANDS = [
  { from: 0, to: 20, label: "Clear" },
  { from: 20, to: 40, label: "Mostly clear" },
  { from: 40, to: 60, label: "Partly cloudy" },
  { from: 60, to: 80, label: "Mostly cloudy" },
  { from: 80, to: 100, label: "Overcast" },
];
const cloudFeel = (pct) => (CLOUD_BANDS.find((b) => pct < b.to) ?? CLOUD_BANDS[4]).label.toLowerCase();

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

// A 365-day chart.
// opts: values, min, max, height (CSS px), kind ("bars" | "line"), color(v,i), label,
//       bands [{from, to, color?, label?}] in the chart's units: shaded and/or labeled y-axis categories.
// The SVG is 730 units wide (2 per day) and scales to the card, so text and height are sized by k.
// onHover(i) runs for the day under the pointer, and for today when the pointer leaves.
function dailyChart(el, opts, onHover) {
  const k = W / (el.clientWidth || W);
  const h = opts.height * k;
  const short = el.clientWidth < 320;
  const y = (v) => h - ((Math.max(opts.min, Math.min(opts.max, v)) - opts.min) / (opts.max - opts.min)) * h;
  let body = "";
  let labels = "";
  for (const b of opts.bands || []) {
    if (b.from >= opts.max || b.to <= opts.min) continue;
    const top = y(Math.min(b.to, opts.max));
    const bottom = y(Math.max(b.from, opts.min));
    if (b.color) body += `<rect x="0" width="${W}" y="${top}" height="${Math.max(0, bottom - top)}" fill="${b.color}"/>`;
    else if (b.to < opts.max) body += `<line x1="0" x2="${W}" y1="${top}" y2="${top}" stroke="rgba(255,255,255,0.18)" stroke-dasharray="${4 * k} ${4 * k}"/>`;
    if (b.label && bottom - top >= 13 * k) {
      labels += `<text x="${6 * k}" y="${(top + bottom) / 2}" dominant-baseline="middle" font-size="${11 * k}" class="ylabel">${b.label}</text>`;
    }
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
  const tx = TODAY * 2 + 1;
  const anchor = TODAY > 330 ? "end" : TODAY < 30 ? "start" : "middle";
  const today =
    `<line x1="${tx}" x2="${tx}" y1="${14 * k}" y2="${h}" stroke="#fff" stroke-width="1.5" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>` +
    `<circle cx="${tx}" cy="${y(opts.values[TODAY])}" r="${4.5 * k}" fill="#fff" stroke="#1d3d6e" stroke-width="${2 * k}"/>` +
    `<text x="${tx}" y="${9 * k}" text-anchor="${anchor}" font-size="${11 * k}" font-weight="600" class="today">Today</text>`;
  el.innerHTML =
    `<svg viewBox="0 ${-4 * k} ${W} ${h + 26 * k}" role="img" aria-label="${esc(opts.label)}">` +
    monthTicks(h, k, short) + body + labels + today +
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
  svg.onpointerleave = (e) => {
    if (e.pointerType === "touch") return; // keep a tapped day showing on phones
    cursor.setAttribute("visibility", "hidden");
    dot.setAttribute("visibility", "hidden");
    onHover(TODAY);
  };
  onHover(TODAY);
}

// ---------- render ----------
function render() {
  const c = climate;
  if (!c) return;
  const { days, months, best, place } = c;
  const avg = average(days.score);

  $("place").textContent = place.city ? `${place.city}, ${place.state}` : `Zip ${c.zip}`;
  $("heroScore").textContent = avg;
  $("heroScoreLabel").textContent = `Year-round average nice weather score · ${band(avg)}`;
  $("heroBest").textContent = best.start === best.end
    ? `Best around ${dayName(best.peak)}, peaking at ${best.score}`
    : `Best from ${dayName(best.start)} to ${dayName(best.end)}, peaking at ${best.score}`;
  $("heroNote").textContent = `Average of ${c.years[0]} to ${c.years[1]}, scored 0 to 100`;
  updateSaveButton();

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
    showBreakdown(i);
    $("scoreReadout").textContent =
      `${i === TODAY ? "Today, " : ""}${dayName(i)}: ${days.score[i]} (${band(days.score[i])}) · ` +
      `${fmt.temp(days.hi[i])}° / ${fmt.temp(days.lo[i])}° · ${days.wet[i]}% chance of rain · ` +
      `${days.cloud[i]}% cloud · ${fmt.wind(days.wind[i])} ${fmt.windUnit()} wind`;
  });

  renderToday();

  // Temperature: Apple-style range bars per month, today's typical high marked in this month's row
  const lows = months.map((m) => m.lo);
  const highs = months.map((m) => m.hi);
  const min = Math.min(...lows) - 2;
  const max = Math.max(...highs) + 2;
  $("tempRows").innerHTML = months.map((m, i) => {
    const left = ((m.lo - min) / (max - min)) * 100;
    const width = ((m.hi - m.lo) / (max - min)) * 100;
    const todayDot = i === THIS_MONTH
      ? `<span class="now-dot" style="left:${((days.hi[TODAY] - min) / (max - min)) * 100}%" title="Today's typical high"></span>`
      : "";
    return `<div class="temp-row${i === THIS_MONTH ? " current" : ""}"><span>${i === THIS_MONTH ? "Now" : MONTHS[i].slice(0, 3)}</span>` +
      `<span class="lo">${fmt.temp(m.lo)}°</span>` +
      `<div class="track"><div style="left:${left}%;width:${width}%;background:linear-gradient(90deg,${tempColor(m.lo)},${tempColor(m.hi)})"></div>${todayDot}</div>` +
      `<span class="hi">${fmt.temp(m.hi)}°</span></div>`;
  }).join("");

  // Precipitation: average monthly totals
  $("precipBig").innerHTML = `${fmt.precip(c.year.precip, 1)} <small>per year</small>`;
  const precipMax = Math.max(...months.map((m) => m.precip)) || 1;
  $("precipChart").innerHTML = months.map((m, i) =>
    `<div class="${i === THIS_MONTH ? "current" : ""}" title="${MONTHS[i]}: ${fmt.precip(m.precip)}, wet ${m.wet}% of days">` +
    `<span>${units === "us" ? (m.precip / 25.4).toFixed(1) : Math.round(m.precip)}</span>` +
    `<div class="bar" style="height:${Math.max(2, (m.precip / precipMax) * 120)}px"></div>` +
    `<span class="m">${i === THIS_MONTH ? "Now" : MONTHS[i][0]}</span></div>`
  ).join("");
  $("precipUnit").textContent = units === "us" ? "inches" : "millimeters";
  const byRain = months.map((m, i) => ({ ...m, i })).sort((a, b) => b.precip - a.precip);
  const dry = byRain[11];
  $("precipNote").textContent =
    `Wettest: ${MONTHS[byRain[0].i]}, ${fmt.precip(byRain[0].precip)}. Driest: ${MONTHS[dry.i]}, ${fmt.precip(dry.precip)}. ` +
    `In ${MONTHS[THIS_MONTH]}, ${months[THIS_MONTH].wet}% of days are wet.`;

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
      { from: toUnit(10), to: toUnit(55), label: "Dry" },
      { from: toUnit(55), to: toUnit(60), color: "rgba(159,224,201,0.18)", label: "Comfortable" },
      { from: toUnit(60), to: toUnit(65), color: "rgba(255,210,122,0.18)", label: "Humid" },
      { from: toUnit(65), to: toUnit(70), color: "rgba(255,176,79,0.22)", label: "Muggy" },
      { from: toUnit(70), to: toUnit(80), color: "rgba(255,122,82,0.26)", label: "Oppressive" },
    ],
  }, (i) => {
    $("humReadout").textContent =
      `${i === TODAY ? "Today, " : ""}${dayName(i)}: dew point ${fmt.temp(days.dew[i])}${fmt.deg()}, ${dewFeel(days.dew[i])} · ${days.rh[i]}% relative humidity`;
  });

  // Wind, with category bands
  const windy = months.map((m, i) => ({ ...m, i })).sort((a, b) => b.wind - a.wind)[0];
  $("windBig").innerHTML = `${fmt.wind(c.year.wind)} <small>${fmt.windUnit()} average</small>`;
  $("windSummary").textContent = `Windiest in ${MONTHS[windy.i]}`;
  const toWind = (mph) => (units === "us" ? mph : mph * 1.609344);
  const windShown = days.wind.map((kmh) => (units === "us" ? kmhToMph(kmh) : kmh));
  const windTop = Math.max(toWind(13), ...windShown.map((v) => v * 1.15));
  dailyChart($("windChart"), {
    label: "Average wind speed for each day of the year",
    values: windShown, min: 0, max: windTop, height: 150, kind: "line",
    bands: WIND_BANDS.map((b) => ({ from: toWind(b.from), to: toWind(b.to), label: b.label })),
  }, (i) => {
    $("windReadout").textContent =
      `${i === TODAY ? "Today, " : ""}${dayName(i)}: ${fmt.wind(days.wind[i])} ${fmt.windUnit()}, ${windFeel(days.wind[i])}`;
  });

  // Clouds, with category bands
  const clearest = months.map((m, i) => ({ ...m, i })).sort((a, b) => a.cloud - b.cloud)[0];
  $("cloudBig").innerHTML = `${clearest.cloud}% <small>in ${MONTHS[clearest.i]}</small>`;
  $("cloudSummary").textContent = `Clearest in ${MONTHS[clearest.i]}`;
  dailyChart($("cloudChart"), {
    label: "Average cloud cover for each day of the year",
    values: days.cloud, min: 0, max: 100, height: 150, kind: "line",
    bands: CLOUD_BANDS,
  }, (i) => {
    $("cloudReadout").textContent = `${i === TODAY ? "Today, " : ""}${dayName(i)}: ${days.cloud[i]}% cloud cover, ${cloudFeel(days.cloud[i])}`;
  });
}

// "Today" card: what a typical day like today is like here.
function renderToday() {
  const { days } = climate;
  const i = TODAY;
  $("todayTitle").textContent = `Today, ${dayName(i)} · a typical day`;
  $("todayScore").innerHTML = `${days.score[i]} <small>${band(days.score[i])}</small>`;
  const items = [
    ["High / low", `${fmt.temp(days.hi[i])}° / ${fmt.temp(days.lo[i])}°`],
    ["Feels like", `${fmt.temp(days.feels[i])}° at the warmest`],
    ["Chance of rain", `${days.wet[i]}%`],
    ["Humidity", `dew point ${fmt.temp(days.dew[i])}°, ${dewFeel(days.dew[i])}`],
    ["Wind", `${fmt.wind(days.wind[i])} ${fmt.windUnit()}, ${windFeel(days.wind[i])}`],
    ["Clouds", `${days.cloud[i]}%, ${cloudFeel(days.cloud[i])}`],
  ];
  $("todayList").innerHTML = items.map(([key, v]) => `<div><dt>${key}</dt><dd>${esc(v)}</dd></div>`).join("");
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
  const rows = [
    ["temperature", "Temperature", `feels like ${fmt.temp(days.feels[i])}° at the warmest`],
    ["rain", "Rain", `${days.wet[i]}% chance of a wet day`],
    ["humidity", "Humidity", `dew point ${fmt.temp(days.dew[i])}°, ${dewFeel(days.dew[i])}`],
    ["clouds", "Clouds", `${days.cloud[i]}% cloud cover`],
    ["wind", "Wind", `${fmt.wind(days.wind[i])} ${fmt.windUnit()} average`],
  ];
  $("whyTitle").textContent = `Why ${i === TODAY ? `today (${dayName(i)})` : dayName(i)} scores ${days.score[i]}`;
  $("whyRows").innerHTML = rows.map(([key, name, value]) => {
    const max = WEIGHTS[key] * 10;
    const got = pts[key];
    return `<div class="why-row"><span><strong>${name}</strong><span class="val">${esc(value)}</span></span>` +
      `<div class="why-bar" role="img" aria-label="${Math.round(got)} of ${max} points"><div style="width:${(got / max) * 100}%"></div></div>` +
      `<span class="pts">${Math.round(got)} of ${max}</span></div>`;
  }).join("");
}

// ---------- saved places, ranked by average score (kept in this browser) ----------
function loadSaved() {
  try {
    const list = JSON.parse(localStorage.getItem(SAVED_KEY) || "[]");
    return Array.isArray(list) ? list.filter((p) => p && /^\d{5}$/.test(p.zip) && Number.isFinite(p.avg)) : [];
  } catch {
    return [];
  }
}

function storeSaved(list) {
  localStorage.setItem(SAVED_KEY, JSON.stringify(list));
  renderSaved();
}

function summary(c) {
  return {
    zip: c.zip,
    city: c.place.city || "",
    state: c.place.state || "",
    avg: average(c.days.score),
    peak: c.best.score,
    bestStart: c.best.start,
    bestEnd: c.best.end,
  };
}

const isSaved = (zip) => loadSaved().some((p) => p.zip === zip);

function updateSaveButton() {
  const saved = Boolean(climate && isSaved(climate.zip));
  const btn = $("saveBtn");
  btn.setAttribute("aria-pressed", String(saved));
  btn.querySelector("span").textContent = saved ? "Saved" : "Save";
}

function toggleSave() {
  if (!climate) return;
  const list = loadSaved();
  const at = list.findIndex((p) => p.zip === climate.zip);
  if (at >= 0) list.splice(at, 1);
  else list.push(summary(climate));
  storeSaved(list);
  updateSaveButton();
}

// Keep a saved place's numbers fresh whenever it's viewed.
function refreshSaved(c) {
  const list = loadSaved();
  const at = list.findIndex((p) => p.zip === c.zip);
  if (at >= 0) {
    list[at] = summary(c);
    localStorage.setItem(SAVED_KEY, JSON.stringify(list));
  }
}

function renderSaved() {
  const list = loadSaved().sort((a, b) => b.avg - a.avg || b.peak - a.peak);
  $("saved").hidden = list.length === 0;
  if (!list.length) return;
  $("savedCount").textContent = list.length === 1 ? "1 place" : `${list.length} places`;
  $("savedList").innerHTML = list.map((p, n) => {
    const name = p.city ? `${p.city}, ${p.state}` : `Zip ${p.zip}`;
    const current = climate && climate.zip === p.zip ? " current" : "";
    return `<li class="saved-row${current}">` +
      `<span class="rank">${n + 1}</span>` +
      `<a href="?zip=${p.zip}" data-zip="${p.zip}" class="saved-name"><strong>${esc(name)}</strong>` +
      `<span>${p.zip} · best ${dayName(p.bestStart)} to ${dayName(p.bestEnd)}</span></a>` +
      `<span class="saved-bar" aria-hidden="true"><span style="width:${p.avg}%;background:${BAND_COLORS[band(p.avg)]}"></span></span>` +
      `<span class="saved-score" aria-label="Average score ${p.avg}">${p.avg}</span>` +
      `<button type="button" class="remove" data-remove="${p.zip}" aria-label="Remove ${esc(name)}">` +
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>` +
      `</li>`;
  }).join("");
}

$("savedList").addEventListener("click", (e) => {
  const remove = e.target.closest("[data-remove]");
  if (remove) {
    storeSaved(loadSaved().filter((p) => p.zip !== remove.dataset.remove));
    updateSaveButton();
    return;
  }
  const link = e.target.closest("[data-zip]");
  if (link && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    go(link.dataset.zip);
  }
});
$("saveBtn").addEventListener("click", toggleSave);

// ---------- loading ----------
function showStatus(text, canRetry) {
  $("status").hidden = false;
  $("statusText").textContent = text;
  $("retry").hidden = !canRetry;
}

async function load(zip) {
  lastZip = zip;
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
    refreshSaved(body);
    render();
    renderSaved();
  } catch (err) {
    if (zip !== lastZip) return;
    climate = null;
    $("skeleton").hidden = true;
    showStatus(err.message, Boolean(err.retry));
    renderSaved();
  }
}

$("retry").addEventListener("click", () => load(lastZip));

function go(zip) {
  $("zip").value = zip;
  history.pushState(null, "", `?zip=${zip}`);
  window.scrollTo({ top: 0, behavior: "smooth" });
  load(zip);
}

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
  go(zip);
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
    renderSaved();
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
