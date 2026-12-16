// Ad-free subscriptions: Stripe Checkout, the webhook and ads switching off for subscribers.
// D1 is stood in for by node:sqlite in memory, and Stripe's API by a fake fetch.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker from "../index.js";
import { verifySignature } from "../billing.js";

// A minimal D1: prepare/bind/first/run/all and batch.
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

const WH_SECRET = "whsec_test123";
const ORIGIN = "https://fairweather.megaden.cc";
let env, stripeCalls, cookie, cached, subs, sessions, kv;
// One database for the whole file (accounts.js creates the tables once per process); emptied before each test.
const DB = fakeD1();
const ctx = { waitUntil: () => {} };

beforeEach(() => {
  env = {
    DB,
    ASSETS: { fetch: async () => new Response("not found", { status: 404 }) },
    STRIPE_SECRET_KEY: "sk_test_abc",
    STRIPE_WEBHOOK_SECRET: WH_SECRET,
    STRIPE_PRICE_MONTHLY: "price_month1",
    STRIPE_PRICE_YEARLY: "price_year1",
    ADMIN_EMAIL: "fan@example.com,bye@example.com",
  };
  for (const t of ["users", "sessions", "attempts", "subscriptions"]) {
    try { DB.sql.exec(`DELETE FROM ${t}`); } catch { /* not created yet */ }
  }
  stripeCalls = [];
  sessions = new Map(); // GET /v1/checkout/sessions/:id
  kv = new Map();
  env.CLIMATE = { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } };
  subs = new Map(); // what Stripe would answer for GET /v1/subscriptions/:id
  cookie = "";
  cached = new Map();
  globalThis.caches = { default: { match: async (r) => cached.get(r.url)?.clone(), put: async (r, res) => cached.set(r.url, res) } };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    assert.equal(u.hostname, "api.stripe.com");
    assert.equal(init.headers.Authorization, "Bearer sk_test_abc");
    const body = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : null;
    stripeCalls.push({ method: init.method, path: u.pathname, body, idem: init.headers["Idempotency-Key"] });
    if (u.pathname.startsWith("/v1/prices/")) {
      const yearly = u.pathname.endsWith("year1");
      return Response.json({ unit_amount: yearly ? 2000 : 300, currency: "usd", recurring: { interval: yearly ? "year" : "month" } });
    }
    if (u.pathname.startsWith("/v1/checkout/sessions/")) {
      const id = u.pathname.split("/").pop();
      return sessions.has(id) ? Response.json(sessions.get(id)) : Response.json({ error: { message: "No such session" } }, { status: 404 });
    }
    if (u.pathname === "/v1/checkout/sessions") return Response.json({ url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    if (u.pathname === "/v1/billing_portal/sessions") return Response.json({ url: "https://billing.stripe.com/p/session/test_1" });
    if (u.pathname.startsWith("/v1/subscriptions/")) {
      const id = u.pathname.split("/").pop();
      if (init.method === "DELETE") return Response.json({ id, status: "canceled" });
      return subs.has(id) ? Response.json(subs.get(id)) : Response.json({ error: { message: "No such subscription" } }, { status: 404 });
    }
    return Response.json({ error: { message: "unknown" } }, { status: 404 });
  };
});

async function call(method, path, body, headers = {}) {
  const req = new Request(ORIGIN + path, {
    method,
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), Cookie: cookie, ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const res = await worker.fetch(req, env, ctx);
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0];
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function signed(event, t = Math.floor(Date.now() / 1000)) {
  const payload = JSON.stringify(event);
  const sig = createHmac("sha256", WH_SECRET).update(`${t}.${payload}`).digest("hex");
  return { payload, header: `t=${t},v1=${sig}` };
}
const sub = (id, userId, status, { end = 1900000000, cancelAtEnd = false, price = "price_year1", customer = "cus_1" } = {}) => ({
  id, customer, status, cancel_at_period_end: cancelAtEnd, metadata: userId ? { user_id: String(userId) } : {},
  items: { data: [{ price: { id: price }, current_period_end: end }] },
});
const hook = ({ payload, header }) => call("POST", "/api/stripe-webhook", payload, { "Content-Type": "application/json", "Stripe-Signature": header });

test("billing stays hidden until Stripe is set up, and with a live key until ads are on", async () => {
  delete env.STRIPE_SECRET_KEY;
  assert.deepEqual((await call("GET", "/api/billing")).body, { available: false });
  env.STRIPE_SECRET_KEY = "sk_live_abc";
  assert.deepEqual((await call("GET", "/api/billing")).body, { available: false }, "live key, ads off");
  assert.equal((await call("POST", "/api/billing/checkout", { plan: "monthly" })).status, 404);
});

test("with a test key, only the site owner sees the offer", async () => {
  assert.deepEqual((await call("GET", "/api/billing")).body, { available: false }, "signed out");
  await call("POST", "/api/signup", { email: "visitor@example.com", password: "longenough" });
  assert.deepEqual((await call("GET", "/api/billing")).body, { available: false, signedIn: true, owner: false, ownerSet: true }, "not the owner");
  assert.equal((await call("POST", "/api/billing/checkout", { plan: "monthly" })).status, 404);
  env.STRIPE_SECRET_KEY = "sk_live_abc";
  env.ADS_ENABLED = "true";
  env.ADSENSE_CLIENT = "ca-pub-1234567890123456";
  globalThis.fetch = async () => Response.json({ unit_amount: 300, currency: "usd", recurring: { interval: "month" } });
  const open = (await call("GET", "/api/billing")).body;
  assert.equal(open.available, true, "live key + ads on: everyone");
  assert.equal(open.limits, true, "where Plus can be bought, the free limits apply");
  assert.equal(open.plus, false);
  assert.equal(open.owner, false);
});

test("Plus: limits only where it can be bought, and the owner is told who they are", async () => {
  // Signed out with a test key: nothing to buy, so no limits (the answer has no limits flag at all).
  assert.equal((await call("GET", "/api/billing")).body.limits, undefined);
  await call("POST", "/api/signup", { email: "fan@example.com", password: "longenough" });
  const owner = (await call("GET", "/api/billing")).body;
  assert.equal(owner.available, true);
  assert.equal(owner.limits, true);
  assert.equal(owner.plus, false);
  assert.equal(owner.owner, true);
});

test("subscribe, become ad-free through the webhook, manage, and cancel", async () => {
  let r;
  assert.equal((await call("POST", "/api/billing/checkout", { plan: "monthly" })).status, 401, "must sign in");
  r = await call("POST", "/api/signup", { email: "fan@example.com", password: "longenough" });
  assert.equal(r.status, 201);
  r = await call("GET", "/api/billing");
  assert.equal(r.body.available, true);
  assert.equal(r.body.signedIn, true);
  assert.deepEqual(r.body.plans, [
    { plan: "monthly", amount: 300, currency: "usd", interval: "month" },
    { plan: "yearly", amount: 2000, currency: "usd", interval: "year" },
  ]);
  const userId = env.DB.sql.prepare("SELECT id FROM users").get().id;

  assert.equal((await call("POST", "/api/billing/checkout", { plan: "weekly" })).status, 400);
  assert.equal((await call("POST", "/api/billing/checkout", { plan: "yearly" }, { Origin: "https://evil.example" })).status, 403);
  r = await call("POST", "/api/billing/checkout", { plan: "yearly", back: "/weather/wa/seattle" });
  assert.equal(r.status, 200);
  assert.equal(r.body.url, "https://checkout.stripe.com/c/pay/cs_test_1");
  const co = stripeCalls.find((c) => c.path === "/v1/checkout/sessions").body;
  assert.equal(co.mode, "subscription");
  assert.equal(co["line_items[0][price]"], "price_year1");
  assert.equal(co.client_reference_id, String(userId));
  assert.equal(co["subscription_data[metadata][user_id]"], String(userId));
  assert.equal(co.customer_email, "fan@example.com");
  assert.equal(co.success_url, `${ORIGIN}/weather/wa/seattle?adfree=thanks&cs={CHECKOUT_SESSION_ID}`);
  assert.equal(co.cancel_url, `${ORIGIN}/weather/wa/seattle`);
  await call("POST", "/api/billing/checkout", { plan: "yearly", back: "//evil.example/x" });
  assert.equal(stripeCalls.filter((c) => c.path === "/v1/checkout/sessions")[1].body.cancel_url, `${ORIGIN}/`, "no off-site return");

  // A forged or stale webhook is refused and changes nothing.
  subs.set("sub_1", sub("sub_1", userId, "active"));
  const done = { id: "evt_1", type: "checkout.session.completed", created: 1000, data: { object: { mode: "subscription", client_reference_id: String(userId), customer: "cus_1", subscription: "sub_1", payment_status: "paid" } } };
  assert.equal((await hook({ payload: JSON.stringify(done), header: "t=1,v1=00" })).status, 400);
  assert.equal((await hook(signed(done, Math.floor(Date.now() / 1000) - 3600))).status, 400);
  assert.equal((await call("GET", "/api/billing")).body.adFree, false);

  // Checkout completes: the subscription is read fresh from Stripe and stored.
  assert.equal((await hook(signed(done))).status, 200);
  assert.ok(stripeCalls.some((c) => c.method === "GET" && c.path === "/v1/subscriptions/sub_1"), "re-reads the subscription");
  r = await call("GET", "/api/billing");
  assert.equal(r.body.adFree, true);
  assert.equal(r.body.manage, true);
  assert.equal(r.body.renews, 1900000000 * 1000);
  assert.equal(r.body.ending, false);
  assert.equal((await call("POST", "/api/billing/checkout", { plan: "monthly" })).status, 409, "already ad-free");

  // Ads are off for this visitor even with ads switched on.
  env.ADS_ENABLED = "true";
  env.ADSENSE_CLIENT = "ca-pub-1234567890123456";
  assert.deepEqual((await call("GET", "/api/ads")).body, { on: false });
  const saved = cookie;
  cookie = "";
  assert.equal((await call("GET", "/api/ads")).body.on, true, "signed-out visitors still get ads");
  cookie = saved;

  // A stale event arriving late (it says "incomplete") still stores Stripe's current state.
  const stale = { id: "evt_0", type: "customer.subscription.created", created: 900, data: { object: { ...sub("sub_1", userId, "incomplete") } } };
  await hook(signed(stale));
  await hook(signed(stale)); // and a duplicate
  assert.equal((await call("GET", "/api/billing")).body.status, "active");

  // A failed renewal (invoice event) moves it to past_due: still ad-free while Stripe retries.
  subs.set("sub_1", sub("sub_1", userId, "past_due"));
  await hook(signed({ id: "evt_2", type: "invoice.payment_failed", created: 2000, data: { object: { parent: { subscription_details: { subscription: "sub_1" } } } } }));
  r = await call("GET", "/api/billing");
  assert.equal(r.body.status, "past_due");
  assert.equal(r.body.adFree, true);

  r = await call("POST", "/api/billing/portal", { back: "/" });
  assert.equal(r.body.url, "https://billing.stripe.com/p/session/test_1");
  assert.equal(stripeCalls.find((c) => c.path === "/v1/billing_portal/sessions").body.customer, "cus_1");

  // Cancelled in the portal: ad-free until the period ends, then ads come back.
  subs.set("sub_1", sub("sub_1", userId, "active", { cancelAtEnd: true }));
  await hook(signed({ id: "evt_3", type: "customer.subscription.updated", created: 3000, data: { object: { id: "sub_1" } } }));
  r = await call("GET", "/api/billing");
  assert.equal(r.body.adFree, true);
  assert.equal(r.body.ending, true);
  subs.set("sub_1", sub("sub_1", userId, "canceled"));
  await hook(signed({ id: "evt_4", type: "customer.subscription.deleted", created: 4000, data: { object: { id: "sub_1" } } }));
  r = await call("GET", "/api/billing");
  assert.equal(r.body.adFree, false);
  assert.equal((await call("GET", "/api/ads")).body.on, true);

  // Resubscribing reuses the Stripe customer; a double click reuses one Checkout Session.
  await call("POST", "/api/billing/checkout", { plan: "monthly" });
  await call("POST", "/api/billing/checkout", { plan: "monthly" });
  const two = stripeCalls.filter((c) => c.path === "/v1/checkout/sessions").slice(-2);
  assert.equal(two[0].body.customer, "cus_1");
  assert.equal(two[0].body.customer_email, undefined);
  assert.ok(two[0].idem && two[0].idem === two[1].idem, "same idempotency key");

  // A subscription to some other product never makes anyone ad-free.
  subs.set("sub_x", sub("sub_x", userId, "active", { price: "price_other" }));
  await hook(signed({ id: "evt_5", type: "customer.subscription.created", created: 5000, data: { object: { id: "sub_x" } } }));
  assert.equal((await call("GET", "/api/billing")).body.adFree, false);
});

test("deleting an account cancels its subscription in Stripe", async () => {
  await call("POST", "/api/signup", { email: "bye@example.com", password: "longenough" });
  const userId = env.DB.sql.prepare("SELECT id FROM users").get().id;
  subs.set("sub_9", sub("sub_9", userId, "active", { customer: "cus_9" }));
  await hook(signed({ id: "evt_1", type: "checkout.session.completed", created: 1000, data: { object: { mode: "subscription", client_reference_id: String(userId), customer: "cus_9", subscription: "sub_9", payment_status: "paid" } } }));
  assert.equal((await call("POST", "/api/delete-account", { password: "longenough" })).status, 204);
  const del = stripeCalls.filter((c) => c.method === "DELETE");
  assert.deepEqual(del.map((c) => c.path), ["/v1/subscriptions/sub_9"]);
  assert.equal(del[0].idem, "cancel-sub_9");
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM subscriptions").get().n, 0);
});

test("webhook signatures", async () => {
  const t = 1700000000;
  const sig = createHmac("sha256", "whsec_x").update(`${t}.{"a":1}`).digest("hex");
  assert.equal(await verifySignature("whsec_x", `t=${t},v1=${sig}`, '{"a":1}', t + 10), true);
  assert.equal(await verifySignature("whsec_x", `t=${t},v1=deadbeef,v1=${sig}`, '{"a":1}', t), true, "any v1 may match (secret rotation)");
  assert.equal(await verifySignature("whsec_x", `t=${t},v1=${sig}`, '{"a":2}', t), false, "body changed");
  assert.equal(await verifySignature("whsec_y", `t=${t},v1=${sig}`, '{"a":1}', t), false, "other secret");
  assert.equal(await verifySignature("whsec_x", `t=${t},v1=${sig}`, '{"a":1}', t + 301), false, "too old");
  assert.equal(await verifySignature("whsec_x", "", '{"a":1}', t), false);
});

test("settings pasted with spaces or quotes still work, and the owner is told what's missing", async () => {
  env.STRIPE_SECRET_KEY = ' "sk_test_abc"\n';
  env.STRIPE_PRICE_MONTHLY = " price_month1 ";
  await call("POST", "/api/signup", { email: "fan@example.com", password: "longenough" });
  assert.equal((await call("GET", "/api/billing")).body.available, true);

  delete env.STRIPE_WEBHOOK_SECRET;
  env.STRIPE_PRICE_YEARLY = "prod_oops";
  const r = await call("GET", "/api/billing");
  assert.equal(r.body.available, false);
  assert.deepEqual(r.body.setup, ["STRIPE_WEBHOOK_SECRET is not set", "STRIPE_PRICE_YEARLY doesn't look like a price_ ID"]);
  assert.ok(!JSON.stringify(r.body).includes("sk_test_abc"), "never shows values");
  cookie = "";
  assert.deepEqual((await call("GET", "/api/billing")).body, { available: false }, "visitors see nothing");
});

test("ADMIN_EMAIL pasted with quotes or spaces still matches the owner", async () => {
  env.ADMIN_EMAIL = ' "Fan@Example.com"\n';
  await call("POST", "/api/signup", { email: "fan@example.com", password: "longenough" });
  assert.equal((await call("GET", "/api/billing")).body.available, true);
});

test("the return from Checkout confirms the payment even without the webhook", async () => {
  const userId = await signUp("fan@example.com");
  subs.set("sub_7", sub("sub_7", userId, "active"));
  sessions.set("cs_test_abcdefghijkl", { id: "cs_test_abcdefghijkl", mode: "subscription", status: "complete", client_reference_id: String(userId), subscription: "sub_7" });
  sessions.set("cs_test_otheraccount", { id: "cs_test_otheraccount", mode: "subscription", status: "complete", client_reference_id: "999", subscription: "sub_7" });
  sessions.set("cs_test_notpaidyet00", { id: "cs_test_notpaidyet00", mode: "subscription", status: "open", client_reference_id: String(userId), subscription: null });
  assert.equal((await call("POST", "/api/billing/confirm", { session: "../../x" })).status, 400);
  assert.equal((await call("POST", "/api/billing/confirm", { session: "cs_test_otheraccount" })).status, 403);
  assert.deepEqual((await call("POST", "/api/billing/confirm", { session: "cs_test_notpaidyet00" })).body, { adFree: false });
  assert.equal((await call("GET", "/api/billing")).body.adFree, false);
  assert.deepEqual((await call("POST", "/api/billing/confirm", { session: "cs_test_abcdefghijkl" })).body, { adFree: true });
  assert.equal((await call("GET", "/api/billing")).body.adFree, true);
  cookie = "";
  assert.equal((await call("POST", "/api/billing/confirm", { session: "cs_test_abcdefghijkl" })).status, 401);
});

test("a refused webhook is shown to the site owner until one gets through", async () => {
  await signUp("fan@example.com");
  assert.equal((await call("GET", "/api/billing")).body.webhookError, null);
  const ev = { id: "evt_9", type: "invoice.paid", created: 1, data: { object: { subscription: null } } };
  assert.equal((await hook({ payload: JSON.stringify(ev), header: "t=1,v1=00" })).status, 400);
  assert.match((await call("GET", "/api/billing")).body.webhookError, /signature doesn't match STRIPE_WEBHOOK_SECRET/);
  assert.equal((await hook(signed(ev))).status, 200);
  assert.equal((await call("GET", "/api/billing")).body.webhookError, null);
});

async function signUp(email) {
  await call("POST", "/api/signup", { email, password: "longenough" });
  return env.DB.sql.prepare("SELECT id FROM users WHERE email = ?").get(email).id;
}
