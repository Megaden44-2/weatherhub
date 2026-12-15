// Open-Meteo addresses. The free tier (no key) is for non-commercial use only. With a paid plan, set
// the API key as the OPEN_METEO_KEY secret (npx wrangler secret put OPEN_METEO_KEY, or Cloudflare
// dashboard > Workers > weatherhub > Settings > Variables and Secrets) and every call moves to the
// customer servers with the key. This site needs the Professional plan, since it uses the historical
// (archive) API, which the Standard plan doesn't include.

let key = "";

// Called at the start of every request and cron run, with the Worker's env.
export function useOpenMeteoKey(env) {
  key = typeof env?.OPEN_METEO_KEY === "string" ? env.OPEN_METEO_KEY.trim() : "";
}

// omUrl("archive-api", "/v1/archive", params) -> full URL, on the customer server with the key when there is one.
export function omUrl(host, path, params) {
  const q = new URLSearchParams(params);
  if (key) q.set("apikey", key);
  return `https://${key ? "customer-" : ""}${host}.open-meteo.com${path}?${q}`;
}
