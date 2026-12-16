#!/usr/bin/env python3
"""build-this-year.py: this year's daily dew point, cloud cover and wind at every station the site uses, from
NOAA's GHCN-hourly (GHCNh) airport records on AWS (s3://noaa-ghcnh-pds, updated daily, about 2 days behind).

NOAA's daily records (GHCN-Daily, which /api/recent fetches live) have no dew point or cloud cover, and about
4 in 10 airports send them no daily wind either. The hourly records have all three, but a year of them is
~40 MB of text per station, too much for the Worker per request, so a nightly GitHub Action
(.github/workflows/this-year.yml) runs this and commits:

  public/data/noaa/year.json  {"year": 2026, "through": "2026-12-12", "ids": [ISD ids, in file order]}
  public/data/noaa/year.bin   per station, 366 days x 3 int16: dew point (°C x10), cloud cover (%),
                              wind (km/h x10); -32768 = no value

Daily means in local standard time (from the station's longitude), one report per hour (the last), a day
needing 12+ hours with a value, like scripts/isd-station.py. Cloud cover is the most covered sky layer
(CLR 0, FEW 19, SCT 44, BKN 75, OVC/VV 100, the scale isd-station.py uses for ISD's GD codes). Only the
parquet columns needed are read, straight from S3.

Usage: python3 scripts/build-this-year.py [year]   (needs pyarrow)"""
import sys, os, csv, io, json, glob, datetime, urllib.request, concurrent.futures as cf
import numpy as np
import pyarrow.parquet as pq
import pyarrow.fs as pafs

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
OUT = os.path.join(ROOT, "public", "data", "noaa")
YEAR = int(sys.argv[1]) if len(sys.argv) > 1 else datetime.date.today().year
MISSING = -32768
COVER = {"CLR": 0, "SKC": 0, "FEW": 19, "SCT": 44, "BKN": 75, "OVC": 100, "VV": 100}
COLS = ["DATE", "LONGITUDE", "dew_point_temperature", "wind_speed",
        "sky_cover_summation_1", "sky_cover_summation_2", "sky_cover_summation_3"]


def station_ids():
    ids = set()
    for f in glob.glob(os.path.join(OUT, "zips", "*.json")):
        for info in json.load(open(f)).values():
            ids.update(i for i, _ in info[1])
    return sorted(ids)


def ghcnh_ids(isd_ids):
    """ISD id -> GHCNh id: the WBAN number for airports (USW000 + WBAN, RQW/VQW in Puerto Rico and the
    Virgin Islands), else the ICAO code from NOAA's station histories."""
    get = lambda url: urllib.request.urlopen(url, timeout=120).read().decode("utf-8", "replace")
    ghcnh = list(csv.DictReader(io.StringIO(get("https://noaa-ghcnh-pds.s3.amazonaws.com/hourly/doc/ghcnh-station-list.csv"))))
    known = {r["GHCN_ID"] for r in ghcnh}
    by_icao = {}
    for r in ghcnh:
        if r["ICAO"].strip():
            by_icao.setdefault(r["ICAO"].strip(), r["GHCN_ID"])
    hist = {r["USAF"] + r["WBAN"]: r for r in csv.DictReader(io.StringIO(get("https://noaa-isd-pds.s3.amazonaws.com/isd-history.csv")))}
    out = {}
    for i in isd_ids:
        wban = i[-5:]
        if wban != "99999":
            for pre in ("USW000", "RQW000", "VQW000"):
                if pre + wban in known:
                    out[i] = pre + wban
                    break
        if i not in out:
            icao = hist.get(i, {}).get("ICAO", "").strip()
            if icao in by_icao:
                out[i] = by_icao[icao]
    return out


def cover(*codes):
    best = None
    for c in codes:
        if c is None or c != c:
            continue
        v = COVER.get(str(c).split(":")[0].strip())
        if v is not None and (best is None or v > best):
            best = v
    return np.nan if best is None else best


def one(s3, gid):
    """366 x 3 int16 for one station, or None when it has no file this year."""
    path = f"noaa-ghcnh-pds/hourly/access/by-year/{YEAR}/parquet/GHCNh_{gid}_{YEAR}.parquet"
    try:
        f = pq.ParquetFile(path, filesystem=s3)
        names = set(f.schema_arrow.names)
        df = f.read(columns=[c for c in COLS if c in names]).to_pandas()
    except (FileNotFoundError, OSError):
        return None
    if df.empty:
        return None
    for c in COLS:
        if c not in df:
            df[c] = np.nan
    lon = float(df["LONGITUDE"].dropna().iloc[0]) if df["LONGITUDE"].notna().any() else -95.0
    t = np.array(df["DATE"], dtype="datetime64[m]") + np.timedelta64(round(lon / 15) * 60, "m")
    hour = t.astype("datetime64[h]")
    df["hour"] = hour
    df["cloud"] = [cover(a, b, c) for a, b, c in zip(df["sky_cover_summation_1"], df["sky_cover_summation_2"], df["sky_cover_summation_3"])]
    df["dew"] = df["dew_point_temperature"].astype(float)
    df["wind"] = df["wind_speed"].astype(float) * 3.6  # m/s -> km/h
    # The last report with a value in each hour, then daily means over hours.
    hourly = df.groupby("hour")[["dew", "cloud", "wind"]].last()
    day = hourly.index.values.astype("datetime64[D]")
    doy = (day - np.datetime64(f"{YEAR}-01-01")).astype(int)
    hourly["doy"] = doy
    hourly = hourly[(hourly["doy"] >= 0) & (hourly["doy"] < 366)]
    out = np.full((366, 3), MISSING, np.int16)
    for k, (col, scale) in enumerate([("dew", 10), ("cloud", 1), ("wind", 10)]):
        g = hourly.groupby("doy")[col].agg(["mean", "count"])
        g = g[g["count"] >= 12]
        out[g.index.values, k] = np.round(g["mean"].values * scale).astype(np.int16)
    return out


def main():
    ids = station_ids()
    gmap = ghcnh_ids(ids)
    print(f"{len(ids)} stations, {len(gmap)} with a GHCNh id", flush=True)
    s3 = pafs.S3FileSystem(anonymous=True, region="us-east-1")
    data = np.full((len(ids), 366, 3), MISSING, np.int16)
    with cf.ThreadPoolExecutor(24) as ex:
        futures = {ex.submit(one, s3, gmap[i]): k for k, i in enumerate(ids) if i in gmap}
        done = 0
        for fut in cf.as_completed(futures):
            r = fut.result()
            if r is not None:
                data[futures[fut]] = r
            done += 1
            if done % 200 == 0:
                print(done, "read", flush=True)
    have = data[:, :, 0] != MISSING
    last = int(np.max(np.where(have.any(axis=0))[0])) if have.any() else -1
    through = str(np.datetime64(f"{YEAR}-01-01") + np.timedelta64(last, "D")) if last >= 0 else None
    print(f"{int(have.any(axis=1).sum())} stations with data, through {through}", flush=True)
    data.astype("<i2").tofile(os.path.join(OUT, "year.bin"))
    json.dump({"year": YEAR, "through": through, "ids": ids}, open(os.path.join(OUT, "year.json"), "w"), separators=(",", ":"))


if __name__ == "__main__":
    main()
