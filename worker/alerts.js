// Great-day alerts: a push notification around 6 PM when tomorrow's forecast scores 80 or more
// (a "great" day, with the person's own score weights) at one of their saved places.
//
// Alerts belong to a browser, not an account: the Favorites drawer (public/alerts.js) sends the
// push subscription with the saved places, score settings, units and time zone, and sends them
// again whenever they change. Signed in or not, it works the same.
//
// Routes: GET /api/alerts/key, PUT /api/alerts, DELETE /api/alerts, POST /api/alerts/test.
// Cron (worker/index.js): alertsTick checks a few browsers whose 6 PM has come, using forecasts
// from the National Weather Service kept in D1 for a few hours, so a zip is fetched once for everyone.

import { cleanPrefs, limited } from "./accounts.js";
import { nwsLive } from "./nws.js";
import { cToF, kmhToMph, makeScorer } from "../public/score.js";
import { sendPush, validEndpoint, vapidKeys } from "./webpush.js";

export const ALERT_HOUR = 18; // local time the evening check runs
export const GREAT = 80;
export const SUBJECT = "https://fairweather.megaden.cc";
const MAX_PLACES = 20;
const FORECAST_HOURS = 6; // a stored forecast is reused this long
export const SUBS_PER_TICK = 3; // browsers checked per cron run
export const FETCHES_PER_TICK = 3; // new forecasts fetched per cron run (keeps each run small)
export const LATE_HOURS = 4; // past 10 PM, skip that evening rather than send late

let ready = null;
export function init(db) {
  ready ??= db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS push_subs (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      places TEXT NOT NULL,
      prefs TEXT,
      units TEXT NOT NULL DEFAULT 'us',
      tz TEXT NOT NULL,
      next_at INTEGER NOT NULL,
      last_sent TEXT,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL)`),
    db.prepare("CREATE INDEX IF NOT EXISTS push_subs_next ON push_subs(next_at)"),
    db.prepare("CREATE TABLE IF NOT EXISTS forecasts (zip TEXT PRIMARY KEY, fetched INTEGER NOT NULL, data TEXT NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS attempts (k TEXT NOT NULL, t INTEGER NOT NULL)"),
  ]).catch((err) => { ready = null; throw err; });
  return ready;
}

// ---------- time zones ----------

const fmtCache = new Map();
function parts(t, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    fmtCache.set(tz, f);
  }
  return Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
}
export const localDate = (t, tz) => { const p = parts(t, tz); return `${p.year}-${p.month}-${p.day}`; };
function offset(t, tz) {
  const p = parts(t, tz);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
}
// The first moment after `after` when it's hour:00 in tz (on that weekday, 0 = Sunday, if given).
export function nextAt(tz, hour, after, weekday = null) {
  for (let d = 0; d < 9; d++) {
    const [y, m, day] = localDate(after + d * 86400000, tz).split("-").map(Number);
    const wall = Date.UTC(y, m - 1, day, hour);
    if (weekday != null && new Date(wall).getUTCDay() !== weekday) continue;
    let t = wall - offset(wall, tz);
    t = wall - offset(t, tz); // right across a daylight-saving change
    if (t > after) return t;
  }
  return after + 86400000;
}
export function validTz(tz) {
  if (typeof tz !== "string" || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ---------- routes ----------

function json(code, body) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status: code, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
async function body(req) {
  const text = await req.text();
  if (text.length > 16384) throw Object.assign(new Error("too big"), { status: 413 });
  try { return text ? JSON.parse(text) : {}; } catch { throw Object.assign(new Error("bad json"), { status: 400 }); }
}
const clip = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
function cleanPlaces(list) {
  if (!Array.isArray(list)) return null;
  const seen = new Set();
  const out = [];
  for (const p of list) {
    if (!p || !/^\d{5}$/.test(p.zip) || seen.has(p.zip)) continue;
    seen.add(p.zip);
    out.push({ zip: p.zip, city: clip(p.city, 80), state: clip(p.state, 20) });
    if (out.length >= MAX_PLACES) break;
  }
  return out;
}
function cleanSub(s) {
  const keys = s?.keys;
  if (!s || !validEndpoint(s.endpoint) || !keys) return null;
  const ok = (v, min, max) => typeof v === "string" && /^[A-Za-z0-9_-]+=*$/.test(v) && v.length >= min && v.length <= max;
  if (!ok(keys.p256dh, 80, 100) || !ok(keys.auth, 16, 32)) return null;
  return { endpoint: s.endpoint, p256dh: keys.p256dh.replace(/=+$/, ""), auth: keys.auth.replace(/=+$/, "") };
}

const routes = {
  "GET /api/alerts/key": async (req, env) => json(200, { publicKey: (await vapidKeys(env.DB)).publicKey }),

  // Turn alerts on, or update the places and settings they use.
  "PUT /api/alerts": async (req, env, ip) => {
    if (await limited(env.DB, "alerts:" + ip, 60, 3600e3)) return json(429, { error: "Too many changes. Try again in an hour." });
    const b = await body(req);
    const sub = cleanSub(b.subscription);
    if (!sub) return json(400, { error: "This browser's push subscription isn't valid." });
    const places = cleanPlaces(b.places);
    if (!places) return json(400, { error: "Places are not valid." });
    const prefs = b.prefs ? cleanPrefs(b.prefs) : null;
    const units = b.units === "metric" ? "metric" : "us";
    const tz = validTz(b.tz) ? b.tz : "America/New_York";
    const t = Date.now();
    const old = await env.DB.prepare("SELECT tz, next_at FROM push_subs WHERE endpoint = ?").bind(sub.endpoint).first();
    const next = old && old.tz === tz ? old.next_at : nextAt(tz, ALERT_HOUR, t);
    await env.DB.prepare(`INSERT INTO push_subs (endpoint, p256dh, auth, places, prefs, units, tz, next_at, created, updated)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, places = excluded.places,
          prefs = excluded.prefs, units = excluded.units, tz = excluded.tz, next_at = excluded.next_at, updated = excluded.updated`)
      .bind(sub.endpoint, sub.p256dh, sub.auth, JSON.stringify(places), prefs ? JSON.stringify(prefs) : null, units, tz, next, t, t)
      .run();
    return json(200, { ok: true, places: places.length, nextCheck: next });
  },

  "DELETE /api/alerts": async (req, env) => {
    const { endpoint } = await body(req);
    if (typeof endpoint === "string") await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(endpoint).run();
    return json(204);
  },

  // "Send a test": proves notifications reach this device.
  "POST /api/alerts/test": async (req, env, ip) => {
    const { endpoint } = await body(req);
    const sub = typeof endpoint === "string"
      ? await env.DB.prepare("SELECT * FROM push_subs WHERE endpoint = ?").bind(endpoint).first() : null;
    if (!sub) return json(404, { error: "Alerts aren't on for this browser yet." });
    if (await limited(env.DB, "alerts-test:" + ip, 5, 3600e3)) return json(429, { error: "That's a lot of tests. Try again in an hour." });
    const result = await sendPush(sub, {
      title: "Great-day alerts are on",
      body: "Around 6 PM, we'll let you know when tomorrow looks great at one of your saved places.",
      url: "/",
      tag: "alerts-test",
    }, await vapidKeys(env.DB), { subject: SUBJECT, ttl: 600 });
    if (result === "gone") await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(sub.endpoint).run();
    return result === "sent" ? json(200, { ok: true }) : json(502, { error: "The notification service didn't take the message. Try turning alerts off and on." });
  },
};

// Handles /api/alerts*. Returns null for any other path.
export async function alerts(req, env) {
  const url = new URL(req.url);
  const route = routes[`${req.method} ${url.pathname}`];
  if (!route) return null;
  if (!env.DB) return json(503, { error: "Alerts are not set up on this server." });
  if (req.method !== "GET") {
    const origin = req.headers.get("Origin");
    if (origin && origin !== url.origin) return json(403, { error: "Cross-site request refused" });
    if (!/^application\/json\b/.test(req.headers.get("Content-Type") || "")) return json(415, { error: "Send JSON" });
  }
  try {
    await init(env.DB);
    return await route(req, env, req.headers.get("CF-Connecting-IP") || "local");
  } catch (e) {
    if (e.status) return json(e.status, { error: "Bad request" });
    console.error("alerts", e);
    return json(500, { error: "Something went wrong on our end." });
  }
}

// ---------- the evening check ----------

// Daily forecast for a zip, from D1 when fetched in the last few hours. Returns the forecast,
// null (no forecast: NWS failed or the zip is unknown) or "later" (out of fetches this run).
export async function forecastFor(env, zip, budget, now) {
  const row = await env.DB.prepare("SELECT fetched, data FROM forecasts WHERE zip = ?").bind(zip).first();
  if (row && now - row.fetched < FORECAST_HOURS * 3600e3) return JSON.parse(row.data);
  if (budget.left <= 0) return "later";
  budget.left--;
  const shard = await env.ASSETS.fetch(new Request(`https://assets.local/data/zips/${zip.slice(0, 3)}.json`));
  const place = shard.ok ? (await shard.json())[zip] : null;
  if (!place) return null;
  try {
    const live = await nwsLive(zip, place[0], place[1], 0, env, { observation: false });
    const keep = ["date", "hi", "lo", "feels", "dew", "pop", "precip", "cloud", "wind"];
    const data = { tz: live.tz, days: Object.fromEntries(keep.map((k) => [k, live.days[k]])) };
    await env.DB.prepare("INSERT OR REPLACE INTO forecasts (zip, fetched, data) VALUES (?, ?, ?)").bind(zip, now, JSON.stringify(data)).run();
    return data;
  } catch (err) {
    console.error("alerts forecast", zip, err.message);
    return row ? JSON.parse(row.data) : null; // an older forecast beats none
  }
}

// Scores of `date` at each place that has a forecast for it, best first.
export function greatPlaces(places, forecasts, date, prefs) {
  const { score } = makeScorer(prefs);
  const out = [];
  for (const p of places) {
    const f = forecasts.get(p.zip);
    const i = f ? f.days.date.indexOf(date) : -1;
    if (i < 0) continue;
    const d = f.days;
    const s = score({
      feelsF: cToF(d.feels[i]),
      lowF: d.lo?.[i] == null ? null : cToF(d.lo[i]),
      dewF: cToF(d.dew[i]),
      wetPct: d.pop[i] ?? (d.precip[i] >= 1 ? 100 : 0),
      cloudPct: d.cloud[i],
      windMph: kmhToMph(d.wind[i]),
      aqi: null,
      pollen: null,
    });
    if (s >= GREAT) out.push({ ...p, score: s, hi: d.hi[i], lo: d.lo[i], pop: d.pop[i] ?? 0 });
  }
  return out.sort((a, b) => b.score - a.score);
}

// The notification for a list from greatPlaces.
export function alertMessage(great, units) {
  const deg = (c) => `${Math.round(units === "metric" ? c : cToF(c))}°`;
  const name = (p) => p.city || p.zip;
  const top = great[0];
  const url = `/?zip=${top.zip}&view=live`;
  if (great.length === 1) {
    return {
      title: `Tomorrow looks great in ${name(top)}`,
      body: `Nice weather score ${top.score}. High ${deg(top.hi)}, low ${deg(top.lo)}${top.pop >= 10 ? `, ${top.pop}% chance of rain` : ""}.`,
      url,
      tag: "great-day",
    };
  }
  const shown = great.slice(0, 4).map((p) => `${name(p)} ${p.score}`).join(" · ");
  return {
    title: `Tomorrow looks great in ${great.length} of your places`,
    body: great.length > 4 ? `${shown} and ${great.length - 4} more` : shown,
    url,
    tag: "great-day",
  };
}

// One cron run: check the browsers whose evening has come. Returns true when it did any work,
// so the rest of that run can be skipped and each run stays small.
export async function alertsTick(env, now = Date.now()) {
  if (!env.DB) return false;
  await init(env.DB);
  const { results: due } = await env.DB.prepare("SELECT * FROM push_subs WHERE next_at <= ? ORDER BY next_at LIMIT ?")
    .bind(now, SUBS_PER_TICK).all();
  if (!due.length) return false;
  const budget = { left: FETCHES_PER_TICK };
  let keys = null;
  for (const sub of due) {
    const reschedule = (sent) => env.DB.prepare("UPDATE push_subs SET next_at = ?, last_sent = COALESCE(?, last_sent) WHERE endpoint = ?")
      .bind(nextAt(sub.tz, ALERT_HOUR, now), sent, sub.endpoint).run();
    const places = JSON.parse(sub.places);
    if (!places.length || now - sub.next_at > LATE_HOURS * 3600e3) {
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
    if (later) continue; // finish this one on the next run, when there are fetches left

    // "Tomorrow" in this browser's time zone, as of its 6 PM check.
    const tomorrow = localDate(sub.next_at + 86400000, sub.tz);
    const great = greatPlaces(places, forecasts, tomorrow, sub.prefs ? JSON.parse(sub.prefs) : null);
    if (!great.length) {
      await reschedule(null);
      continue;
    }
    keys ??= await vapidKeys(env.DB);
    const result = await sendPush(sub, alertMessage(great, sub.units), keys, { subject: SUBJECT, ttl: 6 * 3600, topic: "great-day" });
    if (result === "gone") await env.DB.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(sub.endpoint).run();
    else await reschedule(result === "sent" ? tomorrow : null);
    console.log("great-day alert", result, great.map((p) => `${p.zip}:${p.score}`).join(","));
  }
  return true;
}
