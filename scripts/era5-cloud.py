#!/usr/bin/env python3
"""era5-cloud.py YYYYMM outdir: daily mean ERA5 total cloud cover for one month (used by build-noaa.py).
Reads only the US part of NSF NCAR's ERA5 copy on AWS (HTTP range reads), days run 06 UTC to 06 UTC.
Writes outdir/YYYYMM.npy, uint8 %, shape (days, 221, 461): 72N..17N, 180E..295E at 0.25 degrees."""
import sys, os, calendar, numpy as np, fsspec, h5py
ym, out = sys.argv[1], sys.argv[2]
dest = os.path.join(out, ym + ".npy")
if os.path.exists(dest): sys.exit()
y, m = int(ym[:4]), int(ym[4:])
nd = calendar.monthrange(y, m)[1]
url = f"https://nsf-ncar-era5.s3.amazonaws.com/e5.oper.an.sfc/{ym}/e5.oper.an.sfc.128_164_tcc.ll025sc.{ym}0100_{ym}{nd:02d}23.nc"
fs = fsspec.filesystem("https", block_size=8 * 2**20)
with fs.open(url, "rb") as f:
    h = h5py.File(f, "r")
    tcc = h["TCC"][:, 72:293, 720:1181]  # (hours, 221, 461)
hours = tcc.shape[0]
days = np.full((nd, 221, 461), 255, np.uint8)
for d in range(nd):
    a, b = d * 24 + 6, min(d * 24 + 30, hours)
    days[d] = np.round(np.mean(tcc[a:b], axis=0) * 100).astype(np.uint8)
np.save(dest, days)
