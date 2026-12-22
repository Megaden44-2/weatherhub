// Live view for a zip: current conditions, the next 24 hours and the next 7 days, each set against
// what's typical for the date. Data comes from /api/now (National Weather Service, metric units).
import { band, canScore, forecastInputs, niceScore } from "./score.js?v=7";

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

const CLOUD = '<path class="i-cloud" d="M7.5 19h9.5a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 7 11.2 3.9 3.9 0 0 0 7.5 19z"/>';
const SMALL_CLOUD = '<path class="i-cloud" d="M7.5 16h9.5a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 7 8.2 3.9 3.9 0 0 0 7.5 16z"/>';
// Small weather icons in the site's line style; the sun and moon get a touch of colour.
export function icon(kind, isDay = 1) {
  const sun = (cx, cy, r) =>
    `<g class="i-sun"><circle cx="${cx}" cy="${cy}" r="${r}"/>` +
    [0, 45, 90, 135, 180, 225, 270, 315].map((a) => {
      const t = (a * Math.PI) / 180;
      const p = (k) => [cx + Math.cos(t) * r * k, cy + Math.sin(t) * r * k].map((v) => v.toFixed(1));
      const [x1, y1] = p(1.55);
      const [x2, y2] = p(2.05);
      return `<path d="M${x1} ${y1}L${x2} ${y2}"/>`;
    }).join("") + "</g>";
  const moon = (cx, cy, r) => `<path class="i-moon" d="M${cx + r * 0.3} ${cy - r}a${r} ${r} 0 1 0 ${r * 0.7} ${r * 1.45}A${r * 0.8} ${r * 0.8} 0 0 1 ${cx + r * 0.3} ${cy - r}z"/>`;
  let body;
  switch (kind) {
    case "clear":
      body = isDay ? sun(12, 12, 4.2) : moon(11, 12, 6.5);
      break;
    case "partly":
      body = (isDay ? sun(8.5, 8, 3) : moon(8, 7.5, 4)) + CLOUD;
      break;
    case "rain":
      body = SMALL_CLOUD + '<path class="i-rain" d="M9 18.5l-1 2.5M13 18.5l-1 2.5M17 18.5l-1 2.5"/>';
      break;
    case "snow":
      body = SMALL_CLOUD + '<g class="i-snow"><circle cx="8.5" cy="19.5" r="1"/><circle cx="12.5" cy="21" r="1"/><circle cx="16.5" cy="19.5" r="1"/></g>';
      break;
    case "storm":
      body = SMALL_CLOUD + '<path class="i-bolt" d="M13 15.5l-2.5 3.8h3l-2 3.7"/>';
      break;
    case "fog":
      body = '<path class="i-cloud" d="M4 9h16M6 13h12M4 17h16"/>';
      break;
    default:
      body = CLOUD;
  }
  return `<svg class="wx" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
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

// ctx: { fmt, days (typical year), dayIndexOf, scoreRange (worker/climate.js), city, national (/api/national), band,
//        bandColors, tempColor, aqiInfo, dewFeel, windFeel, cloudFeel, uvFeel, esc, cToF, kmhToMph }
export function renderLive(el, live, ctx) {
  const { fmt, days, esc } = ctx;
  const deg = (c) => `${fmt.temp(c)}°`;
  const cur = live.current;
  const wx = weather(cur.code);
  const D = live.days;
  const todayIdx = ctx.dayIndexOf(D.date[0]);
  const today = dateParts(D.date[0]);
  // Late at night the forecast has dropped today, so the first day is tomorrow: say so.
  const day = live.today && D.date[0] > live.today ? "tomorrow" : "today";
  const normHi = days.hi[todayIdx];
  const normLo = days.lo[todayIdx];

  // How today's forecast high compares with a typical day like it.
  const diff = fmt.temp(D.hi[0]) - fmt.temp(normHi);
  const vsNormal = Math.abs(diff) <= 2
    ? "about normal"
    : `${Math.abs(diff)}° ${diff > 0 ? "warmer" : "cooler"} than normal`;

  const dayScore = (i) => (canScore(D, i) ? niceScore(forecastInputs(D, i)) : null);
  const pill = (s, title) =>
    (s == null ? `<span></span>` : `<span class="score-pill" style="background:${ctx.bandColors[ctx.band(s)]}" title="${esc(title)}">${s}</span>`);
  const todayScore = dayScore(0);
  const typicalToday = days.score[todayIdx];

  const vsText = vsNormal[0].toUpperCase() + vsNormal.slice(1);
  const normText = `Normal high ${deg(normHi)}, low ${deg(normLo)}`;

  // ----- now -----
  const nowCard = `
    <section class="card live-now" aria-labelledby="liveNowTitle">
      <h2 class="label" id="liveNowTitle"><span class="live-dot" aria-hidden="true"></span>Right now</h2>
      <div class="now-wrap">
        <div class="now-main">
          <div class="now-temp">${icon(wx.kind, cur.isDay)}<span>${deg(cur.temp)}</span></div>
          <div class="now-cond">${esc(wx.label)}</div>
          <div class="now-hl">${day === "tomorrow" ? "Tomorrow H" : "H"} ${deg(D.hi[0])} · L ${deg(D.lo[0])} · Feels like ${deg(cur.feels)}</div>
        </div>
        <div class="now-side">
          ${todayScore == null ? `<div class="now-normal"><strong>${esc(vsText)}</strong><span>${normText}</span></div>` : compareHtml({
            day, score: todayScore, typical: typicalToday, range: ctx.scoreRange?.[Math.min(51, Math.floor(todayIdx / 7))],
            cities: ctx.national?.days[D.date[0]], date: today, city: ctx.city, note: `High ${vsNormal} (${deg(normHi)})`,
            bandColors: ctx.bandColors, esc,
          })}
        </div>
      </div>
    </section>`;

  // ----- next 24 hours -----
  const H = live.hours;
  const hours = (H.time || []).map((t, i) => {
    const w = weather(H.code[i]);
    const pop = H.pop?.[i];
    return `<li${i === 0 ? ' class="now"' : ""}>
      <span class="h-time">${i === 0 ? "Now" : hourText(hourOf(t))}</span>
      ${icon(w.kind, H.isDay[i])}
      <span class="h-pop">${pop >= 20 ? `${pop}%` : ""}</span>
      <span class="h-temp">${deg(i === 0 ? cur.temp : H.temp[i])}</span>
    </li>`;
  }).join("");
  const hourCard = `
    <section class="card live-hours" aria-labelledby="liveHoursTitle">
      <h2 class="label" id="liveHoursTitle"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>Next 24 hours</h2>
      <ol class="hours" aria-label="Hourly forecast">${hours}</ol>
    </section>`;

  // ----- next 7 days, with the typical range for each date -----
  const normals = D.date.map((d) => ctx.dayIndexOf(d));
  const all = [...D.hi, ...D.lo, ...normals.map((k) => days.hi[k]), ...normals.map((k) => days.lo[k])];
  const min = Math.min(...all);
  const max = Math.max(...all);
  const pct = (v) => (((v - min) / (max - min || 1)) * 100).toFixed(1);
  const rows = D.date.map((date, i) => {
    const p = dateParts(date);
    const w = weather(D.code[i]);
    const k = normals[i];
    const s = dayScore(i);
    const pop = D.pop?.[i];
    const nat = ctx.national?.days[date];
    return `<li>
      <span class="d-name">${i === 0 && day === "today" ? "Today" : WEEKDAYS[p.wd]}</span>
      <span class="d-icon" title="${esc(w.label)}">${icon(w.kind, 1)}<small>${pop >= 20 ? `${pop}%` : ""}</small></span>
      <span class="d-lo">${deg(D.lo[i])}</span>
      <span class="d-bar" title="Normal ${deg(days.lo[k])} to ${deg(days.hi[k])}">
        <i class="d-norm" style="left:${pct(days.lo[k])}%;right:${(100 - pct(days.hi[k])).toFixed(1)}%"></i>
        <i class="d-range" style="left:${pct(D.lo[i])}%;right:${(100 - pct(D.hi[i])).toFixed(1)}%;background:linear-gradient(90deg,${ctx.tempColor(D.lo[i])},${ctx.tempColor(D.hi[i])})"></i>
      </span>
      <span class="d-hi">${deg(D.hi[i])}</span>
      ${pill(s, `Nice weather score ${s} (${ctx.band(s ?? 0)}). Typical for ${MONTH_SHORT[p.m]} ${p.d}: ${days.score[k]}${nat?.length >= 40 ? `. Nicer than ${share(percentBelow(nat, s))} of big US cities that day` : ""}`)}
    </li>`;
  }).join("");
  const weekCard = `
    <section class="card live-week" aria-labelledby="liveWeekTitle">
      <h2 class="label" id="liveWeekTitle"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>7-day forecast</h2>
      <ol class="week">${rows}</ol>
      <p class="note"><span class="d-key"></span> Typical range for the date · score is the day's nice weather score</p>
    </section>`;

  // ----- details -----
  const aqi = live.aqi;
  const tiles = [
    ["Feels like", deg(cur.feels), Math.abs(cur.feels - cur.temp) < 1.5 ? "Same as the air" : cur.feels < cur.temp ? "Wind makes it feel colder" : "Humidity makes it feel warmer"],
    ["Humidity", `${Math.round(cur.rh)}%`, `Dew point ${deg(cur.dew)}, ${ctx.dewFeel(cur.dew)}`],
    ["Wind", `${fmt.wind(cur.wind)} <small>${fmt.windUnit()}</small>`, `${cur.dir != null ? `From the ${compass(cur.dir)}, g` : "G"}usts to ${fmt.wind(cur.gust)} ${fmt.windUnit()}`],
    ["Clouds", `${Math.round(cur.cloud)}%`, ctx.cloudFeel(cur.cloud)[0].toUpperCase() + ctx.cloudFeel(cur.cloud).slice(1)],
    ["Precipitation", D.snow[0] >= 0.5 ? fmt.snow(D.snow[0]) : fmt.precip(D.precip[0], 2), `${D.snow[0] >= 0.5 ? "Snow" : "Total"} ${day}${D.pop[0] != null ? `, ${D.pop[0]}% chance` : ""}`],
    ["UV index", `${Math.round(cur.isDay ? cur.uv : D.uv[0])}`, cur.isDay ? ctx.uvFeel(cur.uv)[0].toUpperCase() + ctx.uvFeel(cur.uv).slice(1) : `Peak ${day}, ${ctx.uvFeel(D.uv[0])}`],
    ["Air quality", aqi == null ? "—" : `${Math.round(aqi)}`, aqi == null ? "No reading here" : ctx.aqiInfo(aqi).label],
    ["Sunrise · sunset", `${timeText(D.sunrise[0]).replace(/ (AM|PM)/, "<small>$1</small>")}`, `Sunset ${timeText(D.sunset[0])}`],
  ];
  const detailCard = `
    <section class="card live-details" aria-label="Current conditions">
      ${tiles.map(([k, v, sub]) => `<div class="tile-mini"><h3>${k}</h3><b>${v}</b><span>${esc(sub)}</span></div>`).join("")}
    </section>`;

  const updated = live.time ? `Updated ${timeText(live.time)} local time` : "";
  el.innerHTML = `<div class="live-grid">${nowCard}${hourCard}${weekCard}${detailCard}</div>
    <p class="live-foot">${updated} · Forecast from the <a href="https://www.weather.gov/">National Weather Service</a>, normals from 10 years of history</p>`;
}
