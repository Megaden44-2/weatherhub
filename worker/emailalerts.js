// Great-day emails: the same evening check as the push alerts (worker/alerts.js), sent by email
// (worker/email.js) to signed-in people who turn it on. Places, score weights and units come from
// the account's saved profile, so they always match what the person sees on the site.
//
// An address gets nothing until its owner confirms it from the email we send. Every email has a
// one-click unsubscribe link. Settings live in D1 table email_prefs, one row per account.
//
// Routes: GET/PUT /api/email-alerts (signed in), and /email/confirm and /email/unsubscribe
// (from links in the emails; GET shows a button, POST does it, so link scanners can't).

import { currentUser, limited } from "./accounts.js";
import {
  ALERT_HOUR, FETCHES_PER_TICK, LATE_HOURS, SUBS_PER_TICK, forecastFor, greatPlaces, init as initAlerts,
  localDate, nextAt, validTz,
} from "./alerts.js";
import { b64u } from "./webpush.js";
import { emailEnabled, esc, layout, sendEmail, SITE } from "./email.js";
import { band, cToF } from "../public/score.js";

let ready = null;
export function init(db) {
  ready ??= db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS email_prefs (
      user_id INTEGER PRIMARY KEY,
      token TEXT NOT NULL UNIQUE,
      verified INTEGER NOT NULL DEFAULT 0,
      great_day INTEGER NOT NULL DEFAULT 0,
      weekly INTEGER NOT NULL DEFAULT 0,
      tz TEXT NOT NULL,
      next_at INTEGER NOT NULL,
      last_sent TEXT,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL)`),
    db.prepare("CREATE INDEX IF NOT EXISTS email_prefs_next ON email_prefs(next_at)"),
  ]).catch((err) => { ready = null; throw err; });
  return ready;
}

// Removes an account's email settings (account deleted).
export async function forgetEmailUser(db, userId) {
  await init(db);
  await db.prepare("DELETE FROM email_prefs WHERE user_id = ?").bind(userId).run();
}

const json = (code, body) => new Response(body === undefined ? null : JSON.stringify(body), {
  status: code, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});
const newToken = () => b64u(crypto.getRandomValues(new Uint8Array(24)));
const linkFor = (path, token) => `${SITE}${path}?t=${encodeURIComponent(token)}`;
const status = (u, row, env) => ({
  enabled: emailEnabled(env),
  signedIn: Boolean(u),
  email: u?.email || null,
  verified: Boolean(row?.verified),
  greatDay: Boolean(row?.great_day),
  weekly: Boolean(row?.weekly),
});

// ---------- emails ----------

function confirmEmail(email, token) {
  const url = linkFor("/email/confirm", token);
  return {
    to: email,
    subject: "Confirm your Fairweather emails",
    html: layout({
      preheader: "One click and you're set.",
      heading: "Confirm your email",
      body: `<p style="margin:0">Tap the button to start getting Fairweather emails at <strong>${esc(email)}</strong>.</p>`,
      button: { url, label: "Confirm my email" },
      footer: `If you didn't ask for this, ignore this email and you won't hear from us. <a href="${SITE}" style="color:#5d6b7a">fairweather.megaden.cc</a>`,
    }),
    text: `Confirm your Fairweather emails for ${email}:\n${url}\n\nIf you didn't ask for this, ignore this email.`,
    kind: "confirm",
  };
}

function footerFor(token) {
  const off = linkFor("/email/unsubscribe", token);
  return `You're getting this because you turned on great-day emails at Fairweather. Change your places or score settings on the site.<br>
<a href="${off}" style="color:#5d6b7a">Unsubscribe</a> · <a href="${SITE}" style="color:#5d6b7a">fairweather.megaden.cc</a>`;
}

// The great-day email for a list from greatPlaces (best first).
export function greatDayEmail(great, { email, token, units, dateLabel }) {
  const deg = (c) => `${Math.round(units === "metric" ? c : cToF(c))}°`;
  const name = (p) => [p.city || p.zip, p.state].filter(Boolean).join(", ");
  const heading = great.length === 1
    ? `Tomorrow looks great in ${great[0].city || great[0].zip}`
    : `Tomorrow looks great in ${great.length} of your places`;
  const rows = great.map((p) => `<tr>
      <td style="padding:10px 0;border-top:1px solid #e3e8ee"><a href="${SITE}/?zip=${p.zip}&amp;view=live" style="color:#17202b;font-weight:600;text-decoration:none">${esc(name(p))}</a><br>
        <span style="color:#5d6b7a;font-size:13px">High ${deg(p.hi)}, low ${deg(p.lo)}${p.pop >= 10 ? `, ${p.pop}% chance of rain` : ""}</span></td>
      <td align="right" style="padding:10px 0;border-top:1px solid #e3e8ee"><span style="display:inline-block;min-width:34px;text-align:center;background:#7fe3a5;color:#0d2416;font-weight:700;border-radius:12px;padding:4px 8px">${p.score}</span></td>
    </tr>`).join("");
  const off = linkFor("/email/unsubscribe", token);
  return {
    to: email,
    subject: heading,
    html: layout({
      preheader: `${dateLabel}: ${great.map((p) => `${p.city || p.zip} ${p.score}`).join(", ")}`,
      heading,
      body: `<p style="margin:0 0 8px">Tomorrow (${esc(dateLabel)}) scores 80 or more on your nice weather score${great.length > 1 ? " at these places" : ""}. A good day to get outside.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:15px">${rows}</table>`,
      button: { url: `${SITE}/?zip=${great[0].zip}&view=live`, label: "See the forecast" },
      footer: footerFor(token),
    }),
    text: `${heading}\n\n${great.map((p) => `${name(p)}: ${p.score} (${band(p.score)}), high ${deg(p.hi)}, low ${deg(p.lo)}`).join("\n")}\n\n${SITE}/?zip=${great[0].zip}&view=live\n\nUnsubscribe: ${off}`,
    unsubscribe: off,
    kind: "alert",
  };
}

// ---------- routes ----------

async function body(req) {
  const text = await req.text();
  if (text.length > 4096) throw Object.assign(new Error("too big"), { status: 413 });
  try { return text ? JSON.parse(text) : {}; } catch { throw Object.assign(new Error("bad json"), { status: 400 }); }
}

async function apiRoute(req, env) {
  const db = env.DB;
  const u = await currentUser(db, req);
  const row = u ? await db.prepare("SELECT * FROM email_prefs WHERE user_id = ?").bind(u.id).first() : null;
  if (req.method === "GET") return json(200, status(u, row, env));

  if (!u) return json(401, { error: "Sign in to get emails." });
  if (!emailEnabled(env)) return json(503, { error: "Email isn't set up on this site yet." });
  const b = await body(req);
  const tz = validTz(b.tz) ? b.tz : row?.tz || "America/New_York";
  const t = Date.now();
  const greatDay = typeof b.greatDay === "boolean" ? b.greatDay : Boolean(row?.great_day);
  const weekly = typeof b.weekly === "boolean" ? b.weekly : Boolean(row?.weekly);
  const next = row && row.tz === tz ? row.next_at : nextAt(tz, ALERT_HOUR, t);
  const token = row?.token || newToken();
  await db.prepare(`INSERT INTO email_prefs (user_id, token, great_day, weekly, tz, next_at, created, updated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET great_day = excluded.great_day, weekly = excluded.weekly, tz = excluded.tz,
        next_at = excluded.next_at, updated = excluded.updated`)
    .bind(u.id, token, greatDay ? 1 : 0, weekly ? 1 : 0, tz, next, t, t).run();

  let sent = false;
  const wantsMail = greatDay || weekly;
  if (wantsMail && !row?.verified && (b.resend || !row || (!row.great_day && !row.weekly))) {
    if (await limited(db, "email-confirm:" + u.id, 3, 86400e3)) {
      return json(429, { error: "We've sent a few confirmation emails already. Check your inbox (and spam), or try again tomorrow." });
    }
    const result = await sendEmail(env, confirmEmail(u.email, token));
    if (result !== "sent") {
      return json(503, { error: result === "quota" ? "We've hit today's email limit. Please try again tomorrow." : "The confirmation email didn't go out. Please try again." });
    }
    sent = true;
  }
  const after = await db.prepare("SELECT * FROM email_prefs WHERE user_id = ?").bind(u.id).first();
  return json(200, { ...status(u, after, env), confirmSent: sent });
}

// Small pages for the links in emails.
function page(title, message, form) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} · Fairweather</title><link rel="icon" href="/favicon.svg">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#eef2f6;color:#17202b;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:420px;margin:24px;padding:28px;background:#fff;border-radius:20px;box-shadow:0 6px 30px rgb(0 0 0/.06)}
h1{font-size:22px;margin:0 0 8px}p{margin:0 0 16px;color:#3b4754}button,a.btn{display:inline-block;border:0;background:#17202b;color:#fff;font-weight:600;font-size:15px;font-family:inherit;padding:12px 20px;border-radius:24px;cursor:pointer;text-decoration:none}
a{color:#17202b}</style></head><body><main><h1>${esc(title)}</h1><p>${message}</p>${form || `<a class="btn" href="/">Open Fairweather</a>`}</main></body></html>`,
  { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}

async function linkRoute(req, env, url) {
  const db = env.DB;
  const token = url.searchParams.get("t") || "";
  const row = token ? await db.prepare("SELECT * FROM email_prefs WHERE token = ?").bind(token).first() : null;
  const isConfirm = url.pathname === "/email/confirm";
  if (!row) return page("This link has expired", "It may be from an older email. You can change your email settings in Fairweather's Favorites sidebar.");
  const form = (label) => `<form method="post"><button type="submit">${label}</button></form>`;

  if (isConfirm) {
    if (req.method === "POST") {
      await db.prepare("UPDATE email_prefs SET verified = 1, updated = ? WHERE token = ?").bind(Date.now(), token).run();
      return page("You're all set", "Your email is confirmed. Around 6 PM, we'll email you when tomorrow looks great at one of your saved places.");
    }
    if (row.verified) return page("Already confirmed", "Your email is confirmed. You can change your email settings in Fairweather's Favorites sidebar.");
    return page("Confirm your email", "One more tap to start getting Fairweather emails.", form("Confirm my email"));
  }

  // Unsubscribe. A one-click POST from a mail app (RFC 8058) lands here too.
  if (req.method === "POST") {
    await db.prepare("UPDATE email_prefs SET great_day = 0, weekly = 0, updated = ? WHERE token = ?").bind(Date.now(), token).run();
    return page("You're unsubscribed", "You won't get any more Fairweather emails. You can turn them back on any time in the Favorites sidebar.");
  }
  if (!row.great_day && !row.weekly) return page("You're unsubscribed", "You won't get any more Fairweather emails.");
  return page("Unsubscribe?", "Stop all Fairweather emails to this address.", form("Unsubscribe"));
}

// Handles /api/email-alerts, /email/confirm and /email/unsubscribe. Returns null for other paths.
export async function emailAlerts(req, env) {
  const url = new URL(req.url);
  const api = url.pathname === "/api/email-alerts" && ["GET", "PUT"].includes(req.method);
  const link = ["/email/confirm", "/email/unsubscribe"].includes(url.pathname) && ["GET", "POST"].includes(req.method);
  if (!api && !link) return null;
  if (!env.DB) return json(503, { error: "Email is not set up on this server." });
  if (api && req.method === "PUT") {
    const origin = req.headers.get("Origin");
    if (origin && origin !== url.origin) return json(403, { error: "Cross-site request refused" });
    if (!/^application\/json\b/.test(req.headers.get("Content-Type") || "")) return json(415, { error: "Send JSON" });
  }
  try {
    await init(env.DB);
    return await (api ? apiRoute(req, env) : linkRoute(req, env, url));
  } catch (e) {
    if (e.status) return json(e.status, { error: "Bad request" });
    console.error("email alerts", e);
    return json(500, { error: "Something went wrong on our end." });
  }
}

// ---------- the evening check ----------

function dateLabel(date) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
}

// One cron run's share: confirmed accounts whose 6 PM has come. Returns true when it did any work.
export async function emailAlertsTick(env, now = Date.now()) {
  if (!env.DB || !emailEnabled(env)) return false;
  await initAlerts(env.DB);
  await init(env.DB);
  const { results: due } = await env.DB.prepare(
    `SELECT e.*, u.email, u.profile FROM email_prefs e JOIN users u ON u.id = e.user_id
      WHERE e.verified = 1 AND e.great_day = 1 AND e.next_at <= ? ORDER BY e.next_at LIMIT ?`
  ).bind(now, SUBS_PER_TICK).all();
  if (!due.length) return false;
  const budget = { left: FETCHES_PER_TICK };
  for (const row of due) {
    const reschedule = (sent) => env.DB.prepare("UPDATE email_prefs SET next_at = ?, last_sent = COALESCE(?, last_sent) WHERE user_id = ?")
      .bind(nextAt(row.tz, ALERT_HOUR, now), sent, row.user_id).run();
    const profile = row.profile ? JSON.parse(row.profile) : {};
    const places = (profile.places || []).filter((p) => /^\d{5}$/.test(p.zip)).slice(0, 20);
    if (!places.length || now - row.next_at > LATE_HOURS * 3600e3) {
      await reschedule(null);
      continue;
    }
    const forecasts = new Map();
    let later = false;
    for (const p of places) {
      const f = await forecastFor(env, p.zip, budget, now);
      if (f === "later") later = true;
      else if (f) forecasts.set(p.zip, f);
    }
    if (later) continue;
    const tomorrow = localDate(row.next_at + 86400000, row.tz);
    const great = greatPlaces(places, forecasts, tomorrow, profile.prefs || null);
    if (!great.length) {
      await reschedule(null);
      continue;
    }
    const result = await sendEmail(env, greatDayEmail(great, {
      email: row.email, token: row.token, units: profile.units === "metric" ? "metric" : "us", dateLabel: dateLabel(tomorrow),
    }), now);
    await reschedule(result === "sent" ? tomorrow : null);
    console.log("great-day email", result, great.map((p) => `${p.zip}:${p.score}`).join(","));
  }
  return true;
}
