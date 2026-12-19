#!/usr/bin/env python3
"""Add the "gust" layer (typical daily peak wind gust, km/h, by month) to the /map grids.

The zip pages take daily peak gusts from the nearest of ~945 NOAA airports that record them
(public/data/noaa/gust/, scripts/build-gust.py, 2016-2025). This averages each station's daily
peaks by month and blends the 4 nearest stations onto the map's existing grids (inverse distance
squared, as scripts/build-map.py blends the wind normals; stations past 250 km count for nothing),
on the same land cells as the wind layer. Writes public/data/map/<region>/gust.png (same 8-bit,
12-months-stacked format as the other layers) and adds "gust" to public/data/map/meta.json.

Run after scripts/build-gust.py. No downloads. Bump DATA_V in public/map.js when the files change.
Needs numpy, scipy, pillow.
"""
import datetime
import json
import math
import os

import numpy as np
from PIL import Image
from scipy.spatial import cKDTree

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data")
MAP = os.path.join(DATA, "map")
KM_PER_DEG = 111.2
MIN, STEP = 0.0, 0.3  # km/h; pixel = 1 + value / STEP (to 76 km/h)
START = datetime.date(2016, 1, 1)
N_DAYS = (datetime.date(2025, 12, 31) - START).days + 1
MONTH = np.array([(START + datetime.timedelta(days=i)).month - 1 for i in range(N_DAYS)])


def station_months():
    index = json.load(open(os.path.join(DATA, "noaa", "gust.json")))
    lat, lon, vals = [], [], []
    for k, sid in enumerate(index["ids"]):
        v = np.fromfile(os.path.join(DATA, "noaa", "gust", f"{sid}.bin"), "<i2").astype(float)
        v[v == -32768] = np.nan
        v /= 10
        months = [np.nanmean(v[MONTH == m]) if np.isfinite(v[MONTH == m]).sum() >= 100 else np.nan for m in range(12)]
        if np.isnan(months).any():
            continue
        lat.append(index["lat"][k])
        lon.append(index["lon"][k])
        vals.append(months)
    return np.array(lat), np.array(lon), np.array(vals)


def main():
    meta = json.load(open(os.path.join(MAP, "meta.json")))
    slat, slon, svals = station_months()
    print(f"{len(slat)} stations")
    for region, r in meta["regions"].items():
        wind = np.array(Image.open(os.path.join(MAP, region, "wind.png")))
        rows, cols = r["rows"], r["cols"]
        land = wind[:rows] > 0
        dy, dx = (r["north"] - r["south"]) / rows, (r["east"] - r["west"]) / cols
        lat = r["north"] - dy * (np.arange(rows) + 0.5)
        lon = r["west"] + dx * (np.arange(cols) + 0.5)
        LON, LAT = np.meshgrid(lon, lat)
        cos = math.cos(math.radians(float(lat.mean())))
        xy = lambda la, lo: np.column_stack([lo * KM_PER_DEG * cos, la * KM_PER_DEG])
        dist, idx = cKDTree(xy(slat, slon)).query(xy(LAT[land], LON[land]), k=4)
        w = 1 / np.maximum(dist, 10) ** 2
        w[dist > 250] = 0
        total = w.sum(axis=1)
        with np.errstate(invalid="ignore"):
            flat = np.einsum("tk,tkm->tm", w, svals[idx]) / total[:, None]
        flat[total == 0] = np.nan
        img = np.zeros((12 * rows, cols), np.uint8)
        for m in range(12):
            g = np.full((rows, cols), np.nan)
            g[land] = flat[:, m]
            code = np.clip(np.round((g - MIN) / STEP) + 1, 1, 255)
            code[np.isnan(g)] = 0
            img[m * rows:(m + 1) * rows] = code.astype(np.uint8)
        Image.fromarray(img, "L").save(os.path.join(MAP, region, "gust.png"))
        print(region, f"{np.isfinite(flat[:, 0]).mean():.1%} of land cells", f"{os.path.getsize(os.path.join(MAP, region, 'gust.png')) // 1024} KB")
    meta["layers"]["gust"] = {"min": MIN, "step": STEP, "sqrt": False, "units": "km/h"}
    with open(os.path.join(MAP, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1, ensure_ascii=False)


if __name__ == "__main__":
    main()
