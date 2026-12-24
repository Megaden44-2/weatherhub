// Free embeddable climate widget for blogs: /embed/<state>/<city-slug> (a city guide's city) or
// /embed/zip/<zip>. A small, self-contained page meant for an <iframe>: the year-round nice weather
// score, a score bar for each month, average highs and lows, and the best months to visit.
//
// Like the city guides it uses storedCell() (worker/pages.js): the stored year, or one built on the spot
// from the bundled NOAA files when a place isn't stored yet. No ads, cookies, scripts or outside fonts inside it. Options (query string):
//   units=c        °C instead of °F
//   theme=dark     dark card (default light)
//   size=compact   score + month strip only (about 340 x 200) instead of the full card (about 400 x 430)
// The page sends `X-Robots-Tag: noindex` so the frame itself never competes with the city guide in search;
// the snippet's plain link under the iframe is what points readers and search engines at the guide.

import { yearBand, yearPercentile } from "../public/score.js";
import { yearScore } from "./cityscores.js";
import { MONTHS, band, bestMonths, listMonths, stretchText } from "../public/visit.js";

export { EMBED_SIZES, embedSnippet, embedSrc } from "../public/embed-snippet.js";
export const EMBED_VERSION = 2;
const SECONDS = 24 * 3600;
const COLORS = { Great: "#7fe3a5", Nice: "#d7ec74", Fair: "#ffcf6e", Poor: "#ff9a76" };

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const toF = (c) => Math.round((c * 9) / 5 + 32);

// The query-string options, normalized, so unknown values fall back to the defaults.
export function embedOptions(url) {
  const q = url.searchParams;
  return {
    units: q.get("units") === "c" ? "c" : "f",
    theme: q.get("theme") === "dark" ? "dark" : "light",
    size: q.get("size") === "compact" ? "compact" : "full",
  };
}

// The widget page. place = { name: "Seattle, WA", zip, guide: "/weather/wa/seattle" }, cell = stored climate.
export function embedPage(origin, place, cell, opts) {
  const { units, theme, size } = opts;
  const months = cell.months;
  const avg = yearScore(cell);
  const { best } = bestMonths(months);
  const name = place.name;
  const deg = (c) => (units === "c" ? Math.round(c) : toF(c));
  const link = `${origin}${place.guide}`;
  const b = yearBand(avg);

  const strip = `<div class="strip" role="img" aria-label="Fairweather score by month">${months.map((m, i) =>
    `<div class="m${best.includes(i) ? " best" : ""}" title="${MONTHS[i]}: ${m.score} (${band(m.score)})">` +
    `<div class="col"><span class="bar" style="height:${Math.max(6, m.score)}%;background:${COLORS[band(m.score)]}"></span>` +
    `<b style="bottom:${Math.max(6, m.score)}%">${m.score}</b></div><i>${MONTHS[i][0]}</i></div>`).join("")}</div>`;

  let temps = "";
  if (size === "full") {
    const lo = Math.min(...months.map((m) => deg(m.lo)));
    const hi = Math.max(...months.map((m) => deg(m.hi)));
    const span = Math.max(1, hi - lo);
    const f = (c) => (units === "c" ? (c * 9) / 5 + 32 : toF(c)); // color by °F either way
    const color = (c) => (f(c) < 40 ? "#9cc9ff" : f(c) < 60 ? "#a5e8e0" : f(c) < 80 ? "#ffd27a" : "#ff9a76");
    temps = `<div class="label">Average high / low · °${units.toUpperCase()}</div>
<div class="temps" role="img" aria-label="Average high and low temperature by month">${months.map((m, i) => {
      const top = ((hi - deg(m.hi)) / span) * 100;
      const height = Math.max(4, ((deg(m.hi) - deg(m.lo)) / span) * 100);
      return `<div class="t" title="${MONTHS[i]}: high ${deg(m.hi)}°, low ${deg(m.lo)}°"><b>${deg(m.hi)}</b>` +
        `<div class="track"><span style="top:${top.toFixed(1)}%;height:${height.toFixed(1)}%;background:linear-gradient(${color(m.hi)},${color(m.lo)})"></span></div>` +
        `<b class="lo">${deg(m.lo)}</b></div>`;
    }).join("")}</div>`;
  }

  const body = `<a class="card ${size}" href="${esc(link)}" target="_blank" rel="noopener">
<div class="head">
  <div><div class="name">${esc(name)}</div><div class="sub">${size === "full" ? `Nicest ${esc(stretchText(cell.best))}` : `Best: ${esc(listMonths(best))}`}</div></div>
  <div class="score" title="Year-round Fairweather score, 0 to 100: nicer than ${yearPercentile(avg)}% of US zip codes"><span class="ring" style="--v:${avg};--c:${COLORS[b]}"><b>${avg}</b><i>/100</i></span><em>Fairweather score</em></div>
</div>
${size === "full" ? `<div class="label">Fairweather score by month</div>` : ""}
${strip}
${temps}
<div class="foot"><span class="brand">${RING}fairweather</span><span>${size === "full" ? `<span class="yrs">${cell.years[0]}–${cell.years[1]} averages · </span>` : ""}See the full year →</span></div>
</a>`;
  return page(`${name} climate by month`, theme, body);
}

// A small card for a place that isn't loaded yet or doesn't exist (sent as a 404 with the same look).
export function embedMissing(origin, place, opts) {
  const link = place ? `${origin}/?zip=${place.zip}&view=year` : origin;
  const text = place ? `${esc(place.name)} is still loading. See it on Fairweather →` : "Place not found. Look one up on Fairweather →";
  return page("Fairweather climate widget", opts.theme, `<a class="card ${opts.size} empty" href="${esc(link)}" target="_blank" rel="noopener"><p>${text}</p><div class="foot"><span class="brand">${RING}fairweather</span></div></a>`);
}

export function embedResponse(text, status = 200) {
  return new Response(text, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": `public, max-age=3600, s-maxage=${status === 200 ? SECONDS : 300}`,
      "X-Robots-Tag": "noindex",
      // Any site may frame the widget; the widget itself loads nothing from anywhere.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors *; base-uri 'none'; form-action 'none'",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    },
  });
}

const RING = `<svg viewBox="0 0 32 32" fill="none" stroke-width="5" aria-hidden="true">${
  ["#FF8E72", "#FF8E72", "#FFC46B", "#D9EC72", "#7FE3A5", "#7FE3A5", "#7FE3A5", "#7FE3A5", "#D9EC72", "#FFC46B", "#FF8E72", "#FF8E72"]
    .map((c, i) => `<circle cx="16" cy="16" r="12" stroke="${c}" stroke-dasharray="4.08 71.32" stroke-dashoffset="${(18.85 - i * 6.283).toFixed(2)}"/>`).join("")}</svg>`;

function page(title, theme, body) {
  return `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · Fairweather</title>
<style>
*{box-sizing:border-box;margin:0}
html,body{height:100%;background:transparent}
body{font:14px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
[data-theme=light]{--bg:#fff;--fg:#1c2430;--muted:#6b7480;--line:#e6e9ee;--track:#f0f2f5}
[data-theme=dark]{--bg:#18202b;--fg:#f3f5f8;--muted:#9aa4b2;--line:#2b3645;--track:#222c39}
.card{display:flex;flex-direction:column;gap:10px;height:100%;padding:16px 16px 12px;border-radius:16px;border:1px solid var(--line);background:var(--bg);color:var(--fg);text-decoration:none;overflow:hidden}
.card:hover .foot span:last-child{text-decoration:underline}
.head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}
.name{font-size:17px;font-weight:650;letter-spacing:-.01em}
.sub{color:var(--muted);font-size:12.5px;margin-top:3px}
.score{text-align:center;flex:none}
.ring{position:relative;display:inline-flex;flex-direction:column;align-items:center;justify-content:center;width:60px;height:60px;line-height:1}
.ring::before{content:"";position:absolute;inset:0;border-radius:50%;background:conic-gradient(var(--c) calc(var(--v)*1%),var(--line) 0);-webkit-mask:radial-gradient(closest-side,transparent calc(100% - 6px),#000 calc(100% - 5.5px));mask:radial-gradient(closest-side,transparent calc(100% - 6px),#000 calc(100% - 5.5px))}
.ring b{font-size:22px;font-weight:700;letter-spacing:-.02em}
.ring i{font-style:normal;font-size:10px;color:var(--muted);margin-top:1px}
.score em{display:block;margin-top:3px;font-style:normal;font-size:10px;color:var(--muted)}
.compact{padding:12px 14px 10px;gap:6px}
.compact .name{font-size:16px}
.compact .ring{width:48px;height:48px}
.compact .ring b{font-size:17px}
.compact .ring i{font-size:9px}
.compact .strip{min-height:44px}
.compact .col{margin-top:4px}
.compact .foot{padding-top:7px}
.label{color:var(--muted);font-size:10.5px;font-weight:600;text-transform:uppercase;letter-spacing:.06em}
.strip{display:grid;grid-template-columns:repeat(12,1fr);gap:4px;flex:1;min-height:70px}
.m{display:flex;flex-direction:column;align-items:center;gap:3px}
.col{position:relative;flex:1;width:100%;margin-top:14px}
.bar{position:absolute;left:0;right:0;bottom:0;border-radius:5px}
.m.best .bar{box-shadow:inset 0 0 0 2px var(--fg)}
.col b{position:absolute;left:0;right:0;margin-bottom:2px;text-align:center;font-size:10px;font-weight:600}
.m i{font-style:normal;font-size:10px;color:var(--muted)}
.compact .m b{display:none}
.temps{display:grid;grid-template-columns:repeat(12,1fr);gap:4px;height:110px}
.t{display:flex;flex-direction:column;align-items:center;gap:2px;font-size:10px}
.t b{font-weight:600}.t b.lo{color:var(--muted);font-weight:500}
.track{position:relative;flex:1;width:10px;border-radius:5px;background:var(--track)}
.track span{position:absolute;left:0;right:0;border-radius:5px}
.foot{display:flex;justify-content:space-between;align-items:center;gap:8px;color:var(--muted);font-size:11.5px;border-top:1px solid var(--line);padding-top:9px;margin-top:auto}
.foot>span{white-space:nowrap}
@media (max-width:390px){.yrs{display:none}}
.brand{display:flex;align-items:center;gap:5px;color:var(--fg);font-weight:650;letter-spacing:-.01em}
.brand svg{width:15px;height:15px}
.empty p{flex:1;display:flex;align-items:center;justify-content:center;text-align:center;color:var(--muted)}
</style>
</head>
<body>
${body}
</body>
</html>`;
}
