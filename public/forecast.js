// Forecast view for a zip: the week ahead. The best day to be outside, each day's Fairweather score next to what's
// typical for the date, and a row for every day that opens to its hours. Data comes from /api/now
// (National Weather Service, metric units), the same answer the Live view uses (public/live.js).
import { band, canScore, forecastInputs, niceScore, scoreRing } from "./score.js?v=10";
import { dateParts, hourStrip, icon, MONTH_SHORT, percentBelow, timeText, weather, WEEKDAYS } from "./live.js?v=16";
import { liveSourcesHtml } from "./sources.js?v=4";
import { tideFacts } from "./tides.js?v=2";

const WEEKDAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const HOURLY = ["time", "temp", "feels", "dew", "pop", "wind", "gust", "cloud", "precip", "code", "isDay"];

// One date's hours out of /api/now's `week`, in the same columns. Today's start at the current hour.
export function hoursOn(week, date) {
  const at = (week?.time || []).flatMap((t, i) => (t.startsWith(date) ? [i] : []));
  return Object.fromEntries(HOURLY.map((k) => [k, at.map((i) => week?.[k]?.[i] ?? null)]));
}

// Rain (mm) or snow (cm) worth naming for day i, or null: the later days often have a chance but no amount yet.
export function amountOn(D, i) {
  if (D.snow[i] >= 0.5) return { snow: D.snow[i] };
  return D.precip[i] >= 0.3 ? { rain: D.precip[i] } : null;
}

// The day to be outside: the best score, the sooner of two equals. -1 when no day can be scored.
export function bestDay(scores) {
  return scores.reduce((best, s, i) => (s != null && (best < 0 || s > scores[best]) ? i : best), -1);
}

// "9h 8m" between two local times. Alaska's June sunsets come after midnight.
function daylight(rise, set) {
  const min = (iso) => Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16));
  const n = (min(set) - min(rise) + 1440) % 1440;
  return `${Math.floor(n / 60)}h ${n % 60}m`;
}

let open = { zip: null, date: null }; // the opened day, kept while the page redraws
// Opens a zip's forecast on this day, for a link that names one (the map's). A date it doesn't have is ignored.
export const openDay = (zip, date) => (open = { zip, date });

// ctx: as renderLive's (public/live.js), with zip.
export function renderForecast(el, live, ctx) {
  const { fmt, days, esc } = ctx;
  const D = live.days;
  const deg = (c) => `${fmt.temp(c)}°`;
  const color = (s) => ctx.bandColors[band(s)];
  const wind = (v) => `${fmt.wind(v)} ${fmt.windUnit()}`;
  const parts = D.date.map(dateParts);
  const scores = D.date.map((_, i) => (canScore(D, i) ? niceScore(forecastInputs(D, i)) : null));
  const normals = D.date.map(ctx.dayIndexOf);
  const isToday = (i) => D.date[i] === live.today;
  const short = (i) => (isToday(i) ? "Today" : WEEKDAYS[parts[i].wd]);
  const long = (i) => (isToday(i) ? "Today" : WEEKDAY_LONG[parts[i].wd]);
  const dateText = (i) => `${MONTH_SHORT[parts[i].m]} ${parts[i].d}`;
  const mix = (i) => (D.snow[i] >= 0.5 || weather(D.code[i]).kind === "snow" ? "snow" : "rain");
  if (!D.date.length) {
    el.innerHTML = '<div class="status"><p>The Weather Service has no forecast for this place right now. Please try again in a few minutes.</p></div>';
    return;
  }

  const against = (i) => {
    const gap = scores[i] - days.score[normals[i]];
    return Math.abs(gap) < 1 ? `the same as a typical ${dateText(i)}` : `${Math.abs(gap)} point${Math.abs(gap) === 1 ? "" : "s"} ${gap > 0 ? "above" : "below"} a typical ${dateText(i)}`;
  };

  // ----- the week at a glance -----
  const best = bestDay(scores);
  const pick = (values, better) => values.reduce((k, v, i) => (v != null && (k < 0 || better(v, values[k])) ? i : k), -1);
  const more = (a, b) => a > b, less = (a, b) => a < b;
  const warm = pick(D.hi, more), cold = pick(D.lo, less), wet = pick(D.pop, more), windy = pick(D.wind, more);
  const headline = best < 0 ? "" : scores[best] >= 60 ? `${long(best)} is the best day to be outside`
    : scores[best] >= 40 ? `${long(best)} is the pick of the week` : `No nice days this week. ${long(best)} comes closest`;
  const stat = (name, i, value) => `<div><dt>${name}</dt><dd>${value} <small>${short(i)}</small></dd></div>`;
  const top = `<section class="card" aria-labelledby="fcTitle">
    <h2 class="label" id="fcTitle"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>The week ahead</h2>
    <div class="fc-top">
      ${best < 0 ? "" : `<div class="fc-best">${scoreRing(scores[best], color(scores[best]), "md")}
        <div><h3>${headline}</h3><p>High ${deg(D.hi[best])}, ${D.pop[best] >= 5 ? `${D.pop[best]}% chance of ${mix(best)}` : "dry"}, wind ${wind(D.wind[best])}. Its score is ${against(best)}.</p></div></div>
      <div><h3 class="cmp-title">Fairweather score <span>Each day, out of 100</span></h3><ol class="fc-bars" aria-label="Fairweather score each day">${scores.map((s, i) => `<li class="${i === best ? "best" : ""}"><b>${s ?? "–"}</b><i aria-hidden="true">${s == null ? "" : `<u style="height:${s}%;background:${color(s)}"></u>`}<s style="bottom:${days.score[normals[i]]}%"></s></i>${short(i)}</li>`).join("")}</ol>
        <p class="note"><span class="fc-tick"></span> A typical score for the date</p></div>`}
      <dl class="fc-stats">${stat("Warmest", warm, deg(D.hi[warm]))}${stat("Coldest night", cold, deg(D.lo[cold]))}
        ${D.pop[wet] >= 15 ? stat(`Chance of ${mix(wet)}`, wet, `${D.pop[wet]}%`) : "<div><dt>Rain or snow</dt><dd>Dry all week</dd></div>"}${stat("Windiest", windy, wind(D.wind[windy]))}</dl>
    </div></section>`;

  // ----- a row for each day -----
  const all = [...D.hi, ...D.lo, ...normals.flatMap((k) => [days.hi[k], days.lo[k]])].filter((v) => v != null);
  const min = Math.min(...all), max = Math.max(...all), pct = (v) => +(((v - min) / (max - min || 1)) * 100).toFixed(1);
  if (open.zip !== ctx.zip || (open.date && !D.date.includes(open.date))) open = { zip: ctx.zip, date: D.date[0] };

  // What opening a day shows: how it compares, its hours, and the day's other numbers.
  const detail = (i) => {
    const H = hoursOn(live.week, D.date[i]), k = normals[i], s = scores[i];
    const nat = ctx.national?.days[D.date[i]];
    const gusts = H.gust.filter((v) => v != null);
    const amount = amountOn(D, i);
    const facts = [
      ["Feels like, at most", deg(D.feels[i])],
      ["Normal for the date", `${deg(days.hi[k])} / ${deg(days.lo[k])}`],
      amount && [amount.snow ? "Snow" : "Rain", amount.snow ? fmt.snow(amount.snow) : fmt.precip(amount.rain, 2)],
      ["Humidity", `Dew point ${deg(D.dew[i])}`],
      ["Clouds", `${D.cloud[i]}%`],
      gusts.length && ["Gusts up to", wind(Math.max(...gusts, D.wind[i]))],
      ["Peak UV", Math.round(D.uv[i])],
      !D.sunrise[i].endsWith("T00:00") && ["Daylight", daylight(D.sunrise[i], D.sunset[i])],
      ...tideFacts(live.tides, D.date[i], fmt.windUnit() === "mph"),
    ].filter(Boolean);
    const words = [`${esc(weather(D.code[i]).label)}.`, s == null ? "" : `Fairweather score ${s} out of 100 (${band(s)}), ${against(i)}${nat?.length >= 40 ? ` and nicer than ${Math.max(1, Math.min(99, percentBelow(nat, s)))}% of big US cities that day` : ""}.`];
    return `<p>${words.join(" ")}</p>${hourStrip(H, { ...ctx, labelledBy: `fcDay${i}` })}
      <dl class="d-facts">${facts.map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
  };

  const rows = D.date.map((date, i) => {
    const w = weather(D.code[i]), k = normals[i], s = scores[i], pop = D.pop[i], isOpen = date === open.date;
    return `<li><button type="button" class="d-row" id="fcDay${i}" data-day="${i}" aria-expanded="${isOpen}" aria-controls="fcMore${i}">
      <span class="d-name">${short(i)}<span class="d-date">${dateText(i)}</span></span>
      <span class="d-sky"><span class="d-icon">${icon(w.kind, 1, D.code[i])}<small>${pop >= 20 ? `${pop}%` : ""}</small></span><span>${esc(w.label)}</span></span>
      <span class="d-wind">${wind(D.wind[i])}</span><span class="d-lo">${deg(D.lo[i])}</span>
      <span class="d-bar" title="Normal ${deg(days.lo[k])} to ${deg(days.hi[k])}"><i class="d-norm" style="left:${pct(days.lo[k])}%;right:${(100 - pct(days.hi[k])).toFixed(1)}%"></i><i class="d-range" style="left:${pct(D.lo[i])}%;right:${(100 - pct(D.hi[i])).toFixed(1)}%;background:linear-gradient(90deg,${ctx.tempColor(D.lo[i])},${ctx.tempColor(D.hi[i])})"></i></span>
      <span class="d-hi">${deg(D.hi[i])}</span>${s == null ? "<span></span>" : scoreRing(s, color(s))}</button>
      <div class="d-more" id="fcMore${i}"${isOpen ? "" : " hidden"}>${isOpen ? detail(i) : ""}</div></li>`;
  }).join("");
  const issued = live.source?.forecast?.issued;
  el.innerHTML = `<div class="fc">${top}
    <section class="card" aria-labelledby="fcWeekTitle">
      <h2 class="label" id="fcWeekTitle"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>Day by day<span class="col-score">Score</span></h2>
      <ol class="week">${rows}</ol>
      <p class="note"><span class="d-key"></span> Typical range for the date · tap a day for its hours</p></section></div>
    <p class="live-foot">${issued ? `Forecast updated ${timeText(issued)} local time` : ""}</p>
    ${liveSourcesHtml(live, { us: ctx.us, esc, clock: timeText, normals: ctx.sources, forecast: true })}`;

  // One day open at a time; tapping the open one closes it.
  el.querySelector(".week").onclick = (e) => {
    const row = e.target.closest(".d-row");
    if (!row) return;
    const i = Number(row.dataset.day);
    open.date = open.date === D.date[i] ? null : D.date[i];
    const before = row.getBoundingClientRect().top;
    el.querySelectorAll(".d-row").forEach((r, j) => {
      const on = D.date[j] === open.date, box = r.nextElementSibling;
      r.setAttribute("aria-expanded", String(on));
      box.hidden = !on;
      box.innerHTML = on ? detail(j) : "";
    });
    // A day closing above would slide the tapped row away from the finger.
    scrollBy(0, row.getBoundingClientRect().top - before);
  };
}
