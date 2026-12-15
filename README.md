# Fairweather

What the weather is like all year for any US zip code: temperature, precipitation, humidity, wind and
cloud cover through an average year, plus a 0 to 100 "nice weather" score for every day.
Live at https://fairweather.megaden.cc (once deployed; see [HOSTING.md](HOSTING.md)).

## How it works

- `public/` is the static site: plain HTML, CSS and JavaScript, no build step. `app.js` draws the
  widgets as SVG, marks today on every chart, and handles the °F/°C toggle and the My places sidebar
  (both kept in the browser's localStorage, ranked by year-round average score).
- `worker/index.js` is a Cloudflare Worker. It serves `public/` and answers `GET /api/climate?zip=98101`:
  1. Looks up the zip's coordinates and city in `public/data/zips/<first 3 digits>.json`.
  2. Fetches the last 10 full years of daily weather from the
     [Open-Meteo Historical Weather API](https://open-meteo.com/en/docs/historical-weather-api), ERA5 model only.
  3. Scales ERA5's daily rain and snow, month by month, so each month's average matches NOAA's
     1991-2020 gauge-based normals for the zip (`public/data/precip/`, see below). ERA5 averages
     rain over a ~25 km cell, which can double it near mountains and water (Port Ludlow, WA: 58 in
     a year in ERA5, 30 in at the gauges). ERA5 also has 30 to 60% too many light-rain days, so
     the wet-day cutoff is raised per month until wet days are as common as 1 mm days at nearby gauges.
     Snow is matched to NOAA stations near the zip and within 200 m of its height, or else
     converted at 10:1 instead of Open-Meteo's 7:1 (which reads ~30% low in snowy cities).
     Temperatures and dew point are shifted from the grid point's height to the zip's (from
     Open-Meteo's elevation API) by the standard lapse rate.
  4. Averages each day of the year, smooths over 31 days, and scores it (`worker/climate.js`).
     Month tables use each month's own days, before smoothing.
  5. Stores the raw history per ERA5 grid cell (0.25°, about 25 km) and each zip's result in the
     optional `CLIMATE` KV namespace, and caches each zip's answer at Cloudflare's edge for 30 days.
  6. Also counts actual days in each score band (great and poor days a year), totals snowfall, and
     estimates the daily peak UV index from sun angle and measured sunshine (the history has no UV).
  6. Adds air quality and pollen when answering (`worker/air.js`), so they cost no Open-Meteo calls
     and aren't part of the stored cell: EPA's typical daily AQI by month, blended from the 3 nearest
     monitoring stations within 250 km (weighted by 1 / distance squared, `public/data/air.json`), and pollen estimated from the cell's average
     weather (`public/pollen.js`: tree, grass and ragweed seasons timed to Lo et al. 2019).
- `GET /api/leaderboard` lists every place on the top 10 leaderboard (D1 table `board`, one row per
  grid cell) with its standard score and 52 weekly samples of the score inputs, so the page can
  re-rank with personalized weights. An hourly cron (`worker/board.js`) adds the next of the ~300
  biggest US cities in `public/data/cities.json` (built by `scripts/build-cities.py` from Census
  data), and any zip anyone looks up joins too.
- Accounts work like stackUp's (`worker/accounts.js`): email and password, saved places and score
  settings in D1.
- `GET /api/recent?zip=98101` returns this calendar year so far (7-day averages, monthly rain and
  snow, band counts) for the "Compare with this year" overlay. It's about 25 Open-Meteo calls,
  stored per grid cell per day in KV and cached at the edge for 6 hours.

## Nice weather score

Adapted from the Holiday Climate Index (Scott et al., 2016), with humidity split out. Each factor is
rated 0 to 10 and weighted:

| Factor | Weight | Rated 10 | Rated 0 |
| --- | --- | --- | --- |
| Feels-like daytime high | 35% | 68 to 80°F | 45°F or below, 95°F or above |
| Dew point | 15% | 55°F or below | 75°F or above |
| Chance of a wet day (1 mm / 0.04 in) | 25% | 0% | 60% or more |
| Cloud cover | 15% | 10 to 30% | never (overcast 3, clear 8) |
| Mean wind | 10% | 10 mph or less | 30 mph or more |
| Typical air quality (AQI) | 0%, personalize to add | 35 or less | 110 or more |
| Estimated pollen | 0%, personalize to add | none | very high |

Bands: Great 80+, Nice 60 to 79, Fair 40 to 59, Poor under 40. To change the formula, edit `ratings`
and `WEIGHTS` in `worker/climate.js` and bump `SCORE_VERSION` so cached results refresh.

## Data and licensing

- Weather: Open-Meteo, [CC BY 4.0](https://open-meteo.com/en/licence). The free API is for
  non-commercial use only: no ads or subscriptions on this site without a paid Open-Meteo plan.
  Free limits are 600 calls a minute and 10,000 a day, and a 10-year request counts as about 260 calls.
  That means roughly 38 never-seen grid cells a day, which is why results are stored per cell in KV.
- Precipitation normals: NOAA nClimGrid (5 km grid from rain gauges, lower 48), averaged over
  1991-2020, and NOAA's 1991-2020 station normals for Alaska, Hawaii and Puerto Rico (nearest
  station within 30 km). Wet days per month come from the station normals' day counts (up to 3
  gauges within 50 km). Public domain. Rebuild with `npm run precip` (downloads ~1.8 GB; needs
  `pip install numpy netCDF4`). About 135 remote zips have no data nearby and keep ERA5's rain.
- Zip codes: US Census Bureau 2024 ZCTA Gazetteer and 2020 ZCTA relationship files (public domain).
  Rebuild with `npm run zips`. PO-box-only zips aren't in the Census data, so they return "not found".
- City search: every Census place (cities, towns and CDPs, 2024 Gazetteer) with its ACS 2019-2023
  population, plus nicknames (NYC, LA, Philly) and the NYC boroughs, in `public/data/places/<2 letters>.json`.
  Each place opens the zip nearest its center. Rebuild with `npm run places`.
- Air quality: [EPA AirData](https://aqs.epa.gov/aqsweb/airdata/download_files.html) daily ozone
  and fine particle readings at each station, last 10 complete years (public domain). A station's
  daily AQI is the higher of the two; the one it doesn't measure comes from its nearest neighbors that
  day. Rebuild once a year with `npm run air`. Blending softens very local hot spots, like right next to a freeway.
- Pollen: no free US pollen history exists (Open-Meteo's pollen is Europe only), so it's an estimate.

## Develop

    npm install
    npm run dev      # http://localhost:8787
    npm test         # unit tests for the score and the API (no network needed)
