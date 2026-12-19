#!/usr/bin/env python3
"""Daily peak wind gusts, 2016-2025, for the NOAA airport stations the site already uses.

NOAA's daily records (GHCN-Daily) carry each airport's fastest 5-second wind of the day (WSF5),
which is what a forecast calls the day's peak gust. The hourly station files in public/data/noaa/st
don't have it, so this reads WSF5 from NOAA's GHCN-Daily copy on AWS (s3://noaa-ghcn-pds, parquet
by year and element, ~0.7 MB a year) for every station there with a WBAN number (GHCN id USW000 +
WBAN; RQW000/VQW000 in Puerto Rico and the Virgin Islands, as worker/noaa.js ghcnId), and keeps
stations with a gust on at least 75% of days.

Writes, in public/data/noaa/:
  gust/<station>.bin  little-endian int16, one value a day 2016-01-01 to 2025-12-31: peak gust in
                      km/h x10 (-32768 missing). Gusts are kept as measured (no 0.86 wind scale).
  gust.json           {"ids": [...], "lat": [...], "lon": [...]}: those stations, so the Worker can
                      find a zip's nearest one (worker/noaa.js nearestGust).

Usage: python3 scripts/build-gust.py [download dir]   (~30 MB downloaded, a minute or two)
Needs numpy, pandas, pyarrow.
"""
import csv
import datetime
import json
import os
import re
import sys
import urllib.request

import numpy as np
import pandas as pd

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data", "noaa")
BUCKET = "https://noaa-ghcn-pds.s3.amazonaws.com"
ISD_HISTORY = "https://noaa-isd-pds.s3.amazonaws.com/isd-history.csv"
FIRST, LAST = 2016, 2025
START = datetime.date(FIRST, 1, 1)
N_DAYS = (datetime.date(LAST, 12, 31) - START).days + 1
MISSING = -32768
MIN_COVER = 0.75
VI_WBAN = {"11624", "11640"}
# Mountain-top observatories: their gusts (Mount Washington averages a 68 mph daily peak) say
# nothing about the towns below, which would otherwise take them as their nearest gust station.
EXCLUDE = {"72613014755"}  # Mt. Washington Observatory, NH


def ghcn_id(isd):
    wban = isd[-5:]
    if wban == "99999":
        return None
    country = ("VQ" if wban in VI_WBAN else "RQ") if isd.startswith("785") else "US"
    return f"{country}W000{wban}"


def fetch(url, path):
    if not os.path.exists(path):
        with urllib.request.urlopen(url) as r, open(path + ".part", "wb") as f:
            f.write(r.read())
        os.replace(path + ".part", path)
    return path


def wsf5(year, cache):
    listing = urllib.request.urlopen(f"{BUCKET}/?list-type=2&prefix=parquet/by_year/YEAR={year}/ELEMENT=WSF5/").read().decode()
    keys = re.findall(r"<Key>([^<]+\.parquet)</Key>", listing)
    frames = [pd.read_parquet(fetch(f"{BUCKET}/{k}", os.path.join(cache, f"wsf5-{year}-{n}.parquet"))) for n, k in enumerate(keys)]
    return pd.concat(frames) if frames else pd.DataFrame(columns=["ID", "DATE", "DATA_VALUE", "Q_FLAG"])


def main():
    cache = sys.argv[1] if len(sys.argv) > 1 else "/tmp/gust-download"
    os.makedirs(cache, exist_ok=True)
    stations = sorted(f[:-4] for f in os.listdir(os.path.join(ROOT, "st")) if f.endswith(".bin"))
    by_ghcn = {ghcn_id(s): s for s in stations if ghcn_id(s)}
    coords = {}
    with open(fetch(ISD_HISTORY, os.path.join(cache, "isd-history.csv"))) as f:
        for r in csv.DictReader(f):
            if r["LAT"] and r["LON"]:
                coords[r["USAF"] + r["WBAN"]] = (float(r["LAT"]), float(r["LON"]))

    df = pd.concat(wsf5(y, cache) for y in range(FIRST, LAST + 1))
    df = df[df["ID"].isin(by_ghcn) & df["Q_FLAG"].isna()]
    dates = pd.to_datetime(df["DATE"].astype(str), format="%Y%m%d")
    df = df.assign(day=(dates - pd.Timestamp(START)).dt.days)
    df = df[(df["day"] >= 0) & (df["day"] < N_DAYS)]

    out_dir = os.path.join(ROOT, "gust")
    os.makedirs(out_dir, exist_ok=True)
    for old in os.listdir(out_dir):
        os.remove(os.path.join(out_dir, old))
    kept = []
    for gid, g in df.groupby("ID"):
        isd = by_ghcn[gid]
        if len(g) < MIN_COVER * N_DAYS or isd not in coords or isd in EXCLUDE:
            continue
        arr = np.full(N_DAYS, MISSING, np.int16)
        # tenths of m/s -> km/h x10
        arr[g["day"].values] = np.round(g["DATA_VALUE"].values.astype(float) * 3.6).astype(np.int16)
        arr.astype("<i2").tofile(os.path.join(out_dir, f"{isd}.bin"))
        kept.append(isd)
    with open(os.path.join(ROOT, "gust.json"), "w") as f:
        json.dump({"first": FIRST, "last": LAST, "ids": kept,
                   "lat": [round(coords[i][0], 4) for i in kept], "lon": [round(coords[i][1], 4) for i in kept]},
                  f, separators=(",", ":"))
    print(f"{len(kept)} of {len(stations)} stations have daily peak gusts")


if __name__ == "__main__":
    main()
