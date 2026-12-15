// Google AdSense, switched off until it's approved. (All the weather data now comes from free
// government sources that allow commercial use, so ads need no paid data plan.)
//
// Two settings, both plain vars in wrangler.jsonc (a publisher ID isn't a secret):
//   ADSENSE_CLIENT  "ca-pub-1234567890123456". Turns on /ads.txt and the site-verification meta tag,
//                   which is all AdSense needs to review the site. No ads are shown yet.
//   ADS_ENABLED     "true" to actually show ads. Needs ADSENSE_CLIENT too.
//   ADSENSE_SLOT    optional: a display ad unit's ID. With it, ads go only in the page's .ad-slot spots;
//                   without it, the page loads AdSense Auto ads and Google picks the places.
// Consent for visitors in the EEA, UK and Switzerland comes from Google's own certified consent message,
// turned on in AdSense under Privacy & messaging; adsbygoogle.js shows it, so the site needs no banner.

import { isAdFree } from "./billing.js";

const CLIENT = /^ca-pub-\d{10,20}$/;
const SLOT = /^\d{5,20}$/;

const client = (env) => (CLIENT.test(env.ADSENSE_CLIENT || "") ? env.ADSENSE_CLIENT : null);
export const adsOn = (env) => env.ADS_ENABLED === "true" && Boolean(client(env));

// GET /ads.txt and GET /api/ads, or null for any other path.
export async function ads(request, url, env) {
  if (url.pathname === "/ads.txt") {
    const id = client(env);
    if (!id) return new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    // Google's line: domain, publisher ID (without "ca-"), direct relationship, Google's certification ID.
    return new Response(`google.com, ${id.slice(3)}, DIRECT, f08c47fec0942fa0\n`, {
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" },
    });
  }
  if (url.pathname === "/api/ads") {
    // What public/ads.js needs to place ads. Never cached: it differs for ad-free subscribers (worker/billing.js).
    const on = adsOn(env) && !(await isAdFree(env, request));
    const slot = SLOT.test(env.ADSENSE_SLOT || "") ? env.ADSENSE_SLOT : null;
    return new Response(JSON.stringify(on ? { on, client: client(env), slot } : { on: false }), {
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" },
    });
  }
  return null;
}

// Adds AdSense's site-verification tag to an HTML page once a publisher ID is set.
export function withAdsMeta(response, env) {
  const id = client(env);
  if (!id || typeof HTMLRewriter === "undefined") return response;
  if (!(response.headers.get("Content-Type") || "").includes("text/html")) return response;
  return new HTMLRewriter()
    .on("head", { element: (el) => el.append(`<meta name="google-adsense-account" content="${id}">`, { html: true }) })
    .transform(response);
}
