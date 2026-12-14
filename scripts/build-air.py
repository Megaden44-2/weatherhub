"""Builds public/data/air.json: the typical air quality through the year at every EPA monitoring
station that measures ozone or fine particles. The Worker blends the 3 nearest stations for each
zip code (worker/air.js). Run from the repo root once a year, after EPA publishes the last year:

    python3 scripts/build-air.py [years]

Sources (public domain, https://aqs.epa.gov/aqsweb/airdata/download_files.html):
- Daily ozone (44201) and fine particle (88101 and 88502) summaries, one file per year, each with
  that day's AQI for every station. Ozone and fine particles set the AQI on almost every US day.
- Census 2024 Gazetteer counties, for state abbreviations.
Uses the last `years` complete years (default 10) that EPA has published.

A day's AQI at a station is the higher of its ozone and fine particle AQI, like EPA's own daily
AQI. Most stations measure only one of the two, so the other comes from the nearest stations that
measured it that day (up to 3 within 100 km, weighted by 1 / distance squared).

Output: { "years": [first, last], "stations": [[lat, lon, "Name County, ST", main pollutant,
          [mean AQI by month x12], [% good days by month x12], [unhealthy days by month x12]], ...] }
- "good" is an AQI of 50 or less; "unhealthy" is over 100 (unhealthy for sensitive groups or worse).
- The main pollutant is the one that most often sets the day's AQI.
"""
import array, collections, csv, datetime, io, json, math, os, sys, urllib.error, urllib.request, zipfile

YEARS = int(sys.argv[1]) if len(sys.argv) > 1 else 10
CACHE = "/tmp/airdata"
EPA = "https://aqs.epa.gov/aqsweb/airdata/"
GAZ = "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_counties_national.zip"
FILES = {"44201": "o3", "88101": "pm", "88502": "pm"}
NAMES = {"o3": "ozone", "pm": "fine particles"}
NEAR_KM = 100
MONTH_DAYS = [31, 28.25, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]


def fetch(url):
    name = os.path.join(CACHE, url.rsplit("/", 1)[1])
    if not os.path.exists(name):
        os.makedirs(CACHE, exist_ok=True)
        req = urllib.request.Request(url, headers={"User-Agent": "weatherhub-build"})
        with urllib.request.urlopen(req, timeout=600) as r:
            data = r.read()
        with open(name, "wb") as f:
            f.write(data)
    return name


def rows(url, **kw):
    z = zipfile.ZipFile(fetch(url))
    with z.open(z.namelist()[0]) as f:
        yield from csv.DictReader(io.TextIOWrapper(f, "utf-8", errors="replace"), **kw)


def km(a, b):
    r = math.pi / 180
    x = math.sin((b[0] - a[0]) * r / 2) ** 2 + math.cos(a[0] * r) * math.cos(b[0] * r) * math.sin((b[1] - a[1]) * r / 2) ** 2
    return 12742 * math.asin(math.sqrt(x))


def main():
    last = datetime.date.today().year - 1
    while True:
        try:
            fetch(f"{EPA}daily_44201_{last}.zip")
            break
        except urllib.error.HTTPError:
            last -= 1
    first = last - YEARS + 1
    start = datetime.date(first, 1, 1)
    ndays = (datetime.date(last, 12, 31) - start).days + 1
    month_of = [(start + datetime.timedelta(d)).month - 1 for d in range(ndays)]

    abbr = {}
    for row in rows(GAZ, delimiter="\t"):
        row = {k.strip(): v.strip() for k, v in row.items()}
        abbr[row["GEOID"][:2]] = row["USPS"]

    # series[(site, group)] = daily AQI + 1 (0 = no reading); site info = (lat, lon, label)
    series = {}
    info = {}
    for year in range(first, last + 1):
        for code, group in FILES.items():
            for row in rows(f"{EPA}daily_{code}_{year}.zip"):
                state = row["State Code"]
                if not state.isdigit() or (int(state) > 56 and state != "72") or not row["AQI"]:  # states, DC, Puerto Rico
                    continue
                try:
                    if float(row["Observation Percent"]) < 75:
                        continue
                    aqi = int(row["AQI"])
                    d = (datetime.date.fromisoformat(row["Date Local"]) - start).days
                except ValueError:
                    continue
                site = f'{state}-{row["County Code"]}-{row["Site Num"]}'
                if site not in info:
                    county = row["County Name"]
                    label = county if state == "72" or county.endswith(("Parish", "Borough", "city", "Area")) else f"{county} County"
                    info[site] = (float(row["Latitude"]), float(row["Longitude"]), f"{label}, {abbr.get(state, '')}")
                arr = series.get((site, group))
                if arr is None:
                    arr = series[(site, group)] = array.array("H", bytes(2 * ndays))
                arr[d] = max(arr[d], min(aqi, 999) + 1)
            print(year, code, len(info), file=sys.stderr)

    # Each station's nearest other stations measuring each pollutant, for filling in the one it lacks.
    by_group = {g: [s for (s, gg) in series if gg == g] for g in ("o3", "pm")}
    neighbors = {}
    for site in info:
        for g, sites in by_group.items():
            if (site, g) in series:
                continue
            near = sorted((km(info[site][:2], info[o][:2]), o) for o in sites if abs(info[o][0] - info[site][0]) < 1)
            neighbors[(site, g)] = [(dist, series[(o, g)]) for dist, o in near[:8] if dist <= NEAR_KM]

    def value(site, g, d):
        own = series.get((site, g))
        if own is not None:
            return own[d] - 1 if own[d] else None
        total = weight = 0
        used = 0
        for dist, arr in neighbors.get((site, g), []):
            if arr[d]:
                w = 1 / max(dist, 2) ** 2
                total += w * (arr[d] - 1)
                weight += w
                used += 1
                if used == 3:
                    break
        return total / weight if weight else None

    stations = []
    for site, (lat, lon, label) in sorted(info.items()):
        tot, n, good, bad = [0.0] * 12, [0] * 12, [0] * 12, [0] * 12
        sets = collections.Counter()
        o3, pm = series.get((site, "o3")), series.get((site, "pm"))
        for d in range(ndays):
            if not ((o3 and o3[d]) or (pm and pm[d])):
                continue  # the station itself measured nothing that day
            a, b = value(site, "o3", d), value(site, "pm", d)
            day = max(v for v in (a, b) if v is not None)
            m = month_of[d]
            tot[m] += day
            n[m] += 1
            good[m] += day <= 50
            bad[m] += day > 100
            sets["o3" if b is None or (a is not None and a >= b) else "pm"] += 1
        if any(c < 20 for c in n):
            continue  # not enough readings for a whole-year picture (seasonal or short-lived station)
        stations.append([
            round(lat, 3), round(lon, 3), label, NAMES[sets.most_common(1)[0][0]],
            [round(tot[m] / n[m]) for m in range(12)],
            [round(100 * good[m] / n[m]) for m in range(12)],
            [round(MONTH_DAYS[m] * bad[m] / n[m], 1) for m in range(12)],
        ])
    with open("public/data/air.json", "w") as f:
        json.dump({"years": [first, last], "stations": stations}, f, separators=(",", ":"))
    print(f"{len(stations)} stations, {first} to {last}", file=sys.stderr)


if __name__ == "__main__":
    main()
