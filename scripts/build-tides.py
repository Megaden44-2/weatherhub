#!/usr/bin/env python3
"""NOAA tide stations near where people live, for the tides on the Live and Forecast views (worker/tides.js).

Writes public/data/tides.json: {station id: [name, lat, lon, 1 if NOAA has its detailed curve else 0]} for every station
that is the nearest one to some zip and within 10 miles of it (NEAR_KM, the same as worker/tides.js). Each station is
asked for a day's tides first, and one that has none is left out, so the next nearest takes its place. Takes about 2 minutes.

Usage: python3 scripts/build-tides.py
"""
import glob
import json
import math
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data")
STATIONS = "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions"
API = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?"
NEAR_KM = 16.1
KEEP = {"USCG", "ICWW", "NAS", "NOAA", "USS", "RR", "SW", "NW", "NE", "SE", "II", "III", "USGS", "AIWW", "RT", "NWR"}


def fetch(url):
    for attempt in range(4):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code == 400:  # how it answers for a station without this product
                return {}
        except (OSError, ValueError):
            pass
        time.sleep(2 ** attempt)
    raise SystemExit(f"No answer: {url}")


def tides(station, interval):
    return fetch(API + urllib.parse.urlencode({
        "product": "predictions", "datum": "MLLW", "time_zone": "lst_ldt", "units": "metric", "format": "json",
        "interval": interval, "station": station, "begin_date": time.strftime("%Y%m%d"), "range": 72})).get("predictions") or []


def tidy(name):
    """ "SEATTLE (Madison St.), Elliott Bay" -> "Seattle (Madison St.), Elliott Bay" """
    name = re.sub(r"[A-Z]{2,}(?:'[A-Z]+)?", lambda m: m[0] if m[0] in KEEP else m[0].capitalize(), name)
    return re.sub(r"\s+", " ", name).strip(" ,")


def km(a, b):
    p = math.pi / 180
    h = math.sin((b[0] - a[0]) * p / 2) ** 2 + math.cos(a[0] * p) * math.cos(b[0] * p) * math.sin((b[1] - a[1]) * p / 2) ** 2
    return 12742 * math.asin(math.sqrt(h))


def main():
    stations = {s["id"]: (s["lat"], s["lng"], s["name"]) for s in fetch(STATIONS)["stations"]}
    zips = {}
    for f in glob.glob(os.path.join(DATA, "zips", "*.json")):
        with open(f) as fh:
            zips.update(json.load(fh))
    near = {}  # zip -> its stations, nearest first
    for z, v in zips.items():
        wide = 0.15 / max(0.2, math.cos(math.radians(v[0]))) + 0.05
        found = sorted((d, i) for i, s in stations.items() if abs(s[0] - v[0]) < 0.2 and abs(s[1] - v[1]) < wide
                       for d in [km(v, s)] if d <= NEAR_KM)
        if found:
            near[z] = [i for _, i in found]
    works = {}
    with ThreadPoolExecutor(6) as pool:
        while True:
            pick = {next((i for i in ids if works.get(i) is not False), None) for ids in near.values()} - {None}
            ask = sorted(pick - works.keys())
            if not ask:
                break
            works.update(zip(ask, pool.map(lambda i: len(tides(i, "hilo")) >= 3, ask)))
            print(f"asked {len(ask)}, {sum(not works[i] for i in ask)} have no tides", flush=True)
        ids = sorted(pick)
        curve = dict(zip(ids, pool.map(lambda i: len(tides(i, "30")) > 100, ids)))
    out = {i: [tidy(stations[i][2]), round(stations[i][0], 4), round(stations[i][1], 4), int(curve[i])] for i in ids}
    with open(os.path.join(DATA, "tides.json"), "w") as f:
        f.write("{\n" + ",\n".join(f"{json.dumps(i)}:{json.dumps(v, separators=(',', ':'))}" for i, v in out.items()) + "\n}\n")
    print(f"{len(out)} stations ({sum(curve.values())} with a curve) for {sum(any(works.get(i) for i in v) for v in near.values())} zips")


if __name__ == "__main__":
    main()
