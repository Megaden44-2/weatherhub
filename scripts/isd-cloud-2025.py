#!/usr/bin/env python3
"""isd-cloud-2025.py <USAFWBAN> <outdir>: one ISD station's 2025 daily mean ceilometer cloud cover (%), as 365
bytes (255 = no value), local standard time from the station's longitude, a day needing 12+ hourly reports.
build-cloud-2025.py packs these into public/data/noaa/cloud2025.bin, which /api/recent uses to match this
year's airport cloud to the ERA5 cloud the typical year uses (worker/noaa.js recentDaily)."""
import sys, os, csv, io, datetime, urllib.request
sid, out = sys.argv[1], sys.argv[2]
dest = os.path.join(out, sid + ".bin")
if os.path.exists(dest): sys.exit()
COV = {"0": 0, "1": 19, "2": 44, "3": 75, "4": 100, "5": 100}  # same as isd-station.py
res = bytearray([255] * 365)
try:
    data = urllib.request.urlopen(f"https://noaa-global-hourly-pds.s3.amazonaws.com/2025/{sid}.csv", timeout=120).read().decode()
except Exception:
    data = ""
days = {}
for row in csv.DictReader(io.StringIO(data)):
    if row.get("REPORT_TYPE", "").strip() not in ("FM-15", "FM-16"): continue
    cs = [COV.get((row.get(g) or "")[:1]) for g in ("GD1", "GD2", "GD3", "GD4")]
    cs = [c for c in cs if c is not None]
    if not cs: continue
    try:
        t = datetime.datetime.fromisoformat(row["DATE"]) + datetime.timedelta(hours=round(float(row["LONGITUDE"]) / 15))
    except Exception:
        continue
    if t.year != 2025: continue
    days.setdefault(t.timetuple().tm_yday - 1, {})[t.hour] = max(cs)
for d, h in days.items():
    if len(h) >= 12: res[d] = round(sum(h.values()) / len(h))
open(dest, "wb").write(bytes(res))
