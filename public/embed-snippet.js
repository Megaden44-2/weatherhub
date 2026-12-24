// The paste code for the embeddable climate widget (worker/embed.js), shared by the Worker and the
// "Embed this" dialog (public/embed-ui.js) so both write the same snippet: the iframe, plus a plain
// link to the place's page under it. That link is what readers and search engines follow.
import { cityPath, slug } from "./visit.js";

export const EMBED_SIZES = { full: { width: 400, height: 430 }, compact: { width: 340, height: 200 } };

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// place: { city, state } for a city guide city, or { zip } (optionally with city/state for the link
// text, and guide: "/weather/wa/seattle" when the zip's city has a guide, so the link points there).
// opts: { units: "f"|"c", theme: "light"|"dark", size: "full"|"compact" }.
export function embedSrc(origin, place, opts = {}) {
  const o = { units: "f", theme: "light", size: "full", ...opts };
  const path = !place.zip ? `/embed/${place.state.toLowerCase()}/${slug(place.city)}` : `/embed/zip/${place.zip}`;
  const qs = new URLSearchParams();
  if (o.units === "c") qs.set("units", "c");
  if (o.theme === "dark") qs.set("theme", "dark");
  if (o.size === "compact") qs.set("size", "compact");
  return `${origin}${path}${qs.toString() ? `?${qs}` : ""}`;
}

export function embedSnippet(origin, place, opts = {}) {
  const o = { units: "f", theme: "light", size: "full", ...opts };
  const { width, height } = EMBED_SIZES[o.size];
  const named = Boolean(place.city && place.state);
  const name = named ? `${place.city}, ${place.state}` : `zip ${place.zip}`;
  const guide = `${origin}${place.guide || (place.zip ? `/?zip=${place.zip}&view=year` : cityPath(place.city, place.state))}`;
  const linkText = named ? `${place.city} weather by month` : `Weather by month for ${place.zip}`;
  return `<iframe src="${esc(embedSrc(origin, place, o))}" width="${width}" height="${height}" style="border:0;max-width:100%" loading="lazy" title="${esc(name)} climate by month"></iframe>\n` +
    `<p style="font:12px sans-serif;margin:4px 0 0"><a href="${esc(guide)}">${esc(linkText)}</a> from Fairweather</p>`;
}
