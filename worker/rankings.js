// Ranking pages for search and sharing: /rankings (all lists), /rankings/most-great-days and the
// other lists in LISTS, and /rankings/tx ("Best weather cities in Texas").
//
// Every ranking comes from one D1 query (loadedCities): the leaderboard row of each loaded city carries
// a small month summary (worker/board.js summarize), so no page reads KV or calls Open-Meteo. Lists
// only rank cities the cron has loaded, and grow as it loads more.

import { BANDS_TEXT, SCORE_TEXT } from "./scoretext.js";
import { yearBand } from "../public/score.js";
import { MONTHS, band, cityPath } from "../public/visit.js";
import { BAND_COLORS, STATES, asset, esc, html, loadedCities, page } from "./pages.js";

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const SHOW = 25; // rows on a list page
const STATE_MIN = 3; // cities a state needs before its page is in the sitemap
const F = (c) => Math.round((c * 9) / 5 + 32);
const SUMMER = [5, 6, 7];
const WINTER = [11, 0, 1];

// Yearly figures for a loaded city, in °F, inches and mph. null until its summary is stored.
export function stats(c) {
  const s = c.summary;
  if (!s) return null;
  const col = (k) => s.m.map((row) => row[k]);
  const mean = (idx, k) => idx.reduce((a, i) => a + s.m[i][k], 0) / idx.length;
  return {
    avg: c.avg,
    great: c.great,
    poor: c.poor,
    summerHi: F(mean(SUMMER, 0)),
    winterHi: F(mean(WINTER, 0)),
    winterLo: F(mean(WINTER, 1)),
    summerDew: F(mean(SUMMER, 2)),
    precip: col(3).reduce((a, b) => a + b, 0) / 25.4,
    wetDays: Math.round(col(4).reduce((a, w, i) => a + (w / 100) * MONTH_DAYS[i], 0)),
    cloud: Math.round(col(5).reduce((a, b) => a + b, 0) / 12),
    snow: col(7).reduce((a, b) => a + b, 0) / 2.54,
    wind: Math.round(s.wind / 1.609344),
    // Months with highs of 60 to 85°F and a dew point under 60°F: pleasant without heat or mugginess.
    mild: s.m.filter((row) => F(row[0]) >= 60 && F(row[0]) <= 85 && F(row[2]) < 60).length,
    mildList: s.m.map((row, i) => (F(row[0]) >= 60 && F(row[0]) <= 85 && F(row[2]) < 60 ? i : -1)).filter((i) => i >= 0),
  };
}

const deg = (v) => `${v}°F`;
const inches = (v) => `${v < 10 ? v.toFixed(1) : Math.round(v)}″`;

// Each list: its URL slug, the column it ranks by, and the words around it.
export const LISTS = [
  {
    slug: "most-great-days", short: "Most great days", col: "Great days", value: (s) => s.great, desc: true, fmt: String,
    title: "US Cities With the Most Great Weather Days",
    intro: "Days a year with a nice weather score of 80 or more: comfortable warmth, low humidity, little rain and some sun.",
  },
  {
    slug: "nicest-weather", short: "Nicest year-round", col: "Score", value: (s) => s.avg, desc: true, fmt: String,
    title: "US Cities With the Nicest Weather Year-Round",
    intro: "Ranked by the average nice weather score over the whole year, from 0 to 100.",
  },
  {
    slug: "fewest-bad-weather-days", short: "Fewest bad days", col: "Poor days", value: (s) => s.poor, desc: false, fmt: String,
    title: "US Cities With the Fewest Bad Weather Days",
    intro: "Days a year with a nice weather score under 40: too hot, too cold, too muggy, or wet and gray.",
  },
  {
    slug: "best-for-retirees", short: "Best for retirees", col: "Mild months", value: (s) => s.mild, desc: true, fmt: (v) => `${v} ${v === 1 ? "month" : "months"}`,
    title: "Best Weather for Retirees: The Mildest, Driest US Cities",
    intro: "Months with average highs between 60 and 85°F and a summer-comfortable dew point under 60°F. Ties go to the higher year-round score.",
  },
  {
    slug: "least-humid", short: "Least humid summers", col: "Summer dew point", value: (s) => s.summerDew, desc: false, fmt: deg,
    title: "Least Humid US Cities in Summer",
    intro: "Average dew point in June, July and August. Under 55°F feels comfortable; over 65°F feels muggy.",
  },
  {
    slug: "most-humid", short: "Muggiest summers", col: "Summer dew point", value: (s) => s.summerDew, desc: true, fmt: deg,
    title: "Most Humid US Cities in Summer",
    intro: "Average dew point in June, July and August. Over 65°F feels muggy; over 70°F, oppressive.",
  },
  {
    slug: "sunniest", short: "Sunniest", col: "Cloud cover", value: (s) => s.cloud, desc: false, fmt: (v) => `${v}%`,
    title: "Sunniest US Cities",
    intro: "Ranked by average cloud cover through the year: the lower, the more sun.",
  },
  {
    slug: "driest", short: "Driest", col: "Precipitation", value: (s) => s.precip, desc: false, fmt: inches,
    title: "Driest US Cities",
    intro: "Average yearly rain and melted snow.",
  },
  {
    slug: "rainiest", short: "Most rainy days", col: "Wet days", value: (s) => s.wetDays, desc: true, fmt: String,
    title: "US Cities With the Most Rainy Days",
    intro: "Days a year with at least 0.04″ (1 mm) of rain or melted snow.",
  },
  {
    slug: "warmest-winters", short: "Warmest winters", col: "Winter high", value: (s) => s.winterHi, desc: true, fmt: deg,
    title: "US Cities With the Warmest Winters",
    intro: "Average high in December, January and February.",
  },
  {
    slug: "coolest-summers", short: "Coolest summers", col: "Summer high", value: (s) => s.summerHi, desc: false, fmt: deg,
    title: "US Cities With the Coolest Summers",
    intro: "Average high in June, July and August.",
  },
  {
    slug: "hottest-summers", short: "Hottest summers", col: "Summer high", value: (s) => s.summerHi, desc: true, fmt: deg,
    title: "US Cities With the Hottest Summers",
    intro: "Average high in June, July and August.",
  },
  {
    slug: "snowiest", short: "Snowiest", col: "Snow", value: (s) => s.snow, desc: true, fmt: inches,
    title: "Snowiest US Cities",
    intro: "Average yearly snowfall.",
  },
  {
    slug: "least-windy", short: "Least windy", col: "Average wind", value: (s) => s.wind, desc: false, fmt: (v) => `${v} mph`,
    title: "Least Windy US Cities",
    intro: "Average daily wind speed over the year.",
  },
];
const BY_SLUG = Object.fromEntries(LISTS.map((l) => [l.slug, l]));

// The cities with stats, ranked for one list. Ties: the higher year-round score first.
export function rank(list, cities) {
  return cities.filter((c) => c.stats && list.value(c.stats) != null)
    .sort((a, b) => {
      const d = list.value(a.stats) - list.value(b.stats);
      return (list.desc ? -d : d) || b.avg - a.avg;
    });
}

async function citiesWithStats(env) {
  return (await loadedCities(env)).map((c) => ({ ...c, stats: stats(c) }));
}

// States with at least `min` loaded cities: [[ST, cities]].
function statesWith(cities, min) {
  const by = {};
  for (const c of cities) (by[c.state] ||= []).push(c);
  return Object.entries(by).filter(([, list]) => list.length >= min).sort((a, b) => STATES[a[0]].localeCompare(STATES[b[0]]));
}

// Sitemap paths: the index, every list, and states with enough cities.
export function rankingPaths(cities) {
  const ready = cities.filter((c) => c.summary);
  if (!ready.length) return [];
  return ["/rankings", ...LISTS.map((l) => `/rankings/${l.slug}`),
    ...statesWith(ready, STATE_MIN).map(([st]) => `/rankings/${st.toLowerCase()}`)];
}

// Where a city stands on a few lists, for its guide: [{ list, place, of }].
export function cityRanks(cities, zip) {
  const all = cities.map((c) => ({ ...c, stats: stats(c) }));
  return ["nicest-weather", "most-great-days", "least-humid", "sunniest", "driest", "warmest-winters"].map((slug) => {
    const ranked = rank(BY_SLUG[slug], all);
    const place = ranked.findIndex((c) => c.zip === zip) + 1;
    return place ? { list: BY_SLUG[slug], place, of: ranked.length } : null;
  }).filter(Boolean);
}

const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;
const chip = (s) => `<span class="chip" style="background:${BAND_COLORS[band(s)]}">${s}</span>`;
const yearChip = (s) => `<span class="chip" style="background:${BAND_COLORS[yearBand(s)]}">${s}</span>`;
const cityLink = (c) => `<a href="${cityPath(c.city, c.state)}">${esc(c.city)}, ${c.state}</a>`;

function crumbs(last) {
  return `<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Fairweather</a> › ${last ? `<a href="/rankings">Rankings</a> › ${esc(last)}` : "Rankings"}</nav>`;
}

function itemList(url, name, rows) {
  return {
    "@context": "https://schema.org", "@type": "ItemList", name,
    itemListElement: rows.map((c, i) => ({ "@type": "ListItem", position: i + 1, url: `${url.origin}${cityPath(c.city, c.state)}`, name: `${c.city}, ${c.state}` })),
  };
}

function breadcrumbs(url, name, path) {
  return {
    "@context": "https://schema.org", "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Fairweather", item: `${url.origin}/` },
      { "@type": "ListItem", position: 2, name: "Rankings", item: `${url.origin}/rankings` },
      { "@type": "ListItem", position: 3, name, item: `${url.origin}${path}` },
    ],
  };
}

async function coverage(env, n) {
  const total = ((await asset(env, "/data/cities.json")) || []).length || 300;
  return n >= total ? `The ${total} biggest US cities, from 10 years of daily weather.` : `${n} of the ${total} biggest US cities, from 10 years of daily weather.`;
}

function loading(url, title) {
  const body = `${crumbs(title)}<section class="hero"><h1>${esc(title)}</h1><p class="intro">The first cities are loading now. Check back in an hour.</p></section>`;
  return html(page({ nav: "rankings", title: `${title} | Fairweather`, description: "", canonical: null, ld: [], body, noindex: true }), 600);
}

// ---------- one list ----------
export async function rankingPage(url, env, slug) {
  const list = BY_SLUG[slug];
  if (!list) return null;
  const cities = await citiesWithStats(env);
  const ranked = rank(list, cities);
  if (!ranked.length) return loading(url, list.title);
  const top = ranked.slice(0, SHOW);
  const first = top[0];
  const path = `/rankings/${slug}`;
  const lead = `${first.city}, ${first.state} tops the list at ${list.fmt(list.value(first.stats))}${
    top[1] ? `, ahead of ${top[1].city} (${list.fmt(list.value(top[1].stats))})${top[2] ? ` and ${top[2].city} (${list.fmt(list.value(top[2].stats))})` : ""}` : ""}.`;
  const extra = slug === "best-for-retirees"
    ? (c) => `<td class="diff">${esc(c.stats.mildList.map((i) => MONTHS[i].slice(0, 3)).join(", ") || "None")}</td>` : null;
  const showGreat = list.col !== "Great days";
  const showScore = list.col !== "Score";
  const body = `
${crumbs(list.short)}
<section class="hero">
  <h1>${esc(list.title)}</h1>
  <p class="intro">${esc(list.intro)} ${esc(await coverage(env, ranked.length))}</p>
</section>
<section class="card">
  <p class="lead">${esc(lead)}</p>
  <div class="table-wrap"><table class="months ranking">
    <thead><tr><th scope="col">#</th><th scope="col">City</th><th scope="col">${esc(list.col)}</th>${extra ? `<th scope="col" class="diff">Which months</th>` : ""}${showGreat ? `<th scope="col" class="opt">Great days</th>` : ""}${showScore ? `<th scope="col">Score</th>` : ""}</tr></thead>
    <tbody>${top.map((c, i) => `<tr><td class="rank">${i + 1}</td><th scope="row">${cityLink(c)}</th><td class="metric">${esc(list.fmt(list.value(c.stats)))}</td>${extra ? extra(c) : ""}${showGreat ? `<td class="opt">${c.great ?? ""}</td>` : ""}${showScore ? `<td>${yearChip(c.avg)}</td>` : ""}</tr>`).join("\n")}</tbody>
  </table></div>
  ${ranked.length > SHOW ? `<p class="note">Showing the top ${SHOW} of ${ranked.length} cities.</p>` : ""}
  ${slug === "most-great-days" ? `<p class="note"><a href="/top-25">See it as a chart you can share</a></p>` : ""}
</section>
${otherLists(slug)}
${howScore()}`;
  return html(page({ nav: "rankings",
    title: `${list.title} (${new Date().getUTCFullYear()}) | Fairweather`,
    description: `${list.title}, ranked: ${top.slice(0, 5).map((c) => c.city).join(", ")} and more. ${list.intro}`,
    canonical: `${url.origin}${path}`,
    ld: [breadcrumbs(url, list.short, path), itemList(url, list.title, top)],
    body,
  }), 3600); // rankings change as the cron loads cities
}

// ---------- one state ----------
export async function statePage(url, env, st) {
  const state = st.toUpperCase();
  if (!STATES[state]) return null;
  const name = STATES[state];
  const title = `Best Weather Cities in ${name}`;
  const cities = (await citiesWithStats(env)).filter((c) => c.state === state && c.stats);
  if (!cities.length) return loading(url, title);
  const ranked = rank(BY_SLUG["nicest-weather"], cities);
  const path = `/rankings/${st}`;
  const first = ranked[0];
  const lead = ranked.length === 1
    ? `${first.city} is the only ${name} city in our rankings, with a year-round score of ${first.avg}.`
    : `${first.city} has the nicest weather of the ${ranked.length} ${name} cities ranked, with a year-round score of ${first.avg} and ${first.great} great days a year. ${ranked.at(-1).city} comes last at ${ranked.at(-1).avg}.`;
  const body = `
${crumbs(name)}
<section class="hero">
  <h1>${esc(title)}</h1>
  <p class="intro">${esc(name)} cities ranked by their year-round nice weather score, from 10 years of daily weather. It covers the ${ranked.length === 1 ? "one city" : `${ranked.length} cities`} here that rank among the 300 biggest in the US.</p>
</section>
<section class="card">
  <p class="lead">${esc(lead)}</p>
  <div class="table-wrap"><table class="months ranking">
    <thead><tr><th scope="col">#</th><th scope="col">City</th><th scope="col">Score</th><th scope="col" class="sm">Great days</th><th scope="col">Summer high / winter low</th><th scope="col" class="opt">Summer dew point</th><th scope="col" class="opt">Precip</th></tr></thead>
    <tbody>${ranked.map((c, i) => `<tr><td class="rank">${i + 1}</td><th scope="row"><a href="${cityPath(c.city, c.state)}">${esc(c.city)}</a></th><td>${yearChip(c.avg)}</td><td class="sm">${c.great ?? ""}</td><td>${c.stats.summerHi}° / ${c.stats.winterLo}°</td><td class="opt">${c.stats.summerDew}°F</td><td class="opt">${inches(c.stats.precip)}</td></tr>`).join("\n")}</tbody>
  </table></div>
</section>
${otherLists(null)}
${howScore()}`;
  return html(page({ nav: "rankings",
    title: `${title} | Fairweather`,
    description: `${name} cities ranked by nice weather: ${ranked.slice(0, 5).map((c) => c.city).join(", ")}. Temperature, humidity, rain and great days for each.`,
    canonical: `${url.origin}${path}`,
    ld: [breadcrumbs(url, name, path), itemList(url, title, ranked)],
    body,
    noindex: ranked.length < STATE_MIN,
  }), 3600);
}

// ---------- index ----------
export async function rankingsIndex(url, env) {
  const cities = await citiesWithStats(env);
  const ready = cities.filter((c) => c.stats);
  if (!ready.length) return loading(url, "US city weather rankings");
  const cards = LISTS.map((list) => {
    const top = rank(list, ready).slice(0, 3);
    return `<section class="card links rank-card"><h2 class="label"><a href="/rankings/${list.slug}">${esc(list.short)}</a></h2><ol class="ranked">${top.map((c) =>
      `<li><a href="${cityPath(c.city, c.state)}">${esc(c.city)}, ${c.state}</a><span class="rank-val">${esc(list.fmt(list.value(c.stats)))}</span></li>`).join("")}</ol>
      <a class="more" href="/rankings/${list.slug}">See the top ${Math.min(SHOW, ready.length)} →</a></section>`;
  }).join("\n");
  const states = statesWith(ready, 1);
  const body = `
${crumbs(null)}
<section class="hero">
  <h1>US city weather rankings</h1>
  <p class="intro">Which US cities have the most great days, the least humidity, the sunniest skies or the mildest winters. ${esc(await coverage(env, ready.length))}</p>
  <a class="cta" href="/top-25">See the Top 25 for great weather</a>
</section>
<div class="rank-grid">${cards}</div>
${monthsCard()}
<section class="card links"><h2 class="label">Best weather cities by state</h2><ul>${states.map(([st, list]) =>
    `<li><a href="/rankings/${st.toLowerCase()}">${esc(STATES[st])}</a><span class="note">${list.length} ${list.length === 1 ? "city" : "cities"}</span></li>`).join("")}</ul></section>`;
  return html(page({ nav: "rankings",
    title: "US City Weather Rankings: Most Great Days, Least Humid, Sunniest | Fairweather",
    description: "Rankings of the biggest US cities by weather: most great days, least humid summers, sunniest, driest, warmest winters, best for retirees and more.",
    canonical: `${url.origin}/rankings`,
    ld: [],
    body,
  }), 3600);
}

function otherLists(current) {
  return `<section class="card links"><h2 class="label">More rankings</h2><ul>${LISTS.filter((l) => l.slug !== current).map((l) =>
    `<li><a href="/rankings/${l.slug}">${esc(l.short)}</a></li>`).join("")}<li><a href="/rankings">All rankings and states</a></li></ul></section>`;
}

function howScore() {
  return `<section class="card how"><h2 class="label">How the score works</h2><p>${SCORE_TEXT} ${BANDS_TEXT} Figures are averages of daily data for the last 10 years.</p></section>`;
}

// The rankings card on a city guide.
export function cityRanksCard(city, ranks) {
  if (!ranks.length) return "";
  return `<section class="card links"><h2 class="label">How ${esc(city)} ranks</h2><ul>${ranks.map(({ list, place, of }) =>
    `<li><a href="/rankings/${list.slug}">${esc(list.short)}</a><span class="rank-val">${ordinal(place)} of ${of}</span></li>`).join("")}</ul></section>`;
}

// ---------- months: /where-to-go/march and /where-to-go/march/fl ----------
export const MONTH_SLUGS = MONTHS.map((m) => m.toLowerCase());

// One month's figures for a loaded city, in °F and inches. null until its summary is stored.
function monthStats(c, i) {
  const row = c.summary?.m?.[i];
  if (!row) return null;
  const [hi, lo, dew, precip, wet, cloud, score, snow] = row;
  return { hi: F(hi), lo: F(lo), dew: F(dew), precip: precip / 25.4, wet, cloud, score, snow: snow / 2.54 };
}

// Cities ranked by their nice weather score in month i (ties: the higher year-round score).
function rankMonth(cities, i) {
  return cities.map((c) => ({ ...c, mon: monthStats(c, i) })).filter((c) => c.mon)
    .sort((a, b) => b.mon.score - a.mon.score || b.avg - a.avg);
}

export function monthPaths(cities) {
  const ready = cities.filter((c) => c.summary);
  if (!ready.length) return [];
  const states = statesWith(ready, STATE_MIN).map(([st]) => st.toLowerCase());
  return MONTH_SLUGS.flatMap((m) => [`/where-to-go/${m}`, ...states.map((st) => `/where-to-go/${m}/${st}`)]);
}

const feel = (d) => (d >= 65 ? "muggy" : d >= 55 ? "a bit humid" : "comfortable");

export async function monthPage(url, env, monthSlug, st) {
  const i = MONTH_SLUGS.indexOf(monthSlug);
  if (i < 0) return null;
  const month = MONTHS[i];
  const state = st ? st.toUpperCase() : null;
  if (state && !STATES[state]) return null;
  const where = state ? STATES[state] : null;
  const title = where ? `${where} Weather in ${month}: Best Cities to Visit` : `Where to Go in ${month}: US Cities With the Best Weather`;
  const all = await loadedCities(env);
  const ranked = rankMonth(state ? all.filter((c) => c.state === state) : all, i);
  if (!ranked.length) return loading(url, title);
  const path = `/where-to-go/${monthSlug}${state ? `/${st}` : ""}`;
  const top = ranked.slice(0, SHOW);
  const [a, b, c] = top;
  const lead = `${a.city}${state ? "" : `, ${a.state}`} has the nicest ${month} weather${state ? ` in ${where}` : ""}, scoring ${a.mon.score} (${band(a.mon.score)}) with highs around ${a.mon.hi}°F and ${feel(a.mon.dew)} air${
    b ? `. ${b.city} (${b.mon.score})${c ? ` and ${c.city} (${c.mon.score})` : ""} come next` : ""}.`;
  const great = ranked.filter((x) => x.mon.score >= 80).length;
  const warmest = [...ranked].sort((x, y) => y.mon.hi - x.mon.hi).slice(0, 5);
  const crumbs = `<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Fairweather</a> › <a href="/rankings">Rankings</a> › ${
    where ? `<a href="/where-to-go/${monthSlug}">${month}</a> › ${esc(where)}` : month}</nav>`;
  const monthNav = `<section class="card links"><h2 class="label">${where ? `${esc(where)} in other months` : "Other months"}</h2><ul class="months-nav">${MONTH_SLUGS.map((m, k) =>
    k === i ? `<li><strong>${MONTHS[k]}</strong></li>` : `<li><a href="/where-to-go/${m}${state ? `/${st}` : ""}">${MONTHS[k]}</a></li>`).join("")}</ul></section>`;
  const states = state ? [] : statesWith(all.filter((x) => x.summary), 1);
  const body = `
${crumbs}
<section class="hero">
  <h1>${esc(title)}</h1>
  <p class="intro">${esc(where ? `${where} cities` : "The biggest US cities")} ranked by their nice weather score in ${month}, from 10 years of daily weather. ${
    great ? `${great} of ${ranked.length} ${ranked.length === 1 ? "city rates" : "cities rate"} great (80 or more) in ${month}.` : `None of the ${ranked.length} cities rates great (80 or more) in ${month}.`}</p>
</section>
<section class="card">
  <p class="lead">${esc(lead)}</p>
  <div class="table-wrap"><table class="months ranking">
    <thead><tr><th scope="col">#</th><th scope="col">City</th><th scope="col">${month} score</th><th scope="col">High / low</th><th scope="col" class="opt">Precip</th><th scope="col" class="opt">Dew point</th></tr></thead>
    <tbody>${top.map((x, k) => `<tr><td class="rank">${k + 1}</td><th scope="row">${cityLink(x)}</th><td>${chip(x.mon.score)}</td><td>${x.mon.hi}° / ${x.mon.lo}°</td><td class="opt">${inches(x.mon.precip)}</td><td class="opt">${x.mon.dew}°</td></tr>`).join("\n")}</tbody>
  </table></div>
  ${ranked.length > SHOW ? `<p class="note">Showing the top ${SHOW} of ${ranked.length} cities.</p>` : ""}
</section>
${warmest.length >= 3 ? `<section class="card links"><h2 class="label">Warmest in ${month}${where ? ` in ${esc(where)}` : ""}</h2><ol class="ranked">${warmest.map((x) =>
    `<li><a href="${cityPath(x.city, x.state)}">${esc(x.city)}, ${x.state}</a><span class="rank-val">${x.mon.hi}°F</span></li>`).join("")}</ol></section>` : ""}
${monthNav}
${states.length ? `<section class="card links"><h2 class="label">${month} by state</h2><ul>${states.map(([s, list]) =>
    `<li><a href="/where-to-go/${monthSlug}/${s.toLowerCase()}">${esc(STATES[s])}</a><span class="note">${list.length} ${list.length === 1 ? "city" : "cities"}</span></li>`).join("")}</ul></section>` : ""}
${howScore()}`;
  return html(page({ nav: "rankings",
    title: `${title} | Fairweather`,
    description: `The ${where ? `${where} ` : "US "}cities with the nicest weather in ${month}: ${top.slice(0, 5).map((x) => x.city).join(", ")}. Highs, lows, rain and humidity for each.`,
    canonical: `${url.origin}${path}`,
    ld: [
      {
        "@context": "https://schema.org", "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Fairweather", item: `${url.origin}/` },
          { "@type": "ListItem", position: 2, name: "Rankings", item: `${url.origin}/rankings` },
          { "@type": "ListItem", position: 3, name: where ? `${where} in ${month}` : month, item: `${url.origin}${path}` },
        ],
      },
      itemList(url, title, top),
    ],
    body,
    noindex: Boolean(state) && ranked.length < STATE_MIN,
  }), 3600);
}

// The "where to go each month" card on the rankings index.
export function monthsCard() {
  return `<section class="card links"><h2 class="label">Where to go each month</h2><ul class="months-nav">${MONTH_SLUGS.map((m, k) =>
    `<li><a href="/where-to-go/${m}">${MONTHS[k]}</a></li>`).join("")}</ul></section>`;
}
