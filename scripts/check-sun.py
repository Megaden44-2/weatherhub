#!/usr/bin/env python3
"""Checks the site's clouds and UV against NOAA's ground stations that measure sky cover and UV (SURFRAD and SOLRAD).

For every 4th day of the years given, at 14 US stations:
  - the day's share of sky covered while the sun is up (RadFlux, worked out from a sunlight meter), against the
    nearest zip's cloud record in public/data/noaa/cloud/
  - the day's peak UV index (highest half-hour), against the clear-sky peak x what the satellites saw get through
  - the live formulas (worker/nws.js), given the sky cover the station measured
The cloud and UV formulas were fitted to these same stations, but each constant to all of them at once: leaving a
station out of the fit changes its errors very little.

Usage: python3 scripts/check-sun.py DIR 2022 [2024...]   DIR: where build-sun.py keeps its year files.
Needs numpy, scipy, and gml.noaa.gov. Ground data is kept in DIR/ground-<year>.jsonl (~5 minutes a year)."""
import concurrent.futures as cf
import datetime
import importlib
import json
import os
import sys
import time
import urllib.error
import urllib.request

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
bs = importlib.import_module("build-sun")
bm = importlib.import_module("build-map")
BASE = "https://gml.noaa.gov/aftp/data/radiation/"
STATIONS = {  # id: (folder, lat, lon, height in m)
    "bon": ("surfrad/Bondville_IL", 40.05, -88.37, 213), "tbl": ("surfrad/Boulder_CO", 40.125, -105.237, 1689),
    "dra": ("surfrad/Desert_Rock_NV", 36.624, -116.019, 1007), "fpk": ("surfrad/Fort_Peck_MT", 48.31, -105.1, 634),
    "gwn": ("surfrad/Goodwin_Creek_MS", 34.25, -89.87, 98), "psu": ("surfrad/Penn_State_PA", 40.72, -77.93, 376),
    "sxf": ("surfrad/Sioux_Falls_SD", 43.73, -96.62, 473), "abq": ("solrad/abq", 35.038, -106.622, 1617),
    "bis": ("solrad/bis", 46.772, -100.76, 503), "hnx": ("solrad/hnx", 36.31, -119.63, 73),
    "msn": ("solrad/msn", 43.07, -89.41, 271), "sea": ("solrad/sea", 47.69, -122.26, 20),
    "slc": ("solrad/slc", 40.772, -111.955, 1288), "ste": ("solrad/ste", 38.972, -77.487, 85)}
CACHE = "ground-{}.jsonl"


def lines(url):
    for attempt in range(4):
        try:
            return urllib.request.urlopen(url, timeout=30).read().decode("latin1").splitlines()
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return []
        except OSError:
            pass
        time.sleep(1 + attempt)
    return []


def half_hours(rows):
    """[(half-hour of the UTC day, values)] -> 48 x values means, NaN where under half the minutes are there."""
    out = np.full((48, len(rows[0][1])), np.nan) if rows else np.full((48, 1), np.nan)
    at = np.array([k for k, _ in rows])
    v = np.array([x for _, x in rows], float)
    for k in np.unique(at):
        part = v[at == k]
        n = np.isfinite(part).sum(axis=0)
        out[k] = np.where(n >= 15, np.nansum(part, axis=0) / np.maximum(n, 1), np.nan)
    return out


def day(job):
    """One station's day: sine of the sun's height, sky cover (0-1) and UV index in each UTC half-hour."""
    sid, d = job
    folder = STATIONS[sid][0]
    net = folder.split("/")[0]
    flux = lines(f"{BASE}{net}/RadFlux/{sid}/{d.year}/{d:%Y%m%d}.lw1")
    raw = lines(f"{BASE}{folder}/{d.year}/{sid}{d:%y%j}.dat")
    if len(flux) < 100 or len(raw) < 100:
        return None
    col = {name: k for k, name in enumerate(flux[0].lower().split())}
    sky = []
    for line in flux[1:]:
        p = line.split()
        t = p[col["ztim"]].zfill(4)
        cover = float(p[col["swscv"]])
        sky.append((int(t[:2]) * 2 + int(t[2:]) // 30, (float(p[col["cosz"]]), cover if cover >= 0 else np.nan)))
    at = 28 if net == "surfrad" else 14
    uv = []
    for line in raw[2:]:
        p = line.split()
        v = float(p[at])
        uv.append((int(p[4]) * 2 + int(p[5]) // 30, (v / 25 if p[at + 1] == "0" and v > -100 else np.nan,)))  # mW/m² of sunburning UV
    s, u = half_hours(sky), half_hours(uv)
    clean = lambda a: [None if np.isnan(x) else round(float(x), 3) for x in a]
    return {"id": sid, "date": d.isoformat(), "sun": clean(s[:, 0]), "sky": clean(s[:, 1]), "uv": clean(u[:, 0])}


def ground(folder, year):
    path = os.path.join(folder, CACHE.format(year))
    if not os.path.exists(path):
        first = datetime.date(year, 1, 1)
        jobs = [(s, first + datetime.timedelta(days=k)) for s in STATIONS for k in range(0, 365, 4)]
        with cf.ThreadPoolExecutor(10) as pool:
            rows = [r for r in pool.map(day, jobs) if r]
        with open(path, "w") as f:
            f.writelines(json.dumps(r) + "\n" for r in rows)
    return [json.loads(line) for line in open(path)]


def report(name, got, true):
    ok = np.isfinite(got) & np.isfinite(true)
    miss = got[ok] - true[ok]
    print(f"{name:34s} {ok.sum():6d} days  average {true[ok].mean():5.1f}  off by {abs(miss).mean():5.2f}  bias {miss.mean():+.2f}  r {np.corrcoef(got[ok], true[ok])[0, 1]:.3f}")


def main():
    folder, years = sys.argv[1], [int(y) for y in sys.argv[2:]]
    cells, keys, mid = bs.squares(bs.zip_points())
    nearest = {s: int(np.argmin((mid[:, 0] - la) ** 2 + ((mid[:, 1] - lo) * np.cos(np.radians(la))) ** 2)) for s, (_, la, lo, _) in STATIONS.items()}
    clouds = {}
    for s, k in nearest.items():
        z = cells[keys[k]][0][0]
        tile, slot = json.load(open(os.path.join(bs.DATA, "noaa", "zips", f"{z[:3]}.json")))[z][3:5]
        v = np.fromfile(os.path.join(bs.DATA, "noaa", "cloud", f"{tile}.bin"), np.uint8, bs.N_DAYS, offset=slot * bs.N_DAYS).astype(float)
        clouds[s] = np.where(v == 255, np.nan, v)
    a = {k: [] for k in ("sky", "cloud", "uv", "sat", "live")}
    now = {"true": [], "live": []}
    for year in years:
        sat = np.load(os.path.join(folder, f"{year}.npz"))["uv"]
        for r in ground(folder, year):
            _, lat, lon, height = STATIONS[r["id"]]
            d = datetime.date.fromisoformat(r["date"])
            f = lambda k: np.roll(np.array([np.nan if x is None else x for x in r[k]]), round(lon / 15) * 2)  # to local time
            sun, sky, uv = f("sun"), f("sky"), f("uv")
            up = np.nan_to_num(sun, nan=-1) > bs.MIN_SUN
            seen = up & np.isfinite(sky)
            if up.sum() < 8 or seen.sum() < 0.8 * up.sum():
                continue
            i = min(364, d.timetuple().tm_yday - 1)
            clear = bm.clear_uv(i, lat, height)
            decl = 23.44 * np.sin(2 * np.pi * (285 + i) / 365)
            top = np.cos(np.radians(lat - decl)) ** bs.UV_SUN
            cover = sky[seen].mean()
            noon = np.argsort(-np.nan_to_num(sun, nan=-1))[:6]
            a["sky"].append(100 * cover)
            a["cloud"].append(clouds[r["id"]][(d - bs.START).days])
            a["uv"].append(np.nanmax(uv) if np.isfinite(uv[noon]).all() else np.nan)
            a["sat"].append(clear * sat[nearest[r["id"]], d.timetuple().tm_yday] / top)
            a["live"].append(clear * bm.uv_share(100 * cover))
            high = np.isfinite(sun) & (np.nan_to_num(sun) > 0.34) & np.isfinite(sky) & np.isfinite(uv)
            now["true"] += list(uv[high])
            now["live"] += list(clear * (sun[high] ** bs.UV_SUN) / top * (1 - 0.556 * sky[high] ** 2.87))
    a = {k: np.array(v) for k, v in a.items()}
    report("cloud %, typical year's record", a["cloud"], a["sky"])
    report("peak UV, satellite", a["sat"], a["uv"])
    report("peak UV, live formula", a["live"], a["uv"])
    clear = a["sky"] < 3
    report("  on clear days", a["live"][clear], a["uv"][clear])
    report("UV right now, live (half-hours)", np.array(now["live"]), np.array(now["true"]))


if __name__ == "__main__":
    main()
