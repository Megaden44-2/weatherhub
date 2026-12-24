#!/usr/bin/env python3
"""build-forecast.py: the map's Forecast view, a picture for each of the next 7 days and each layer: the nice weather
score, daytime high, overnight low, chance of rain or snow, wind and clouds.

From the National Weather Service's forecast grids (NDFD, 2.5 km, s3://noaa-ndfd-pds, public domain), the source of a
zip page's Forecast: days 1 to 3 are reissued every half hour, days 4 to 7 a few times a day. Each spot's days run
midnight to midnight there and add up as worker/nws.js buildLive does. Hours of the first day that are already past come
from an early issue, as in build-live-day.py. Rain amounts stop after day 3, so later scores go by the chance alone.

The first day is today in the Eastern time zone, so every spot has all of each day: at 1 AM in New York, the West's
Thursday evening is no longer shown.

.github/workflows/forecast-map.yml runs this about every hour and uploads OUT to the "live-data" release. OUT gets
fcst-<layer>-<day 0 to 6>-<stamp>.png (0: no data; else min + (value - 1) * step) and forecast-grid.json:
{"time", "days": [dates], "regions", "layers": {id: {min, step, files: [one per day]}}}.

Usage: python3 scripts/build-forecast.py OUT   (needs numpy, scipy, pillow, eccodes)"""
import sys, os, re, json, datetime as dt, traceback, importlib.util, concurrent.futures as cf, multiprocessing as mp
from zoneinfo import ZoneInfo
import numpy as np
from PIL import Image
from scipy.spatial import cKDTree

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from map_score import day_score
spec = importlib.util.spec_from_file_location("live_day", os.path.join(HERE, "build-live-day.py"))
live = importlib.util.module_from_spec(spec)
spec.loader.exec_module(live)

UTC, HOUR = live.UTC, live.HOUR
DAYS = 7
SOON = live.ISSUES  # NDFD file names, days 1 to 3
LATER = {"conus": "UZ97", "ak": "RZ97", "hi": "SZ97", "pr": "AZ97"}  # days 4 to 7
PERIOD = {"qpf": 6, "pop12": 12}  # hours each amount or chance is for; the rest hold until the next value
MIN_HOURS = 12  # of a day's temperatures, to have a high and a low
LAYERS = ["score", "hi", "lo", "pop", "wind", "cloud"]


def issues(element, codes, days):
    """{issue time: key} of an element's forecasts issued on these UTC days."""
    out = {}
    for d in days:
        for key in live.listing(live.NDFD, f"wmo/{element}/{d:%Y/%m/%d}/"):
            m = re.search(rf"/\w\w(?:{codes})_KWBN_(\d{{12}})$", key)
            if m:
                out[dt.datetime.strptime(m[1], "%Y%m%d%H%M").replace(tzinfo=UTC)] = key
    return out


def raw_messages(key):
    """[(end of its period, raw message)] of a whole file."""
    data = live.get(f"{live.NDFD}/{key}")
    out, at = [], data.find(b"GRIB")
    while at >= 0:
        size = int.from_bytes(data[at + 8 : at + 16], "big")
        raw = data[at : at + size]
        out.append((live.end_time(raw), raw))
        at = data.find(b"GRIB", at + size)
    return sorted(out, key=lambda m: m[0])


def hours_of(messages, first, last):
    """[(first hour, hours, raw)] of values that hold until the next one, clipped to first..last (inclusive)."""
    out = []
    for n, (end, raw) in enumerate(messages):
        # The last one holds as long as the one before it did.
        a, b = (end, messages[n + 1][0]) if n + 1 < len(messages) else (messages[n - 1][0], end)
        span = min(6, int((b - a) / HOUR))
        a, b = max(end, first), min(end + (span - 1) * HOUR, last)
        if a <= b:
            out.append((a, int((b - a) / HOUR) + 1, raw))
    return out


def fetch(region, element, now, first, last):
    """An element's hours over the whole stretch, each hour from one issue, and when the newest came out."""
    days = [now.date() - dt.timedelta(days=1), now.date()]
    if first.date() < days[0]:
        days.insert(0, first.date())
    soon = {t: k for t, k in issues(element, SOON[region], days).items() if t <= now}
    later = {t: k for t, k in issues(element, LATER[region], days).items() if t <= now}
    if not soon:
        raise RuntimeError(f"no {element} forecast for {region}")
    newest = max(soon)
    messages = raw_messages(soon[newest])
    if later:
        ends = messages[-1][0]
        messages += [m for m in raw_messages(later[max(later)]) if m[0] > ends]
    this_hour = now.replace(minute=0, second=0, microsecond=0)
    early = [t for t in soon if t <= first] or [min(soon)]
    past = raw_messages(soon[max(early)]) if first <= this_hour else []
    if element in PERIOD:  # whole periods: the early issue's until the latest one's first
        span = PERIOD[element]
        both = [m for m in past if m[0] < messages[0][0]] + messages
        return [(end - span * HOUR, span, raw) for end, raw in both if end > first], newest
    return hours_of(past, first, this_hour) + hours_of(messages, max(first, this_hour + HOUR), last), newest


# Set before the workers fork, so they share it: the region's cells and which forecast square each one is in.
cell = {}


def on_grid(raw):
    v = live.decode(raw)[cell["near"]]
    v[cell["far"]] = np.nan
    return v


def day_of(t):
    """Which day (0 is the first) an hour belongs to in each cell."""
    offset = np.array([t.astimezone(z).utcoffset().total_seconds() / 3600 for z in cell["zones"]])[cell["zone"]]
    return np.floor((t.toordinal() * 24 + t.hour + offset) / 24).astype(int) - cell["day0"]


def day_chance(windows, amounts):
    """Each day's chance of rain or snow: the highest of its 12-hour chances. In most of the country those run past
    midnight, so one counts for a day by how much of its rain is forecast in that day's part, or how many of its hours are
    when there's no amount; half or more counts in full. That is closest to the hourly chances a zip page takes its
    highest from (off by 3 points on average at 69 cities, against 4.5 when every window counts in full on both days)."""
    n = len(cell["zone"])
    every = np.arange(n)
    best = np.full((DAYS, n), np.nan, np.float32)
    rain = {}  # hour -> amount
    for start, span, raw in amounts:
        v = np.nan_to_num(on_grid(raw)) / span
        rain.update({start + h * HOUR: v for h in range(span)})
    dry = np.zeros(n, np.float32)
    for start, span, raw in windows:
        chance = on_grid(raw)
        hours, amount = np.zeros((2, DAYS, n), np.float32)
        whole = np.zeros(n, np.float32)
        for h in range(span):
            t = start + h * HOUR
            d, r = day_of(t), rain.get(t, dry)
            whole += r
            w = (d >= 0) & (d < DAYS)
            hours[d[w], every[w]] += 1
            amount[d[w], every[w]] += r[w]
        part = np.where(whole > 0.05, amount / np.maximum(whole, 0.05), hours / span)
        best = np.fmax(best, np.where(hours > 0, chance * np.minimum(1, 2 * part), np.nan))
    return best


def add_up(element, hours):
    """An element's totals for each cell and day, as the site adds up a day."""
    lat, lon, zone = cell["lat"], cell["lon"], cell["zone"]
    shape = (DAYS, len(zone))
    n = np.zeros(shape, np.float32)
    total = np.zeros(shape, np.float32)
    top, low = np.full(shape, -999, np.float32), np.full(shape, 999, np.float32)
    light, light_n = np.zeros(shape, np.float32), np.zeros(shape, np.float32)
    every = np.arange(len(zone))
    for start, span, raw in hours:
        v = on_grid(raw)
        ok = ~np.isnan(v)
        for h in range(span):
            t = start + h * HOUR
            d = day_of(t)
            w = ok & (d >= 0) & (d < DAYS)
            at = (d[w], every[w])  # a cell is in one day only, so nothing is written twice
            x = v[w]
            n[at] += 1
            total[at] += x / span if element == "qpf" else x
            if element == "temp":
                top[at] = np.maximum(top[at], x)
                low[at] = np.minimum(low[at], x)
            if element == "sky":
                up = w & live.sun_up(t + HOUR / 2, lat, lon)
                light[d[up], every[up]] += v[up]
                light_n[d[up], every[up]] += 1
    return {"n": n, "total": total, "top": top, "low": low, "light": light, "light_n": light_n}


def region_days(region, r, now, names, day0):
    """{layer: (days, rows, cols)} and the newest issue's time."""
    rows, cols, at, lat, lon, zone = live.cells(region, r)
    zones = [ZoneInfo(n) for n in names]
    midnight = dt.datetime.combine(day0, dt.time(), UTC)
    offs = [midnight.astimezone(zones[z]).utcoffset().total_seconds() / 3600 for z in np.unique(zone)]
    first = midnight - int(max(offs)) * HOUR
    last = midnight + (DAYS * 24 - 1 - int(min(offs)) + 1) * HOUR
    with cf.ThreadPoolExecutor(len(live.ELEMENTS)) as pool:
        got = dict(zip(live.ELEMENTS, pool.map(lambda e: fetch(region, e, now, first, last), live.ELEMENTS)))
    _, glat, glon = live.decode(got["temp"][0][0][2], True)
    dist, near = cKDTree(live.xyz(glat, glon)).query(live.xyz(lat, lon), workers=-1)
    cell.update(lat=lat, lon=lon, zone=zone, near=near, far=dist > 8, day0=day0.toordinal(), zones=zones)
    with cf.ProcessPoolExecutor(4, mp_context=mp.get_context("fork")) as pool:
        jobs = {e: pool.submit(add_up, e, hours) for e, (hours, _) in got.items() if e != "pop12"}
        chance = pool.submit(day_chance, got["pop12"][0], got["qpf"][0])
        sums = {e: job.result() for e, job in jobs.items()}
        pop = chance.result()
    with np.errstate(all="ignore"):
        mean = lambda e: sums[e]["total"] / sums[e]["n"]
        temp, sky = sums["temp"], sums["sky"]
        hi, lo = temp["top"] - 273.15, temp["low"] - 273.15
        cloud = np.where(sky["light_n"] > 0, sky["light"] / sky["light_n"], mean("sky"))
        mps = mean("wspd")
        # The forecast amount already allows for the chance it stays dry; the score wants the amount if it rains.
        rain = np.where(pop > 0, sums["qpf"]["total"] / (pop / 100), 0)
        f = lambda c: c * 1.8 + 32
        score = day_score(f(hi), f(lo), f(mean("td") - 273.15), pop, rain, cloud, mps * 2.236936)
        out = {"score": score, "hi": hi, "lo": lo, "pop": pop, "wind": mps * 3.6, "cloud": cloud}
    grids = {}
    for layer, v in out.items():
        v = np.where(temp["n"] >= MIN_HOURS, v, np.nan)
        g = np.full((DAYS, rows, cols), np.nan, np.float32)
        g[:, at[0], at[1]] = v
        grids[layer] = g
    newest = got["temp"][1]
    print(region, newest.strftime("%H:%M"), {k: np.nanpercentile(v, [0, 50, 100]).round(1).tolist() for k, v in out.items()},
          "hours", [int(np.median(x)) for x in temp["n"]], flush=True)
    return grids, newest


def save(dest, layer, grids, stamp):
    """A picture a day, the regions stacked in it. Returns the layer's entry for forecast-grid.json."""
    lo = 0 if layer not in ("hi", "lo") else float(np.floor(min(np.nanmin(g) for g in grids.values())))
    top = float(max(np.nanmax(g) for g in grids.values()))
    step = max(0.2, np.ceil((top - lo) / 254 * 1000) / 1000)
    files = []
    for d in range(DAYS):
        img = np.zeros((sum(g.shape[1] for g in grids.values()), max(g.shape[2] for g in grids.values())), np.uint8)
        y = 0
        for g in grids.values():
            code = np.where(np.isnan(g[d]), 0, np.rint((np.nan_to_num(g[d], nan=lo) - lo) / step) + 1)
            img[y : y + g.shape[1], : g.shape[2]] = np.clip(code, 0, 255)
            y += g.shape[1]
        files.append(f"fcst-{layer}-{d}-{stamp}")
        Image.fromarray(img).save(os.path.join(dest, files[-1] + ".png"))
    return {"min": lo, "step": step, "files": files}


def main():
    dest = sys.argv[1]
    os.makedirs(dest, exist_ok=True)
    regions = json.load(open(os.path.join(live.MAP, "meta.json")))["regions"]
    names = json.load(open(os.path.join(HERE, "timezones", "names.json")))
    now = dt.datetime.now(UTC)
    day0 = now.astimezone(ZoneInfo("America/New_York")).date()
    got, time = {}, None
    for region, r in regions.items():
        try:
            got[region], newest = region_days(region, r, now, names, day0)
            time = time or newest
        except Exception:
            if region == "conus":
                raise
            traceback.print_exc()
    stamp = f"{now:%Y%m%d%H%M}"
    layers = {k: save(dest, k, {region: g[k] for region, g in got.items()}, stamp) for k in LAYERS}
    y, at = 0, {}
    for region, g in got.items():
        _, rows, cols = g["hi"].shape
        at[region] = {"rows": rows, "cols": cols, "y": y}
        y += rows
    meta = {"time": int(time.timestamp() * 1000), "days": [str(day0 + dt.timedelta(days=d)) for d in range(DAYS)], "regions": at, "layers": layers}
    json.dump(meta, open(os.path.join(dest, "forecast-grid.json"), "w"), separators=(",", ":"))


if __name__ == "__main__":
    main()
