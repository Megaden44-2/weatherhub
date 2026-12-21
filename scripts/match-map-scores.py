#!/usr/bin/env python3
"""Matches the map's nice weather score to the zip pages (run after build-map.py or build-noaa.py).

The map's layers come from 1991-2020 NOAA normals on an 8 km grid (build-map.py), while a zip page
scores 10 years of daily weather at the zip's nearest stations (worker/noaa.js, worker/climate.js)
and averages the daily scores. The two agree on the big picture but drift apart by a few points in
most places and by up to ~20 in some (marine layers, mountain valleys, Hawaii's wet and dry sides).

This runs the zip pages' own pipeline for every zip (scripts/zip-scores.mjs), then:
  - public/data/map/<region>/score.png: each month is shifted by the gap between the zips' scores
    and the grid's, blended from the nearest zips (so the map keeps its terrain detail but lands on
    the zip pages' numbers where people live; far from any zip the shift fades out).
  - public/data/map/zips.json gets "score": each zip's year-round score exactly as its page shows
    it (null where there's no data), so a dropped pin shows the same number as the page it opens.

Usage:  python3 scripts/match-map-scores.py [scores.jsonl]      Needs node, numpy, scipy and pillow.
scores.jsonl is saved output of zip-scores.mjs, to skip its ~5 minutes.
"""
import json
import os
import subprocess
import sys

import numpy as np
from PIL import Image
from scipy.spatial import cKDTree

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "public", "data", "map")
K = 12           # zips blended per grid cell
NEAR_KM = 4      # distances closer than this count as this close (a zip's own cell)
FADE_KM = 60     # beyond roughly this far from any zip the shift fades toward zero
MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]


def zip_scores():
    """{zip: (lat, lon, page score, [12 monthly scores])} from the zip pages' own pipeline."""
    out = {}
    if len(sys.argv) > 1:
        lines = open(sys.argv[1]).read().splitlines()
    else:
        lines = subprocess.run(["node", os.path.join(HERE, "zip-scores.mjs")], capture_output=True, text=True, check=True).stdout.splitlines()
    for line in lines:
        z, lat, lon, year, months, _ = json.loads(line)
        out[z] = (lat, lon, year, months)
    return out


def xyz(lat, lon):
    """Points on a sphere of the Earth's radius, in km, so straight-line distances are close to real ones."""
    la, lo = np.radians(lat), np.radians(lon)
    return 6371 * np.stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)], axis=-1)


def main():
    meta = json.load(open(os.path.join(OUT, "meta.json")))
    lo_v, step = meta["layers"]["score"]["min"], meta["layers"]["score"]["step"]
    scores = zip_scores()
    print(len(scores), "zips scored", file=sys.stderr)
    zs = list(scores.values())
    zlat = np.array([v[0] for v in zs])
    zlon = np.array([v[1] for v in zs])
    zmon = np.array([v[3] for v in zs], np.float64)  # (n, 12)

    for region, r in meta["regions"].items():
        path = os.path.join(OUT, region, "score.png")
        code = np.asarray(Image.open(path)).reshape(12, r["rows"], r["cols"]).astype(np.int32)
        land = code[0] > 0
        grid = lo_v + (code - 1) * step
        dlat = (r["north"] - r["south"]) / r["rows"]
        dlon = (r["east"] - r["west"]) / r["cols"]
        lat = r["north"] - (np.arange(r["rows"]) + 0.5) * dlat
        lon = r["west"] + (np.arange(r["cols"]) + 0.5) * dlon
        # Zips in (or just around) this region, and the grid's value at each one's cell.
        i = np.floor((r["north"] - zlat) / dlat).astype(int)
        j = np.floor((zlon - r["west"]) / dlon).astype(int)
        inside = (i >= 0) & (i < r["rows"]) & (j >= 0) & (j < r["cols"])
        ok = np.zeros(len(zs), bool)
        ok[inside] = land[i[inside], j[inside]]
        if not ok.any():
            continue
        gap = zmon[ok] - grid[:, i[ok], j[ok]].T  # (n, 12): zip page minus map
        tree = cKDTree(xyz(zlat[ok], zlon[ok]))
        LAT, LON = np.meshgrid(lat, lon, indexing="ij")
        cells = xyz(LAT[land], LON[land])
        k = min(K, ok.sum())
        d, idx = tree.query(cells, k=k)
        d, idx = d.reshape(len(cells), k), idx.reshape(len(cells), k)
        w = 1 / (np.maximum(d, NEAR_KM) ** 2)
        shift = (w[:, :, None] * gap[idx]).sum(1) / (w.sum(1) + 1 / FADE_KM ** 2)[:, None]  # (cells, 12)
        fixed = grid.copy()
        fixed[:, land] = np.clip(grid[:, land] + shift.T, 0, 100)
        new = np.where(land, np.clip(np.round((fixed - lo_v) / step) + 1, 1, 255), 0).astype(np.uint8)
        Image.fromarray(new.reshape(12 * r["rows"], r["cols"]), "L").save(path)
        # How well the year-round map now lands on the zips' pages (at each zip's own cell).
        after = lo_v + (new.astype(np.int32) - 1) * step
        yr = lambda g: (g[:, i[ok], j[ok]] * np.array(MONTH_DAYS)[:, None]).sum(0) / 365
        page = np.array([v[2] for v in zs])[ok]
        print(f"{region}: {ok.sum()} zips; year-round gap to the zip pages, mean abs "
              f"{np.abs(yr(grid) - page).mean():.1f} -> {np.abs(yr(after) - page).mean():.1f}, "
              f"worst {np.abs(yr(grid) - page).max():.0f} -> {np.abs(yr(after) - page).max():.0f}", file=sys.stderr)

    zpath = os.path.join(OUT, "zips.json")
    zj = json.load(open(zpath))
    codes = [zj["zips"][n:n + 5] for n in range(0, len(zj["zips"]), 5)]
    zj["score"] = [scores[z][2] if z in scores else None for z in codes]
    with open(zpath, "w") as f:
        json.dump(zj, f, separators=(",", ":"))


if __name__ == "__main__":
    main()
