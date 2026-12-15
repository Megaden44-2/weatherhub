// The cron rebuilds leaderboard rows made before the switch to NOAA data, one per run.
// D1 is node:sqlite in memory; static files come from disk.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { seedNext, leaderboard, recordPlace } from "../board.js";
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
  return { sql, prepare: (q) => stmt(q), batch: async (list) => { for (const s of list) await s.run(); } };
}

// One database for the file: board.js creates its table once per Worker instance.
const sharedDB = fakeD1();
function fakeEnv() {
  const DB = sharedDB;
  try {
    DB.sql.exec("DELETE FROM board");
  } catch {} // not created yet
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
  return { DB, env, kv };
}
const ctx = { waitUntil: () => {} };
const board = async (env) =>
  (await (await leaderboard(new Request("https://fairweather.megaden.cc/api/leaderboard"), new URL("https://fairweather.megaden.cc/api/leaderboard"), env, ctx)).json()).places;
async function place(env, zip) {
  const shard = JSON.parse(await readFile(new URL(`data/zips/${zip.slice(0, 3)}.json`, PUBLIC)));
  const [lat, lon] = shard[zip];
  return getCell(env, ctx, { zip, lat, lon });
}

test("old rows are rebuilt from NOAA data, and a place with no data is dropped", async () => {
  const { DB, env } = fakeEnv();
  // Make the table, then add two rows the old way.
  await seedNext({ ...env, ASSETS: { fetch: async () => new Response("[]") } }, ctx, getCell);
  const ins = "INSERT INTO board (cell, zip, city, state, source, version, last_year, avg, peak, nice, poor, inputs, updated) VALUES (?, ?, ?, ?, 'search', '1.3', 2025, 50, 60, 1, 1, '[]', 0)";
  DB.sql.prepare(ins).run("47.50,-122.25", "98101", "Seattle", "WA");
  DB.sql.prepare(ins).run("13.50,144.75", "96910", "Hagatna", "GU");

  await seedNext(env, ctx, getCell);
  const rows = () => DB.sql.prepare("SELECT zip, version FROM board ORDER BY zip").all().map((r) => `${r.zip} ${r.version}`);
  const now = `${SCORE_VERSION}.${DATA_VERSION}`;
  await seedNext(env, ctx, getCell);
  const after = rows();
  assert.ok(after.includes(`98101 ${now}`), `Seattle rebuilt: ${after}`);
  assert.ok(!after.some((r) => r.startsWith("96910")), "Guam has no NOAA data, so it's dropped");
  assert.ok(!after.some((r) => r.endsWith(" 1.3")));
  assert.ok((await board(env)).some((p) => p.zip === "98101"));
  const cells = DB.sql.prepare("SELECT cell FROM board").all().map((r) => r.cell);
  assert.ok(cells.includes("47.50,-122.25:98101") && !cells.includes("47.50,-122.25"), `keyed by zip now: ${cells}`);
});

test("nearby cities in one grid cell each keep their own row and their own numbers", async () => {
  const { DB, env } = fakeEnv();
  // New York (11213) and Jersey City (07304) fall in the same 0.25° cell.
  const ny = await place(env, "11213");
  const jc = await place(env, "07304");
  assert.equal(ny.key, jc.key);
  // The old way: one row for the cell, holding whichever was loaded last under New York's name.
  DB.sql.prepare("INSERT INTO board (cell, zip, city, state, source, version, last_year, avg, peak, nice, poor, inputs, updated) VALUES (?, '11213', 'New York', 'NY', 'city', ?, 2025, 1, 1, 1, 1, '[]', 0)")
    .run(ny.key, `${SCORE_VERSION}.${DATA_VERSION}`);
  await recordPlace(env, { zip: "07304", city: "Jersey City", state: "NJ", source: "city" }, jc);
  await recordPlace(env, { zip: "11213", city: "New York", state: "NY", source: "city" }, ny);
  // A searched zip in New York doesn't replace the city's row or add a second New York.
  const other = await place(env, "10001");
  await recordPlace(env, { zip: "10001", city: "New York", state: "NY", source: "search" }, other);
  const rows = DB.sql.prepare("SELECT cell, zip, avg FROM board ORDER BY zip").all();
  assert.deepEqual(rows.map((r) => r.zip), ["07304", "10001", "11213"]);
  assert.ok(!rows.some((r) => r.cell === ny.key), "the old cell-only row is gone");
  const avg = (c) => Math.round(c.days.score.reduce((a, b) => a + b, 0) / c.days.score.length);
  assert.equal(rows.find((r) => r.zip === "11213").avg, avg(ny.cell));
  assert.equal(rows.find((r) => r.zip === "07304").avg, avg(jc.cell));
  const places = await board(env);
  assert.deepEqual(places.map((p) => p.zip).sort(), ["07304", "11213"], "one New York on the board, the city's own");
});
