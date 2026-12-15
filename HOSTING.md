# Hosting Fairweather on Cloudflare (free tier)

One Cloudflare Worker serves the site, the `/api/climate` and `/api/recent` endpoints, and accounts. Cloudflare deploys it
automatically on every push to `main`, the same way as stackUp. No API keys are needed.

## One-time setup (Cloudflare dashboard)

1. Merge the first pull request into `main`.
2. **Workers & Pages** > **Create** > **Import a repository**. Give Cloudflare access to
   `Megaden44-2/weatherhub` if asked.
3. Project name `weatherhub` (it must match `name` in `wrangler.jsonc`). Leave the build command empty,
   keep the deploy command `npx wrangler deploy`, production branch `main`. **Create and deploy**.
4. `fairweather.megaden.cc` is set in `wrangler.jsonc` under `routes` with `custom_domain: true`, so
   Cloudflare creates the DNS record and certificate on deploy. If that name already has a DNS record,
   delete it first.

5. The KV namespace `weatherhub-climate` already exists and its ID is in `wrangler.jsonc`.
   It stores each zip's averaged year (built from the NOAA files in `public/data/noaa/`, no outside
   calls) and each zip's National Weather Service grid cell and station.
   Pull request previews use a separate namespace, `weatherhub-climate-preview`, set under `previews`.
6. Accounts live in the D1 database `weatherhub` (US East), already created; its ID is in
   `wrangler.jsonc` under `d1_databases`. Previews use `weatherhub-preview`. Tables are created on
   first use by `worker/accounts.js`, so there's no migration step. Passwords are hashed with
   PBKDF2 (100,000 rounds), the same as stackUp. Free-plan Workers get 10 ms of CPU per request, and
   a password check is the heaviest step; if sign-ins ever fail with error 1102, Workers Paid lifts it.

7. The leaderboard's cron (`triggers.crons` in `wrangler.jsonc`, every 5 minutes) loads one big city
   per run from the NOAA files, so all 300 cities take about a day. Cities already stored in KV cost
   almost nothing. Before that, it rebuilds one leaderboard place left from an older data version per run (or drops
   it if there's no NOAA data there). Once an hour (the :15 run) it also refreshes the live map from NOAA airport reports. Cron
   logs are under Logs, filtered to "scheduled".

8. Live air quality (optional): get a free key at https://docs.airnowapi.org/ and add it as a
   secret named `AIRNOW_KEY` (Workers & Pages > weatherhub > Settings > Variables and Secrets, type
   Secret, or `npx wrangler secret put AIRNOW_KEY`). Without it the Live view and live map just leave
   the current AQI out; the typical-year air quality doesn't need it.

9. City guide pages (`worker/pages.js`): `/weather`, `/weather/<state>/<city>` and `/sitemap.xml` are
   rendered by the Worker from the climate already stored in KV, so crawlers never cause climate builds.
   A city gets its page (and a sitemap entry) once the cron has loaded it. After deploying, add
   `https://fairweather.megaden.cc/sitemap.xml` in Google Search Console and Bing Webmaster Tools.

## Day to day

- Logs: Workers & Pages > weatherhub > **Logs**.
- Cache: results are cached per zip for 30 days at each Cloudflare location. Bumping `SCORE_VERSION`
  in `worker/climate.js` makes every zip recompute.
- Free plan limits: 100,000 Worker requests a day and 10 ms of CPU per request. A first lookup for a
  zip parses 10 years of data; if those start failing with error 1102, Workers Paid ($5/month) lifts it.
