// The cron rebuilds leaderboard rows made before the switch to NOAA data, one per run.
// D1 is node:sqlite in memory; static files come from disk.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { seedNext, leaderboard } from "../board.js";
import { getCell } from "../index.js";
import { DATA_VERSION, SCORE_VERSION } from "../climate.js";

const PUBLIC = new URL("../../public/", import.meta.url);

function fakeD1() {
  const sql = new DatabaseSync(":memory:");
  const stmt = (q, args = []) => ({
    q,
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    run: async () => (sql.prepare(q).run(...args), { success: true }),
    all: async () => ({ results: sql.prepare(q).all(...args) }),
  });
  return { sql, prepare: (q) => stmt(q) };
}

test("old rows are rebuilt from NOAA data one per run, and a place with no data is dropped", async () => {
  const DB = fakeD1();
  const kv = new Map();
  const env = {
    DB,
    CLIMATE: { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => kv.set(k, v) },
    ASSETS: {
      async fetch(req) {
        try {
          return new Response(await readFile(new URL(new URL(req.url).pathname.slice(1), PUBLIC)));
        } catch {
          return new Response("not found", { status: 404 });
        }
      },
    },
  };
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
  globalThis.fetch = async () => new Response("no outside calls", { status: 500 });
  const ctx = { waitUntil: () => {} };
  // Make the table, then add two rows the old way.
  await seedNext({ ...env, ASSETS: { fetch: async () => new Response("[]") } }, ctx, getCell);
  const ins = "INSERT INTO board (cell, zip, city, state, source, version, last_year, avg, peak, nice, poor, inputs, updated) VALUES (?, ?, ?, ?, 'search', '1.3', 2025, 50, 60, 1, 1, '[]', 0)";
  DB.sql.prepare(ins).run("47.50,-122.25", "98101", "Seattle", "WA");
  DB.sql.prepare(ins).run("13.50,144.75", "96910", "Hagatna", "GU");

  await seedNext(env, ctx, getCell);
  const rows = () => DB.sql.prepare("SELECT zip, version FROM board ORDER BY zip").all().map((r) => `${r.zip} ${r.version}`);
  const now = `${SCORE_VERSION}.${DATA_VERSION}`;
  assert.ok(rows().includes(`98101 ${now}`) || rows().includes(`96910 1.3`), "first run rebuilds one row");
  await seedNext(env, ctx, getCell);
  await seedNext(env, ctx, getCell);
  const after = rows();
  assert.ok(after.includes(`98101 ${now}`), `Seattle rebuilt: ${after}`);
  assert.ok(!after.some((r) => r.startsWith("96910")), "Guam has no NOAA data, so it's dropped");
  assert.ok(!after.some((r) => r.endsWith(" 1.3")));
  const body = await (await leaderboard(new Request("https://fairweather.megaden.cc/api/leaderboard"), new URL("https://fairweather.megaden.cc/api/leaderboard"), env, ctx)).json();
  assert.ok(body.places.some((p) => p.zip === "98101"));
});
