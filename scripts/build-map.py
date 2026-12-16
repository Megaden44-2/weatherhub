#!/usr/bin/env python3
"""Build the US climate map layers in public/data/map/, used by the /map page.

The zip pages fetch 10 years of daily weather for one place from Open-Meteo. A map needs every
place at once, and Open-Meteo's free tier can't serve that, so the map is built ahead of time from
free NOAA and EPA datasets (all public domain) and served as static files.

Every layer is a typical month, January to December, on a grid of 1/12 degree (~8 km) over the
lower 48 states. Alaska, Hawaii and Puerto Rico are outside nClimGrid, so there highs, lows and rain
are blended from NOAA stations instead (temperatures carried to each cell's height at 6.5 °C/km),
on grids of 1/8, 1/48 and 1/60 degree:
  hi, lo   average daily high and low, °C   nClimGrid monthly (5 km grid from thousands of
  precip   average monthly total, mm        stations), 1991-2020, NOAA's official normals period
  wet      % of days with 1 mm or more      station normals (days >= 0.01 and 0.10 in, log-
                                            interpolated to 1 mm), blended from nearby stations
  snow     average monthly snowfall, cm     station normals, from stations near each cell and
                                            close to its elevation (mountains get more)
  dew      dew point, °C                    hourly normals at ~400 airports: the gap between the
                                            day's mean temperature and the dew point is blended
                                            between stations, then taken off nClimGrid's mean
                                            temperature, so hills and valleys stay sharp
  wind     mean wind speed, km/h            hourly normals, blended between stations, scaled
                                            to ERA5's level (see WIND_SCALE)
  cloud    mean cloud cover, %              hourly normals (clear / few / scattered / broken /
                                            overcast shares, as 0 / 19 / 44 / 75 / 100%)
  feels    feels-like daytime high, °C      the high, adjusted for humidity and wind with the
                                            apparent-temperature formula Open-Meteo uses
  uv       estimated peak UV index          the site's own estimate (worker/climate.js
                                            uvEstimate), with sunshine estimated from cloud cover
  aqi      typical air quality index         EPA stations in public/data/air.json, the 3 nearest
                                            within 250 km (as worker/air.js does for a zip)
  score    nice weather score, 0 to 100     public/score.js's formula on the month's averages

Elevation (for snow and UV) comes from the Terrarium elevation tiles on AWS (Mapzen, open data).

Files: public/data/map/meta.json describes the grids and layers; public/data/map/<region>/<layer>.png
(region conus, ak, hi or pr) is an 8-bit grayscale image with the 12 months stacked top to bottom
(January first). Also states.json (Census state outlines) and zips.json (every zip's location, for
finding the zip nearest a pin). Pixel 0 means
no data (ocean, Canada, Mexico). Otherwise value = min + (pixel - 1) * step, or for layers with
"sqrt": true, value = (min + (pixel - 1) * step) ** 2 (gives fine steps at the dry end).

Usage:  python3 scripts/build-map.py [download-dir]
Needs numpy, scipy, netCDF4, pillow and pyshp (pip install numpy scipy netCDF4 pillow pyshp). Downloads ~5 GB
the first time (kept in download-dir). Only needs re-running when NOAA publishes new normals
(2001-2030, due 2031) or when public/data/air.json is rebuilt. Afterwards run
scripts/match-map-scores.py, which shifts the score layer onto the zip pages' own numbers.
"""
import csv
import datetime
import io
import json
import math
import os
import sys
import tarfile
import tempfile
import urllib.request
import warnings

import netCDF4
import numpy as np
from PIL import Image, ImageDraw
from scipy.spatial import cKDTree

FIRST_YEAR, LAST_YEAR = 1991, 2020
NCLIMGRID = "https://noaa-nclimgrid-monthly-pds.s3.amazonaws.com/nclimgrid_{}.nc"
HOURLY = ("https://noaa-normals-pds.s3.amazonaws.com/normals-hourly/1991-2020/archive/"
          "us-climate-normals_1991-2020_v1.0.0_hourly_multivariate_by-variable_c20210423.tar.gz")
MONTHLY_PRECIP = ("https://noaa-normals-pds.s3.amazonaws.com/normals-monthly/1991-2020/archive/"
                  "us-climate-normals_1991-2020_v1.0.1_monthly_precipitation_by-variable_c20230404.tar.gz")
MONTHLY_TEMP = ("https://noaa-normals-pds.s3.amazonaws.com/normals-monthly/1991-2020/archive/"
                "us-climate-normals_1991-2020_v1.0.1_monthly_temperature_by-variable_c20230403.tar.gz")
STATE_SHAPES = "https://www2.census.gov/geo/tiger/GENZ2023/shp/cb_2023_us_state_20m.zip"
STATIONS = "https://noaa-ghcn-pds.s3.amazonaws.com/ghcnd-stations.txt"
TERRAIN = "https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png"
TERRAIN_ZOOM = 7

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data")
OUT = os.path.join(ROOT, "map")
MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
MONTH_START = np.cumsum([0] + MONTH_DAYS[:-1])
KM_PER_DEG = 111.2
# The zip pages use ERA5, and the map should agree with them. Checked at 8 cities (12/2026):
# - airport anemometers read ~25% above ERA5's wind (the site keeps ERA5's), so station wind x 0.76
# - ERA5's measured sunshine runs below the cloud-cover estimate, so sunshine x 0.81 (UV x ~0.85)
WIND_SCALE = 0.76
SUN_SCALE = 0.81

# How each layer is stored: [min, step, sqrt]. 254 steps from min.
ENCODING = {
    "hi": (-30, 0.3, False), "lo": (-40, 0.3, False), "feels": (-40, 0.4, False), "dew": (-35, 0.25, False),
    "precip": (0, 0.11, True), "snow": (0, 0.09, True), "wet": (0, 0.4, False),
    "wind": (0, 0.2, False), "cloud": (0, 0.4, False), "uv": (0, 0.06, False),
    "aqi": (0, 0.5, False), "score": (0, 0.4, False),
}
UNITS = {"hi": "°C", "lo": "°C", "feels": "°C", "dew": "°C", "precip": "mm", "snow": "cm", "wet": "%",
         "wind": "km/h", "cloud": "%", "uv": "", "aqi": "AQI", "score": ""}


def fetch(url, folder):
    path = os.path.join(folder, url.rsplit("/", 1)[1])
    if not os.path.exists(path):
        print("downloading", url)
        urllib.request.urlretrieve(url, path)
    return path


def extract(tar_path, name, folder):
    out = os.path.join(folder, name)
    if not os.path.exists(out):
        with tarfile.open(tar_path) as t:
            member = next(m for m in t.getmembers() if m.name.endswith(name))
            with open(out, "wb") as f:
                f.write(t.extractfile(member).read())
    return out


# ---------- the grid ----------

def nclimgrid(var, folder):
    """12 monthly means over 1991-2020 on nClimGrid's 1/24 degree grid, averaged 2x2 to 1/12."""
    cache = os.path.join(folder, f"{var}-normals.npz")
    if os.path.exists(cache):
        z = np.load(cache)
        return z["lat"], z["lon"], z["means"]
    ds = netCDF4.Dataset(fetch(NCLIMGRID.format(var), folder))
    base = datetime.date.fromisoformat(ds["time"].units.split("since ")[1][:10])
    times = [base + datetime.timedelta(days=int(t)) for t in ds["time"][:]]
    first = times.index(datetime.date(FIRST_YEAR, 1, 1))
    years = LAST_YEAR - FIRST_YEAR + 1
    lat, lon = np.asarray(ds["lat"][:]), np.asarray(ds["lon"][:])
    total = np.zeros((12, len(lat), len(lon)), np.float64)
    for y in range(years):
        block = np.ma.filled(ds[var][first + 12 * y: first + 12 * y + 12].astype(np.float32), np.nan)
        total += block
    means = (total / years).astype(np.float32)
    # 2x2 blocks -> 1/12 degree. A cell is land if any of its 4 points is.
    h, w = (len(lat) // 2) * 2, (len(lon) // 2) * 2
    blocks = means[:, :h, :w].reshape(12, h // 2, 2, w // 2, 2)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)  # all-ocean blocks
        means = np.nanmean(blocks, axis=(2, 4))
    lat = lat[:h].reshape(-1, 2).mean(axis=1)
    lon = lon[:w].reshape(-1, 2).mean(axis=1)
    np.savez(cache, lat=lat, lon=lon, means=means)
    return lat, lon, means


def elevation(lat, lon, folder, region):
    """Elevation in m at each grid point, from Terrarium tiles (zoom 7, ~1 km)."""
    cache = os.path.join(folder, f"elevation-{region}.npy")
    if os.path.exists(cache):
        return np.load(cache)
    z = TERRAIN_ZOOM
    n = 2 ** z
    LON, LAT = np.meshgrid(lon, lat)
    fx = (LON + 180) / 360 * n
    fy = (1 - np.log(np.tan(np.radians(LAT)) + 1 / np.cos(np.radians(LAT))) / math.pi) / 2 * n
    tx, ty = fx.astype(int), fy.astype(int)
    out = np.zeros(LAT.shape, np.float32)
    tiles = {}
    os.makedirs(os.path.join(folder, "terrain"), exist_ok=True)
    for x, y in sorted(set(zip(tx.ravel(), ty.ravel()))):
        path = os.path.join(folder, "terrain", f"{z}-{x}-{y}.png")
        if not os.path.exists(path):
            urllib.request.urlretrieve(TERRAIN.format(z=z, x=x, y=y), path)
        tiles[(x, y)] = np.asarray(Image.open(path).convert("RGB"), np.float32)
    for (x, y), img in tiles.items():
        sel = (tx == x) & (ty == y)
        px = np.clip(((fx[sel] - x) * 256).astype(int), 0, 255)
        py = np.clip(((fy[sel] - y) * 256).astype(int), 0, 255)
        rgb = img[py, px]
        out[sel] = rgb[:, 0] * 256 + rgb[:, 1] + rgb[:, 2] / 256 - 32768
    np.save(cache, out)
    return out


# ---------- stations ----------

def station_coords(folder):
    info = {}
    with open(fetch(STATIONS, folder)) as f:
        for line in f:
            info[line[:11]] = (float(line[12:20]), float(line[21:30]), float(line[31:37]))
    return info


def hourly_monthly(folder):
    """{station: {"temp", "dew", "wind", "cloud": 12 monthly means}} from the hourly normals
    (°F and mph in the files; returned in °C, km/h and %)."""
    cache = os.path.join(folder, "hourly-monthly.json")
    if os.path.exists(cache):
        with open(cache) as f:
            return json.load(f)
    tar = fetch(HOURLY, folder)
    sums = {}

    def add(st, key, m, v):
        s = sums.setdefault(st, {}).setdefault(key, [[0.0, 0] for _ in range(12)])
        s[m][0] += v
        s[m][1] += 1

    def num(x):
        try:
            v = float(x)
        except ValueError:
            return None
        return None if v <= -999 else v

    for name, cols in [("hly-temp-allall.csv", ["HLY-TEMP-NORMAL"]), ("hly-dewp-allall.csv", ["HLY-DEWP-NORMAL"]),
                       ("hly-wind-group1.csv", ["HLY-WIND-AVGSPD"]),
                       ("hly-clod-percnt.csv", ["HLY-CLOD-PCTCLR", "HLY-CLOD-PCTFEW", "HLY-CLOD-PCTSCT",
                                                "HLY-CLOD-PCTBKN", "HLY-CLOD-PCTOVC"])]:
        print("reading", name)
        with open(extract(tar, name, folder), newline="") as f:
            for row in csv.DictReader(f):
                m = int(row["month"]) - 1
                vals = [num(row[c]) for c in cols]
                if any(v is None for v in vals):
                    continue
                st = row["GHCN_ID"]
                if name.startswith("hly-temp"):
                    add(st, "temp", m, (vals[0] - 32) * 5 / 9)
                elif name.startswith("hly-dewp"):
                    add(st, "dew", m, (vals[0] - 32) * 5 / 9)
                elif name.startswith("hly-wind"):
                    add(st, "wind", m, vals[0] * 1.609344)
                else:
                    total = sum(vals)
                    if total <= 0:
                        continue
                    add(st, "cloud", m, (vals[1] * 19 + vals[2] * 44 + vals[3] * 75 + vals[4] * 100) / total)
    out = {}
    for st, keys in sums.items():
        res = {}
        for key, months in keys.items():
            if all(n > 0 for _, n in months):
                res[key] = [s / n for s, n in months]
        out[st] = res
    with open(cache, "w") as f:
        json.dump(out, f)
    return out


def wet_day_stations(folder, coords):
    """[(lat, lon, [12 monthly % of days with 1 mm or more])] from the monthly normals."""
    path = extract(fetch(MONTHLY_PRECIP, folder), "mly-prcp-avgnds-custom-30yr.csv", folder)
    months = {}
    with open(path, newline="") as f:
        for row in csv.DictReader(f):
            try:
                n01 = float(row["MLY-PRCP-AVGNDS-GE001HI"])
                n10 = float(row["MLY-PRCP-AVGNDS-GE010HI"])
            except ValueError:
                continue
            if n01 < 0 or n10 < 0:
                continue
            # 1 mm (0.04 in) sits 60% of the way from 0.01 to 0.10 in on a log scale (as build-precip.py).
            n04 = math.exp(0.4 * math.log(n01) + 0.6 * math.log(n10)) if n01 > 0 and n10 > 0 else n10
            m = int(row["month"]) - 1
            months.setdefault(row["GHCN_ID"], {})[m] = 100 * n04 / MONTH_DAYS[m]
    return [(*coords[s][:2], [v[m] for m in range(12)]) for s, v in months.items() if len(v) == 12 and s in coords]


# ---------- interpolation ----------

def xy(lat, lon, mid_lat):
    """Equirectangular km around a region's middle latitude, good enough for neighbour search."""
    lat, lon = np.asarray(lat, np.float64), np.asarray(lon, np.float64)
    return np.column_stack([lon * KM_PER_DEG * math.cos(math.radians(mid_lat)), lat * KM_PER_DEG])


def blend(points, values, targets, k=8, min_km=10, max_km=None, extra_weight=None):
    """Inverse-distance-squared blend of the k nearest stations. values: (stations, 12).
    extra_weight(idx) can return per-neighbour factors (stations x k) to multiply in."""
    tree = cKDTree(points)
    dist, idx = tree.query(targets, k=k)
    w = 1 / np.maximum(dist, min_km) ** 2
    if max_km is not None:
        w[dist > max_km] = 0
    if extra_weight is not None:
        w = w * extra_weight(idx)
    total = w.sum(axis=1)
    with np.errstate(invalid="ignore"):
        out = np.einsum("tk,tkm->tm", w, values[idx]) / total[:, None]
    out[total == 0] = np.nan
    return out, total


# ---------- derived values ----------

def apparent(t, dew, wind_kmh):
    """Steadman's apparent temperature (no sun), the formula behind Open-Meteo's apparent_temperature."""
    e = 6.105 * np.exp(17.27 * dew / (237.7 + dew))
    return t + 0.33 * e - 0.70 * (wind_kmh / 3.6) - 4.0


def uv_month(lat, elev, cloud):
    """Average over each month of the site's daily UV estimate (worker/climate.js uvEstimate), with
    sunshine (shortwave over clear-sky shortwave) estimated from cloud cover (Kasten & Czeplak)."""
    out = np.zeros((12, *lat.shape), np.float32)
    phi = np.radians(lat)
    for m in range(12):
        sun = np.clip(SUN_SCALE * (1 - 0.75 * (cloud[m] / 100) ** 3.4), 0.1, 1)
        acc = np.zeros(lat.shape, np.float64)
        for i in range(MONTH_START[m], MONTH_START[m] + MONTH_DAYS[m]):
            doy = i + 1
            decl = 23.44 * math.sin(2 * math.pi * (284 + doy) / 365)
            cos_noon = np.cos(np.radians(lat - decl))
            clear = 12.5 * np.clip(cos_noon, 0, None) ** 2.42 * (1 + 0.06 * np.maximum(0, elev) / 1000)
            acc += clear * sun ** 0.75
        out[m] = acc / MONTH_DAYS[m]
    return out


def score(feels, dew, wet, cloud, wind_kmh):
    """public/score.js niceScore, on arrays (°C, %, km/h in)."""
    f = feels * 9 / 5 + 32
    d = dew * 9 / 5 + 32
    mph = wind_kmh / 1.609344
    c10 = lambda x: np.clip(x, 0, 10)
    t = np.where((f >= 68) & (f <= 80), 10, np.where(f < 68, c10((f - 45) / 23 * 10), c10((95 - f) / 15 * 10)))
    h = c10((75 - d) / 20 * 10)
    r = c10(10 * (1 - wet / 60))
    c = np.where(cloud < 10, 8 + cloud / 5, np.where(cloud <= 30, 10, 10 - 7 * (cloud - 30) / 70))
    w = np.where(mph <= 10, 10, c10((30 - mph) / 20 * 10))
    return 3.5 * t + 1.5 * h + 2.5 * r + 1.5 * c + 1 * w


# ---------- output ----------

def encode(name, grid):
    lo, step, sq = ENCODING[name]
    v = np.sqrt(np.maximum(grid, 0)) if sq else grid
    code = np.clip(np.round((v - lo) / step) + 1, 1, 255)
    code[np.isnan(grid)] = 0
    return code.astype(np.uint8)


def temp_stations(folder, coords):
    """[(lat, lon, elevation m, [12 highs], [12 lows])] in °C, from the monthly temperature normals."""
    path = extract(fetch(MONTHLY_TEMP, folder), "mly-normal-allall.csv", folder)
    rows = {}
    with open(path, newline="") as f:
        for row in csv.DictReader(f):
            try:
                hi, lo = float(row["MLY-TMAX-NORMAL"]), float(row["MLY-TMIN-NORMAL"])
            except ValueError:
                continue
            if hi < -900 or lo < -900:
                continue
            rows.setdefault(row["GHCN_ID"], {})[int(row["month"]) - 1] = ((hi - 32) * 5 / 9, (lo - 32) * 5 / 9)
    return [(*coords[s], [v[m][0] for m in range(12)], [v[m][1] for m in range(12)])
            for s, v in rows.items() if len(v) == 12 and s in coords]


def precip_stations(folder, coords):
    """[(lat, lon, [12 monthly mm])] from the monthly precipitation normals."""
    path = extract(fetch(MONTHLY_PRECIP, folder), "mly-prcp-normal-metric-30yr.csv", folder)
    rows = {}
    with open(path, newline="") as f:
        for row in csv.DictReader(f):
            try:
                v = float(row["MLY-PRCP-NORMAL"])
            except ValueError:
                continue
            if v >= 0:
                rows.setdefault(row["GHCN_ID"], {})[int(row["month"]) - 1] = v
    return [(*coords[s][:2], [v[m] for m in range(12)]) for s, v in rows.items() if len(v) == 12 and s in coords]


def state_mask(lat, lon, states, folder):
    """True where a grid cell's centre falls on land in the given states (Census outlines)."""
    import shapefile  # pyshp
    sf = shapefile.Reader(fetch(STATE_SHAPES, folder))
    dlat, dlon = lat[0] - lat[1], lon[1] - lon[0]
    scale = 4  # draw at 4x and keep cells that are at least partly land
    img = Image.new("L", (len(lon) * scale, len(lat) * scale), 0)
    draw = ImageDraw.Draw(img)
    for rec, shp in zip(sf.records(), sf.shapes()):
        if rec["STUSPS"] not in states:
            continue
        parts = list(shp.parts) + [len(shp.points)]
        for a, b in zip(parts[:-1], parts[1:]):
            ring = [(((x - lon[0]) / dlon + 0.5) * scale, ((lat[0] - y) / dlat + 0.5) * scale) for x, y in shp.points[a:b]]
            draw.polygon(ring, fill=255)
    big = np.asarray(img).reshape(len(lat), scale, len(lon), scale)
    return big.max(axis=(1, 3)) > 0


# The lower 48 use nClimGrid; Alaska, Hawaii and Puerto Rico (outside it) are filled in from stations.
REGIONS = {
    "conus": {"name": "Lower 48"},
    "ak": {"name": "Alaska", "north": 71.5, "south": 51.2, "west": -179.2, "east": -129.9, "step": 1 / 8, "states": ["AK"]},
    "hi": {"name": "Hawaii", "north": 22.3, "south": 18.85, "west": -160.3, "east": -154.75, "step": 1 / 48, "states": ["HI"]},
    "pr": {"name": "Puerto Rico", "north": 18.55, "south": 17.85, "west": -67.3, "east": -65.2, "step": 1 / 60, "states": ["PR"]},
}
LAPSE = 6.5  # °C cooler per km up, to carry station temperatures to each cell's height


def region_grid(region, folder, coords):
    """lat, lon, land, elev, hi, lo, precip (12 x lat x lon) for one region."""
    if region == "conus":
        lat, lon, hi = nclimgrid("tmax", folder)
        _, _, lo = nclimgrid("tmin", folder)
        _, _, precip = nclimgrid("prcp", folder)
        land = ~np.isnan(hi).any(axis=0) & ~np.isnan(lo).any(axis=0) & ~np.isnan(precip).any(axis=0)
        return lat, lon, land, elevation(lat, lon, folder, region), hi, lo, precip
    r = REGIONS[region]
    lat = np.arange(r["north"], r["south"] - 1e-9, -r["step"]) - r["step"] / 2
    lon = np.arange(r["west"], r["east"] + 1e-9, r["step"]) + r["step"] / 2
    land = state_mask(lat, lon, r["states"], folder)
    elev = elevation(lat, lon, folder, region)
    LON, LAT = np.meshgrid(lon, lat)
    mid = float(lat.mean())
    cells = xy(LAT[land], LON[land], mid)
    pad = 3
    near = lambda s: r["south"] - pad < s[0] < r["north"] + pad and r["west"] - pad < s[1] < r["east"] + pad

    def to_grid(flat):
        g = np.full((12, *land.shape), np.nan, np.float32)
        g[:, land] = flat.T
        return g

    temps = [t for t in temp_stations(folder, coords) if near(t)]
    pts = xy([t[0] for t in temps], [t[1] for t in temps], mid)
    st_elev = np.array([t[2] for t in temps])[:, None]
    cell_elev = np.maximum(elev[land], 0)[:, None]
    # Carry each station to sea level, blend, then back up to the cell's height.
    hi = blend(pts, np.array([t[3] for t in temps]) + LAPSE * st_elev / 1000, cells, k=6)[0] - LAPSE * cell_elev / 1000
    lo = blend(pts, np.array([t[4] for t in temps]) + LAPSE * st_elev / 1000, cells, k=6)[0] - LAPSE * cell_elev / 1000
    rain = [p for p in precip_stations(folder, coords) if near(p)]
    precip = blend(xy([p[0] for p in rain], [p[1] for p in rain], mid), np.array([p[2] for p in rain]), cells, k=6)[0]
    print(f"{region}: {len(temps)} temperature and {len(rain)} rain stations")
    return lat, lon, land, elev, to_grid(hi), to_grid(lo), to_grid(precip)


def build_region(region, folder, coords, hourly, wet_st, snow_st, air_st):
    lat, lon, land, elev, hi, lo, precip = region_grid(region, folder, coords)
    LON, LAT = np.meshgrid(lon, lat)
    mid = float(lat.mean())
    cells = xy(LAT[land], LON[land], mid)
    print(f"{region}: grid {len(lat)} x {len(lon)}, {land.sum()} land cells")

    def to_grid(flat):  # (n, 12) -> (12, lat, lon)
        g = np.full((12, *land.shape), np.nan, np.float32)
        g[:, land] = flat.T
        return g

    # Hourly normals: dew point (as a gap below the mean temperature), wind, cloud.
    def station_set(key):
        rows = []
        for s, v in hourly.items():
            if s not in coords or key not in v or (key == "dew" and "temp" not in v):
                continue
            vals = [t - d for t, d in zip(v["temp"], v["dew"])] if key == "dew" else v[key]
            rows.append((coords[s][0], coords[s][1], vals))
        rows = [r for r in rows if 17 < r[0] < 72 and -180 < r[1] < -60]
        return xy([r[0] for r in rows], [r[1] for r in rows], mid), np.array([r[2] for r in rows], np.float64)

    pts, vals = station_set("dew")
    gap, _ = blend(pts, vals, cells, k=6)
    dew = (hi + lo) / 2 - to_grid(np.maximum(gap, 0))
    pts, vals = station_set("wind")
    wind = to_grid(blend(pts, vals, cells, k=6)[0]) * WIND_SCALE
    pts, vals = station_set("cloud")
    cloud = to_grid(blend(pts, vals, cells, k=6)[0])

    # Wet days: thousands of rain gauges, so a tighter blend (as build-precip.py).
    wet = to_grid(blend(xy([r[0] for r in wet_st], [r[1] for r in wet_st], mid),
                        np.array([r[2] for r in wet_st]), cells, k=4)[0])

    # Snow: stations near the cell and near its height. Where none is near its height (high peaks),
    # stations at any height still count, but much less.
    snow_elev = np.array([s[2] for s in snow_st], np.float64)
    cell_elev = elev[land].astype(np.float64)
    near_height = lambda idx: np.exp(-((snow_elev[idx] - cell_elev[:, None]) / 250) ** 2) + 0.01
    snow = to_grid(blend(xy([s[0] for s in snow_st], [s[1] for s in snow_st], mid), np.array([s[3] for s in snow_st], np.float64),
                         cells, k=24, max_km=150, extra_weight=near_height)[0])
    snow[:, land & np.isnan(snow[0])] = 0

    # Air quality: 3 nearest EPA stations within 250 km (worker/air.js).
    aqi = to_grid(blend(xy([s[0] for s in air_st], [s[1] for s in air_st], mid),
                        np.array([s[4] for s in air_st], np.float64), cells, k=3, min_km=2, max_km=250)[0])

    feels = apparent(hi, dew, wind)
    uv = uv_month(LAT, elev, cloud)
    sc = score(feels, dew, wet, cloud, wind)

    layers = {"hi": hi, "lo": lo, "feels": feels, "dew": dew, "precip": precip, "snow": snow, "wet": wet,
              "wind": wind, "cloud": cloud, "uv": uv, "aqi": aqi, "score": sc}
    os.makedirs(os.path.join(OUT, region), exist_ok=True)
    for name, grid in layers.items():
        grid = np.where(land, grid, np.nan)
        layers[name] = grid
        img = encode(name, grid).reshape(12 * len(lat), len(lon))
        Image.fromarray(img, "L").save(os.path.join(OUT, region, f"{name}.png"))
    size = sum(os.path.getsize(os.path.join(OUT, region, f"{n}.png")) for n in layers) // 1024
    print(f"{region}: {size} KB")
    np.savez_compressed(os.path.join(folder, f"layers-{region}.npz"), lat=lat, lon=lon, elev=elev, **layers)
    step = float(lat[0] - lat[1])
    return {"name": REGIONS[region]["name"], "rows": len(lat), "cols": len(lon),
            # edges of the grid (cell centres are half a step in)
            "north": round(float(lat[0]) + step / 2, 5), "south": round(float(lat[-1]) - step / 2, 5),
            "west": round(float(lon[0]) - step / 2, 5), "east": round(float(lon[-1]) + step / 2, 5)}


def write_outlines(folder):
    """public/data/map/states.json: state outlines (GeoJSON lines, ~1 km detail) drawn over the colors."""
    import shapefile  # pyshp
    sf = shapefile.Reader(fetch(STATE_SHAPES, folder))
    lines = []
    for shp in sf.shapes():
        parts = list(shp.parts) + [len(shp.points)]
        for a, b in zip(parts[:-1], parts[1:]):
            ring = [[round(x, 3), round(y, 3)] for x, y in shp.points[a:b]]
            ring = [p for k, p in enumerate(ring) if k == 0 or p != ring[k - 1]]
            if len(ring) > 3:
                lines.append(ring)
    geo = {"type": "Feature", "properties": {}, "geometry": {"type": "MultiLineString", "coordinates": lines}}
    with open(os.path.join(OUT, "states.json"), "w") as f:
        json.dump(geo, f, separators=(",", ":"))


def write_zip_points():
    """public/data/map/zips.json: every zip's location, for finding the zip nearest a dropped pin.
    {"zips": "0060100602...", "lat": [...], "lon": [...]}, coordinates in thousandths of a degree."""
    rows = []
    for name in sorted(os.listdir(os.path.join(ROOT, "zips"))):
        with open(os.path.join(ROOT, "zips", name)) as f:
            rows += [(z, v[0], v[1]) for z, v in json.load(f).items()]
    rows.sort()
    out = {"zips": "".join(r[0] for r in rows), "lat": [round(r[1] * 1000) for r in rows],
           "lon": [round(r[2] * 1000) for r in rows]}
    with open(os.path.join(OUT, "zips.json"), "w") as f:
        json.dump(out, f, separators=(",", ":"))
    print(len(rows), "zips")


def main():
    folder = sys.argv[1] if len(sys.argv) > 1 else os.path.join(tempfile.gettempdir(), "weatherhub-map")
    os.makedirs(folder, exist_ok=True)
    os.makedirs(OUT, exist_ok=True)
    coords = station_coords(folder)
    hourly = hourly_monthly(folder)
    wet_st = [r for r in wet_day_stations(folder, coords) if 17 < r[0] < 72 and -180 < r[1] < -60]
    with open(os.path.join(ROOT, "snow.json")) as f:
        snow_st = [s for s in json.load(f) if 17 < s[0] < 72 and -180 < s[1] < -60]
    with open(os.path.join(ROOT, "air.json")) as f:
        air_st = json.load(f)["stations"]

    meta = {
        "source": "NOAA nClimGrid and 1991-2020 US Climate Normals; EPA AirData; Terrarium elevation",
        "years": [FIRST_YEAR, LAST_YEAR],
        "layers": {n: {"min": lo, "step": st, "sqrt": sq, "units": UNITS[n]} for n, (lo, st, sq) in ENCODING.items()},
        "regions": {r: build_region(r, folder, coords, hourly, wet_st, snow_st, air_st) for r in REGIONS},
    }
    with open(os.path.join(OUT, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1, ensure_ascii=False)
    write_outlines(folder)
    write_zip_points()


if __name__ == "__main__":
    main()
