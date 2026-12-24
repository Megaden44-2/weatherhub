#!/usr/bin/env python3
"""Writes scripts/live-stations.json: where every US airport weather station is, {ICAO: [lat, lon]}, so
scripts/build-live-grid.py can read NOAA's map at the station a zip's "Right now" comes from.

Usage: python3 scripts/build-live-stations.py ISD_HISTORY_CSV GHCNH_STATIONS_CSV
(isd-history.csv, which stops in mid-2025, from https://noaa-isd-pds.s3.amazonaws.com/isd-history.csv, and
ghcnh-station-list.csv from https://noaa-ghcnh-pds.s3.amazonaws.com/hourly/doc/ghcnh-station-list.csv)
"""
import csv, json, os, re, sys

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
US = re.compile(r"^(K[A-Z0-9]{3}|P[AFHOP][A-Z]{2}|TJ[A-Z]{2})$")

at = {}
for r in csv.DictReader(open(sys.argv[2])):
    if US.match(r["ICAO"]) and r["GHCN_ID"][:2] in ("US", "RQ"):
        at[r["ICAO"]] = [round(float(r["LATITUDE"]), 3), round(float(r["LONGITUDE"]), 3)]
for r in sorted(csv.DictReader(open(sys.argv[1])), key=lambda r: r["END"]):  # a station's latest entry wins
    if US.match(r["ICAO"]) and r["CTRY"] in ("US", "RQ") and r["LAT"] and float(r["LAT"]):
        at[r["ICAO"]] = [round(float(r["LAT"]), 3), round(float(r["LON"]), 3)]
for _, _, lat, lon, _, icao in json.load(open(os.path.join(ROOT, "public/data/noaa/stations.json"))).values():
    if icao:
        at[icao] = [lat, lon]
with open(os.path.join(ROOT, "scripts/live-stations.json"), "w") as f:
    json.dump(dict(sorted(at.items())), f, separators=(",", ":"))
print(len(at), "stations")
