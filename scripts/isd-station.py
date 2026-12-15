#!/usr/bin/env python3
"""isd-station.py <USAFWBAN> <lon> <outdir>: one ISD station, 2016-2025 hourly -> daily npz (used by build-noaa.py).
Daily: tmax/tmin (hourly max/min, °C), app (max hourly apparent temperature), dew (mean), wind (mean km/h),
cloud (mean ceilometer cover %), pr (sum of hourly FM-15 rain, mm). Local standard time from longitude.
A day needs 18+ hours of temperature, 12+ of wind / cloud, 18+ of rain reports."""
import sys, os, io, urllib.request, datetime, numpy as np, pandas as pd
sid, lon, out = sys.argv[1], float(sys.argv[2]), sys.argv[3]
dest = os.path.join(out, sid + ".npz")
if os.path.exists(dest): sys.exit()
off = int(round(lon / 15))
START = datetime.date(2016, 1, 1); N = (datetime.date(2025, 12, 31) - START).days + 1
COLS = ["DATE", "REPORT_TYPE", "TMP", "DEW", "WND", "AA1", "GD1", "GD2", "GD3", "GD4"]
frames = []
for y in range(2016, 2026):
    url = f"https://noaa-global-hourly-pds.s3.amazonaws.com/{y}/{sid}.csv"
    for attempt in range(3):
        try:
            data = urllib.request.urlopen(url, timeout=60).read(); break
        except urllib.error.HTTPError as e:
            data = None; break
        except Exception:
            data = None
    if not data: continue
    df = pd.read_csv(io.BytesIO(data), usecols=lambda c: c in COLS, dtype=str, keep_default_na=False)
    frames.append(df)
if not frames:
    np.savez(dest, empty=1); sys.exit()
df = pd.concat(frames)
df = df[df["REPORT_TYPE"].str.strip().isin(["FM-15", "FM-16", "AUTO", "FM-12"])]
for c in COLS:
    if c not in df: df[c] = ""
def num(s, a, b, miss, scale):
    v = pd.to_numeric(s.str.slice(a, b), errors="coerce")
    v[v == miss] = np.nan
    return v / scale
t = num(df["TMP"].fillna("+9999"), 0, 5, 9999, 10)
d = num(df["DEW"].fillna("+9999"), 0, 5, 9999, 10)
w = num(df["WND"].fillna("999,9,9,9999,9"), 8, 12, 9999, 10) * 3.6
cov = None
COV = {"0": 0, "1": 19, "2": 44, "3": 75, "4": 100, "5": 100}
cs = [df[g].fillna("").str.slice(0, 1).map(COV) for g in ["GD1", "GD2", "GD3", "GD4"]]
cov = pd.concat(cs, axis=1).max(axis=1)
# hourly precip: AA1 period 01 hour
aa = df["AA1"].fillna("")
per = pd.to_numeric(aa.str.slice(0, 2), errors="coerce")
dep = pd.to_numeric(aa.str.slice(3, 7), errors="coerce")
dep[(dep == 9999) | (per != 1) | (df["REPORT_TYPE"].str.strip() != "FM-15").values] = np.nan
dep = dep / 10
when = pd.to_datetime(df["DATE"], errors="coerce") + pd.Timedelta(hours=off)
day = ((when - pd.Timestamp(START)).dt.days).values
e = 6.105 * np.exp(17.27 * d / (237.7 + d))
app = t + 0.33 * e - 0.70 * (w.fillna(0) / 3.6) - 4.0
g = pd.DataFrame({"day": day, "t": t.values, "app": app.values, "d": d.values, "w": w.values, "c": cov.values, "p": dep.values,
                  "hour": when.dt.hour.values})
g = g[(g.day >= 0) & (g.day < N)]
# one obs per hour for counting
agg = g.groupby("day").agg(tmax=("t", "max"), tmin=("t", "min"), app=("app", "max"), dew=("d", "mean"), wind=("w", "mean"),
                          cloud=("c", "mean"), pr=("p", "sum"), nt=("t", "count"), nh=("hour", "nunique"), nw=("w", "count"),
                          nc=("c", "count"), np_=("p", "count"))
arr = {k: np.full(N, np.nan, np.float32) for k in ["tmax", "tmin", "app", "dew", "wind", "cloud", "pr"]}
ok = agg.nh >= 18
for k in ["tmax", "tmin", "app", "dew"]:
    arr[k][agg.index[ok]] = agg[k][ok]
okw = ok & (agg.nw >= 12)
arr["wind"][agg.index[okw]] = agg["wind"][okw]
okc = ok & (agg.nc >= 12)
arr["cloud"][agg.index[okc]] = agg["cloud"][okc]
okp = ok & (agg.np_ >= 18)
arr["pr"][agg.index[okp]] = agg["pr"][okp]
np.savez_compressed(dest, **arr)
