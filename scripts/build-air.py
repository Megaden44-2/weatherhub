"""Builds public/data/air.json: the typical air quality through the year for every US county
with an EPA air monitor. Run from the repo root once a year, after EPA publishes the last year:

    python3 scripts/build-air.py [years]

Sources (public domain):
- EPA AirData daily AQI by county, one file per year (https://aqs.epa.gov/aqsweb/airdata/download_files.html)
- EPA AirData monitor site list (aqs_sites.zip), to place each county at its main monitor
- Census 2024 Gazetteer counties, as a fallback location
Uses the last `years` complete years (default 10) that EPA has published.

Output: { "years": [first, last], "counties": [[lat, lon, "Name County, ST", main pollutant,
          [mean AQI by month x12], [% good days by month x12], [unhealthy days by month x12]], ...] }
- "good" is an AQI of 50 or less; "unhealthy" is over 100 (unhealthy for sensitive groups or worse).
- The main pollutant is the one that most often sets the day's AQI.
"""
import csv, collections, datetime, io, json, os, sys, urllib.error, urllib.request, zipfile

YEARS = int(sys.argv[1]) if len(sys.argv) > 1 else 10
CACHE = "/tmp/airdata"
EPA = "https://aqs.epa.gov/aqsweb/airdata/"
GAZ = "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_counties_national.zip"
POLLUTANTS = {"Ozone": "ozone", "PM2.5": "fine particles", "PM10": "coarse dust", "NO2": "nitrogen dioxide",
              "CO": "carbon monoxide", "SO2": "sulfur dioxide"}
MONTH_DAYS = [31, 28.25, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]


def fetch(url):
    name = os.path.join(CACHE, url.rsplit("/", 1)[1])
    if not os.path.exists(name):
        os.makedirs(CACHE, exist_ok=True)
        req = urllib.request.Request(url, headers={"User-Agent": "weatherhub-build"})
        with urllib.request.urlopen(req, timeout=300) as r:
            data = r.read()
        with open(name, "wb") as f:
            f.write(data)
    return name


def zipped_text(url):
    z = zipfile.ZipFile(fetch(url))
    return z.read(z.namelist()[0]).decode("utf-8", "replace")


def main():
    # The newest complete year EPA has published.
    last = datetime.date.today().year - 1
    while True:
        try:
            fetch(f"{EPA}daily_aqi_by_county_{last}.zip")
            break
        except urllib.error.HTTPError:
            last -= 1
    first = last - YEARS + 1

    # FIPS -> AQI sum, readings, good days, unhealthy days (by month); pollutants; defining sites
    sums = collections.defaultdict(lambda: [[0] * 12, [0] * 12, [0] * 12, [0] * 12])
    pollutant = collections.defaultdict(collections.Counter)
    sites = collections.defaultdict(collections.Counter)
    names = {}
    for year in range(first, last + 1):
        for row in csv.DictReader(io.StringIO(zipped_text(f"{EPA}daily_aqi_by_county_{year}.zip"))):
            fips = row["State Code"].zfill(2) + row["County Code"].zfill(3)
            if not fips.isdigit() or int(fips[:2]) > 56:  # territories, Mexico, Canada
                continue
            try:
                aqi = int(row["AQI"])
                month = int(row["Date"][5:7]) - 1
            except ValueError:
                continue
            s = sums[fips]
            s[0][month] += aqi
            s[1][month] += 1
            s[2][month] += aqi <= 50
            s[3][month] += aqi > 100
            pollutant[fips][row["Defining Parameter"]] += 1
            sites[fips][row["Defining Site"]] += 1
            names[fips] = row["county Name"]
        print(year, len(sums), file=sys.stderr)

    site_loc = {}  # "SS-CCC-NNNN" -> (lat, lon)
    for row in csv.DictReader(io.StringIO(zipped_text(f"{EPA}aqs_sites.zip"))):
        try:
            key = f'{row["State Code"].zfill(2)}-{row["County Code"].zfill(3)}-{row["Site Number"].zfill(4)}'
            lat, lon = float(row["Latitude"]), float(row["Longitude"])
            if lat and lon:
                site_loc[key] = (lat, lon)
        except (ValueError, KeyError):
            pass
    gaz, abbr = {}, {}
    for row in csv.DictReader(io.StringIO(zipped_text(GAZ)), delimiter="\t"):
        row = {k.strip(): v.strip() for k, v in row.items()}
        gaz[row["GEOID"]] = (float(row["INTPTLAT"]), float(row["INTPTLONG"]))
        abbr[row["GEOID"][:2]] = row["USPS"]

    counties = []
    for fips, (tot, n, good, bad) in sorted(sums.items()):
        if any(c < 20 for c in n):
            continue  # seasonal monitors only: not enough for a whole-year picture
        loc = next((site_loc[s] for s, _ in sites[fips].most_common() if s in site_loc), None) or gaz.get(fips)
        if not loc:
            continue
        county = names[fips]
        label = county if county.endswith(("County", "Parish", "Borough", "city", "Area")) else f"{county} County"
        main_p = pollutant[fips].most_common(1)[0][0]
        counties.append([
            round(loc[0], 3), round(loc[1], 3), f"{label}, {abbr.get(fips[:2], '')}", POLLUTANTS.get(main_p, main_p),
            [round(tot[m] / n[m]) for m in range(12)],
            [round(100 * good[m] / n[m]) for m in range(12)],
            [round(MONTH_DAYS[m] * bad[m] / n[m], 1) for m in range(12)],
        ])
    with open("public/data/air.json", "w") as f:
        json.dump({"years": [first, last], "counties": counties}, f, separators=(",", ":"))
    print(f"{len(counties)} counties, {first} to {last}", file=sys.stderr)


if __name__ == "__main__":
    main()
