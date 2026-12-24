// City vs city weather pages for search engines: /compare/austin-tx-vs-phoenix-az ("Austin vs Phoenix
// weather"), and /compare, a list of popular comparisons.
//
// Like the city guides (worker/pages.js), these only read climate data the cron already stored
// in KV, so a crawler can never trigger a climate build. Any two loaded cities have a page, but
// only a curated set of pairs (comparePairs) is linked and listed in the sitemap; the rest are
// noindex, so search engines see ~10 sensible comparisons per city rather than all 45,000 pairs.

import { BANDS_TEXT, SCORE_TEXT } from "./scoretext.js";
import { yearBand, yearPercentile } from "../public/score.js";
import { yearScore } from "./cityscores.js";
import { MONTHS, band, bestMonths, cityPath, listMonths, slug, stretchText } from "../public/visit.js";
import {
  BAND_COLORS, C, F, asset, cap, esc, html, inch, loadedCities, monthName, mph, page, STATES, storedCell,
} from "./pages.js";

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const SERIES = ["#4f9dff", "#ff8e72"]; // first city, second city
const NEAREST = 4; // nearest loaded cities paired with each city
const SAME_STATE = 3; // biggest loaded cities in the same state
const HUBS = 30; // the biggest cities, which everyone compares against
const POPULAR = 24; // comparisons shown up front on /compare
const HUB_PAIRS = 3; // hubs with the most similar score paired with each city

// "Austin", "TX" -> "austin-tx"
export const cityKey = (city, state) => `${slug(city)}-${state.toLowerCase()}`;

// Canonical comparison URL: the two city keys in alphabetical order, so each pair has one address.
export function comparePath(a, b) {
  const [x, y] = [cityKey(a.city, a.state), cityKey(b.city, b.state)].sort();
  return `/compare/${x}-vs-${y}`;
}

// Squared distance on a flat map, good enough to rank neighbors (and much cheaper than great circles).
function near(a, b) {
  const dLat = b[0] - a[0];
  const dLon = (b[1] - a[1]) * Math.cos(((a[0] + b[0]) / 2) * (Math.PI / 180));
  return dLat * dLat + dLon * dLon;
}

// The k items with the smallest cost, in order, without sorting the whole list.
function smallest(items, k, cost) {
  const best = [];
  for (const it of items) {
    const c = cost(it);
    if (best.length === k && c >= best[k - 1][0]) continue;
    let i = best.length === k ? k - 1 : best.length;
    while (i > 0 && best[i - 1][0] > c) {
      best[i] = best[i - 1];
      i--;
    }
    best[i] = [c, it];
  }
  return best.map(([, it]) => it);
}

// The comparisons worth linking, among the loaded cities: each city with its nearest neighbors, the
// biggest cities in its state, and the big hub cities whose weather scores closest to its own.
// cities: [[zip, city, state, population]] (public/data/cities.json, biggest first),
// coords: { zip: [lat, lon] }, loaded: rows from loadedCities. Returns Map(path -> [a, b]).
export function comparePairs(cities, coords, loaded) {
  const rank = new Map(cities.map(([zip], i) => [zip, i]));
  const list = loaded.filter((c) => rank.has(c.zip) && coords[c.zip])
    .map((c) => ({ ...c, key: cityKey(c.city, c.state), at: coords[c.zip], rank: rank.get(c.zip) }))
    .sort((a, b) => a.rank - b.rank);
  const hubs = list.filter((c) => c.rank < HUBS);
  const byState = new Map();
  for (const c of list) (byState.get(c.state) || byState.set(c.state, []).get(c.state)).push(c);
  const found = [];
  const add = (a, b) => {
    if (a !== b) found.push(a.key < b.key ? [a, b] : [b, a]);
  };
  for (const a of list) {
    smallest(list, NEAREST + 1, (o) => near(a.at, o.at)).forEach((o) => add(a, o));
    byState.get(a.state).slice(0, SAME_STATE + 1).forEach((o) => add(a, o));
    smallest(hubs, HUB_PAIRS + 1, (o) => (o === a ? Infinity : Math.abs(o.avg - a.avg))).slice(0, HUB_PAIRS).forEach((o) => add(a, o));
  }
  const pairs = new Map();
  for (const [a, b] of found) {
    const path = `/compare/${a.key}-vs-${b.key}`;
    if (!pairs.has(path)) pairs.set(path, [a, b]);
  }
  return pairs;
}

// The cities a city's guide links to for comparison, biggest first.
export function partnersOf(pairs, zip, cities) {
  const rank = new Map(cities.map(([z], i) => [z, i]));
  const out = [];
  for (const [path, [a, b]] of pairs) {
    if (a.zip === zip) out.push({ ...b, path });
    else if (b.zip === zip) out.push({ ...a, path });
  }
  return out.sort((x, y) => rank.get(x.zip) - rank.get(y.zip));
}

// Everything a comparison needs about one city, in metric units (formatted later).
function profile(entry, cell) {
  const [zip, city, state] = entry;
  const m = cell.months;
  const mean = (idx, key) => idx.reduce((s, i) => s + m[i][key], 0) / idx.length;
  const SUMMER = [5, 6, 7];
  const WINTER = [11, 0, 1];
  const all = m.map((_, i) => i);
  return {
    zip, city, state, months: m, best: cell.best,
    avg: yearScore(cell),
    great: cell.counts ? Math.round(cell.counts.year.great) : null,
    poor: cell.counts ? Math.round(cell.counts.year.poor) : null,
    summerHi: mean(SUMMER, "hi"),
    winterLo: mean(WINTER, "lo"),
    yearTemp: all.reduce((s, i) => s + (m[i].hi + m[i].lo) / 2, 0) / 12,
    summerDew: mean(SUMMER, "dew"),
    precip: cell.year.precip,
    wetDays: Math.round(m.reduce((s, x, i) => s + (x.wet / 100) * MONTH_DAYS[i], 0)),
    snow: (cell.year.snow || 0) / 2.54, // inches
    cloud: Math.round(mean(all, "cloud")),
    wind: cell.year.wind,
    gust: cell.year.gust ?? null, // km/h; null before gusts were stored (2.4) or with no gust station near
    gustyDays: cell.year.gustyDays ?? null,
    years: cell.years,
  };
}

async function loadCity(env, cities, key) {
  const entry = cities.find(([, city, st]) => cityKey(city, st) === key);
  if (!entry) return { missing: true };
  const shard = await asset(env, `/data/zips/${entry[0].slice(0, 3)}.json`);
  const place = shard?.[entry[0]];
  const cell = place ? await storedCell(env, entry[0], place[0], place[1]) : null;
  return cell ? { p: profile(entry, cell) } : { entry };
}

// ---------- comparison page ----------
export async function comparePage(url, env, keyA, keyB) {
  const cities = (await asset(env, "/data/cities.json")) || [];
  if (keyA === keyB) return missing(url, []);
  const [x, y] = await Promise.all([loadCity(env, cities, keyA), loadCity(env, cities, keyB)]);
  if (x.missing || y.missing) return missing(url, []);
  if (!x.p || !y.p) return missing(url, [x.entry, y.entry].filter(Boolean));
  const a = x.p;
  const b = y.p;

  const [loaded, coords] = await Promise.all([loadedCities(env), asset(env, "/data/city-coords.json")]);
  const pairs = comparePairs(cities, coords || {}, loaded);
  const path = comparePath(a, b);
  const curated = pairs.has(path);
  const canonical = `${url.origin}${path}`;
  const nameA = `${a.city}, ${a.state}`;
  const nameB = `${b.city}, ${b.state}`;
  const title = `${a.city} vs ${b.city} Weather: Which Is Nicer? | Fairweather`;
  const better = a.avg === b.avg ? null : a.avg > b.avg ? a : b;
  const worse = better === a ? b : a;
  const description = `${a.city} vs ${b.city} weather compared month by month: temperature, humidity, rain, snow, sunshine and wind${
    better ? `. ${better.city} has the nicer weather overall, scoring ${better.avg} to ${worse.avg}` : ""}.`;

  const faq = questions(a, b);
  const ld = [
    {
      "@context": "https://schema.org", "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Fairweather", item: `${url.origin}/` },
        { "@type": "ListItem", position: 2, name: "Compare cities", item: `${url.origin}/compare` },
        { "@type": "ListItem", position: 3, name: `${a.city} vs ${b.city}`, item: canonical },
      ],
    },
    {
      "@context": "https://schema.org", "@type": "FAQPage",
      mainEntity: faq.map(([q, ans]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: ans } })),
    },
  ];

  const more = (p) => partnersOf(pairs, p.zip, cities).filter((o) => o.zip !== a.zip && o.zip !== b.zip).slice(0, 8);
  const moreA = more(a);
  const moreB = more(b);
  const key = (p, i) => `<span class="key" style="background:${SERIES[i]}"></span>${esc(p.city)}`;

  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Fairweather</a> › <a href="/compare">Compare cities</a> › ${esc(a.city)} vs ${esc(b.city)}</nav>
<section class="hero">
  <h1>${esc(a.city)} vs ${esc(b.city)} weather</h1>
  <div class="vs-hero">
    ${[a, b].map((p, i) => `<a class="vs-side" href="${cityPath(p.city, p.state)}">
      <span class="vs-name"><span class="key" style="background:${SERIES[i]}"></span>${esc(p.city)}, ${p.state}</span>
      <span class="vs-score">${p.avg}</span>
      <span class="hero-label">Nicer than ${yearPercentile(p.avg)}% of US zip codes${p.great != null ? ` · ${p.great} great days` : ""}</span>
    </a>`).join(`<span class="vs-mid">vs</span>`)}
  </div>
  <a class="cta" href="/?zip=${a.zip}&amp;vs=${b.zip}&amp;view=year">Compare them in the app →</a>
</section>

<div class="vs-grid">
  <section class="card wide">
    <h2 class="label">The verdict</h2>
    <p class="lead">${esc(verdict(a, b))}</p>
    <div class="table-wrap"><table class="months h2h">
      <thead><tr><th scope="col"></th><th scope="col">${key(a, 0)}</th><th scope="col">${key(b, 1)}</th><th scope="col">Difference</th></tr></thead>
      <tbody>${headToHead(a, b)}</tbody>
    </table></div>
  </section>

  <section class="card">
    <h2 class="label">Nice weather score by month</h2>
    <div class="legend"><b>${key(a, 0)}</b><b>${key(b, 1)}</b></div>
    ${lineChart([a.months.map((m) => m.score), b.months.map((m) => m.score)], { min: 0, max: 100, label: "Nice weather score by month" })}
  </section>
  <section class="card">
    <h2 class="label">Average high · °F</h2>
    <div class="legend"><b>${key(a, 0)}</b><b>${key(b, 1)}</b></div>
    ${lineChart([a.months.map((m) => F(m.hi)), b.months.map((m) => F(m.hi))], { label: "Average high temperature by month, °F" })}
  </section>

  <section class="card wide">
    <h2 class="label">Month by month</h2>
    <div class="legend"><b>${key(a, 0)}</b><b>${key(b, 1)}</b></div>
    <div class="table-wrap"><table class="months vs-months">
      <thead><tr><th scope="col">Month</th><th scope="col">Score</th><th scope="col">High / low</th><th scope="col">Precip</th><th scope="col">Dew point</th></tr></thead>
      <tbody>${a.months.map((m, i) => {
        const n = b.months[i];
        // Both cities' values share a cell: side by side on wide screens, one above the other on phones.
        const both = (f) => `<td>${[m, n].map((v, k) => `<span class="vs-val"><span class="key" style="background:${SERIES[k]}"></span><span class="sr-only">${esc([a, b][k].city)}: </span>${f(v)}</span>`).join("")}</td>`;
        return `<tr><th scope="row">${monthName(i)}</th>${both((v) => `<span class="chip" style="background:${BAND_COLORS[band(v.score)]}">${v.score}</span>`)}${
          both((v) => `${F(v.hi)}° / ${F(v.lo)}°`)}${both((v) => `${inch(v.precip)}″`)}${both((v) => `${F(v.dew)}°`)}</tr>`;
      }).join("\n")}</tbody>
    </table></div>
    <p class="note">Monthly averages of daily data for ${a.years[0]} to ${a.years[1]}. Dew point is the best gauge of how humid it feels: under 55°F is comfortable, over 65°F is muggy.</p>
  </section>
</div>

<section class="card faq">
  <h2 class="label">Questions</h2>
  ${faq.map(([q, ans]) => `<h3>${esc(q)}</h3><p>${esc(ans)}</p>`).join("\n  ")}
</section>

${linkList(`Compare ${a.city} with`, moreA)}
${linkList(`Compare ${b.city} with`, moreB)}

<section class="card how">
  <h2 class="label">How the score works</h2>
  <p>${SCORE_TEXT} ${BANDS_TEXT} Read the full guides for <a href="${cityPath(a.city, a.state)}">${esc(nameA)}</a> and <a href="${cityPath(b.city, b.state)}">${esc(nameB)}</a>.</p>
</section>`;

  return html(page({ title, description, canonical, ld, body, noindex: !curated }));
}

const deg = (d) => `${Math.abs(Math.round(d))}°F`;
const dayWord = (n) => (n === 1 ? "day" : "days");

// One paragraph: who wins overall, then the main differences in plain words.
export function verdict(a, b) {
  const parts = [];
  if (a.avg === b.avg) parts.push(`${a.city} and ${b.city} score the same for nice weather year-round (${a.avg}).`);
  else {
    const [w, l] = a.avg > b.avg ? [a, b] : [b, a];
    const extra = w.great != null && l.great != null && w.great !== l.great
      ? w.great > l.great ? ` and ${w.great - l.great} more great ${dayWord(w.great - l.great)} a year` : `, though ${l.city} has ${l.great - w.great} more great ${dayWord(l.great - w.great)} a year`
      : "";
    parts.push(`${w.city} has nicer weather overall, with a year-round score of ${w.avg} to ${l.avg}${extra}.`);
  }
  const sh = F(a.summerHi) - F(b.summerHi);
  const wl = F(a.winterLo) - F(b.winterLo);
  const temps = [];
  if (Math.abs(sh) >= 2) temps.push(`${sh > 0 ? a.city : b.city} is about ${deg(sh)} hotter in summer`);
  else temps.push(`summers are about as warm in both`);
  if (Math.abs(wl) >= 2) temps.push(`${wl < 0 ? a.city : b.city} is ${deg(wl)} colder on winter nights`);
  else temps.push(`winter nights are about as cold`);
  parts.push(`${cap(temps.join(", and "))}.`);
  const dew = F(a.summerDew) - F(b.summerDew);
  if (Math.abs(dew) >= 3) {
    parts.push(Math.max(F(a.summerDew), F(b.summerDew)) < 55
      ? `${dew > 0 ? a.city : b.city} is a little more humid in summer, though both stay comfortable.`
      : `${dew > 0 ? a.city : b.city} is muggier in summer, with dew points ${deg(dew)} higher.`);
  }
  const rain = a.precip - b.precip;
  if (Math.abs(rain) >= 76) parts.push(`${rain > 0 ? a.city : b.city} gets about ${Math.round(Math.abs(rain) / 25.4)} more inches of rain and melted snow a year.`);
  const snow = a.snow - b.snow;
  if (Math.abs(snow) >= 3) parts.push(`${snow > 0 ? a.city : b.city} gets about ${Math.round(Math.abs(snow))} more inches of snow.`);
  return parts.join(" ");
}

// Rows of the head-to-head table: [label, value A, value B, difference in words].
function headToHead(a, b) {
  const rows = [];
  const win = (va, vb, higherWins) => (va === vb ? [false, false] : [(va > vb) === higherWins, (vb > va) === higherWins]);
  const row = (label, fa, fb, diff, wins = [false, false]) =>
    rows.push(`<tr><th scope="row">${label}</th><td${wins[0] ? ' class="win"' : ""}>${fa}</td><td${wins[1] ? ' class="win"' : ""}>${fb}</td><td class="diff">${diff}</td></tr>`);
  const more = (va, vb, unit, words, fmt = (v) => Math.round(v)) => {
    const d = va - vb;
    if (fmt(Math.abs(d)) == 0) return "About the same";
    return `${esc(d > 0 ? a.city : b.city)} ${fmt(Math.abs(d))}${unit} ${words}`;
  };

  row("Nice weather score", a.avg, b.avg, more(a.avg, b.avg, "", "points higher").replace(/ 1 points/, " 1 point"), win(a.avg, b.avg, true));
  if (a.great != null && b.great != null) {
    row("Great days a year", a.great, b.great, more(a.great, b.great, "", "more"), win(a.great, b.great, true));
    row("Poor days a year", a.poor, b.poor, more(b.poor, a.poor, "", "fewer"), win(a.poor, b.poor, false));
  }
  row("Summer high", `${F(a.summerHi)}°F`, `${F(b.summerHi)}°F`, more(F(a.summerHi), F(b.summerHi), "°F", "hotter"));
  row("Winter low", `${F(a.winterLo)}°F`, `${F(b.winterLo)}°F`, more(F(b.winterLo), F(a.winterLo), "°F", "colder"));
  row("Summer dew point", `${F(a.summerDew)}°F`, `${F(b.summerDew)}°F`, more(F(a.summerDew), F(b.summerDew), "°F", "muggier"));
  row("Precipitation a year", `${inch(a.precip)}″`, `${inch(b.precip)}″`, more(a.precip / 25.4, b.precip / 25.4, "″", "wetter"));
  row("Wet days a year", a.wetDays, b.wetDays, more(a.wetDays, b.wetDays, "", "more"));
  row("Snow a year", `${Math.round(a.snow)}″`, `${Math.round(b.snow)}″`, more(a.snow, b.snow, "″", "more"));
  row("Cloud cover", `${a.cloud}%`, `${b.cloud}%`, more(b.cloud, a.cloud, " points", "less cloudy"));
  row("Average wind", `${mph(a.wind)} mph`, `${mph(b.wind)} mph`, more(mph(a.wind), mph(b.wind), " mph", "windier"));
  if (a.gust != null && b.gust != null) {
    row("Typical peak gust", `${mph(a.gust)} mph`, `${mph(b.gust)} mph`, more(mph(a.gust), mph(b.gust), " mph", "gustier"));
  }
  if (a.gustyDays != null && b.gustyDays != null) {
    row("Days with 40+ mph gusts", a.gustyDays, b.gustyDays, more(a.gustyDays, b.gustyDays, "", "more"));
  }
  row("Nicest time", esc(cap(stretchText(a.best))), esc(cap(stretchText(b.best))), "");
  return rows.join("\n");
}

// The FAQ, phrased the way people search.
export function questions(a, b) {
  const A = a.city, B = b.city;
  const out = [];
  out.push([`Which has better weather, ${A} or ${B}?`, verdict(a, b)]);
  const t = a.yearTemp - b.yearTemp;
  const [warm, cool] = t >= 0 ? [a, b] : [b, a];
  out.push([`Is ${A} warmer than ${B}?`, Math.abs(F(a.yearTemp) - F(b.yearTemp)) < 1
    ? `Overall they're about equally warm, averaging around ${F(a.yearTemp)}°F (${C(a.yearTemp)}°C) across the year. ${A} summers reach ${F(a.summerHi)}°F and ${B} summers ${F(b.summerHi)}°F.`
    : `${warm.city} is warmer, averaging ${F(warm.yearTemp)}°F (${C(warm.yearTemp)}°C) across the year to ${cool.city}'s ${F(cool.yearTemp)}°F. Summer highs average ${F(a.summerHi)}°F in ${A} and ${F(b.summerHi)}°F in ${B}; winter lows ${F(a.winterLo)}°F and ${F(b.winterLo)}°F.`]);
  const [humid, dry] = a.summerDew >= b.summerDew ? [a, b] : [b, a];
  const feel = (d) => (F(d) >= 65 ? "muggy" : F(d) >= 55 ? "a bit sticky" : "comfortable");
  out.push([`Is ${A} more humid than ${B}?`, Math.abs(F(a.summerDew) - F(b.summerDew)) < 2
    ? `They're about as humid in summer, with dew points around ${F(a.summerDew)}°F, which feels ${feel(a.summerDew)}.`
    : F(humid.summerDew) < 55
      ? `${humid.city} is a little more humid, but neither is muggy: summer dew points average ${F(humid.summerDew)}°F in ${humid.city} and ${F(dry.summerDew)}°F in ${dry.city}, both comfortable.`
      : `${humid.city} is more humid. Its summer dew point averages ${F(humid.summerDew)}°F, which feels ${feel(humid.summerDew)}, against ${F(dry.summerDew)}°F in ${dry.city} (${feel(dry.summerDew)}).`]);
  const [wet, drier] = a.precip >= b.precip ? [a, b] : [b, a];
  out.push([`Does ${A} get more rain than ${B}?`,
    `${wet.city} gets more, about ${inch(wet.precip)} inches of rain and melted snow a year over ${wet.wetDays} wet days, compared with ${inch(drier.precip)} inches over ${drier.wetDays} days in ${drier.city}.`]);
  if (a.snow >= 1 || b.snow >= 1) {
    const [snowy, less] = a.snow >= b.snow ? [a, b] : [b, a];
    out.push([`Which gets more snow, ${A} or ${B}?`,
      `${snowy.city} averages about ${Math.round(snowy.snow)} inches of snow a year, and ${less.city} ${less.snow >= 1 ? `about ${Math.round(less.snow)} inches` : "less than an inch"}.`]);
  }
  const bm = (p) => listMonths(bestMonths(p.months).best);
  out.push([`When is the best time to visit ${A} and ${B}?`,
    `${A} is nicest ${stretchText(a.best)} (best months: ${bm(a)}). ${B} is nicest ${stretchText(b.best)} (best months: ${bm(b)}).`]);
  return out;
}

// Two series over 12 months, with month initials and end labels.
function lineChart(series, { min, max, label }) {
  const w = 360, h = 190, top = 14, bottom = 22, left = 26, right = 8;
  const vals = series.flat();
  const lo = min ?? Math.floor((Math.min(...vals) - 5) / 10) * 10;
  const hi = max ?? Math.ceil((Math.max(...vals) + 5) / 10) * 10;
  const x = (i) => left + (i * (w - left - right)) / 11;
  const y = (v) => top + ((hi - v) / (hi - lo)) * (h - top - bottom);
  const step = (hi - lo) / 4;
  const grid = [0, 1, 2, 3, 4].map((k) => {
    const v = Math.round(lo + k * step);
    return `<line x1="${left}" x2="${w - right}" y1="${y(v)}" y2="${y(v)}" class="gl"/><text x="${left - 5}" y="${y(v) + 3}" text-anchor="end" font-size="9" opacity=".6">${v}</text>`;
  }).join("");
  const lines = series.map((s, k) =>
    `<polyline fill="none" stroke="${SERIES[k]}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${s.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ")}"/>` +
    s.map((v, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="2.5" fill="${SERIES[k]}"/>`).join("")).join("");
  const months = MONTHS.map((m, i) => `<text x="${x(i)}" y="${h - 5}" text-anchor="middle" font-size="10">${m[0]}</text>`).join("");
  return `<svg class="mchart line" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}">${grid}${lines}${months}</svg>`;
}

function linkList(title, list) {
  if (!list.length) return "";
  return `<section class="card links"><h2 class="label">${esc(title)}</h2><ul>${list.map((o) =>
    `<li><a href="${o.path}">${esc(o.city)}, ${o.state}</a><span class="chip" style="background:${BAND_COLORS[yearBand(o.avg)]}">${o.avg}</span></li>`).join("")}</ul></section>`;
}

function missing(url, entries) {
  const names = entries.map(([, city, st]) => `${city}, ${st}`);
  const body = names.length
    ? `<section class="hero"><h1>Almost ready</h1><p class="intro">We're still loading the 10-year weather history for ${esc(names.join(" and "))}. This comparison will be ready within a few days. Meanwhile, <a href="/compare">see comparisons that are ready</a>.</p></section>`
    : `<section class="hero"><h1>Comparison not found</h1><p class="intro">Comparisons cover the 300 biggest US cities. <a href="/compare">Browse comparisons</a> or <a href="/">look up a zip code</a>.</p></section>`;
  return html(page({ title: "Not found | Fairweather", description: "", canonical: null, ld: [], body, noindex: true }), 300, 404);
}

// ---------- index page ----------
export async function compareIndex(url, env) {
  const [cities, coords, loaded] = await Promise.all([
    asset(env, "/data/cities.json"), asset(env, "/data/city-coords.json"), loadedCities(env),
  ]);
  const pairs = comparePairs(cities || [], coords || {}, loaded);
  const rank = new Map((cities || []).map(([zip], i) => [zip, i]));
  // Biggest city first in each pair; pairs of big cities first overall.
  const list = [...pairs].map(([path, [a, b]]) => (rank.get(a.zip) <= rank.get(b.zip) ? { path, a, b } : { path, a: b, b: a }))
    .sort((x, y) => rank.get(x.a.zip) + rank.get(x.b.zip) - rank.get(y.a.zip) - rank.get(y.b.zip));
  const item = ({ path, a, b }) => `<li><a href="${path}">${esc(a.city)} vs ${esc(b.city)}${a.state === b.state ? "" : `, ${b.state}`}</a></li>`;
  // Everything else, folded up by the state of the bigger city.
  const byState = new Map();
  for (const p of list) (byState.get(p.a.state) || byState.set(p.a.state, []).get(p.a.state)).push(p);
  const states = [...byState].sort(([x], [y]) => STATES[x].localeCompare(STATES[y]));
  const ready = loaded.map((c) => cityKey(c.city, c.state));
  const canonical = `${url.origin}/compare`;
  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Fairweather</a> › Compare cities</nav>
<section class="hero">
  <h1>Compare city weather</h1>
  <p class="intro">Pick any two places to see which is warmer, drier or just nicer, month by month.</p>
  <form id="pick" class="pick" action="/" method="get">
    <div class="pick-field"><label for="pickA">First place</label><input id="pickA" name="zip" type="text" enterkeyhint="next" placeholder="City or zip code" required></div>
    <span class="vs-mid" aria-hidden="true">vs</span>
    <div class="pick-field"><label for="pickB">Second place</label><input id="pickB" name="vs" type="text" enterkeyhint="go" placeholder="City or zip code" required></div>
    <button type="submit" class="cta">Compare</button>
  </form>
</section>
<script type="application/json" id="pickCities">${JSON.stringify(ready).replace(/</g, "\\u003c")}</script>
<script type="module" src="/compare-pick.js?v=1"></script>
${list.length ? `<section class="card links"><h2 class="label">Popular comparisons</h2><ul class="popular">${list.slice(0, POPULAR).map(item).join("")}</ul></section>
<section class="card links"><h2 class="label">All ${pairs.size} comparisons by state</h2><div class="folds">${states.map(([st, rows]) =>
    `<details><summary>${esc(STATES[st])}<span class="note">${rows.length}</span></summary><ul>${rows.map(item).join("")}</ul></details>`).join("\n")}</div></section>`
    : `<p class="intro">The first cities are loading now. Check back in an hour.</p>`}`;
  return html(page({
    title: "Compare Weather Between US Cities | Fairweather",
    description: "City vs city weather comparisons: which is warmer, more humid, rainier or snowier, and which has nicer weather, month by month.",
    canonical, ld: [], body,
  }), 3600);
}

