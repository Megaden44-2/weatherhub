// Great-day emails: turning them on (signed in), confirming the address, unsubscribing, the
// daily send limit and the evening check. D1 is node:sqlite in memory; Resend and the National
// Weather Service are faked.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker from "../index.js";
import { emailAlertsTick, greatDayEmail } from "../emailalerts.js";
import { ALERT_LIMIT, sendEmail } from "../email.js";
import { fakeGrid, fakeOutside, json200 } from "./fakes.js";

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

const PUBLIC = new URL("../../public/", import.meta.url);
const ORIGIN = "https://fairweather.megaden.cc";
const DB = fakeD1();
const ctx = { waitUntil: () => {} };
let env, mails, cookie, grid, resendStatus;

function niceGrid() {
  const g = fakeGrid();
  const start = g.properties.validTimes.split("/")[0];
  const flat = (v) => ({ values: [{ validTime: `${start}/P8D`, value: v }] });
  Object.assign(g.properties, {
    temperature: flat(23), apparentTemperature: flat(24), dewpoint: flat(8), skyCover: flat(20), windSpeed: flat(8),
    probabilityOfPrecipitation: flat(0), quantitativePrecipitation: flat(0),
    weather: { values: [{ validTime: `${start}/P8D`, value: [{ coverage: null, weather: null, intensity: null }] }] },
  });
  return g;
}

beforeEach(() => {
  for (const t of ["users", "sessions", "attempts", "email_prefs", "email_quota", "forecasts", "push_subs"]) {
    try { DB.sql.exec(`DELETE FROM ${t}`); } catch { /* not made yet */ }
  }
  mails = [];
  cookie = "";
  grid = niceGrid();
  resendStatus = 200;
  env = {
    DB,
    RESEND_API_KEY: "re_test_123",
    CLIMATE: { get: async () => null, put: async () => {} },
    ASSETS: {
      async fetch(req) {
        try { return new Response(await readFile(new URL(new URL(req.url ?? req).pathname.slice(1), PUBLIC))); } catch { return new Response("", { status: 404 }); }
      },
    },
  };
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname === "api.resend.com") {
      assert.equal(init.headers.Authorization, "Bearer re_test_123");
      mails.push(JSON.parse(init.body));
      return new Response(resendStatus === 200 ? '{"id":"x"}' : '{"message":"nope"}', { status: resendStatus });
    }
    if (u.hostname === "api.weather.gov" && u.pathname.startsWith("/gridpoints/")) return json200(grid);
    return fakeOutside(url);
  };
});

async function call(method, path, body, headers = {}) {
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method,
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), Cookie: cookie, Origin: ORIGIN, ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }), env, ctx);
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0];
  return res;
}
const jsonOf = async (res) => ({ status: res.status, body: await res.json() });
const linkIn = (mail, path) => new URL(new RegExp(`${ORIGIN}${path}\\?t=[^"\\s<]+`).exec(mail.text)[0].replace(/&amp;/g, "&"));

async function signUp(places = [{ zip: "98121", city: "Seattle", state: "WA", avg: 60 }]) {
  await call("POST", "/api/signup", { email: "fan@example.com", password: "longenough" });
  await call("PUT", "/api/profile", { profile: { places, units: "us" } });
}

test("status says whether email is set up and who's signed in", async () => {
  let r = await jsonOf(await call("GET", "/api/email-alerts"));
  assert.deepEqual(r.body, { enabled: true, signedIn: false, email: null, verified: false, greatDay: false, weekly: false });
  delete env.RESEND_API_KEY;
  r = await jsonOf(await call("GET", "/api/email-alerts"));
  assert.equal(r.body.enabled, false);
  assert.equal((await call("PUT", "/api/email-alerts", { greatDay: true })).status, 401, "signed out");
});

test("turning emails on sends one confirmation; confirming takes a button press", async () => {
  await signUp();
  let r = await jsonOf(await call("PUT", "/api/email-alerts", { greatDay: true, tz: "America/Los_Angeles" }));
  assert.equal(r.status, 200);
  assert.equal(r.body.confirmSent, true);
  assert.equal(r.body.verified, false);
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0].to, ["fan@example.com"]);
  assert.equal(mails[0].from, "Fairweather <alerts@fairweather.megaden.cc>");
  assert.equal(mails[0].subject, "Confirm your Fairweather emails");

  // Changing the time zone again doesn't send another.
  await call("PUT", "/api/email-alerts", { greatDay: true, tz: "America/Chicago" });
  assert.equal(mails.length, 1);
  // "Send it again" does.
  await call("PUT", "/api/email-alerts", { greatDay: true, resend: true });
  assert.equal(mails.length, 2);

  const link = linkIn(mails[0], "/email/confirm");
  let res = await call("GET", link.pathname + link.search);
  assert.match(await res.text(), /<form method="post">/);
  assert.equal(DB.sql.prepare("SELECT verified FROM email_prefs").get().verified, 0, "a link scanner's GET doesn't confirm");
  res = await call("POST", link.pathname + link.search, "");
  assert.match(await res.text(), /all set/);
  r = await jsonOf(await call("GET", "/api/email-alerts"));
  assert.equal(r.body.verified, true);
  assert.equal(r.body.greatDay, true);

  res = await call("GET", "/email/confirm?t=nope");
  assert.match(await res.text(), /expired/);
});

test("confirmation emails are limited per account", async () => {
  await signUp();
  for (let i = 0; i < 3; i++) assert.equal((await call("PUT", "/api/email-alerts", { greatDay: true, resend: true })).status, 200);
  assert.equal((await call("PUT", "/api/email-alerts", { greatDay: true, resend: true })).status, 429);
});

test("the daily allowance keeps alerts under Resend's free limit and saves room for confirmations", async () => {
  const now = Date.UTC(2026, 11, 15, 12);
  for (let i = 0; i < ALERT_LIMIT; i++) assert.equal(await sendEmail(env, { to: "a@b.co", subject: "s", html: "h", text: "t" }, now), "sent");
  assert.equal(await sendEmail(env, { to: "a@b.co", subject: "s", html: "h", text: "t" }, now), "quota");
  assert.equal(await sendEmail(env, { to: "a@b.co", subject: "s", html: "h", text: "t", kind: "confirm" }, now), "sent");
  assert.equal(await sendEmail(env, { to: "a@b.co", subject: "s", html: "h", text: "t" }, now + 86400000), "sent", "a new day");
});

test("the evening check emails confirmed accounts on great days, with a one-click unsubscribe", async () => {
  await signUp([{ zip: "98121", city: "Seattle", state: "WA", avg: 60 }, { zip: "92101", city: "San Diego", state: "CA", avg: 88 }]);
  await call("PUT", "/api/email-alerts", { greatDay: true, tz: "America/Los_Angeles" });
  const due = DB.sql.prepare("SELECT next_at FROM email_prefs").get().next_at;

  // Not confirmed yet: nothing.
  assert.equal(await emailAlertsTick(env, due + 60000), false);
  DB.sql.exec("UPDATE email_prefs SET verified = 1");
  mails = [];

  assert.equal(await emailAlertsTick(env, due - 60000), false, "not 6 PM yet");
  assert.equal(await emailAlertsTick(env, due + 60000), true);
  assert.equal(mails.length, 1);
  const m = mails[0];
  assert.equal(m.subject, "Tomorrow looks great in 2 of your places");
  assert.match(m.html, /Seattle, WA/);
  assert.match(m.html, /San Diego, CA/);
  assert.match(m.headers["List-Unsubscribe"], /^<https:\/\/fairweather\.megaden\.cc\/email\/unsubscribe\?t=/);
  assert.equal(m.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  assert.equal(DB.sql.prepare("SELECT next_at FROM email_prefs").get().next_at, due + 86400000);

  // One-click unsubscribe from the mail app.
  const off = new URL(m.headers["List-Unsubscribe"].slice(1, -1));
  const res = await call("POST", off.pathname + off.search, "List-Unsubscribe=One-Click", { "Content-Type": "application/x-www-form-urlencoded", Origin: "" });
  assert.match(await res.text(), /unsubscribed/);
  assert.equal(DB.sql.prepare("SELECT great_day FROM email_prefs").get().great_day, 0);
  mails = [];
  assert.equal(await emailAlertsTick(env, due + 86400000 + 60000), false);
  assert.equal(mails.length, 0);
});

test("no email on an ordinary day; deleting the account removes the settings", async () => {
  grid = fakeGrid(); // cold
  await signUp();
  await call("PUT", "/api/email-alerts", { greatDay: true, tz: "America/Los_Angeles" });
  DB.sql.exec("UPDATE email_prefs SET verified = 1");
  mails = [];
  const due = DB.sql.prepare("SELECT next_at FROM email_prefs").get().next_at;
  assert.equal(await emailAlertsTick(env, due + 60000), true);
  assert.equal(mails.length, 0);
  assert.equal((await call("POST", "/api/delete-account", { password: "longenough" })).status, 204);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM email_prefs").get().n, 0);
});

test("the email reads well in either unit", () => {
  const great = [{ zip: "92101", city: "San Diego", state: "CA", score: 91, hi: 24, lo: 12, pop: 20 }];
  const m = greatDayEmail(great, { email: "a@b.co", token: "tok", units: "us", dateLabel: "Wednesday, December 16" });
  assert.equal(m.subject, "Tomorrow looks great in San Diego");
  assert.match(m.html, /Tomorrow \(Wednesday, December 16\) scores 80 or more/);
  assert.match(m.html, /High 75°, low 54°, 20% chance of rain/);
  assert.match(m.text, /San Diego, CA: 91 \(Great\), high 75°, low 54°/);
  assert.match(greatDayEmail(great, { email: "a@b.co", token: "tok", units: "metric", dateLabel: "x" }).html, /High 24°, low 12°/);
  assert.match(greatDayEmail([{ ...great[0], city: "<b>" }], { email: "a@b.co", token: "t", units: "us", dateLabel: "x" }).html, /&lt;b&gt;/);
});
