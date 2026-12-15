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
let env, stripeCalls, cookie, cached;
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
  };
  for (const t of ["users", "sessions", "attempts", "subscriptions"]) {
    try { DB.sql.exec(`DELETE FROM ${t}`); } catch { /* not created yet */ }
  }
  stripeCalls = [];
  cookie = "";
  cached = new Map();
  globalThis.caches = { default: { match: async (r) => cached.get(r.url)?.clone(), put: async (r, res) => cached.set(r.url, res) } };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    assert.equal(u.hostname, "api.stripe.com");
    assert.equal(init.headers.Authorization, "Bearer sk_test_abc");
    const body = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : null;
    stripeCalls.push({ method: init.method, path: u.pathname, body });
    if (u.pathname.startsWith("/v1/prices/")) {
      const yearly = u.pathname.endsWith("year1");
      return Response.json({ unit_amount: yearly ? 2000 : 300, currency: "usd", recurring: { interval: yearly ? "year" : "month" } });
    }
    if (u.pathname === "/v1/checkout/sessions") return Response.json({ url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    if (u.pathname === "/v1/billing_portal/sessions") return Response.json({ url: "https://billing.stripe.com/p/session/test_1" });
    if (u.pathname.startsWith("/v1/subscriptions/")) return Response.json({ id: "sub_1", status: "canceled" });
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
const hook = ({ payload, header }) => call("POST", "/api/stripe-webhook", payload, { "Content-Type": "application/json", "Stripe-Signature": header });

test("billing stays hidden until Stripe is set up, and with a live key until ads are on", async () => {
  delete env.STRIPE_SECRET_KEY;
  assert.deepEqual((await call("GET", "/api/billing")).body, { available: false });
  env.STRIPE_SECRET_KEY = "sk_live_abc";
  assert.deepEqual((await call("GET", "/api/billing")).body, { available: false }, "live key, ads off");
  assert.equal((await call("POST", "/api/billing/checkout", { plan: "monthly" })).status, 404);
});

test("subscribe, become ad-free through the webhook, manage, and cancel", async () => {
  let r = await call("GET", "/api/billing");
  assert.equal(r.body.available, true);
  assert.equal(r.body.signedIn, false);
  assert.deepEqual(r.body.plans, [
    { plan: "monthly", amount: 300, currency: "usd", interval: "month" },
    { plan: "yearly", amount: 2000, currency: "usd", interval: "year" },
  ]);
  assert.equal((await call("POST", "/api/billing/checkout", { plan: "monthly" })).status, 401, "must sign in");

  r = await call("POST", "/api/signup", { email: "fan@example.com", password: "longenough" });
  assert.equal(r.status, 201);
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
  assert.equal(co.success_url, `${ORIGIN}/weather/wa/seattle?adfree=thanks`);
  assert.equal(co.cancel_url, `${ORIGIN}/weather/wa/seattle`);
  await call("POST", "/api/billing/checkout", { plan: "yearly", back: "//evil.example/x" });
  assert.equal(stripeCalls.filter((c) => c.path === "/v1/checkout/sessions")[1].body.cancel_url, `${ORIGIN}/`, "no off-site return");

  // A forged or stale webhook is refused and changes nothing.
  const done = { id: "evt_1", type: "checkout.session.completed", created: 1000, data: { object: { mode: "subscription", client_reference_id: String(userId), customer: "cus_1", subscription: "sub_1", payment_status: "paid" } } };
  assert.equal((await hook({ payload: JSON.stringify(done), header: "t=1,v1=00" })).status, 400);
  assert.equal((await hook(signed(done, Math.floor(Date.now() / 1000) - 3600))).status, 400);
  assert.equal((await call("GET", "/api/billing")).body.adFree, false);

  assert.equal((await hook(signed(done))).status, 200);
  r = await call("GET", "/api/billing");
  assert.equal(r.body.adFree, true);
  assert.equal(r.body.manage, true);
  assert.equal((await call("POST", "/api/billing/checkout", { plan: "monthly" })).status, 409, "already ad-free");

  // Ads are off for this visitor even with ads switched on.
  env.ADS_ENABLED = "true";
  env.ADSENSE_CLIENT = "ca-pub-1234567890123456";
  assert.deepEqual((await call("GET", "/api/ads")).body, { on: false });
  const saved = cookie;
  cookie = "";
  assert.equal((await call("GET", "/api/ads")).body.on, true, "signed-out visitors still get ads");
  cookie = saved;

  // The subscription's own events: renewal date, then an older event arriving late changes nothing.
  const sub = (type, status, created, end) => ({ id: `evt_${created}`, type, created, data: { object: { id: "sub_1", customer: "cus_1", status, metadata: { user_id: String(userId) }, items: { data: [{ current_period_end: end }] } } } });
  await hook(signed(sub("customer.subscription.updated", "active", 2000, 1900000000)));
  await hook(signed(sub("customer.subscription.created", "incomplete", 900, 1800000000)));
  r = await call("GET", "/api/billing");
  assert.equal(r.body.status, "active");
  assert.equal(r.body.renews, 1900000000 * 1000);

  r = await call("POST", "/api/billing/portal", { back: "/" });
  assert.equal(r.body.url, "https://billing.stripe.com/p/session/test_1");
  assert.equal(stripeCalls.find((c) => c.path === "/v1/billing_portal/sessions").body.customer, "cus_1");

  // Cancelled in the portal: ads come back; the customer is kept so a new checkout reuses it.
  await hook(signed(sub("customer.subscription.deleted", "canceled", 3000, 1900000000)));
  r = await call("GET", "/api/billing");
  assert.equal(r.body.adFree, false);
  assert.equal((await call("GET", "/api/ads")).body.on, true);
  await call("POST", "/api/billing/checkout", { plan: "monthly" });
  const again = stripeCalls.filter((c) => c.path === "/v1/checkout/sessions").at(-1).body;
  assert.equal(again.customer, "cus_1");
  assert.equal(again.customer_email, undefined);
});

test("deleting an account cancels its subscription in Stripe", async () => {
  await call("POST", "/api/signup", { email: "bye@example.com", password: "longenough" });
  const userId = env.DB.sql.prepare("SELECT id FROM users").get().id;
  await hook(signed({ id: "evt_1", type: "checkout.session.completed", created: 1000, data: { object: { mode: "subscription", client_reference_id: String(userId), customer: "cus_9", subscription: "sub_9", payment_status: "paid" } } }));
  assert.equal((await call("POST", "/api/delete-account", { password: "longenough" })).status, 204);
  assert.deepEqual(stripeCalls.filter((c) => c.method === "DELETE").map((c) => c.path), ["/v1/subscriptions/sub_9"]);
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
