// Two places' live weather side by side: right now, a shared day and the next 24 hours, or the days ahead.
// Shown instead of the typical-year comparison while the page is on Live or Forecast (public/app.js renderVersus).
// Each place's data is its own /api/now answer, so the two can be in different time zones: hours are
// matched by the actual moment, days by their date.
import { canScore, forecastInputs, niceScore } from "./score.js?v=9";
import { dateParts, hourText, icon, timeText, weather, WEEKDAYS } from "./live.js?v=13";

// Minutes a time zone is ahead of UTC at a moment.
function offsetMinutes(tz, ms) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
  }).formatToParts(ms);
  const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)]));
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - ms) / 60000);
}
// "2026-12-21T21:00" on the clock in tz, as a moment (ms).
export function momentOf(local, tz) {
  const asUtc = Date.parse(`${local.slice(0, 16)}:00Z`);
  let ms = asUtc - offsetMinutes(tz, asUtc) * 60000;
  ms = asUtc - offsetMinutes(tz, ms) * 60000; // again, in case the clocks change in between
  return ms;
}

// The hours both forecasts cover: [{ a: index into A's hours, b: index into B's }].
export function sharedHours(A, B) {
  const at = new Map((B.hours.time || []).map((t, i) => [momentOf(t, B.tz), i]));
  return (A.hours.time || []).map((t, a) => ({ a, b: at.get(momentOf(t, A.tz)) })).filter((h) => h.b != null);
}
// The dates both forecasts cover: [{ date, a, b }].
export function sharedDays(A, B) {
  return A.days.date.map((date, a) => ({ date, a, b: B.days.date.indexOf(date) })).filter((d) => d.b >= 0);
}

const scoreOn = (D, i) => (canScore(D, i) ? niceScore(forecastInputs(D, i)) : null);

// a, b: { live (/api/now), name ("Miami, FL"), short ("Miami"), normHi(date) } ; ctx: fmt, esc, band, bandColors, aqiInfo,
// forecast: show the days ahead (Forecast view) instead of right now, today and the next 24 hours (Live view)
export function renderLiveCompare(box, a, b, ctx) {
  const { fmt, esc, forecast = false } = ctx;
  const A = a.live;
  const B = b.live;
  const deg = (c) => `${fmt.temp(c)}°`;
  const pill = (s) => (s == null ? "" : `<span class="score-pill" style="background:${ctx.bandColors[ctx.band(s)]}">${s}</span>`);
  const days = sharedDays(A, B).map((d) => ({ ...d, sa: scoreOn(A.days, d.a), sb: scoreOn(B.days, d.b) }));
  const first = days[0];
  // Late in the evening, or across time zones, the first shared day can be tomorrow for one of them.
  const dayWord = (date) => (date === A.today && date === B.today ? "today" : WEEKDAY_LONG[dateParts(date).wd]);

  // ----- each place right now -----
  const head = (p, cls, side) => {
    if (forecast) {
      const best = days.reduce((top, d) => (d[side] != null && (!top || d[side] > top[side]) ? d : top), null);
      return `<div class="vs-place"><h3><span class="${cls}"></span>${esc(p.name)}</h3>
        ${best ? `<div class="num">${best[side]}</div><div class="sub">Best day: ${cap(dayWord(best.date))}</div>` : ""}</div>`;
    }
    const cur = p.live.current;
    const wx = weather(cur.code);
    return `<div class="vs-place"><h3><span class="${cls}"></span>${esc(p.name)}</h3>
      <div class="vs-now">${icon(wx.kind, cur.isDay, cur.code)}<span class="num">${deg(cur.temp)}</span></div>
      <div class="sub">${esc(wx.label)}${p.live.time ? ` · ${timeText(p.live.time)}` : ""}</div></div>`;
  };

  // ----- which one is nicer -----
  let verdict = "";
  if (first && first.sa != null && first.sb != null) {
    const gap = first.sa - first.sb;
    const [win, lose] = gap >= 0 ? [a, b] : [b, a];
    const word = dayWord(first.date);
    const when = word === "today" ? "today" : `on ${word}`;
    verdict = Math.abs(gap) < 3
      ? `<strong>${esc(a.short)} and ${esc(b.short)} are about as nice ${when}</strong>, scoring ${first.sa} and ${first.sb}.`
      : `<strong>${esc(win.short)} is nicer ${when}</strong>, scoring ${Math.max(first.sa, first.sb)} to ${esc(lose.short)}'s ${Math.min(first.sa, first.sb)}.`;
    const scored = days.filter((d) => d.sa != null && d.sb != null);
    const winsA = scored.filter((d) => d.sa > d.sb).length;
    const winsB = scored.filter((d) => d.sb > d.sa).length;
    if (forecast && scored.length > 2) {
      verdict += winsA === winsB
        ? ` Over the next ${scored.length} days they come out even.`
        : ` Over the next ${scored.length} days, ${esc(winsA > winsB ? a.short : b.short)} is nicer on ${Math.max(winsA, winsB) === scored.length ? "all of them" : Math.max(winsA, winsB)}.`;
    }
  }

  // ----- the table: [label, A, B, shown(v), 1 = higher is better, -1 = lower is better, 0 = neither] -----
  const wind = (v) => `${fmt.wind(v)} ${fmt.windUnit()}`;
  const now = (key) => [A.current[key], B.current[key]];
  const on = (key) => [A.days[key]?.[first.a], B.days[key]?.[first.b]];
  const table = (rows) => rows.filter(([, x, y]) => x != null && y != null).map(([label, x, y, show, better]) => {
    const tie = show(x) === show(y); // values that round to the same number are a tie
    const winA = better !== 0 && !tie && (better > 0 ? x > y : x < y);
    const winB = better !== 0 && !tie && !winA;
    return `<tr><td class="${winA ? "win" : ""}">${show(x)}</td><th scope="row">${label}</th><td class="${winB ? "win" : ""}">${show(y)}</td></tr>`;
  }).join("");
  const group = (title) => `<tr class="vs-group"><th colspan="3" scope="colgroup">${title}</th></tr>`;
  const nowRows = table([
    ["Feels like", ...now("feels"), deg, 0],
    ["Humidity", ...now("rh"), (v) => `${Math.round(v)}%`, 0],
    ["Dew point", ...now("dew"), deg, 0],
    ["Wind", ...now("wind"), wind, -1],
    ["Gusts", ...now("gust"), wind, -1],
    ["Clouds", ...now("cloud"), (v) => `${Math.round(v)}%`, 0],
    ["Air quality", A.aqi, B.aqi, (v) => `${Math.round(v)} <small>${esc(ctx.aqiInfo(v).label)}</small>`, -1],
  ]);
  const vsNormal = (p, i) => fmt.temp(p.live.days.hi[i]) - fmt.temp(p.normHi(first.date));
  const signed = (v) => (v === 0 ? "Normal" : `${v > 0 ? "+" : "−"}${Math.abs(v)}°`);
  const dayRows = first ? table([
    ["Nice weather score", first.sa, first.sb, pill, 1],
    ["High", ...on("hi"), deg, 0],
    ["Low", ...on("lo"), deg, 0],
    ["High vs normal", vsNormal(a, first.a), vsNormal(b, first.b), signed, 0],
    ["Chance of rain or snow", ...on("pop"), (v) => `${Math.round(v)}%`, -1],
    ["Peak UV", ...on("uv"), (v) => Math.round(v), 0],
  ]) : "";

  // ----- the days ahead -----
  const cell = (p, i, s) => {
    const D = p.live.days;
    const w = weather(D.code[i]);
    const pop = D.pop?.[i];
    return `<td><div class="vs-day"><span class="d-icon" title="${esc(w.label)}">${icon(w.kind, 1, D.code[i])}<small>${pop >= 20 ? `${pop}%` : ""}</small></span>
      <span class="vs-hl"><b>${deg(D.hi[i])}</b> ${deg(D.lo[i])}</span>${pill(s)}</div></td>`;
  };
  const week = days.map((d) => {
    const today = d.date === A.today && d.date === B.today;
    return `<tr>${cell(a, d.a, d.sa)}<th scope="row">${today ? "Today" : WEEKDAYS[dateParts(d.date).wd]}</th>${cell(b, d.b, d.sb)}</tr>`;
  }).join("");

  const hours = sharedHours(A, B);
  const showHours = !forecast && hours.length > 1;
  box.innerHTML = `
    <h2 id="vsTitle" class="label">${forecast ? "Side by side, the week ahead" : '<span class="live-dot" aria-hidden="true"></span>Side by side, live'}</h2>
    <div class="vs-head vs-head-live">${head(a, "swatch-a", "sa")}<div class="vs-mid">vs</div>${head(b, "swatch-b", "sb")}</div>
    ${verdict ? `<p class="summary vs-verdict">${verdict}</p>` : ""}
    <div class="vs-live">
      <table class="vs-table"><tbody>${forecast ? "" : group("Right now") + nowRows}${first ? group(cap(dayWord(first.date))) + dayRows : ""}</tbody></table>
      <div>
        ${showHours ? `<h4>Temperature, next ${hours.length} hours</h4><div id="vsHours" class="chart"></div><p id="vsHoursReadout" class="readout"></p>` : ""}
        ${forecast && week ? `<h4>Days ahead</h4><table class="vs-table vs-week"><thead class="sr-only"><tr><th scope="col">${esc(a.name)}</th><th scope="col">Day</th><th scope="col">${esc(b.name)}</th></tr></thead><tbody>${week}</tbody></table>` : ""}
      </div>
    </div>
    <div class="vs-actions"><button type="button" class="pill" data-vs-swap>Open ${esc(b.name)}</button>
      <button type="button" class="pill" data-vs-close>Stop comparing</button></div>`;
  if (showHours) hourChart(box.querySelector("#vsHours"), box.querySelector("#vsHoursReadout"), hours, a, b, ctx);
}

const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const hourAt = (iso) => hourText(Number(iso.slice(11, 13)));

// Both places' hourly temperatures on one scale, along A's clock.
function hourChart(el, readout, hours, a, b, { fmt, esc }) {
  const ta = hours.map((h) => fmt.temp(a.live.hours.temp[h.a]));
  const tb = hours.map((h) => fmt.temp(b.live.hours.temp[h.b]));
  const W = el.clientWidth || 340;
  const H = 130;
  const lo = Math.min(...ta, ...tb);
  const hi = Math.max(...ta, ...tb);
  const pad = Math.max(2, (hi - lo) * 0.08);
  const x = (i) => 34 + (i / (hours.length - 1)) * (W - 44);
  const y = (v) => H - ((v - lo + pad) / (hi - lo + 2 * pad)) * H;
  const points = (t) => t.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const line = (t, color, width) => `<polyline points="${points(t)}" fill="none" style="stroke:${color}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round"/>`;
  const grid = [...new Set([hi, Math.round((hi + lo) / 2), lo])].map((v) =>
    `<line x1="34" x2="${W}" y1="${y(v)}" y2="${y(v)}" stroke="currentColor" stroke-opacity="0.16"/><text x="28" y="${y(v)}" dominant-baseline="middle" text-anchor="end" font-size="11">${v}°</text>`).join("");
  const ticks = hours.map((h, i) => (i % 6 === 0 && i < hours.length - 2
    ? `<text x="${x(i)}" y="${H + 18}" text-anchor="${i ? "middle" : "start"}" font-size="11">${hourAt(a.live.hours.time[h.a])}</text>` : "")).join("");
  el.innerHTML = `<svg viewBox="0 -6 ${W} ${H + 30}" role="img" aria-label="${esc(`Hourly temperature: ${a.name} from ${Math.min(...ta)} to ${Math.max(...ta)} degrees, ${b.name} from ${Math.min(...tb)} to ${Math.max(...tb)}`)}">
    ${grid}${ticks}${line(tb, "var(--vs)", 2.5)}${line(ta, "currentColor", 2.5)}
    <line class="cursor" y1="0" y2="${H}" stroke="currentColor" stroke-width="1.5" visibility="hidden"/></svg>`;
  const svg = el.querySelector("svg");
  const cursor = svg.querySelector(".cursor");
  const say = (i) => {
    const timeA = a.live.hours.time[hours[i].a];
    const timeB = b.live.hours.time[hours[i].b];
    const same = timeA === timeB;
    readout.textContent = same
      ? `${hourAt(timeA)}: ${a.short} ${ta[i]}°, ${b.short} ${tb[i]}°`
      : `${a.short} ${ta[i]}° at ${hourAt(timeA)}, ${b.short} ${tb[i]}° at ${hourAt(timeB)} there`;
  };
  const move = (e) => {
    const r = svg.getBoundingClientRect();
    const at = ((e.clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(hours.length - 1, Math.round(((at - 34) / (W - 44)) * (hours.length - 1))));
    cursor.setAttribute("x1", x(i));
    cursor.setAttribute("x2", x(i));
    cursor.setAttribute("visibility", "visible");
    say(i);
  };
  svg.onpointermove = move;
  svg.onpointerdown = move;
  svg.onpointerleave = (e) => {
    if (e.pointerType === "touch") return; // keep a tapped hour showing on phones
    cursor.setAttribute("visibility", "hidden");
    say(0);
  };
  say(0);
}
