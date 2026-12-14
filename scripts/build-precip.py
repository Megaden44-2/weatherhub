#!/usr/bin/env python3
"""Build the precipitation normals in public/data/precip/, used to correct ERA5's rain.

ERA5 averages rain over a ~25 km grid cell, so near mountains and water it can be far off
(Port Ludlow, WA: ERA5 says ~58 in a year, nearby gauges ~30 in). NOAA's gauge-based data is
much closer to what people measure, so the Worker scales ERA5's daily rain and snow, month by
month, until each month's average matches these numbers.

ERA5 also drizzles: it has far too many days with a little rain (Seattle: ~150 days a year of
1 mm or more, against ~115 at the airport). So each zip also gets the number of wet days (1 mm /
0.04 in or more) a month at nearby gauges, and the Worker raises its wet-day cutoff until ERA5's
count matches.

Sources (NOAA, public domain):
  - nClimGrid monthly (5 km grid from ~10,000 rain gauges, lower 48 states), averaged over
    1991-2020, the period of NOAA's official climate normals, so totals match what NOAA and
    local weather sites quote. s3://noaa-nclimgrid-monthly-pds/nclimgrid_prcp.nc (~1.8 GB).
  - 1991-2020 US Climate Normals, monthly precipitation by station, for Alaska, Hawaii and
    Puerto Rico (outside nClimGrid): the nearest station within 30 km. And the average number of
    days with at least 0.01 in and 0.10 in, per station: the 0.04 in (1 mm) count is interpolated
    between them (log scale), then averaged over the 3 nearest stations within 50 km (else the
    nearest within 100 km), weighted by 1 / distance squared.
    s3://noaa-normals-pds/normals-monthly/1991-2020/archive/ and s3://noaa-ghcn-pds/ghcnd-stations.txt

Snow: ERA5 snow reads ~30% low in snowy cities and can't see lake effect or mountains, so
public/data/snow.json lists every NOAA station with 1991-2020 monthly snowfall normals, as
[lat, lon, elevation m, [12 monthly cm]]. The Worker picks the stations near a zip and close to
its elevation (it learns the zip's elevation at runtime).

Output: one JSON file per 3-digit zip prefix, e.g. public/data/precip/983.json:
  {"98365": [[106, 72, ...12 monthly averages in mm], [14.2, 10.5, ...12 monthly wet days]], ...}
The wet days are null where no gauge is within 100 km, and zips with no rain data nearby are
left out; the Worker keeps ERA5's own numbers for what's missing.

Usage:  python3 scripts/build-precip.py [download-dir]
Needs numpy and netCDF4 (pip install numpy netCDF4). Only needs re-running for new zip codes
or when NOAA publishes the 1991-2020 normals' successor (2001-2030, due 2031).
"""
import csv
import datetime
import glob
import json
import math
import os
import sys
import tarfile
import tempfile
import urllib.request

import netCDF4
import numpy as np

FIRST_YEAR, LAST_YEAR = 1991, 2020  # NOAA's current official normals period
NCLIMGRID_URL = "https://noaa-nclimgrid-monthly-pds.s3.amazonaws.com/nclimgrid_prcp.nc"
NORMALS_URL = ("https://noaa-normals-pds.s3.amazonaws.com/normals-monthly/1991-2020/archive/"
               "us-climate-normals_1991-2020_v1.0.1_monthly_precipitation_by-variable_c20230404.tar.gz")
STATIONS_URL = "https://noaa-ghcn-pds.s3.amazonaws.com/ghcnd-stations.txt"
STATION_KM = 30
WET_KM, WET_FAR_KM, WET_STATIONS = 50, 100, 3
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data")


def fetch(url, folder):
    path = os.path.join(folder, url.rsplit("/", 1)[1])
    if not os.path.exists(path):
        print("downloading", url)
        urllib.request.urlretrieve(url, path)
    return path


def load_zips():
    zips = {}
    for path in glob.glob(os.path.join(ROOT, "zips", "*.json")):
        with open(path) as f:
            for zip_code, (lat, lon, *_rest) in json.load(f).items():
                zips[zip_code] = (lat, lon)
    return zips


def nclimgrid_means(path, first_year=FIRST_YEAR, last_year=LAST_YEAR):
    """12 x lat x lon array of average monthly totals (mm) over first_year..last_year."""
    ds = netCDF4.Dataset(path)
    units = ds["time"].units  # "days since 1800-01-01 00:00:00"
    base = datetime.date.fromisoformat(units.split("since ")[1][:10])
    times = [base + datetime.timedelta(days=int(t)) for t in ds["time"][:]]
    first = times.index(datetime.date(first_year, 1, 1))
    end = times.index(datetime.date(last_year, 12, 1)) + 1
    print(f"nClimGrid {times[first]} to {times[end - 1]}")
    data = np.ma.filled(ds["prcp"][first:end].astype(np.float32), np.nan)  # (120, lat, lon), NaN off land
    means = data.reshape(last_year - first_year + 1, 12, *data.shape[1:]).mean(axis=0)
    return np.asarray(ds["lat"][:]), np.asarray(ds["lon"][:]), means


def grid_value(lats, lons, means, lat, lon):
    """Monthly means at the nearest grid point with data, searching up to ~10 km out (coasts)."""
    if not (lats.min() - 0.05 <= lat <= lats.max() + 0.05 and lons.min() - 0.05 <= lon <= lons.max() + 0.05):
        return None
    i0 = int(np.abs(lats - lat).argmin())
    j0 = int(np.abs(lons - lon).argmin())
    best = None
    for r in range(3):
        for i in range(max(0, i0 - r), min(len(lats), i0 + r + 1)):
            for j in range(max(0, j0 - r), min(len(lons), j0 + r + 1)):
                v = means[:, i, j]
                if np.isnan(v).any():
                    continue
                d = (lats[i] - lat) ** 2 + ((lons[j] - lon) * math.cos(math.radians(lat))) ** 2
                if best is None or d < best[0]:
                    best = (d, v)
        if best:
            return best[1]
    return None


def station_normals(folder):
    """[(lat, lon, [12 monthly mm])] for stations with all 12 months."""
    tar = fetch(NORMALS_URL, folder)
    csv_path = os.path.join(folder, "mly-prcp-normal-metric-30yr.csv")
    if not os.path.exists(csv_path):
        with tarfile.open(tar) as t:
            member = next(m for m in t.getmembers() if m.name.endswith("mly-prcp-normal-metric-30yr.csv"))
            with open(csv_path, "wb") as out:
                out.write(t.extractfile(member).read())
    coords = {}
    with open(fetch(STATIONS_URL, folder)) as f:
        for line in f:
            coords[line[:11]] = (float(line[12:20]), float(line[21:30]))
    months = {}
    with open(csv_path, newline="") as f:
        for row in csv.DictReader(f):
            v = row["MLY-PRCP-NORMAL"].strip()
            if not v or float(v) < 0:
                continue
            months.setdefault(row["GHCN_ID"], {})[int(row["month"])] = float(v)
    return [(*coords[s], [m[k] for k in range(1, 13)]) for s, m in months.items() if len(m) == 12 and s in coords]


def wet_day_stations(folder):
    """[(lat, lon, [12 monthly counts of days with 1 mm / 0.04 in or more])]."""
    csv_path = os.path.join(folder, "mly-prcp-avgnds-custom-30yr.csv")
    if not os.path.exists(csv_path):
        with tarfile.open(fetch(NORMALS_URL, folder)) as t:
            member = next(m for m in t.getmembers() if m.name.endswith("mly-prcp-avgnds-custom-30yr.csv"))
            with open(csv_path, "wb") as out:
                out.write(t.extractfile(member).read())
    coords = {}
    with open(fetch(STATIONS_URL, folder)) as f:
        for line in f:
            coords[line[:11]] = (float(line[12:20]), float(line[21:30]))
    months = {}
    with open(csv_path, newline="") as f:
        for row in csv.DictReader(f):
            try:
                n01 = float(row["MLY-PRCP-AVGNDS-GE001HI"])
                n10 = float(row["MLY-PRCP-AVGNDS-GE010HI"])
            except ValueError:
                continue
            if n01 < 0 or n10 < 0:
                continue
            # 0.04 in sits 60% of the way from 0.01 to 0.10 in on a log scale.
            n04 = math.exp(0.4 * math.log(n01) + 0.6 * math.log(n10)) if n01 > 0 and n10 > 0 else n10
            months.setdefault(row["GHCN_ID"], {})[int(row["month"])] = n04
    return [(*coords[s], [m[k] for k in range(1, 13)]) for s, m in months.items() if len(m) == 12 and s in coords]


def wet_days(stations, lat, lon):
    near = []
    for slat, slon, vals in stations:
        if abs(slat - lat) > 1:
            continue
        km = 111.2 * math.hypot(slat - lat, (slon - lon) * math.cos(math.radians(lat)))
        if km <= WET_FAR_KM:
            near.append((km, vals))
    near.sort(key=lambda x: x[0])
    if not near:
        return None
    close = [n for n in near[:WET_STATIONS] if n[0] <= WET_KM] or near[:1]
    weights = [1 / max(km, 1) ** 2 for km, _ in close]
    return [round(sum(w * vals[m] for w, (_, vals) in zip(weights, close)) / sum(weights), 1) for m in range(12)]


def snow_stations(folder):
    """[[lat, lon, elevation m, [12 monthly snowfall normals, cm]]] for stations with all 12."""
    csv_path = os.path.join(folder, "mly-snow-normal-metric-30yr.csv")
    if not os.path.exists(csv_path):
        with tarfile.open(fetch(NORMALS_URL, folder)) as t:
            member = next(m for m in t.getmembers() if m.name.endswith("mly-snow-normal-metric-30yr.csv"))
            with open(csv_path, "wb") as out:
                out.write(t.extractfile(member).read())
    info = {}
    with open(fetch(STATIONS_URL, folder)) as f:
        for line in f:
            info[line[:11]] = (float(line[12:20]), float(line[21:30]), float(line[31:37]))
    months = {}
    with open(csv_path, newline="") as f:
        for row in csv.DictReader(f):
            v = row["MLY-SNOW-NORMAL"].strip()
            try:
                mm = float(v)
            except ValueError:
                continue
            if mm >= 0:
                months.setdefault(row["GHCN_ID"], {})[int(row["month"])] = mm / 10  # mm -> cm
    out = []
    for s, m in sorted(months.items()):
        if len(m) == 12 and s in info and info[s][2] > -999:
            lat, lon, elev = info[s]
            out.append([round(lat, 3), round(lon, 3), round(elev), [round(m[k], 1) for k in range(1, 13)]])
    return out


def nearest_station(stations, lat, lon):
    best = None
    for slat, slon, vals in stations:
        if abs(slat - lat) > 0.5:
            continue
        km = 111.2 * math.hypot(slat - lat, (slon - lon) * math.cos(math.radians(lat)))
        if km <= STATION_KM and (best is None or km < best[0]):
            best = (km, vals)
    return best[1] if best else None


def compact(values):
    return [round(float(v)) if v >= 10 else round(float(v), 1) for v in values]


def main():
    folder = sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp()
    lats, lons, means = nclimgrid_means(fetch(NCLIMGRID_URL, folder))
    stations = station_normals(folder)
    wet_stations = wet_day_stations(folder)
    out, grid, station, missing, no_wet = {}, 0, 0, 0, 0
    for zip_code, (lat, lon) in sorted(load_zips().items()):
        vals = grid_value(lats, lons, means, lat, lon)
        if vals is not None:
            grid += 1
        else:
            vals = nearest_station(stations, lat, lon)
            if vals is None:
                missing += 1
                continue
            station += 1
        wet = wet_days(wet_stations, lat, lon)
        no_wet += wet is None
        out.setdefault(zip_code[:3], {})[zip_code] = [compact(vals), wet]
    folder_out = os.path.join(ROOT, "precip")
    os.makedirs(folder_out, exist_ok=True)
    for old in glob.glob(os.path.join(folder_out, "*.json")):
        os.remove(old)
    for prefix, rows in out.items():
        with open(os.path.join(folder_out, f"{prefix}.json"), "w") as f:
            json.dump(rows, f, separators=(",", ":"))
    snow = snow_stations(folder)
    with open(os.path.join(ROOT, "snow.json"), "w") as f:
        json.dump(snow, f, separators=(",", ":"))
    print(f"{len(snow)} snow stations")
    print(f"{grid} zips from nClimGrid, {station} from stations, {missing} left on ERA5; {no_wet} without wet days")


if __name__ == "__main__":
    main()
