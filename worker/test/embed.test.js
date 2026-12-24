// The embeddable climate widget (/embed/...), with KV, D1 and the edge cache faked out like pages.test.js.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker from "../index.js";
import { embedSnippet } from "../embed.js";

const PUBLIC = new URL("../../public/", import.meta.url);
let kv, cached, waits, upstreamCalls;
const ctx = { waitUntil: (p) => waits.push(p) };
const env = {
  ASSETS: {
    async fetch(req) {
      try {
        return new Response(await readFile(new URL(new URL(req.url ?? req).pathname.slice(1), PUBLIC)));
      } catch {
        return new Response("not found", { status: 404 });
      }
    },
  },
  CLIMATE: {
    get: async (k, type) => (kv.has(k) ? (type === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
    put: async (k, v) => kv.set(k, v),
  },
  DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }), run: async () => ({}) }), run: async () => ({}), all: async () => ({ results: [] }) }) },
};

beforeEach(() => {
  kv = new Map();
  cached = new Map();
  waits = [];
  upstreamCalls = [];
  globalThis.caches = { default: { match: async (r) => cached.get(r.url)?.clone(), put: async (r, res) => cached.set(r.url, res) } };
  globalThis.fetch = async (url) => {
    upstreamCalls.push(String(url));
    return new Response("no", { status: 500 });
  };
});

const get = (path) => worker.fetch(new Request(`https://fairweather.megaden.cc${path}`), env, ctx);

// A stored year for Seattle's guide zip (98121), in the shape storedCell() reads, under every KV key it might try.
function storeSeattle() {
  const months = Array.from({ length: 12 }, (_, i) => {
    const s = -Math.cos(((i + 0.5) / 12) * 2 * Math.PI);
    return { hi: 14 + 10 * s, lo: 5 + 7 * s, precip: 80 - 60 * s, wet: 40, dew: 6, wind: 12, cloud: 60, snow: 0, snowDays: 0, score: Math.round(50 + 35 * s) };
  });
  const cell = { months, days: { score: months.flatMap((m) => Array(30).fill(m.score)) }, best: { start: 180, end: 230, peak: 200 }, years: [2016, 2025], year: { precip: 900, snow: 0 } };
  const orig = env.CLIMATE.get;
  env.CLIMATE.get = async (k, type) => (/:98121$/.test(k) ? cell : orig(k, type));
  return () => { env.CLIMATE.get = orig; };
}

test("city widget renders from stored data, frameable, noindex, links to the guide", async () => {
  const restore = storeSeattle();
  try {
    const res = await get("/embed/wa/seattle");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-Robots-Tag"), "noindex");
    assert.match(res.headers.get("Content-Security-Policy"), /frame-ancestors \*/);
    assert.equal(res.headers.get("X-Frame-Options"), null);
    const html = await res.text();
    assert.match(html, /Seattle, WA/);
    assert.match(html, /href="https:\/\/fairweather.megaden.cc\/weather\/wa\/seattle" target="_blank"/);
    assert.match(html, /°F/);
    assert.equal((html.match(/class="m[ "]/g) || []).length, 12);
    assert.doesNotMatch(html, /<script/);
    assert.doesNotMatch(html, /google-adsense/);
    assert.equal(upstreamCalls.length, 0);

    const metric = await (await get("/embed/WA/Seattle/?units=c&theme=dark&size=compact")).text();
    assert.match(metric, /data-theme="dark"/);
    assert.match(metric, /class="card compact"/);
    assert.doesNotMatch(metric, /class="temps"/);

    const byZip = await get("/embed/zip/98121");
    assert.equal(byZip.status, 200);
    assert.match(await byZip.text(), /Seattle, WA/);
  } finally {
    restore();
  }
});

test("a city not stored yet is built on the spot; unknown places are a small 404 card", async () => {
  const notStored = await get("/embed/tx/austin");
  assert.equal(notStored.status, 200);
  assert.match(await notStored.text(), /Austin, TX/);
  const unknown = await get("/embed/zz/nowhere");
  assert.equal(unknown.status, 404);
  assert.match(await unknown.text(), /Place not found/);
  assert.equal((await get("/embed/zip/00000")).status, 404);
});

test("snippet has the iframe and a plain link to the guide", () => {
  const s = embedSnippet("https://fairweather.megaden.cc", { city: "St. Paul", state: "MN" }, { units: "c", size: "compact" });
  assert.match(s, /<iframe src="https:\/\/fairweather.megaden.cc\/embed\/mn\/st-paul\?units=c&amp;size=compact" width="340" height="200"/);
  assert.match(s, /<a href="https:\/\/fairweather.megaden.cc\/weather\/mn\/st-paul">St. Paul weather by month<\/a> from Fairweather/);
});

test("a score is always drawn as a ring out of 100", async () => {
  const { scoreRing } = await import("../../public/score.js");
  assert.equal(scoreRing(56, "#7fe3a5"), '<span class="ring" style="--v:56;--c:#7fe3a5"><b>56</b></span>');
  assert.match(scoreRing(56, "#7fe3a5", "md"), /class="ring md".*<small>\/100<\/small>/);
  assert.match(scoreRing(null, "#7fe3a5"), /--v:0;.*<b>…<\/b>/, "still loading");
});
