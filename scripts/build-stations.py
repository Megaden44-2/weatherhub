#!/usr/bin/env python3
"""Names and locations of the airport stations behind each zip's typical year, for the "Where these
numbers come from" section (worker/sources.js).

Writes public/data/noaa/stations.json: {station: [name, state, lat, lon, elevation m, ICAO id]} for every
station in public/data/noaa/st and gust.json. Locations are from NOAA's station history, elevation from the station's
own file (what worker/noaa.js corrects from). NOAA's names are cut to 30 capital letters ("HGRTWN RGNL-R.HNSON
FLD AP"), so the name is the airport's in OurAirports (public domain) when one with the same code is within 5 km,
or any open airport within 2 km; else NOAA's, tidied.

Also writes snow-stations.json, [[lat, lon, elevation m], ...]: public/data/snow.json without its monthly numbers,
quicker for the Worker to read. Run this again after snow.json changes.

Usage: python3 scripts/build-stations.py [download dir]
"""
import csv
import json
import math
import os
import re
import struct
import sys
import urllib.request

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data", "noaa")
ISD_HISTORY = "https://noaa-isd-pds.s3.amazonaws.com/isd-history.csv"
AIRPORTS = "https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/airports.csv"
WORDS = {"ARPT": "Airport", "AIRPT": "Airport", "AP": "Airport", "APT": "Airport", "MUNI": "Municipal", "INTL": "International",
         "RGNL": "Regional", "RGL": "Regional", "FLD": "Field", "FD": "Field", "CO": "County", "CO.": "County", "CTY": "County",
         "MEM": "Memorial", "MEMO": "Memorial", "NATL": "National", "AFB": "Air Force Base", "AAF": "Army Airfield",
         "NAS": "Naval Air Station", "MCAS": "Marine Corps Air Station", "LRRS": "Radar Site", 
         "OF": "of", "AT": "at", "THE": "the", "SW": "SW", "USA": "USA", "U.S.": "U.S.", "L.A.": "L.A."}


def fetch(url, path):
    if not os.path.exists(path):
        urllib.request.urlretrieve(url, path)
    return path


def km(a, b):
    return 111.2 * math.hypot(a[0] - b[0], (a[1] - b[1]) * math.cos(math.radians(a[0])))


def tidy(name):
    name = re.sub(r"[\s-]*AWOS-3.*", "", name).replace("STAMPASS PASS FLTWO", "STAMPEDE PASS").replace("MTN AS", "MOUNTAIN")
    words = [WORDS.get(w, w.capitalize()) for w in re.split(r"([\s/()-]+)", name)]
    return re.sub(r"\b(Mc)([a-z])", lambda m: m[1] + m[2].upper(), "".join(words)).strip()


def main():
    cache = sys.argv[1] if len(sys.argv) > 1 else "/tmp/stations-download"
    os.makedirs(cache, exist_ok=True)
    with open(fetch(ISD_HISTORY, os.path.join(cache, "isd-history.csv"))) as f:
        isd = {r["USAF"] + r["WBAN"]: r for r in csv.DictReader(f)}
    by_code, airports = {}, []
    with open(fetch(AIRPORTS, os.path.join(cache, "airports.csv")), encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if r["iso_country"] not in ("US", "PR", "VI"):
                continue
            a = (r["name"], float(r["latitude_deg"]), float(r["longitude_deg"]))
            if r["type"] in ("small_airport", "medium_airport", "large_airport"):
                airports.append(a)
            for code in {r["ident"], r["gps_code"], r["local_code"], r["icao_code"] if "icao_code" in r else ""} - {""}:
                by_code.setdefault(code, []).append(a)

    ids = {f[:-4] for f in os.listdir(os.path.join(ROOT, "st"))}
    with open(os.path.join(ROOT, "gust.json")) as f:
        ids |= set(json.load(f)["ids"])
    out, own = {}, []
    for sid in sorted(ids):
        r = isd[sid]
        at = (float(r["LAT"]), float(r["LON"]))
        code = r["ICAO"].strip()
        found = [a for c in (code, code[1:]) if c for a in by_code.get(c, []) if km(at, a[1:]) <= 5]
        if not found:
            found = [a for a in airports if abs(a[1] - at[0]) < 0.03 and km(at, a[1:]) <= 2]
        name = min(found, key=lambda a: km(at, a[1:]))[0] if found else tidy(r["STATION NAME"])
        if not found:
            own.append(name)
        with open(os.path.join(ROOT, "st", f"{sid}.bin"), "rb") as f:
            elevation = struct.unpack("<h", f.read(2))[0]
        out[sid] = [re.sub(r"\s+", " ", name).strip(), r["STATE"], round(at[0], 4), round(at[1], 4), elevation, code]
    with open(os.path.join(ROOT, "stations.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, separators=(",", ":"), ensure_ascii=False)
    with open(os.path.join(ROOT, "..", "snow.json")) as f:
        snow = [s[:3] for s in json.load(f)]
    with open(os.path.join(ROOT, "snow-stations.json"), "w") as f:
        json.dump(snow, f, separators=(",", ":"))
    print(len(out), "stations;", len(own), "with NOAA's own name:", own)


if __name__ == "__main__":
    main()
