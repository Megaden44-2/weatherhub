#!/usr/bin/env python3
"""build-map-elevation.py: the average height of the land in every square of the map's grids, for the zoomed-in map
(public/map-detail.js), which carries each square's values to the hills and valleys inside it.

Writes public/data/map/<region>/elev.png: 8-bit gray, height = gray * 20 m, on the region's grid from meta.json
(lower 48 and Alaska at twice its detail, as the live grids). Heights are Terrarium elevation tiles on AWS
(s3 elevation-tiles-prod, open data), sea level or below counted as 0. Only needs re-running if the grids'
edges or sizes change.

Usage: python3 scripts/build-map-elevation.py [download-dir]   (needs numpy and pillow)"""
import concurrent.futures as cf, json, math, os, sys, tempfile, urllib.request
import numpy as np
from PIL import Image

MAP = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data", "map")
TILE = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{}/{}/{}.png"
FINER = {"conus": 2, "ak": 2}
ZOOM = {"conus": 7, "ak": 6, "hi": 9, "pr": 9}
SAMPLES = 4  # per square, each way
STEP = 20  # m


def tile(folder, z, x, y):
    path = os.path.join(folder, f"{z}-{x}-{y}.png")
    if not os.path.exists(path):
        urllib.request.urlretrieve(TILE.format(z, x, y), path + ".part")
        os.replace(path + ".part", path)
    rgb = np.asarray(Image.open(path).convert("RGB"), np.float32)
    return rgb[:, :, 0] * 256 + rgb[:, :, 1] + rgb[:, :, 2] / 256 - 32768


def main():
    folder = sys.argv[1] if len(sys.argv) > 1 else os.path.join(tempfile.gettempdir(), "weatherhub-elevation")
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(MAP, "meta.json")) as f:
        regions = json.load(f)["regions"]
    for name, r in regions.items():
        rows, cols = r["rows"] * FINER.get(name, 1), r["cols"] * FINER.get(name, 1)
        lat = r["north"] - (np.arange(rows * SAMPLES) + 0.5) * (r["north"] - r["south"]) / (rows * SAMPLES)
        lon = r["west"] + (np.arange(cols * SAMPLES) + 0.5) * (r["east"] - r["west"]) / (cols * SAMPLES)
        z = ZOOM[name]
        px = ((lon + 180) / 360 * 2 ** z * 256).astype(int)
        py = ((1 - np.arcsinh(np.tan(np.radians(lat))) / math.pi) / 2 * 2 ** z * 256).astype(int)
        xs, ys = range(px[0] // 256, px[-1] // 256 + 1), range(py[0] // 256, py[-1] // 256 + 1)
        with cf.ThreadPoolExecutor(16) as pool:
            mosaic = np.block([list(row) for row in [pool.map(lambda x, y=y: tile(folder, z, x, y), xs) for y in ys]])
        high = np.maximum(mosaic[np.ix_(py - ys[0] * 256, px - xs[0] * 256)], 0)
        mean = high.reshape(rows, SAMPLES, cols, SAMPLES).mean(axis=(1, 3))
        out = os.path.join(MAP, name, "elev.png")
        Image.fromarray(np.clip(np.round(mean / STEP), 0, 255).astype(np.uint8)).save(out, optimize=True)
        print(name, rows, cols, f"up to {mean.max():.0f} m, {os.path.getsize(out) // 1024} KB")


if __name__ == "__main__":
    main()
