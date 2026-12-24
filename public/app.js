import "./shell.js?v=9";
import { initNudges, nudgeSave, placeShown, afterAuth, googleLink } from "./nudge.js?v=3"; // the shared header buttons and Favorites sidebar: first, before anything looks for them
import { band, scoreRing, yearBand, yearPercentile, climateUrl, SAVED_VERSION, cToF, kmhToMph } from "./score.js?v=10";
import { POLLEN_LEVELS, POLLEN_TYPES, pollenLevel } from "./pollen.js?v=1";
import { bestMonths, cityPath, visitSummary } from "./visit.js?v=2";
import { openDay, renderForecast } from "./forecast.js?v=3";
import { renderLive, weather } from "./live.js?v=14";
import { yearSourcesHtml } from "./sources.js?v=4";
import { renderLiveCompare } from "./live-compare.js?v=11";
import { describe, plainSky, Sky, skyColors } from "./sky.js?v=4";
import { attachSearch, resolve } from "./search.js?v=2";
import { addLocateButton, hereZip, locateZip, locationAllowed } from "./locate.js?v=3";
import { FREE_PLACES, LOCK_ICON, limited, liveFree, upsell } from "./plus.js?v=5";
import "./embed-ui.js?v=1"; // "Embed" button next to Save and Compare

// Fairweather front end: looks up /api/climate?zip=… and draws the widgets.
// The API returns metric values; everything shown is converted here for the °F/°C toggle.

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTH_START = MONTH_DAYS.reduce((acc, d, i) => (acc.push(i ? acc[i - 1] + MONTH_DAYS[i - 1] : 0), acc), []);
const BAND_COLORS = { Great: "#7fe3a5", Nice: "#d7ec74", Fair: "#ffcf6e", Poor: "#ff9a76" };
// Live weather: always ask the server (which caches them for 10 minutes and an
// hour), never the browser's own cache. Cloudflare's default Browser Cache TTL raises their
// max-age to 4 hours, which would show hours-old "live" weather on a return visit.
const FRESH = { cache: "no-cache" };
const SAVED_KEY = "savedPlaces";

const $ = (id) => document.getElementById(id);
let units = localStorage.getItem("units") === "metric" ? "metric" : "us";
let climate = null;
let lastZip = "";
let recent = null; // this year so far, from /api/recent
let compare = localStorage.getItem("compare") === "on";
const THIS_YEAR = new Date().getFullYear();

const onProfileChange = []; // the accounts code listens here to save changes to the account
localStorage.removeItem("prefs"); // score settings from before everyone shared one score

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
  snow(cm, digits = 1) {
    return units === "us" ? `${(cm / 2.54).toFixed(digits)}″` : `${Math.round(cm)} cm`;
  },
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

const exactAverage = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
const average = (arr) => Math.round(exactAverage(arr));

function dewFeel(c) {
  const f = fmt.tempF(c);
  return f < 55 ? "dry" : f < 60 ? "comfortable" : f < 65 ? "humid" : f < 70 ? "muggy" : "oppressive";
}

// How an overnight low feels. Lows of 50 to 68°F cost no points (public/score.js).
function nightFeel(c) {
  const f = fmt.tempF(c);
  if (f < 32) return "freezing";
  if (f < 42) return "cold";
  if (f < 50) return "chilly";
  if (f <= 68) return "comfortable";
  if (f <= 74) return "warm";
  return "hot and sticky";
}

// A day counts as gusty when its peak gust reaches 40 mph (worker/climate.js GUSTY_KMH).
const GUSTY_KMH = 64.4;

// Wind categories, in mph (converted for metric).
// solid: the y-axis color strip; color: the faint shading across the chart.
const WIND_BANDS = [
  { from: 0, to: 4, label: "Calm", solid: "#7fe3a5", color: "rgba(127,227,165,0.16)" },
  { from: 4, to: 8, label: "Light breeze", solid: "#c6ec74", color: "rgba(198,236,116,0.16)" },
  { from: 8, to: 13, label: "Breezy", solid: "#ffcf6e", color: "rgba(255,207,110,0.20)" },
  { from: 13, to: 19, label: "Windy", solid: "#ff9a76", color: "rgba(255,154,118,0.24)" },
  { from: 19, to: 40, label: "Very windy", solid: "#ff6b6b", color: "rgba(255,107,107,0.30)" },
];
function windFeel(kmh) {
  const mph = kmhToMph(kmh);
  return (WIND_BANDS.find((b) => mph < b.to) ?? WIND_BANDS[4]).label.toLowerCase();
}

// Cloud categories, the same bands WeatherSpark uses.
const CLOUD_BANDS = [
  { from: 0, to: 20, label: "Clear", solid: "#ffd84d", color: "rgba(255,216,77,0.20)" },
  { from: 20, to: 40, label: "Mostly clear", solid: "#ffe9a3", color: "rgba(255,233,163,0.14)" },
  { from: 40, to: 60, label: "Partly cloudy", solid: "#d9e3ee", color: "rgba(217,227,238,0.08)" },
  { from: 60, to: 80, label: "Mostly cloudy", solid: "#a4b3c6", color: "rgba(140,155,178,0.16)" },
  { from: 80, to: 100, label: "Overcast", solid: "#7b8799", color: "rgba(80,92,112,0.28)" },
];
const cloudFeel = (pct) => (CLOUD_BANDS.find((b) => pct < b.to) ?? CLOUD_BANDS[4]).label.toLowerCase();

// UV index categories (WHO).
const UV_BANDS = [
  { from: 0, to: 3, label: "Low", solid: "#7fe3a5", color: "rgba(127,227,165,0.14)" },
  { from: 3, to: 6, label: "Moderate", solid: "#ffe066", color: "rgba(255,224,102,0.16)" },
  { from: 6, to: 8, label: "High", solid: "#ffad5c", color: "rgba(255,173,92,0.20)" },
  { from: 8, to: 11, label: "Very high", solid: "#ff6b6b", color: "rgba(255,107,107,0.24)" },
  { from: 11, to: 16, label: "Extreme", solid: "#c88cff", color: "rgba(200,140,255,0.28)" },
];
const uvFeel = (v) => (UV_BANDS.find((b) => v < b.to) ?? UV_BANDS[4]).label.toLowerCase();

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
    MONTH_START.slice(1).map((d) => `<line x1="${d * 2}" x2="${d * 2}" y1="0" y2="${h}" stroke="currentColor" stroke-opacity="0.10"/>`).join("");
}

// A 365-day chart.
// opts: values, min, max, height (CSS px), kind ("bars" | "line"), color(v,i), label,
//       spread {lo, hi, mid?}: a light band (and dashed mid line) drawn behind the values,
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
  const strip = 8 * k; // width of the colored y-axis strip
  // Band labels sit where no line crosses them: the first clear spot from the left, or, when a line
  // runs along the whole band, on a small backing of the card's color.
  const lines = [opts.values, opts.spread?.mid, ...(opts.overlay || []).map((o) => o.values)].filter(Boolean);
  const labelSpot = (from, cy, width) => {
    const hits = (x) => lines.some((l) => {
      for (let i = Math.max(0, Math.floor((x - 4 * k) / 2)); i <= Math.min(364, (x + width + 4 * k) / 2); i++) {
        if (l[i] != null && Math.abs(y(l[i]) - cy) < 9 * k) return true;
      }
      return false;
    });
    const todayX = TODAY * 2 + 1;
    for (let x = from; x + width < W; x += 6 * k) {
      const nearToday = x < todayX + 44 * k && x + width > todayX - 44 * k;
      if (!hits(x) && (x === from || !nearToday)) return { x, clear: true };
    }
    return { x: from, clear: false };
  };
  for (const b of opts.bands || []) {
    if (b.from >= opts.max || b.to <= opts.min) continue;
    const top = y(Math.min(b.to, opts.max));
    const bottom = y(Math.max(b.from, opts.min));
    if (b.color) body += `<rect x="0" width="${W}" y="${top}" height="${Math.max(0, bottom - top)}" fill="${b.color}"/>`;
    if (b.to < opts.max) body += `<line x1="0" x2="${W}" y1="${top}" y2="${top}" stroke="currentColor" stroke-opacity="0.16" stroke-dasharray="${4 * k} ${4 * k}"/>`;
    if (b.solid) labels += `<rect x="0" width="${strip}" y="${top}" height="${Math.max(0, bottom - top)}" fill="${b.solid}"/>`;
    if (b.label && bottom - top >= 13 * k) {
      const cy = (top + bottom) / 2;
      const width = b.label.length * 6.4 * k;
      const { x, clear } = labelSpot(b.solid ? strip + 6 * k : 6 * k, cy, width);
      if (!clear) labels += `<rect x="${x - 3 * k}" y="${cy - 7.5 * k}" width="${width + 6 * k}" height="${15 * k}" rx="${4 * k}" class="ylabel-back"/>`;
      labels += `<text x="${x}" y="${cy}" dominant-baseline="middle" font-size="${11 * k}" font-weight="600" class="ylabel">${b.label}</text>`;
    }
  }
  const line = (values, color, width) => {
    const segs = [];
    let cur = [];
    values.forEach((v, i) => {
      if (v == null) {
        if (cur.length) segs.push(cur);
        cur = [];
      } else cur.push(`${i * 2 + 1},${y(v).toFixed(1)}`);
    });
    if (cur.length) segs.push(cur);
    return segs.map((pts) =>
      `<polyline points="${pts.join(" ")}" fill="none" style="stroke:${color}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
    ).join("");
  };
  if (opts.spread) {
    // A lighter band and dashed line under the main series (wind: the usual range of peak gusts).
    const ok = (i) => opts.spread.lo[i] != null && opts.spread.hi[i] != null;
    const top = opts.spread.hi.map((v, i) => (ok(i) ? `${i * 2 + 1},${y(v).toFixed(1)}` : null)).filter(Boolean);
    const bottom = opts.spread.lo.map((v, i) => (ok(i) ? `${i * 2 + 1},${y(v).toFixed(1)}` : null)).filter(Boolean).reverse();
    if (top.length) body += `<polygon points="${top.join(" ")} ${bottom.join(" ")}" fill="currentColor" fill-opacity="0.1"/>`;
    if (opts.spread.mid) body += line(opts.spread.mid, "rgb(var(--fg) / 0.75)", 2).replaceAll("<polyline ", `<polyline stroke-dasharray="6 4" `);
  }
  if (opts.range) {
    const top = opts.range.hi.map((v, i) => `${i * 2 + 1},${y(v).toFixed(1)}`);
    const bottom = opts.range.lo.map((v, i) => `${i * 2 + 1},${y(v).toFixed(1)}`).reverse();
    body += `<polygon points="${top.join(" ")} ${bottom.join(" ")}" fill="currentColor" fill-opacity="0.18"/>`;
    body += line(opts.range.hi, "rgb(var(--fg) / 0.9)", 2) + line(opts.range.lo, "rgb(var(--fg) / 0.55)", 2);
  } else if (opts.kind === "bars") {
    body += opts.values
      .map((v, i) => `<rect x="${i * 2}" width="2.2" y="${y(v)}" height="${h - y(v)}" fill="${opts.color(v, i)}"/>`)
      .join("");
  } else {
    const pts = opts.values.map((v, i) => `${i * 2 + 1},${y(v).toFixed(1)}`).join(" ");
    body += `<polygon points="1,${h} ${pts} ${W - 1},${h}" fill="currentColor" fill-opacity="0.12"/>`;
    body += `<polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`;
  }
  const tx = TODAY * 2 + 1;
  const anchor = TODAY > 330 ? "end" : TODAY < 30 ? "start" : "middle";
  const today =
    `<line x1="${tx}" x2="${tx}" y1="${14 * k}" y2="${h}" stroke="currentColor" stroke-width="1.5" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>` +
    `<circle cx="${tx}" cy="${y(opts.values[TODAY])}" r="${4.5 * k}" fill="currentColor" class="dot-ring" stroke-width="${2 * k}"/>` +
    `<text x="${tx}" y="${9 * k}" text-anchor="${anchor}" font-size="${11 * k}" font-weight="600" class="today">Today</text>`;
  const overlay = (opts.overlay || []).map((o) => line(o.values, o.color, o.width)).join("");
  el.innerHTML =
    `<svg viewBox="0 ${-4 * k} ${W} ${h + 26 * k}" role="img" aria-label="${esc(opts.label)}">` +
    monthTicks(h, k, short) + body + overlay + labels + today +
    `<line class="cursor" x1="0" x2="0" y1="0" y2="${h}" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke" visibility="hidden"/>` +
    `<circle class="dot" r="${5 * k}" fill="currentColor" visibility="hidden"/>` +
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

// ---------- this year so far ----------
const YEAR_COLOR = "var(--this-year)";
// This year's values for one field, converted with conv, when the comparison is on.
function thisYear(key, conv = (v) => v) {
  if (!compare || !recent?.days?.[key]?.length) return null;
  return recent.days[key].map((v) => (v == null ? null : conv(v)));
}
// Overlay lines: a dark outline under the this-year color, so it reads on any background.
const yearLines = (...series) => series.filter(Boolean).flatMap((values) => [
  { values, color: "var(--halo)", width: 5 },
  { values, color: YEAR_COLOR, width: 2.5 },
]);
const yearText = (key, i, show) => {
  if (!compare) return "";
  const v = recent?.days?.[key]?.[i];
  return v == null ? "" : ` · ${THIS_YEAR}: ${show(v)}`;
};

// This year's daily scores (7-day averages).
const yearScores = () => (compare && recent?.days?.score?.length ? recent.days.score : null);

// Normal count of days in each band from Jan 1 through day index `last`.
function normalToDate(counts, last) {
  const out = { great: 0, nice: 0, fair: 0, poor: 0 };
  counts.months.forEach((m, i) => {
    const share = Math.max(0, Math.min(1, (last + 1 - MONTH_START[i]) / MONTH_DAYS[i]));
    for (const key of Object.keys(out)) out[key] += m[key] * share;
  });
  return out;
}

const bestText = (best) => (best.start === best.end
  ? `Best around ${dayName(best.peak)}`
  : `Best from ${dayName(best.start)} to ${dayName(best.end)}`);

// ---------- render ----------
function render() {
  const c = climate;
  if (!c) return;
  const { days, months, best } = c;
  const { place } = c;
  const avg = average(days.score);
  renderCompare();
  renderVersus();

  renderView();
  $("place").textContent = place.city ? `${place.city}, ${place.state}` : `Zip ${c.zip}`;
  const standing = yearPercentile(exactAverage(days.score));
  $("heroScoreNum").textContent = avg;
  $("heroScore").style.setProperty("--v", avg);
  $("heroScore").style.setProperty("--c", BAND_COLORS[yearBand(exactAverage(days.score))]);
  $("heroScore").setAttribute("aria-label", `Year-round Fairweather score: ${avg} out of 100, nicer than ${standing}% of US zip codes`);
  $("heroBest").textContent = bestText(best);
  updateSaveButton();

  // Fairweather score
  const ranked = months.map((m, i) => ({ ...m, i })).sort((a, b) => b.score - a.score);
  const worst = ranked[ranked.length - 1];
  $("heroScoreLabel").innerHTML =
    `<strong>Fairweather score ${avg} for the year</strong>, nicer than ${standing}% of US zip codes${c.counts ? `, with ${c.counts.year.great} great days a year` : ""}. ` +
    `<span class="hero-wide">Scores peak at ${best.score} around ${dayName(best.peak)} and are lowest in ${MONTHS[worst.i]} (${worst.score}).</span>`;
  $("scoreSummary").textContent =
    `Nicest in ${MONTHS[ranked[0].i]} (${ranked[0].score}, ${band(ranked[0].score)}). ` +
    `Least nice in ${MONTHS[worst.i]} (${worst.score}, ${band(worst.score)}).`;
  dailyChart($("scoreChart"), {
    label: "Fairweather score for each day of the year",
    values: days.score, min: 0, max: 100, height: 200, kind: "bars",
    color: (v) => BAND_COLORS[band(v)],
    overlay: yearLines(yearScores()),
  }, (i) => {
    showBreakdown(i);
    $("scoreReadout").textContent =
      `${i === TODAY ? "Today, " : ""}${dayName(i)}: score ${days.score[i]} (${band(days.score[i])}) · ` +
      `${fmt.temp(days.hi[i])}° / ${fmt.temp(days.lo[i])}° · ${days.wet[i]}% chance of rain · ` +
      `${days.cloud[i]}% cloud · ${fmt.wind(days.wind[i])} ${fmt.windUnit()} wind` +
      (yearScores()?.[i] != null ? ` · ${THIS_YEAR}: scored ${yearScores()[i]} (7-day average)` : "");
  });

  renderVisit(months, best);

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

  renderCounts();
  renderSnowUv();
  renderAirPollen();
  $("yearSources").innerHTML = yearSourcesHtml(c, { us: units === "us", esc });
  renderMinis(days, months, best);

  // Daily highs and lows: the normal range, with this year's highs and lows laid over it
  const tShown = (arr) => arr.map((v) => (units === "us" ? fmt.tempF(v) : v));
  const yHi = thisYear("hi", (v) => (units === "us" ? fmt.tempF(v) : v));
  const yLo = thisYear("lo", (v) => (units === "us" ? fmt.tempF(v) : v));
  const tAll = [...tShown(days.hi), ...tShown(days.lo), ...(yHi || []), ...(yLo || [])].filter((v) => v != null);
  const tPad = units === "us" ? 5 : 3;
  $("dailyTempSummary").innerHTML = compare && yHi
    ? `<span class="key"><i class="band"></i>Normal range</span><span class="key"><i class="this-year"></i>${THIS_YEAR} highs and lows</span>`
    : `<span class="key"><i class="band"></i>Normal high to low, by day</span>`;
  dailyChart($("dailyTempChart"), {
    label: "Normal daily high and low temperature for each day of the year",
    values: tShown(days.hi), min: Math.min(...tAll) - tPad, max: Math.max(...tAll) + tPad, height: 170, kind: "line",
    range: { hi: tShown(days.hi), lo: tShown(days.lo) },
    overlay: yearLines(yHi, yLo),
  }, (i) => {
    const y = compare && recent?.days?.hi?.[i] != null
      ? ` · ${THIS_YEAR}: ${fmt.temp(recent.days.hi[i])}° / ${fmt.temp(recent.days.lo[i])}°`
      : "";
    $("dailyTempReadout").textContent =
      `${i === TODAY ? "Today, " : ""}${dayName(i)}: normally ${fmt.temp(days.hi[i])}° / ${fmt.temp(days.lo[i])}°${y}`;
  });

  // Precipitation: average monthly totals
  $("precipBig").innerHTML = `${fmt.precip(c.year.precip, 1)} <small>per year</small>`;
  const yearPrecip = compare && recent?.precip?.length ? recent.precip : null;
  const precipMax = Math.max(...months.map((m) => m.precip), ...(yearPrecip || []).filter((v) => v != null)) || 1;
  const pNum = (mm) => (units === "us" ? (mm / 25.4).toFixed(1) : Math.round(mm));
  const barH = (mm) => Math.max(2, (mm / precipMax) * 120);
  $("precipChart").innerHTML = months.map((m, i) => {
    const y = yearPrecip?.[i];
    const title = `${MONTHS[i]}: normally ${fmt.precip(m.precip)}, wet ${m.wet}% of days` +
      (y != null ? `. ${THIS_YEAR}: ${fmt.precip(y)}${i === THIS_MONTH ? " so far" : ""}` : "");
    const bars = yearPrecip
      ? `<div class="pair"><div class="bar" style="height:${barH(m.precip)}px"></div>` +
        (y != null ? `<div class="bar this-year" style="height:${barH(y)}px"></div>` : `<div class="bar this-year" style="height:0"></div>`) + `</div>`
      : `<div class="bar" style="height:${barH(m.precip)}px"></div>`;
    return `<div class="${i === THIS_MONTH ? "current" : ""}" title="${title}">` +
      `<span>${pNum(m.precip)}</span>${bars}` +
      `<span class="m">${i === THIS_MONTH ? "Now" : MONTHS[i][0]}</span></div>`;
  }).join("");
  $("precipUnit").textContent = (units === "us" ? "inches" : "millimeters") +
    (yearPrecip ? `. Pink bars show ${THIS_YEAR}` : "");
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
    overlay: yearLines(thisYear("dew", (v) => (units === "us" ? fmt.tempF(v) : v))),
  }, (i) => {
    $("humReadout").textContent =
      `${i === TODAY ? "Today, " : ""}${dayName(i)}: dew point ${fmt.temp(days.dew[i])}${fmt.deg()}, ${dewFeel(days.dew[i])} · ${days.rh[i]}% relative humidity` +
      yearText("dew", i, (v) => `${fmt.temp(v)}${fmt.deg()}`);
  });

  // Wind, with category bands: the average wind, and behind it the day's peak gusts (typical
  // peak, and the usual range: 10th to 90th percentile of actual days) where a gust station is near.
  const windy = months.map((m, i) => ({ ...m, i })).sort((a, b) => b.wind - a.wind)[0];
  const hasGust = c.year.gust != null && days.gust?.some((v) => v != null);
  const gustiest = hasGust ? months.reduce((a, m, k) => ((m.gust ?? 0) > (months[a].gust ?? 0) ? k : a), 0) : null;
  $("windBig").innerHTML = `${fmt.wind(c.year.wind)} <small>${fmt.windUnit()} average${hasGust ? `, gusts to ${fmt.wind(c.year.gust)}` : ""}</small>`;
  $("windSummary").textContent = !hasGust ? `Windiest in ${MONTHS[windy.i]}`
    : (gustiest === windy.i ? `Windiest and gustiest in ${MONTHS[windy.i]}` : `Windiest in ${MONTHS[windy.i]}, gustiest in ${MONTHS[gustiest]}`) +
      (c.year.gustyDays != null ? ` · ${c.year.gustyDays} day${c.year.gustyDays === 1 ? "" : "s"} a year with gusts of ${fmt.wind(GUSTY_KMH)}+ ${fmt.windUnit()}` : "");
  const toWind = (mph) => (units === "us" ? mph : mph * 1.609344);
  const wShown = (kmh) => (kmh == null ? null : units === "us" ? kmhToMph(kmh) : kmh);
  const windShown = days.wind.map(wShown);
  const yearWind = thisYear("wind", wShown);
  const yearGust = hasGust ? thisYear("gust", wShown) : null;
  const gustLo = hasGust ? days.gustLo.map(wShown) : null;
  const gustHi = hasGust ? days.gustHi.map(wShown) : null;
  const gustMid = hasGust ? days.gust.map(wShown) : null;
  const windTop = Math.max(toWind(13), ...windShown.map((v) => v * 1.15), ...(yearWind || []).filter((v) => v != null).map((v) => v * 1.05),
    ...(gustHi || []).filter((v) => v != null).map((v) => v * 1.05), ...(yearGust || []).filter((v) => v != null));
  $("windKey").innerHTML = hasGust
    ? `<span class="key"><i></i>Average wind</span><span class="key"><i class="dashed"></i>Typical peak gust</span><span class="key"><i class="band"></i>Usual gust range</span>` +
      (yearWind || yearGust ? `<span class="key"><i class="this-year"></i>${THIS_YEAR}${yearGust ? ": average, and each day's peak gust" : ""}</span>` : "")
    : "";
  dailyChart($("windChart"), {
    label: hasGust ? "Average wind speed and peak wind gusts for each day of the year" : "Average wind speed for each day of the year",
    values: windShown, min: 0, max: windTop, height: hasGust ? 200 : 150, kind: "line",
    // The categories are for the average wind; with gusts shown, the top one keeps its axis strip
    // and label but no fill, so the gust band reads on its own.
    bands: WIND_BANDS.map((b, k) => {
      const top = k === WIND_BANDS.length - 1;
      return { ...b, from: toWind(b.from), to: top ? Math.max(toWind(b.to), windTop) : toWind(b.to), color: top && hasGust ? null : b.color };
    }),
    spread: hasGust ? { lo: gustLo, hi: gustHi, mid: gustMid } : null,
    overlay: [...yearLines(yearWind), ...(yearGust ? [{ values: yearGust, color: YEAR_COLOR, width: 1.25 }] : [])],
  }, (i) => {
    const gust = hasGust && days.gustLo[i] != null
      ? ` · peak gusts usually ${fmt.wind(days.gustLo[i])} to ${fmt.wind(days.gustHi[i])} ${fmt.windUnit()}`
      : "";
    const yg = compare && recent?.days?.gust?.[i] != null ? `, gusts to ${fmt.wind(recent.days.gust[i])}` : "";
    $("windReadout").textContent =
      `${i === TODAY ? "Today, " : ""}${dayName(i)}: ${fmt.wind(days.wind[i])} ${fmt.windUnit()}, ${windFeel(days.wind[i])}${gust}` +
      yearText("wind", i, (v) => `${fmt.wind(v)} ${fmt.windUnit()}${yg}`);
  });

  // Clouds, with category bands
  const clearest = months.map((m, i) => ({ ...m, i })).sort((a, b) => a.cloud - b.cloud)[0];
  $("cloudBig").innerHTML = `${clearest.cloud}% <small>in ${MONTHS[clearest.i]}</small>`;
  $("cloudSummary").textContent = `Clearest in ${MONTHS[clearest.i]}`;
  dailyChart($("cloudChart"), {
    label: "Average cloud cover for each day of the year",
    values: days.cloud, min: 0, max: 100, height: 150, kind: "line",
    bands: CLOUD_BANDS,
    overlay: yearLines(thisYear("cloud")),
  }, (i) => {
    $("cloudReadout").textContent = `${i === TODAY ? "Today, " : ""}${dayName(i)}: ${days.cloud[i]}% cloud cover, ${cloudFeel(days.cloud[i])}` +
      yearText("cloud", i, (v) => `${v}%`);
  });
}

// ---------- compact tiles for small screens ----------
// On phones each widget shows as a small tile: a key number and a tiny chart. Tapping one opens
// the full widget across the row. Wider screens hide the tiles and always show the full widgets.
const compactQuery = window.matchMedia("(max-width: 760px)");

// A tiny chart without axes. Daily series are lines (with an optional low line, filled between),
// 12 monthly values are bars colored by colors[i].
function spark({ values, lo = null, min, max, colors = null, marker = true }) {
  const hi = max ?? Math.max(...values, ...(lo || []));
  const bottom = min ?? Math.min(0, ...values, ...(lo || []));
  const y = (v) => (30 - ((v - bottom) / (hi - bottom || 1)) * 28).toFixed(1);
  if (values.length === 12) {
    return `<svg viewBox="0 0 120 32" preserveAspectRatio="none" aria-hidden="true">` + values.map((v, i) =>
      `<rect x="${i * 10 + 1}" width="8" y="${y(v)}" height="${Math.max(0.5, 30 - y(v))}" rx="1.5" fill="${colors?.[i] || "#8cc8ff"}"` +
      `${i === THIS_MONTH ? ` stroke="currentColor" stroke-width="1" vector-effect="non-scaling-stroke"` : ""}/>`).join("") + `</svg>`;
  }
  const pts = (arr) => arr.map((v, i) => `${((i / 364) * 120).toFixed(1)},${y(v)}`);
  const top = pts(values);
  const fill = lo ? `${top.join(" ")} ${pts(lo).reverse().join(" ")}` : `0,32 ${top.join(" ")} 120,32`;
  const tx = ((TODAY / 364) * 120).toFixed(1);
  return `<svg viewBox="0 0 120 32" preserveAspectRatio="none" aria-hidden="true">` +
    `<polygon points="${fill}" fill="currentColor" fill-opacity="0.18"/>` +
    `<polyline points="${top.join(" ")}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>` +
    (lo ? `<polyline points="${pts(lo).join(" ")}" fill="none" stroke="currentColor" stroke-opacity="0.6" stroke-width="1.5" vector-effect="non-scaling-stroke"/>` : "") +
    (marker ? `<line x1="${tx}" x2="${tx}" y1="0" y2="32" stroke="currentColor" stroke-width="1" stroke-dasharray="2 2" vector-effect="non-scaling-stroke"/>` : "") +
    `</svg>`;
}

function setMini(cardId, { title, value, sub = "", chart = "" }) {
  const card = $(cardId);
  if (!card) return;
  let btn = card.querySelector(":scope > .mini");
  if (!btn) {
    btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mini";
    btn.setAttribute("aria-expanded", "false");
    btn.addEventListener("click", () => openTile(card, true));
    card.prepend(btn);
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tile-close";
    close.setAttribute("aria-label", "Show less");
    close.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>`;
    close.addEventListener("click", () => openTile(card, false));
    card.append(close);
  }
  const icon = card.querySelector(".label svg")?.outerHTML || "";
  btn.innerHTML = `<span class="mini-title">${icon}${esc(title)}</span>` +
    `<span class="mini-value${value.replace(/<small>.*/, "").length > 8 ? " long" : ""}">${value}</span>` +
    (sub ? `<span class="mini-sub">${esc(sub)}</span>` : "") +
    (chart ? `<span class="mini-chart">${chart}</span>` : "") +
    `<svg class="mini-more" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>`;
  btn.setAttribute("aria-label", `${btn.textContent}. Show more`);
}

function openTile(card, open) {
  card.classList.toggle("open", open);
  card.querySelector(":scope > .mini")?.setAttribute("aria-expanded", String(open));
  // Charts are drawn to fit their width, which is 0 while a tile is closed.
  if (open) render();
  const focus = card.querySelector(open ? ":scope > .tile-close" : ":scope > .mini");
  focus?.focus({ preventScroll: true });
  card.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

compactQuery.addEventListener("change", () => render());

function renderMinis(days, months, best) {
  const c = climate;
  const tC = (v) => (units === "us" ? fmt.tempF(v) : v);
  const bandColors = months.map((m) => BAND_COLORS[band(m.score)]);
  const pick = bestMonths(months).best.slice().sort((a, b) => a - b);
  const short = (i) => MONTHS[i].slice(0, 3);
  const bestText = pick.length > 1 && pick[pick.length - 1] - pick[0] === pick.length - 1
    ? `${short(pick[0])}–${short(pick[pick.length - 1])}`
    : pick.map(short).join(", ");
  setMini("visitCard", {
    title: "Best time", value: bestText,
    sub: `Score peaks at ${best.score} around ${dayName(best.peak)}`,
    chart: spark({ values: months.map(() => 1), min: 0, max: 1, colors: bandColors }),
  });

  const coldest = Math.min(...months.map((m) => m.lo));
  const warmest = Math.max(...months.map((m) => m.hi));
  const hotM = months.findIndex((m) => m.hi === warmest);
  setMini("tempCard", {
    title: "Temperature", value: `${fmt.temp(warmest)}° <small>high in ${short(hotM)}</small>`,
    sub: `Lows down to ${fmt.temp(coldest)}°`,
    chart: spark({ values: months.map((m) => tC(m.hi) - tC(coldest) + 2), min: 0, colors: months.map((m) => tempColor(m.hi)) }),
  });

  if (c.counts) {
    setMini("countsCard", {
      title: "Great days", value: `${c.counts.year.great} <small>a year</small>`, sub: `${c.counts.year.poor} poor days`,
      chart: spark({ values: c.counts.months.map((m) => m.great), min: 0, max: 31, colors: c.counts.months.map(() => BAND_COLORS.Great) }),
    });
  }

  const wettest = months.reduce((a, m, k) => (m.precip > months[a].precip ? k : a), 0);
  setMini("precipCard", {
    title: "Precipitation", value: `${fmt.precip(c.year.precip, 1)} <small>a year</small>`,
    sub: `Wettest in ${MONTHS[wettest]}`,
    chart: spark({ values: months.map((m) => m.precip), min: 0 }),
  });

  const muggy = Math.round(days.dew.filter((d) => fmt.tempF(d) >= 65).length / 7);
  const peakDew = Math.max(...days.dew);
  setMini("humCard", {
    title: "Humidity", value: muggy ? `${muggy} <small>muggy week${muggy === 1 ? "" : "s"}</small>` : `Dry <small>to comfortable</small>`,
    sub: `Dew point peaks at ${fmt.temp(peakDew)}°, ${dewFeel(peakDew)}`,
    chart: spark({ values: days.dew.map(tC) }),
  });

  const windy = months.reduce((a, m, k) => (m.wind > months[a].wind ? k : a), 0);
  const gusts = c.year.gust != null && days.gust?.every((v) => v != null);
  setMini("windCard", {
    title: "Wind", value: `${fmt.wind(c.year.wind)} <small>${fmt.windUnit()} average</small>`,
    sub: gusts ? `Gusts to ${fmt.wind(c.year.gust)} ${fmt.windUnit()}${c.year.gustyDays != null ? ` · ${c.year.gustyDays} gusty day${c.year.gustyDays === 1 ? "" : "s"} a year` : ""}` : `Windiest in ${MONTHS[windy]}`,
    chart: gusts ? spark({ values: days.gust, lo: days.wind, min: 0 }) : spark({ values: days.wind, min: 0 }),
  });

  const clear = months.reduce((a, m, k) => (m.cloud < months[a].cloud ? k : a), 0);
  setMini("cloudCard", {
    title: "Cloud cover", value: `${months[clear].cloud}% <small>in ${short(clear)}</small>`,
    sub: `Clearest in ${MONTHS[clear]}`, chart: spark({ values: days.cloud, min: 0, max: 100 }),
  });

  if (days.uv) {
    const snow = c.year.snow || 0;
    setMini("snowCard", {
      title: "Snowfall", value: `${fmt.snow(snow, snow < 25 ? 1 : 0)} <small>a year</small>`,
      sub: snow < 0.5 ? "Snow is rare here" : `About ${c.year.snowDays} snow days`,
      chart: spark({ values: months.map((m) => m.snow), min: 0, max: Math.max(1, ...months.map((m) => m.snow)), colors: months.map(() => "#e6f0ff") }),
    });
    const peak = months.reduce((a, m, k) => (m.uv > months[a].uv ? k : a), 0);
    setMini("uvCard", {
      title: "UV index", value: `${Math.round(months[peak].uv)} <small>peak</small>`,
      sub: `In ${MONTHS[peak]}, ${uvFeel(months[peak].uv)}`, chart: spark({ values: days.uv, min: 0, max: Math.max(9, ...days.uv) }),
    });
  }

  if (!c.air) {
    setMini("airCard", { title: "Air quality", value: "No data", sub: "No EPA station nearby" });
  } else {
    const am = c.air.months;
    const goodShare = Math.round(am.reduce((a, m, k) => a + m.good * MONTH_DAYS[k], 0) / 365);
    setMini("airCard", {
      title: "Air quality", value: `${goodShare}% <small>good days</small>`,
      sub: c.air.badDays >= 1 ? `About ${c.air.badDays} unhealthy day${c.air.badDays === 1 ? "" : "s"} a year` : "Unhealthy days are rare",
      chart: spark({ values: am.map((m) => m.aqi), min: 0, max: Math.max(60, ...am.map((m) => m.aqi)) * 1.1, colors: am.map((m) => aqiInfo(m.aqi).solid) }),
    });
  }

  if (c.pollen) {
    const monthly = MONTHS.map((_, m) => monthMean(days.pollen, m));
    const peakM = monthly.indexOf(Math.max(...monthly));
    setMini("pollenCard", {
      title: "Pollen", value: monthly[peakM] < POLLEN_LEVELS[0].to ? "None" : `${pollenLevel(monthly[peakM])} <small>in ${short(peakM)}</small>`,
      sub: mainPollen(MONTH_START[peakM] + 15) ? `Mostly ${mainPollen(MONTH_START[peakM] + 15)}` : "Estimated from weather",
      chart: spark({ values: days.pollen, min: 0, max: 11 }),
    });
  }
}

// Great and poor day counts, by month, stacked by band.
function renderCounts() {
  const counts = climate.counts;
  if (!counts) return;
  $("greatDays").textContent = counts.year.great;
  $("poorDays").textContent = counts.year.poor;
  const order = ["great", "nice", "fair", "poor"]; // bottom to top
  const colors = { great: BAND_COLORS.Great, nice: BAND_COLORS.Nice, fair: BAND_COLORS.Fair, poor: BAND_COLORS.Poor };
  $("countChart").innerHTML = counts.months.map((m, i) => {
    const segs = order.map((key) => `<div style="height:${(m[key] / 31) * 120}px;background:${colors[key]}"></div>`).join("");
    const title = `${MONTHS[i]}: about ${Math.round(m.great)} great days, ${Math.round(m.nice)} nice, ${Math.round(m.fair)} fair, ${Math.round(m.poor)} poor`;
    return `<div class="${i === THIS_MONTH ? "current" : ""}" title="${title}">` +
      `<span>${Math.round(m.great)}</span><div class="stack" style="height:120px;justify-content:flex-start">${segs}</div>` +
      `<span class="m">${i === THIS_MONTH ? "Now" : MONTHS[i][0]}</span></div>`;
  }).join("");
  let note = "";
  if (compare && recent?.counts && recent.through) {
    const last = dayIndexOf(recent.through);
    const normal = normalToDate(counts, last);
    note = `So far in ${THIS_YEAR} (through ${dayName(last)}): ${recent.counts.great} great days and ${recent.counts.poor} poor days. ` +
      `A normal year has about ${Math.round(normal.great)} and ${Math.round(normal.poor)} by now.`;
  }
  $("countNote").textContent = note;
}

function dayIndexOf(iso) {
  const m = Number(iso.slice(5, 7)) - 1;
  return MONTH_START[m] + Math.min(Number(iso.slice(8, 10)), MONTH_DAYS[m]) - 1;
}

// The "Compare with this year" button and its status line.
function renderCompare() {
  const btn = $("compareBtn");
  btn.setAttribute("aria-pressed", String(compare));
  $("compareText").textContent = compare ? `Showing ${THIS_YEAR}` : `Compare with ${THIS_YEAR}`;
  let status = "";
  if (compare) {
    if (recent === "loading") status = `Loading ${THIS_YEAR} so far…`;
    else if (recent?.error) status = recent.error;
    else if (recent?.through) status = `Pink lines show ${THIS_YEAR} through ${dayName(dayIndexOf(recent.through))}, averaged over 7 days.`;
    else if (recent) status = `No ${THIS_YEAR} data yet. Check back in a week.`;
  }
  $("compareStatus").textContent = status;
}

async function loadRecent(zip) {
  if (!compare || !zip) return;
  if (recent && recent !== "loading" && recent.zip === zip) return;
  recent = "loading";
  renderCompare();
  try {
    const res = await fetch(`/api/recent?zip=${encodeURIComponent(zip)}`, FRESH);
    const body = await res.json().catch(() => ({}));
    if (zip !== lastZip) return;
    recent = res.ok ? body : { zip, error: body.error || `Couldn't load ${THIS_YEAR} so far. Try again later.` };
  } catch {
    if (zip !== lastZip) return;
    recent = { zip, error: `Couldn't load ${THIS_YEAR} so far. Check your connection.` };
  }
  render();
}

$("compareBtn").addEventListener("click", () => {
  compare = !compare;
  localStorage.setItem("compare", compare ? "on" : "off");
  if (recent?.error) recent = null; // let a failed load try again
  render();
  if (climate) loadRecent(climate.zip);
});

// Snowfall by month, and the estimated UV index through the year.
function renderSnowUv() {
  const c = climate;
  const { days, months } = c;
  if (!days.uv) return;
  const snowTotal = c.year.snow || 0;
  $("snowBig").innerHTML = `${fmt.snow(snowTotal, snowTotal < 25 ? 1 : 0)} <small>per year</small>`;
  const yearSnow = compare && recent?.snow?.length ? recent.snow : null;
  const snowMax = Math.max(...months.map((m) => m.snow), ...(yearSnow || []).filter((v) => v != null), 0.1);
  const sNum = (cm) => (units === "us" ? (cm / 2.54).toFixed(cm / 2.54 < 10 ? 1 : 0) : Math.round(cm));
  const barH = (cm) => Math.max(cm > 0 ? 2 : 0, (cm / snowMax) * 120);
  $("snowChart").innerHTML = months.map((m, i) => {
    const y = yearSnow?.[i];
    const title = `${MONTHS[i]}: normally ${fmt.snow(m.snow)}, about ${Math.round(m.snowDays)} snow days` +
      (y != null ? `. ${THIS_YEAR}: ${fmt.snow(y)}` : "");
    const bars = yearSnow
      ? `<div class="pair"><div class="bar snow" style="height:${barH(m.snow)}px"></div><div class="bar this-year" style="height:${y != null ? barH(y) : 0}px"></div></div>`
      : `<div class="bar snow" style="height:${barH(m.snow)}px"></div>`;
    return `<div class="${i === THIS_MONTH ? "current" : ""}" title="${title}"><span>${m.snow >= 0.25 ? sNum(m.snow) : ""}</span>${bars}` +
      `<span class="m">${i === THIS_MONTH ? "Now" : MONTHS[i][0]}</span></div>`;
  }).join("");
  if (snowTotal < 0.5) {
    $("snowSummary").textContent = "Snow is rare here.";
    $("snowNote").textContent = "";
  } else {
    const snowiest = months.map((m, i) => ({ ...m, i })).sort((a, b) => b.snow - a.snow)[0];
    $("snowSummary").textContent = `About ${c.year.snowDays} snow days a year (1 cm or 0.4″ of new snow or more)` +
      (yearSnow ? `. Pink bars show ${THIS_YEAR}` : "");
    $("snowNote").textContent = `Snowiest: ${MONTHS[snowiest.i]}, ${fmt.snow(snowiest.snow)}. In ${MONTHS[THIS_MONTH]}, it snows on about ${Math.round(months[THIS_MONTH].snowDays)} days.`;
  }

  const peak = months.map((m, i) => ({ ...m, i })).sort((a, b) => b.uv - a.uv)[0];
  $("uvBig").innerHTML = `${Math.round(peak.uv)} <small>in ${MONTHS[peak.i]}, ${uvFeel(peak.uv)}</small>`;
  const highDays = days.uv.filter((v) => v >= 6).length;
  $("uvSummary").textContent = highDays
    ? `Typical midday peak. High or worse on about ${Math.round(highDays / 7)} weeks of the year.`
    : "Typical midday peak. Rarely gets high here.";
  const yearUv = thisYear("uv");
  dailyChart($("uvChart"), {
    label: "Estimated peak UV index for each day of the year",
    values: days.uv, min: 0, max: Math.max(9, ...days.uv.map((v) => v + 1), ...(yearUv || []).filter((v) => v != null)), height: 150, kind: "line",
    bands: UV_BANDS,
    overlay: yearLines(yearUv),
  }, (i) => {
    $("uvReadout").textContent = `${i === TODAY ? "Today, " : ""}${dayName(i)}: UV ${days.uv[i].toFixed(0)}, ${uvFeel(days.uv[i])}` +
      yearText("uv", i, (v) => `${Math.round(v)}`);
  });
}

// ---------- air quality and pollen ----------
// EPA's AQI categories.
const AQI_BANDS = [
  { to: 51, label: "Good", solid: "#5fd28a" },
  { to: 101, label: "Moderate", solid: "#f2d64b" },
  { to: 151, label: "Unhealthy for sensitive groups", short: "Sensitive", solid: "#ff9a4a" },
  { to: 201, label: "Unhealthy", solid: "#ff5f5f" },
  { to: Infinity, label: "Very unhealthy", solid: "#b67cff" },
];
const aqiInfo = (v) => AQI_BANDS.find((b) => v < b.to) ?? AQI_BANDS[4];
const POLLEN_COLORS = { tree: "#7fe3a5", grass: "#f2d64b", weed: "#ffa36b" };
const SEASONS = [["Winter", [11, 0, 1]], ["Spring", [2, 3, 4]], ["Summer", [5, 6, 7]], ["Fall", [8, 9, 10]]];
function mainPollen(i) {
  const p = climate.pollen;
  if (!p) return "";
  const top = Object.keys(POLLEN_TYPES).sort((a, b) => p[b][i] - p[a][i])[0];
  return p[top][i] < 1.5 ? "" : `${POLLEN_TYPES[top].toLowerCase()} pollen`;
}
const monthMean = (arr, m) => arr.slice(MONTH_START[m], MONTH_START[m] + MONTH_DAYS[m]).reduce((a, b) => a + b, 0) / MONTH_DAYS[m];

function renderAirPollen() {
  const c = climate;
  const airCard = $("airCard");
  const pollenCard = $("pollenCard");
  // The air card always shows: with no EPA station in range (remote Alaska), it says so.
  airCard.hidden = !("air" in c);
  pollenCard.hidden = !c.pollen;
  airCard.classList.toggle("no-data", !c.air);
  if (!c.air) {
    $("airBig").innerHTML = `No data <small>for this area</small>`;
    $("airSummary").textContent = `There's no EPA air quality station within ${units === "us" ? "155 miles" : "250 km"} of here.`;
    $("airSeasons").innerHTML = "";
    $("airChart").innerHTML = "";
    $("airNote").textContent = "";
  } else {
    const { months, km, badDays } = c.air;
    const worst = months.map((m, i) => ({ ...m, i })).sort((a, b) => b.aqi - a.aqi)[0];
    const goodShare = Math.round(months.reduce((a, m, i) => a + m.good * MONTH_DAYS[i], 0) / 365);
    $("airBig").innerHTML = `${goodShare}% <small>of days have good air</small>`;
    $("airSummary").textContent = badDays >= 1
      ? `About ${badDays} day${badDays === 1 ? "" : "s"} a year are unhealthy for sensitive groups or worse (AQI over 100), most often in ${MONTHS[worst.i]}.`
      : "Unhealthy air days (AQI over 100) are rare here.";
    $("airSeasons").innerHTML = SEASONS.map(([name, ms]) => {
      const v = ms.reduce((a, m) => a + months[m].aqi, 0) / 3;
      const b = aqiInfo(v);
      return `<div class="season" title="${name}: typical AQI ${Math.round(v)}, ${b.label.toLowerCase()}">` +
        `<span>${name}</span><strong><i style="background:${b.solid}"></i>${b.short || b.label}</strong><small>AQI ${Math.round(v)}</small></div>`;
    }).join("");
    const top = Math.max(60, ...months.map((m) => m.aqi)) * 1.1;
    $("airChart").innerHTML = months.map((m, i) => {
      const b = aqiInfo(m.aqi);
      const title = `${MONTHS[i]}: typical AQI ${m.aqi} (${b.label.toLowerCase()}), good on ${m.good}% of days, about ${m.bad} unhealthy days`;
      return `<div class="${i === THIS_MONTH ? "current" : ""}" title="${title}"><span>${m.aqi}</span>` +
        `<div class="bar air" style="height:${Math.max(4, (m.aqi / top) * 120)}px;background:${b.solid}"></div>` +
        `<span class="m">${i === THIS_MONTH ? "Now" : MONTHS[i][0]}</span></div>`;
    }).join("");
    const far = km > 100 ? " The closest station is far away, so take this as a rough guide." : "";
    $("airNote").textContent = far.trim();
  }

  if (c.pollen) {
    const p = c.pollen;
    const total = c.days.pollen;
    const monthly = MONTHS.map((_, m) => monthMean(total, m));
    const peakM = monthly.indexOf(Math.max(...monthly));
    const peakDay = MONTH_START[peakM] + Math.floor(MONTH_DAYS[peakM] / 2);
    const lowDays = total.filter((v) => v < POLLEN_LEVELS[1].to).length;
    const peakWhat = mainPollen(peakDay);
    $("pollenBig").innerHTML = monthly[peakM] < POLLEN_LEVELS[0].to
      ? `None <small>most of the year</small>`
      : `${pollenLevel(monthly[peakM])} <small>in ${MONTHS[peakM]}${peakWhat ? `, ${peakWhat}` : ""}</small>`;
    $("pollenSummary").textContent = `Low or none on about ${Math.round(lowDays / 7)} weeks of the year.`;
    $("pollenSeasons").innerHTML = SEASONS.map(([name, ms]) => {
      // The season's worst month, so a short spring tree peak isn't averaged away.
      const v = Math.max(...ms.map((m) => monthly[m]));
      const kinds = Object.keys(POLLEN_TYPES).map((k) => [k, Math.max(...ms.map((m) => monthMean(p[k], m)))]).sort((a, b) => b[1] - a[1]);
      const what = kinds[0][1] >= 1.5 ? POLLEN_TYPES[kinds[0][0]] : "Little pollen";
      return `<div class="season" title="${name}: up to ${pollenLevel(v).toLowerCase()}"><span>${name}</span>` +
        `<strong><i style="background:${kinds[0][1] >= 1.5 ? POLLEN_COLORS[kinds[0][0]] : "rgb(var(--fg) / 0.4)"}"></i>${pollenLevel(v)}</strong><small>${what}</small></div>`;
    }).join("");
    $("pollenKey").innerHTML = Object.entries(POLLEN_TYPES).map(([k, name]) =>
      `<span class="key"><i style="background:${POLLEN_COLORS[k]}"></i>${name}</span>`).join("");
    dailyChart($("pollenChart"), {
      label: "Estimated pollen level for each day of the year, overall and by type",
      values: total, min: 0, max: 11, height: 150, kind: "line",
      bands: POLLEN_LEVELS.map((b, n) => ({ from: n ? POLLEN_LEVELS[n - 1].to : 0, to: Math.min(11, b.to), label: b.label })),
      overlay: Object.keys(POLLEN_TYPES).map((k) => ({ values: p[k], color: POLLEN_COLORS[k], width: 1.5 })),
    }, (i) => {
      const parts = Object.keys(POLLEN_TYPES).filter((k) => p[k][i] >= 1.5).map((k) => `${POLLEN_TYPES[k].toLowerCase()} ${pollenLevel(p[k][i]).toLowerCase()}`);
      $("pollenReadout").textContent = `${i === TODAY ? "Today, " : ""}${dayName(i)}: ${pollenLevel(total[i])}` +
        (parts.length ? ` · ${parts.join(", ")}` : "");
    });
  }
}

// Why a date scores what it does: every day starts at 100, and each factor takes points away
// (days.lost, averaged over the actual days: worker/climate.js).
function showBreakdown(i) {
  const { days } = climate;
  const score = days.score[i];
  const rows = [
    ["temperature", "Daytime high", `${fmt.temp(days.hi[i])}°`],
    ["night", "Overnight low", `${fmt.temp(days.lo[i])}°, ${nightFeel(days.lo[i])}`],
    ["rain", "Rain", `${days.wet[i]}% chance of a wet day`],
    ["humidity", "Humidity", `dew point ${fmt.temp(days.dew[i])}°, ${dewFeel(days.dew[i])}`],
    ["clouds", "Clouds", `${days.cloud[i]}% cloud cover`],
    ["wind", "Wind", `${fmt.wind(days.wind[i])} ${fmt.windUnit()} average`],
  ];
  const pts = wholePoints(rows.map(([key]) => days.lost[key][i]), 100 - score);
  $("whyTitle").textContent = `Why ${i === TODAY ? `today (${dayName(i)})` : dayName(i)} typically scores ${score}`;
  $("whyRows").innerHTML = rows.map(([, name, value], k) => {
    const lost = pts[k];
    // Bars take the chart's colors, by how much the factor hurts the day.
    const color = BAND_COLORS[lost < 5 ? "Great" : lost < 12 ? "Nice" : lost < 25 ? "Fair" : "Poor"];
    return `<div class="why-row"><span><strong>${name}</strong><span class="val">${esc(value)}</span></span>` +
      `<div class="why-bar" role="img" aria-label="${lost ? `Takes away ${lost} point${lost === 1 ? "" : "s"}` : "Takes nothing away"}"><div style="width:${lost}%;background:${color}"></div></div>` +
      `<span class="pts">${lost ? `−${lost}` : "0"}</span></div>`;
  }).join("");
}

// Rounds parts to whole numbers that still add up to total (the largest remainders round up).
function wholePoints(parts, total) {
  const out = parts.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = parts.map((v, k) => [v - Math.floor(v), k]).sort((a, b) => b[0] - a[0]);
  for (let n = 0; left > 0; n++, left--) out[order[n % order.length][1]]++;
  for (let n = order.length - 1; left < 0 && n >= 0; n--) if (out[order[n][1]] > 0) (out[order[n][1]]--, left++);
  return out;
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
  onProfileChange.forEach((f) => f());
}

// Climates already loaded this visit.
const loaded = new Map();
let fetching = false;
async function fetchClimate(zip) {
  if (loaded.has(zip)) return loaded.get(zip);
  const res = await fetch(climateUrl(zip));
  if (!res.ok) throw new Error(String(res.status));
  const c = await res.json();
  loaded.set(zip, c);
  return c;
}
// Places saved under an older score formula: fetch each once, one at a time, and store its new numbers.
const outdated = (p) => p.sv !== SAVED_VERSION && loaded.get(p.zip) !== null;
async function updateSaved() {
  if (fetching) return;
  fetching = true;
  let changed = false;
  try {
    for (const p of loadSaved().filter(outdated)) {
      try {
        refreshSaved(await fetchClimate(p.zip));
        changed = true;
      } catch {
        loaded.set(p.zip, null); // couldn't load it: keep the old numbers for now
      }
      renderSaved();
    }
  } finally {
    fetching = false;
  }
  if (changed) onProfileChange.forEach((f) => f());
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
    sv: SAVED_VERSION,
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
  // Free keeps FREE_PLACES favorites once Plus can be bought (public/plus.js).
  if (at < 0 && limited() && list.length >= FREE_PLACES) return upsell("places");
  if (at >= 0) list.splice(at, 1);
  else list.push(summary(climate));
  storeSaved(list);
  updateSaveButton();
  if (at < 0 && list.length >= 2) nudgeSave("saved");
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
  const list = loadSaved().map((p) => ({ ...p, score: outdated(p) ? null : p.avg }))
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || b.peak - a.peak);
  $("savedHint").textContent = "Ranked by Fairweather score for the year, out of 100. Tap a place to open it.";
  if (list.some((p) => p.score == null)) updateSaved();
  $("placesCount").hidden = list.length === 0;
  $("placesCount").textContent = list.length;
  $("savedEmpty").hidden = list.length > 0;
  $("savedHint").hidden = list.length === 0;
  // At the free limit: say so, with the way to more.
  const full = limited() && list.length >= FREE_PLACES;
  $("savedFull").hidden = !full;
  if (full) $("savedFull").innerHTML = `${LOCK_ICON}<span>${list.length > FREE_PLACES ? `Free accounts save ${FREE_PLACES} places.` : `That's ${FREE_PLACES} of ${FREE_PLACES} free favorites.`} <button type="button" class="link" data-plus="places">Get Plus</button> for unlimited.</span>`;
  $("savedList").innerHTML = list.map((p, n) => {
    const name = p.city ? `${p.city}, ${p.state}` : `Zip ${p.zip}`;
    const current = climate && climate.zip === p.zip ? " current" : "";
    return `<li class="saved-row${current}">` +
      `<span class="rank">${n + 1}</span>` +
      `<div class="saved-main"><a href="?zip=${p.zip}" data-zip="${p.zip}" class="saved-name"><strong>${esc(name)}</strong>` +
      `<span>${p.zip} · best ${dayName(p.bestStart)} to ${dayName(p.bestEnd)}</span></a></div>` +
      scoreRing(p.score, BAND_COLORS[yearBand(p.score ?? 0)], "", `role="img" aria-label="Fairweather score ${p.score ?? "loading"}"`) +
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
    if (window.innerWidth < 1400) setDrawer(false);
    go(link.dataset.zip);
  }
});

// ---------- Favorites drawer ----------
function setDrawer(open) {
  const drawer = $("drawer");
  drawer.classList.toggle("open", open);
  drawer.setAttribute("aria-hidden", String(!open));
  drawer.inert = !open;
  $("scrim").hidden = !open;
  $("placesBtn").setAttribute("aria-expanded", String(open));
  if (open) $("drawerClose").focus();
  else if (drawer.contains(document.activeElement)) $("placesBtn").focus();
}
$("placesBtn").addEventListener("click", () => setDrawer(!$("drawer").classList.contains("open")));

// ---------- Best time to visit ----------
// Links to the city guide when that city's page is ready,
// which is when the cron has put it on the leaderboard.
let guides = null; // Set of "City|ST" with a guide page, or a promise while loading
function renderVisit(months, best) {
  const c = climate;
  const name = c.place.city || `zip ${c.zip}`;
  const pick = bestMonths(months);
  $("visitSummary").textContent = visitSummary(name, months, best);
  $("visitMonths").innerHTML = months.map((m, i) =>
    `<div class="${pick.best.includes(i) ? "best" : ""}" style="background:${BAND_COLORS[band(m.score)]}" title="${MONTHS[i]}: ${m.score} (${band(m.score)})">` +
    `<span>${MONTHS[i].slice(0, 3)}</span><b>${m.score}</b></div>`).join("");
  const link = $("visitLink");
  link.hidden = true;
  // The embed widget for this zip; its link points at the city's guide once we know there is one.
  const embed = $("embedBtn").dataset;
  Object.assign(embed, { zip: c.zip, city: c.place.city || "", state: c.place.state || "" });
  delete embed.guide;
  if (!c.place.city) return;
  const show = () => {
    if (climate !== c || !(guides instanceof Set) || !guides.has(`${c.place.city}|${c.place.state}`)) return;
    embed.guide = cityPath(c.place.city, c.place.state);
    link.href = cityPath(c.place.city, c.place.state);
    link.textContent = `${c.place.city} travel weather guide, month by month →`;
    link.hidden = false;
  };
  if (!guides) {
    guides = fetch("/api/leaderboard").then((r) => (r.ok ? r.json() : { places: [] })).catch(() => ({ places: [] }))
      .then((b) => { guides = new Set(b.places.filter((p) => p.city_seed).map((p) => `${p.city}|${p.state}`)); show(); });
  } else show();
}

$("drawerClose").addEventListener("click", () => setDrawer(false));
$("scrim").addEventListener("click", () => setDrawer(false));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("drawer").classList.contains("open")) setDrawer(false);
});
$("saveBtn").addEventListener("click", toggleSave);

// ---------- More menu and Share, at the top of a place ----------
function setMore(open) {
  $("moreMenu").hidden = !open;
  $("moreBtn").setAttribute("aria-expanded", String(open));
}
$("moreBtn").addEventListener("click", () => setMore($("moreMenu").hidden));
document.addEventListener("click", (e) => {
  if (!e.target.closest(".more") || e.target.closest("#embedBtn")) setMore(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || $("moreMenu").hidden) return;
  setMore(false);
  $("moreBtn").focus();
});

let toastTimer;
function toast(text, ms = 2600) {
  $("toast").textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").textContent = ""; }, ms);
}

// Shares the view that's open. Phones and tablets get their own share sheet; computers copy the link.
$("shareBtn").addEventListener("click", async () => {
  if (!climate) return;
  const name = climate.place.city ? `${climate.place.city}, ${climate.place.state}` : `Zip ${climate.zip}`;
  const url = `${location.origin}/?zip=${climate.zip}${vsZip ? `&vs=${vsZip}` : ""}&view=${view}`;
  const other = vsZip && vsClimate?.zip === vsZip && !vsClimate.error ? vsClimate.place : null;
  const title = other?.city ? `${name} vs ${other.city}, ${other.state}: ${{ year: "weather all year", live: "weather right now", forecast: "7-day forecast" }[view]}`
    : view === "live" ? `${name} weather right now` : view === "forecast" ? `${name} 7-day forecast` : `${name} weather all year: ${bestText(climate.best).replace("Best", "best")}`;
  if (navigator.share && matchMedia("(pointer: coarse)").matches) {
    try {
      return await navigator.share({ title, url });
    } catch (err) {
      if (err.name === "AbortError") return; // closed the share sheet
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast({ year: "Historical weather link copied", live: "Live weather link copied", forecast: "Forecast link copied" }[view]);
  } catch {
    toast(url, 12000); // copying isn't allowed here: show the link to copy by hand
  }
});

// ---------- Live and Forecast views ----------
// The page's modes: "live", "forecast" and "year" (Historical). Live and Forecast share /api/now's answer. An address
// without one opens on Live, or on Historical where Live would only show the Plus lock or can't load.
const defaultView = (zip) => ((zip && !liveFree(zip)) || navigator.onLine === false ? "year" : "live");
let view = "live";
let byDefault = true; // nobody has picked a view yet
function readView(params, zip) {
  const asked = params.get("view");
  byDefault = !["live", "forecast", "year"].includes(asked);
  view = byDefault ? defaultView(zip) : asked;
}
readView(new URLSearchParams(location.search), new URLSearchParams(location.search).get("zip"));
{
  const q = new URLSearchParams(location.search);
  if (q.has("day")) openDay(q.get("zip"), q.get("day")); // from the forecast map
}
let live = null; // { zip, at, data } once loaded, { zip, loading: true }, or { zip, error }
const LIVE_MS = 10 * 60 * 1000;
const urlFor = (zip) => `?zip=${zip}${vsZip ? `&vs=${vsZip}` : ""}${byDefault ? "" : `&view=${view}`}`;

// The header's Map button opens the map in the same view (map.js reads the same view=), with this place's pin open.
function linkMap(zip) {
  document.querySelector('.site-nav a[href^="/map"]').href = zip ? `/map?zip=${zip}${byDefault ? "" : `&view=${view}`}` : "/map";
}

// The two views blend into each other where the browser can (styles.css: html.switching).
let blend = null;
function setView(next) {
  if (next === view) return;
  view = next;
  byDefault = false;
  if (climate) {
    history.replaceState(null, "", urlFor(climate.zip));
    linkMap(climate.zip);
  }
  if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) return render();
  const root = document.documentElement;
  root.classList.add("switching");
  const mine = (blend = document.startViewTransition(() => render()));
  mine.ready.catch(() => {}); // a second tap, or a hidden tab, skips the blend but still switches
  mine.finished.catch(() => {}).then(() => { if (blend === mine) root.classList.remove("switching"); });
}
document.querySelectorAll(".view-toggle button").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));

// How big US cities score each day this week ({ days: { "2026-12-21": [sorted scores] } }), for the live
// view's national comparison. The live view shows without it when it can't load.
let national = null;
async function loadNational() {
  if (national && Date.now() - national.at < 30 * 60 * 1000) return;
  const body = await fetch("/api/national", FRESH).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!body?.days) return;
  national = { at: Date.now(), days: body.days };
  if (live?.data) renderLiveView();
}

async function loadLive(zip) {
  loadNational();
  if (vsZip && liveFree(vsZip)) loadVsLive();
  live = { zip, loading: true };
  renderLiveView();
  try {
    const res = await fetch(`/api/now?zip=${encodeURIComponent(zip)}`, FRESH);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "Couldn't load live weather. Please try again.");
    if (live?.zip !== zip) return;
    live = { zip, at: Date.now(), data: body };
  } catch (err) {
    if (live?.zip !== zip) return;
    live = { zip, error: err.message === "Failed to fetch" ? "Couldn't reach Fairweather. Check your connection and try again." : err.message };
  }
  renderLiveView();
  renderVersus();
}

// Shows the open view, and loads live weather when it's missing or stale.
function renderView() {
  const isYear = view === "year";
  $("results").classList.toggle("live-mode", !isYear);
  if (climate) {
    const name = climate.place.city ? `${climate.place.city}, ${climate.place.state}` : climate.zip;
    document.title = `${name} ${{ year: "weather all year", live: "weather right now", forecast: "7-day forecast" }[view]} · Fairweather`;
  }
  document.querySelectorAll(".view-toggle button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === view)));
  renderSky();
  if (isYear || !climate) return;
  const zip = climate.zip;
  // Live weather for other places takes Plus once it can be bought (public/plus.js).
  if (!liveFree(zip)) return renderLiveLocked();
  const fresh = live && live.zip === zip && (live.loading || (live.at && Date.now() - live.at < LIVE_MS));
  if (fresh) renderLiveView();
  else loadLive(zip);
}

// The sky behind the page (public/sky.js): the current conditions on Live once they load, and a calm, still
// day or night sky everywhere else, so switching views changes the weather and not the whole page.
let sky = null;
function skySpot() {
  // The sun and moon hang beside the place's name, in the gap before the buttons when there is one.
  const at = (el) => { const r = document.createRange(); r.selectNodeContents(el); return r.getBoundingClientRect(); };
  const name = at($("place")), best = at($("heroBest")), toggle = document.querySelector(".view-toggle").getBoundingClientRect();
  const y = name.top + name.height / 2 + 12 + scrollY;
  return toggle.left > best.right + 110 ? [(best.right + toggle.left) / 2, y] : [innerWidth * 0.9, y];
}
function renderSky() {
  const body = document.body;
  const showing = view === "live" && climate && liveFree(climate.zip) && live?.zip === climate.zip && live.data;
  let scene;
  if (showing) scene = describe(live.data, weather(live.data.current.code).kind);
  else if (climate) scene = plainSky(climate.place.lat, climate.place.lon);
  else scene = { kind: "plain", sky: document.documentElement.classList.contains("night") ? "calmNight" : "calmDay" };
  body.classList.toggle("sky-calm", !showing);
  sky ??= new Sky($("sky"), { spot: skySpot, onSlow: () => body.classList.add("sky-lite") });
  // The browser's bar and the strip behind the phone's clock take the page's background: match the sky's top edge,
  // dimmed like the sky is in the dark theme (.sky::after in styles.css).
  let top = skyColors(scene)[0];
  if (document.documentElement.dataset.theme === "dark") {
    top = `rgb(${[5, 9, 18].map((dim, i) => Math.round(parseInt(top.slice(1 + i * 2, 3 + i * 2), 16) * 0.72 + dim * 0.28)).join(" ")})`;
  }
  body.style.backgroundColor = top;
  document.querySelector('meta[name="theme-color"]').content = top;
  sky.show(scene);
}
renderSky();
addEventListener("themechange", renderSky);

function renderLiveView() {
  renderSky();
  const el = $("live");
  if (view === "year" || !climate || !live || live.zip !== climate.zip) return;
  if (live.loading) {
    el.innerHTML = `<div class="live-grid skeleton" aria-hidden="true"><div class="card live-now"></div><div class="card live-hours"></div></div>`;
    return;
  }
  if (live.error) {
    el.innerHTML = `<div class="status"><p>${esc(live.error)}</p><button type="button" class="retry" id="liveRetry">Try again</button></div>`;
    $("liveRetry").addEventListener("click", () => loadLive(climate.zip));
    return;
  }
  const { days } = climate;
  (view === "forecast" ? renderForecast : renderLive)(el, live.data, {
    fmt, days, dayIndexOf, esc, band, cToF, kmhToMph, tempColor, aqiInfo, dewFeel, windFeel, cloudFeel, uvFeel,
    uvBands: UV_BANDS, aqiBands: AQI_BANDS, bandColors: BAND_COLORS,
    scoreRange: climate.scoreRange, zip: climate.zip, city: climate.place.city || `zip ${climate.zip}`, national,
    us: units === "us", sources: climate.sources,
  });
}

// Live view for a place that isn't free: what Plus adds, and the free ways to see live weather.
function renderLiveLocked() {
  const name = climate.place.city ? `${climate.place.city}, ${climate.place.state}` : `zip ${climate.zip}`;
  const fav = loadSaved()[0]; // free too: see liveFree() in public/plus.js
  const here = hereZip();
  const ways = [];
  const isForecast = view === "forecast";
  const word = isForecast ? "Forecast" : "Live";
  if (here && here !== climate.zip) ways.push(`<a class="pill" href="?zip=${here}&view=${view}">${word} where you are</a>`);
  else if (!here && "geolocation" in navigator) ways.push(`<button type="button" class="pill" data-live-here>Use my location</button>`);
  if (fav && fav.zip !== climate.zip && fav.zip !== here) ways.push(`<a class="pill" href="?zip=${fav.zip}&view=${view}">${word} in ${esc(fav.city || fav.zip)}</a>`);
  $("live").innerHTML = `<div class="card live-locked">
    <p class="plus-kicker">${LOCK_ICON}Fairweather Plus</p>
    <h2>See ${isForecast ? "the forecast for" : "live weather in"} ${esc(name)}</h2>
    <p>${isForecast ? "The best day of the week ahead, and each day hour by hour," : "Right now and the next 24 hours,"} against what's normal here. Free accounts get live weather and forecasts where you are and for their first favorite; Plus shows it for every place.</p>
    <div class="live-locked-actions"><button type="button" class="pill solid" data-plus="live">Get Plus</button>${ways.join("")}</div>
  </div>`;
}
$("live").addEventListener("click", (e) => {
  const to = e.target.closest("[data-go-view]");
  if (to) {
    scrollTo({ top: 0 });
    return setView(to.dataset.goView);
  }
  if (e.target.closest("[data-live-here]")) document.querySelector("#search .locate-btn")?.click();
});
// "Get Plus" buttons anywhere on the page (the locked live view, the full favorites note).
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-plus]");
  if (b) upsell(b.dataset.plus);
});
// Plus status arrived or changed (signed in, subscribed, the owner's preview): redraw what it limits.
addEventListener("pluschange", () => {
  renderSaved();
  if (byDefault && climate && view !== defaultView(climate.zip)) {
    view = defaultView(climate.zip);
    return render();
  }
  if (view === "year") return;
  renderVersus();
  renderView();
});

// Keep the live view current while it's open.
setInterval(() => {
  if (view !== "year" && climate && !document.hidden && live?.at && Date.now() - live.at >= LIVE_MS) loadLive(climate.zip);
}, 60 * 1000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && view !== "year" && climate && live?.at && Date.now() - live.at >= LIVE_MS) loadLive(climate.zip);
});

// ---------- loading ----------
function showStatus(text, canRetry) {
  $("status").hidden = false;
  $("statusText").textContent = text;
  $("retry").hidden = !canRetry;
}

let slowTimer;
async function load(zip) {
  lastZip = zip;
  if (byDefault) view = defaultView(zip);
  linkMap(zip);
  localStorage.setItem("lastZip", zip); // the map's "Detailed view" button comes back here
  // Where the bare home page opens next time. A guess from the internet connection doesn't count until
  // the visitor has looked at somewhere else, so it's made fresh each visit.
  if (zip !== localStorage.getItem("guessedZip") || localStorage.getItem("lastViewed")) localStorage.setItem("lastViewed", zip);
  $("welcome").hidden = true;
  $("results").hidden = true;
  $("skeleton").hidden = false;
  $("skeleton").classList.toggle("year", view === "year");
  if (view !== "year" && liveFree(zip)) loadLive(zip); // alongside the year, which it's shown against
  // The skeleton says it's loading; the words only come up when it's slow (an area's first lookup), so a
  // quick load doesn't flash a line of text that pushes the skeleton down and back up.
  $("status").hidden = true;
  clearTimeout(slowTimer);
  slowTimer = setTimeout(() => {
    if (lastZip === zip && $("results").hidden) showStatus(`Loading 10 years of weather for ${zip}… The first lookup for an area takes a few seconds.`, false);
  }, 1500);
  try {
    let res;
    try {
      res = await fetch(climateUrl(zip));
    } catch {
      throw Object.assign(new Error("Couldn't reach Fairweather. Check your connection and try again."), { retry: true });
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(body.error || "Something went wrong. Please try again."), { retry: res.status >= 500 });
    }
    if (zip !== lastZip) return; // a newer search started meanwhile
    climate = body;
    loaded.set(zip, body);
    clearTimeout(slowTimer);
    $("status").hidden = true;
    $("skeleton").hidden = true;
    $("results").hidden = false;
    if (recent && recent !== "loading" && recent.zip !== zip) recent = null;
    if (recent === "loading") recent = null;
    refreshSaved(body);
    render();
    renderSaved();
    placeShown(body);
    loadRecent(zip);
    loadVs();
  } catch (err) {
    if (zip !== lastZip) return;
    clearTimeout(slowTimer);
    climate = null;
    if (!err.retry) linkMap(null); // no such zip
    $("skeleton").hidden = true;
    showStatus(err.message, Boolean(err.retry));
    renderSaved();
  }
}

$("retry").addEventListener("click", () => load(lastZip));

function go(zip, vs = null) {
  $("zip").value = zip;
  $("locHint").hidden = true;
  vsZip = vs && vs !== zip ? vs : null;
  history.pushState(null, "", urlFor(zip));
  window.scrollTo({ top: 0, behavior: "smooth" });
  if (climate && climate.zip === zip && lastZip === zip) {
    loadVs();
    render();
  } else load(zip);
}

// ---------- Compare two places ----------
let vsZip = null;
let vsClimate = null; // climate for vsZip, "loading", or { zip, error }
const VS_COLOR = "var(--vs)";

async function loadVs() {
  if (!vsZip) {
    vsClimate = null;
    return renderVersus();
  }
  if (vsClimate && vsClimate !== "loading" && vsClimate.zip === vsZip) return renderVersus();
  const want = vsZip;
  vsClimate = "loading";
  renderVersus();
  try {
    let c = loaded.get(want);
    if (!c) {
      const res = await fetch(climateUrl(want));
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Couldn't load that zip code.");
      c = body;
      loaded.set(want, c);
    }
    if (want !== vsZip) return;
    vsClimate = c;
  } catch (err) {
    if (want !== vsZip) return;
    vsClimate = { zip: want, error: err.message };
  }
  renderVersus();
}

function renderVersus() {
  const box = $("versus");
  $("vsBtn").querySelector("span").textContent = vsZip ? "Comparing" : "Compare";
  $("vsBtn").setAttribute("aria-pressed", String(Boolean(vsZip)));
  $("vsMenuBtn").querySelector("span").textContent = vsZip ? "Stop comparing" : "Compare with another place";
  if (view === "year" || !vsZip) delete box.dataset.live;
  if (!vsZip || !climate) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  if (view !== "year") return renderLiveVersus(box);
  box.hidden = false;
  if (vsClimate === "loading" || !vsClimate) {
    box.innerHTML = `<p class="summary">Loading ${vsZip} to compare… The first lookup for an area takes a few seconds.</p>`;
    return;
  }
  if (vsClimate.error) {
    box.innerHTML = `<p class="summary">${esc(vsClimate.error)}</p><div class="vs-actions"><button type="button" class="pill" data-vs-close>Stop comparing</button></div>`;
    return;
  }
  const A = climate;
  const B = vsClimate;
  const nameOf = (c) => (c.place.city ? `${c.place.city}, ${c.place.state}` : `Zip ${c.zip}`);
  const avgOf = (c) => average(c.days.score);
  const stretch = (c) => (c.best.start === c.best.end ? `around ${dayName(c.best.peak)}` : `${dayName(c.best.start)} to ${dayName(c.best.end)}`);
  const head = (c, cls) =>
    `<div class="vs-place"><h3><span class="${cls}"></span>${esc(nameOf(c))}</h3>` +
    `${scoreRing(avgOf(c), BAND_COLORS[yearBand(exactAverage(c.days.score))], "lg")}<div class="sub">Nicer than ${yearPercentile(exactAverage(c.days.score))}% of US zip codes · best ${stretch(c)}</div></div>`;
  const muggy = (c) => Math.round(c.days.dew.filter((d) => fmt.tempF(d) >= 65).length / 7);
  const sunniest = (c) => {
    let best = 0;
    c.months.forEach((m, i) => { if (m.cloud < c.months[best].cloud) best = i; });
    return `${MONTHS[best].slice(0, 3)}, ${c.months[best].cloud}% cloud`;
  };
  const greatDays = (c) => (c.counts ? c.counts.year.great : null);
  // [label, value A, value B, shown(v), winner: 1 = higher is better, -1 = lower is better, 0 = none]
  const rows = [
    ["Fairweather score", avgOf(A), avgOf(B), (v) => `${v} of 100`, 1],
    ["Great days a year", greatDays(A), greatDays(B), (v) => v, 1],
    ["Poor days a year", A.counts?.year.poor ?? null, B.counts?.year.poor ?? null, (v) => v, -1],
    ["Summer high, July", A.months[6].hi, B.months[6].hi, (v) => `${fmt.temp(v)}°`, 0],
    ["Winter low, January", A.months[0].lo, B.months[0].lo, (v) => `${fmt.temp(v)}°`, 0],
    ["Rain a year", A.year.precip, B.year.precip, (v) => fmt.precip(v, 1), -1],
    ["Snow a year", A.year.snow ?? null, B.year.snow ?? null, (v) => fmt.snow(v, 0), 0],
    ["Muggy weeks a year", muggy(A), muggy(B), (v) => v, -1],
    ["Average wind", A.year.wind, B.year.wind, (v) => `${fmt.wind(v)} ${fmt.windUnit()}`, -1],
    ["Typical peak gust", A.year.gust ?? null, B.year.gust ?? null, (v) => `${fmt.wind(v)} ${fmt.windUnit()}`, -1],
    [`Days with ${fmt.wind(GUSTY_KMH)}+ ${fmt.windUnit()} gusts`, A.year.gustyDays ?? null, B.year.gustyDays ?? null, (v) => v, -1],
    ["Sunniest month", sunniest(A), sunniest(B), (v) => v, 0],
    ["Peak UV (estimated)", A.days.uv ? Math.max(...A.days.uv) : null, B.days.uv ? Math.max(...B.days.uv) : null, (v) => Math.round(v), 0],
  ];
  const table = rows.filter(([, a, b]) => a != null && b != null).map(([label, a, b, show, better]) => {
    const tie = show(a) === show(b); // values that round to the same number are a tie
    const winA = better !== 0 && !tie && (better > 0 ? a > b : a < b);
    const winB = better !== 0 && !tie && !winA;
    return `<tr><td class="${winA ? "win" : ""}">${esc(show(a))}</td><th scope="row">${label}</th><td class="${winB ? "win" : ""}">${esc(show(b))}</td></tr>`;
  }).join("");
  box.innerHTML =
    `<h2 id="vsTitle" class="label">Side by side</h2>` +
    `<div class="vs-head">${head(A, "swatch-a")}<div class="vs-mid">vs</div>${head(B, "swatch-b")}</div>` +
    `<table class="vs-table"><tbody>${table}</tbody></table>` +
    `<div class="vs-charts">` +
    `<div><h4>Fairweather score by day</h4><div id="vsScore" class="chart"></div></div>` +
    `<div><h4>Daily highs</h4><div id="vsTemp" class="chart"></div></div>` +
    `<div><h4>Chance of a wet day</h4><div id="vsWet" class="chart"></div></div>` +
    `<div><h4>Humidity · dew point</h4><div id="vsDew" class="chart"></div></div>` +
    `</div>` +
    `<p id="vsReadout" class="readout"></p>` +
    `<div class="vs-actions"><button type="button" class="pill" data-vs-swap>Open ${esc(nameOf(B))}</button>` +
    `<button type="button" class="pill" data-vs-close>Stop comparing</button></div>`;
  const lines = (values) => [
    { values, color: "var(--halo)", width: 5 },
    { values, color: VS_COLOR, width: 2.5 },
  ];
  const t = (arr) => arr.map((v) => (units === "us" ? fmt.tempF(v) : v));
  const tAll = [...t(A.days.hi), ...t(B.days.hi)];
  const dAll = [...t(A.days.dew), ...t(B.days.dew)];
  const charts = [
    ["vsScore", A.days.score, B.days.score, 0, 100, (i) => `scores ${A.days.score[i]} and ${B.days.score[i]}`],
    ["vsTemp", t(A.days.hi), t(B.days.hi), Math.min(...tAll) - 5, Math.max(...tAll) + 5,
      (i) => `highs ${fmt.temp(A.days.hi[i])}° and ${fmt.temp(B.days.hi[i])}°`],
    ["vsWet", A.days.wet, B.days.wet, 0, Math.max(40, ...A.days.wet, ...B.days.wet) + 5,
      (i) => `${A.days.wet[i]}% and ${B.days.wet[i]}% chance of rain`],
    ["vsDew", t(A.days.dew), t(B.days.dew), Math.min(...dAll) - 5, Math.max(...dAll) + 5,
      (i) => `dew points ${fmt.temp(A.days.dew[i])}° and ${fmt.temp(B.days.dew[i])}°`],
  ];
  const say = (i, text) => {
    $("vsReadout").textContent = `${i === TODAY ? "Today, " : ""}${dayName(i)}: ${nameOf(A)} and ${nameOf(B)}, ${text}`;
  };
  for (const [id, a, b, min, max, text] of charts) {
    dailyChart($(id), { label: `${nameOf(A)} and ${nameOf(B)}`, values: a, min, max, height: 130, kind: "line", overlay: lines(b) },
      (i) => say(i, text(i)));
  }
  say(TODAY, charts[0][5](TODAY));
}

// ---------- Compare two places, live ----------
let vsLive = null; // live weather for vsZip: { zip, at, data }, { zip, loading: true } or { zip, error }

async function loadVsLive() {
  const zip = vsZip;
  if (vsLive?.zip === zip && vsLive.loading) return;
  vsLive = { zip, loading: true };
  try {
    const res = await fetch(`/api/now?zip=${zip}`, FRESH);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "Couldn't load live weather. Please try again.");
    if (vsLive?.zip !== zip) return;
    vsLive = { zip, at: Date.now(), data: body };
  } catch (err) {
    if (vsLive?.zip !== zip) return;
    vsLive = { zip, error: err.message === "Failed to fetch" ? "Couldn't reach Fairweather. Check your connection and try again." : err.message };
  }
  if (view !== "year") renderVersus();
}

function renderLiveVersus(box) {
  const A = climate;
  const B = vsClimate && vsClimate !== "loading" && vsClimate.zip === vsZip ? vsClimate : null;
  const mine = live?.zip === A.zip ? live : null;
  // When this place's own live weather is locked or didn't load, the card below says so.
  box.hidden = !liveFree(A.zip) || Boolean(mine?.error);
  if (box.hidden) return;
  const nameOf = (c) => (c.place.city ? `${c.place.city}, ${c.place.state}` : `Zip ${c.zip}`);
  const stop = `<button type="button" class="pill" data-vs-close>Stop comparing</button>`;
  const say = (text, buttons) => {
    delete box.dataset.live;
    box.innerHTML = `${text}<div class="vs-actions">${buttons}</div>`;
  };
  if (B?.error) return say(`<p class="summary">${esc(B.error)}</p>`, stop);
  if (!liveFree(vsZip)) {
    return say(`<p class="plus-kicker">${LOCK_ICON}Fairweather Plus</p><h2 id="vsTitle" class="vs-locked">Compare ${view === "forecast" ? "forecasts" : "live weather"} with ${esc(B ? nameOf(B) : vsZip)}</h2>
      <p class="summary">Free accounts get live weather and forecasts where you are and for their first favorite. Plus shows and compares it for every place.</p>`,
    `<button type="button" class="pill solid" data-plus="live">Get Plus</button>${stop}`);
  }
  if (vsLive?.zip !== vsZip) loadVsLive();
  if (vsLive.error) return say(`<p class="summary">${esc(vsLive.error)}</p>`, `<button type="button" class="pill" data-vs-retry>Try again</button>${stop}`);
  const pair = `${A.zip} ${vsZip} ${view}`;
  if (!B || !mine?.data || !vsLive.data) {
    // A refresh keeps showing the last numbers until the new ones arrive.
    if (box.dataset.live !== pair) say(`<p class="summary">Loading live weather for ${esc(B ? nameOf(B) : vsZip)}…</p>`, stop);
    return;
  }
  const sameCity = A.place.city === B.place.city;
  const side = (c, data) => ({
    live: data,
    name: sameCity && A.place.state === B.place.state ? `${nameOf(c)} ${c.zip}` : nameOf(c),
    short: !c.place.city ? c.zip : !sameCity ? c.place.city : A.place.state === B.place.state ? c.zip : nameOf(c),
    normHi: (date) => c.days.hi[dayIndexOf(date)],
  });
  renderLiveCompare(box, side(A, mine.data), side(B, vsLive.data), { fmt, esc, band, bandColors: BAND_COLORS, aqiInfo, forecast: view === "forecast" });
  box.dataset.live = pair;
}

$("versus").addEventListener("click", (e) => {
  if (e.target.closest("[data-vs-retry]")) {
    loadVsLive();
    return renderVersus();
  }
  if (e.target.closest("[data-vs-close]")) go(climate.zip);
  else if (e.target.closest("[data-vs-swap]") && vsClimate?.zip) go(vsClimate.zip, climate.zip);
});
$("vsBtn").addEventListener("click", () => {
  if (vsZip) return go(climate.zip);
  const form = $("vsForm");
  form.hidden = !form.hidden;
  $("vsBtn").setAttribute("aria-expanded", String(!form.hidden));
  if (!form.hidden) $("vsZip").focus();
});
$("vsMenuBtn").addEventListener("click", () => {
  setMore(false);
  $("vsBtn").click();
});
attachSearch($("vsForm"), $("vsZip"), {
  onPick: ({ zip }) => {
    if (!climate) return;
    $("vsForm").hidden = true;
    $("vsBtn").setAttribute("aria-expanded", "false");
    $("vsZip").value = "";
    go(climate.zip, zip);
  },
});

function setUnits(next, { save = true } = {}) {
  const changed = next !== units;
  units = next;
  localStorage.setItem("units", units);
  document.querySelectorAll(".units button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.units === units)));
  render();
  if (save && changed) onProfileChange.forEach((f) => f());
}

attachSearch($("search"), $("zip"), { onPick: ({ zip }) => go(zip) });
addLocateButton($("search"), async () => {
  $("status").hidden = true;
  try {
    const { zip } = await locateZip();
    localStorage.setItem("locHintOff", "1");
    $("locHint").hidden = true;
    go(zip);
  } catch (err) {
    showStatus(err.message, false);
  }
});
$("locHintUse").addEventListener("click", () => document.querySelector("#search .locate-btn").click());
$("locHintClose").addEventListener("click", () => {
  localStorage.setItem("locHintOff", "1");
  $("locHint").hidden = true;
});

document.querySelectorAll(".units button").forEach((b) => b.addEventListener("click", () => setUnits(b.dataset.units)));

// The home page with no zip opens on the visitor's own zip: from the device's location when they've
// already let this site use it ("Use my location"), otherwise from their IP (via /api/where).
// Only on the first page load: going back to the bare home page later shows the welcome.
let askedWhere = false;
async function openOnLocalZip() {
  askedWhere = true;
  $("welcome").hidden = true;
  $("skeleton").hidden = false;
  let zip = null;
  let fromIp = false;
  if (await locationAllowed()) zip = (await locateZip({ timeout: 6000 }).catch(() => null))?.zip || null;
  if (!zip) zip = localStorage.getItem("lastViewed");
  if (!zip) try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 3000);
    const res = await fetch("/api/where", { signal: ctl.signal });
    clearTimeout(timer);
    if (res.ok) zip = (await res.json()).zip;
    fromIp = Boolean(zip);
  } catch {}
  // Leave it alone if the visitor already searched or navigated meanwhile.
  const now = new URLSearchParams(location.search);
  if (now.has("zip") || now.has("q") || lastZip) return;
  if (zip && /^\d{5}$/.test(zip)) {
    if (fromIp) localStorage.setItem("guessedZip", zip);
    // A guess from the internet connection can be a town or two off: offer the device's location.
    $("locHint").hidden = !fromIp || !("geolocation" in navigator) || localStorage.getItem("locHintOff") === "1";
    history.replaceState(null, "", urlFor(zip)); // the map can ask for the live view without naming a place
    fromUrl();
  } else {
    $("skeleton").hidden = true;
    $("welcome").hidden = false;
  }
}

// ?q=Seattle (the city guides' search box without JavaScript, or a shared link) becomes ?zip=….
async function fromQuery(q) {
  askedWhere = true;
  $("welcome").hidden = true;
  $("skeleton").hidden = false;
  const place = await resolve(q).catch(() => null);
  if (place) {
    history.replaceState(null, "", urlFor(place.zip));
    return fromUrl();
  }
  history.replaceState(null, "", location.pathname);
  fromUrl();
  $("zip").value = q;
  showStatus(`No US city or town called "${q}". Try a zip code, or a name like "Portland, ME".`, false);
}

function fromUrl() {
  const params = new URLSearchParams(location.search);
  const q = params.get("q")?.trim();
  if (q) return fromQuery(q);
  const zip = params.get("zip");
  if (!zip && !askedWhere) return openOnLocalZip();
  const vs = params.get("vs");
  vsZip = vs && /^\d{5}$/.test(vs) && vs !== zip ? vs : null;
  readView(params, zip);
  if (zip && /^\d{5}$/.test(zip)) {
    $("zip").value = zip;
    linkMap(zip);
    if (climate && climate.zip === zip) {
      loadVs();
      render();
    } else load(zip);
  } else {
    climate = null;
    linkMap(null);
    $("results").hidden = true;
    $("skeleton").hidden = true;
    $("status").hidden = true;
    $("welcome").hidden = false;
    document.title = "Fairweather: what the weather is like all year, by zip code";
    renderSaved();
  }
}

window.addEventListener("popstate", fromUrl);
let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(render, 150);
});
// ---------- Accounts (same approach as stackUp: email and password, profile saved in D1) ----------
// The profile is your saved places and units. Signed out, they stay in this browser.
let account = null; // { email } when signed in
let googleOn = false; // Sign in with Google is set up on the server (/api/me says)
let hasPassword = true; // false for an account made with Google, until it sets a password
let acctMode = "login";
let saveTimer = null;
const acctDlg = $("acctDlg");

// A network failure comes back as { status: 0, netError }, never a throw, so a bug in the page can't be
// mistaken for a dropped connection. Safe requests (GET, PUT, sign in, sign out) are tried once more
// after a network failure: iPhones (Safari, Brave) sometimes send a POST on a connection the server
// already closed and give up with "Load failed" instead of retrying it themselves.
async function api(method, url, body) {
  const send = () => fetch("/api" + url, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const retry = method !== "POST" || url === "/login" || url === "/logout";
  let r;
  try {
    r = await send();
  } catch (err) {
    if (!retry) return { status: 0, data: null, netError: err };
    await new Promise((ok) => setTimeout(ok, 400));
    try {
      r = await send();
    } catch (err2) {
      return { status: 0, data: null, netError: err2 };
    }
  }
  const text = await r.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* not our API */
  }
  return { status: r.status, data };
}

const profileNow = () => ({ places: loadSaved(), units });

function accountHeader() {
  $("accountText").textContent = account
    ? `Signed in as ${account.email}. Your places save to your account.`
    : "A free account unlocks:";
  $("account").classList.toggle("signed-in", Boolean(account));
  $("acctGoogle").hidden = Boolean(account) || !googleOn;
  if (!account && googleOn) $("acctGoogle").innerHTML = googleLink();
  $("accountBtn").textContent = account ? "Account" : "Sign in";
  $("account").hidden = false;
  $("signupBtn").hidden = Boolean(account);
  dispatchEvent(new Event("accountchange")); // public/adfree.js
}

// The account's copy wins when it has anything; otherwise it starts from this browser.
function adopt(data) {
  account = { email: data.email };
  hasPassword = data.hasPassword !== false;
  const p = data.profile;
  if (p?.places?.length) {
    localStorage.setItem(SAVED_KEY, JSON.stringify(p.places || []));
    if (p.units) setUnits(p.units, { save: false });
    renderSaved();
    updateSaveButton();
  } else {
    pushNow();
  }
  accountHeader();
  afterSignIn();
}

// Signed up from the "great-day emails" banner (public/nudge.js): save that place, open Favorites and
// turn great-day emails on (public/alerts.js), which sends the confirm email.
function afterSignIn() {
  const after = afterAuth();
  if (!after?.alerts) return;
  setDrawer(true);
  let tries = 0, saved = false;
  const turnOn = () => {
    // The place may still be loading (back from Google, the page starts over).
    if (!saved && climate?.zip === after.alerts) {
      saved = true;
      if (!loadSaved().some((p) => p.zip === after.alerts)) toggleSave();
    }
    const on = document.querySelector('#drawer [data-email="on"]');
    if (on && !on.disabled && !on.closest("[hidden]")) {
      if (on.getAttribute("aria-pressed") !== "true") on.click();
      on.closest(".email-alerts")?.scrollIntoView({ block: "center", behavior: "smooth" });
    } else if (++tries < 20) setTimeout(turnOn, 300);
  };
  setTimeout(turnOn, 300);
}

function pushNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!account) return;
  api("PUT", "/profile", { profile: profileNow() }).then((r) => {
    if (r.status === 401) {
      account = null;
      accountHeader();
    }
  }).catch(() => {});
}
function pushSoon() {
  if (!account) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(pushNow, 800);
}
onProfileChange.push(pushSoon);
addEventListener("pagehide", () => { if (saveTimer) pushNow(); });

const MODES = {
  login: { title: "Sign in", go: "Sign in", email: true, pw: "Password", pwAuto: "current-password",
    lede: "Get your saved places and score settings back on any device.",
    sw: 'No account yet? <button type="button" class="link" data-m="signup">Create one</button>' },
  signup: { title: "Create an account", go: "Create account", email: true, pw: "Password (8 or more characters)", pwAuto: "new-password",
    lede: "Your saved places and score settings will be saved to this account. There is no password reset yet, so keep your password somewhere safe.",
    sw: 'Already have an account? <button type="button" class="link" data-m="login">Sign in</button>' },
  manage: { title: "Your account", go: "Sign out", email: false, pw: null, lede: "",
    sw: '<button type="button" class="link" data-m="password">Change password</button> · <button type="button" class="link" data-m="delete">Delete account</button>' },
  password: { title: "Change password", go: "Change password", email: false, pw: "Current password", pwAuto: "current-password", newPw: true,
    lede: "Other devices will be signed out.", sw: '<button type="button" class="link" data-m="manage">Back</button>' },
  delete: { title: "Delete account", go: "Delete my account", email: false, pw: "Password", pwAuto: "current-password", danger: true,
    lede: "This removes your account and its saved places and settings from our server for good.",
    sw: '<button type="button" class="link" data-m="manage">Back</button>' },
};
function showAcct(m, lede) {
  acctMode = m;
  const c = MODES[m];
  $("acctTitle").textContent = c.title;
  const noPw = !hasPassword && (m === "password" || m === "delete");
  $("acctLede").textContent = m === "manage" ? `Signed in as ${account.email}. Your places and score settings save automatically.`
    : m === "password" && noPw ? "You sign in with Google. Add a password to also sign in with your email."
    : (lede ?? c.lede);
  if (m === "password") $("acctTitle").textContent = noPw ? "Set a password" : c.title;
  $("aSwitch").dataset.mode = m;
  const g = googleOn && (m === "login" || m === "signup");
  $("aGoogle").hidden = !g;
  if (g) $("aGoogle").innerHTML = googleLink() + '<p class="or"><span>or use your email</span></p>';
  $("aEmail").hidden = $("aEmailLbl").hidden = !c.email;
  $("aPw").hidden = $("aPwLbl").hidden = !c.pw || noPw;
  if (c.pw) {
    $("aPwLbl").textContent = c.pw;
    $("aPw").autocomplete = c.pwAuto;
  }
  $("aNewWrap").hidden = !c.newPw;
  $("aGo").textContent = c.go;
  $("aGo").classList.toggle("danger", Boolean(c.danger));
  $("aGo").classList.toggle("solid", !c.danger);
  $("aSwitch").innerHTML = m === "manage" && !hasPassword ? c.sw.replace("Change password", "Set a password") : c.sw;
  $("aErr").textContent = "";
  $("aPw").value = "";
  $("aNew").value = "";
  const first = c.email ? $("aEmail") : c.pw && !noPw ? $("aPw") : $("aGo");
  setTimeout(() => first.focus(), 0);
}
$("aSwitch").addEventListener("click", (e) => {
  const m = e.target.dataset?.m;
  if (m) showAcct(m);
});
$("accountBtn").addEventListener("click", () => {
  showAcct(account ? "manage" : "login");
  acctDlg.showModal();
});
$("signupBtn").addEventListener("click", () => {
  showAcct("signup");
  acctDlg.showModal();
});
$("account").addEventListener("click", (e) => {
  if (!e.target.closest("[data-perk]")) return;
  showAcct("signup");
  acctDlg.showModal();
});
initNudges({
  signedIn: () => Boolean(account),
  accountsOn: () => !$("account").hidden,
  google: () => googleOn,
  openSignup: (lede) => {
    showAcct("signup", lede);
    acctDlg.showModal();
  },
});
$("aCancel").addEventListener("click", () => acctDlg.close());

$("acctForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("aEmail").value.trim();
  const pw = $("aPw").value;
  const err = $("aErr");
  err.textContent = "";
  if (MODES[acctMode].email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { err.textContent = "Enter a valid email address."; return; }
  if (MODES[acctMode].pw && !$("aPw").hidden && !pw) { err.textContent = "Enter your password."; return; }
  if ((acctMode === "signup" && pw.length < 8) || (acctMode === "password" && $("aNew").value.length < 8)) {
    err.textContent = "Use a password of at least 8 characters.";
    return;
  }
  $("aGo").disabled = true;
  try {
    let r;
    if (acctMode === "login") r = await api("POST", "/login", { email, password: pw });
    else if (acctMode === "signup") r = await api("POST", "/signup", { email, password: pw, profile: profileNow() });
    else if (acctMode === "manage") r = await api("POST", "/logout", {});
    else if (acctMode === "password") r = await api("POST", "/password", { password: pw, newPassword: $("aNew").value });
    else r = await api("POST", "/delete-account", { password: pw });
    if (r.status === 0) {
      console.error("account request failed", r.netError);
      err.textContent = acctMode === "signup"
        ? "Couldn't reach the server. Check your connection, then try signing in (your account may already be made)."
        : "Couldn't reach the server. Check your connection and try again.";
      return;
    }
    if (r.status >= 400) {
      err.textContent = r.data?.error || "Something went wrong. Try again.";
      return;
    }
    if (acctMode === "login" || acctMode === "signup") adopt(r.data);
    else if (acctMode === "manage" || acctMode === "delete") {
      // Signing out on a shared computer shouldn't leave your places behind.
      account = null;
      clearTimeout(saveTimer);
      if (acctMode === "manage") {
        localStorage.removeItem(SAVED_KEY);
        renderSaved();
        updateSaveButton();
      }
      accountHeader();
    } else if (acctMode === "password") {
      const added = !hasPassword;
      hasPassword = true;
      showAcct("manage");
      $("aErr").textContent = added ? "Password set. You can now sign in with Google or your email." : "Password changed.";
      return;
    }
    acctDlg.close();
  } catch (e) {
    // A bug in this page, not the connection: you may already be signed in, so say what broke.
    console.error("account dialog failed", e);
    err.textContent = `Something went wrong on this page (${e?.message || e}). Reload and check if you're signed in.`;
  } finally {
    $("aGo").disabled = false;
  }
});

// Turn accounts on only when the API answers like ours does.
api("GET", "/me").then((r) => {
  googleOn = Boolean(r.data?.google);
  if (r.status === 200 && r.data?.email) {
    // A bug while applying the profile mustn't hide the account: you're still signed in.
    try {
      adopt(r.data);
    } catch (e) {
      console.error("applying your account's profile failed", e);
      account = { email: r.data.email };
      accountHeader();
    }
  } else if (r.status === 200 && r.data && "email" in r.data) accountHeader();
  else $("account").hidden = true;
}).catch(() => { $("account").hidden = true; });

setUnits(units, { save: false });
// Links from the other pages' sidebar: /#places opens the drawer,
// /#signin, /#signup and /#account the account dialog. Read before fromUrl(), which can swap the
// address for a place's ?zip= (dropping the #) before this runs.
const wantOnLoad = location.hash.slice(1);
// Sign in with Google came back with a problem (worker/accounts.js): say it in the sign-in box.
const googleError = new URLSearchParams(location.search).get("gerr");
if (googleError) {
  const u = new URL(location.href);
  u.searchParams.delete("gerr");
  history.replaceState(null, "", u.pathname + u.search + u.hash);
}
fromUrl();
{
  const want = wantOnLoad;
  if (want === "places" || want === "top") setDrawer(true);
  else if (want === "signin" || want === "signup" || want === "account") {
    // From the sidebar on other pages: open the drawer and the account dialog once we know who's signed in.
    setDrawer(true);
    api("GET", "/me").then((r) => {
      googleOn = Boolean(r.data?.google);
      showAcct(r.data?.email ? "manage" : want === "signup" ? "signup" : "login");
      if (googleError && !r.data?.email) $("aErr").textContent = googleError;
      acctDlg.showModal();
    }).catch(() => {});
  }
  if (want) history.replaceState(null, "", location.pathname + location.search);
}
