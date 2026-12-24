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
     2 °C per km of height, wind adjusted from each airport to where the zip's people
     live (NOAA's HRRR model, `scripts/build-wind-local.py`; lower 48) and x0.86 (the level the site showed with ERA5), rain from the nearest
     station that reports it, and daytime cloud cover and UV from satellites (NSRDB,
     `scripts/build-sun.py`), since airport ceilometers only see clouds below 12,000 ft.
  3. Scales the daily rain and snow, month by month, so each month's average matches NOAA's
     1991-2020 gauge-based normals for the zip (`public/data/precip/`, see below), and raises the
     wet-day cutoff per month until wet days are as common as 1 mm days at nearby gauges. Snow is
     matched to NOAA stations near the zip and within 200 m of its height.
  4. Averages each day of the year, smooths over 31 days, and scores it (`worker/climate.js`).
     Month tables use each month's own days, before smoothing.
  5. Stores each zip's result in the optional `CLIMATE` KV namespace, and caches each zip's answer
     at Cloudflare's edge for 30 days.
  6. Also counts actual days in each score band (great and poor days a year), totals snowfall, and
     takes the daily peak UV index as the clear-sky peak (`clearSkyUv`) times the share the satellites saw get through the clouds.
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
  grid cell) with its score. A cron every 5 minutes (`worker/board.js`) adds the next of the ~300
  biggest US cities in `public/data/cities.json` (built by `scripts/build-cities.py` from Census
  data), and any zip anyone looks up joins too.
- Accounts work like stackUp's (`worker/accounts.js`): email and password, and saved places in D1.
- `GET /api/national` returns how the live map's 150 cities score on each of the next days, for the live
  view's "Nicer than X% of big US cities today". The cron refreshes 3 forecasts every 15 minutes
  (`worker/national.js`). The live map's score layer uses the Weather Service's forecasts too, so it shows the whole day's
  score like the live view, not a score of the current conditions.
- `GET /api/recent?zip=98101` returns this calendar year so far (7-day averages, monthly rain and
  snow, band counts) for the "Compare with this year" overlay, from NOAA's daily records (GHCN-Daily,
  through NCEI's data service) at the zip's own stations, shifted and rain-matched like the typical
  year. NOAA has no daily dew point or cloud cover this recent, so the score uses the typical values
  for those and the dew point and cloud charts show no line for this year. Cached at the edge for 6 hours.
- The place page sits on a sky (`public/sky.js`, a canvas): moving on Live, drawn from the current conditions,
  wind and time of day, and calm and plain (day or night) on the typical year. It holds still for people who ask for reduced motion, and a slow device first loses
  the frosted cards, then the motion.
- `GET /api/now?zip=98101` (Live view) and `GET /api/today?zip=98101` (Today card): the National
  Weather Service's forecast grid and the nearest station's latest report (`worker/nws.js`), with UV
  estimated from the sun's height, ozone, elevation and cloud cover. The grid cell and station per zip are kept in KV for 30 days.
- "Right now" starts from the nearest airport's report and is fitted to the zip (`worker/spots.js`): temperature, dew
  point and wind move by what NOAA's 2.5 km map of current conditions (RTMA) says differs between the airport and the
  zip, less so with distance. The map's values at every zip and airport are in `live-spots.bin`, made with the live
  map's pictures (`scripts/build-live-grid.py`; airports in `scripts/live-stations.json`). Without a map from the last
  3 hours the report is shown as measured. The live map's 150 cities are fitted the same way.
- The place page has three views: Historical (the typical year), Live (`&view=live`, `public/live.js`: right now and the next
  24 hours) and Forecast (`&view=forecast`, `public/forecast.js`: the next 7 days, each opening to its hours). Live and
  Forecast share `/api/now`; its `week` has every hour of the days shown. Some Weather Service offices give rain amounts
  only about 3 days out, so later days there show the chance of rain alone. An address without a view opens on Live, or on
  Historical (`&view=year`) where Live takes Plus or the visitor is offline; the map opens on Live too.
- Near the coast, `/api/now` also has `tides` (`worker/tides.js`, drawn by `public/tides.js`): NOAA's predicted highs and
  lows from the nearest tide station within 10 miles, plus its detailed curve where there is one (elsewhere the page draws
  one between the highs and lows). The stations are in `public/data/tides.json` (`scripts/build-tides.py`). Without an
  answer from NOAA the page just shows no tides.
- Compare works in all three (`?zip=98101&vs=33101`, plus the view): typical years side by side, or
  both places' `/api/now` answers (`public/live-compare.js`), with hours matched by the actual moment
  across time zones and days by date.
- `GET /api/live-map`: current conditions at the 150 biggest cities from their nearest airport's
  latest METAR report (aviationweather.gov, one call for all; stations in `public/data/live-cities.json`,
  added by `scripts/add-metar-stations.py`). Live air quality, here and in the Live view, comes from
  EPA's AirNow API when the `AIRNOW_KEY` secret is set (free key from docs.airnowapi.org); without it
  the live AQI is left out.
- `GET /api/live-grid` and `/api/live-grid/<layer>-<stamp>` (`worker/livegrid.js`): the live map's temperature, feels
  like, humidity, wind, clouds and UV, from NOAA's 2.5 km map of current conditions (RTMA). A GitHub Action
  (`.github/workflows/live-grid.yml`, every 15 minutes) runs `scripts/build-live-grid.py` and replaces the files on the
  repository's `live-data` release, so nothing is committed or redeployed. Without a map from the last 3 hours, those
  layers blend `/api/live-map`'s 150 cities. A city missing from one airport answer keeps its last report for 2 hours.
  The same address also names the day's score and air quality maps, from a second Action
  (`.github/workflows/live-day.yml`, every half hour, `scripts/build-live-day.py`): the score from the National Weather
  Service's forecast grids (NDFD, 2.5 km) over each spot's own midnight to midnight (`scripts/timezones/`, built once by
  `scripts/build-timezones.py`), and air quality from every AirNow monitor's hourly file, with NOAA's air quality
  forecast corrected to the monitors in between. Past 6 hours they blend the cities too. GitHub runs this
  repository's schedules hours late, so each `live-grid.yml` run starts the next one after the 12-minute wait timer of
  the `live-map-timer` environment, `live-day.yml` twice an hour and `forecast-map.yml` once an hour.
- `GET /api/forecast-grid`: the map's Forecast view (`/map?view=forecast`, optionally `&day=2026-12-25`), a picture for
  each of the next 7 days and each layer (score, highs, lows, chance of rain or snow, wind, clouds). A third Action
  (`.github/workflows/forecast-map.yml`) builds them with `scripts/build-forecast.py` from the same NDFD grids, which add
  up a day as `worker/nws.js` does. Pins and saved places show the zip's own `/api/now` day, like its Forecast page.
  The grids only have the chance of rain in 12-hour blocks, so a map color can differ from a zip's hourly chance.
- Zoomed in (zoom 6 and up), both maps are drawn in the browser as tiles that carry each grid square's value to the
  hills and valleys inside it (`public/map-detail.js`): how a layer changes with height is measured from the squares
  around, and applied to the terrain's own heights (Terrarium tiles, open data on AWS, loaded straight from there). Each
  square's average height is `public/data/map/<region>/elev.png` (`scripts/build-map-elevation.py`; re-run only if the
  grids' edges or sizes change). Clouds, gusts and air quality don't follow height, so they're only smoothed.
- The live map's "Rain & snow" layer (`public/map.js`, `RADAR_URL`) is NOAA's radar mosaic, loaded by the browser
  straight from the National Weather Service's map service, not through the Worker. Pins and saved places read
  the radar's own colours at that spot, so they always say what the map shows.

## Fairweather score

On the site it's always called the Fairweather score and drawn as a ring out of 100 (`scoreRing` in
`public/score.js`, `.ring` in `public/styles.css`). Rings are only for scores: temperatures and other readings
never use one, so nobody takes a 56 for 56°.

One score for everyone (`public/score.js`), shaped by how people describe nice weather. A day starts from
its actual high and every other factor keeps a share of that, so one awful factor can spoil a day:

| Factor | Costs nothing | Costs the most |
| --- | --- | --- |
| Daytime high | 68 to 78°F | under 15°F or over 112°F (all of it) |
| Rain | dry | 25 mm / 1 in or more (68%) |
| Clouds | 40% or less | overcast (24%) |
| Dew point, on warm days | 60°F or below | 76°F or above (52%) |
| Mean wind | 11 mph or less | 28 mph or more (70%) |
| Overnight low | 50 to 68°F | 30°F or below, 78°F or above (10%) |

Bands for days and months: Great 80+, Nice 60 to 79, Fair 40 to 59, Poor under 40. A date's typical score is
the average of its actual days over 10 years, not the score of an average day. Years are compared with other
US zip codes instead (`YEAR_PERCENTILES`). A forecast blends its dry and wet scores by the chance of rain.

To change the formula, edit `CURVES` in `public/score.js`, bump `SCORE_VERSION` (with `CLIMATE_VERSION` and `SAVED_VERSION`) so cached results refresh,
rebuild `YEAR_PERCENTILES` (`scripts/zip-scores.mjs`, then `scripts/year-percentiles.mjs`), mirror it in
`scripts/map_score.py`, run `npm run map-rescore` to rebuild the map's score layer (and bump `DATA_V` in
`public/map.js`), then `npm run city-scores`, which rankings and guides use until the cron has rebuilt every city.

## Data and licensing

- Weather history: NOAA's [Integrated Surface Database](https://www.ncei.noaa.gov/products/land-based-station/integrated-surface-database)
  (hourly airport records, 2016-2025) and [nClimGrid](https://www.ncei.noaa.gov/products/land-based-station/nclimgrid-monthly)
  monthly temperatures, both public domain. Clouds and UV: the
  [National Solar Radiation Database](https://nsrdb.nrel.gov/) (`s3://nrel-pds-nsrdb`, CC BY 3.0 US: commercial use allowed
  with credit), GOES satellites every 30 minutes on a 4 km grid. Zips north of 60°N keep ERA5 cloud from NSF NCAR's copy
  on AWS (`s3://nsf-ncar-era5`), under the Copernicus licence, which allows commercial use with the credit
  "Contains modified Copernicus Climate Change Service information". Zip elevations: Terrarium tiles
  on AWS (`s3://elevation-tiles-prod`). Rebuild with `npm run noaa -- stations DIR`, `clouds DIR` and
  `data DIR` (about 90 minutes, ~6 GB of downloads; see the top of `scripts/build-noaa.py`), then
  `scripts/build-sun.py` (about 1.1 TB read from AWS, an hour; `scripts/check-sun.py` compares it with measured sky cover and UV). About 20
  zips (Guam, American Samoa) have no station or cloud data and say so.
- Forecasts and live weather: the [National Weather Service API](https://www.weather.gov/documentation/services-web-api)
  and NOAA's [Aviation Weather Center](https://aviationweather.gov/data/api/) METAR reports; this year
  so far: NOAA [GHCN-Daily](https://www.ncei.noaa.gov/products/land-based-station/global-historical-climatology-network-daily);
  live air quality: EPA [AirNow](https://docs.airnowapi.org/) (free key). All public domain, free,
  and fine for commercial use. Nothing calls Open-Meteo any more. `/api/now` also says where its
  AQI came from (`aqiSource`: "AirNow", "no key", "no monitor nearby" or AirNow's error status).
- Local wind: NOAA's [HRRR](https://rapidrefresh.noaa.gov/hrrr/) model (3 km, `s3://noaa-hrrr-bdp-pds`), public domain, and Census
  population by tract. After `npm run noaa -- data DIR`, run `npm run wind-local -- DIR`, then refresh the scores (see the top of
  `scripts/build-wind-local.py`).
- How accurate it is: `python3 scripts/check-accuracy.py DIR` hides each station, predicts it from its neighbors and compares; it also
  checks wind against EPA's monitors and rain against volunteers' gauges. Rerun it after changing how a zip's day is made.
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
