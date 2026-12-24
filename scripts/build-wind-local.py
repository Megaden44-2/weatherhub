#!/usr/bin/env python3
"""Local wind: turns the wind at a zip's airports into the wind where its people live.

An airport's wind isn't its neighbours' wind: a valley, a ridge, a forest or a shore a few miles away can
be much calmer or windier. NOAA's HRRR model (3 km squares, knows hills, coasts, forests and cities) says
how the average wind differs between the two spots, and the airport says how the real wind compares with
the model there. Part of that second gap is the airfield itself (open runways beside a built-up city), so
only 0.7 of it (as a power) is carried over to the zip:
    zip's wind = HRRR at the zip x (station's average / HRRR at the station) ** 0.7
Every day's station wind is multiplied by the one factor that gets its 10-year average there, so days are
still the airport's. LEVEL is set so the average over all zips stays where the flat x0.86 for every place
had it (worker/noaa.js WIND_SCALE still applies): this moves wind between places, not the national level.

HRRR at a zip is averaged over where its people live (Census tracts), not taken at its middle, which can be
an empty windy pass or ridge (Palm Springs, Aspen). Land squares only.

Does it help? scripts/check-accuracy.py hides each airport and predicts it from its neighbours: the
average miss falls from 1.27 to 1.04 mph (-18%), most of all in the mountains and far from an airport. EPA's 748 wind
monitors, which play no part in this, agree (-9%). Powers from 0.5 to 0.8 do about as well, and one factor
for the year does as well as one per month.

HRRR averages: 6-hour forecasts (so a station's own reading has little pull on its square), 4 times a day
on every 5th day of 2021-2025, alternating 00/06/12/18 and 03/09/15/21 UTC. Lower 48 only: Alaska, Hawaii
and Puerto Rico keep the station wind x0.86.

Writes, in place:
  public/data/noaa/zips/<abc>.json   each station entry becomes [station, km x10, wind factor in %]
  public/data/map/conus/wind.png     the map's wind layer, by the same recipe as the zip pages
Rerun after `build-noaa.py data` (which writes the entries without the factor) or `build-map.py`. Then bump
DATA_VERSION, and refresh the scores: map-rescore, zip-scores + year-percentiles, city-scores.

Usage: python3 scripts/build-wind-local.py DIR     (~7 GB read, ~50 MB kept in DIR, ~3 min)
Needs numpy, scipy, pillow, eccodes.
"""
import csv
import datetime
import glob
import json
import os
import sys
import time
import urllib.request
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor

import numpy as np
from PIL import Image
from scipy.spatial import cKDTree

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data")
HRRR = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.{:%Y%m%d}/conus/hrrr.t{:02d}z.wrfsfcf06.grib2"
FIRST, LAST, EVERY = datetime.date(2021, 1, 3), datetime.date(2025, 12, 31), 5
WORKERS = 4
GAP_POWER = 0.7
GAP_LOW, GAP_HIGH = 0.5, 1.5  # a summit or a sheltered field beyond these says little about its neighbours
CENSUS = "https://www2.census.gov/geo/docs/"
ZIP_TRACTS = CENSUS + "maps-data/data/rel2020/zcta520/tab20_zcta520_tract20_natl.txt"
TRACT_PEOPLE = CENSUS + "reference/cenpop2020/tract/CenPop2020_Mean_TR.txt"
WIND_SCALE = 0.86  # as worker/noaa.js
STATION_KM, STATIONS_PER_ZIP, MIN_KM = 150, 3, 5  # as build-noaa.py and worker/noaa.js
N_DAYS = 3653
MONTH = np.array([(datetime.date(2016, 1, 1) + datetime.timedelta(days=i)).month - 1 for i in range(N_DAYS)])


# ---------- HRRR ----------

def get(url, span=None):
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"Range": f"bytes={span}"} if span else {})
            return urllib.request.urlopen(req, timeout=120).read()
        except Exception:
            time.sleep(1 + attempt)
    return None


def messages(url, keys):
    """The GRIB messages whose index lines contain each key, or None if the file or one of them is missing."""
    index = get(url + ".idx")
    if not index:
        return None
    lines = index.decode().strip().split("\n")
    start = [int(line.split(":")[1]) for line in lines]
    out = []
    for key in keys:
        n = next((k for k, line in enumerate(lines) if key in line), None)
        data = None if n is None else get(url, f"{start[n]}-{start[n + 1] - 1 if n + 1 < len(start) else ''}")
        if not data:
            return None
        out.append(data)
    return out


def decode(data, *arrays):
    import eccodes
    msg = eccodes.codes_new_from_message(data)
    out = [eccodes.codes_get_values(msg).astype(np.float32), *(eccodes.codes_get_array(msg, a) for a in arrays)]
    eccodes.codes_release(msg)
    return out if arrays else out[0]


def sum_wind(jobs):
    """(sum of wind speed in m/s per month, files per month) over [(date, hour)]."""
    total, count = None, np.zeros(12, int)
    read = lambda job: (job, messages(HRRR.format(*job), [":UGRD:10 m above ground:", ":VGRD:10 m above ground:"]))
    with ThreadPoolExecutor(4) as pool:
        for a in range(0, len(jobs), 8):
            for (day, hour), got in pool.map(read, jobs[a:a + 8]):
                if not got:
                    continue
                speed = np.hypot(decode(got[0]), decode(got[1]))
                if total is None:
                    total = np.zeros((12, len(speed)), np.float32)
                m = (datetime.datetime(day.year, day.month, day.day, hour) + datetime.timedelta(hours=6)).month - 1
                total[m] += speed
                count[m] += 1
    return total, count


def hrrr(folder):
    """(lat, lon, average wind in m/s) of HRRR's land squares."""
    cache = os.path.join(folder, "hrrr-wind.npz")
    if not os.path.exists(cache):
        jobs = []
        for k in range((LAST - FIRST).days // EVERY + 1):
            day = FIRST + datetime.timedelta(days=k * EVERY)
            jobs += [(day, h) for h in ((0, 6, 12, 18) if k % 2 == 0 else (3, 9, 15, 21))]
        with ProcessPoolExecutor(WORKERS) as pool:
            parts = list(pool.map(sum_wind, [jobs[k::WORKERS] for k in range(WORKERS)]))
        count = sum(n for _, n in parts)
        print("HRRR files per month:", count.tolist())
        assert count.min() > 100, "too many HRRR files missing"
        mean = (sum(t for t, _ in parts if t is not None) / count[:, None]).mean(0)
        land, lat, lon = decode(messages(HRRR.format(datetime.date(2023, 6, 15), 0), [":LAND:surface:"])[0], "latitudes", "longitudes")
        land = land > 0.5
        np.savez(cache, lat=lat[land], lon=(lon[land] + 180) % 360 - 180, wind=mean[land])
    z = np.load(cache)
    return z["lat"], z["lon"], z["wind"]


# ---------- factors ----------

def xyz(lat, lon):
    la, lo = np.radians(lat), np.radians(lon)
    return np.column_stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)]) * 6371.0


class LocalWind:
    """HRRR's average wind (km/h) at points: the nearest land square, NaN 10 km or more from one."""

    def __init__(self, folder):
        lat, lon, wind = hrrr(folder)
        self.tree, self.wind = cKDTree(xyz(lat, lon)), wind * 3.6

    def at(self, lat, lon):
        d, i = self.tree.query(xyz(np.asarray(lat, float), np.asarray(lon, float)))
        return np.where(d < 10, self.wind[i], np.nan)


def factor(model_here, model_station, station_mean):
    """What a station's daily wind is multiplied by to stand for a place (before LEVEL and WIND_SCALE)."""
    gap = np.clip(station_mean / model_station, GAP_LOW, GAP_HIGH)
    return model_here * gap ** GAP_POWER / station_mean


def station_winds(ids):
    """(stations, 12) average measured wind by month, km/h, 2016-2025."""
    out = np.empty((len(ids), 12))
    for k, s in enumerate(ids):
        v = np.fromfile(os.path.join(ROOT, "noaa", "st", f"{s}.bin"), "<i2")[25 + 4 * N_DAYS: 25 + 5 * N_DAYS].astype(float)
        v[v == -32768] = np.nan
        out[k] = [np.nanmean(v[MONTH == m]) / 10 for m in range(12)]
    return out


def wind_of_people(local, folder):
    """{zip: HRRR's average wind over its residents}. A tract's people count toward a zip by the share of
    the tract's land inside it."""
    def rows(url, sep):
        path = os.path.join(folder, os.path.basename(url))
        if not os.path.exists(path):
            urllib.request.urlretrieve(url, path)
        return csv.DictReader(open(path, encoding="utf-8-sig"), delimiter=sep)
    tracts = {r["STATEFP"] + r["COUNTYFP"] + r["TRACTCE"]: r for r in rows(TRACT_PEOPLE, ",")}
    wind = dict(zip(tracts, local.at([r["LATITUDE"] for r in tracts.values()], [r["LONGITUDE"] for r in tracts.values()])))
    sums = {}
    for r in rows(ZIP_TRACTS, "|"):
        tract, z = r["GEOID_TRACT_20"], r["GEOID_ZCTA5_20"]
        if not z or tract not in tracts or np.isnan(wind[tract]):
            continue
        people = float(tracts[tract]["POPULATION"]) * float(r["AREALAND_PART"]) / max(float(r["AREALAND_TRACT_20"]), 1)
        s = sums.setdefault(z, [0.0, 0.0])
        s[0] += people * wind[tract]
        s[1] += people
    return {z: a / n for z, (a, n) in sums.items() if n > 0}


def main():
    folder = sys.argv[1]
    os.makedirs(folder, exist_ok=True)
    local = LocalWind(folder)
    names = json.load(open(os.path.join(ROOT, "noaa", "stations.json")))
    ids = sorted(names)
    slat, slon = np.array([names[s][2] for s in ids]), np.array([names[s][3] for s in ids])
    monthly = station_winds(ids)
    model, mean = local.at(slat, slon), monthly.mean(1)
    row = {s: k for k, s in enumerate(ids)}
    people = wind_of_people(local, folder)

    shards, found = {}, []  # found: (zip's info, its factors, weights, stations' average wind)
    for path in sorted(glob.glob(os.path.join(ROOT, "noaa", "zips", "*.json"))):
        shard = shards[path] = json.load(open(path))
        points = json.load(open(os.path.join(ROOT, "zips", os.path.basename(path))))
        middle = local.at([points[z][0] for z in shard], [points[z][1] for z in shard])
        for (z, info), g in zip(shard.items(), middle):
            info[1] = [s[:2] for s in info[1]]
            k = [row[s[0]] for s in info[1]]
            f = factor(people.get(z, g), model[k], mean[k])
            if not np.isnan(f).any():  # all or none, so a zip's stations are never on different footings
                w = np.array([1 / max(s[1] / 10, MIN_KM) ** 2 for s in info[1]])
                found.append((info, f, w / w.sum(), mean[k]))
    before = np.array([(w * m).sum() for _, _, w, m in found])
    after = np.array([(w * m * f).sum() for _, f, w, m in found])
    level = before.mean() / after.mean()
    for info, f, _, _ in found:
        info[1] = [[*s, int(round(100 * level * v))] for s, v in zip(info[1], f)]
    for path, shard in shards.items():
        with open(path, "w") as out:
            json.dump(shard, out, separators=(",", ":"))
    change = level * after / before
    print(f"{len(found)} zips, level {level:.3f}; wind against the flat cut, 1st, 5th, 50th, 95th, 99th percentile:",
          np.percentile(change, [1, 5, 50, 95, 99]).round(2).tolist())

    write_map(local, slat, slon, monthly, model, level)


def write_map(local, slat, slon, monthly, model, level):
    """The lower 48's wind layer, each square made the way worker/noaa.js makes a zip's wind."""
    use = ~np.isnan(model)
    monthly, model, tree = monthly[use], model[use], cKDTree(xyz(slat[use], slon[use]))

    meta = json.load(open(os.path.join(ROOT, "map", "meta.json")))
    r, layer = meta["regions"]["conus"], meta["layers"]["wind"]
    path = os.path.join(ROOT, "map", "conus", "wind.png")
    old = np.asarray(Image.open(path)).reshape(12, r["rows"], r["cols"])
    land = old[0] > 0
    lat = r["north"] - (np.arange(r["rows"]) + 0.5) * (r["north"] - r["south"]) / r["rows"]
    lon = r["west"] + (np.arange(r["cols"]) + 0.5) * (r["east"] - r["west"]) / r["cols"]
    LAT, LON = np.meshgrid(lat, lon, indexing="ij")
    d, i = tree.query(xyz(LAT[land], LON[land]), k=STATIONS_PER_ZIP)
    w = np.where(d <= STATION_KM, 1 / np.maximum(d, MIN_KM) ** 2, 0)
    here = local.at(LAT[land], LON[land])
    f = level * factor(here[:, None], model[i], monthly.mean(1)[i])
    f = np.where(np.isnan(f), 1, f)
    with np.errstate(invalid="ignore"):
        new = np.einsum("ck,ckm->cm", w * f, monthly[i]) / w.sum(1)[:, None] * WIND_SCALE
    code = np.clip(np.round((new.T - layer["min"]) / layer["step"]) + 1, 1, 255)
    code = np.where(np.isnan(new.T), old[:, land], code)  # farther than 150 km from any station
    out = np.zeros_like(old)
    out[:, land] = code
    Image.fromarray(out.astype(np.uint8).reshape(12 * r["rows"], r["cols"]), "L").save(path)
    was = (old[:, land].astype(float) - 1) * layer["step"]
    print("map wind, km/h: was", was.mean().round(1), "now", np.nanmean(new).round(1), "mean change", np.nanmean(abs(new.T - was)).round(1))


if __name__ == "__main__":
    main()
