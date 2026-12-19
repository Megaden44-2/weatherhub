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
  2. Rebuilds 10 years (2016-2025) of daily weather for the zip from free data in
     `public/data/noaa/` (`worker/noaa.js`, files built by `scripts/build-noaa.py`): the daily records
     of the up to 3 nearest NOAA airport stations (hourly Integrated Surface Database), weighted by
     1 / distance², with temperatures shifted month by month to the zip's own NOAA nClimGrid
     normals (5 km grid; Alaska, Hawaii and Puerto Rico use the lapse rate), dew point shifted
     2 °C per km of height, wind x0.86 (the level the site showed with ERA5), rain from the nearest
     station that reports it, and cloud cover from ERA5 (NSF NCAR's copy on AWS), since airport
     ceilometers only see clouds below 12,000 ft.
  3. Scales the daily rain and snow, month by month, so each month's average matches NOAA's
     1991-2020 gauge-based normals for the zip (`public/data/precip/`, see below), and raises the
     wet-day cutoff per month until wet days are as common as 1 mm days at nearby gauges. Snow is
     matched to NOAA stations near the zip and within 200 m of its height.
  4. Averages each day of the year, smooths over 31 days, and scores it (`worker/climate.js`).
     Month tables use each month's own days, before smoothing.
  5. Stores each zip's result in the optional `CLIMATE` KV namespace, and caches each zip's answer
     at Cloudflare's edge for 30 days.
  6. Also counts actual days in each score band (great and poor days a year), totals snowfall, and
     estimates the daily peak UV index from sun angle and cloud cover (the history has no UV).
     Daily peak wind gusts (the fastest 5-second wind, GHCN-Daily WSF5) come from the nearest of
     ~945 airports that record them, within 150 km (`public/data/noaa/gust/`, built by
     `scripts/build-gust.py`): the typical peak, its usual range (10th to 90th percentile of the
     days within 15 days of the date) and gusty days (peak 40 mph or more). Not part of the score.
     The map's gust layer (`public/data/map/<region>/gust.png`) is built from the same files by
     `scripts/build-gust-map.py` (4 nearest stations blended); run it after `build-gust.py`.
  6. Adds air quality and pollen when answering (`worker/air.js`), so they aren't part of the
     stored cell: EPA's typical daily AQI by month, blended from the 3 nearest
     monitoring stations within 250 km (weighted by 1 / distance squared, `public/data/air.json`), and pollen estimated from the cell's average
     weather (`public/pollen.js`: tree, grass and ragweed seasons timed to Lo et al. 2019).
- `GET /api/leaderboard` lists every place on the top 10 leaderboard (D1 table `board`, one row per
  grid cell) with its standard score and 52 weekly samples of the score inputs, so the page can
  re-rank with personalized weights. A cron every 5 minutes (`worker/board.js`) adds the next of the ~300
  biggest US cities in `public/data/cities.json` (built by `scripts/build-cities.py` from Census
  data), and any zip anyone looks up joins too.
- Accounts work like stackUp's (`worker/accounts.js`): email and password, saved places and score
  settings in D1.
- `GET /api/recent?zip=98101` returns this calendar year so far (7-day averages, monthly rain and
  snow, band counts) for the "Compare with this year" overlay, from NOAA's daily records (GHCN-Daily,
  through NCEI's data service) at the zip's own stations, shifted and rain-matched like the typical
  year. NOAA has no daily dew point or cloud cover this recent, so the score uses the typical values
  for those and the dew point and cloud charts show no line for this year. Cached at the edge for 6 hours.
- `GET /api/now?zip=98101` (Live view) and `GET /api/today?zip=98101` (Today card): the National
  Weather Service's forecast grid and the nearest station's latest report (`worker/nws.js`), with UV
  estimated from sun angle and cloud cover. The grid cell and station per zip are kept in KV for 30 days.
- `GET /api/live-map`: current conditions at the 150 biggest cities from their nearest airport's
  latest METAR report (aviationweather.gov, one call for all; stations in `public/data/live-cities.json`,
  added by `scripts/add-metar-stations.py`). Live air quality, here and in the Live view, comes from
  EPA's AirNow API when the `AIRNOW_KEY` secret is set (free key from docs.airnowapi.org); without it
  the live AQI is left out.

## Nice weather score

Adapted from the Holiday Climate Index (Scott et al., 2016), with humidity split out. Each factor is
rated 0 to 10 and weighted:

| Factor | Weight | Rated 10 | Rated 0 |
| --- | --- | --- | --- |
| Feels-like daytime high | 25% | 68 to 80°F | 45°F or below, 95°F or above |
| Overnight low | 10% | 55 to 68°F | 35°F or below, 80°F or above |
| Dew point | 15% | 55°F or below | 75°F or above |
| Chance of a wet day (1 mm / 0.04 in) | 25% | 0% | 60% or more |
| Cloud cover | 15% | 10 to 30% | never (overcast 3, clear 8) |
| Mean wind | 10% | 10 mph or less | 30 mph or more |
| Typical air quality (AQI) | 0%, personalize to add | 35 or less | 110 or more |
| Estimated pollen | 0%, personalize to add | none | very high |

Bands: Great 80+, Nice 60 to 79, Fair 40 to 59, Poor under 40. To change the formula, edit `ratings`
and `WEIGHTS` in `public/score.js` and bump `SCORE_VERSION` so cached results refresh, mirror it in
`scripts/map_score.py`, then run `npm run map-rescore` to rebuild the map's score layer.

## Data and licensing

- Weather history: NOAA's [Integrated Surface Database](https://www.ncei.noaa.gov/products/land-based-station/integrated-surface-database)
  (hourly airport records, 2016-2025) and [nClimGrid](https://www.ncei.noaa.gov/products/land-based-station/nclimgrid-monthly)
  monthly temperatures, both public domain. Cloud cover: ERA5 from NSF NCAR's copy on AWS
  (`s3://nsf-ncar-era5`), under the Copernicus licence, which allows commercial use with the credit
  "Contains modified Copernicus Climate Change Service information". Zip elevations: Terrarium tiles
  on AWS (`s3://elevation-tiles-prod`). Rebuild with `npm run noaa -- stations DIR`, `clouds DIR` and
  `data DIR` (about 90 minutes, ~6 GB of downloads; see the top of `scripts/build-noaa.py`). About 20
  zips (Guam, American Samoa) have no station or cloud data and say so.
- Forecasts and live weather: the [National Weather Service API](https://www.weather.gov/documentation/services-web-api)
  and NOAA's [Aviation Weather Center](https://aviationweather.gov/data/api/) METAR reports; this year
  so far: NOAA [GHCN-Daily](https://www.ncei.noaa.gov/products/land-based-station/global-historical-climatology-network-daily);
  live air quality: EPA [AirNow](https://docs.airnowapi.org/) (free key). All public domain, free,
  and fine for commercial use. Nothing calls Open-Meteo any more. `/api/now` also says where its
  AQI came from (`aqiSource`: "AirNow", "no key", "no monitor nearby" or AirNow's error status).
- Precipitation normals: NOAA nClimGrid (5 km grid from rain gauges, lower 48), averaged over
  1991-2020, and NOAA's 1991-2020 station normals for Alaska, Hawaii and Puerto Rico (nearest
  station within 30 km). Wet days per month come from the station normals' day counts (up to 3
  gauges within 50 km). Public domain. Rebuild with `npm run precip` (downloads ~1.8 GB; needs
  `pip install numpy netCDF4`). About 135 remote zips have no data nearby and keep the station's own rain.
- Zip codes: US Census Bureau 2024 ZCTA Gazetteer and 2020 ZCTA relationship files (public domain).
  Rebuild with `npm run zips`. PO-box-only zips aren't in the Census data, so they return "not found".
- City search: every Census place (cities, towns and CDPs, 2024 Gazetteer) with its ACS 2019-2023
  population, plus nicknames (NYC, LA, Philly) and the NYC boroughs, in `public/data/places/<2 letters>.json`.
  Each place opens the zip nearest its center. Rebuild with `npm run places`.
- Air quality: [EPA AirData](https://aqs.epa.gov/aqsweb/airdata/download_files.html) daily ozone
  and fine particle readings at each station, last 10 complete years (public domain). A station's
  daily AQI is the higher of the two; the one it doesn't measure comes from its nearest neighbors that
  day. Rebuild once a year with `npm run air`. Blending softens very local hot spots, like right next to a freeway.
- Pollen: no free US pollen history exists (the commercial pollen APIs are paid), so it's an estimate.

## Develop

    npm install
    npm run dev      # http://localhost:8787
    npm test         # unit tests for the score and the API (no network needed)
