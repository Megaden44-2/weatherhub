#!/usr/bin/env python3
"""How far off is a typical year? Hides each place that has real measurements, works out its numbers the way
a zip page would without it, and compares. Nothing here feeds the site.

  Highs, lows, dew point, wind, score   each lower-48 airport, from its 3 nearest neighbours
  Wind, again                           EPA's own wind monitors, which the site doesn't use at all
  Gusts, snow                           each gust station and snow station, from its neighbours
  Rain                                  NOAA's rain map against CoCoRaHS volunteers' gauges, 2016-2025

What this can't tell: temperatures and rain are matched to NOAA's climate map (nClimGrid), which was itself
made with many of these stations, so those two look a little better than they are at a place with no station.
Highs and lows here are the hottest and coldest hourly readings, which miss the true peaks by a little. The
score test gives both sides the same clouds and monthly rain, so it shows the error from the rest. EPA's
monitors often sit lower and in more sheltered spots than airports, so they read about a fifth less than
the site's level.

Usage: python3 scripts/check-accuracy.py DIR     DIR as build-wind-local.py (run that first)
~5 GB of downloads the first time, then under a minute. Needs numpy, scipy, pandas, pyarrow, netCDF4, eccodes.
"""
import importlib
import io
import json
import os
import re
import sys
import urllib.parse
import warnings
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pandas as pd
from scipy.spatial import cKDTree

from map_score import day_score

wl = importlib.import_module("build-wind-local")
bn = importlib.import_module("build-noaa")
ROOT, N_DAYS, MONTH, xyz = wl.ROOT, wl.N_DAYS, wl.MONTH, wl.xyz
MPH = 1 / 1.609344
AQS = "https://aqs.epa.gov/aqsweb/airdata/daily_WIND_{}.zip"
GHCN = "https://noaa-ghcn-pds.s3.amazonaws.com/"
YEARS = range(2016, 2026)
warnings.simplefilter("ignore", RuntimeWarning)  # all-missing months


def report(name, miss, unit):
    e = np.asarray(miss, float)
    a = np.abs(e[~np.isnan(e)])
    print(f"{name:34s} {len(a):5d} places   typical miss {np.median(a):6.2f} {unit:5s} average {a.mean():6.2f}   "
          f"9 in 10 within {np.percentile(a, 90):6.2f}   lean {np.nanmean(e):+6.2f}")


def by_month(v):
    return np.array([np.nanmean(v[MONTH == m]) for m in range(12)])


def neighbours(tree, points, hide_self, k=wl.STATIONS_PER_ZIP):
    """(km, index), each (points, k). hide_self: leave out the point itself."""
    d, i = tree.query(points, k=k + 1)
    if not hide_self:
        return d[:, :k], i[:, :k]
    keep = i != np.arange(len(points))[:, None]
    keep[keep.all(1), -1] = False
    return d[keep].reshape(-1, k), i[keep].reshape(-1, k)


def weigh(d):
    w = np.where(d <= wl.STATION_KM, 1 / np.maximum(d, wl.MIN_KM) ** 2, 0)
    return w / w.sum(1, keepdims=True)


def blend(values, w):
    ok = ~np.isnan(values)
    return np.where(ok, values, 0).T @ w / np.where(ok.T @ w > 0, ok.T @ w, np.nan)


# ---------- airports ----------

def airports(folder):
    names = json.load(open(os.path.join(ROOT, "noaa", "stations.json")))
    local = wl.LocalWind(folder)
    ids = sorted(names)
    at = np.array([names[s][2:4] for s in ids], float)
    model = local.at(at[:, 0], at[:, 1])
    ids, at, model = [s for s, m in zip(ids, model) if m == m], at[model == model], model[model == model]
    days = np.empty((len(ids), 6, N_DAYS), np.float32)
    height = np.empty(len(ids))
    for k, s in enumerate(ids):
        v = np.fromfile(os.path.join(ROOT, "noaa", "st", f"{s}.bin"), "<i2")
        height[k] = v[0]
        days[k] = np.where(v[25:] == -32768, np.nan, v[25:] / 10).reshape(6, N_DAYS)
    points = xyz(at[:, 0], at[:, 1])
    tree = cKDTree(points)
    mean = np.array([by_month(d[4]).mean() for d in days])
    d, i = neighbours(tree, points, True)
    w = weigh(d)
    flat = (w * mean[i]).sum(1)
    f = wl.factor(model[:, None], model[i], mean[i])
    fitted = (w * mean[i] * f).sum(1)
    level = np.nanmedian(mean / fitted)  # airport against airport: no cut for built-up places
    print("Airports, hidden one at a time")
    report("wind, flat cut", (flat - mean) * MPH, "mph")
    report("wind, local", (level * fitted - mean) * MPH, "mph")

    grid = bn.NClimGrid(folder)
    zips = [(z, v[:2]) for z, v in bn.zip_points().items()]
    ztree = cKDTree(xyz(*np.array([p for _, p in zips]).T))
    monthly = np.array([[by_month(v[k]) for k in (0, 1)] for v in days])
    out = {k: [] for k in ("high", "low", "dew", "flat", "local", "great_flat", "great_local")}
    for a in range(len(ids)):
        target = grid.at(*at[a])
        if target is None:
            continue
        n = i[a][w[a] > 0]
        wa = w[a][w[a] > 0]
        real = days[a]
        hi = blend(np.array([days[b, 0] + bn.by_day(target[0] - monthly[b, 0]) for b in n]), wa)
        lo = blend(np.array([days[b, 1] + bn.by_day(target[1] - monthly[b, 1]) for b in n]), wa)
        dew = np.minimum(blend(np.array([days[b, 3] + (height[b] - height[a]) * bn.DEW_LAPSE for b in n]), wa), hi)
        for key, guess, truth in (("high", hi, real[0]), ("low", lo, real[1]), ("dew", dew, real[3])):
            out[key].append(np.nanmean(guess - truth) * 1.8)
        # The score, with the same clouds and monthly rain on both sides.
        rainy = [b for b in n if np.isnan(days[b, 5]).mean() < 0.3]
        z = zips[ztree.query(points[a])[1]][0]
        info = json.load(open(os.path.join(ROOT, "noaa", "zips", f"{z[:3]}.json"))).get(z)
        if not rainy or not info or np.isnan(real[5]).mean() >= 0.3:
            continue
        cloud = np.fromfile(os.path.join(ROOT, "noaa", "cloud", f"{info[3]}.bin"), "u1", N_DAYS, offset=info[4] * N_DAYS).astype(float)
        cloud[cloud == 255] = np.nan
        rain = days[rainy[0], 5].copy()
        for m, (own, other) in enumerate(zip(by_month(real[5]), by_month(rain))):
            rain[MONTH == m] *= min(5, own / other) if other > 0 else 1
        score = lambda h, l, dw, r, wind: day_score(h * 1.8 + 32, l * 1.8 + 32, dw * 1.8 + 32, np.where(np.isnan(r), np.nan, (r >= 1) * 100.0), r, cloud, wind * bn.WIND_SCALE * MPH)
        truth = score(real[0], real[1], real[3], real[5], real[4])
        for key, by in (("flat", np.ones(len(n))), ("local", level * f[a][w[a] > 0])):
            guess = score(hi, lo, dew, rain, blend(days[n, 4] * by[:, None], wa))
            both = ~np.isnan(truth + guess)
            out[key].append((guess - truth)[both].mean())
            out["great_" + key].append(((guess[both] >= 79.5).mean() - (truth[both] >= 79.5).mean()) * 365)
    report("average high", out["high"], "°F")
    report("average low", out["low"], "°F")
    report("dew point", out["dew"], "°F")
    for key in ("flat", "local"):
        report(f"year's score, wind {key}", out[key], "pts")
        report(f"great days a year, wind {key}", out["great_" + key], "days")
    return local, tree, model, mean


# ---------- EPA wind monitors ----------

def epa_winds(folder):
    """(lat, lon, average wind in km/h) of EPA monitors with 3 or more years of days."""
    cache = os.path.join(folder, "epa-wind.npz")
    if not os.path.exists(cache):
        def year(y):
            d = pd.read_csv(io.BytesIO(wl.get(AQS.format(y))), compression="zip", dtype={"State Code": str}, low_memory=False)
            return d[d["Parameter Code"].isin([61101, 61103]) & (d["Observation Count"] >= 18) & (d["Units of Measure"] == "Knots")]
        with ThreadPoolExecutor(4) as pool:
            d = pd.concat(pool.map(year, YEARS))
        site = ["State Code", "County Code", "Site Num"]
        day = d.groupby([*site, "Date Local"]).agg(lat=("Latitude", "last"), lon=("Longitude", "last"), wind=("Arithmetic Mean", "mean")).reset_index()
        day["month"] = day["Date Local"].str.slice(5, 7)
        days = day.groupby(site).size()
        month = day.groupby([*site, "month"]).wind.mean().unstack()
        where = day.groupby(site)[["lat", "lon"]].last()
        ok = (days >= 990) & month.notna().all(axis=1) & (month.mean(axis=1) * 1.852 > 2)
        np.savez(cache, lat=where.lat[ok], lon=where.lon[ok], wind=month[ok].mean(axis=1) * 1.852)
    z = np.load(cache)
    return z["lat"], z["lon"], z["wind"]


def epa(folder, local, tree, model, mean):
    lat, lon, wind = epa_winds(folder)
    here = local.at(lat, lon)
    use = here == here
    lat, lon, wind, here = lat[use], lon[use], wind[use], here[use]
    d, i = neighbours(tree, xyz(lat, lon), False)
    w = weigh(d)
    flat = (w * mean[i]).sum(1)
    fitted = (w * mean[i] * wl.factor(here[:, None], model[i], mean[i])).sum(1)
    level = flat.mean() / fitted.mean()  # as build-wind-local.py: the same overall wind as the flat cut
    print("\nEPA wind monitors")
    report("wind, flat cut", (flat * bn.WIND_SCALE - wind) * MPH, "mph")
    report("wind, local", (level * fitted * bn.WIND_SCALE - wind) * MPH, "mph")
    for name, v in (("flat", flat), ("local", fitted)):
        report(f"  {name}, at the monitors' own level", (v * np.median(wind / v) - wind) * MPH, "mph")


# ---------- gusts, snow, rain ----------

def gusts():
    g = json.load(open(os.path.join(ROOT, "noaa", "gust.json")))
    lat, lon = np.array(g["lat"]), np.array(g["lon"])
    v = np.array([np.fromfile(os.path.join(ROOT, "noaa", "gust", f"{s}.bin"), "<i2") for s in g["ids"]]).astype(np.float32)
    v[v == -32768] = np.nan
    v *= MPH / 10
    pts = xyz(lat, lon)
    d, i = neighbours(cKDTree(pts), pts, True, 1)
    use = (d[:, 0] <= 150) & (lat > 24.4) & (lat < 49.5) & (lon > -125)
    mean, gusty = np.nanmean(v, 1), np.nansum(v >= 40, 1) / (~np.isnan(v)).sum(1) * 365.25
    print("\nGust stations, hidden one at a time")
    report("typical peak gust", (mean[i[:, 0]] - mean)[use], "mph")
    report("gusty days a year", (gusty[i[:, 0]] - gusty)[use], "days")


def snow():
    rows = [r for r in json.load(open(os.path.join(ROOT, "snow.json"))) if 24.4 < r[0] < 49.5 and -125 < r[1] < -66]
    lat, lon, height = (np.array([r[k] for r in rows], float) for k in range(3))
    year = np.array([sum(r[3]) for r in rows]) / 2.54
    pts = xyz(lat, lon)
    miss = []
    for a, near in enumerate(cKDTree(pts).query_ball_point(pts, 50)):  # worker/climate.js snowStations
        near = sorted((np.linalg.norm(pts[b] - pts[a]), b) for b in near if b != a and abs(height[b] - height[a]) <= 200)[:3]
        if near and year[a] >= 10:
            miss.append(np.average([year[b] for _, b in near], weights=[1 / max(d, 1) ** 2 for d, _ in near]) - year[a])
    print("\nSnow stations with 10 inches a year or more, hidden one at a time")
    report("snow a year", miss, "in")


def rain(folder):
    cache = os.path.join(folder, "cocorahs.pkl")
    if not os.path.exists(cache):
        def files(y):
            q = urllib.parse.quote(f"parquet/by_year/YEAR={y}/ELEMENT=PRCP/", safe="/")
            return [(y, k) for k in re.findall("<Key>([^<]*)", wl.get(f"{GHCN}?list-type=2&prefix={q}").decode())]

        def one(job):
            y, key = job
            d = pd.read_parquet(io.BytesIO(wl.get(GHCN + urllib.parse.quote(key))), columns=["ID", "DATE", "DATA_VALUE", "Q_FLAG"])
            d = d[d.ID.str.startswith("US1") & (d.Q_FLAG.isna() | (d.Q_FLAG == ""))]
            d = d.assign(year=y, month=d.DATE.astype(str).str.slice(4, 6), mm=d.DATA_VALUE.astype(float) / 10)
            return d.groupby(["ID", "year", "month"]).mm.agg(["sum", "count"]).reset_index()
        with ThreadPoolExecutor(8) as pool:
            jobs = [j for js in pool.map(files, YEARS) for j in js]
            pd.concat(pool.map(one, jobs)).groupby(["ID", "year", "month"]).sum().reset_index().to_pickle(cache)
    d = pd.read_pickle(cache)
    year = d[d["count"] >= 27].groupby(["ID", "year"]).agg(mm=("sum", "sum"), months=("month", "size")).query("months == 12").reset_index()
    gauge = year.groupby("ID").mm.agg(["mean", "size"]).query("size >= 8")["mean"]
    where = {line[:11]: (float(line[12:20]), float(line[21:30]))
             for line in wl.get(GHCN + "ghcnd-stations.txt").decode().splitlines() if line.startswith("US1")}
    cache = os.path.join(folder, "nclimgrid-rain-2016-2025.npz")
    if not os.path.exists(cache):
        import datetime
        import netCDF4
        ds = netCDF4.Dataset(bn.fetch(bn.NCLIMGRID.format("prcp"), os.path.join(folder, "nclimgrid_prcp.nc")))
        base = datetime.date.fromisoformat(ds["time"].units.split("since ")[1][:10])
        first = [base + datetime.timedelta(days=int(t)) for t in ds["time"][:]].index(datetime.date(YEARS[0], 1, 1))
        np.savez(cache, lat=np.asarray(ds["lat"][:]), lon=np.asarray(ds["lon"][:]),
                 year=np.ma.filled(ds["prcp"][first: first + 120].astype(np.float32), np.nan).sum(0) / 10)
    z = np.load(cache)
    miss = []
    for s, mm in gauge.items():
        lat, lon = where.get(s, (0, 0))
        if z["lat"].min() < lat < z["lat"].max() and z["lon"].min() < lon < z["lon"].max():
            miss.append(100 * (z["year"][np.abs(z["lat"] - lat).argmin(), np.abs(z["lon"] - lon).argmin()] / mm - 1))
    print("\nVolunteer rain gauges with 8 or more full years")
    report("rain a year", miss, "%")


if __name__ == "__main__":
    folder = sys.argv[1]
    epa(folder, *airports(folder))
    gusts()
    snow()
    rain(folder)
