// Owner stats: the cookieless visitor count and /api/owner-stats numbers.
// D1 is node:sqlite in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { countVisit, isPageView, ownerStats, pacificDay, pruneVisits } from "../stats.js";

function fakeD1() {
  const sql = new DatabaseSync(":memory:");
  const stmt = (q, args = []) => ({
    q,
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    run: async () => (sql.prepare(q).run(...args), { success: true }),
    all: async () => ({ results: sql.prepare(q).all(...args) }),
  });
  return {
    sql,
    prepare: (q) => stmt(q),
    batch: async (list) => Promise.all(list.map((s) => (/^\s*SELECT/i.test(s.q) ? s.all() : s.run().then(() => ({ results: [] }))))),
  };
}

const CHROME = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";
const page = (path, headers = {}) => new Request(`https://fairweather.megaden.cc${path}`, { headers: { "User-Agent": CHROME, Accept: "text/html", ...headers } });
const html = (status = 200) => new Response(status === 304 ? null : "<!doctype html>", { status, headers: status === 304 ? {} : { "Content-Type": "text/html; charset=utf-8" } });

test("only people looking at pages count", () => {
  assert.equal(isPageView(page("/"), html()), true);
  assert.equal(isPageView(page("/weather/wa/seattle"), html(304)), true, "a cached page still counts");
  assert.equal(isPageView(page("/api/climate?zip=98101"), html()), false);
  assert.equal(isPageView(page("/embed/98101"), html()), false);
  assert.equal(isPageView(page("/feedback-inbox"), html()), false);
  assert.equal(isPageView(page("/"), new Response("{}", { headers: { "Content-Type": "application/json" } })), false);
  assert.equal(isPageView(page("/", { "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" }), html()), false);
  assert.equal(isPageView(page("/", { "User-Agent": "" }), html()), false);
  assert.equal(isPageView(page("/", { "Sec-Purpose": "prefetch" }), html()), false);
  assert.equal(isPageView(page("/missing"), new Response("", { status: 404, headers: { "Content-Type": "text/html" } })), false);
});

test("visitors are counted once a day, page views every time, and old hashes are forgotten", async () => {
  const DB = fakeD1();
  const env = { DB };
  const t = Date.parse("2026-12-16T20:00:00Z");
  const a = page("/", { "CF-Connecting-IP": "1.1.1.1" });
  const b = page("/", { "CF-Connecting-IP": "2.2.2.2" });
  await countVisit(env, a, t);
  await countVisit(env, a, t + 60e3);
  await countVisit(env, b, t + 120e3);
  await countVisit(env, a, t + 86400e3); // next day: counts again

  // An account made today and one 40 days ago (outside the chart, still in the total).
  await DB.sql.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, pw TEXT, profile TEXT, created INTEGER NOT NULL, updated INTEGER)");
  DB.sql.prepare("INSERT INTO users (email, pw, created) VALUES (?, 'x', ?)").run("a@b.co", t);
  DB.sql.prepare("INSERT INTO users (email, pw, created) VALUES (?, 'x', ?)").run("c@d.co", t - 40 * 86400e3);

  const s = await ownerStats(DB, t + 86400e3);
  assert.equal(s.daily.length, 30);
  assert.equal(s.today, "2026-12-17");
  const day = (d) => s.daily.find((x) => x.day === d);
  assert.deepEqual(day("2026-12-16"), { day: "2026-12-16", visitors: 2, views: 3, signups: 1 });
  assert.deepEqual(day("2026-12-17"), { day: "2026-12-17", visitors: 1, views: 1, signups: 0 });
  assert.equal(s.accounts, 2);
  assert.equal(s.pushSubscribers, 0, "no push table yet -> 0");
  assert.deepEqual(s.email, { greatDay: 0, weekly: 0, unconfirmed: 0 });

  // No IP is stored, only a short hash.
  const rows = DB.sql.prepare("SELECT h FROM visits").all();
  assert.ok(rows.every((r) => /^[0-9a-f]{24}$/.test(r.h)));
  assert.notEqual(rows[0].h, rows[2].h, "a new salt each day");

  await pruneVisits(env, t + 92 * 86400e3);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM visits").get().n, 0);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM page_views").get().n, 2, "daily totals stay");
  assert.equal(pacificDay(Date.parse("2026-12-17T07:59:00Z")), "2026-12-16", "days are Pacific time");
});
