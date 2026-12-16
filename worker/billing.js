// Fairweather Plus subscriptions with Stripe: Checkout to subscribe, Stripe's customer portal to manage or
// cancel, and a webhook that keeps the subscriptions table (worker/accounts.js) in step. A Plus account gets
// no ads (worker/ads.js) and the Plus perks (public/plus.js: live weather anywhere, unlimited favorites,
// every live map layer). The free limits only apply where Plus can be bought (GET /api/billing says
// `limits`), so nobody loses a feature with no way to pay for it. Talks to Stripe's REST API with fetch, so there's no SDK to bundle.
//
// Settings (nothing here works until they're set; none of them go in the repo):
//   STRIPE_SECRET_KEY      secret: sk_test_... while testing, sk_live_... for real payments
//   STRIPE_WEBHOOK_SECRET  secret: whsec_... from the webhook endpoint for https://fairweather.megaden.cc/api/stripe-webhook,
//                          sending checkout.session.completed, customer.subscription.created/updated/deleted,
//                          invoice.paid and invoice.payment_failed
//   STRIPE_PRICE_MONTHLY   var: price_... of the monthly price (optional if there's a yearly one)
//   STRIPE_PRICE_YEARLY    var: price_... of the yearly price (optional if there's a monthly one)
// The Plus offer (and with it the free limits) shows only once ads are on (ADS_ENABLED). With a test key it shows any time, but
// only to the site owner's accounts (ADMIN_EMAIL), so the flow can be tried with Stripe's test cards on
// the live site without visitors seeing a test checkout.

import { currentUser, init, isOwnerEmail, ownerEmails } from "./accounts.js";
import { adsOn } from "./ads.js";

const API = "https://api.stripe.com/v1";
const AD_FREE = new Set(["active", "trialing", "past_due"]); // past_due: Stripe is still retrying the card
const PLANS = { monthly: "STRIPE_PRICE_MONTHLY", yearly: "STRIPE_PRICE_YEARLY" };
const TOLERANCE_S = 300; // reject webhook signatures older than 5 minutes (replays)
const enc = new TextEncoder();
const sha256 = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map((x) => x.toString(16).padStart(2, "0")).join("");

const priceId = (env, plan) => (/^price_\w+$/.test(env[PLANS[plan]] || "") ? env[PLANS[plan]] : null);
const testMode = (env) => /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY || "");
export const billingOn = (env) =>
  Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET && (priceId(env, "monthly") || priceId(env, "yearly")) && (adsOn(env) || testMode(env)));

function json(code, body) {
  return new Response(JSON.stringify(body), { status: code, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

// One Stripe API call. Params become a form body (Stripe's format: a[b][c]=v).
// idem: an idempotency key, so a retried or double-clicked request can't do the same thing twice.
async function stripe(env, method, path, params, idem) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      ...(params ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      ...(idem ? { "Idempotency-Key": idem } : {}),
    },
    body: params ? new URLSearchParams(params) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`stripe ${path} ${res.status}: ${data?.error?.message || ""}`), { stripe: true });
  return data;
}

// What stops the offer from showing, for the owner's eyes.
function setupProblems(env) {
  const out = [];
  if (!/^(sk|rk)_(test|live)_\w+$/.test(env.STRIPE_SECRET_KEY || "")) out.push(env.STRIPE_SECRET_KEY ? "STRIPE_SECRET_KEY doesn't look like an sk_test_ or sk_live_ key" : "STRIPE_SECRET_KEY is not set");
  if (!/^whsec_\w+$/.test(env.STRIPE_WEBHOOK_SECRET || "")) out.push(env.STRIPE_WEBHOOK_SECRET ? "STRIPE_WEBHOOK_SECRET doesn't start with whsec_" : "STRIPE_WEBHOOK_SECRET is not set");
  for (const k of Object.values(PLANS)) if (env[k] && !/^price_\w+$/.test(env[k])) out.push(`${k} doesn't look like a price_ ID`);
  if (!env.STRIPE_PRICE_MONTHLY && !env.STRIPE_PRICE_YEARLY) out.push("STRIPE_PRICE_MONTHLY / STRIPE_PRICE_YEARLY are not set");
  if (!testMode(env) && !adsOn(env)) out.push("live key: the offer waits until ads are on (ADS_ENABLED)");
  return out;
}

const isOwner = (env, u) => Boolean(u) && isOwnerEmail(env, u.email);
// Who may see the offer and check out: everyone with a live key, only the owner with a test key.
const mayBuy = (env, u) => !testMode(env) || isOwner(env, u);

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
export async function cancelForUser(rawEnv, db, userId) {
  const env = cleanSettings(rawEnv);
  const row = await subRow(db, userId).catch(() => null);
  if (!row?.sub_id || !isActive(row) || !env.STRIPE_SECRET_KEY) return;
  try {
    await stripe(env, "DELETE", `/subscriptions/${encodeURIComponent(row.sub_id)}`, null, `cancel-${row.sub_id}`);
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
  // What the Favorites sidebar's Plus box and the Plus limits go by (public/plus.js).
  // plus: this account has Plus. limits: the free limits apply to this visitor (Plus can be bought here).
  "GET /api/billing": async (req, env, db) => {
    const u = await currentUser(db, req);
    // The site owner gets told what's missing, so setup problems are visible (names only, never values).
    const setup = isOwner(env, u) ? setupProblems(env) : null;
    if (!billingOn(env) || !mayBuy(env, u)) {
      if (setup?.length) return json(200, { available: false, setup });
      // Signed in but hidden: say whether this account counts as the owner, so a wrong ADMIN_EMAIL is easy to spot.
      if (u) return json(200, { available: false, signedIn: true, owner: isOwner(env, u), ownerSet: ownerEmails(env).length > 0 });
      return json(200, { available: false });
    }
    const row = u ? await subRow(db, u.id) : null;
    const plans = [];
    const priceErrors = [];
    for (const plan of Object.keys(PLANS)) {
      const id = priceId(env, plan);
      if (!id) continue;
      try {
        plans.push({ plan, ...(await priceInfo(env, id)) });
      } catch (e) {
        console.error("price", plan, e);
        if (isOwner(env, u)) priceErrors.push(`${PLANS[plan]}: ${String(e.message).replace(/^stripe \S+ /, "")}`);
      }
    }
    if (!plans.length) return json(200, isOwner(env, u) ? { available: false, setup: priceErrors } : { available: false });
    return json(200, {
      available: plans.length > 0,
      limits: true,
      plus: isActive(row),
      owner: isOwner(env, u),
      test: testMode(env),
      signedIn: Boolean(u),
      adFree: isActive(row),
      status: row?.status || null,
      renews: row?.period_end || null,
      ending: Boolean(row?.cancel_at_end),
      manage: Boolean(row?.customer),
      plans,
      ...(isOwner(env, u) ? { webhookError: (await lastHookError(env))?.msg || null } : {}),
    });
  },

  // Back from Checkout: confirm the payment with Stripe right away, so the account turns ad-free even
  // if the webhook is slow or failing. Only for the account that started that Checkout Session.
  "POST /api/billing/confirm": async (req, env, db) => {
    if (!env.STRIPE_SECRET_KEY) return json(404, { error: "Plus isn't available yet." });
    const u = await currentUser(db, req);
    if (!u) return json(401, { error: "Sign in first." });
    const b = await req.json().catch(() => ({}));
    if (typeof b.session !== "string" || !/^cs_(test|live)_\w{10,200}$/.test(b.session)) return json(400, { error: "No checkout to confirm." });
    const s = await stripe(env, "GET", `/checkout/sessions/${encodeURIComponent(b.session)}`);
    if (s.client_reference_id !== String(u.id)) return json(403, { error: "That checkout belongs to another account." });
    const subId = typeof s.subscription === "string" ? s.subscription : s.subscription?.id;
    if (s.mode !== "subscription" || s.status !== "complete" || !subId) return json(200, { adFree: false });
    await syncSubscription(env, db, subId, u.id);
    return json(200, { adFree: isActive(await subRow(db, u.id)) });
  },

  // Starts Stripe Checkout and answers with the page to send the visitor to.
  "POST /api/billing/checkout": async (req, env, db, url) => {
    if (!billingOn(env)) return json(404, { error: "Plus isn't available yet." });
    const u = await currentUser(db, req);
    if (!u) return json(401, { error: "Sign in first, so Plus can go on your account." });
    if (!mayBuy(env, u)) return json(404, { error: "Plus isn't available yet." });
    const b = await req.json().catch(() => ({}));
    const price = priceId(env, b.plan);
    if (!price) return json(400, { error: "Pick monthly or yearly." });
    const row = await subRow(db, u.id);
    if (isActive(row)) return json(409, { error: "Your account already has Plus." });
    const back = backPath(b.back);
    const params = {
      mode: "subscription",
      "line_items[0][price]": price,
      "line_items[0][quantity]": "1",
      client_reference_id: String(u.id),
      "metadata[user_id]": String(u.id),
      "subscription_data[metadata][user_id]": String(u.id),
      allow_promotion_codes: "true",
      // Stripe fills in {CHECKOUT_SESSION_ID}, so the return can confirm the payment (POST /api/billing/confirm).
      success_url: `${url.origin}${withParam(withParam(back, "adfree", "thanks"), "cs", "{CHECKOUT_SESSION_ID}")}`,
      cancel_url: `${url.origin}${back}`,
    };
    if (row?.customer) params.customer = row.customer;
    else params.customer_email = u.email;
    // Same account, plan and page within 10 minutes (a double click, a retry) reuses one Checkout Session.
    const idem = `checkout-${await sha256(JSON.stringify(params))}-${Math.floor(Date.now() / 600e3)}`;
    const session = await stripe(env, "POST", "/checkout/sessions", params, idem);
    return json(200, { url: session.url });
  },

  // Opens Stripe's customer portal: cancel, switch plans, update the card, see invoices.
  "POST /api/billing/portal": async (req, env, db, url) => {
    if (!env.STRIPE_SECRET_KEY) return json(404, { error: "Plus isn't available yet." });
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

// Stores a subscription as Stripe has it now. Every webhook re-reads the subscription from Stripe
// rather than trusting the event's copy, so duplicate, late or out-of-order events all end up storing
// the same, current state.
async function save(db, userId, sub) {
  // Newer API versions keep the period end on the subscription's items.
  const end = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end ?? null;
  const customer = typeof sub.customer === "string" ? sub.customer : sub.customer?.id || null;
  await db.prepare(`INSERT INTO subscriptions (user_id, customer, sub_id, status, period_end, cancel_at_end, updated) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET customer = excluded.customer, sub_id = excluded.sub_id, status = excluded.status,
      period_end = excluded.period_end, cancel_at_end = excluded.cancel_at_end, updated = excluded.updated`)
    .bind(userId, customer, sub.id, sub.status, end ? end * 1000 : null, sub.cancel_at_period_end || sub.cancel_at ? 1 : 0, Date.now())
    .run();
}

// Which subscription an event is about, whatever its type.
function subscriptionOf(event) {
  const o = event.data?.object || {};
  const id = (v) => (typeof v === "string" ? v : v?.id || null);
  if (event.type === "checkout.session.completed") return o.mode === "subscription" ? id(o.subscription) : null;
  if (event.type.startsWith("customer.subscription.")) return o.id || null;
  if (event.type.startsWith("invoice.")) return id(o.subscription) || id(o.parent?.subscription_details?.subscription) || null;
  return null;
}

async function webhook(req, env, db) {
  if (!env.STRIPE_WEBHOOK_SECRET) {
    await noteHookError(env, "Stripe sent an event, but STRIPE_WEBHOOK_SECRET isn't set as a runtime secret.");
    return json(404, { error: "Not set up" });
  }
  const payload = await req.text();
  if (payload.length > 512 * 1024) return json(413, { error: "Too big" });
  if (!(await verifySignature(env.STRIPE_WEBHOOK_SECRET, req.headers.get("Stripe-Signature"), payload))) {
    await noteHookError(env, "Stripe's webhook was refused: its signature doesn't match STRIPE_WEBHOOK_SECRET. Copy the Signing secret (whsec_...) of the fairweather endpoint again.");
    return json(400, { error: "Bad signature" });
  }
  if (await lastHookError(env)) await env.CLIMATE?.delete(HOOK_ERR).catch(() => {});
  const event = JSON.parse(payload);
  const subId = subscriptionOf(event);
  if (!subId) return json(200, { received: true, ignored: true });

  const result = await syncSubscription(env, db, subId);
  if (result !== "saved") return json(200, { received: true, ignored: true });
  return json(200, { received: true });
}

// Reads a subscription fresh from Stripe and stores it on its account. Used by the webhook and by the
// return from Checkout, so either one is enough to make a paid account ad-free.
// forUser: only store it for this account (the Checkout return), never for whoever the metadata names.
async function syncSubscription(env, db, subId, forUser = null) {
  const sub = await stripe(env, "GET", `/subscriptions/${encodeURIComponent(subId)}`);
  // Only our own prices make an account ad-free.
  const ours = new Set(Object.keys(PLANS).map((p) => priceId(env, p)).filter(Boolean));
  if (!(sub.items?.data || []).some((it) => ours.has(it.price?.id))) {
    console.warn("subscription for another product", sub.id);
    return "other product";
  }
  // Our account ID is on the subscription (Checkout sets it); fall back to the stored customer.
  let userId = Number(sub.metadata?.user_id);
  if (!(Number.isInteger(userId) && userId > 0)) {
    const row = await db.prepare("SELECT user_id FROM subscriptions WHERE customer = ?").bind(typeof sub.customer === "string" ? sub.customer : sub.customer?.id).first();
    userId = row?.user_id;
  }
  if (forUser != null) userId = forUser;
  if (!userId) {
    console.warn("subscription with no account", sub.id);
    return "no account";
  }
  if (!(await db.prepare("SELECT 1 FROM users WHERE id = ?").bind(userId).first())) return "no account";
  await save(db, userId, sub);
  return "saved";
}

// The last webhook that was refused, kept a week so the site owner sees it in the Favorites box.
const HOOK_ERR = "billing:webhook-error";
async function noteHookError(env, msg) {
  console.warn("stripe webhook:", msg);
  try { await env.CLIMATE?.put(HOOK_ERR, JSON.stringify({ msg, at: Date.now() }), { expirationTtl: 7 * 86400 }); } catch {}
}
async function lastHookError(env) {
  try { return JSON.parse((await env.CLIMATE?.get(HOOK_ERR)) || "null"); } catch { return null; }
}

// Handles /api/billing, /api/billing/checkout, /api/billing/portal and /api/stripe-webhook, or null.
// Settings pasted into the dashboard can carry spaces, newlines or quotes; ignore those.
const SETTINGS = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_MONTHLY", "STRIPE_PRICE_YEARLY"];
export function cleanSettings(env) {
  const out = { ...env };
  for (const k of SETTINGS) if (typeof env[k] === "string") out[k] = env[k].trim().replace(/^["']+|["']+$/g, "").trim();
  return out;
}

export async function billing(req, rawEnv, url) {
  const env = cleanSettings(rawEnv);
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
