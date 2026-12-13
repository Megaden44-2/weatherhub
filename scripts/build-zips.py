#!/usr/bin/env python3
"""Build the zip code lookup files in public/data/zips/.

Sources (US Census Bureau, public domain):
  - 2024 ZCTA Gazetteer: each zip code area's center latitude and longitude.
  - 2020 ZCTA-to-place and ZCTA-to-county relationship files: the city (or county)
    that covers most of each zip code's land, used for the "Seattle, WA" label.

Output: one JSON file per 3-digit zip prefix, e.g. public/data/zips/981.json:
  {"98101": [47.6114, -122.3305, "Seattle", "WA"], ...}

Usage:  python3 scripts/build-zips.py [download-dir]
Downloads the Census files into download-dir (default: a temp folder) if they are missing.
"""
import csv
import io
import json
import os
import sys
import tempfile
import urllib.request
import zipfile

GAZ_URL = "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_zcta_national.zip"
REL = "https://www2.census.gov/geo/docs/maps-data/data/rel2020/zcta520/"
PLACE_URL = REL + "tab20_zcta520_place20_natl.txt"
COUNTY_URL = REL + "tab20_zcta520_county20_natl.txt"

STATES = {
    "01": "AL", "02": "AK", "04": "AZ", "05": "AR", "06": "CA", "08": "CO", "09": "CT", "10": "DE",
    "11": "DC", "12": "FL", "13": "GA", "15": "HI", "16": "ID", "17": "IL", "18": "IN", "19": "IA",
    "20": "KS", "21": "KY", "22": "LA", "23": "ME", "24": "MD", "25": "MA", "26": "MI", "27": "MN",
    "28": "MS", "29": "MO", "30": "MT", "31": "NE", "32": "NV", "33": "NH", "34": "NJ", "35": "NM",
    "36": "NY", "37": "NC", "38": "ND", "39": "OH", "40": "OK", "41": "OR", "42": "PA", "44": "RI",
    "45": "SC", "46": "SD", "47": "TN", "48": "TX", "49": "UT", "50": "VT", "51": "VA", "53": "WA",
    "54": "WV", "55": "WI", "56": "WY", "72": "PR",
}

# Census place names end in a legal type ("Seattle city", "Bethesda CDP"); drop it.
PLACE_SUFFIXES = [
    " city and borough", " urban county", " consolidated government (balance)", " metropolitan government (balance)",
    " unified government (balance)", " metro government (balance)", " (balance)",
    " city", " town", " village", " borough", " CDP", " municipality", " zona urbana", " comunidad",
]

# Consolidated city-county names, shortened to what people call them.
RENAMES = {
    "Nashville-Davidson": "Nashville", "Urban Honolulu": "Honolulu", "Augusta-Richmond County": "Augusta",
    "Athens-Clarke County": "Athens", "Macon-Bibb County": "Macon", "Lexington-Fayette": "Lexington",
    "Louisville/Jefferson County": "Louisville", "Butte-Silver Bow": "Butte",
}


def fetch(url, folder):
    path = os.path.join(folder, url.rsplit("/", 1)[1])
    if not os.path.exists(path):
        print("downloading", url)
        urllib.request.urlretrieve(url, path)
    return path


def clean_place(name):
    for suffix in PLACE_SUFFIXES:
        if name.endswith(suffix):
            name = name[: -len(suffix)]
            break
    return RENAMES.get(name, name)


def best_names(path, clean):
    """Map zip -> (name, state) using the related area with the most shared land."""
    best = {}
    with open(path, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f, delimiter="|"):
            zcta = row["GEOID_ZCTA5_20"]
            if not zcta:
                continue
            geoid = row.get("GEOID_PLACE_20") or row.get("GEOID_COUNTY_20")
            name = row.get("NAMELSAD_PLACE_20") or row.get("NAMELSAD_COUNTY_20")
            if not geoid:
                continue
            land = int(row["AREALAND_PART"] or 0)
            state = STATES.get(geoid[:2])
            if not state:
                continue
            if zcta not in best or land > best[zcta][0]:
                best[zcta] = (land, clean(name), state)
    return {z: (n, s) for z, (_, n, s) in best.items()}


def main():
    folder = sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp()
    os.makedirs(folder, exist_ok=True)
    gaz_zip = fetch(GAZ_URL, folder)
    places = best_names(fetch(PLACE_URL, folder), clean_place)
    counties = best_names(fetch(COUNTY_URL, folder), lambda n: n)

    shards = {}
    missing_name = 0
    with zipfile.ZipFile(gaz_zip) as z:
        text = z.read(z.namelist()[0]).decode("utf-8")
    for row in csv.DictReader(io.StringIO(text), delimiter="\t"):
        row = {k.strip(): v.strip() for k, v in row.items()}
        zcta = row["GEOID"]
        name, state = places.get(zcta) or counties.get(zcta) or ("", "")
        if not name:
            missing_name += 1
        lat = round(float(row["INTPTLAT"]), 4)
        lon = round(float(row["INTPTLONG"]), 4)
        shards.setdefault(zcta[:3], {})[zcta] = [lat, lon, name, state]

    out = os.path.join(os.path.dirname(__file__), "..", "public", "data", "zips")
    os.makedirs(out, exist_ok=True)
    total = 0
    for prefix, entries in sorted(shards.items()):
        total += len(entries)
        with open(os.path.join(out, prefix + ".json"), "w") as f:
            json.dump(dict(sorted(entries.items())), f, separators=(",", ":"))
    print(f"wrote {total} zip codes in {len(shards)} files ({missing_name} without a name)")


if __name__ == "__main__":
    main()
