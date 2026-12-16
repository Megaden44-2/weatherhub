#!/usr/bin/env python3
"""Rebuilds the map's score layer (public/data/map/<region>/score.png) from the map's own stored
layers (feels, lo, dew, wet, cloud, wind) with the current formula (map_score.py, which mirrors
public/score.js). Use it after a score formula change instead of rebuilding the whole map
from NOAA's source files, then run match-map-scores.py to land it on the zip pages' numbers.

Usage:  python3 scripts/rescore-map.py && python3 scripts/match-map-scores.py
"""
import json
import os

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "public", "data", "map")
from map_score import score

SCORE_MIN, SCORE_STEP = 0, 0.4  # build-map.py ENCODING["score"]


def main():
    meta = json.load(open(os.path.join(OUT, "meta.json")))
    for region, r in meta["regions"].items():
        def read(name):
            lay = meta["layers"][name]
            code = np.asarray(Image.open(os.path.join(OUT, region, f"{name}.png"))).reshape(12, r["rows"], r["cols"])
            v = lay["min"] + (code.astype(np.float64) - 1) * lay["step"]
            v = v ** 2 if lay["sqrt"] else v
            return np.where(code > 0, v, np.nan)
        feels, lo, dew, wet, cloud, wind = (read(n) for n in ["feels", "lo", "dew", "wet", "cloud", "wind"])
        sc = score(feels, lo, dew, wet, cloud, wind)
        code = np.clip(np.round((sc - SCORE_MIN) / SCORE_STEP) + 1, 1, 255)
        code[np.isnan(sc)] = 0
        img = code.astype(np.uint8).reshape(12 * r["rows"], r["cols"])
        Image.fromarray(img, "L").save(os.path.join(OUT, region, "score.png"))
        print(region, "rescored")


if __name__ == "__main__":
    main()
