#!/usr/bin/env python3
"""build-live-grid.py: the live map's detailed current conditions, from NOAA's Real-Time Mesoscale Analysis
(RTMA, s3://noaa-rtma-pds, public domain): airport and other station reports blended by NOAA with its
weather model onto a 2.5 km grid. The lower 48 is redone every 15 minutes, Alaska, Hawaii and Puerto Rico
every hour, each about 15 to 40 minutes after its time.

A scheduled GitHub Action (.github/workflows/live-grid.yml) runs this and uploads OUT to the "live-data"
release, where worker/livegrid.js reads it (no commit, so no redeploy). OUT gets:

  <layer>-<stamp>.png   temp, feels, dew (°C), wind (km/h), cloud (%), uv: 8-bit gray, the regions stacked
                        top to bottom. 0 = no data (water), else value = min + (gray - 1) * step
  live-grid.json        {"time": ms, "regions": {name: {time, rows, cols, y}}, "layers": {id: {file, min, step}}}
  live-spots.bin        the 2.5 km map's own values at every zip and airport weather station, which correct a zip's
                        "Right now" (worker/spots.js reads it; write_spots has the format)

Regions, their edges and the land mask are the map's own (public/data/map/), at up to twice its detail
(about 3 miles). Feels like and UV come from scripts/live-feels-uv.mjs (the site's own formulas).

Usage: python3 scripts/build-live-grid.py OUT   (needs numpy, scipy, pillow, eccodes, and node)"""
import csv, gzip, io, sys, os, glob, json, math, re, datetime, subprocess, tempfile, urllib.error, urllib.request, concurrent.futures as cf
import numpy as np
import eccodes
from PIL import Image
from scipy.spatial import cKDTree

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
MAP = os.path.join(ROOT, "public", "data", "map")
BUCKET = "https://noaa-rtma-pds.s3.amazonaws.com"
# region: (folder, file pattern, minutes between maps, times finer than the map's grid)
SOURCES = {
    "conus": ("rtma2p5_ru", "rtma2p5_ru.t{hh}{mm}z.2dvaranl_ndfd.grb2", 15, 2),
    "ak": ("akrtma", "akrtma.t{hh}z.2dvaranl_ndfd_3p0.grb2", 60, 2),
    "hi": ("hirtma", "hirtma.t{hh}z.2dvaranl_ndfd.grb2", 60, 1),
    "pr": ("prrtma", "prrtma.t{hh}z.2dvaranl_ndfd.grb2", 60, 1),
}
FIELDS = {"height": "HGT:surface", "temp": "TMP:2 m above ground", "dew": "DPT:2 m above ground",
          "wind": "WIND:10 m above ground", "cloud": "TCDC:"}
LAYERS = ["temp", "feels", "dew", "wind", "cloud", "uv"]
MAX_AGE_MIN = 180  # a region with nothing newer is left out
MAX_KM = 6  # a map cell farther than this from any RTMA point has no data


SPOT_FIELDS = ["temp", "dew", "wind"]
SPOT_NONE = -32768
METARS = "https://aviationweather.gov/data/cache/metars.cache.csv.gz"  # every airport's latest report


def get(url, rng=None):
    req = urllib.request.Request(url, headers={"Range": f"bytes={rng}"} if rng else {})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def newest(region, now):
    """(time, url, index lines) of the newest finished map. The .idx is written last."""
    folder, pattern, step, _ = SOURCES[region]
    t = now.replace(minute=now.minute // step * step, second=0, microsecond=0)
    while (now - t).total_seconds() < MAX_AGE_MIN * 60:
        url = f"{BUCKET}/{folder}.{t:%Y%m%d}/" + pattern.format(hh=f"{t:%H}", mm=f"{t:%M}")
        try:
            return t, url, get(url + ".idx").decode().splitlines()
        except urllib.error.HTTPError as err:
            if err.code not in (403, 404):
                raise
        t -= datetime.timedelta(minutes=step)
    return None


def field(url, lines, match):
    """One field's values and, from the same message, its grid's latitudes and longitudes."""
    i = next(k for k, line in enumerate(lines) if f":{match}" in line)
    start = int(lines[i].split(":")[1])
    end = int(lines[i + 1].split(":")[1]) - 1 if i + 1 < len(lines) else ""
    msg = eccodes.codes_new_from_message(get(url, f"{start}-{end}"))
    try:
        eccodes.codes_set(msg, "missingValue", 1e20)
        v = eccodes.codes_get_values(msg)
        lat = eccodes.codes_get_array(msg, "latitudes")
        lon = eccodes.codes_get_array(msg, "longitudes")
    finally:
        eccodes.codes_release(msg)
    return np.where(v > 1e19, np.nan, v), lat, (lon + 180) % 360 - 180


def reporting():
    """{ICAO: (lat, lon)} of the US airports reporting now, which include small mountain stations that NOAA's
    station lists leave out. Empty if the list can't be read: scripts/live-stations.json has most of them."""
    try:
        lines = gzip.decompress(get(METARS)).decode("utf-8", "replace").splitlines()
        head = next(k for k, line in enumerate(lines) if line.startswith("raw_text,"))
        rows = csv.DictReader(io.StringIO("\n".join(lines[head:])))
        return {r["station_id"]: (float(r["latitude"]), float(r["longitude"])) for r in rows
                if re.match(r"^(K|P[AFHOP]|TJ)[A-Z0-9]+$", r["station_id"]) and len(r["station_id"]) == 4 and r["latitude"] and r["longitude"]}
    except Exception as err:
        print("no list of reporting airports:", err, file=sys.stderr)
        return {}


def spots():
    """Every zip and airport weather station: sorted keys (the zip as a number, or the station's ICAO id read in
    base 36, which is always larger), latitudes and longitudes."""
    at = {}
    for path in glob.glob(os.path.join(ROOT, "public", "data", "zips", "*.json")):
        at.update({int(z): v[:2] for z, v in json.load(open(path)).items()})
    at.update({int(k, 36): v for k, v in json.load(open(os.path.join(ROOT, "scripts", "live-stations.json"))).items()})
    now = reporting()
    print("airports reporting", len(now), "not in live-stations.json", len([k for k in now if int(k, 36) not in at]))
    at.update({int(k, 36): v for k, v in now.items()})
    keys = sorted(at)
    lat, lon = np.array([at[k] for k in keys]).T
    return np.array(keys), lat, lon


def write_spots(path, keys, values, times):
    """Little-endian: float64 newest map's time (ms), uint32 count, uint32 zero, count uint32 keys, then one int16
    column each of temp, dew (°C x 100), wind (km/h x 100) and how many minutes older than the time this spot's map
    is. -32768 = no data."""
    newest_ms = np.nanmax(times)
    cols = [np.where(np.isnan(v), SPOT_NONE, np.rint(np.nan_to_num(v) * 100)) for v in values]
    cols.append(np.where(np.isnan(times), SPOT_NONE, np.nan_to_num(newest_ms - times) / 60000))
    with open(path, "wb") as f:
        f.write(np.array([newest_ms], "<f8").tobytes() + np.array([len(keys), 0], "<u4").tobytes() + keys.astype("<u4").tobytes())
        for c in cols:
            f.write(c.astype("<i2").tobytes())


def build_region(region, r, now, places):
    found = newest(region, now)
    if not found:
        print(region, "has no recent map", file=sys.stderr)
        return None
    t, url, lines = found
    scale = SOURCES[region][3]
    rows, cols = r["rows"] * scale, r["cols"] * scale
    lat = r["north"] - (np.arange(rows) + 0.5) * (r["north"] - r["south"]) / rows
    lon = r["west"] + (np.arange(cols) + 0.5) * (r["east"] - r["west"]) / cols
    mask = np.asarray(Image.open(os.path.join(MAP, region, "hi.png")).convert("L"))[: r["rows"]] > 0
    mask = mask.repeat(scale, 0).repeat(scale, 1)
    with cf.ThreadPoolExecutor(5) as pool:
        got = dict(zip(FIELDS, pool.map(lambda m: field(url, lines, m), FIELDS.values())))

    def xyz(la, lo):
        la, lo = np.radians(la), np.radians(lo)
        return np.stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)], -1)

    _, glat, glon = got["temp"]
    j, i = np.nonzero(mask)
    tree = cKDTree(xyz(glat, glon))
    dist, at = tree.query(xyz(lat[j], lon[i]), workers=-1)
    near = dist * 6371 <= MAX_KM
    spot_dist, spot_at = tree.query(xyz(*places), workers=-1)
    out, at_spots = {}, {}
    for name, (v, _, _) in got.items():
        if name in ("temp", "dew"):
            v = v - 273.15
        elif name == "wind":
            v = v * 3.6
        elif name == "cloud":
            v = np.clip(v, 0, 100)
        grid = np.full((rows, cols), np.nan, np.float32)
        grid[j[near], i[near]] = v[at[near]]
        if name in SPOT_FIELDS:
            at_spots[name] = np.where(spot_dist * 6371 <= MAX_KM, v[spot_at], np.nan)
        out[name] = grid
    ms = int(t.timestamp() * 1000)
    print(region, t.strftime("%H:%M"), f"{rows}x{cols}", {k: (round(float(np.nanmin(v)), 1), round(float(np.nanmax(v)), 1)) for k, v in out.items()})
    return {"name": region, "time": ms, "rows": rows, "cols": cols, **{k: r[k] for k in ("north", "south", "west", "east")}}, out, at_spots


def main():
    dest = sys.argv[1]
    os.makedirs(dest, exist_ok=True)
    regions = json.load(open(os.path.join(MAP, "meta.json")))["regions"]
    now = datetime.datetime.now(datetime.timezone.utc)
    keys, *places = spots()
    built = [b for b in (build_region(k, regions[k], now, places) for k in SOURCES) if b]
    if not any(job["name"] == "conus" for job, *_ in built):
        sys.exit("no recent map of the lower 48")
    values, times = np.full((len(SPOT_FIELDS), len(keys)), np.nan), np.full(len(keys), np.nan)
    for job, _, at_spots in built:
        # The lower 48 comes first and keeps its own: Alaska's map reaches down to Seattle.
        here = ~np.isnan(at_spots["temp"]) & np.isnan(times)
        times[here] = job["time"]
        for k, name in enumerate(SPOT_FIELDS):
            values[k][here] = at_spots[name][here]
    write_spots(os.path.join(dest, "live-spots.bin"), keys, values, times)
    print("spots", len(keys), "without data", int(np.isnan(times).sum()))
    built = [b[:2] for b in built]
    with tempfile.TemporaryDirectory() as tmp:
        for job, grids in built:
            for k, g in grids.items():
                g.astype("<f4").tofile(f"{tmp}/{job['name']}-{k}.f32")
        json.dump([job for job, _ in built], open(f"{tmp}/job.json", "w"))
        subprocess.run(["node", os.path.join(ROOT, "scripts", "live-feels-uv.mjs"), tmp], check=True)
        for job, grids in built:
            for k in ("feels", "uv"):
                grids[k] = np.fromfile(f"{tmp}/{job['name']}-{k}.f32", "<f4").reshape(job["rows"], job["cols"])

    meta = {"time": built[0][0]["time"], "regions": {}, "layers": {}}
    y = 0
    for job, _ in built:
        meta["regions"][job["name"]] = {"time": job["time"], "rows": job["rows"], "cols": job["cols"], "y": y}
        y += job["rows"]
    width = max(job["cols"] for job, _ in built)
    stamp = f"{now:%Y%m%d%H%M}"
    for layer in LAYERS:
        lo = math.floor(min(np.nanmin(g[layer]) for _, g in built))
        hi = max(float(np.nanmax(g[layer])) for _, g in built)
        step = max(0.01, math.ceil((hi - lo) / 254 * 1000) / 1000)
        img = np.zeros((y, width), np.uint8)
        for job, g in built:
            v = g[layer]
            code = np.where(np.isnan(v), 0, np.rint((np.nan_to_num(v) - lo) / step) + 1)
            top = meta["regions"][job["name"]]["y"]
            img[top : top + job["rows"], : job["cols"]] = np.clip(code, 0, 255)
        name = f"{layer}-{stamp}"
        Image.fromarray(img).save(os.path.join(dest, name + ".png"))
        meta["layers"][layer] = {"file": name, "min": lo, "step": step}
    json.dump(meta, open(os.path.join(dest, "live-grid.json"), "w"))


if __name__ == "__main__":
    main()
