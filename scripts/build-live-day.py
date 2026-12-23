#!/usr/bin/env python3
"""build-live-day.py: the live map's detailed "nice weather today" score and air quality.

Score: each spot's whole day, midnight to midnight there, from the National Weather Service's own forecast grid
(NDFD, 2.5 km, reissued every hour, s3://noaa-ndfd-pds, public domain), the source of a zip page's forecast. Added
up over the day as worker/nws.js buildLive does and scored by the site's formula (scripts/map_score.py). A new
issue only looks ahead, so hours already past come from the day's early issue (about 04 UTC).

Air quality: every EPA AirNow monitor's current AQI (hourly file, files.airnowtech.org). In the lower 48, NOAA's
5 km air quality forecast (s3://noaa-nws-naqfc-pds) fills in the pattern between monitors: it's corrected to match
each monitor, less so with distance, and used as is past MONITOR_KM. Elsewhere it is the monitors alone, up to
MONITOR_KM away.

A scheduled GitHub Action (.github/workflows/live-day.yml) runs this every hour and uploads OUT to the "live-data"
release, next to scripts/build-live-grid.py's files. OUT gets score-<stamp>.png and aqi-<stamp>.png in the same
format, and live-day.json: {"time", "layers": {id: {file, min, step, time, regions}}}. One layer failing leaves the other.

Usage: python3 scripts/build-live-day.py OUT [score|aqi]   (needs numpy, scipy, pillow, eccodes)"""
import sys, os, re, csv, io, json, struct, datetime as dt, traceback, urllib.error, urllib.request, concurrent.futures as cf
from zoneinfo import ZoneInfo
import numpy as np
import eccodes
from PIL import Image
from scipy.spatial import cKDTree

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from map_score import day_score

MAP = os.path.join(HERE, "..", "public", "data", "map")
NDFD = "https://noaa-ndfd-pds.s3.amazonaws.com"
MODEL = "https://noaa-nws-naqfc-pds.s3.amazonaws.com"
AIRNOW = "https://s3-us-west-1.amazonaws.com/files.airnowtech.org"
UTC = dt.timezone.utc
HOUR = dt.timedelta(hours=1)
SCALE = {"conus": 2, "ak": 2, "hi": 1, "pr": 1}  # times finer than the map's grid
ISSUES = {"conus": "UZ98", "ak": "RZ98", "hi": "SZ98", "pr": "AZ88|AZ98"}  # NDFD file names: ??<this>_KWBN_<time>
ELEMENTS = ["temp", "td", "sky", "wspd", "qpf", "pop12"]
MONITOR_KM = 250
MAX_MONITOR_AGE_H = 5


def get(url, rng=None):
    for tries in range(3):
        try:
            req = urllib.request.Request(url, headers={"Range": f"bytes={rng[0]}-{rng[1]}"} if rng else {})
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read()
        except urllib.error.HTTPError:
            raise
        except OSError:
            if tries == 2:
                raise


def listing(base, prefix):
    return re.findall(r"<Key>([^<]*)</Key>", get(f"{base}/?list-type=2&max-keys=1000&prefix={prefix}").decode())


def messages(url, most=999):
    """(offset, length) of each GRIB message, from their headers alone."""
    out, pos = [], 0
    while len(out) < most:
        try:
            head = get(url, (pos, pos + 299))
        except urllib.error.HTTPError as err:
            if err.code == 416:
                return out
            raise
        i = head.find(b"GRIB")
        if i < 0:
            return out
        n = struct.unpack(">Q", head[i + 8 : i + 16])[0]
        out.append((pos + i, n))
        pos += i + n
    return out


def end_time(raw):
    """When a message's value is for (the end of its period, for amounts and chances)."""
    h = eccodes.codes_new_from_message(raw)
    d, t = eccodes.codes_get(h, "validityDate"), eccodes.codes_get(h, "validityTime")
    eccodes.codes_release(h)
    return dt.datetime.strptime(f"{d}{t:04d}", "%Y%m%d%H%M").replace(tzinfo=UTC)


def decode(raw, coords=False):
    h = eccodes.codes_new_from_message(raw)
    try:
        eccodes.codes_set(h, "missingValue", 1e20)
        v = eccodes.codes_get_values(h)
        v = np.where((v > 9000) | (v < -9000), np.nan, v).astype(np.float32)
        if eccodes.codes_get(h, "alternativeRowScanning"):  # NDFD: every second row runs east to west
            grid = v.reshape(-1, eccodes.codes_get(h, "Ni"))
            grid[1::2] = grid[1::2, ::-1].copy()
        if not coords:
            return v
        return v, eccodes.codes_get_array(h, "latitudes"), (eccodes.codes_get_array(h, "longitudes") + 180) % 360 - 180
    finally:
        eccodes.codes_release(h)


def xyz(la, lo):
    la, lo = np.radians(la), np.radians(lo)
    return np.stack([np.cos(la) * np.cos(lo), np.cos(la) * np.sin(lo), np.sin(la)], -1) * 6371


def cells(region, r):
    """The region's land cells: rows, cols, (j, i), latitudes, longitudes, time zone of each."""
    s = SCALE[region]
    rows, cols = r["rows"] * s, r["cols"] * s
    zone = np.asarray(Image.open(os.path.join(HERE, "timezones", f"{region}.png"))).repeat(s, 0).repeat(s, 1)
    j, i = np.nonzero(zone)
    lat = r["north"] - (j + 0.5) * (r["north"] - r["south"]) / rows
    lon = r["west"] + (i + 0.5) * (r["east"] - r["west"]) / cols
    return rows, cols, (j, i), lat, lon, zone[j, i] - 1


def sun_up(t, lat, lon):
    """worker/nws.js sunAltitude > 0."""
    doy = t.timetuple().tm_yday
    g = 2 * np.pi / 365 * (doy - 1 + (t.hour - 12) / 24)
    eq = 229.18 * (0.000075 + 0.001868 * np.cos(g) - 0.032077 * np.sin(g) - 0.014615 * np.cos(2 * g) - 0.040849 * np.sin(2 * g))
    decl = (0.006918 - 0.399912 * np.cos(g) + 0.070257 * np.sin(g) - 0.006758 * np.cos(2 * g) + 0.000907 * np.sin(2 * g)
            - 0.002697 * np.cos(3 * g) + 0.00148 * np.sin(3 * g))
    ha = np.radians((t.hour * 60 + t.minute + eq + 4 * lon) / 4 - 180)
    la = np.radians(lat)
    return np.sin(la) * np.sin(decl) + np.cos(la) * np.cos(decl) * np.cos(ha) > 0


# ---------- score ----------

def issues(region, element, day):
    """{issue time: key} of an element's forecasts issued on a UTC day."""
    out = {}
    for key in listing(NDFD, f"wmo/{element}/{day:%Y/%m/%d}/"):
        m = re.search(rf"/\w\w(?:{ISSUES[region]})_KWBN_(\d{{12}})$", key)
        if m:
            out[dt.datetime.strptime(m[1], "%Y%m%d%H%M").replace(tzinfo=UTC)] = key
    return out


def hours_of(key, element, first, last):
    """[(first hour, hours, raw message)] of a forecast that touch first..last (hours, inclusive)."""
    url = f"{NDFD}/{key}"
    with cf.ThreadPoolExecutor(4) as pool:
        raws = list(pool.map(lambda m: get(url, (m[0], m[0] + m[1] - 1)), messages(url, 36)))
    ends = [end_time(raw) for raw in raws]
    out = []
    for n, (end, raw) in enumerate(zip(ends, raws)):
        if element in ("qpf", "pop12"):
            span = 6 if element == "qpf" else 12
            start = end - span * HOUR
        else:
            start = end
            span = int((ends[n + 1] - end) / HOUR) if n + 1 < len(ends) else 1
        if start <= last and start + (span - 1) * HOUR >= first:
            out.append((start, span, raw))
    return out


def region_score(region, r, now, names):
    rows, cols, at, lat, lon, zone = cells(region, r)
    local = [now.astimezone(ZoneInfo(n)) for n in names]
    today = np.array([t.toordinal() for t in local])[zone]
    offset = np.array([t.utcoffset().total_seconds() / 3600 for t in local])[zone]
    total = {k: np.zeros(len(zone), np.float32) for k in ("td", "td_n", "wspd", "wspd_n", "sky", "sky_n", "sky_all", "sky_all_n", "qpf")}
    hi, lo, pop, seen = (np.full(len(zone), v, np.float32) for v in (-999, 999, 0, 0))
    near, newest = None, None
    this_hour = now.replace(minute=0, second=0, microsecond=0)
    for day in np.unique(today):
        mine = today == day
        midnight = dt.datetime.combine(dt.date.fromordinal(int(day)), dt.time(), UTC)
        first = midnight - int(offset[mine].max()) * HOUR
        last = midnight + dt.timedelta(hours=23 - int(offset[mine].min()))

        def fetch(element):
            """[(from, to, that issue's hours)] covering the day, and when the latest issue came out."""
            found = {}
            for d in sorted({midnight.date(), now.date()}):
                found.update(issues(region, element, d))
            found = {t: key for t, key in found.items() if t <= now}
            if not found:
                raise RuntimeError(f"no {element} forecast for {region}")
            latest = max(found)
            early = [t for t in found if t <= midnight + dt.timedelta(hours=4, minutes=55)]
            early = max(early) if early else min(found)
            # Each hour from one issue only: the early one until now, the latest from now on.
            plan = [(early, first, this_hour), (latest, this_hour + HOUR, last)] if early != latest else [(latest, first, last)]
            plan = [(issue, a, min(b, last)) for issue, a, b in plan if a <= min(b, last)]
            return [(a, b, hours_of(found[issue], element, a, b)) for issue, a, b in plan], latest

        with cf.ThreadPoolExecutor(len(ELEMENTS)) as pool:
            fetched = dict(zip(ELEMENTS, pool.map(fetch, ELEMENTS)))
        newest = max(newest or fetched["temp"][1], fetched["temp"][1])
        for element, (parts, _) in fetched.items():
            for a, b, hours in parts:
                for start, span, raw in hours:
                    if near is None:
                        v, glat, glon = decode(raw, True)
                        dist, near = cKDTree(xyz(glat, glon)).query(xyz(lat, lon), workers=-1)
                        far = dist > 8
                    else:
                        v = decode(raw)
                    v = v[near]
                    v[far] = np.nan
                    ok = mine & ~np.isnan(v)
                    for h in range(span):
                        t = start + h * HOUR
                        if not a <= t <= b:
                            continue
                        here = np.floor((t.toordinal() * 24 + t.hour + offset) / 24) == today
                        w = ok & here
                        if element == "temp":
                            hi[w] = np.maximum(hi[w], v[w])
                            lo[w] = np.minimum(lo[w], v[w])
                            seen[w] += 1
                        elif element == "pop12":
                            pop[w] = np.maximum(pop[w], v[w])
                        elif element == "qpf":
                            total["qpf"][w] += v[w] / span
                        else:
                            if element == "sky":  # daytime clouds, or all day's where the sun never rises
                                total["sky_all"][w] += v[w]
                                total["sky_all_n"][w] += 1
                                w = w & sun_up(t + HOUR / 2, lat, lon)
                            total[element][w] += v[w]
                            total[element + "_n"][w] += 1
    f = lambda k: (k - 273.15) * 1.8 + 32
    with np.errstate(all="ignore"):
        dew = total["td"] / total["td_n"]
        wind = total["wspd"] / total["wspd_n"] * 2.236936
        sky = np.where(total["sky_n"] > 0, total["sky"] / total["sky_n"], total["sky_all"] / total["sky_all_n"])
        # The forecast amount already allows for the chance it stays dry; the score wants the amount if it rains.
        rain = np.where(pop > 0, total["qpf"] / (pop / 100), 0)
        score = day_score(f(hi), f(lo), f(dew), pop, rain, sky, wind)
    score[seen < 8] = np.nan
    grid = np.full((rows, cols), np.nan, np.float32)
    grid[at] = score
    print(region, "score", newest.strftime("%H:%M"), f"{rows}x{cols}", np.nanpercentile(score, [0, 10, 50, 90, 100]).round())
    return grid, newest


# ---------- air quality ----------

PM25 = ([0, 9, 9.1, 35.4, 35.5, 55.4, 55.5, 125.4, 125.5, 225.4, 225.5, 325.4], [0, 50, 51, 100, 101, 150, 151, 200, 201, 300, 301, 500])
OZONE = ([0, 54, 55, 70, 71, 85, 86, 105, 106, 200], [0, 50, 51, 100, 101, 150, 151, 200, 201, 300])


def monitors(now):
    """(time, {pollutant: (latitudes, longitudes, AQIs)}) from the newest hourly file."""
    for back in range(1, MAX_MONITOR_AGE_H + 1):
        t = now.replace(minute=0, second=0, microsecond=0) - back * HOUR
        try:
            text = get(f"{AIRNOW}/airnow/{t:%Y}/{t:%Y%m%d}/HourlyAQObs_{t:%Y%m%d%H}.dat").decode("utf-8", "replace")
        except urllib.error.HTTPError as err:
            if err.code in (403, 404):
                continue
            raise
        rows = list(csv.DictReader(io.StringIO(text)))
        out = {}
        for name, col in (("pm25", "PM25_AQI"), ("ozone", "OZONE_AQI"), ("pm10", "PM10_AQI")):
            got = [(float(r["Latitude"]), float(r["Longitude"]), float(r[col])) for r in rows if (r.get(col) or "").strip() and float(r[col]) >= 0]
            out[name] = np.array(got, float).reshape(-1, 3).T
        if out["pm25"].shape[1] >= 300:  # a file still being filled has only a few
            return t, out
    raise RuntimeError("no recent monitor file")


def model(now, when):
    """NOAA's forecast for the monitors' hour as AQI: {pollutant: (values, latitudes, longitudes)}, or None."""
    for back in range(3):
        d = now - dt.timedelta(days=back)
        for run in ("12", "06"):
            base = f"{MODEL}/AQMv7/CS/{d:%Y%m%d}/{run}/aqm.t{run}z."
            start = dt.datetime.strptime(f"{d:%Y%m%d}{run}", "%Y%m%d%H").replace(tzinfo=UTC)
            if start > when - 2 * HOUR:
                continue
            try:
                out = {}
                for name, file, (conc, aqi), hours, lead, want in (
                    ("pm25", "ave_1hr_pm25_bc", PM25, 3, 1, when),
                    ("ozone", "ave_8hr_o3_bc", OZONE, 1, 8, max(when + 3 * HOUR, start + 8 * HOUR)),
                ):
                    url = f"{base}{file}.{d:%Y%m%d}.227.grib2"
                    found = messages(url)
                    # One message an hour: the first is for `lead` hours after the run.
                    middle = round((want - start) / HOUR) - lead
                    raws = [get(url, (a, a + n - 1)) for a, n in found[max(0, middle - hours // 2) : middle + hours // 2 + 1]]
                    if middle < 0 or not raws or abs(end_time(raws[len(raws) // 2]) - want) > 2 * HOUR:
                        raise RuntimeError(f"unexpected hours in {url}")
                    fields = [decode(raw, True) for raw in raws]
                    v = np.mean([x[0] for x in fields], 0)
                    out[name] = (np.interp(v, conc, aqi), fields[0][1], fields[0][2])
                return out
            except urllib.error.HTTPError as err:
                if err.code not in (403, 404):
                    raise
    return None


def spread(sites, to, reach, power_km=4):
    """The 8 nearest monitors' values at each point, nearer ones counting more, none past reach km.
    Returns (value, how much to trust it 0 to 1, distance to the nearest)."""
    d, k = cKDTree(xyz(sites[0], sites[1])).query(to, k=8, workers=-1)
    w = np.where(d < reach, (1 - np.minimum(d, reach) / reach) ** 2 / (d**2 + power_km**2), 0)
    s = w.sum(1)
    v = np.where(s > 0, (w * sites[2][k]).sum(1) / np.where(s > 0, s, 1), 0)
    return v, np.clip(1 - d[:, 0] / reach, 0, 1), d[:, 0]


def region_aqi(region, r, sites, bg):
    rows, cols, at, lat, lon, _ = cells(region, r)
    to = xyz(lat, lon)
    best = np.full(len(lat), np.nan)
    for name in ("pm25", "ozone", "pm10"):
        s = sites[name]
        if s.shape[1] < 8:
            continue
        if bg and name in bg:
            v, glat, glon = bg[name]
            tree = cKDTree(xyz(glat, glon))
            d, k = tree.query(xyz(s[0], s[1]))
            near = (d < 8) & ~np.isnan(v[k])
            off = np.stack([s[0][near], s[1][near], s[2][near] - v[k][near]])
            d, k = tree.query(to, workers=-1)
            fix, trust, nearest = spread(off, to, MONITOR_KM)
            out = np.maximum(0, np.where(d < 8, v[k], np.nan) + fix * trust)
            best = np.fmax(best, out)
            continue
        else:
            # PM10 is coarse dust: it says little about places far from its monitor, so it fades out by 50 km.
            out, trust, nearest = spread(s, to, 50 if name == "pm10" else MONITOR_KM)
            if name == "pm10":
                out = out * trust
            best = np.fmax(best, np.where(nearest < (50 if name == "pm10" else MONITOR_KM), out, np.nan))
    grid = np.full((rows, cols), np.nan, np.float32)
    grid[at] = best
    print(region, "aqi", np.nanpercentile(best, [0, 10, 50, 90, 100]).round() if (~np.isnan(best)).any() else "none")
    return grid


# ---------- output ----------

def save(dest, layer, grids, time, stamp):
    """The regions stacked into one picture; returns its entry for live-day.json."""
    top = float(max(np.nanmax(g) for g in grids.values() if (~np.isnan(g)).any()))
    step = max(0.4, np.ceil(top / 254 * 1000) / 1000)
    y, regions = 0, {}
    img = np.zeros((sum(g.shape[0] for g in grids.values()), max(g.shape[1] for g in grids.values())), np.uint8)
    for region, g in grids.items():
        code = np.where(np.isnan(g), 0, np.rint(np.nan_to_num(g) / step) + 1)
        img[y : y + g.shape[0], : g.shape[1]] = np.clip(code, 0, 255)
        regions[region] = {"rows": g.shape[0], "cols": g.shape[1], "y": y}
        y += g.shape[0]
    name = f"{layer}-{stamp}"
    Image.fromarray(img).save(os.path.join(dest, name + ".png"))
    return {"file": name, "min": 0, "step": step, "time": int(time.timestamp() * 1000), "regions": regions}


def scores(regions, now):
    names = json.load(open(os.path.join(HERE, "timezones", "names.json")))
    grids, times = {}, []
    with cf.ProcessPoolExecutor(4) as pool:
        jobs = {k: pool.submit(region_score, k, r, now, names) for k, r in regions.items()}
        for k, job in jobs.items():
            try:
                grids[k], t = job.result()
                times.append(t)
            except Exception:
                if k == "conus":
                    raise
                traceback.print_exc()
    return grids, times[0]


def air(regions, now):
    when, sites = monitors(now)
    try:
        bg = model(now, when)
    except Exception:
        traceback.print_exc()
        bg = None
    print("monitors", when, {k: v.shape[1] for k, v in sites.items()}, "with model" if bg else "without model")
    return {k: region_aqi(k, r, sites, bg if k == "conus" else None) for k, r in regions.items()}, when


def main():
    dest, only = sys.argv[1], sys.argv[2:]
    os.makedirs(dest, exist_ok=True)
    regions = json.load(open(os.path.join(MAP, "meta.json")))["regions"]
    now = dt.datetime.now(UTC)
    layers = {}
    todo = [(layer, make) for layer, make in (("score", scores), ("aqi", air)) if not only or layer in only]
    for layer, make in todo:
        try:
            layers[layer] = save(dest, layer, *make(regions, now), f"{now:%Y%m%d%H%M}")
        except Exception:
            traceback.print_exc()
    if not layers:
        sys.exit("nothing could be built")
    json.dump({"time": int(now.timestamp() * 1000), "layers": layers}, open(os.path.join(dest, "live-day.json"), "w"))
    # A failed layer fails the run after the other is saved, so it shows up; the workflow uploads either way.
    sys.exit(0 if len(layers) == len(todo) else 3)


if __name__ == "__main__":
    main()
