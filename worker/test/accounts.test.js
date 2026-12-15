// Starts the Worker with `wrangler dev` on a spare port and a throwaway local D1, then walks
// through the account flow, the same way stackUp tests its accounts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORT = 8790 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${PORT}/api`;
let proc;
let dir;
let cookie = "";

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "weatherhub-"));
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  proc = spawn(path.join(root, "node_modules", ".bin", "wrangler"),
    ["dev", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", dir, "--show-interactive-dev-session=false", "--var", "ADMIN_EMAIL:Boss@b.co"],
    { cwd: root, stdio: "ignore", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  for (let i = 0; i < 300; i++) {
    try {
      await fetch(base + "/me");
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error("wrangler dev did not start");
});
after(() => {
  proc.kill("SIGINT");
  fs.rmSync(dir, { recursive: true, force: true });
});

async function call(method, url, body, headers = {}) {
  const r = await fetch(base + url, {
    method,
    headers: { "Content-Type": "application/json", Cookie: cookie, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = r.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0];
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

const seattle = { zip: "98101", city: "Seattle", state: "WA", avg: 58, peak: 94, bestStart: 182, bestEnd: 243 };

test("account flow: sign up, save places and score settings, sign in elsewhere, delete", async () => {
  assert.equal((await call("GET", "/me")).body.email, null);
  assert.equal((await call("POST", "/signup", { email: "bad", password: "longenough" })).status, 400);
  assert.equal((await call("POST", "/signup", { email: "a@b.co", password: "short" })).status, 400);

  let r = await call("POST", "/signup", { email: "A@b.co", password: "longenough", profile: { places: [seattle], units: "us", extra: 1 } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.profile, { places: [seattle], units: "us" }, "unknown keys are dropped");
  assert.equal((await call("POST", "/signup", { email: "a@B.co", password: "longenough" })).status, 409);

  const prefs = { weights: { temperature: 5, humidity: 1, rain: 2, clouds: 1, wind: 1, air: 3, pollen: 2.5 }, idealLoF: 65, idealHiF: 78 };
  r = await call("PUT", "/profile", { profile: { places: [seattle, { zip: "bad" }], prefs, units: "metric" } });
  assert.equal(r.status, 200);
  assert.equal((await call("PUT", "/profile", { profile: { places: "nope" } })).status, 400);
  assert.deepEqual((await call("GET", "/me")).body.profile, { places: [seattle], prefs, units: "metric" });

  // Cross-site and non-JSON writes are refused.
  assert.equal((await call("PUT", "/profile", { profile: {} }, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await call("PUT", "/profile", { profile: {} }, { "Content-Type": "text/plain" })).status, 415);

  assert.equal((await call("POST", "/logout", {})).status, 204);
  assert.equal((await call("GET", "/me")).body.email, null);

  assert.equal((await call("POST", "/login", { email: "a@b.co", password: "wrongpass" })).status, 401);
  r = await call("POST", "/login", { email: "a@b.co", password: "longenough" });
  assert.equal(r.status, 200);
  assert.equal(r.body.profile.places[0].zip, "98101");

  assert.equal((await call("POST", "/password", { password: "longenough", newPassword: "evenlonger" })).status, 200);
  assert.equal((await call("GET", "/me")).body.email, "A@b.co");
  assert.equal((await call("POST", "/delete-account", { password: "nope" })).status, 401);
  assert.equal((await call("POST", "/delete-account", { password: "evenlonger" })).status, 204);
  assert.equal((await call("POST", "/login", { email: "a@b.co", password: "evenlonger" })).status, 401);
});

test("feedback: anyone can send, only the owner account can read it", async () => {
  cookie = "";
  assert.equal((await call("POST", "/feedback", { kind: "bug", message: "" })).status, 400);
  assert.equal((await call("POST", "/feedback", { kind: "bug", message: "hi there", email: "nope" })).status, 400);
  assert.equal((await call("POST", "/feedback", { kind: "bug", message: "spam", website: "x.com" })).status, 200, "bots get a quiet ok");
  let r = await call("POST", "/feedback", { kind: "weird", message: "  The map is blank on my phone  ", email: "fan@x.co", page: "/map?m=7", screen: "390x844", theme: "dark" });
  assert.equal(r.status, 201);
  assert.equal((await call("POST", "/feedback", { message: "x" }, { Origin: "https://evil.example" })).status, 403, "cross-site refused");
  assert.equal((await call("GET", "/feedback")).status, 403, "signed out can't read");

  await call("POST", "/signup", { email: "someone@b.co", password: "longenough" }, { "CF-Connecting-IP": "203.0.113.8" });
  assert.equal((await call("GET", "/feedback")).status, 403, "other accounts can't read");

  cookie = "";
  assert.equal((await call("POST", "/signup", { email: "boss@b.co", password: "longenough" }, { "CF-Connecting-IP": "203.0.113.9" })).status, 201);
  r = await call("GET", "/feedback");
  assert.equal(r.status, 200);
  assert.equal(r.body.items.length, 1, "the honeypot message was not saved");
  const f = r.body.items[0];
  assert.equal(f.message, "The map is blank on my phone");
  assert.equal(f.kind, "other");
  assert.equal(f.email, "fan@x.co");
  assert.equal(f.page, "/map?m=7");
  assert.equal(f.status, "new");
  assert.equal((await call("POST", "/feedback-status", { id: f.id, status: "done" })).status, 200);
  assert.equal((await call("GET", "/feedback")).body.items[0].status, "done");
  assert.equal((await call("POST", "/feedback-status", { id: f.id, status: "delete" })).status, 200);
  assert.equal((await call("GET", "/feedback")).body.items.length, 0);
});
