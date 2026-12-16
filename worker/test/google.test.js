// Sign in with Google (worker/accounts.js): the redirect to Google, the callback, and accounts with no password.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../index.js";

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

const ORIGIN = "https://fairweather.megaden.cc";
const DB = fakeD1();
const ctx = { waitUntil: () => {} };
let env, claims, tokenCalls;

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const call = (path, init = {}) => worker.fetch(new Request(ORIGIN + path, { redirect: "manual", ...init }), env, ctx);
const cookies = (res) => res.headers.getSetCookie().map((c) => c.split(";")[0]);

beforeEach(() => {
  env = { DB, GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "sec", ASSETS: { fetch: async () => new Response("nf", { status: 404 }) } };
  for (const t of ["users", "sessions", "attempts"]) {
    try { DB.sql.exec(`DELETE FROM ${t}`); } catch { /* not created yet */ }
  }
  tokenCalls = [];
  claims = { iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID, exp: Date.now() / 1000 + 3600, email: "pat@example.com", email_verified: true };
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    tokenCalls.push(Object.fromEntries(new URLSearchParams(String(init.body))));
    return new Response(JSON.stringify({ id_token: `h.${b64url(claims)}.sig` }), { status: 200 });
  };
});

// Start at Google, then come back with its code: returns the callback's response.
async function roundTrip(next = "/?zip=80202", { state } = {}) {
  const start = await call(`/auth/google?next=${encodeURIComponent(next)}`);
  assert.equal(start.status, 302);
  const to = new URL(start.headers.get("Location"));
  assert.equal(to.hostname, "accounts.google.com");
  assert.equal(to.searchParams.get("redirect_uri"), `${ORIGIN}/auth/google/callback`);
  const s = state ?? to.searchParams.get("state");
  return call(`/auth/google/callback?code=abc&state=${s}`, { headers: { Cookie: cookies(start).join("; ") } });
}

test("/api/me says whether Google sign-in is on", async () => {
  assert.equal((await (await call("/api/me")).json()).google, true);
  delete env.GOOGLE_CLIENT_SECRET;
  assert.equal((await (await call("/api/me")).json()).google, false);
});

test("a new Google user gets an account with no password and goes back to the page", async () => {
  const res = await roundTrip("/?zip=80202");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), `${ORIGIN}/?zip=80202`);
  assert.equal(tokenCalls[0].code, "abc");
  const me = await (await call("/api/me", { headers: { Cookie: cookies(res).join("; ") } })).json();
  assert.equal(me.email, "pat@example.com");
  assert.equal(me.hasPassword, false);
  // No password to sign in with, and a clear message about it.
  const login = await call("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "pat@example.com", password: "!google" }) });
  assert.equal(login.status, 401);
  assert.match((await login.json()).error, /Google/);
});

test("a Google user can set a password without a current one", async () => {
  const sid = cookies(await roundTrip()).join("; ");
  const r = await call("/api/password", { method: "POST", headers: { Cookie: sid, "Content-Type": "application/json" }, body: JSON.stringify({ newPassword: "longenough1" }) });
  assert.equal(r.status, 200);
  const login = await call("/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "pat@example.com", password: "longenough1" }) });
  assert.equal(login.status, 200);
});

test("an existing email account signs in through Google with the same account", async () => {
  await call("/api/signup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "Pat@Example.com", password: "password123" }) });
  const res = await roundTrip();
  const me = await (await call("/api/me", { headers: { Cookie: cookies(res).join("; ") } })).json();
  assert.equal(me.email, "Pat@Example.com");
  assert.equal(me.hasPassword, true);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM users").get().n, 1);
});

test("a wrong state, wrong audience or unverified email is refused", async () => {
  let res = await roundTrip("/", { state: "nope" });
  assert.match(res.headers.get("Location"), /gerr=.*#signin$/);
  claims.aud = "someone-else";
  res = await roundTrip();
  assert.match(res.headers.get("Location"), /^https:\/\/fairweather\.megaden\.cc\/\?zip=80202&gerr=/);
  claims.aud = env.GOOGLE_CLIENT_ID;
  claims.email_verified = false;
  res = await roundTrip("/map");
  assert.match(res.headers.get("Location"), /^https:\/\/fairweather\.megaden\.cc\/\?gerr=.*verified.*#signin$/);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM users").get().n, 0);
});

test("next can only be a path on this site", async () => {
  for (const bad of ["https://evil.example/", "//evil.example/x", "/\\evil.example"]) {
    const res = await roundTrip(bad);
    assert.equal(res.headers.get("Location"), `${ORIGIN}/`);
  }
});

test("cancelling at Google goes back quietly", async () => {
  const start = await call("/auth/google?next=/map");
  const res = await call("/auth/google/callback?error=access_denied", { headers: { Cookie: cookies(start).join("; ") } });
  assert.equal(res.headers.get("Location"), `${ORIGIN}/map`);
});
