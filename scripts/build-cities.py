"""Builds public/data/cities.json: the largest US cities, each with one representative zip code.
The leaderboard's nightly job loads these first. Run from the repo root:

    python3 scripts/build-cities.py [count]

Sources (US Census Bureau, public domain):
- City population estimates, July 2023 (sub-est2023.csv)
- 2024 Gazetteer place and ZCTA files (internal points)
- 2020 ZCTA-to-place relationship file
For each city it picks the zip code, among those that overlap the city, whose center is nearest
the city's own center. Zips must also exist in public/data/zips.
"""
import csv, io, json, math, os, sys, urllib.request, zipfile

COUNT = int(sys.argv[1]) if len(sys.argv) > 1 else 300
CACHE = "/tmp/census"
URLS = {
    "sub-est2023.csv": "https://www2.census.gov/programs-surveys/popest/datasets/2020-2023/cities/totals/sub-est2023.csv",
    "2024_Gaz_place_national.txt": "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_place_national.zip",
    "2024_Gaz_zcta_national.txt": "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_zcta_national.zip",
    "tab20_zcta520_place20_natl.txt": "https://www2.census.gov/geo/docs/maps-data/data/rel2020/zcta520/tab20_zcta520_place20_natl.txt",
}
STATES = {"Alabama": "AL", "Alaska": "AK", "Arizona": "AZ", "Arkansas": "AR", "California": "CA", "Colorado": "CO",
    "Connecticut": "CT", "Delaware": "DE", "District of Columbia": "DC", "Florida": "FL", "Georgia": "GA", "Hawaii": "HI",
    "Idaho": "ID", "Illinois": "IL", "Indiana": "IN", "Iowa": "IA", "Kansas": "KS", "Kentucky": "KY", "Louisiana": "LA",
    "Maine": "ME", "Maryland": "MD", "Massachusetts": "MA", "Michigan": "MI", "Minnesota": "MN", "Mississippi": "MS",
    "Missouri": "MO", "Montana": "MT", "Nebraska": "NE", "Nevada": "NV", "New Hampshire": "NH", "New Jersey": "NJ",
    "New Mexico": "NM", "New York": "NY", "North Carolina": "NC", "North Dakota": "ND", "Ohio": "OH", "Oklahoma": "OK",
    "Oregon": "OR", "Pennsylvania": "PA", "Rhode Island": "RI", "South Carolina": "SC", "South Dakota": "SD",
    "Tennessee": "TN", "Texas": "TX", "Utah": "UT", "Vermont": "VT", "Virginia": "VA", "Washington": "WA",
    "West Virginia": "WV", "Wisconsin": "WI", "Wyoming": "WY"}


def path(name):
    p = os.path.join(CACHE, name)
    if not os.path.exists(p):
        os.makedirs(CACHE, exist_ok=True)
        data = urllib.request.urlopen(URLS[name]).read()
        if URLS[name].endswith(".zip"):
            zipfile.ZipFile(io.BytesIO(data)).extractall(CACHE)
        else:
            open(p, "wb").write(data)
    return p


# Census names that aren't what people call the city (same as build-places.py and build-zips.py).
RENAMES = {
    "Urban Honolulu": "Honolulu", "Augusta-Richmond County": "Augusta", "Athens-Clarke County": "Athens",
    "Macon-Bibb County": "Macon", "Lexington-Fayette": "Lexington", "Boise City": "Boise",
    "San Buenaventura (Ventura)": "Ventura",
}


def clean(name):
    for suffix in (" city and borough", " urban county", " consolidated government (balance)", " metropolitan government (balance)",
                   " unified government (balance)", " (balance)", " municipality", " city", " town", " village", " CDP"):
        if name.endswith(suffix):
            name = name[: -len(suffix)]
    name = name.split("-")[0] if name.startswith("Nashville-Davidson") else name.split("/")[0]
    return RENAMES.get(name, name)


def main():
    places = []
    with open(path("sub-est2023.csv"), encoding="latin-1") as f:
        for r in csv.DictReader(f):
            if r["SUMLEV"] == "162" and r["STNAME"] in STATES:
                places.append((int(r["POPESTIMATE2023"]), r["STATE"] + r["PLACE"], clean(r["NAME"]), STATES[r["STNAME"]]))
    places.sort(reverse=True)

    centers = {}
    with open(path("2024_Gaz_place_national.txt")) as f:
        for r in csv.DictReader(f, delimiter="\t"):
            r = {k.strip(): v.strip() for k, v in r.items()}
            centers[r["GEOID"]] = (float(r["INTPTLAT"]), float(r["INTPTLONG"]))
    zcenters = {}
    with open(path("2024_Gaz_zcta_national.txt")) as f:
        for r in csv.DictReader(f, delimiter="\t"):
            r = {k.strip(): v.strip() for k, v in r.items()}
            zcenters[r["GEOID"]] = (float(r["INTPTLAT"]), float(r["INTPTLONG"]))
    overlap = {}
    with open(path("tab20_zcta520_place20_natl.txt"), encoding="utf-8-sig") as f:
        for r in csv.DictReader(f, delimiter="|"):
            if r["GEOID_ZCTA5_20"] and r["GEOID_PLACE_20"]:
                overlap.setdefault(r["GEOID_PLACE_20"], []).append(r["GEOID_ZCTA5_20"])

    shards = {}
    def known(zip_):
        pre = zip_[:3]
        if pre not in shards:
            p = f"public/data/zips/{pre}.json"
            shards[pre] = json.load(open(p)) if os.path.exists(p) else {}
        return shards[pre].get(zip_)

    out = []
    for pop, geoid, name, st in places:
        if len(out) >= COUNT:
            break
        c = centers.get(geoid)
        zips = [z for z in overlap.get(geoid, []) if z in zcenters and known(z)]
        if not c or not zips:
            continue
        lat0, lon0 = c
        dist = lambda z: math.hypot(zcenters[z][0] - lat0, (zcenters[z][1] - lon0) * math.cos(math.radians(lat0)))
        z = min(zips, key=dist)
        out.append([z, name, st, pop])
    with open("public/data/cities.json", "w") as f:
        f.write("[\n" + ",\n".join(json.dumps(r) for r in out) + "\n]\n")
    print(f"wrote {len(out)} cities")
    write_live(out, known)


# The live map's cities, with their zip's location, so the Worker reads one file instead of a zip
# shard per city (that many reads overran the Worker's subrequest limit).
LIVE_COUNT = 150

def write_live(cities, known):
    rows = []
    for z, name, st, _ in cities[:LIVE_COUNT]:
        lat, lon = known(z)[:2]
        rows.append([z, name, st, round(lat, 3), round(lon, 3)])
    with open("public/data/live-cities.json", "w") as f:
        f.write("[\n" + ",\n".join(json.dumps(r) for r in rows) + "\n]\n")
    print(f"wrote {len(rows)} live-map cities")


if __name__ == "__main__":
    main()
