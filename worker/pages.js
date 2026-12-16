// Server-rendered city pages for search engines: /weather (all cities), /weather/tx/austin
// ("Best time to visit Austin, TX" and Austin's weather by month), and /sitemap.xml.
//
// Pages use the climate stored in KV for the city's zip, and build it from the NOAA files when it's
// missing (~10 ms of CPU, only for the ~300 cities in cities.json). A city is listed (index,
// sitemap, rankings) once the leaderboard's cron (worker/board.js) has loaded it.

import { SCORE_VERSION, DATA_VERSION, SHOWN_VERSIONS } from "./climate.js";
import { NOAA_LAST } from "./noaa.js";
import { comparePage, compareIndex, comparePairs, partnersOf } from "./compare.js";
import { MONTH_SLUGS, cityRanks, cityRanksCard, monthPage, monthPaths, rankingPage, rankingPaths, rankingsIndex, statePage } from "./rankings.js";
import { INFO_PAGES } from "./info.js";
import { top25Page } from "./top25.js";
import { adsOn } from "./ads.js";
import { EMBED_VERSION, embedMissing, embedOptions, embedPage, embedResponse } from "./embed.js";
import { MONTHS, OLD_SLUGS, band, bestMonths, cityName, cityPath, slug, listMonths, monthFeel, stretchText, visitSummary } from "../public/visit.js";

const VERSION = `${SCORE_VERSION}.${DATA_VERSION}`;
const PAGE_SECONDS = 6 * 3600;
// Bump when the page template changes (header, sidebar), so cached pages are rebuilt on deploy.
const TEMPLATE_VERSION = 17;
const GRID = 0.25;
export const BAND_COLORS = { Great: "#7fe3a5", Nice: "#d7ec74", Fair: "#ffcf6e", Poor: "#ff9a76" };

// Guide URLs that changed when a city's name was cleaned up.
const RENAMED = { "/weather/ky/louisville-jefferson-county-metro-government": "/weather/ky/louisville" };

export const STATES = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut",
  DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland",
  MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana",
  NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
  RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah",
  VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", PR: "Puerto Rico",
};


export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const F = (c) => Math.round((c * 9) / 5 + 32);
export const C = (c) => Math.round(c);
export const inch = (mm) => (mm / 25.4).toFixed(1);
export const mph = (kmh) => Math.round(kmh / 1.609344);
const snap = (deg) => Math.round(deg / GRID) * GRID;

// GET routes handled here, or null to fall through to static assets.
export async function pages(request, url, env, ctx) {
  const path = url.pathname;
  if (path === "/sitemap.xml") return cached(request, ctx, () => sitemap(url, env));
  if (INFO_PAGES[path]) {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    return cached(request, ctx, () => infoPage(url, env, path), adsOn(env) ? "ads" : "");
  }
  if (["/top-25", "/top25"].includes(path.toLowerCase().replace(/\/+$/, ""))) {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    if (path !== "/top-25") return Response.redirect(`${url.origin}/top-25`, 301);
    return cached(request, ctx, () => top25Page(url, env));
  }
  if (path.startsWith("/embed/")) return embed(request, url, env, ctx);
  if (path === "/embed") {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    return cached(request, ctx, () => embedIndex(url, env));
  }
  const section = ["/weather", "/compare", "/rankings", "/where-to-go"].find((s) => path.toLowerCase() === s || path.toLowerCase().startsWith(`${s}/`));
  if (!section) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });

  // Canonical form: lowercase, no trailing slash.
  const clean = path.toLowerCase().replace(/\/+$/, "") || "/";
  if (clean !== path) return Response.redirect(`${url.origin}${clean}`, 301);

  if (section === "/where-to-go") {
    const w = path.match(/^\/where-to-go\/([a-z]+)(?:\/([a-z]{2}))?$/);
    if (!w) return notFound(url, null);
    return cached(request, ctx, async () => (await monthPage(url, env, w[1], w[2])) || notFound(url, null));
  }

  if (section === "/rankings") {
    if (path === "/rankings") return cached(request, ctx, () => rankingsIndex(url, env));
    const r = path.match(/^\/rankings\/([a-z-]+)$/);
    if (!r) return notFound(url, null);
    const build = r[1].length === 2 ? () => statePage(url, env, r[1]) : () => rankingPage(url, env, r[1]);
    return cached(request, ctx, async () => (await build()) || notFound(url, null));
  }

  if (section === "/compare") {
    if (path === "/compare") return cached(request, ctx, () => compareIndex(url, env));
    const c = path.match(/^\/compare\/([a-z0-9-]+-[a-z]{2})-vs-([a-z0-9-]+-[a-z]{2})$/);
    if (!c) return notFound(url, null);
    // Old city names ("urban-honolulu-hi") and one address per pair: cities in alphabetical order.
    const [x, y] = [c[1], c[2]].map((k) => k.replace(/^(.+)-([a-z]{2})$/, (all, s, st) => (OLD_SLUGS[s] ? `${OLD_SLUGS[s]}-${st}` : all)));
    if (x !== c[1] || y !== c[2] || x > y) return Response.redirect(`${url.origin}/compare/${[x, y].sort().join("-vs-")}`, 301);
    return cached(request, ctx, () => comparePage(url, env, c[1], c[2]));
  }

  if (path === "/weather") return cached(request, ctx, () => indexPage(url, env));
  const m = path.match(/^\/weather\/([a-z]{2})\/([a-z0-9-]+)$/);
  if (!m) return notFound(url, null);
  if (RENAMED[path]) return Response.redirect(`${url.origin}${RENAMED[path]}`, 301);
  if (OLD_SLUGS[m[2]]) return Response.redirect(`${url.origin}/weather/${m[1]}/${OLD_SLUGS[m[2]]}`, 301);
  return cached(request, ctx, () => cityPage(url, env, m[1].toUpperCase(), m[2]));
}

export async function cached(request, ctx, build, variant = "") {
  const key = new Request(new URL(request.url).toString().split("?")[0] + `?v=${VERSION}.${TEMPLATE_VERSION}${variant}`);
  const hit = await caches.default.match(key);
  if (hit) return hit;
  const res = await build();
  if (res.status === 200) ctx.waitUntil(caches.default.put(key, res.clone()));
  return res;
}

export async function asset(env, path) {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local${path}`));
  return res.ok ? res.json() : null;
}

// Builds a zip's average year when KV doesn't have it: index.js registers its getCell here
// (pages.js can't import index.js, which imports pages.js).
let buildCell = null;
export function setCellBuilder(fn) {
  buildCell = fn;
}

// The average year for a city's zip: from KV (the current data version), else built now.
export async function storedCell(env, zip, lat, lon) {
  if (env.CLIMATE) {
    const key = `${snap(lat).toFixed(2)},${snap(lon).toFixed(2)}`;
    for (const v of SHOWN_VERSIONS) {
      const cell = await env.CLIMATE.get(`v${v}:${NOAA_LAST}:${key}:${zip}`, "json");
      if (cell) return cell;
    }
  }
  if (!buildCell) return null;
  const got = await buildCell(env, { waitUntil() {} }, { zip, lat, lon });
  return got.error ? null : got.cell;
}

// Big cities the cron has loaded, from the leaderboard table:
// [{ zip, city, state, avg, nice, great, poor, updated, summary }]. summary (worker/board.js summarize)
// is parsed, or null until the cron has filled it in.
export async function loadedCities(env) {
  if (!env.DB) return [];
  const query = (cols) => env.DB.prepare(
    `SELECT ${cols} FROM board
      WHERE source = 'city' AND version IN (${SHOWN_VERSIONS.map(() => "?").join(",")}) AND last_year = ? ORDER BY avg DESC`
  ).bind(...SHOWN_VERSIONS, NOAA_LAST).all();
  const base = "zip, city, state, avg, nice, great, poor, updated";
  let results;
  try {
    ({ results } = await query(`${base}, summary`));
  } catch {
    try {
      ({ results } = await query(base)); // summary column not added yet
    } catch {
      return []; // table not created yet
    }
  }
  // Rows stored before a city was renamed in cities.json ("Louisville/Jefferson County metro government", "Urban Honolulu").
  // While the cron upgrades old rows a city can briefly have two; keep the first (best) one.
  const seen = new Set();
  return results.filter((r) => r.city && STATES[r.state] && !seen.has(r.zip) && seen.add(r.zip)).map((r) => ({
    ...r, city: cityName(r.city), summary: r.summary ? JSON.parse(r.summary) : null,
  }));
}

// ---------- embeddable widget (worker/embed.js) ----------
async function embed(request, url, env, ctx) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const opts = embedOptions(url);
  const variant = `.e${EMBED_VERSION}.${opts.units}.${opts.theme}.${opts.size}`;
  return cached(request, ctx, async () => {
    const cities = (await asset(env, "/data/cities.json")) || [];
    let zip, name, guide;
    const p = url.pathname.toLowerCase().replace(/\/+$/, "");
    const z = p.match(/^\/embed\/zip\/(\d{5})$/);
    const c = p.match(/^\/embed\/([a-z]{2})\/([a-z0-9-]+)$/);
    if (z) {
      zip = z[1];
    } else if (c) {
      const entry = cities.find(([, city, st]) => st === c[1].toUpperCase() && slug(city) === c[2]);
      if (entry) zip = entry[0];
    }
    if (!zip) return embedResponse(embedMissing(url.origin, null, opts), 404);
    const place = (await asset(env, `/data/zips/${zip.slice(0, 3)}.json`))?.[zip];
    if (!place) return embedResponse(embedMissing(url.origin, null, opts), 404);
    const entry = cities.find(([cz]) => cz === zip);
    if (entry) {
      name = `${entry[1]}, ${entry[2]}`;
      guide = cityPath(entry[1], entry[2]);
    } else {
      name = place[2] ? `${place[2]}, ${place[3]} ${zip}` : `Zip ${zip}`;
      guide = `/?zip=${zip}`;
    }
    const cell = await storedCell(env, zip, place[0], place[1]);
    if (!cell) return embedResponse(embedMissing(url.origin, { name, zip, guide }, opts), 404);
    return embedResponse(embedPage(url.origin, { name, zip, guide }, cell, opts));
  }, variant);
}

// The /embed page: what the free widget is, and a picker with preview and paste code.
async function embedIndex(url, env) {
  const [loaded, cities] = await Promise.all([loadedCities(env), asset(env, "/data/cities.json")]);
  const ready = new Set(loaded.map((c) => `${c.city}|${c.state}`));
  // Biggest cities first in the picker's default, alphabetical in the list.
  const first = (cities || []).find(([, city, st]) => ready.has(`${city.split("/")[0]}|${st}`));
  const pick = first ? { city: first[1].split("/")[0], state: first[2] } : null;
  const options = loaded.slice().sort((a, b) => a.city.localeCompare(b.city) || a.state.localeCompare(b.state))
    .map((c) => `<option value="${c.state}|${esc(c.city)}"${pick && c.city === pick.city && c.state === pick.state ? " selected" : ""}>${esc(c.city)}, ${c.state}</option>`).join("");
  const faq = [
    ["Is it free?", "Yes. Use it on as many pages as you like, on any site, personal or commercial. We only ask that you keep the small link under the widget."],
    ["Does it track my readers?", "No. The widget has no ads, cookies or scripts, and loads nothing from anyone else."],
    ["Will it stay up to date?", "Yes. It shows the latest 10-year averages, and updates on its own when we refresh the data."],
    ["Does it work on phones?", "Yes. It shrinks to fit narrow screens. The compact size suits sidebars."],
    ["Can I embed a place that isn't listed?", "Yes. Look up any US zip code on Fairweather and tap Embed next to Save."],
  ];
  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Fairweather</a> › Weather widget</nav>
<section class="hero">
  <h1>Free climate widget for your site</h1>
  <p class="intro">Show readers when the weather is nicest in any US city: a year-round score, each month's score, and average highs and lows. Made for travel blogs, moving guides and real estate listings. Pick a city, choose a style, and paste the code.</p>
</section>
${pick ? `<section class="card span4 embed-card">
  <label class="label" for="embedCity">City</label>
  <select id="embedCity" class="embed-select">${options}</select>
  <div id="embedPanel"></div>
</section>
<script type="module">
import { mountEmbed } from "/embed-ui.js?v=1";
const sel = document.getElementById("embedCity");
const place = () => { const [state, city] = sel.value.split("|"); return { city, state }; };
const panel = mountEmbed(document.getElementById("embedPanel"), place());
sel.addEventListener("change", () => panel.setPlace(place()));
</script>` : `<p class="intro">The first cities are loading now. Check back in an hour.</p>`}
<section class="card faq embed-card">
  <h2 class="label">Questions</h2>
  ${faq.map(([q, a]) => `<h3>${esc(q)}</h3><p>${esc(a)}</p>`).join("\n  ")}
</section>`;
  return html(page({
    title: "Free Weather Widget for Your Website: Climate by Month | Fairweather",
    description: "A free, ad-free climate widget for travel and real estate sites: the nicest months, monthly scores and average highs and lows for any US city. Copy and paste.",
    canonical: `${url.origin}/embed`,
    ld: [{
      "@context": "https://schema.org", "@type": "FAQPage",
      mainEntity: faq.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })),
    }],
    body,
    nav: null,
  }));
}

// ---------- city page ----------
async function cityPage(url, env, state, citySlug) {
  const cities = (await asset(env, "/data/cities.json")) || [];
  const entry = cities.find(([, city, st]) => st === state && slug(city) === citySlug);
  if (!entry) return notFound(url, null);
  const [zip, city] = entry;
  const shard = await asset(env, `/data/zips/${zip.slice(0, 3)}.json`);
  const place = shard?.[zip];
  const cell = place ? await storedCell(env, zip, place[0], place[1]) : null;
  if (!cell) return notFound(url, { zip, city, state });

  const [others, coords] = await Promise.all([loadedCities(env), asset(env, "/data/city-coords.json")]);
  const compareWith = partnersOf(comparePairs(cities, coords || {}, others), zip, cities).slice(0, 10);
  const name = `${city}, ${state}`;
  const stateName = STATES[state] || state;
  const months = cell.months;
  const avg = Math.round(cell.days.score.reduce((a, b) => a + b, 0) / cell.days.score.length);
  const { best, avoid } = bestMonths(months);
  const hottest = months.reduce((b, m, i) => (m.hi > months[b].hi ? i : b), 0);
  const coldest = months.reduce((b, m, i) => (m.lo < months[b].lo ? i : b), 0);
  const wettest = months.reduce((b, m, i) => (m.precip > months[b].precip ? i : b), 0);
  const driest = months.reduce((b, m, i) => (m.precip < months[b].precip ? i : b), 0);
  const snowIn = (cell.year.snow || 0) / 2.54;
  const great = cell.counts ? cell.counts.year.great : null;
  const summary = visitSummary(city, months, cell.best);
  const path = cityPath(city, state);
  const canonical = `${url.origin}${path}`;
  const title = `Best Time to Visit ${name}: Weather by Month | Fairweather`;
  const description = `The best time to visit ${city} is ${stretchText(cell.best)}. Average highs, lows, rain, humidity, wind, clouds and a nice weather score for every month in ${name}.`;

  const faq = [
    [`When is the best time to visit ${city}?`, summary],
    [`What is the hottest month in ${city}?`,
      `${MONTHS[hottest]} is the hottest month in ${city}, with average highs of ${F(months[hottest].hi)}°F (${C(months[hottest].hi)}°C) and lows of ${F(months[hottest].lo)}°F.`],
    [`What is the coldest month in ${city}?`,
      `${MONTHS[coldest]} is the coldest, with average lows of ${F(months[coldest].lo)}°F (${C(months[coldest].lo)}°C) and highs of ${F(months[coldest].hi)}°F.`],
    [`What is the rainiest month in ${city}?`,
      `${MONTHS[wettest]} gets the most precipitation, about ${inch(months[wettest].precip)} inches on average. ${MONTHS[driest]} is the driest, with about ${inch(months[driest].precip)} inches.`],
    [`Does it snow in ${city}?`, snowIn >= 1
      ? `Yes. ${city} averages about ${Math.round(snowIn)} inches of snow a year, on roughly ${cell.year.snowDays} days with measurable snowfall.`
      : `Rarely. ${city} averages less than an inch of snow a year.`],
  ];
  if (great != null) {
    faq.push([`How many great weather days a year does ${city} get?`,
      `About ${great} days a year rate great (a nice weather score of 80 or more), and about ${cell.counts.year.poor} rate poor, based on ${cell.years[0]} to ${cell.years[1]}.`]);
  }

  const sameState = others.filter((o) => o.state === state && o.zip !== zip).slice(0, 8);
  const similar = others.filter((o) => o.zip !== zip && o.state !== state)
    .sort((a, b) => Math.abs(a.avg - avg) - Math.abs(b.avg - avg)).slice(0, 6);

  const ld = [
    {
      "@context": "https://schema.org", "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Fairweather", item: `${url.origin}/` },
        { "@type": "ListItem", position: 2, name: "City weather guides", item: `${url.origin}/weather` },
        { "@type": "ListItem", position: 3, name, item: canonical },
      ],
    },
    {
      "@context": "https://schema.org", "@type": "FAQPage",
      mainEntity: faq.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })),
    },
  ];

  const monthCards = months.map((m, i) => {
    const b = band(m.score);
    const tag = best.includes(i) ? `<span class="tag best">Best</span>` : avoid.includes(i) ? `<span class="tag avoid">Least nice</span>` : "";
    return `<article class="mcard">
  <h3>${MONTHS[i]} ${tag}</h3>
  <div class="mscore"><span class="dot" style="background:${BAND_COLORS[b]}"></span>${m.score} <small>${b}</small></div>
  <p>${cap(monthFeel(m))}. Highs around ${F(m.hi)}°F, lows ${F(m.lo)}°F. ${inch(m.precip)}″ of precipitation, with ${m.wet}% of days wet${m.snowDays >= 1 ? ` and about ${Math.round(m.snowDays)} snowy ${Math.round(m.snowDays) === 1 ? "day" : "days"}` : ""}.</p>
  <a class="month-link" href="/where-to-go/${MONTH_SLUGS[i]}">Where else is nice in ${MONTHS[i]} →</a>
</article>`;
  }).join("\n");

  const rows = months.map((m, i) => `<tr${best.includes(i) ? ' class="best"' : ""}>
  <th scope="row">${MONTHS[i]}</th><td>${F(m.hi)}° / ${F(m.lo)}°</td><td>${inch(m.precip)}″</td><td>${m.wet}%</td>
  <td>${F(m.dew)}°</td><td>${mph(m.wind)}</td><td>${m.cloud}%</td><td>${(m.snow / 2.54).toFixed(1)}″</td>
  <td><span class="chip" style="background:${BAND_COLORS[band(m.score)]}">${m.score}</span></td></tr>`).join("\n");

  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Fairweather</a> › <a href="/weather">City guides</a> › ${esc(stateName)}</nav>
<section class="hero">
  <h1>Best time to visit ${esc(name)}</h1>
  <div class="hero-score">${avg}</div>
  <div class="hero-label">Year-round nice weather score · ${band(avg)}</div>
  <div class="hero-best">Nicest ${esc(stretchText(cell.best))}</div>
  <a class="cta" href="/?zip=${zip}">Open the interactive year for ${esc(city)} →</a>
  <button type="button" class="pill embed-btn" data-embed data-city="${esc(city)}" data-state="${state}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 7l-5 5 5 5M16 7l5 5-5 5"/></svg><span>Embed on your site</span></button>
</section>

<div class="grid">
  <section class="card span4">
    <h2 class="label">When to go</h2>
    <p class="lead">${esc(summary)}</p>
    <div class="visit-row">
      <div><small>Best months</small><strong>${esc(listMonths(best))}</strong></div>
      ${avoid.length ? `<div><small>Least nice</small><strong>${esc(listMonths(avoid))}</strong></div>` : ""}
      ${great != null ? `<div><small>Great days a year</small><strong>${great}</strong></div>` : ""}
      <div><small>Precipitation a year</small><strong>${inch(cell.year.precip)}″${snowIn >= 1 ? ` · ${Math.round(snowIn)}″ snow` : ""}</strong></div>
    </div>
  </section>

  <section class="card span2">
    <h2 class="label">Nice weather score by month</h2>
    ${scoreChart(months, best)}
  </section>
  <section class="card span2">
    <h2 class="label">Average high and low · °F</h2>
    ${tempChart(months)}
  </section>

  <section class="card span4">
    <h2 class="label">${esc(city)} weather by month</h2>
    <div class="table-wrap"><table class="months">
      <thead><tr><th scope="col">Month</th><th scope="col">High / low</th><th scope="col">Precip</th><th scope="col">Wet days</th>
      <th scope="col">Dew point</th><th scope="col">Wind mph</th><th scope="col">Clouds</th><th scope="col">Snow</th><th scope="col">Score</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p class="note">Monthly averages of daily data for ${cell.years[0]} to ${cell.years[1]}. A wet day has 0.04″ (1 mm) or more of rain or melted snow. Dew point is the best gauge of how humid it feels: under 55°F is comfortable, over 65°F is muggy.</p>
  </section>
</div>

<div class="ad-slot" hidden><span class="ad-label">Advertisement</span></div>

<h2 class="section">Month by month</h2>
<div class="mgrid">${monthCards}</div>

<section class="card faq">
  <h2 class="label">Questions</h2>
  ${faq.map(([q, a]) => `<h3>${esc(q)}</h3><p>${esc(a)}</p>`).join("\n  ")}
</section>

${linkList(sameState.length ? `More in ${stateName}` : "", sameState)}
${linkList(similar.length ? `Places with a similar score` : "", similar)}
${cityRanksCard(city, cityRanks(others, zip))}
${compareWith.length ? `<section class="card links"><h2 class="label">Compare ${esc(city)} with</h2><ul>${compareWith.map((o) =>
    `<li><a href="${o.path}">${esc(city)} vs ${esc(o.city)}</a><span class="chip" style="background:${BAND_COLORS[band(o.avg)]}">${o.avg}</span></li>`).join("")}</ul></section>` : ""}

<section class="card how">
  <h2 class="label">How the score works</h2>
  <p>The nice weather score rates each day from 0 to 100 on feels-like daytime high (25%), overnight low (10%), chance of rain (25%), humidity (15%), cloud cover (15%) and wind (10%). The ideal day has a feels-like high between 68 and 80°F, a low between 55 and 68°F, a dew point under 55°F, no rain, a few clouds and a light breeze. 80 or more is great, 60 to 79 nice, 40 to 59 fair, and under 40 poor. <a href="/?zip=${zip}">Personalize the weights</a> in the app.</p>
</section>`;

  return html(page({ title, description, canonical, ld, body }));
}

export function cap(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function linkList(title, list) {
  if (!title) return "";
  return `<section class="card links"><h2 class="label">${esc(title)}</h2><ul>${list.map((o) =>
    `<li><a href="${cityPath(o.city, o.state)}">${esc(o.city)}, ${o.state}</a><span class="chip" style="background:${BAND_COLORS[band(o.avg)]}">${o.avg}</span></li>`).join("")}</ul></section>`;
}

// Bars for each month's score, colored by band, best months outlined.
function scoreChart(months, best) {
  const w = 360, h = 180, top = 18, bottom = 22, bw = w / 12;
  const bars = months.map((m, i) => {
    const bh = ((h - top - bottom) * m.score) / 100;
    const x = i * bw + 3;
    const y = h - bottom - bh;
    return `<rect x="${x}" y="${y}" width="${bw - 6}" height="${bh}" rx="4" fill="${BAND_COLORS[band(m.score)]}"${best.includes(i) ? ' stroke="currentColor" stroke-width="2"' : ""}/>` +
      `<text x="${x + (bw - 6) / 2}" y="${y - 5}" text-anchor="middle" font-size="10">${m.score}</text>` +
      `<text x="${x + (bw - 6) / 2}" y="${h - 6}" text-anchor="middle" font-size="10">${MONTHS[i][0]}</text>`;
  }).join("");
  return `<svg class="mchart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Nice weather score by month">${bars}</svg>`;
}

// Floating bars from the average low to the average high.
function tempChart(months) {
  const w = 360, h = 180, top = 18, bottom = 22, bw = w / 12;
  const lo = Math.min(...months.map((m) => F(m.lo))) - 5;
  const hi = Math.max(...months.map((m) => F(m.hi))) + 5;
  const y = (f) => top + ((hi - f) / (hi - lo)) * (h - top - bottom);
  const color = (f) => (f < 40 ? "#9cc9ff" : f < 60 ? "#a5e8e0" : f < 80 ? "#ffd27a" : "#ff9a76");
  const bars = months.map((m, i) => {
    const x = i * bw + 7;
    const yh = y(F(m.hi));
    const yl = y(F(m.lo));
    return `<defs><linearGradient id="t${i}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color(F(m.hi))}"/><stop offset="1" stop-color="${color(F(m.lo))}"/></linearGradient></defs>` +
      `<rect x="${x}" y="${yh}" width="${bw - 14}" height="${Math.max(2, yl - yh)}" rx="5" fill="url(#t${i})"/>` +
      `<text x="${x + (bw - 14) / 2}" y="${yh - 5}" text-anchor="middle" font-size="10">${F(m.hi)}</text>` +
      `<text x="${x + (bw - 14) / 2}" y="${yl + 12}" text-anchor="middle" font-size="10" opacity=".75">${F(m.lo)}</text>` +
      `<text x="${x + (bw - 14) / 2}" y="${h - 4}" text-anchor="middle" font-size="10">${MONTHS[i][0]}</text>`;
  }).join("");
  return `<svg class="mchart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Average high and low temperature by month">${bars}</svg>`;
}

// ---------- index page ----------
async function indexPage(url, env) {
  const loaded = await loadedCities(env);
  const total = ((await asset(env, "/data/cities.json")) || []).length;
  const byState = {};
  for (const c of loaded) (byState[c.state] ||= []).push(c);
  const states = Object.keys(byState).sort((a, b) => STATES[a].localeCompare(STATES[b]));
  const top = loaded.slice(0, 12);
  const canonical = `${url.origin}/weather`;
  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Fairweather</a> › City guides</nav>
<section class="hero">
  <h1>Best time to visit US cities</h1>
  <p class="intro">Month-by-month weather and the nicest time of year for ${loaded.length} of the ${total} biggest US cities, from 10 years of daily weather history. More cities are added every hour. For anywhere else, <a href="/">look up a zip code</a>, <a href="/compare">compare two cities</a>, or see the <a href="/rankings">weather rankings</a>.</p>
</section>
${top.length ? `<section class="card links"><h2 class="label">Nicest weather year-round</h2><ol class="ranked">${top.map((o) =>
    `<li><a href="${cityPath(o.city, o.state)}">${esc(o.city)}, ${o.state}</a><span class="chip" style="background:${BAND_COLORS[band(o.avg)]}">${o.avg}</span></li>`).join("")}</ol></section>` : `<p class="intro">The first cities are loading now. Check back in an hour.</p>`}
${states.map((st) => `<section class="card links"><h2 class="label">${esc(STATES[st])}</h2><ul>${byState[st]
    .sort((a, b) => a.city.localeCompare(b.city))
    .map((o) => `<li><a href="${cityPath(o.city, o.state)}">${esc(o.city)}</a><span class="chip" style="background:${BAND_COLORS[band(o.avg)]}">${o.avg}</span></li>`).join("")}</ul></section>`).join("\n")}`;
  return html(page({
    title: "Best Time to Visit US Cities: Weather by Month | Fairweather",
    description: "When the weather is nicest in the biggest US cities: average temperature, rain, humidity, wind and clouds by month, with a nice weather score.",
    canonical,
    ld: [{
      "@context": "https://schema.org", "@type": "ItemList", name: "Nicest weather year-round",
      itemListElement: top.map((o, i) => ({ "@type": "ListItem", position: i + 1, url: `${url.origin}${cityPath(o.city, o.state)}`, name: `${o.city}, ${o.state}` })),
    }],
    body,
  }), PAGE_SECONDS / 6);
}

// ---------- sitemap ----------
async function sitemap(url, env) {
  const [loaded, cities, coords] = await Promise.all([
    loadedCities(env), asset(env, "/data/cities.json"), asset(env, "/data/city-coords.json"),
  ]);
  const pairs = comparePairs(cities || [], coords || {}, loaded);
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const newest = loaded.reduce((a, c) => Math.max(a, c.updated || 0), 0);
  const entries = [
    `<url><loc>${url.origin}/</loc></url>`,
    `<url><loc>${url.origin}/map</loc></url>`,
    `<url><loc>${url.origin}/weather</loc>${newest ? `<lastmod>${day(newest)}</lastmod>` : ""}</url>`,
    `<url><loc>${url.origin}/about</loc></url>`,
    ...(loaded.filter((c) => c.great != null).length >= 10 ? [`<url><loc>${url.origin}/top-25</loc>${newest ? `<lastmod>${day(newest)}</lastmod>` : ""}</url>`] : []),
    `<url><loc>${url.origin}/embed</loc></url>`,
    ...loaded.map((c) => `<url><loc>${url.origin}${cityPath(c.city, c.state)}</loc>${c.updated ? `<lastmod>${day(c.updated)}</lastmod>` : ""}</url>`),
    ...[...rankingPaths(loaded), ...monthPaths(loaded)].map((p) => `<url><loc>${url.origin}${p}</loc>${newest ? `<lastmod>${day(newest)}</lastmod>` : ""}</url>`),
    ...(pairs.size ? [`<url><loc>${url.origin}/compare</loc>${newest ? `<lastmod>${day(newest)}</lastmod>` : ""}</url>`] : []),
    ...[...pairs].map(([path, [a, b]]) => {
      const t = Math.max(a.updated || 0, b.updated || 0);
      return `<url><loc>${url.origin}${path}</loc>${t ? `<lastmod>${day(t)}</lastmod>` : ""}</url>`;
    }),
  ];
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</urlset>\n`, {
    headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}

// ---------- about, privacy, terms ----------
function infoPage(url, env, path) {
  const { title, description, body } = INFO_PAGES[path]({ ads: adsOn(env) });
  return html(page({ title, description, canonical: `${url.origin}${path}`, ld: [], body, nav: null }), PAGE_SECONDS);
}

// ---------- shared ----------
function notFound(url, city) {
  const body = city
    ? `<section class="hero"><h1>${esc(city.city)}, ${esc(city.state)} is on its way</h1>
<p class="intro">We're still loading this city's 10-year weather history. Its guide will be ready within a day or two. Meanwhile, <a href="/?zip=${city.zip}">see ${esc(city.city)}'s year in the app</a>, or <a href="/weather">browse the cities that are ready</a>.</p></section>`
    : `<section class="hero"><h1>Page not found</h1><p class="intro"><a href="/weather">Browse city guides</a> or <a href="/">look up a zip code</a>.</p></section>`;
  return html(page({ title: "Not found | Fairweather", description: "", canonical: null, ld: [], body, noindex: true }), 300, 404);
}

// Link preview picture (1200x630) for pages that don't set their own.
const DEFAULT_IMAGE = { src: "https://fairweather.megaden.cc/share/fairweather.png", width: 1200, height: 630, alt: "Fairweather: the year's weather for any US zip code" };

export function page({ title, description, canonical, ld, body, noindex = false, nav = "guides", image = DEFAULT_IMAGE }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
${description ? `<meta name="description" content="${esc(description)}">` : ""}
${noindex ? `<meta name="robots" content="noindex">` : ""}
${canonical ? `<link rel="canonical" href="${canonical}">` : ""}
<meta name="theme-color" content="#f4f5f7">
<script>try{var t=localStorage.getItem("theme");document.documentElement.dataset.theme=t==="light"||t==="dark"?t:matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"}catch(e){}</script>
<meta property="og:type" content="article">
<meta property="og:site_name" content="Fairweather">
<meta property="og:title" content="${esc(title.replace(/ \| Fairweather$/, ""))}">
${description ? `<meta property="og:description" content="${esc(description)}">` : ""}
${canonical ? `<meta property="og:url" content="${canonical}">` : ""}
<meta property="og:image" content="${esc(image.src)}">
<meta property="og:image:width" content="${image.width}">
<meta property="og:image:height" content="${image.height}">
<meta property="og:image:alt" content="${esc(image.alt)}">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Fairweather">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&family=Space+Grotesk:wght@700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/styles.css?v=22">
<link rel="stylesheet" href="/city.css?v=6">
${ld.map((x) => `<script type="application/ld+json">${JSON.stringify(x).replace(/</g, "\\u003c")}</script>`).join("\n")}
</head>
<body class="guide">
<div class="page">
  <header class="top">
    <a class="brand" href="/" aria-label="fairweather home"><svg class="brand-ring" viewBox="0 0 32 32" fill="none" stroke-width="5" aria-hidden="true"><circle cx="16" cy="16" r="12" stroke="#FF8E72" stroke-dasharray="4.08 71.32" stroke-dashoffset="18.85"/><circle cx="16" cy="16" r="12" stroke="#FF8E72" stroke-dasharray="4.08 71.32" stroke-dashoffset="12.57"/><circle cx="16" cy="16" r="12" stroke="#FFC46B" stroke-dasharray="4.08 71.32" stroke-dashoffset="6.28"/><circle cx="16" cy="16" r="12" stroke="#D9EC72" stroke-dasharray="4.08 71.32" stroke-dashoffset="0.00"/><circle cx="16" cy="16" r="12" stroke="#7FE3A5" stroke-dasharray="4.08 71.32" stroke-dashoffset="-6.28"/><circle cx="16" cy="16" r="12" stroke="#7FE3A5" stroke-dasharray="4.08 71.32" stroke-dashoffset="-12.57"/><circle cx="16" cy="16" r="12" stroke="#7FE3A5" stroke-dasharray="4.08 71.32" stroke-dashoffset="-18.85"/><circle cx="16" cy="16" r="12" stroke="#7FE3A5" stroke-dasharray="4.08 71.32" stroke-dashoffset="-25.13"/><circle cx="16" cy="16" r="12" stroke="#D9EC72" stroke-dasharray="4.08 71.32" stroke-dashoffset="-31.42"/><circle cx="16" cy="16" r="12" stroke="#FFC46B" stroke-dasharray="4.08 71.32" stroke-dashoffset="-37.70"/><circle cx="16" cy="16" r="12" stroke="#FF8E72" stroke-dasharray="4.08 71.32" stroke-dashoffset="-43.98"/><circle cx="16" cy="16" r="12" stroke="#FF8E72" stroke-dasharray="4.08 71.32" stroke-dashoffset="-50.27"/></svg><span>fairweather</span></a>
    <form class="search" action="/" method="get">
      <label for="zip" class="sr-only">US zip code or city</label>
      <input id="zip" name="q" type="text" enterkeyhint="search" placeholder="Zip code or city" required>
      <button type="submit" aria-label="Search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/></svg><span>Search</span></button>
    </form>
    <nav class="site-nav" aria-label="Site">
      <a href="/map" class="places-btn nav-btn" aria-label="Map">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4L3 6.5v13.5l6-2.5 6 2.5 6-2.5V4l-6 2.5zM9 4v13.5M15 6.5V20"/></svg>
        <span>Map</span>
      </a>
      <a href="/weather" class="places-btn nav-btn" aria-label="City guides"${nav === "guides" ? ` aria-current="page"` : ""}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6.5C10 5 7 4.5 3.5 5v14c3.5-.5 6.5 0 8.5 1.5 2-1.5 5-2 8.5-1.5V5C17 4.5 14 5 12 6.5zM12 6.5v14"/></svg>
        <span>City guides</span>
      </a>
      <button type="button" id="placesBtn" class="places-btn nav-btn" aria-controls="drawer" aria-expanded="false" aria-label="Favorites: saved places, Top 10 and settings">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>
        <span>Favorites</span><span id="placesCount" class="count" hidden></span>
      </button>
    </nav>
  </header>
  <main>
${body}
  </main>
  <footer class="foot">
    <p>Averages of 10 years of daily records from the nearest NOAA airport weather stations, with temperatures adjusted to the zip code's own NOAA normals, smoothed over 31 days. Rain, rainy days and snow are matched to NOAA's 1991-2020 station normals. Cloud cover from ERA5.</p>
    <p>Weather history from NOAA · Cloud cover: contains modified Copernicus Climate Change Service information (ERA5) · Zip code locations from the US Census Bureau · <a href="/weather">All city guides</a> · <a href="/compare">Compare cities</a> · <a href="/rankings">Rankings</a> · <a href="/embed">Free weather widget</a> · <a href="#feedback" class="feedback-btn">Send feedback</a></p>
    <p class="foot-links"><a href="/about">About</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></p>
  </footer>
</div>
<div id="scrim" class="scrim" hidden></div>
<aside id="drawer" class="drawer" aria-label="Favorites and settings" aria-hidden="true" inert>
  <div class="drawer-head">
    <div class="tabs" role="tablist">
      <button type="button" role="tab" id="tabPlaces" aria-controls="panelPlaces" aria-selected="true">Favorites</button>
      <button type="button" role="tab" id="tabTop" aria-controls="panelTop" aria-selected="false">Top 10</button>
    </div>
    <button type="button" id="drawerClose" class="remove" aria-label="Close">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
    </button>
  </div>
  <div id="panelTop" role="tabpanel" aria-labelledby="tabTop" class="panel" hidden>
    <p id="topHint" class="summary"></p>
    <ol id="topList" class="saved-list"></ol>
  </div>
  <div id="panelPlaces" role="tabpanel" aria-labelledby="tabPlaces" class="panel">
  <div id="account" class="account" hidden>
    <p id="accountText">Sign in to keep your places and score settings on every device.</p>
    <div class="account-actions">
      <a id="accountBtn" class="pill solid" href="/#signin">Sign in</a>
      <a id="signupBtn" class="pill" href="/#signup">Create account</a>
    </div>
  </div>
  <div id="adfree" class="account adfree" hidden></div>
    <a class="pill wide" href="/#personalize">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg><span id="prefsSummary">Personalize your score</span>
    </a>
    <p id="savedHint" class="summary"></p>
    <ol id="savedList" class="saved-list"></ol>
    <p id="savedEmpty" class="note">No saved places yet. Look up a place and tap Save to add it here.</p>
  </div>
  <section class="drawer-settings" aria-label="Settings">
    <div class="set-row"><span id="themeLbl">Theme</span>
      <div class="seg" role="group" aria-labelledby="themeLbl">
        <button type="button" data-theme-set="light" aria-pressed="true">Light</button>
        <button type="button" data-theme-set="dark" aria-pressed="false">Dark</button>
      </div>
    </div>
    <button type="button" class="set-link feedback-btn">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 5.5h15v10h-8l-4.5 3.5v-3.5h-2.5z"/></svg><span>Send feedback or report a bug</span>
    </button>
    <p class="set-legal"><a href="/about">About</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></p>
  </section>
</aside>
<script type="module" src="/guide.js?v=5"></script>
<script src="/theme.js?v=4" defer></script>
<script src="/viewport.js?v=1" defer></script>
<script src="/feedback.js?v=1" defer></script>
<script src="/ads.js?v=1" defer></script>
<script src="/adfree.js?v=3" defer></script>
</body>
</html>`;
}

export function html(text, maxAge = PAGE_SECONDS, status = 200) {
  return new Response(text, {
    status,
    // The edge keeps a page for maxAge (s-maxage); browsers check back after 5 minutes.
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": `public, max-age=${Math.min(maxAge, 300)}, s-maxage=${maxAge}` },
  });
}
