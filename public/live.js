// Live view for a zip: current conditions, the next 24 hours and the next 7 days, each set against
// what's typical for the date, with a picture for each reading. Data comes from /api/now (National
// Weather Service, metric units). The moving sky behind it is public/sky.js.
import { band, canScore, forecastInputs, niceScore } from "./score.js?v=9";
import { moonPath, moonPhase } from "./sky.js?v=4";
import { liveSourcesHtml } from "./sources.js?v=3";

export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// WMO weather codes: a plain label and which icon to draw.
const CODES = [
  [[0], "Clear", "clear"],
  [[1], "Mostly clear", "clear"],
  [[2], "Partly cloudy", "partly"],
  [[3], "Cloudy", "cloud"],
  [[45, 48], "Fog", "fog"],
  [[51, 53, 55], "Drizzle", "rain"],
  [[56, 57], "Freezing drizzle", "rain"],
  [[61], "Light rain", "rain"],
  [[63], "Rain", "rain"],
  [[65], "Heavy rain", "rain"],
  [[66, 67], "Freezing rain", "rain"],
  [[71], "Light snow", "snow"],
  [[73], "Snow", "snow"],
  [[75], "Heavy snow", "snow"],
  [[77], "Snow grains", "snow"],
  [[80, 81], "Showers", "rain"],
  [[82], "Heavy showers", "rain"],
  [[85, 86], "Snow showers", "snow"],
  [[95], "Thunderstorms", "storm"],
  [[96, 99], "Thunderstorms with hail", "storm"],
];
export function weather(code) {
  const hit = CODES.find(([codes]) => codes.includes(code));
  return hit ? { label: hit[1], kind: hit[2] } : { label: "—", kind: "cloud" };
}

let uid = 0; // for the gradients and clip paths inside each drawing
// Filled weather icons. code picks heavier rain; the colors come from styles.css (--ic1, --ic2, --flake).
export function icon(kind, isDay = 1, code = 0) {
  const id = `c${uid++}`;
  const cloud = (x, y, k, dark) => `<path transform="translate(${x} ${y}) scale(${k})" fill="url(#${id}${dark ? "d" : ""})" d="M11 34h27a10 10 0 0 0 1.6-19.9A14 14 0 0 0 12.7 14.2 10 10 0 0 0 11 34z"/>`;
  const defs = `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop stop-color="var(--ic1)"/><stop offset="1" stop-color="var(--ic2)"/></linearGradient><linearGradient id="${id}d" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#8d9db3"/><stop offset="1" stop-color="#66768c"/></linearGradient></defs>`;
  const sun = (x, y, r) => `<g stroke="#ffb31a" stroke-width="${r * 0.3}" stroke-linecap="round">${[0, 45, 90, 135, 180, 225, 270, 315].map((a) => { const c = Math.cos(a * Math.PI / 180), s = Math.sin(a * Math.PI / 180); return `<path d="M${x + c * r * 1.45} ${y + s * r * 1.45}L${x + c * r * 1.85} ${y + s * r * 1.85}"/>`; }).join("")}</g><circle cx="${x}" cy="${y}" r="${r}" fill="#ffc531"/>`;
  const moon = (x, y, r) => `<path transform="translate(${x} ${y}) scale(${r / 10})" fill="#f3d983" d="M3-10A10 10 0 1 0 10 3 8 8 0 0 1 3-10z"/>`;
  const drops = (n, long) => Array.from({ length: n }, (_, i) => `<path d="M${17 + i * 8} 37.5l${long ? -3 : -2} ${long ? 7 : 5}" stroke="#4aa3ff" stroke-width="2.8" stroke-linecap="round"/>`).join("");
  const flakes = [16, 25, 34].map((x, i) => `<circle cx="${x}" cy="${i % 2 ? 44 : 40}" r="2.2" fill="var(--flake)"/>`).join("");
  const body = {
    clear: () => (isDay ? sun(25, 25, 10) : moon(25, 25, 14)),
    partly: () => (isDay ? sun(18, 17, 8) : moon(18, 16, 9)) + cloud(7, 13, 0.85),
    cloud: () => cloud(12, 1, 0.72, 1) + cloud(0, 8, 0.9),
    rain: () => cloud(1, 1, 0.95, 1) + drops(3, [63, 65, 82].includes(code)),
    snow: () => cloud(1, 1, 0.95) + flakes,
    storm: () => cloud(1, 1, 0.95, 1) + '<path d="M27 29l-7 9h5l-3 9 9-11h-5l4-7z" fill="#ffc531"/>',
    fog: () => cloud(3, -3, 0.88) + '<path d="M10 34h30M14 40h26M10 46h22" stroke="var(--ic2)" stroke-width="2.8" stroke-linecap="round"/>',
  }[kind]();
  return `<svg class="wx" viewBox="0 0 50 50" aria-hidden="true">${defs}${body}</svg>`;
}


const hourOf = (iso) => Number(iso.slice(11, 13));
export const hourText = (h) => (h === 0 ? "12 AM" : h === 12 ? "12 PM" : h < 12 ? `${h} AM` : `${h - 12} PM`);
export function timeText(iso) {
  const h = hourOf(iso);
  const m = iso.slice(14, 16);
  return `${h % 12 || 12}:${m} ${h < 12 ? "AM" : "PM"}`;
}
export function dateParts(iso) {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return { y, m: m - 1, d, wd: new Date(Date.UTC(y, m - 1, d)).getUTCDay() };
}
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const compass = (deg) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];

// The share (%) of sorted values below v, counting half of any ties.
export function percentBelow(sorted, v) {
  const below = sorted.filter((x) => x < v).length;
  const same = sorted.filter((x) => x === v).length;
  return Math.round(((below + same / 2) / sorted.length) * 100);
}
// "84%", staying off 0 and 100, which would claim too much.
const share = (p) => `${Math.max(1, Math.min(99, p))}%`;
const season = (m, d) => `${d <= 10 ? "early" : d <= 20 ? "mid" : "late"}${d > 10 && d <= 20 ? "-" : " "}${MONTH_LONG[m]}`;
const MONTH_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const cap = (s) => s[0].toUpperCase() + s.slice(1);

// Today's score against a typical day here (the bar) and against US cities today and the same time of
// year here (the two boxes). range: 21 scores, every 5th percentile of this time of year.
function compareHtml({ day, score, typical, range, cities, date, city, note, bandColors, esc }) {
  const gap = score - typical;
  const usual = gap >= 5 ? "better than usual" : gap <= -5 ? "worse than usual" : "about usual";
  const word = band(score);
  const joiner = (score >= 60) === (gap >= 5) || Math.abs(gap) < 5 ? "" : "but ";
  const at = (v) => Math.max(0, Math.min(100, v));
  const lo = range ? range[2] : null; // 10th to 90th percentile
  const hi = range ? range[18] : null;
  const label = (cls, v, text) => `<span class="cmp-lab ${cls}" style="left:clamp(34px, ${at(v)}%, calc(100% - 34px))">${text}</span>`;
  const boxes = [];
  if (cities?.length >= 40) {
    boxes.push(`<div><span>Nicer than</span><b>${share(percentBelow(cities, score))}</b><span>of big US cities ${day}</span></div>`);
  }
  if (range) {
    boxes.push(`<div><span>Nicer than</span><b>${share(percentBelow(range, score))}</b><span>of ${season(date.m, date.d)} days in ${esc(city)}</span></div>`);
  }
  return `<div class="cmp">
    <div class="cmp-top"><div class="cmp-num" style="background:${bandColors[word]}">${score}</div>
      <div><strong>${word} ${day}, ${joiner}${usual}</strong><span>${Math.abs(gap) < 1 ? "The same as" : `${Math.abs(gap)} point${Math.abs(gap) === 1 ? "" : "s"} ${gap > 0 ? "above" : "below"}`} a typical ${MONTH_SHORT[date.m]} ${date.d} here</span><span>${note}</span></div></div>
    <div class="cmp-track" role="img" aria-label="${cap(day)} scores ${score}. A typical ${MONTH_SHORT[date.m]} ${date.d} scores ${typical}${range ? `, and most days this time of year score ${lo} to ${hi}` : ""}.">
      ${range ? `<i class="cmp-fade" style="left:0;width:${lo}%"></i><i class="cmp-fade" style="left:${hi}%;right:0"></i>` : ""}
      <i class="cmp-tick" style="left:${at(typical)}%"></i><i class="cmp-dot" style="left:${at(score)}%;background:${bandColors[word]}"></i>
      ${label("top", score, `<b>${cap(day)} ${score}</b>`)}${label("bottom", typical, `Typical ${typical}`)}
    </div>
    ${range ? `<p class="cmp-usual">Full color: most days this time of year, ${lo} to ${hi}</p>` : ""}
    ${boxes.length ? `<div class="cmp-stats">${boxes.join("")}</div>` : ""}
  </div>`;
}

const polar = (cx, cy, r, deg) => [cx + r * Math.cos((deg * Math.PI) / 180), cy + r * Math.sin((deg * Math.PI) / 180)].map((v) => +v.toFixed(2));
const arc = (cx, cy, r, a, b) => { const [x1, y1] = polar(cx, cy, r, a), [x2, y2] = polar(cx, cy, r, b); return `M${x1} ${y1}A${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${x2} ${y2}`; };

// A half-circle dial in bands, with the number inside: UV and air quality.
function dial(value, max, bands, text) {
  let from = 0;
  const at = (v) => 180 + (Math.min(v, max) / max) * 180;
  const parts = bands.map((b) => { const to = Math.min(b.to, max), d = from < max ? arc(60, 58, 46, at(from) + 2.5, at(to) - 2.5) : ""; from = to; return `<path d="${d}" stroke="${b.solid}"/>`; }).join("");
  const [x, y] = polar(60, 58, 46, Math.max(184, Math.min(356, at(value))));
  return `<svg class="g dial" viewBox="0 0 120 68" role="img" aria-label="${text}"><g fill="none" stroke-width="9" stroke-linecap="round">${parts}</g><circle cx="${x}" cy="${y}" r="7.5" class="knob"/><text x="60" y="58" text-anchor="middle">${text}</text></svg>`;
}

// ctx: { fmt, days (typical year), dayIndexOf, scoreRange (worker/climate.js), city, national (/api/national), band,
//        bandColors, tempColor, aqiInfo, dewFeel, windFeel, cloudFeel, uvFeel, uvBands, aqiBands, esc }
export function renderLive(el, live, ctx) {
  const { fmt, days, esc } = ctx;
  const deg = (c) => `${fmt.temp(c)}°`;
  const cur = live.current, D = live.days, H = live.hours;
  const wx = weather(cur.code);
  const k0 = ctx.dayIndexOf(D.date[0]);
  const date = dateParts(D.date[0]);
  // Late at night the forecast has dropped today, so the first day is tomorrow: say so.
  const day = live.today && D.date[0] > live.today ? "tomorrow" : "today";
  const diff = fmt.temp(D.hi[0]) - fmt.temp(days.hi[k0]);
  const vs = Math.abs(diff) <= 2 ? "about normal" : `${Math.abs(diff)}° ${diff > 0 ? "warmer" : "cooler"} than normal`;
  const dayScore = (i) => (canScore(D, i) ? niceScore(forecastInputs(D, i)) : null);

  const todayScore = dayScore(0);

  // ----- right now -----
  const nowCard = `<section class="card live-now" aria-labelledby="liveNowTitle">
    <h2 class="label" id="liveNowTitle"><span class="live-dot" aria-hidden="true"></span>Right now</h2>
    <div class="now-wrap"><div class="now-main">
      <div class="now-temp">${icon(wx.kind, cur.isDay, cur.code)}<span>${deg(cur.temp)}</span></div>
      <div class="now-cond">${esc(wx.label)}</div>
      <div class="now-hl">${day === "tomorrow" ? "Tomorrow H" : "H"} ${deg(D.hi[0])} · L ${deg(D.lo[0])} · Feels like ${deg(cur.feels)}</div>
    </div><div class="now-side">${todayScore == null ? `<div class="now-normal"><strong>${esc(cap(vs))}</strong><span>Normal high ${deg(days.hi[k0])}, low ${deg(days.lo[k0])}</span></div>` : compareHtml({
      day, score: todayScore, typical: days.score[k0], range: ctx.scoreRange?.[Math.min(51, Math.floor(k0 / 7))],
      cities: ctx.national?.days[D.date[0]], date, city: ctx.city, note: `High ${vs} (${deg(days.hi[k0])})`, bandColors: ctx.bandColors, esc,
    })}</div></div></section>`;

  // ----- next 24 hours: the temperature as a line, the chance of rain as bars -----
  const temps = (H.temp || []).map((t, i) => (i ? t : cur.temp) ?? cur.temp);
  const tMin = Math.min(...temps), tMax = Math.max(...temps), n = temps.length;
  const PLOT = 84;
  const yOf = (t) => 26 + (1 - (t - tMin) / (tMax - tMin || 1)) * (PLOT - 32);
  const pts = temps.map((t, i) => [i * 10 + 5, yOf(t)]);
  let line = n ? `M0 ${pts[0][1]}L${pts[0]}` : "";
  for (let i = 1; i < n; i++) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; line += `C${x0 + 5} ${y0} ${x1 - 5} ${y1} ${x1} ${y1}`; }
  if (n) line += `L${n * 10} ${pts[n - 1][1]}`;
  const grad = temps.map((t, i) => `<stop offset="${((i + 0.5) / n).toFixed(3)}" stop-color="${ctx.tempColor(t)}"/>`).join("");
  const wet = (H.pop || []).some((p) => p >= 20), snowy = (H.code || []).filter((c) => weather(c).kind === "snow").length > n / 4;
  const hourCard = n < 2 ? "" : `<section class="card live-hours" aria-labelledby="liveHoursTitle">
    <h2 class="label" id="liveHoursTitle"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>Next 24 hours</h2>
    <div class="hscroll" tabindex="0" role="region" aria-labelledby="liveHoursTitle"><div class="hplot">
      <svg class="g hline" viewBox="0 0 ${n * 10} ${PLOT}" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="hg" gradientUnits="userSpaceOnUse" x1="0" x2="${n * 10}">${grad}</linearGradient></defs>
        <path d="${line}L${n * 10} ${PLOT}L0 ${PLOT}z" fill="url(#hg)" opacity="0.2"/><path d="${line}" fill="none" stroke="url(#hg)" stroke-width="3.5" vector-effect="non-scaling-stroke"/></svg>
      <ol class="hours2${wet ? "" : " dry"}" aria-label="Hourly forecast">${H.time.map((t, i) => {
        const p = H.pop[i] ?? 0;
        return `<li class="${i ? "" : "now"}"><span class="h-time">${i ? hourText(hourOf(t)) : "Now"}</span>${icon(weather(H.code[i]).kind, H.isDay[i], H.code[i])}
          <span class="h-plot"><b style="top:${(yOf(temps[i]) - 25).toFixed(1)}px">${deg(temps[i])}</b>${i ? "" : `<i style="top:${yOf(temps[0]).toFixed(1)}px"></i>`}</span>
          ${wet ? `<span class="h-bar"><i style="height:${p}%"></i></span><span class="h-pop">${p >= 10 ? `${p}%` : ""}</span>` : ""}</li>`;
      }).join("")}</ol></div></div>
    ${wet ? `<p class="note"><span class="r-key"></span> Chance of ${snowy ? "snow" : "rain"} each hour</p>` : ""}
  </section>`;

  // ----- 7 days -----
  const normals = D.date.map(ctx.dayIndexOf);
  const all = [...D.hi, ...D.lo, ...normals.flatMap((k) => [days.hi[k], days.lo[k]])];
  const min = Math.min(...all), max = Math.max(...all), pct = (v) => +(((v - min) / (max - min || 1)) * 100).toFixed(1);
  const weekCard = `<section class="card live-week" aria-labelledby="liveWeekTitle">
    <h2 class="label" id="liveWeekTitle"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>7-day forecast</h2>
    <ol class="week">${D.date.map((d, i) => {
      const w = weather(D.code[i]), k = normals[i], p = dateParts(d), s = dayScore(i), pop = D.pop[i];
      const nat = ctx.national?.days[d];
      const title = `Nice weather score ${s} (${band(s ?? 0)}). Typical for ${MONTH_SHORT[p.m]} ${p.d}: ${days.score[k]}${nat?.length >= 40 ? `. Nicer than ${share(percentBelow(nat, s))} of big US cities that day` : ""}`;
      return `<li><span class="d-name">${i === 0 && day === "today" ? "Today" : WEEKDAYS[dateParts(d).wd]}</span><span class="d-icon" title="${esc(w.label)}">${icon(w.kind, 1, D.code[i])}<small>${pop >= 20 ? `${pop}%` : ""}</small></span>
        <span class="d-lo">${deg(D.lo[i])}</span><span class="d-bar" title="Normal ${deg(days.lo[k])} to ${deg(days.hi[k])}"><i class="d-norm" style="left:${pct(days.lo[k])}%;right:${100 - pct(days.hi[k])}%"></i><i class="d-range" style="left:${pct(D.lo[i])}%;right:${100 - pct(D.hi[i])}%;background:linear-gradient(90deg,${ctx.tempColor(D.lo[i])},${ctx.tempColor(D.hi[i])})"></i></span>
        <span class="d-hi">${deg(D.hi[i])}</span>${s == null ? "<span></span>" : `<span class="score-pill" style="background:${ctx.bandColors[band(s)]}" title="${esc(title)}">${s}</span>`}</li>`;
    }).join("")}</ol>
    <p class="note"><span class="d-key"></span> Typical range for the date · score is the day's nice weather score</p></section>`;

  // ----- sun and moon -----
  const minuteOf = (iso) => Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16));
  const up = minuteOf(D.sunrise[0]), down0 = minuteOf(D.sunset[0]), down = down0 < up ? down0 + 1440 : down0; // Alaska's June sunsets come after midnight
  const at = minuteOf(live.time), noon = (up + down) / 2;
  const X = (m) => 10 + (m / 1440) * 300;
  // A sun path that crosses the horizon at the real sunrise and sunset.
  const c0 = Math.cos((((down - up) / 2) / 1440) * 2 * Math.PI);
  const rise = (m) => ((Math.cos(((m - noon) / 1440) * 2 * Math.PI) - c0) / (1 - c0)) * 56;
  const deep = -rise(noon + 720) || 1;
  const Y = (m) => { const v = rise(m); return 74 - (v > 0 ? v : (v / deep) * 22); }; // below the horizon it flattens to stay in the picture
  const path = (a, b) => { let p = ""; for (let m = a; ; m = Math.min(b, m + 20)) { p += `${p ? "L" : "M"}${X(m).toFixed(1)} ${Y(m).toFixed(1)}`; if (m >= b) return p; } };
  const lit = down - up, oneWay = lit >= 1439; // worker/nws.js sends 12:00 AM to 11:59 PM when the sun doesn't rise or doesn't set
  const isDay = Boolean(cur.isDay), left = (((isDay ? down : up) - at) % 1440 + 1440) % 1440;
  const hm = (m) => `${Math.floor(m / 60)}h ${m % 60}m`;
  const phase = moonPhase(live.time), full = Math.round(((1 - Math.cos(phase * 2 * Math.PI)) / 2) * 100);
  const phaseName = ["New moon", "Waxing crescent", "First quarter", "Waxing gibbous", "Full moon", "Waning gibbous", "Last quarter", "Waning crescent"][Math.round(phase * 8) % 8];
  const sunCard = `<section class="card live-sun" aria-labelledby="sunTitle">
    <h2 class="label" id="sunTitle"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18h18M6 18a6 6 0 0 1 12 0M12 5v3M4.5 9.500l2 2M19.5 9.500l-2 2"/></svg>Sun and moon</h2>
    ${oneWay ? `<p class="summary">The sun ${isDay ? "stays up" : "stays below the horizon"} all day.</p>` : `<svg class="g sunpath" viewBox="0 0 320 100" role="img" aria-label="Sunrise ${timeText(D.sunrise[0])}, sunset ${timeText(D.sunset[0])}">
      <defs><linearGradient id="sg" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#ffc531" stop-opacity="0.5"/><stop offset="1" stop-color="#ffc531" stop-opacity="0.04"/></linearGradient></defs>
      <path d="${path(up, down)}z" fill="url(#sg)"/>
      <path d="${path(0, up)}" class="under"/><path d="${path(down, 1440)}" class="under"/>
      <path d="${path(up, down)}" class="over"/><path d="M4 74H316" class="horizon"/>
      <circle cx="${X(at)}" cy="${Y(at)}" r="13" fill="${isDay ? "#ffc531" : "currentColor"}" opacity="0.25"/><circle cx="${X(at)}" cy="${Y(at)}" r="7.5" class="${isDay ? "sundot" : "sundot off"}"/>
    </svg>
    <div class="sunrow"><div><span>Sunrise</span><b>${timeText(D.sunrise[0])}</b></div><div><span>Daylight</span><b>${hm(lit)}</b></div><div><span>Sunset</span><b>${timeText(D.sunset[0])}</b></div></div>`}
    <div class="moonrow"><svg class="g" viewBox="0 0 44 44" aria-hidden="true"><circle cx="22" cy="22" r="19" class="moon-off"/><path d="${moonPath(22, 22, 19, phase)}" class="moon-on"/><g fill="#8b97b5" opacity="0.3"><circle cx="16" cy="17" r="3.5"/><circle cx="27" cy="25" r="4.5"/><circle cx="19" cy="31" r="2.5"/></g></svg>
      <p><b>${phaseName}</b><span>${full}% lit tonight</span></p>${oneWay ? "" : `<p class="r"><b>${hm(left)}</b><span>until ${isDay ? "sunset" : "sunrise"}</span></p>`}</div></section>`;

  // ----- wind -----
  const wind = cur.wind ?? 0, gust = Math.max(cur.gust ?? 0, wind);
  const calm = cur.dir == null || fmt.wind(wind) === 0; // no direction to point to
  const from = calm ? "No steady direction" : `From the ${compass(cur.dir)}`;
  const toward = ((cur.dir ?? 0) + 180) % 360;
  const ticks = Array.from({ length: 72 }, (_, i) => { const a = i * 5; return Math.min(a % 90, 90 - (a % 90)) < 9 ? "" : `<path d="M${polar(80, 80, 66, a)}L${polar(80, 80, a % 30 ? 70 : 72, a)}"/>`; }).join("");
  const mph = (v) => Math.min(100, (v / 1.609 / 50) * 100);
  const windCard = `<section class="card live-wind" aria-labelledby="windTitle2">
    <h2 class="label" id="windTitle2"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8h11a3 3 0 1 0-3-3M3 12h16a3 3 0 1 1-3 3M3 16h8"/></svg>Wind</h2>
    <div class="windrow"><svg class="g compass" viewBox="0 0 160 160" role="img" aria-label="Wind ${fmt.wind(wind)} ${fmt.windUnit()}. ${from}">
      <circle cx="80" cy="80" r="69" class="cring"/><g class="cticks">${ticks}</g>
      <g class="cdir"><text x="80" y="17">N</text><text x="149" y="85">E</text><text x="80" y="154">S</text><text x="11" y="85">W</text></g>
      ${calm ? "" : `<g transform="rotate(${toward} 80 80)" class="carrow"><path d="M80 134V112M80 48V32"/><path d="M80 18l-9 17h18z" class="head"/><circle cx="80" cy="136" r="4.5"/></g>`}
      <text x="80" y="86" class="cnum">${fmt.wind(wind)}</text><text x="80" y="102" class="cunit">${fmt.windUnit()}</text></svg>
      <div class="windfacts"><p><b>${cap(ctx.windFeel(wind))}</b><span>${from}</span></p>
        <div class="wbar"><span>Steady</span><i><u style="width:${mph(wind)}%"></u></i><b>${fmt.wind(wind)}</b></div>
        <div class="wbar gust"><span>Gusts</span><i><u style="width:${mph(gust)}%"></u></i><b>${fmt.wind(gust)}</b></div></div></div></section>`;

  // ----- six small ones -----
  const F = (c) => (c * 9) / 5 + 32;
  const tx = (c) => Math.max(3, Math.min(97, ((F(c) - 0) / 105) * 100));
  const gapF = fmt.temp(cur.feels) - fmt.temp(cur.temp);
  const feels = `<div class="g therm"><div class="tbar"></div><i class="air" style="left:${tx(cur.temp)}%"></i><i class="fl" style="left:${tx(cur.feels)}%"></i></div>`;
  const hum = Math.round(cur.rh ?? 0), cover = Math.round(cur.cloud ?? 0);
  const wy = 66 - (hum / 100) * 58;
  const drop = `<svg class="g drop" viewBox="0 0 56 72" aria-hidden="true"><defs><clipPath id="dc"><path d="M28 4s22 25 22 41a22 22 0 0 1-44 0C6 29 28 4 28 4z"/></clipPath></defs>
    <g clip-path="url(#dc)"><rect width="56" height="72" class="dempty"/><path d="M0 ${wy}q7-5 14 0t14 0 14 0 14 0V72H0z" fill="#8cc8ff"/><path d="M0 ${wy + 4}q7 5 14 0t14 0 14 0 14 0V72H0z" fill="#3b8ef0"/></g><path d="M28 4s22 25 22 41a22 22 0 0 1-44 0C6 29 28 4 28 4z" class="dline"/></svg>`;
  // A patch of sky with as many of its ten parts clouded over as the reading says.
  const gray = cover >= 80 && cur.isDay;
  const spots = [[24, 40], [92, 38], [58, 46], [112, 24], [8, 24], [74, 20], [40, 22], [100, 52], [16, 54], [60, 8]];
  const cid = `k${uid++}`;
  const clouds = `<svg class="g skybox" viewBox="0 0 120 60" aria-hidden="true"><defs><clipPath id="${cid}"><rect width="120" height="60" rx="12"/></clipPath><linearGradient id="${cid}s" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${gray ? "#8fa3b8" : cur.isDay ? "#3b8ddb" : "#141f49"}"/><stop offset="1" stop-color="${gray ? "#b9c7d5" : cur.isDay ? "#8cc4f2" : "#33477f"}"/></linearGradient></defs>
    <g clip-path="url(#${cid})"><rect width="120" height="60" fill="url(#${cid}s)"/>${cover >= 90 ? "" : cur.isDay ? '<circle cx="84" cy="22" r="11" fill="#ffd34d"/>' : '<g fill="#fff"><circle cx="20" cy="14" r="1.2"/><circle cx="48" cy="28" r="1"/><circle cx="70" cy="10" r="1.2"/><circle cx="104" cy="40" r="1"/><circle cx="34" cy="44" r="1"/></g><circle cx="88" cy="20" r="8" fill="#eef2ff"/>'}
    ${spots.slice(0, Math.round(cover / 10)).map(([x, y], i) => `<g fill="${cur.isDay ? ["#fff", "#e6edf5", "#d5dfea"][i % 3] : ["#8c9abb", "#7988ab", "#6a799d"][i % 3]}"><circle cx="${x}" cy="${y}" r="12"/><circle cx="${x - 13}" cy="${y + 4}" r="8"/><circle cx="${x + 13}" cy="${y + 3}" r="9"/></g>`).join("")}</g></svg>`;
  const snow = D.snow[0] >= 0.5;
  const amount = snow ? D.snow[0] / 25 : D.precip[0] / 25; // the tube is full at 1 inch of rain or 10 of snow
  const tube = `<svg class="g tube" viewBox="0 0 56 72" aria-hidden="true"><path d="M12 6v50a12 12 0 0 0 12 12h8a12 12 0 0 0 12-12V6" class="dempty"/><g clip-path="inset(0)"><path d="M14 ${64 - Math.min(1, amount) * 54}h28V56a10 10 0 0 1-10 10h-8a10 10 0 0 1-10-10z" fill="${snow ? "#b9d2ee" : "#3b8ef0"}"${amount ? "" : ' opacity="0"'}/></g><path d="M8 6h4v50a12 12 0 0 0 12 12h8a12 12 0 0 0 12-12V6h4M44 20h-7M44 32h-7M44 44h-7" class="dline"/></svg>`;
  const uv = (cur.isDay ? cur.uv : D.uv[0]) ?? 0;
  const aqi = live.aqi;
  const tile = (name, art, value, sub, cls = "") => `<div class="gt ${cls}"><h3>${name}</h3>${art}<p>${value ? `<b>${value}</b>` : ""}<span>${esc(sub)}</span></p></div>`;
  const tiles = `<section class="live-tiles" aria-label="Current conditions">
    ${tile("Feels like", feels, deg(cur.feels), Math.abs(gapF) < 2 ? "Same as the air" : `${Math.abs(gapF)}° ${gapF < 0 ? "colder than the air, from the wind" : "warmer than the air, from humidity"}`, "col")}
    ${tile("Humidity", drop, `${hum}%`, `Dew point ${deg(cur.dew)}, ${ctx.dewFeel(cur.dew)}`)}
    ${tile("Clouds", clouds, `${cover}%`, cap(ctx.cloudFeel(cover)), "col")}
    ${tile(`${snow ? "Snow" : "Rain"} ${day}`, tube, snow ? fmt.snow(D.snow[0]) : fmt.precip(D.precip[0], 2), D.pop[0] >= 5 ? `${D.pop[0]}% chance` : "None expected")}
    ${tile("UV index", dial(uv, 12, ctx.uvBands, Math.round(uv)), "", `${cap(ctx.uvFeel(uv))}, ${cur.isDay ? `peaks at ${Math.round(D.uv[0])} ${day}` : `${day}'s peak`}`, "col mid")}
    ${aqi == null ? tile("Air quality", "", "—", "No reading here", "col") : tile("Air quality", dial(aqi, 250, ctx.aqiBands, Math.round(aqi)), "", ctx.aqiInfo(aqi).label, "col mid")}
  </section>`;

  el.innerHTML = `<div class="live-grid">${nowCard}${hourCard}${weekCard}<div class="stack">${sunCard}${windCard}</div>${tiles}</div>
    <p class="live-foot">${live.time ? `Updated ${timeText(live.time)} local time` : ""}</p>
    ${liveSourcesHtml(live, { us: ctx.us, esc, clock: timeText, normals: ctx.sources })}`;
}
