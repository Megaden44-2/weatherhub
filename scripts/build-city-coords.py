"""Builds public/data/city-coords.json: { zip: [lat, lon] } for every city in public/data/cities.json,
from the zip shards in public/data/zips. The comparison pages use it to pair each city with its
nearest neighbors. Run from the repo root after build-cities.py:

    python3 scripts/build-city-coords.py
"""
import json

cities = json.load(open("public/data/cities.json"))
coords = {}
for zip_, *_ in cities:
    shard = json.load(open(f"public/data/zips/{zip_[:3]}.json"))
    lat, lon = shard[zip_][:2]
    coords[zip_] = [round(lat, 3), round(lon, 3)]
with open("public/data/city-coords.json", "w") as f:
    json.dump(coords, f, separators=(",", ":"))
print(f"{len(coords)} cities")
