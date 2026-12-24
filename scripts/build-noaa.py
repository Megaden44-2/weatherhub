#!/usr/bin/env python3
"""Build 10 years of daily weather for any US zip code from free, public sources (no Open-Meteo).

Step 1 of the NOAA switch: this script builds the inputs and, for a list of zips, writes a daily
history shaped like Open-Meteo's `daily` object, so scripts/noaa-check.mjs can run the site's own
pipeline (worker/climate.js) on it and compare with what the site shows today.

How a zip's day is made (2016-2025, the same 10 years the site averages now):
  - Day-to-day weather comes from the up to 3 nearest NOAA airport stations (Integrated Surface
    Database, hourly, ~2,500 US stations; median zip ~12 mi away), weighted by 1 / distance².
  - Temperatures are shifted, month by month, so the zip's 2016-2025 averages match NOAA's
    nClimGrid (a 5 km grid built from ~10,000 stations), which knows about hills and coasts.
    Alaska, Hawaii and Puerto Rico (outside nClimGrid) use the standard lapse rate instead.
  - Dew point: the stations', shifted 2 °C per km of height difference (as worker/climate.js).
  - Wind: the stations', times each zip's own factor for that station (scripts/build-wind-local.py,
    lower 48), then times 0.86, which keeps the site's wind at the level it shows today (at 16
    cities airport anemometers averaged 16% above ERA5; Derek chose 12/14 to leave wind as it is).
  - Clouds: airport ceilometers only see below 12,000 ft, so their cloud cover runs ~5-20 points
    low. Clouds come from ERA5 instead (NSF NCAR's copy on AWS, s3://nsf-ncar-era5, Copernicus
    licence: free, commercial use allowed with credit), daily mean for the zip's 0.25° cell
    (the nearest one that is mostly land).
  - Rain: the nearest station that reports hourly rain. The Worker then scales it to the zip's
    NOAA normals and wet-day counts, exactly as it does ERA5's rain today.
  - Snow: rain on days averaging below freezing (linear from -1 to 3 °C), at 7:1 like Open-Meteo,
    which the Worker's existing snow correction scales to the NOAA station normals.
  - Sunshine (for the UV estimate): from cloud cover (Kasten & Czeplak, x0.81 as build-map.py).

Downloads (all public, no keys), cached in the download dir (~6 GB peak, ~1 GB kept):
  s3://noaa-isd-pds/isd-history.csv, s3://noaa-global-hourly-pds/<year>/<station>.csv,
  s3://noaa-nclimgrid-monthly-pds/nclimgrid_{tmax,tmin}.nc, s3://nsf-ncar-era5 (TCC, range reads),
  s3://elevation-tiles-prod (Terrarium, zip elevation).

Usage:
  python3 scripts/build-noaa.py stations DIR     # ISD hourly -> DIR/st/<id>.npz (~40 min)
  python3 scripts/build-noaa.py clouds DIR       # ERA5 cloud -> DIR/era/<yyyymm>.npy (~40 min)
  python3 scripts/build-noaa.py data DIR         # public/data/noaa/ for the Worker (~10 min)
  python3 scripts/build-noaa.py synth DIR OUT ZIP [ZIP...]   # OUT/<zip>.json daily histories

What the Worker reads (worker/noaa.js rebuilds a zip's daily history from these, the same way synth
does here), all in public/data/noaa/:
  st/<station>.bin   little-endian int16: elevation m; 12 monthly tmax and 12 tmin means x10 (°C,
                     2016-2025, from the station's own days); then 6 blocks of one value a day x10:
                     tmax, tmin, apparent max, dew point (°C), wind (km/h, as measured), rain (mm).
                     Missing: -32768.
  cloud/<tile>.bin   uint8 daily cloud % for each 0.25° cell a zip uses, one block per cell (255 missing).
  zips/<abc>.json    {zip: [elevation m, [[station, km x10, wind factor % (added by build-wind-local.py; rerun it after this)], ...], rain station or null, cloud tile,
                     cell's block in it, 24 nClimGrid monthly tmax then tmin means x10 or null]}
Needs numpy, pandas, netCDF4, h5py, fsspec, scipy, pillow.
"""
import calendar
import csv
import datetime
import functools
import glob
import io
import json
import math
import os
import subprocess
import sys
import urllib.request

import numpy as np

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data")
FIRST, LAST = 2016, 2025
START = datetime.date(FIRST, 1, 1)
N_DAYS = (datetime.date(LAST, 12, 31) - START).days + 1
DATES = [START + datetime.timedelta(days=i) for i in range(N_DAYS)]
MONTH = np.array([d.month - 1 for d in DATES])
YEAR = np.array([d.year for d in DATES])
DOY = np.array([d.timetuple().tm_yday for d in DATES])
MONTH_MID = np.array([15.5, 45, 74.5, 105, 135.5, 166, 196.5, 227.5, 258, 288.5, 319, 349.5])

ISD_HISTORY = "https://noaa-isd-pds.s3.amazonaws.com/isd-history.csv"
NCLIMGRID = "https://noaa-nclimgrid-monthly-pds.s3.amazonaws.com/nclimgrid_{}.nc"
TERRAIN = "https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png"
ERA_LSM = ("https://nsf-ncar-era5.s3.amazonaws.com/e5.oper.invariant/197901/"
           "e5.oper.invariant.128_172_lsm.ll025sc.1979010100_1979010100.nc")
# ERA5 cloud box kept: rows 72..292 of the 0.25° grid (72°N to 17°N), cols 720..1180 (180°E to 295°E).
ERA_N, ERA_W, ERA_ROWS, ERA_COLS = 72.0, 180.0, 221, 461

STATION_KM = 150  # stations farther than this aren't used
STATIONS_PER_ZIP = 3
WIND_SCALE = 0.86
SUN_SCALE = 0.81
LAPSE = 0.0065  # °C per m
DEW_LAPSE = 0.002
KM_PER_DEG = 111.2


def fetch(url, path):
    if not os.path.exists(path):
        urllib.request.urlretrieve(url, path)
    return path


# ---------- stations ----------

def station_list(folder):
    """{id: (lat, lon, elev m)} for US ISD stations reporting through 2016-2025."""
    rows = csv.DictReader(open(fetch(ISD_HISTORY, os.path.join(folder, "isd-history.csv"))))
    out = {}
    for r in rows:
        if r["CTRY"] not in ("US", "RQ", "VQ") or not r["LAT"] or not r["LON"]:
            continue
        if r["BEGIN"] > "20170101" or r["END"] < "20250101":
            continue
        try:
            elev = float(r["ELEV(M)"])
        except ValueError:
            elev = None
        out[r["USAF"] + r["WBAN"]] = (float(r["LAT"]), float(r["LON"]), elev)
    return out


def download_stations(folder):
    """Runs scripts/isd-station.py for every station, 10 at a time."""
    os.makedirs(os.path.join(folder, "st"), exist_ok=True)
    stations = station_list(folder)
    jobs = "".join(f"{sid} {lon}\n" for sid, (lat, lon, _) in stations.items())
    helper = os.path.join(os.path.dirname(os.path.abspath(__file__)), "isd-station.py")
    subprocess.run(["xargs", "-P", "10", "-L", "1", "sh", "-c",
                    f'python3 "{helper}" "$0" "$1" "{os.path.join(folder, "st")}"'],
                   input=jobs.encode(), check=True)


def load_stations(folder):
    """{id: (lat, lon, elev, arrays)} for stations with at least 75% of days for temperature,
    dew point and wind. arrays: dict of N_DAYS float32 (°C, km/h, %, mm)."""
    meta = station_list(folder)
    out = {}
    for path in glob.glob(os.path.join(folder, "st", "*.npz")):
        sid = os.path.basename(path)[:-4]
        z = np.load(path)
        if "empty" in z.files or sid not in meta or meta[sid][2] is None:
            continue
        arr = {k: z[k] for k in z.files}
        if any(np.isnan(arr[k]).mean() > 0.25 for k in ("tmax", "tmin", "dew", "wind")):
            continue
        out[sid] = (*meta[sid], arr)
    return out


# ---------- grids ----------

class NClimGrid:
    """Monthly 2016-2025 means of nClimGrid tmax/tmin (°C) on its 1/24° grid."""

    def __init__(self, folder):
        cache = os.path.join(folder, "nclimgrid-2016-2025.npz")
        if not os.path.exists(cache):
            import netCDF4
            means = {}
            for var in ("tmax", "tmin"):
                ds = netCDF4.Dataset(fetch(NCLIMGRID.format(var), os.path.join(folder, f"nclimgrid_{var}.nc")))
                base = datetime.date.fromisoformat(ds["time"].units.split("since ")[1][:10])
                times = [base + datetime.timedelta(days=int(t)) for t in ds["time"][:]]
                first = times.index(datetime.date(FIRST, 1, 1))
                block = np.ma.filled(ds[var][first: first + 12 * (LAST - FIRST + 1)].astype(np.float32), np.nan)
                assert block.shape[0] == 12 * (LAST - FIRST + 1), "nClimGrid doesn't reach the end of the period yet"
                with np.errstate(invalid="ignore"):  # ocean cells
                    means[var] = np.nanmean(block.reshape(LAST - FIRST + 1, 12, *block.shape[1:]), axis=0)
                lat, lon = np.asarray(ds["lat"][:]), np.asarray(ds["lon"][:])
            np.savez(cache, lat=lat, lon=lon, **means)
        z = np.load(cache)
        self.lat, self.lon, self.tmax, self.tmin = z["lat"], z["lon"], z["tmax"], z["tmin"]
        self.land = ~np.isnan(self.tmax[0])

    def at(self, lat, lon):
        """(12 tmax, 12 tmin) at the nearest land cell within ~10 km, else None."""
        if not (self.lat.min() - 0.1 <= lat <= self.lat.max() + 0.1 and self.lon.min() - 0.1 <= lon <= self.lon.max() + 0.1):
            return None
        r = int(np.abs(self.lat - lat).argmin())
        c = int(np.abs(self.lon - lon).argmin())
        best = None
        for rr in range(max(r - 2, 0), min(r + 3, len(self.lat))):
            for cc in range(max(c - 2, 0), min(c + 3, len(self.lon))):
                if self.land[rr, cc]:
                    d = (rr - r) ** 2 + (cc - c) ** 2
                    if best is None or d < best[0]:
                        best = (d, rr, cc)
        if best is None:
            return None
        return self.tmax[:, best[1], best[2]], self.tmin[:, best[1], best[2]]


def download_clouds(folder):
    os.makedirs(os.path.join(folder, "era"), exist_ok=True)
    months = "".join(f"{y}{m:02d}\n" for y in range(FIRST, LAST + 1) for m in range(1, 13))
    helper = os.path.join(os.path.dirname(os.path.abspath(__file__)), "era5-cloud.py")
    subprocess.run(["xargs", "-P", "6", "-I{}", "python3", helper, "{}", os.path.join(folder, "era")],
                   input=months.encode(), check=True)


class Clouds:
    """Daily mean ERA5 total cloud cover (%) by 0.25° cell, 2016-2025."""

    def __init__(self, folder):
        self.months = []
        for y in range(FIRST, LAST + 1):
            for m in range(1, 13):
                path = os.path.join(folder, "era", f"{y}{m:02d}.npy")
                days = calendar.monthrange(y, m)[1]
                if os.path.exists(path):
                    self.months.append(np.load(path, mmap_mode="r"))
                else:  # not downloaded yet: those days get no cloud (and score as missing)
                    print("missing ERA5 clouds for", y, m)
                    self.months.append(np.full((days, ERA_ROWS, ERA_COLS), 255, np.uint8))

        import h5py
        with h5py.File(fetch(ERA_LSM, os.path.join(folder, "era-lsm.nc")), "r") as f:
            self.land = f["LSM"][0, 72:72 + ERA_ROWS, 720:720 + ERA_COLS] >= 0.5

    def cell(self, lat, lon):
        """Of the 4 cells around the point, the nearest that is mostly land (else the nearest), so a
        coastal zip doesn't get the ocean's cloud (San Francisco: 51% next door at sea, 46% on land)."""
        fr, fc = (ERA_N - lat) / 0.25, ((lon + 360) % 360 - ERA_W) / 0.25
        cells = sorted(((fr - r) ** 2 + (fc - c) ** 2, r, c) for r in (math.floor(fr), math.ceil(fr))
                       for c in (math.floor(fc), math.ceil(fc)))
        cells = [(r, c) for _, r, c in cells if 0 <= r < ERA_ROWS and 0 <= c < ERA_COLS]
        if not cells:
            return None
        return next(((r, c) for r, c in cells if self.land[r, c]), cells[0])

    def at(self, lat, lon):
        rc = self.cell(lat, lon)
        if rc is None:
            return np.full(N_DAYS, np.nan, np.float32)
        return self.at_cell(*rc)

    def at_cell(self, r, c):
        out = np.concatenate([m[:, r, c] for m in self.months]).astype(np.float32)
        out[out > 100] = np.nan
        return out


@functools.lru_cache(maxsize=256)
def terrain_tile(folder, z, x, y):
    from PIL import Image
    os.makedirs(os.path.join(folder, "terrain"), exist_ok=True)
    path = fetch(TERRAIN.format(z=z, x=x, y=y), os.path.join(folder, "terrain", f"{z}-{x}-{y}.png"))
    return np.asarray(Image.open(path).convert("RGB"), np.float32)


def elevation(lat, lon, folder, z=10):
    """Ground height in m from Terrarium tiles (~150 m pixels at zoom 10)."""
    from PIL import Image
    n = 2 ** z
    fx = (lon + 180) / 360 * n
    fy = (1 - math.log(math.tan(math.radians(lat)) + 1 / math.cos(math.radians(lat))) / math.pi) / 2 * n
    x, y = int(fx), int(fy)
    img = terrain_tile(folder, z, x, y)
    px, py = min(int((fx - x) * 256), 255), min(int((fy - y) * 256), 255)
    r, g, b = img[py, px]
    return max(-50.0, float(r * 256 + g + b / 256 - 32768))


# ---------- a zip's daily history ----------

def by_day(monthly):
    """12 monthly values -> one per day of the 10 years, interpolated between mid-months."""
    xs = np.concatenate([MONTH_MID - 365, MONTH_MID, MONTH_MID + 365])
    ys = np.tile(np.asarray(monthly, np.float64), 3)
    return np.interp(DOY - 0.5, xs, ys).astype(np.float32)


def monthly_mean(arr):
    return np.array([np.nanmean(arr[MONTH == m]) for m in range(12)])


def vapour(dew):
    return 6.105 * np.exp(17.27 * dew / (237.7 + dew))


def synth(lat, lon, elev, stations, grid, clouds, every, rainy, local_wind=None):
    """Open-Meteo-shaped `daily` for the point, plus which stations made it. every and rainy are
    StationIndex objects for all stations and for those that report rain. local_wind: {station: wind factor in %}."""
    near = every.near(lat, lon, STATIONS_PER_ZIP)
    if not near:
        return None
    target = grid.at(lat, lon) if grid else None
    acc = {k: np.zeros(N_DAYS) for k in ("tmax", "tmin", "app", "dew", "wind")}
    wsum = {k: np.zeros(N_DAYS) for k in acc}
    for km, sid in near:
        slat, slon, selev, arr = stations[sid]
        w = 1 / max(km, 5) ** 2
        if target is not None:
            dhi = by_day(target[0] - monthly_mean(arr["tmax"]))
            dlo = by_day(target[1] - monthly_mean(arr["tmin"]))
        else:
            dhi = dlo = np.full(N_DAYS, (selev - elev) * LAPSE, np.float32)
        dew = arr["dew"] + (selev - elev) * DEW_LAPSE
        vals = {
            "tmax": arr["tmax"] + dhi,
            "tmin": arr["tmin"] + dlo,
            "app": arr["app"] + dhi + 0.33 * (vapour(dew) - vapour(arr["dew"])),
            "dew": dew,
            "wind": arr["wind"] * WIND_SCALE * (local_wind or {}).get(sid, 100) / 100,
        }
        for k, v in vals.items():
            ok = ~np.isnan(v)
            acc[k][ok] += w * v[ok]
            wsum[k][ok] += w
    with np.errstate(invalid="ignore", divide="ignore"):
        out = {k: np.where(wsum[k] > 0, acc[k] / wsum[k], np.nan) for k in acc}
    out["dew"] = np.minimum(out["dew"], out["tmax"])
    # Rain: the nearest station with hourly rain on 70% of days.
    rain_st = rainy.near(lat, lon, 1)
    precip = stations[rain_st[0][1]][3]["pr"].astype(np.float64) if rain_st else np.full(N_DAYS, np.nan)
    cloud = clouds.at(lat, lon)
    tmean = (out["tmax"] + out["tmin"]) / 2
    snow_part = np.clip((3 - tmean) / 4, 0, 1)
    snowfall = precip * snow_part * 0.7  # cm, Open-Meteo's 7:1
    e, es = vapour(out["dew"]), vapour(tmean)
    rh = np.clip(100 * e / es, 0, 100)
    shortwave = sunshine(lat, elev, cloud)

    def col(a, digits=1):
        return [None if (v is None or np.isnan(v)) else round(float(v), digits) for v in a]

    daily = {
        "time": [d.isoformat() for d in DATES],
        "temperature_2m_max": col(out["tmax"]),
        "temperature_2m_min": col(out["tmin"]),
        "apparent_temperature_max": col(out["app"]),
        "precipitation_sum": col(precip),
        "wind_speed_10m_mean": col(out["wind"]),
        "dew_point_2m_mean": col(out["dew"]),
        "relative_humidity_2m_mean": col(rh, 0),
        "cloud_cover_mean": col(cloud, 0),
        "snowfall_sum": col(snowfall, 2),
        "shortwave_radiation_sum": col(shortwave, 2),
    }
    return {"elevation": elev, "daily": daily, "stations": [[sid, round(km)] for km, sid in near],
            "rainStation": rain_st[0][1] if rain_st else None, "grid": target is not None}


def sunshine(lat, elev, cloud):
    """Daily shortwave (MJ/m²): FAO-56 clear-sky amount times the sunshine cloud lets through."""
    doy = DOY.astype(np.float64)
    phi = math.radians(lat)
    dr = 1 + 0.033 * np.cos(2 * math.pi * doy / 365)
    d = 0.409 * np.sin(2 * math.pi * doy / 365 - 1.39)
    ws = np.arccos(np.clip(-math.tan(phi) * np.tan(d), -1, 1))
    ra = 24 * 60 / math.pi * 0.082 * dr * (ws * math.sin(phi) * np.sin(d) + math.cos(phi) * np.cos(d) * np.sin(ws))
    rso = (0.75 + 2e-5 * elev) * ra
    sun = np.clip(SUN_SCALE * (1 - 0.75 * (cloud / 100) ** 3.4), 0.1, 1)
    return rso * sun


class StationIndex:
    """Nearest-station lookups for many points at once."""

    def __init__(self, stations, need=None):
        from scipy.spatial import cKDTree
        self.ids = [sid for sid, v in stations.items() if need is None or need(v[3])]
        pts = np.array([stations[s][:2] for s in self.ids], np.float64)
        self.tree = cKDTree(self._xyz(pts[:, 0], pts[:, 1]))

    @staticmethod
    def _xyz(lat, lon):
        la, lo = np.radians(lat), np.radians(lon)
        return np.column_stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)]) * 6371.0

    def near(self, lat, lon, k):
        """[(km, id)] of the k nearest within STATION_KM, nearest first (great-circle chord km)."""
        d, i = self.tree.query(self._xyz(np.array([lat]), np.array([lon])), k=k)
        d, i = np.atleast_1d(d[0]), np.atleast_1d(i[0])
        return [(float(dd), self.ids[ii]) for dd, ii in zip(d, i) if dd <= STATION_KM]


def write_data(folder):
    """public/data/noaa/ (see the top of this file)."""
    out = os.path.join(ROOT, "noaa")
    for sub in ("st", "cloud", "zips"):
        os.makedirs(os.path.join(out, sub), exist_ok=True)
    stations = load_stations(folder)
    every = StationIndex(stations)
    rainy = StationIndex(stations, need=lambda a: np.isnan(a["pr"]).mean() < 0.3)
    grid, clouds = NClimGrid(folder), Clouds(folder)
    points = zip_points()
    print(len(stations), "stations,", len(points), "zips")
    index, used, cells = {}, set(), {}
    for n, (z, (lat, lon, *_)) in enumerate(sorted(points.items())):
        near = every.near(lat, lon, STATIONS_PER_ZIP)
        if not near:
            continue
        rc = clouds.cell(lat, lon)
        if rc is None:  # outside the cloud data (American Samoa, Guam)
            continue
        rain = rainy.near(lat, lon, 1)
        tile = f"{rc[0] // 4}-{rc[1] // 4}"
        slot = cells.setdefault(tile, {}).setdefault(rc, len(cells[tile]))
        target = grid.at(lat, lon)
        z24 = None if target is None else [int(round(v * 10)) for v in np.concatenate(target)]
        index[z] = [round(elevation(lat, lon, folder)), [[sid, int(round(km * 10))] for km, sid in near],
                    rain[0][1] if rain else None, tile, slot, z24]
        used.update(sid for _, sid in near)
        if rain:
            used.add(rain[0][1])
        if n % 2000 == 0:
            print(n, "zips")
    for sid in sorted(used):
        slat, slon, selev, arr = stations[sid]
        head = [round(selev)] + [int(round(v * 10)) for v in np.concatenate([monthly_mean(arr["tmax"]), monthly_mean(arr["tmin"])])]
        body = np.concatenate([arr[k] for k in ("tmax", "tmin", "app", "dew", "wind", "pr")]).astype(np.float64)
        body = np.where(np.isnan(body), -32768, np.clip(np.round(body * 10), -32767, 32767))
        np.concatenate([np.array(head, np.float64), body]).astype("<i2").tofile(os.path.join(out, "st", f"{sid}.bin"))
    for tile, slots in cells.items():
        blocks = [None] * len(slots)
        for (r, c), k in slots.items():
            v = clouds.at_cell(r, c)
            blocks[k] = np.where(np.isnan(v), 255, v).astype(np.uint8)
        np.concatenate(blocks).tofile(os.path.join(out, "cloud", f"{tile}.bin"))
    shards = {}
    for z, v in index.items():
        shards.setdefault(z[:3], {})[z] = v
    for prefix, shard in shards.items():
        with open(os.path.join(out, "zips", f"{prefix}.json"), "w") as f:
            json.dump(shard, f, separators=(",", ":"))
    with open(os.path.join(out, "meta.json"), "w") as f:
        json.dump({"first": FIRST, "last": LAST, "days": N_DAYS, "stations": len(used),
                   "cloudTiles": len(cells), "zips": len(index), "windScale": WIND_SCALE}, f)
    print(len(index), "zips,", len(used), "stations,", len(cells), "cloud tiles")


def zip_points():
    out = {}
    for path in glob.glob(os.path.join(ROOT, "zips", "*.json")):
        out.update(json.load(open(path)))
    return out


def main():
    cmd, folder = sys.argv[1], sys.argv[2]
    os.makedirs(folder, exist_ok=True)
    if cmd == "stations":
        download_stations(folder)
    elif cmd == "clouds":
        download_clouds(folder)
    elif cmd == "data":
        write_data(folder)
    elif cmd == "synth":
        out_dir, zips = sys.argv[3], sys.argv[4:]
        os.makedirs(out_dir, exist_ok=True)
        points = zip_points()
        stations = load_stations(folder)
        print(len(stations), "stations")
        grid, clouds = NClimGrid(folder), Clouds(folder)
        every = StationIndex(stations)
        rainy = StationIndex(stations, need=lambda a: np.isnan(a["pr"]).mean() < 0.3)
        for z in zips:
            lat, lon = points[z][:2]
            elev = elevation(lat, lon, folder)
            shard = json.load(open(os.path.join(ROOT, "noaa", "zips", f"{z[:3]}.json")))
            local_wind = {s[0]: s[2] for s in shard.get(z, [0, []])[1] if len(s) > 2}
            res = synth(lat, lon, elev, stations, grid, clouds, every, rainy, local_wind)
            if res is None:
                print(z, "no station within", STATION_KM, "km")
                continue
            with open(os.path.join(out_dir, f"{z}.json"), "w") as f:
                json.dump({"zip": z, "lat": lat, "lon": lon, **res}, f, separators=(",", ":"))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
