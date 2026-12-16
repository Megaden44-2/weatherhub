// /top-25: "The 25 US cities with the most great weather days", built to be shared (Reddit, X, texts).
// Same data as /rankings/most-great-days (the leaderboard rows the cron loaded), shown as a year bar of
// great, nice, fair and poor days per city, with share buttons and a downloadable image
// (public/top25.js draws it from the JSON embedded here, so the image always matches the page).

import { cityPath } from "../public/visit.js";
import { BAND_COLORS, asset, esc, html, loadedCities, page } from "./pages.js";

export const TOP = 25;
const BOTTOM = 5;
export const TOP25_TITLE = "The 25 US Cities With the Most Great Weather Days";

// Loaded cities with day counts, most great days first (ties: higher year-round score).
export function rankGreat(cities) {
  return cities.filter((c) => c.great != null && c.nice != null && c.poor != null)
    .sort((a, b) => b.great - a.great || b.avg - a.avg);
}

// A city's year as days: great, nice (60-79), fair, poor. Stored `nice` counts great days too.
const year = (c) => {
  const nice = Math.max(0, c.nice - c.great);
  return { great: c.great, nice, fair: Math.max(0, 365 - c.nice - c.poor), poor: c.poor };
};

function bar(c) {
  const y = year(c);
  const seg = (k, label) => (y[k] ? `<span class="seg ${k}" style="flex:${y[k]}" title="${y[k]} ${label} days"></span>` : "");
  return `<span class="yearbar" role="img" aria-label="${y.great} great, ${y.nice} nice, ${y.fair} fair and ${y.poor} poor days a year">${
    seg("great", "great")}${seg("nice", "nice")}${seg("fair", "fair")}${seg("poor", "poor")}</span>`;
}

function row(c, i) {
  return `<li class="t25-row">
  <span class="t25-rank">${i + 1}</span>
  <a class="t25-city" href="${cityPath(c.city, c.state)}">${esc(c.city)}<small>, ${c.state}</small></a>
  ${bar(c)}
  <span class="t25-num"><strong>${c.great}</strong><small>great days</small></span>
</li>`;
}

const SHARE_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V4M8 8l4-4 4 4M5 13v6h14v-6"/></svg>`;

export async function top25Page(url, env) {
  const [cities, all] = await Promise.all([loadedCities(env), asset(env, "/data/cities.json")]);
  const ranked = rankGreat(cities);
  const total = (all || []).length || 300;
  const canonical = `${url.origin}/top-25`;
  if (ranked.length < 10) {
    const body = `<section class="hero"><h1>${esc(TOP25_TITLE)}</h1><p class="intro">The first cities are still loading. Check back in a few hours, or see the <a href="/rankings">rankings so far</a>.</p></section>`;
    return html(page({ title: `${TOP25_TITLE} | Fairweather`, description: "", canonical: null, ld: [], body, noindex: true }), 600);
  }
  const top = ranked.slice(0, TOP);
  const bottom = ranked.length >= TOP + BOTTOM ? ranked.slice(-BOTTOM).reverse() : [];
  const done = ranked.length >= total;
  const scope = done ? `the ${total} biggest US cities` : `${ranked.length} of the ${total} biggest US cities (more are added every hour)`;
  const [a, b, c] = top;
  const lead = `${a.city}, ${a.state} gets ${a.great} great weather days a year, ${
    a.great >= 183 ? "more than half the year" : `about ${Math.round((a.great / 365) * 100)}% of the year`}. ${b.city} (${b.great}) and ${c.city} (${c.great}) come next.${
    bottom.length ? ` At the other end, ${bottom[0].city}, ${bottom[0].state} gets just ${bottom[0].great}.` : ""}`;
  const data = {
    title: TOP25_TITLE, scope: done ? `Out of the ${total} biggest US cities` : `Out of ${ranked.length} of the ${total} biggest US cities so far`,
    url: canonical, colors: BAND_COLORS,
    rows: top.map((x) => ({ city: x.city, state: x.state, ...year(x) })),
  };
  const shareText = encodeURIComponent(TOP25_TITLE);
  const shareUrl = encodeURIComponent(canonical);
  const body = `
<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Fairweather</a> › <a href="/rankings">Rankings</a> › Top 25</nav>
<section class="hero t25-hero">
  <p class="kicker">10 years of daily NOAA weather</p>
  <h1>${esc(TOP25_TITLE)}</h1>
  <p class="intro">A great day scores 80 or more out of 100: comfortable warmth, low humidity, little rain and some sun. We scored every day of the last 10 years in ${esc(scope)}.</p>
</section>
<section class="card t25">
  <p class="lead">${esc(lead)}</p>
  <div class="t25-legend" aria-hidden="true">
    <span><i class="seg great"></i>Great 80+</span><span><i class="seg nice"></i>Nice 60-79</span><span><i class="seg fair"></i>Fair 40-59</span><span><i class="seg poor"></i>Poor under 40</span>
    <span class="t25-scale">Each bar is one year (365 days)</span>
  </div>
  <ol class="t25-list">
${top.map(row).join("\n")}
  </ol>
  <div class="t25-share" id="share">
    <button type="button" class="pill solid" id="t25Native" hidden>${SHARE_ICON}<span>Share</span></button>
    <button type="button" class="pill" id="t25Copy">Copy link</button>
    <a class="pill" href="https://www.reddit.com/submit?url=${shareUrl}&amp;title=${shareText}" target="_blank" rel="noopener">Reddit</a>
    <a class="pill" href="https://x.com/intent/post?url=${shareUrl}&amp;text=${shareText}" target="_blank" rel="noopener">X</a>
    <a class="pill" href="https://www.facebook.com/sharer/sharer.php?u=${shareUrl}" target="_blank" rel="noopener">Facebook</a>
    <button type="button" class="pill" id="t25Image">Download image</button>
    <span class="note" id="t25Status" role="status"></span>
  </div>
</section>
${bottom.length ? `<section class="card links"><h2 class="label">Fewest great days</h2><ol class="ranked t25-bottom">${bottom.map((x) =>
    `<li><a href="${cityPath(x.city, x.state)}">${esc(x.city)}, ${x.state}</a><span class="rank-val">${x.great} great days</span></li>`).join("")}</ol>
  <p class="note">The ${BOTTOM} cities with the fewest great days of the ${ranked.length} ranked.</p></section>` : ""}
<section class="card links"><h2 class="label">Find your own city</h2>
  <p class="note">Look up any US zip code to see its whole year, or set what nice weather means to you (warmer, drier, less wind) and the score follows.</p>
  <ul><li><a href="/">Look up a zip code</a></li><li><a href="/rankings/most-great-days">Full ranking table</a></li><li><a href="/rankings">All rankings</a></li><li><a href="/map">Map of great days</a></li></ul>
</section>
<section class="card how"><h2 class="label">How it's measured</h2><p>Every day of the last 10 years gets a nice weather score from 0 to 100, from feels-like daytime high (25%), overnight low (10%), rain (25%), humidity (15%), cloud cover (15%) and wind (10%). Great days score 80 or more. Daily records come from each city's nearest NOAA airport stations, with temperatures adjusted to the city's own NOAA normals, and cloud cover from ERA5. The counts are the average number of great days per year.</p></section>
<script type="application/json" id="t25Data">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>
<script type="module" src="/top25.js?v=1"></script>`;
  return html(page({
    title: `${TOP25_TITLE} | Fairweather`,
    description: `${top.slice(0, 5).map((x) => x.city).join(", ")} and 20 more: the US cities with the most days of comfortable, dry, sunny weather a year, from 10 years of NOAA data.`,
    canonical,
    image: { src: `${url.origin}/share/top-25.png`, width: 1200, height: 630, alt: TOP25_TITLE },
    ld: [{
      "@context": "https://schema.org", "@type": "ItemList", name: TOP25_TITLE,
      itemListElement: top.map((x, i) => ({ "@type": "ListItem", position: i + 1, url: `${url.origin}${cityPath(x.city, x.state)}`, name: `${x.city}, ${x.state}` })),
    }],
    body,
  }), 3600);
}
