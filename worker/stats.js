// Owner stats for /feedback-inbox: a cookieless daily visitor count, and GET /api/owner-stats,
// which only the site owner (ADMIN_EMAIL) can read.
//
// Visitors: each page view (HTML, not the API, scripts or images, not bots) stores a hash of
// (that day's random salt + IP + browser) in D1 table visits. The salt is new every day and never
// leaves D1, so a hash can't be turned back into an IP or linked to the same person on another day.
// No cookie, nothing stored in the browser, nothing sent to another service. Rows older than
// KEEP_DAYS are deleted by the hourly cron. A "day" is a Pacific-time calendar day.

const KEEP_DAYS = 90;
const SHOW_DAYS = 30;
const TZ = "America/Los_Angeles";
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|curl|wget|python|httpclient|axios|node-fetch|go-http|java\/|headless|lighthouse|pingdom|uptime|monitor|scan/i;

let ready = null;
function init(db) {
  ready ??= db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS visits (day TEXT NOT NULL, h TEXT NOT NULL, PRIMARY KEY (day, h))"),
    db.prepare("CREATE TABLE IF NOT EXISTS page_views (day TEXT PRIMARY KEY, n INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)"),
  ]).catch((err) => { ready = null; throw err; });
  return ready;
}

const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
export const pacificDay = (t = Date.now()) => dayFmt.format(new Date(t)); // "2026-12-16"

// Whether a request/response pair is a person looking at a page.
export function isPageView(req, res) {
  if (req.method !== "GET") return false;
  // 304: a returning visitor whose browser already has the page; it still counts.
  const html = /^text\/html/i.test(res.headers.get("Content-Type") || "");
  if (!(res.status === 200 && html) && !(res.status === 304 && /text\/html/i.test(req.headers.get("Accept") || ""))) return false;
  const path = new URL(req.url).pathname;
  if (path.startsWith("/api/") || path.startsWith("/embed/") || path === "/feedback-inbox") return false;
  const purpose = req.headers.get("Sec-Purpose") || req.headers.get("Purpose") || "";
  if (/prefetch|prerender/i.test(purpose)) return false;
  const ua = req.headers.get("User-Agent") || "";
  return ua.length > 0 && !BOT.test(ua);
}

let salt = null; // { day, v }, cached per Worker instance
async function daySalt(db, day) {
  if (salt?.day === day) return salt.v;
  const k = `visit_salt:${day}`;
  await db.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES (?, ?)")
    .bind(k, [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("")).run();
  const row = await db.prepare("SELECT v FROM settings WHERE k = ?").bind(k).first();
  salt = { day, v: row.v };
  return salt.v;
}

export async function countVisit(env, req, t = Date.now()) {
  if (!env.DB) return;
  await init(env.DB);
  const day = pacificDay(t);
  const s = await daySalt(env.DB, day);
  const who = `${s}|${req.headers.get("CF-Connecting-IP") || "local"}|${req.headers.get("User-Agent") || ""}`;
  const h = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(who)))]
    .slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO visits (day, h) VALUES (?, ?)").bind(day, h),
    env.DB.prepare("INSERT INTO page_views (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1").bind(day),
  ]);
}

// Hourly cron: forget visitor hashes and salts older than KEEP_DAYS (the per-day counts stay).
export async function pruneVisits(env, t = Date.now()) {
  if (!env.DB) return;
  await init(env.DB);
  const cutoff = pacificDay(t - KEEP_DAYS * 86400e3);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM visits WHERE day < ?").bind(cutoff),
    env.DB.prepare("DELETE FROM settings WHERE k LIKE 'visit_salt:%' AND k < ?").bind(`visit_salt:${cutoff}`),
  ]);
}

// The last SHOW_DAYS Pacific days, oldest first.
function lastDays(t) {
  const out = [];
  for (let i = SHOW_DAYS - 1; i >= 0; i--) out.push(pacificDay(t - i * 86400e3));
  return [...new Set(out)];
}

// A count that is 0 when its table hasn't been made yet (no push or email sign-ups so far).
async function count(db, q, ...args) {
  try { return (await db.prepare(q).bind(...args).first())?.n ?? 0; } catch { return 0; }
}

export async function ownerStats(db, t = Date.now()) {
  await init(db);
  const days = lastDays(t);
  const first = days[0];
  const uniq = Object.fromEntries((await db.prepare("SELECT day, COUNT(*) AS n FROM visits WHERE day >= ? GROUP BY day").bind(first).all()).results.map((r) => [r.day, r.n]));
  const views = Object.fromEntries((await db.prepare("SELECT day, n FROM page_views WHERE day >= ?").bind(first).all()).results.map((r) => [r.day, r.n]));
  const signups = {};
  const since = t - (SHOW_DAYS + 1) * 86400e3;
  for (const r of (await db.prepare("SELECT created FROM users WHERE created >= ?").bind(since).all()).results) {
    const d = pacificDay(r.created);
    signups[d] = (signups[d] || 0) + 1;
  }
  return {
    today: pacificDay(t),
    timeZone: TZ,
    accounts: await count(db, "SELECT COUNT(*) AS n FROM users"),
    pushSubscribers: await count(db, "SELECT COUNT(*) AS n FROM push_subs"),
    email: {
      greatDay: await count(db, "SELECT COUNT(*) AS n FROM email_prefs WHERE verified = 1 AND great_day = 1"),
      weekly: await count(db, "SELECT COUNT(*) AS n FROM email_prefs WHERE verified = 1 AND weekly = 1"),
      unconfirmed: await count(db, "SELECT COUNT(*) AS n FROM email_prefs WHERE verified = 0 AND (great_day = 1 OR weekly = 1)"),
    },
    adFree: await count(db, "SELECT COUNT(*) AS n FROM subscriptions WHERE status IN ('active', 'trialing')"),
    // Hashes change every day, so a person who comes on 3 days counts once on each of them.
    daily: days.map((day) => ({ day, visitors: uniq[day] || 0, views: views[day] || 0, signups: signups[day] || 0 })),
  };
}
