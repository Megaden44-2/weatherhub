#!/usr/bin/env python3
"""Daily clouds and UV for every zip from satellites: NREL's National Solar Radiation Database (NSRDB v4).

The NSRDB turns GOES satellite pictures into cloud type and sunlight every 30 minutes on a 4 km grid
(s3://nrel-pds-nsrdb, CC BY 3.0 US: free, commercial use allowed with credit). For each place this keeps:
  - cloud: % of the daytime sky covered, each day of 2016-2025. From the share of daylight half-hours the
    satellite saw cloud, and how much sunlight the clouds blocked (CLOUD below).
  - uv: how much of the clear-sky peak UV gets through, averaged over the 10 years for each day of the year.

Both formulas were fitted to NOAA's SURFRAD and SOLRAD ground stations (14 US sites, 7 years, measured sky cover
and UV; each site predicted from the others). Daily cloud was off by 6 points on average, against 14 for
the ERA5 cloud used before; daily peak UV by 0.50, against 0.79. scripts/check-sun.py repeats the check.

NSRDB's GOES files stop at 60°N. Zips north of that (165, all in Alaska) keep ERA5 cloud.

Zips share a record when they are in the same 0.125° square. It averages the land pixels within 8 km of the
middle of the square's zips.

Usage (needs numpy, h5py, fsspec, aiohttp, scipy, urllib3):
  python3 scripts/build-sun.py year DIR 2016     # DIR/2016.npz, about 115 GB read, ~8 min; one per year
  python3 scripts/build-sun.py data DIR          # public/data/noaa/{cloud,uv}/ and the zips' entries. Run it after
                                                 # build-noaa.py data, which writes ERA5 clouds
  python3 scripts/build-sun.py map DIR           # the map's cloud and uv layers; run it after build-map.py
Then bump DATA_VERSION and refresh the scores: map-rescore, zip-scores + year-percentiles, city-scores.

Output, in public/data/noaa/:
  cloud/<tile>.bin   uint8 daily daytime cloud %, one block of 3,653 days per record (255 missing)
  uv/<tile>.bin      uint8 share of clear-sky peak UV, in 1/250ths, 365 days per record, same order (255: no
                     satellite record)
"""
import concurrent.futures as cf
import datetime
import glob
import json
import os
import pickle
import struct
import sys
import time

import numpy as np

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "data")
URL = "https://nrel-pds-nsrdb.s3.amazonaws.com/GOES/aggregated/v4.0.0/nsrdb_%d.h5"
FIRST, LAST = 2016, 2025
START = datetime.date(FIRST, 1, 1)
N_DAYS = (datetime.date(LAST, 12, 31) - START).days + 1
CELL = 0.125  # degrees
RADIUS = 8  # km
BLOCK = 2000  # half-hours per chunk in every NSRDB dataset
MIN_SUN = 0.17  # sine of the sun's height from which a half-hour counts as daytime (10 degrees)
CLOUD = (0.45, 0.682, 0.468)  # cloud = a * share of cloudy half-hours + b * (share of sunlight blocked) ** c
UV_SUN, UV_CLEAR = 2.581, 0.737  # UV ~ sin(sun height) ** UV_SUN * (share of sunlight let through) ** UV_CLEAR
THREADS = 48


def pool():
    import urllib3
    proxy = os.environ.get("HTTPS_PROXY")
    ca = os.environ.get("SSL_CERT_FILE")
    return urllib3.ProxyManager(proxy, maxsize=THREADS, ca_certs=ca) if proxy else urllib3.PoolManager(maxsize=THREADS)


HTTP = None


def read(year, start, size):
    global HTTP
    HTTP = HTTP or pool()
    for attempt in range(8):
        try:
            res = HTTP.request("GET", URL % year, headers={"Range": f"bytes={start}-{start + size - 1}"}, timeout=60, retries=False)
            if len(res.data) == size:
                return res.data
        except Exception:
            pass
        time.sleep(0.5 * 2 ** attempt)
    raise IOError(f"could not read {size} bytes at {start} of {year}")


def open_year(year):
    import fsspec
    import h5py
    return h5py.File(fsspec.filesystem("https", block_size=2 ** 20).open(URL % year, cache_type="readahead"), "r")


def chunk_addresses(year, names):
    """{name: (columns per chunk, dtype, {(time block, column block): file offset})}. h5py finds a chunk over
    HTTP in seconds, so this walks each dataset's chunk index (an HDF5 version 1 B-tree) in parallel."""
    out = {}
    f = open_year(year)
    with cf.ThreadPoolExecutor(THREADS) as ex:
        for name in names:
            d = f[name]
            rows, cols = d.chunks
            assert rows == BLOCK and d.compression is None
            head = read(year, f.id.links.get_info(name.encode()).u, 4096)
            at = head.find(struct.pack("<III", rows, cols, d.dtype.itemsize))
            assert head[at - 11:at - 8] == b"\x03\x02\x03", "unexpected HDF5 layout"
            nodes, found = [struct.unpack("<Q", head[at - 8:at])[0]], {}
            while nodes:
                below = []
                for b in ex.map(lambda a: read(year, a, 2616), nodes):
                    assert b[:4] == b"TREE"
                    for k in range(struct.unpack("<H", b[6:8])[0]):
                        size, _, r, c, _, addr = struct.unpack("<IIQQQQ", b[24 + k * 40:64 + k * 40])
                        if b[5]:
                            below.append(addr)
                        else:
                            found[(r // rows, c // cols)] = addr
                nodes = below
            out[name] = (cols, d.dtype, found)
    return out


def zip_points():
    """Every zip the site has weather for: [(zip, lat, lon)]."""
    out = []
    for path in sorted(glob.glob(os.path.join(DATA, "noaa", "zips", "*.json"))):
        places = json.load(open(os.path.join(DATA, "zips", os.path.basename(path))))
        out += [(z, *places[z][:2]) for z in sorted(json.load(open(path))) if z in places]
    return out


def squares(points):
    """{(row, col): [zips]} and each square's middle (the mean of its zips)."""
    cells = {}
    for z, lat, lon in points:
        cells.setdefault((int(lat // CELL), int(lon // CELL)), []).append((z, lat, lon))
    keys = sorted(cells)
    return cells, keys, np.array([np.mean([p[1:] for p in cells[k]], axis=0) for k in keys])


def pixels_near(meta, mid):
    """Sparse matrix (squares x pixels used) that averages each square's pixels, and those pixels' columns."""
    from scipy.sparse import csr_matrix
    from scipy.spatial import cKDTree
    flat = lambda lat, lon: np.c_[lat * 111.2, lon * 111.2 * np.cos(np.radians(lat))]
    lat, lon = meta["latitude"].astype(float), meta["longitude"].astype(float)
    land = meta["country"] == b"United States"
    land |= meta["country"] == b"Puerto Rico"
    dist, idx = cKDTree(flat(lat, lon)).query(flat(mid[:, 0], mid[:, 1]), k=24, distance_upper_bound=RADIUS)
    rows, cols, vals = [], [], []
    for s in range(len(mid)):
        near = idx[s][np.isfinite(dist[s])]
        on_land = near[land[near]]
        use = on_land if len(on_land) >= 2 else near
        rows += [s] * len(use)
        cols += list(use)
        vals += [1 / max(1, len(use))] * len(use)
    used, where = np.unique(cols, return_inverse=True)
    return csr_matrix((np.float32(vals), (rows, where)), shape=(len(mid), len(used))), used


def sun_height(when, lat, lon):
    """Sine of the sun's height for times (UTC seconds) at each square: (squares, times)."""
    days = when / 86400 - 10957.5  # since 2000-01-01 12:00
    g = np.radians(357.529 + 0.98560028 * days)
    q = 280.459 + 0.98564736 * days
    lam = np.radians(q + 1.915 * np.sin(g) + 0.02 * np.sin(2 * g))
    eps = np.radians(23.439)
    dec = np.arcsin(np.sin(eps) * np.sin(lam))
    ra = np.arctan2(np.cos(eps) * np.sin(lam), np.cos(lam))
    hour = np.radians((280.46061837 + 360.98564736629 * days) % 360)[None, :] + np.radians(lon)[:, None] - ra[None, :]
    phi = np.radians(lat)[:, None]
    return (np.sin(phi) * np.sin(dec)[None, :] + np.cos(phi) * np.cos(dec)[None, :] * np.cos(hour)).astype(np.float32)


def build_year(folder, year):
    """Per square and local day: cloudy and all daytime half-hours, sunlight and clear-sky sunlight, peak UV factor."""
    dest = os.path.join(folder, f"{year}.npz")
    if os.path.exists(dest):
        return
    _, _, mid = squares(zip_points())
    meta_path = os.path.join(folder, "meta.pkl")
    if os.path.exists(meta_path):
        meta = pickle.load(open(meta_path, "rb"))
    else:
        meta = open_year(year)["meta"][:]
        pickle.dump(meta, open(meta_path, "wb"))
    mix, used = pixels_near(meta, mid)
    chunks = chunk_addresses(year, ["cloud_type", "ghi", "clearsky_ghi"])
    steps = (datetime.date(year + 1, 1, 1) - datetime.date(year, 1, 1)).days * 48
    first_day = (datetime.date(year, 1, 1) - START).days
    t0 = datetime.datetime(year, 1, 1, tzinfo=datetime.timezone.utc).timestamp()
    offset = np.round(mid[:, 1] / 15).astype(int) * 2  # local standard time, in half-hours
    # Local days run from the day before the year (its last evening, in UTC) to its last day.
    n_days = steps // 48 + 1
    total = {k: np.zeros((len(mid), n_days), np.float32) for k in ("cloudy", "light", "sun", "clear", "uv")}
    ex = cf.ThreadPoolExecutor(THREADS)
    for block in range(-(-steps // BLOCK)):
        n = min(BLOCK, steps - block * BLOCK)
        began = time.time()

        def load(name, change=None):
            cols, dtype, where = chunks[name]
            out = np.empty((len(used), n), np.float32)

            def one(c):
                lo, hi = np.searchsorted(used, [c * cols, (c + 1) * cols])
                raw = np.frombuffer(read(year, where[(block, c)], BLOCK * cols * dtype.itemsize), dtype).reshape(BLOCK, cols)
                part = raw[:n, used[lo:hi] - c * cols].T
                out[lo:hi] = change(part) if change else part
            list(ex.map(one, np.unique(used // cols)))
            return mix @ out

        cloudy = load("cloud_type", lambda x: x >= 2)  # 0 clear, 1 probably clear, -15 none (rare)
        sun, clear = load("ghi"), load("clearsky_ghi")
        half = block * BLOCK + np.arange(n)
        height = np.maximum(sun_height(t0 + half * 1800 + 900, mid[:, 0], mid[:, 1]), 0)
        light = height > MIN_SUN
        through = np.where(clear > 20, np.clip(sun / np.maximum(clear, 1), 0.01, 1), 0.01)
        uv = height ** UV_SUN * through ** UV_CLEAR
        for shift in np.unique(offset):
            rows = np.flatnonzero(offset == shift)
            day = (half + shift) // 48 + 1
            starts = np.flatnonzero(np.r_[True, np.diff(day) > 0])
            days = day[starts]
            keep = days < n_days
            put = np.ix_(rows, days[keep])
            for name, v in (("cloudy", cloudy * light), ("light", light), ("sun", sun * light), ("clear", clear * light)):
                total[name][put] += np.add.reduceat(v[rows].astype(np.float32), starts, axis=1)[:, keep]
            total["uv"][put] = np.maximum(total["uv"][put], np.maximum.reduceat(uv[rows], starts, axis=1)[:, keep])
        print(year, block, f"{time.time() - began:.0f} s", flush=True)
    np.savez(dest, first=first_day - 1, has=np.asarray(mix.sum(axis=1)).ravel() > 0, **total)


def write_data(folder):
    """public/data/noaa/{cloud,uv}/, and each zip's tile and place in it. Squares without satellite data keep the
    clouds they have now (ERA5's, from build-noaa.py)."""
    noaa = os.path.join(DATA, "noaa")
    cells, keys, mid = squares(zip_points())
    total = {k: np.zeros((len(mid), N_DAYS), np.float32) for k in ("cloudy", "light", "sun", "clear", "uv")}
    for year in range(FIRST, LAST + 1):
        f = np.load(os.path.join(folder, f"{year}.npz"))
        first, has = int(f["first"]), f["has"]
        days = np.arange(f["light"].shape[1]) + first
        ok = (days >= 0) & (days < N_DAYS)
        for k, v in total.items():
            new = f[k][:, ok]
            if k == "uv":
                v[:, days[ok]] = np.maximum(v[:, days[ok]], new)
            else:
                v[:, days[ok]] += new
    a, b, c = CLOUD
    with np.errstate(invalid="ignore", divide="ignore"):
        blocked = np.clip(1 - total["sun"] / total["clear"], 0, 1)
        cloud = 100 * np.clip(a * total["cloudy"] / total["light"] + b * blocked ** c, 0, 1)
    cloud[total["light"] < 4] = np.nan  # deep winter in Alaska: under 2 hours of daytime
    dates = [START + datetime.timedelta(days=i) for i in range(N_DAYS)]
    # Day of a 365-day year; Feb 29 is skipped, as on the site.
    doy = np.array([-1 if (d.month, d.day) == (2, 29) else (datetime.date(2025, d.month, d.day) - datetime.date(2025, 1, 1)).days for d in dates])
    decl = np.radians(23.44 * np.sin(2 * np.pi * (285 + np.arange(365)) / 365))
    noon = np.maximum(np.cos(np.radians(mid[:, :1]) - decl[None, :]), 0.01) ** UV_SUN  # as clearSkyUv in worker/climate.js
    peak = np.stack([total["uv"][:, doy == d].mean(axis=1) for d in range(365)], axis=1)
    share = np.clip(peak / noon, 0, 1)

    old = {}
    for path in glob.glob(os.path.join(noaa, "zips", "*.json")):
        old.update(json.load(open(path)))
    tiles, place = {}, {}
    for s, key in enumerate(keys):
        tile = f"{key[0] // 8}_{key[1] // 8}"  # 1 degree
        slots = tiles.setdefault(tile, [])
        place[key] = (tile, len(slots))
        if has[s]:
            slots.append((np.where(np.isnan(cloud[s]), 255, np.round(np.nan_to_num(cloud[s]))), np.round(share[s] * 250)))
        else:
            was = old[cells[key][0][0]]
            slots.append((np.fromfile(os.path.join(noaa, "cloud", f"{was[3]}.bin"), np.uint8, N_DAYS, offset=was[4] * N_DAYS), np.full(365, 255)))
    for k, name in enumerate(("cloud", "uv")):
        os.makedirs(os.path.join(noaa, name), exist_ok=True)
        for path in glob.glob(os.path.join(noaa, name, "*.bin")):
            os.remove(path)
        for tile, slots in tiles.items():
            np.concatenate([v[k] for v in slots]).astype(np.uint8).tofile(os.path.join(noaa, name, f"{tile}.bin"))
    for key, zips in cells.items():
        for z, *_ in zips:
            old[z][3:5] = place[key]
    shards = {}
    for z, v in old.items():
        shards.setdefault(z[:3], {})[z] = v
    for prefix, shard in shards.items():
        with open(os.path.join(noaa, "zips", f"{prefix}.json"), "w") as f:
            json.dump(shard, f, separators=(",", ":"))
    meta_path = os.path.join(noaa, "meta.json")
    meta = {**json.load(open(meta_path)), "cloudTiles": len(tiles)}
    json.dump(meta, open(meta_path, "w"))
    print(len(keys), "squares,", int(has.sum()), "from satellites,", len(tiles), "tiles, missing days",
          f"{np.isnan(cloud[has]).mean():.4%}")


def write_map(folder):
    """The map's cloud and UV layers (public/data/map/<region>/{cloud,uv}.png), blended from the squares nearest each
    map cell, so they match the zip pages. build-map.py's own come from airports; run this after it."""
    import importlib
    from PIL import Image
    from scipy.spatial import cKDTree
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    bm = importlib.import_module("build-map")
    xyz = lambda lat, lon: 6371 * np.stack([np.cos(np.radians(lat)) * np.cos(np.radians(lon)),
                                            np.cos(np.radians(lat)) * np.sin(np.radians(lon)), np.sin(np.radians(lat))], -1)
    cells, keys, mid = squares(zip_points())
    info = {}
    for path in glob.glob(os.path.join(DATA, "noaa", "zips", "*.json")):
        info.update(json.load(open(path)))
    month = np.array([(START + datetime.timedelta(days=i)).month - 1 for i in range(N_DAYS)])
    month365 = np.array([(datetime.date(2025, 1, 1) + datetime.timedelta(days=i)).month - 1 for i in range(365)])
    cloud, share = np.zeros((len(keys), 12)), np.zeros((len(keys), 12))
    for s, key in enumerate(keys):
        tile, slot = info[cells[key][0][0]][3:5]
        v = np.fromfile(os.path.join(DATA, "noaa", "cloud", f"{tile}.bin"), np.uint8, N_DAYS, offset=slot * N_DAYS).astype(float)
        v[v == 255] = np.nan
        u = np.fromfile(os.path.join(DATA, "noaa", "uv", f"{tile}.bin"), np.uint8, 365, offset=slot * 365) / 250
        for m in range(12):
            cloud[s, m] = np.nanmean(v[month == m]) if np.isfinite(v[month == m]).any() else np.nan
            share[s, m] = bm.uv_share(cloud[s, m]) if u[0] > 1 else u[month365 == m].mean()
    cloud = np.where(np.isnan(cloud), np.nanmean(cloud, axis=1, keepdims=True), cloud)  # polar night
    share = np.where(np.isnan(share), 1, share)
    tree = cKDTree(xyz(mid[:, 0], mid[:, 1]))
    meta = json.load(open(os.path.join(DATA, "map", "meta.json")))
    for region, r in meta["regions"].items():
        files = {k: os.path.join(DATA, "map", region, f"{k}.png") for k in ("cloud", "uv")}
        land = np.asarray(Image.open(files["cloud"])).reshape(12, r["rows"], r["cols"])[0] > 0
        lat = r["north"] - (np.arange(r["rows"]) + 0.5) * (r["north"] - r["south"]) / r["rows"]
        lon = r["west"] + (np.arange(r["cols"]) + 0.5) * (r["east"] - r["west"]) / r["cols"]
        LAT, LON = np.meshgrid(lat, lon, indexing="ij")
        d, i = tree.query(xyz(LAT[land], LON[land]), k=6)
        w = 1 / np.maximum(d, 5) ** 2
        w /= w.sum(axis=1, keepdims=True)
        elev = bm.elevation(lat, lon, folder, region)
        for name, values in (("cloud", cloud), ("uv", share)):
            grid = np.full((12, r["rows"], r["cols"]), np.nan)
            grid[:, land] = np.einsum("ck,ckm->cm", w, values[i]).T
            if name == "uv":
                grid *= bm.clear_uv_month(LAT, elev)
            was = np.asarray(Image.open(files[name])).reshape(grid.shape)[:, land]
            lo, step, _ = bm.ENCODING[name]
            print(region, name, "was", round(float((lo + (was - 1.0) * step).mean()), 2), "now", round(float(np.nanmean(grid)), 2))
            Image.fromarray(bm.encode(name, grid).reshape(12 * r["rows"], r["cols"]), "L").save(files[name])


if __name__ == "__main__":
    if sys.argv[1:2] == ["year"]:
        build_year(sys.argv[2], int(sys.argv[3]))
    elif sys.argv[1:2] in (["data"], ["map"]):
        {"data": write_data, "map": write_map}[sys.argv[1]](sys.argv[2])
    else:
        sys.exit(__doc__)
