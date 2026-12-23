#!/usr/bin/env python3
"""build-timezones.py: which time zone each cell of the map is in, for scripts/build-live-day.py ("today" starts
at each place's own midnight). Writes scripts/timezones/<region>.png (8-bit: 0 = water, else 1 + a place in the
names list) and names.json. Run once; again only if the map's regions change or a zone line moves.
Usage: python3 scripts/build-timezones.py   (needs numpy, pillow, tzfpy)"""
import os, json
import numpy as np
from PIL import Image
from tzfpy import get_tz

HERE = os.path.dirname(os.path.abspath(__file__))
MAP = os.path.join(HERE, "..", "public", "data", "map")
OUT = os.path.join(HERE, "timezones")
os.makedirs(OUT, exist_ok=True)
names = []
for region, r in json.load(open(os.path.join(MAP, "meta.json")))["regions"].items():
    land = np.asarray(Image.open(os.path.join(MAP, region, "hi.png")).convert("L"))[: r["rows"]] > 0
    out = np.zeros(land.shape, np.uint8)
    for y, x in zip(*np.nonzero(land)):
        lat = r["north"] - (y + 0.5) * (r["north"] - r["south"]) / r["rows"]
        lon = r["west"] + (x + 0.5) * (r["east"] - r["west"]) / r["cols"]
        tz = get_tz(lon, lat)
        if tz not in names:
            names.append(tz)
        out[y, x] = 1 + names.index(tz)
    Image.fromarray(out).save(os.path.join(OUT, f"{region}.png"), optimize=True)
json.dump(names, open(os.path.join(OUT, "names.json"), "w"))
print(names)
