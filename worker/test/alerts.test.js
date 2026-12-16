// Great-day alerts: Web Push encryption and signing, the alert routes and the evening cron check.
// D1 is node:sqlite in memory; the National Weather Service and the push service are faked.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import worker from "../index.js";
import { alertMessage, alertsTick, greatPlaces, localDate, nextAt } from "../alerts.js";
import { b64u, encrypt, forgetKeys, unb64u, validEndpoint, vapidAuth, vapidKeys } from "../webpush.js";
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
let env, pushes, nwsCalls, grid;

// A warm, dry, light-wind grid: every day scores in the 90s.
function niceGrid() {
  const g = fakeGrid();
  const flat = (v) => ({ values: [{ validTime: `${g.properties.validTimes.split("/")[0]}/P8D`, value: v }] });
  Object.assign(g.properties, {
    temperature: flat(23), apparentTemperature: flat(24), dewpoint: flat(8), skyCover: flat(20), windSpeed: flat(8),
    probabilityOfPrecipitation: flat(0), quantitativePrecipitation: flat(0),
    weather: { values: [{ validTime: `${g.properties.validTimes.split("/")[0]}/P8D`, value: [{ coverage: null, weather: null, intensity: null }] }] },
  });
  return g;
}

beforeEach(() => {
  for (const t of ["push_subs", "forecasts", "attempts", "settings"]) {
    try { DB.sql.exec(`DELETE FROM ${t}`); } catch { /* not made yet */ }
  }
  forgetKeys();
  pushes = [];
  nwsCalls = 0;
  grid = niceGrid();
  const kv = new Map();
  env = {
    DB,
    CLIMATE: { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => kv.set(k, v) },
    ASSETS: {
      async fetch(req) {
        try { return new Response(await readFile(new URL(new URL(req.url ?? req).pathname.slice(1), PUBLIC))); } catch { return new Response("", { status: 404 }); }
      },
    },
  };
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (u.hostname === "fcm.googleapis.com") {
      pushes.push({ url: String(url), headers: init.headers, body: init.body });
      return new Response("", { status: u.pathname.includes("gone") ? 410 : 201 });
    }
    if (u.hostname === "api.weather.gov") {
      nwsCalls++;
      if (u.pathname.startsWith("/gridpoints/")) return json200(grid);
    }
    return fakeOutside(url);
  };
});

// A browser's push subscription: its own ECDH key pair and auth secret, like PushManager makes.
async function browserSub(name = "abc") {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { pair, auth, json: { endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: { p256dh: b64u(raw), auth: b64u(auth) } } };
}

// RFC 8291 decryption, as the browser does it.
async function decrypt(bodyBytes, pair, auth) {
  const body = new Uint8Array(bodyBytes);
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const sealed = body.slice(21 + idlen);
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, pair.privateKey, 256));
  const hk = async (s, ikm, info, n) => new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: s, info }, await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), n * 8));
  const te = new TextEncoder();
  const ikm = await hk(auth, shared, new Uint8Array([...te.encode("WebPush: info\0"), ...uaPublic, ...asPublic]), 32);
  const cek = await hk(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hk(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, aes, sealed));
  assert.equal(plain.at(-1), 2, "last-record delimiter");
  return new TextDecoder().decode(plain.slice(0, -1));
}

const call = (method, path, body, headers = {}) => worker.fetch(new Request(ORIGIN + path, {
  method, headers: { "Content-Type": "application/json", Origin: ORIGIN, ...headers }, body: body ? JSON.stringify(body) : undefined,
}), env, ctx);

test("encryption matches the worked example in RFC 8291 appendix A", async () => {
  const asPublic = unb64u("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
  const jwk = { kty: "EC", crv: "P-256", d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", x: b64u(asPublic.slice(1, 33)), y: b64u(asPublic.slice(33)) };
  const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const publicKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, true, []);
  const body = await encrypt("When I grow up, I want to be a watermelon", {
    p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
  }, { salt: unb64u("DGv6ra1nlYgDCS1FRnbzlw"), serverKeys: { privateKey, publicKey } });
  assert.equal(b64u(body),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

test("a browser can decrypt what the worker sends, and the VAPID token verifies", async () => {
  const b = await browserSub();
  const body = await encrypt('{"hi":1}', b.json.keys);
  assert.equal(await decrypt(body, b.pair, b.auth), '{"hi":1}');

  const keys = await vapidKeys(DB);
  assert.deepEqual(await vapidKeys(DB), keys, "same key every time");
  const auth = await vapidAuth(b.json.endpoint, keys, "https://fairweather.megaden.cc", Date.UTC(2026, 11, 15));
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(auth);
  assert.equal(k, keys.publicKey);
  const [h, c, s] = jwt.split(".");
  const claims = JSON.parse(new TextDecoder().decode(unb64u(c)));
  assert.equal(claims.aud, "https://fcm.googleapis.com");
  assert.equal(claims.sub, "https://fairweather.megaden.cc");
  const pub = await crypto.subtle.importKey("raw", unb64u(keys.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, unb64u(s), new TextEncoder().encode(`${h}.${c}`)));
});

test("only real push services are accepted as endpoints", () => {
  assert.ok(validEndpoint("https://fcm.googleapis.com/fcm/send/x"));
  assert.ok(validEndpoint("https://web.push.apple.com/QX"));
  assert.ok(validEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x"));
  assert.ok(validEndpoint("https://wns2-bl2p.notify.windows.com/w/?token=x"));
  assert.ok(!validEndpoint("https://evil.example.com/fcm.googleapis.com"));
  assert.ok(!validEndpoint("http://fcm.googleapis.com/x"));
  assert.ok(!validEndpoint("not a url"));
});

test("6 PM local is found across time zones and daylight-saving changes", () => {
  // 12/15/2026 20:00 UTC = noon in Los Angeles: next 6 PM is 02:00 UTC on the 16th.
  assert.equal(new Date(nextAt("America/Los_Angeles", 18, Date.UTC(2026, 11, 15, 20))).toISOString(), "2026-12-16T02:00:00.000Z");
  // Already past 6 PM in New York (23:30 UTC = 6:30 PM): tomorrow's.
  assert.equal(new Date(nextAt("America/New_York", 18, Date.UTC(2026, 11, 15, 23, 30))).toISOString(), "2026-12-16T23:00:00.000Z");
  // Spring forward (3/8/2026): 6 PM is then 22:00 UTC in New York.
  assert.equal(new Date(nextAt("America/New_York", 18, Date.UTC(2026, 2, 8, 12))).toISOString(), "2026-03-08T22:00:00.000Z");
  assert.equal(new Date(nextAt("Pacific/Honolulu", 18, Date.UTC(2026, 6, 1))).toISOString(), "2026-07-01T04:00:00.000Z");
  assert.equal(localDate(Date.UTC(2026, 11, 16, 2), "America/Los_Angeles"), "2026-12-15");
});

test("great places use personal weights, and the message reads well", () => {
  const f = { days: { date: ["2026-12-16"], hi: [24], lo: [12], feels: [24], dew: [8], pop: [20], precip: [0], cloud: [20], wind: [8] } };
  const hot = { days: { ...f.days, feels: [33] } };
  const forecasts = new Map([["92101", f], ["78701", hot]]);
  const places = [{ zip: "92101", city: "San Diego", state: "CA" }, { zip: "78701", city: "Austin", state: "TX" }];
  const great = greatPlaces(places, forecasts, "2026-12-16", null);
  assert.deepEqual(great.map((p) => p.zip), ["92101"]);
  const msg = alertMessage(great, "us");
  assert.equal(msg.title, "Tomorrow looks great in San Diego");
  assert.match(msg.body, /^Nice weather score \d+\. High 75°, low 54°, 20% chance of rain\.$/);
  assert.equal(msg.url, "/?zip=92101&view=live");
  assert.match(alertMessage(great, "metric").body, /High 24°, low 12°/);
  // Someone who likes it hot: Austin is great for them too.
  const two = greatPlaces(places, forecasts, "2026-12-16", { idealLoF: 85, idealHiF: 95 });
  assert.ok(two.some((p) => p.zip === "78701"));
  assert.equal(greatPlaces(places, forecasts, "2026-12-17", null).length, 0, "no forecast for that date");
  const many = alertMessage([1, 2, 3, 4, 5, 6].map((i) => ({ zip: `9000${i}`, city: `Town ${i}`, score: 90 - i })), "us");
  assert.equal(many.title, "Tomorrow looks great in 6 of your places");
  assert.equal(many.body, "Town 1 89 · Town 2 88 · Town 3 87 · Town 4 86 and 2 more");
});

test("turning alerts on, testing, updating and turning them off", async () => {
  const key = await (await worker.fetch(new Request(ORIGIN + "/api/alerts/key"), env, ctx)).json();
  assert.equal(unb64u(key.publicKey).length, 65);

  const b = await browserSub();
  const put = { subscription: b.json, places: [{ zip: "98121", city: "Seattle", state: "WA" }], prefs: { weights: { rain: 9 } }, units: "us", tz: "America/Los_Angeles" };
  let res = await call("PUT", "/api/alerts", put);
  assert.equal(res.status, 200);
  const on = await res.json();
  assert.equal(on.places, 1);
  const row = DB.sql.prepare("SELECT * FROM push_subs").get();
  assert.equal(row.tz, "America/Los_Angeles");
  assert.equal(JSON.parse(row.prefs).weights.rain, 9);

  res = await call("POST", "/api/alerts/test", { endpoint: b.json.endpoint });
  assert.equal(res.status, 200);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].headers["Content-Encoding"], "aes128gcm");
  const msg = JSON.parse(await decrypt(pushes[0].body, b.pair, b.auth));
  assert.equal(msg.title, "Great-day alerts are on");

  // Updating places keeps the scheduled check.
  res = await call("PUT", "/api/alerts", { ...put, places: [...put.places, { zip: "92101", city: "San Diego" }] });
  assert.equal((await res.json()).nextCheck, row.next_at);

  assert.equal((await call("PUT", "/api/alerts", { ...put, subscription: { ...b.json, endpoint: "https://example.com/x" } })).status, 400);
  assert.equal((await call("PUT", "/api/alerts", put, { Origin: "https://evil.example" })).status, 403);

  assert.equal((await call("DELETE", "/api/alerts", { endpoint: b.json.endpoint })).status, 204);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM push_subs").get().n, 0);
});

test("the evening check sends one alert when tomorrow is great, then waits for the next evening", async () => {
  const b = await browserSub();
  await call("PUT", "/api/alerts", { subscription: b.json, places: [{ zip: "98121", city: "Seattle", state: "WA" }], units: "us", tz: "America/Los_Angeles" });
  const { next_at: due } = DB.sql.prepare("SELECT next_at FROM push_subs").get();

  assert.equal(await alertsTick(env, due - 60000), false, "nothing due before 6 PM");
  assert.equal(await alertsTick(env, due + 60000), true);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].headers.Topic, "great-day");
  const msg = JSON.parse(await decrypt(pushes[0].body, b.pair, b.auth));
  assert.equal(msg.title, "Tomorrow looks great in Seattle");
  assert.equal(msg.url, "/?zip=98121&view=live");
  const after = DB.sql.prepare("SELECT next_at, last_sent FROM push_subs").get();
  assert.equal(after.next_at, due + 86400000);
  assert.equal(after.last_sent, localDate(due + 86400000, "America/Los_Angeles"));

  // The forecast is reused by a second browser the same evening: no new NWS calls.
  const calls = nwsCalls;
  const b2 = await browserSub("two");
  await call("PUT", "/api/alerts", { subscription: b2.json, places: [{ zip: "98121", city: "Seattle" }], tz: "America/Los_Angeles" });
  assert.equal(await alertsTick(env, due + 120000), true);
  assert.equal(nwsCalls, calls);
  assert.equal(pushes.length, 2);
});

test("no alert on an ordinary day, and a browser that unsubscribed is forgotten", async () => {
  grid = niceGrid(); // then made cold: 0 °C all week
  grid.properties.apparentTemperature = { values: [{ validTime: grid.properties.validTimes.replace(/\/.*/, '/P8D'), value: 0 }] };
  grid.properties.temperature = grid.properties.apparentTemperature;
  const b = await browserSub("gone");
  await call("PUT", "/api/alerts", { subscription: b.json, places: [{ zip: "98121", city: "Seattle" }], tz: "America/Los_Angeles" });
  const { next_at: due } = DB.sql.prepare("SELECT next_at FROM push_subs").get();
  await alertsTick(env, due + 60000);
  assert.equal(pushes.length, 0);
  assert.equal(DB.sql.prepare("SELECT next_at FROM push_subs").get().next_at, due + 86400000);

  grid = niceGrid();
  DB.sql.exec("DELETE FROM forecasts");
  await alertsTick(env, due + 86400000 + 60000);
  assert.equal(pushes.length, 1);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM push_subs").get().n, 0, "410 from the push service removes it");
});

test("a check that runs very late skips the evening instead of sending at night", async () => {
  const b = await browserSub();
  await call("PUT", "/api/alerts", { subscription: b.json, places: [{ zip: "98121", city: "Seattle" }], tz: "America/Los_Angeles" });
  const { next_at: due } = DB.sql.prepare("SELECT next_at FROM push_subs").get();
  await alertsTick(env, due + 5 * 3600e3);
  assert.equal(pushes.length, 0);
  assert.ok(DB.sql.prepare("SELECT next_at FROM push_subs").get().next_at > due + 5 * 3600e3);
});
