// Ad-free subscriptions with Stripe: Checkout to subscribe, Stripe's customer portal to manage or cancel,
// and a webhook that keeps the subscriptions table (worker/accounts.js) in step. An ad-free account gets
// no ads (worker/ads.js). Talks to Stripe's REST API with fetch, so there's no SDK to bundle.
//
// Settings (nothing here works until they're set; none of them go in the repo):
//   STRIPE_SECRET_KEY      secret: sk_test_... while testing, sk_live_... for real payments
//   STRIPE_WEBHOOK_SECRET  secret: whsec_... from the webhook endpoint for https://fairweather.megaden.cc/api/stripe-webhook
//   STRIPE_PRICE_MONTHLY   var: price_... of the monthly price (optional if there's a yearly one)
//   STRIPE_PRICE_YEARLY    var: price_... of the yearly price (optional if there's a monthly one)
// The "Go ad-free" offer shows only once ads are on (ADS_ENABLED), or any time with a test key, so the
// whole flow can be tried with Stripe's test cards before going live.

import { currentUser, init } from "./accounts.js";
import { adsOn } from "./ads.js";

const API = "https://api.stripe.com/v1";
const AD_FREE = new Set(["active", "trialing", "past_due"]); // past_due: Stripe is still retrying the card
const PLANS = { monthly: "STRIPE_PRICE_MONTHLY", yearly: "STRIPE_PRICE_YEARLY" };
const TOLERANCE_S = 300; // reject webhook signatures older than 5 minutes (replays)
const enc = new TextEncoder();

const priceId = (env, plan) => (/^price_\w+$/.test(env[PLANS[plan]] || "") ? env[PLANS[plan]] : null);
const testMode = (env) => /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY || "");
export const billingOn = (env) =>
  Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET && (priceId(env, "monthly") || priceId(env, "yearly")) && (adsOn(env) || testMode(env)));

function json(code, body) {
  return new Response(JSON.stringify(body), { status: code, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

// One Stripe API call. Params become a form body (Stripe's format: a[b][c]=v).
async function stripe(env, method, path, params) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      ...(params ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: params ? new URLSearchParams(params) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`stripe ${path} ${res.status}: ${data?.error?.message || ""}`), { stripe: true });
  return data;
}

const subRow = (db, userId) => db.prepare("SELECT * FROM subscriptions WHERE user_id = ?").bind(userId).first();
const isActive = (row) => Boolean(row && AD_FREE.has(row.status));

// True when the visitor is signed in with a live ad-free subscription.
export async function isAdFree(env, req) {
  if (!env.DB || !/(?:^|;\s*)(__Host-weatherhub|weatherhub_sid)=/.test(req.headers.get("Cookie") || "")) return false;
  try {
    await init(env.DB);
    const u = await currentUser(env.DB, req);
    return u ? isActive(await subRow(env.DB, u.id)) : false;
  } catch (e) {
    console.error("ad-free check", e);
    return false;
  }
}

// When an account is deleted, its subscription is cancelled right away so it isn't charged again.
export async function cancelForUser(env, db, userId) {
  const row = await subRow(db, userId).catch(() => null);
  if (!row?.sub_id || !isActive(row) || !env.STRIPE_SECRET_KEY) return;
  try {
    await stripe(env, "DELETE", `/subscriptions/${encodeURIComponent(row.sub_id)}`);
  } catch (e) {
    console.error("cancel on delete", e);
  }
}

// A price's amount and interval, for the offer's labels. Cached at the edge for an hour.
async function priceInfo(env, id) {
  const key = new Request(`https://billing.local/price/${id}`);
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  const p = await stripe(env, "GET", `/prices/${encodeURIComponent(id)}`);
  const info = { amount: p.unit_amount, currency: p.currency, interval: p.recurring?.interval || null };
  await caches.default.put(key, new Response(JSON.stringify(info), { headers: { "Cache-Control": "max-age=3600" } }));
  return info;
}

// Where to send someone back to: a path on this site only.
const backPath = (v) => (typeof v === "string" && /^\/(?!\/)[\w\-./?=&%#]*$/.test(v) && v.length < 300 ? v : "/");
const withParam = (path, k, v) => {
  const [p, hash = ""] = path.split("#");
  return `${p}${p.includes("?") ? "&" : "?"}${k}=${v}${hash ? `#${hash}` : ""}`;
};

const routes = {
  // What the Favorites sidebar shows (public/adfree.js).
  "GET /api/billing": async (req, env, db) => {
    if (!billingOn(env)) return json(200, { available: false });
    const u = await currentUser(db, req);
    const row = u ? await subRow(db, u.id) : null;
    const plans = [];
    for (const plan of Object.keys(PLANS)) {
      const id = priceId(env, plan);
      if (!id) continue;
      try {
        plans.push({ plan, ...(await priceInfo(env, id)) });
      } catch (e) {
        console.error("price", plan, e);
      }
    }
    return json(200, {
      available: plans.length > 0,
      test: testMode(env),
      signedIn: Boolean(u),
      adFree: isActive(row),
      status: row?.status || null,
      renews: row?.period_end || null,
      manage: Boolean(row?.customer),
      plans,
    });
  },

  // Starts Stripe Checkout and answers with the page to send the visitor to.
  "POST /api/billing/checkout": async (req, env, db, url) => {
    if (!billingOn(env)) return json(404, { error: "Ad-free isn't available yet." });
    const u = await currentUser(db, req);
    if (!u) return json(401, { error: "Sign in first, so the ad-free subscription can go on your account." });
    const b = await req.json().catch(() => ({}));
    const price = priceId(env, b.plan);
    if (!price) return json(400, { error: "Pick monthly or yearly." });
    const row = await subRow(db, u.id);
    if (isActive(row)) return json(409, { error: "Your account is already ad-free." });
    const back = backPath(b.back);
    const params = {
      mode: "subscription",
      "line_items[0][price]": price,
      "line_items[0][quantity]": "1",
      client_reference_id: String(u.id),
      "metadata[user_id]": String(u.id),
      "subscription_data[metadata][user_id]": String(u.id),
      allow_promotion_codes: "true",
      success_url: `${url.origin}${withParam(back, "adfree", "thanks")}`,
      cancel_url: `${url.origin}${back}`,
    };
    if (row?.customer) params.customer = row.customer;
    else params.customer_email = u.email;
    const session = await stripe(env, "POST", "/checkout/sessions", params);
    return json(200, { url: session.url });
  },

  // Opens Stripe's customer portal: cancel, switch plans, update the card, see invoices.
  "POST /api/billing/portal": async (req, env, db, url) => {
    if (!env.STRIPE_SECRET_KEY) return json(404, { error: "Ad-free isn't available yet." });
    const u = await currentUser(db, req);
    if (!u) return json(401, { error: "Sign in first." });
    const row = await subRow(db, u.id);
    if (!row?.customer) return json(404, { error: "There's no subscription on this account." });
    const b = await req.json().catch(() => ({}));
    const session = await stripe(env, "POST", "/billing_portal/sessions", { customer: row.customer, return_url: `${url.origin}${backPath(b.back)}` });
    return json(200, { url: session.url });
  },
};

// Stripe-Signature: "t=1700000000,v1=hex,..." signs `${t}.${body}` with the endpoint's secret (HMAC-SHA256).
export async function verifySignature(secret, header, payload, nowS = Math.floor(Date.now() / 1000)) {
  const parts = String(header || "").split(",").map((p) => p.split("="));
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!Number.isFinite(t) || !sigs.length || Math.abs(nowS - t) > TOLERANCE_S) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${payload}`)));
  const want = [...mac].map((x) => x.toString(16).padStart(2, "0")).join("");
  return sigs.some((s) => {
    if (s.length !== want.length) return false;
    let diff = 0;
    for (let i = 0; i < s.length; i++) diff |= s.charCodeAt(i) ^ want.charCodeAt(i);
    return diff === 0;
  });
}

// Saves what an event says about a user's subscription. Events can arrive out of order, so an older
// event never overwrites a newer one.
async function save(db, userId, fields, at) {
  await db.prepare(`INSERT INTO subscriptions (user_id, customer, sub_id, status, period_end, updated) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      customer = COALESCE(excluded.customer, customer),
      sub_id = COALESCE(excluded.sub_id, sub_id),
      status = CASE WHEN excluded.updated >= updated THEN COALESCE(excluded.status, status) ELSE status END,
      period_end = CASE WHEN excluded.updated >= updated THEN COALESCE(excluded.period_end, period_end) ELSE period_end END,
      updated = MAX(updated, excluded.updated)`)
    .bind(userId, fields.customer ?? null, fields.sub_id ?? null, fields.status ?? null, fields.period_end ?? null, at)
    .run();
}

async function userFor(db, metaId, customer) {
  const id = Number(metaId);
  if (Number.isInteger(id) && id > 0) return id;
  if (!customer) return null;
  const row = await db.prepare("SELECT user_id FROM subscriptions WHERE customer = ?").bind(customer).first();
  return row?.user_id ?? null;
}

async function webhook(req, env, db) {
  if (!env.STRIPE_WEBHOOK_SECRET) return json(404, { error: "Not set up" });
  const payload = await req.text();
  if (payload.length > 512 * 1024) return json(413, { error: "Too big" });
  if (!(await verifySignature(env.STRIPE_WEBHOOK_SECRET, req.headers.get("Stripe-Signature"), payload))) return json(400, { error: "Bad signature" });
  const event = JSON.parse(payload);
  const obj = event.data?.object || {};
  const at = (event.created || Math.floor(Date.now() / 1000)) * 1000;
  const id = (v) => (typeof v === "string" ? v : v?.id || null);

  if (event.type === "checkout.session.completed" && obj.mode === "subscription") {
    const userId = await userFor(db, obj.client_reference_id || obj.metadata?.user_id, id(obj.customer));
    const paid = obj.payment_status === "paid" || obj.payment_status === "no_payment_required";
    if (userId) await save(db, userId, { customer: id(obj.customer), sub_id: id(obj.subscription), status: paid ? "active" : null }, at);
  } else if (/^customer\.subscription\.(created|updated|deleted)$/.test(event.type)) {
    const userId = await userFor(db, obj.metadata?.user_id, id(obj.customer));
    // Newer API versions keep the period end on the subscription's items.
    const end = obj.current_period_end ?? obj.items?.data?.[0]?.current_period_end ?? null;
    const status = event.type === "customer.subscription.deleted" ? "canceled" : obj.status;
    if (userId) await save(db, userId, { customer: id(obj.customer), sub_id: obj.id, status, period_end: end ? end * 1000 : null }, at);
    else console.warn("subscription event for an unknown customer", obj.id);
  }
  return json(200, { received: true });
}

// Handles /api/billing, /api/billing/checkout, /api/billing/portal and /api/stripe-webhook, or null.
export async function billing(req, env, url) {
  const isHook = url.pathname === "/api/stripe-webhook";
  const route = routes[`${req.method} ${url.pathname}`];
  if (!route && !(isHook && req.method === "POST")) return null;
  if (!env.DB) return json(503, { error: "Accounts are not set up on this server." });
  if (!isHook && req.method !== "GET") {
    // Same-origin JSON only, like the account routes.
    const origin = req.headers.get("Origin");
    if (origin && origin !== url.origin) return json(403, { error: "Cross-site request refused" });
    if (!/^application\/json\b/.test(req.headers.get("Content-Type") || "")) return json(415, { error: "Send JSON" });
  }
  try {
    await init(env.DB);
    return isHook ? await webhook(req, env, env.DB) : await route(req, env, env.DB, url);
  } catch (e) {
    console.error(url.pathname, e);
    return json(e.stripe ? 502 : 500, { error: e.stripe ? "Stripe didn't respond. Please try again." : "Something went wrong on our end." });
  }
}
