"""Builds public/data/places/: every US city, town and Census-designated place, for searching by name.
Run from the repo root:

    python3 scripts/build-places.py

Sources (US Census Bureau, public domain):
- 2024 Gazetteer place and ZCTA files (names, internal points)
- 2020 ZCTA-to-place relationship file
- ACS 2019-2023 5-year table B01003 (total population of every place, including CDPs)

Each place gets one zip code: among the zips that overlap it, the one whose center is nearest the
place's own center (the same rule as build-cities.py), else the nearest zip anywhere.
Zips must exist in public/data/zips.

Output: one file per 2-letter prefix of the searchable name, e.g. public/data/places/se.json:
  [["Seattle","WA","98121",741440,"seattle"], ...]
Rows are [name, state, zip, population, key], biggest first. key is the lowercase ASCII name
used for matching; other spellings ("saint louis" for "St. Louis", "nyc") get their own row.
"""
import csv, io, json, math, os, re, shutil, unicodedata, urllib.request, zipfile

CACHE = "/tmp/census"
URLS = {
    "2024_Gaz_place_national.txt": "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_place_national.zip",
    "2024_Gaz_zcta_national.txt": "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_zcta_national.zip",
    "tab20_zcta520_place20_natl.txt": "https://www2.census.gov/geo/docs/maps-data/data/rel2020/zcta520/tab20_zcta520_place20_natl.txt",
    "acsdt5y2023-b01003.dat": "https://www2.census.gov/programs-surveys/acs/summary_file/2023/table-based-SF/data/5YRData/acsdt5y2023-b01003.dat",
}
OUT = "public/data/places"

# Census place names end in a legal type ("Seattle city", "Bethesda CDP"); drop it.
SUFFIXES = (" city and borough", " urban county", " consolidated government (balance)",
            " metropolitan government (balance)", " unified government (balance)", " metro government (balance)",
            " (balance)", " city", " town", " village", " borough", " CDP", " municipality", " zona urbana",
            " comunidad", " township", " plantation", " corporation")
RENAMES = {
    "Nashville-Davidson": "Nashville", "Urban Honolulu": "Honolulu", "Augusta-Richmond County": "Augusta",
    "Athens-Clarke County": "Athens", "Macon-Bibb County": "Macon", "Lexington-Fayette": "Lexington",
    "Louisville/Jefferson County": "Louisville", "Butte-Silver Bow": "Butte", "Indianapolis city": "Indianapolis",
    "Boise City": "Boise", "San Buenaventura (Ventura)": "Ventura", "El Paso de Robles (Paso Robles)": "Paso Robles",
}
# Nicknames people type, as extra search keys for that place.
NICKNAMES = {
    ("Los Angeles", "CA"): ["la"], ("New York", "NY"): ["nyc", "new york city"], ("San Francisco", "CA"): ["sf"],
    ("Washington", "DC"): ["dc", "washington dc"], ("Philadelphia", "PA"): ["philly"], ("Ventura", "CA"): ["san buenaventura"],
    ("Paso Robles", "CA"): ["el paso de robles"], ("Boise", "ID"): ["boise city"],
}
# New York City's boroughs aren't Census places, but people search for them. Zips near each one's middle.
BOROUGHS = [["Manhattan", "NY", "10001", 1597451], ["Brooklyn", "NY", "11201", 2561225], ["Queens", "NY", "11415", 2252196],
            ["Bronx", "NY", "10451", 1356476], ["Staten Island", "NY", "10314", 490687]]
# Other spellings people type: "St. Louis" is also found as "saint louis", and so on.
ALIASES = [(r"^st\.? ", "saint "), (r"^saint ", "st "), (r"^ste\.? ", "sainte "), (r"^mt\.? ", "mount "),
           (r"^mount ", "mt "), (r"^ft\.? ", "fort "), (r"^fort ", "ft ")]


def path(name):
    p = os.path.join(CACHE, name)
    if not os.path.exists(p):
        os.makedirs(CACHE, exist_ok=True)
        print("downloading", URLS[name])
        data = urllib.request.urlopen(URLS[name]).read()
        if URLS[name].endswith(".zip"):
            zipfile.ZipFile(io.BytesIO(data)).extractall(CACHE)
        else:
            open(p, "wb").write(data)
    return p


def clean(name):
    """Returns (shown name, other names): "Matamoras (New Matamoras)" -> ("Matamoras", ["New Matamoras"])."""
    for suffix in SUFFIXES:
        if name.endswith(suffix):
            name = name[: -len(suffix)]
            break
    name = RENAMES.get(name, name)
    other = []
    m = re.fullmatch(r"(.+) \((.+)\)", name)
    if m:
        name, other = m[1], [m[2]]
    return name.split("/")[0], other


def key(name):
    """Lowercase ASCII, letters, digits and single spaces only: "Coeur d'Alene" -> "coeur dalene"."""
    s = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode().lower()
    s = s.replace("'", "").replace(".", "")
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


def main():
    pop = {}
    with open(path("acsdt5y2023-b01003.dat")) as f:
        for line in f:
            if line.startswith("1600000US"):
                geo, est, _ = line.rstrip("\n").split("|")
                pop[geo[9:]] = int(est) if est.lstrip("-").isdigit() and int(est) > 0 else 0

    def rows(name):
        with open(path(name), encoding="utf-8-sig") as f:
            for r in csv.DictReader(f, delimiter="\t"):
                yield {k.strip(): (v or "").strip() for k, v in r.items()}

    places = [(r["GEOID"], *clean(r["NAME"]), r["USPS"], float(r["INTPTLAT"]), float(r["INTPTLONG"]))
              for r in rows("2024_Gaz_place_national.txt")]
    zcenters = {r["GEOID"]: (float(r["INTPTLAT"]), float(r["INTPTLONG"])) for r in rows("2024_Gaz_zcta_national.txt")}
    overlap = {}
    with open(path("tab20_zcta520_place20_natl.txt"), encoding="utf-8-sig") as f:
        for r in csv.DictReader(f, delimiter="|"):
            if r["GEOID_ZCTA5_20"] and r["GEOID_PLACE_20"]:
                overlap.setdefault(r["GEOID_PLACE_20"], []).append(r["GEOID_ZCTA5_20"])

    shards = {}
    def known(z):
        pre = z[:3]
        if pre not in shards:
            p = f"public/data/zips/{pre}.json"
            shards[pre] = json.load(open(p)) if os.path.exists(p) else {}
        return z in shards[pre]
    all_zips = [z for z in zcenters if known(z)]

    best = {}  # (key, state) -> row; keeps the biggest place when two share a name in one state
    for geoid, name, other, st, lat0, lon0 in places:
        coslat = math.cos(math.radians(lat0))
        dist = lambda z: math.hypot(zcenters[z][0] - lat0, (zcenters[z][1] - lon0) * coslat)
        zips = [z for z in overlap.get(geoid, []) if z in zcenters and known(z)]
        if not zips:
            near = [z for z in all_zips if abs(zcenters[z][0] - lat0) < 0.5 and abs(zcenters[z][1] - lon0) < 0.5 / max(coslat, 0.2)]
            if not near:
                continue
            zips = near
        row = [name, st, min(zips, key=dist), pop.get(geoid, 0), other]
        k = key(name)
        if not k:
            continue
        if (k, st) not in best or best[(k, st)][3] < row[3]:
            best[(k, st)] = row

    for b in BOROUGHS:
        best[(key(b[0]), b[1])] = b + [[]]
    out = {}
    for (k, st), (*row, other) in best.items():
        keys = {k} | {key(o) for o in other} | set(NICKNAMES.get((row[0], st), []))
        for pat, rep in ALIASES:
            if re.match(pat, k):
                keys.add(re.sub(pat, rep, k))
        for kk in keys:
            prefix = kk.replace(" ", "")[:2]
            if len(prefix) == 2:
                out.setdefault(prefix, []).append(row + [kk])

    shutil.rmtree(OUT, ignore_errors=True)
    os.makedirs(OUT)
    total = 0
    for prefix, items in out.items():
        items.sort(key=lambda r: (-r[3], r[0], r[1]))
        with open(f"{OUT}/{prefix}.json", "w") as f:
            f.write("[\n" + ",\n".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) for r in items) + "\n]\n")
        total += len(items)
    print(f"wrote {len(best)} places ({total} rows with aliases) in {len(out)} files")


if __name__ == "__main__":
    main()
