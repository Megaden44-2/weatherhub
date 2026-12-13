# Hosting WeatherHub on Cloudflare (free tier)

One Cloudflare Worker serves the site and the `/api/climate` endpoint. Cloudflare deploys it
automatically on every push to `main`, the same way as stackUp. No API keys are needed.

## One-time setup (Cloudflare dashboard)

1. Merge the first pull request into `main`.
2. **Workers & Pages** > **Create** > **Import a repository**. Give Cloudflare access to
   `Megaden44-2/weatherhub` if asked.
3. Project name `weatherhub` (it must match `name` in `wrangler.jsonc`). Leave the build command empty,
   keep the deploy command `npx wrangler deploy`, production branch `main`. **Create and deploy**.
4. `weather.megaden.cc` is set in `wrangler.jsonc` under `routes` with `custom_domain: true`, so
   Cloudflare creates the DNS record and certificate on deploy. If that name already has a DNS record,
   delete it first.

5. The KV namespace `weatherhub-climate` already exists and its ID is in `wrangler.jsonc`.
   Each first lookup costs about 260 Open-Meteo calls (it bills ~1 call per 2 weeks of history), and
   the free tier allows 10,000 a day and 600 a minute. KV stores each ~25 km grid cell forever, so
   every zip code in that cell after the first is free.
   Pull request previews use a separate namespace, `weatherhub-climate-preview`, set under `previews`.

## Day to day

- Logs: Workers & Pages > weatherhub > **Logs**.
- Cache: results are cached per zip for 30 days at each Cloudflare location. Bumping `SCORE_VERSION`
  in `worker/climate.js` makes every zip recompute.
- Free plan limits: 100,000 Worker requests a day and 10 ms of CPU per request. A first lookup for a
  zip parses 10 years of data; if those start failing with error 1102, Workers Paid ($5/month) lifts it.
