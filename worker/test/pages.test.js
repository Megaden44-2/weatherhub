// City guide pages, the sitemap and robots.txt, with KV, D1, the edge cache and outside services faked out.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../index.js";
import { DATA_VERSION, SCORE_VERSION } from "../climate.js";
import { DAILY_VARS } from "../climate.js";
import { bestMonths, cityPath, stretchText, visitSummary } from "../../public/visit.js";

const VERSION = `${SCORE_VERSION}.${DATA_VERSION}`; // board rows with today's scores
const PUBLIC = new URL("../../public/", import.meta.url);
let kv, cached, waits, upstreamCalls, boardRows;
const ctx = { waitUntil: (p) => waits.push(p) };

const env = {
  ASSETS: {
    async fetch(req) {
      const path = new URL(req.url ?? req).pathname.slice(1);
      try {
        return new Response(await readFile(new URL(path, PUBLIC)));
      } catch {
        return new Response("not found", { status: 404 });
      }
    },
  },
  CLIMATE: {
    get: async (k, type) => (kv.has(k) ? (type === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
    put: async (k, v) => kv.set(k, v),
  },
  DB: {
    prepare: (sql) => ({
      bind: () => ({ all: async () => ({ results: /FROM board/.test(sql) ? boardRows.map((r) => ({ version: VERSION, ...r })) : [] }), run: async () => ({}) }),
      run: async () => ({}),
      all: async () => ({ results: [] }),
    }),
  },
};

// A seasonal climate: warm in summer, cold in winter, wetter in spring.
function fakeArchive(url) {
  const u = new URL(url);
  const start = Date.parse(u.searchParams.get("start_date"));
  const end = Date.parse(u.searchParams.get("end_date"));
  const daily = { time: [] };
  for (const v of DAILY_VARS) daily[v] = [];
  for (let t = start; t <= end; t += 86400000) {
    const d = new Date(t);
    const season = -Math.cos(((d.getUTCMonth() * 30 + d.getUTCDate() - 15) / 365) * 2 * Math.PI); // -1 Jan, 1 Jul
    daily.time.push(d.toISOString().slice(0, 10));
    const v = {
      temperature_2m_max: 15 + 12 * season, temperature_2m_min: 5 + 10 * season, apparent_temperature_max: 15 + 12 * season,
      precipitation_sum: d.getUTCDate() % (season < 0 ? 2 : 6) === 0 ? 5 : 0, wind_speed_10m_mean: 12,
      dew_point_2m_mean: 5 + 8 * season, relative_humidity_2m_mean: 70, cloud_cover_mean: 50 - 25 * season,
      snowfall_sum: season < -0.8 && d.getUTCDate() % 5 === 0 ? 3 : 0, uv_index_max: 5 + 4 * season,
    };
    for (const k of DAILY_VARS) daily[k].push(v[k]);
  }
  return { latitude: 47.5, longitude: -122.25, elevation: 72, daily };
}

beforeEach(() => {
  kv = new Map();
  cached = new Map();
  waits = [];
  upstreamCalls = [];
  boardRows = [];
  globalThis.caches = { default: { match: async (r) => cached.get(r.url)?.clone(), put: async (r, res) => cached.set(r.url, res) } };
  globalThis.fetch = async (url) => {
    upstreamCalls.push(String(url));
    return new Response(JSON.stringify(fakeArchive(String(url))), { status: 200 });
  };
});

const get = (path) => worker.fetch(new Request(`https://fairweather.megaden.cc${path}`), env, ctx);

async function loadSeattle() {
  const res = await get("/api/climate?zip=98121");
  assert.equal(res.status, 200);
  await Promise.all(waits);
  boardRows = [
    { zip: "98121", city: "Seattle", state: "WA", avg: 55, nice: 120, poor: 90, updated: Date.UTC(2026, 11, 13) },
    { zip: "99201", city: "Spokane", state: "WA", avg: 50, nice: 100, poor: 120, updated: Date.UTC(2026, 11, 12) },
    { zip: "92123", city: "San Diego", state: "CA", avg: 78, nice: 300, poor: 2, updated: Date.UTC(2026, 11, 12) },
  ];
  upstreamCalls = [];
}

test("city page renders from stored data without calling Open-Meteo", async () => {
  await loadSeattle();
  const res = await get("/weather/wa/seattle");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type"), /text\/html/);
  const html = await res.text();
  assert.equal(upstreamCalls.length, 0);
  assert.match(html, /<title>Best Time to Visit Seattle, WA: Weather by Month \| Fairweather<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/fairweather.megaden.cc\/weather\/wa\/seattle">/);
  assert.match(html, /"@type":"FAQPage"/);
  assert.match(html, /"@type":"BreadcrumbList"/);
  assert.match(html, /Best time to visit Seattle, WA/);
  assert.match(html, /Seattle weather by month/);
  assert.match(html, /href="\/weather\/wa\/spokane"/, "links to other cities in the state");
  assert.match(html, /href="\/weather\/ca\/san-diego"/, "links to cities with a similar score");
  assert.match(html, /href="\/\?zip=98121&amp;view=year"/, "links to the interactive app");
  assert.match(html, /data-embed data-city="Seattle" data-state="WA"/, "has the Embed button");
  assert.doesNotMatch(html, /noindex/);
  assert.equal((html.match(/<article class="mcard">/g) || []).length, 12);
  // JSON-LD must parse.
  for (const m of html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)) JSON.parse(m[1]);
});

test("a city whose year isn't stored yet is built from the NOAA files, with no outside calls", async () => {
  const res = await get("/weather/tx/austin");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Best time to visit Austin, TX/);
  assert.doesNotMatch(html, /noindex/);
  assert.ok([...kv.keys()].some((k) => k.endsWith(":78703")), "the built year is kept in KV");
  assert.equal(upstreamCalls.length, 0);
  assert.equal((await get("/weather/tx/nowhere")).status, 404);
  assert.equal((await get("/weather/zz")).status, 404);
});

test("non-canonical paths redirect", async () => {
  const res = await get("/weather/WA/Seattle/");
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("Location"), "https://fairweather.megaden.cc/weather/wa/seattle");
  const renamed = await get("/weather/ky/louisville-jefferson-county-metro-government");
  assert.equal(renamed.status, 301);
  assert.equal(renamed.headers.get("Location"), "https://fairweather.megaden.cc/weather/ky/louisville");
});

test("index page and sitemap list loaded cities only", async () => {
  await loadSeattle();
  const index = await (await get("/weather")).text();
  assert.match(index, /href="\/weather\/ca\/san-diego"/);
  assert.match(index, /Washington/);
  assert.match(index, /3 of the 300 biggest/);
  const res = await get("/sitemap.xml");
  assert.match(res.headers.get("Content-Type"), /xml/);
  const xml = await res.text();
  assert.match(xml, /<loc>https:\/\/fairweather.megaden.cc\/weather\/wa\/seattle<\/loc><lastmod>2026-12-13<\/lastmod>/);
  assert.match(xml, /<loc>https:\/\/fairweather.megaden.cc\/map<\/loc>/);
  // home, map, guide index, about, about the data, embed, 3 cities, the comparison index and the 3 pairs of loaded cities
  assert.equal((xml.match(/<url>/g) || []).length, 13);
  assert.match(xml, /<loc>https:\/\/fairweather.megaden.cc\/compare\/seattle-wa-vs-spokane-wa<\/loc><lastmod>2026-12-13<\/lastmod>/);
  assert.doesNotMatch(xml, /austin/);
});

async function loadSpokane() {
  const res = await get("/api/climate?zip=99201");
  assert.equal(res.status, 200);
  await Promise.all(waits);
  upstreamCalls = [];
}

test("comparison page renders two stored cities without calling Open-Meteo", async () => {
  await loadSeattle();
  await loadSpokane();
  const res = await get("/compare/seattle-wa-vs-spokane-wa");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.equal(upstreamCalls.length, 0);
  assert.match(html, /<title>Seattle vs Spokane Weather: Which Is Nicer\? \| Fairweather<\/title>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/fairweather.megaden.cc\/compare\/seattle-wa-vs-spokane-wa">/);
  assert.match(html, /Is Seattle more humid than Spokane\?/);
  assert.match(html, /href="\/\?zip=98121&amp;vs=99201&amp;view=year"/, "opens the pair in the app");
  assert.match(html, /href="\/weather\/wa\/seattle"/);
  assert.doesNotMatch(html, /noindex/, "a curated pair is indexable");
  assert.doesNotMatch(html, /NaN|undefined/);
  for (const m of html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)) JSON.parse(m[1]);

  const guide = await (await get("/weather/wa/seattle")).text();
  assert.match(guide, /href="\/compare\/seattle-wa-vs-spokane-wa"/, "city guide links to its comparisons");
  const index = await (await get("/compare")).text();
  assert.match(index, /href="\/compare\/seattle-wa-vs-spokane-wa"/);
  assert.match(index, /id="pickA"[\s\S]*id="pickB"/, "two-city picker");
  const keys = JSON.parse(index.match(/id="pickCities">(.*?)<\/script>/)[1]);
  assert.ok(keys.includes("seattle-wa") && keys.includes("spokane-wa"), "the picker knows which cities have pages");
  assert.match(index, /<details><summary>Washington/, "the full list is folded up by state");
});

test("comparison URLs have one canonical order, and cities not stored yet are built without outside calls", async () => {
  const res = await get("/compare/spokane-wa-vs-seattle-wa");
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("Location"), "https://fairweather.megaden.cc/compare/seattle-wa-vs-spokane-wa");
  assert.equal((await get("/Compare/Seattle-WA-vs-Spokane-WA")).status, 301);

  const built = await get("/compare/austin-tx-vs-phoenix-az");
  assert.equal(built.status, 200);
  assert.equal((await get("/compare/nowhere-zz-vs-seattle-wa")).status, 404);
  assert.equal((await get("/compare/seattle-wa-vs-seattle-wa")).status, 404);
  assert.equal((await get("/compare/seattle")).status, 404);
  assert.equal(upstreamCalls.length, 0);
});

test("ranking pages rank loaded cities from their stored summaries", async () => {
  const { summarize } = await import("../board.js");
  await loadSeattle();
  const seattle = JSON.parse(kv.get([...kv.keys()].find((k) => k.endsWith(":98121"))));
  const hot = structuredClone(seattle);
  for (const m of hot.months) { m.hi += 8; m.dew += 6; m.precip /= 4; }
  boardRows = boardRows.map((r) => ({ ...r, great: r.nice, summary: summarize(r.zip === "92123" ? hot : seattle) }));

  const res = await get("/rankings/least-humid");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.equal(upstreamCalls.length, 0);
  assert.match(html, /<title>Least Humid US Cities in Summer/);
  assert.match(html, /<link rel="canonical" href="https:\/\/fairweather.megaden.cc\/rankings\/least-humid">/);
  assert.match(html, /"@type":"ItemList"/);
  assert.doesNotMatch(html, /NaN|undefined/);
  // San Diego's summary is the muggier one, so it ranks last for low humidity.
  const order = [...html.matchAll(/<th scope="row"><a href="\/weather\/[a-z]{2}\/([a-z-]+)"/g)].map((m) => m[1]);
  assert.equal(order.at(-1), "san-diego");
  assert.equal(order.length, 3);

  const great = await (await get("/rankings/most-great-days")).text();
  assert.equal(great.match(/<th scope="col"[^>]*>Great days<\/th>/g).length, 1);
  assert.equal(html.match(/<th scope="col"[^>]*>Great days<\/th>/g).length, 1);

  const driest = await (await get("/rankings/driest")).text();
  assert.equal([...driest.matchAll(/<th scope="row"><a href="\/weather\/[a-z]{2}\/([a-z-]+)"/g)][0][1], "san-diego");

  const wa = await get("/rankings/wa");
  assert.equal(wa.status, 200);
  const waHtml = await wa.text();
  assert.match(waHtml, /Best Weather Cities in Washington/);
  assert.match(waHtml, /noindex/, "a state with fewer than 3 cities stays out of the index");
  assert.equal((await get("/rankings/zz")).status, 404);
  assert.equal((await get("/rankings/nope")).status, 404);

  const index = await (await get("/rankings")).text();
  assert.match(index, /href="\/rankings\/most-great-days"/);
  assert.match(index, /href="\/rankings\/wa"/);
  const guide = await (await get("/weather/wa/seattle")).text();
  assert.match(guide, /How Seattle ranks/);
  const xml = await (await get("/sitemap.xml")).text();
  assert.match(xml, /\/rankings\/least-windy<\/loc>/);
  assert.doesNotMatch(xml, /\/rankings\/wa</);
  assert.equal(upstreamCalls.length, 0);
});

test("month pages rank cities by that month's score", async () => {
  const { summarize } = await import("../board.js");
  await loadSeattle();
  const seattle = JSON.parse(kv.get([...kv.keys()].find((k) => k.endsWith(":98121"))));
  const sunny = structuredClone(seattle);
  sunny.months[2].score = 99;
  boardRows = boardRows.map((r) => ({ ...r, great: r.nice, summary: summarize(r.zip === "92123" ? sunny : seattle) }));

  const res = await get("/where-to-go/march");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<title>Where to Go in March: US Cities With the Best Weather/);
  assert.match(html, /<link rel="canonical" href="https:\/\/fairweather.megaden.cc\/where-to-go\/march">/);
  assert.equal([...html.matchAll(/<th scope="row"><a href="\/weather\/[a-z]{2}\/([a-z-]+)"/g)][0][1], "san-diego");
  assert.doesNotMatch(html, /NaN|undefined/);
  assert.match(html, /href="\/where-to-go\/march\/wa"/, "links to state pages");

  const wa = await (await get("/where-to-go/march/wa")).text();
  assert.match(wa, /Washington Weather in March/);
  assert.match(wa, /noindex/);
  assert.equal((await get("/where-to-go/smarch")).status, 404);
  assert.equal((await get("/where-to-go/march/zz")).status, 404);
  assert.equal((await get("/where-to-go")).status, 404);

  const guide = await (await get("/weather/wa/seattle")).text();
  assert.match(guide, /href="\/where-to-go\/july"/);
  const xml = await (await get("/sitemap.xml")).text();
  assert.match(xml, /\/where-to-go\/december<\/loc>/);
  assert.doesNotMatch(xml, /where-to-go\/[a-z]+\/wa/);
  assert.equal(upstreamCalls.length, 0);
});

test("ranking pages wait for summaries instead of failing", async () => {
  await loadSeattle();
  const res = await get("/rankings/sunniest");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /noindex/);
  assert.doesNotMatch(await (await get("/sitemap.xml")).text(), /rankings/);
});

test("robots.txt points to the sitemap", async () => {
  const txt = await (await get("/robots.txt")).text();
  assert.match(txt, /Sitemap: https:\/\/fairweather.megaden.cc\/sitemap.xml/);
  assert.match(txt, /Disallow: \/api\//);
});

test("visit wording", () => {
  assert.equal(cityPath("St. Paul", "MN"), "/weather/mn/st-paul");
  assert.equal(cityPath("Winston-Salem", "NC"), "/weather/nc/winston-salem");
  assert.equal(stretchText({ start: 110, end: 160, peak: 130 }), "late April to early June");
  assert.equal(stretchText({ start: 130, end: 130, peak: 130 }), "around mid May");
  const months = [40, 45, 55, 70, 82, 80, 60, 50, 78, 65, 50, 35].map((score) => ({ score, hi: 20, lo: 10, dew: 10, wet: 30, cloud: 50, wind: 10, snowDays: 0 }));
  const b = bestMonths(months);
  assert.deepEqual(b.best, [4, 5, 8]);
  assert.deepEqual(b.avoid, [11, 0]);
  const text = visitSummary("Testville", months, { start: 120, end: 170, peak: 140 });
  assert.match(text, /best time to visit Testville is early May to mid June/);
  assert.match(text, /January and December are the least pleasant/);
});

test("about, privacy and terms pages render, and say no ads run while ads are off", async () => {
  for (const [path, title] of [["/about", "About Fairweather"], ["/about-data", "About the data"], ["/privacy", "Privacy policy"], ["/terms", "Terms of use"]]) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    const html = await res.text();
    assert.match(html, new RegExp(`<h1>${title}</h1>`));
    assert.match(html, new RegExp(`<link rel="canonical" href="https://fairweather.megaden.cc${path}">`));
    assert.match(html, /href="\/privacy">Privacy<\/a>/, "footer links");
    assert.doesNotMatch(html, /aria-current="page"/, "no nav button is active");
  }
  assert.match(await (await get("/privacy")).text(), /doesn't show ads yet/);
  const on = { ...env, ADS_ENABLED: "true", ADSENSE_CLIENT: "ca-pub-1234567890123456" };
  const html = await (await worker.fetch(new Request("https://fairweather.megaden.cc/privacy"), on, ctx)).text();
  assert.match(html, /Google AdSense/);
  assert.match(html, /adssettings.google.com/);
});

test("ads stay off until switched on, and ads.txt appears with a publisher ID", async () => {
  assert.equal((await get("/ads.txt")).status, 404);
  assert.deepEqual(await (await get("/api/ads")).json(), { on: false });

  const idOnly = { ...env, ADSENSE_CLIENT: "ca-pub-1234567890123456" };
  const txt = await (await worker.fetch(new Request("https://fairweather.megaden.cc/ads.txt"), idOnly, ctx)).text();
  assert.equal(txt, "google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n");
  assert.deepEqual(await (await worker.fetch(new Request("https://fairweather.megaden.cc/api/ads"), idOnly, ctx)).json(), { on: false }, "an ID alone shows no ads");

  const on = { ...idOnly, ADS_ENABLED: "true", ADSENSE_SLOT: "9876543210" };
  const cfg = await (await worker.fetch(new Request("https://fairweather.megaden.cc/api/ads"), on, ctx)).json();
  assert.deepEqual(cfg, { on: true, client: "ca-pub-1234567890123456", slot: "9876543210" });

  const bad = { ...env, ADS_ENABLED: "true", ADSENSE_CLIENT: "pub-oops" };
  assert.deepEqual(await (await worker.fetch(new Request("https://fairweather.megaden.cc/api/ads"), bad, ctx)).json(), { on: false });
});

test("plain http on the live site redirects to https", async () => {
  const res = await worker.fetch(new Request("http://fairweather.megaden.cc/feedback-inbox?x=1"), env, ctx);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("Location"), "https://fairweather.megaden.cc/feedback-inbox?x=1");
});

test("megaden.cc serves only ads.txt and redirects everything else to the site", async () => {
  const idOnly = { ...env, ADSENSE_CLIENT: "ca-pub-1234567890123456" };
  const txt = await worker.fetch(new Request("https://megaden.cc/ads.txt"), idOnly, ctx);
  assert.equal(txt.status, 200);
  assert.equal(await txt.text(), "google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n");
  const res = await worker.fetch(new Request("https://megaden.cc/weather?x=1"), idOnly, ctx);
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("Location"), "https://fairweather.megaden.cc/weather?x=1");
  assert.equal((await worker.fetch(new Request("http://megaden.cc/api/ads"), idOnly, ctx)).status, 301, "no API on the root domain");
});

test("the Top 25 page ranks loaded cities by great days, with share image and data", async () => {
  const cities = JSON.parse(await readFile(new URL("data/cities.json", PUBLIC)));
  // 32 loaded cities: great days fall with population rank, except one old "Urban Honolulu" row on top.
  boardRows = cities.slice(0, 32).map(([zip, city, state], i) => ({
    zip, city: zip === "96813" ? "Urban Honolulu" : city, state, avg: 90 - i, great: 300 - i * 5, nice: 330 - i * 4, poor: i, updated: Date.UTC(2026, 11, 14),
  }));
  boardRows.push({ zip: "96813", city: "Urban Honolulu", state: "HI", avg: 95, great: 320, nice: 350, poor: 0, updated: Date.UTC(2026, 11, 14) });
  const res = await get("/top-25");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.equal(upstreamCalls.length, 0);
  assert.match(html, /<title>The 25 US Cities With the Most Great Weather Days \| Fairweather/);
  assert.match(html, /<meta property="og:image" content="https:\/\/fairweather.megaden.cc\/share\/top-25.png">/);
  assert.match(html, /summary_large_image/);
  const order = [...html.matchAll(/<a class="t25-city" href="(\/weather\/[a-z]{2}\/[a-z-]+)"/g)].map((m) => m[1]);
  assert.equal(order.length, 25);
  assert.equal(order[0], "/weather/hi/honolulu", "old stored names show as the new name");
  assert.doesNotMatch(html, /Urban Honolulu|NaN|undefined/);
  // The embedded data adds up to a year per city.
  const data = JSON.parse(html.match(/<script type="application\/json" id="t25Data">(.*?)<\/script>/)[1]);
  assert.equal(data.rows.length, 25);
  for (const r of data.rows) assert.equal(r.great + r.nice + r.fair + r.poor, 365);
  assert.match(html, /Fewest great days/);
  assert.match(html, /reddit.com\/submit\?url=https%3A%2F%2Ffairweather.megaden.cc%2Ftop-25/);

  assert.equal((await get("/top25")).headers.get("location"), "https://fairweather.megaden.cc/top-25");
  const xml = await (await get("/sitemap.xml")).text();
  assert.match(xml, /\/top-25<\/loc>/);
  assert.match(xml, /\/weather\/hi\/honolulu<\/loc>/);
  assert.doesNotMatch(xml, /urban-honolulu/);
  // Every page has a link preview picture.
  assert.match(await (await get("/about")).text(), /og:image" content="https:\/\/fairweather.megaden.cc\/share\/fairweather.png"/);
});

test("the Top 25 page waits until enough cities are loaded", async () => {
  boardRows = [{ zip: "98121", city: "Seattle", state: "WA", avg: 55, great: 100, nice: 120, poor: 90, updated: 1 }];
  const html = await (await get("/top-25")).text();
  assert.match(html, /noindex/);
  assert.doesNotMatch(await (await get("/sitemap.xml")).text(), /top-25/);
});

test("old census city names redirect to the cleaned-up ones", async () => {
  assert.equal((await get("/weather/hi/urban-honolulu")).headers.get("location"), "https://fairweather.megaden.cc/weather/hi/honolulu");
  assert.equal((await get("/weather/id/boise-city")).headers.get("location"), "https://fairweather.megaden.cc/weather/id/boise");
  assert.equal((await get("/compare/seattle-wa-vs-urban-honolulu-hi")).headers.get("location"),
    "https://fairweather.megaden.cc/compare/honolulu-hi-vs-seattle-wa");
});

test("the /embed page offers loaded cities, biggest first as the default", async () => {
  await loadSeattle();
  const res = await get("/embed");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<link rel="canonical" href="https:\/\/fairweather.megaden.cc\/embed">/);
  assert.match(html, /<option value="CA\|San Diego" selected>San Diego, CA<\/option>/);
  assert.match(html, /<option value="WA\|Seattle">Seattle, WA<\/option>/);
  assert.match(html, /mountEmbed/);
  for (const m of html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)) JSON.parse(m[1]);
});

test("an unknown address gets a page with ways back; missing files and API calls stay bare", async () => {
  const res = await get("/no-such-page");
  assert.equal(res.status, 404);
  const html = await res.text();
  assert.match(html, /We can't find that page/);
  assert.match(html, /name="robots" content="noindex"/);
  for (const path of ["/api/nope", "/data/nope.json", "/nope.txt"]) {
    const bare = await get(path);
    assert.equal(bare.status, 404, path);
    assert.doesNotMatch(await bare.text(), /<html/, path);
  }
});
