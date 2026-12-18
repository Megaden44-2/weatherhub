"""Adds each live-map city's elevation (m, from public/data/noaa/zips, for the UV estimate, as a
zip's live view uses) and its 2 nearest airport weather stations (ICAO ids, like KSEA; the second
is a fallback for when the first isn't reporting) to
public/data/live-cities.json, so the live map can read current conditions for all of them in one
call to aviationweather.gov's METAR API. Row: [zip, city, state, lat, lon, [icao...], elevation].

Usage: python3 scripts/add-metar-stations.py ISD_HISTORY_CSV
(isd-history.csv, which stops in mid-2025, from https://noaa-isd-pds.s3.amazonaws.com/isd-history.csv)
"""
import csv
import json
import math
import re
import sys

MAX_KM = 40
PATH = "public/data/live-cities.json"


_shards = {}


def elevation(zip_):
    shard = zip_[:3]
    if shard not in _shards:
        try:
            _shards[shard] = json.load(open(f"public/data/noaa/zips/{shard}.json"))
        except FileNotFoundError:
            _shards[shard] = {}
    row = _shards[shard].get(zip_)
    return row[0] if row else 0


def main(history):
    stations = []
    with open(history) as f:
        for r in csv.DictReader(f):
            icao = r["ICAO"].strip()
            if not re.fullmatch(r"[KPT][A-Z0-9]{3}", icao) or r["END"] < "20250701":
                continue
            try:
                stations.append((icao, float(r["LAT"]), float(r["LON"])))
            except ValueError:
                continue
    rows = json.load(open(PATH))
    out = []
    for row in rows:
        zip_, city, st, lat, lon = row[:5]
        near = []
        for icao, slat, slon in stations:
            if abs(slat - lat) > 1 or abs(slon - lon) > 1.5:
                continue
            d = 111.2 * math.hypot(slat - lat, (slon - lon) * math.cos(math.radians(lat)))
            if d < MAX_KM and icao not in [i for _, i in near]:
                near.append((d, icao))
        best = [i for _, i in sorted(near)[:2]]
        out.append([zip_, city, st, lat, lon, best, elevation(zip_)])
        if not best:
            print("no station near", city, st)
    with open(PATH, "w") as f:
        f.write("[\n" + ",\n".join(json.dumps(r) for r in out) + "\n]\n")
    print(f"{sum(1 for r in out if r[5])} of {len(out)} cities have a station")


if __name__ == "__main__":
    main(sys.argv[1])
