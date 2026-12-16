// Accounts, the same way stackUp does them: email and password (PBKDF2), a session cookie, and
// a saved profile in the D1 database bound as DB. The profile holds saved places, score
// preferences and units. Tables are created on first use, so there's no migration step.

const SESSION_DAYS = 30;
const PBKDF2_ITERATIONS = 100000; // the most Workers' WebCrypto allows
const enc = new TextEncoder();

import { cancelForUser } from './billing.js';
import { ownerStats } from './stats.js';

// ---- schema: created on first use, so there is no migration step to run ----
let ready = null;
function init(db) {
  ready ??= db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      pw TEXT NOT NULL,
      profile TEXT,
      created INTEGER NOT NULL,
      updated INTEGER)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL)`),
    db.prepare('CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)'),
    db.prepare('CREATE TABLE IF NOT EXISTS attempts (k TEXT NOT NULL, t INTEGER NOT NULL)'),
    db.prepare('CREATE INDEX IF NOT EXISTS attempts_k ON attempts(k, t)'),
    // Messages from the "Send feedback" dialog (public/feedback.js), read at /feedback-inbox.
    db.prepare(`CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY,
      created INTEGER NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      email TEXT,
      user_id INTEGER,
      page TEXT,
      screen TEXT,
      theme TEXT,
      ua TEXT,
      status TEXT NOT NULL DEFAULT 'new')`),
    // Ad-free subscriptions (worker/billing.js), kept in step with Stripe by its webhook.
    db.prepare(`CREATE TABLE IF NOT EXISTS subscriptions (
      user_id INTEGER PRIMARY KEY,
      customer TEXT,
      sub_id TEXT,
      status TEXT,
      period_end INTEGER,
      cancel_at_end INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL)`),
    db.prepare('CREATE INDEX IF NOT EXISTS subscriptions_customer ON subscriptions(customer)'),
  ]).catch(e => { ready = null; throw e; });
  return ready;
}

export { init };

// ---- helpers ----
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const b64url = buf => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = s => unb64(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
const rand = n => crypto.getRandomValues(new Uint8Array(n));
const now = () => Date.now();
async function sha256(s) { return b64(await crypto.subtle.digest('SHA-256', enc.encode(s))); }

async function pbkdf2(pw, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}
async function hashPw(pw) {
  const salt = rand(16);
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(await pbkdf2(pw, salt, PBKDF2_ITERATIONS))}`;
}
// Accounts made with Sign in with Google have no password: their pw column holds this marker,
// which no password ever matches.
const NO_PW = '!google';
const hasPw = u => String(u.pw || '').startsWith('pbkdf2_sha256$');
async function checkPw(pw, stored) {
  if (!String(stored).startsWith('pbkdf2_sha256$')) stored = DUMMY;
  const [, iter, salt, hash] = String(stored).split('$');
  const got = await pbkdf2(pw, unb64(salt), Number(iter));
  const want = unb64(hash);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ want[i];
  return diff === 0;
}
// Unknown emails still pay for one hash, so timing doesn't reveal which emails exist.
const DUMMY = `pbkdf2_sha256$${PBKDF2_ITERATIONS}$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=`;

function cookieName(req) { return new URL(req.url).protocol === 'https:' ? '__Host-weatherhub' : 'weatherhub_sid'; }
function cookie(req, value, maxAge) {
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return `${cookieName(req)}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}
function cookieToken(req) {
  const m = (req.headers.get('Cookie') || '').match(new RegExp(`(?:^|;\\s*)${cookieName(req)}=([^;]+)`));
  return m ? m[1] : null;
}

async function newSession(db, req, userId) {
  const raw = b64url(rand(32));
  await db.prepare('INSERT INTO sessions (token, user_id, expires) VALUES (?, ?, ?)')
    .bind(await sha256(raw), userId, now() + SESSION_DAYS * 864e5).run();
  return cookie(req, raw, SESSION_DAYS * 86400);
}
export async function currentUser(db, req) {
  const raw = cookieToken(req);
  if (!raw) return null;
  const t = await sha256(raw);
  const s = await db.prepare('SELECT user_id, expires FROM sessions WHERE token = ?').bind(t).first();
  if (!s) return null;
  if (s.expires < now()) { await db.prepare('DELETE FROM sessions WHERE token = ?').bind(t).run(); return null; }
  if (s.expires - now() < (SESSION_DAYS - 1) * 864e5)
    await db.prepare('UPDATE sessions SET expires = ? WHERE token = ?').bind(now() + SESSION_DAYS * 864e5, t).run();
  return db.prepare('SELECT * FROM users WHERE id = ?').bind(s.user_id).first();
}

// Per-IP limits on sign-in, sign-up and password checks, kept in D1 so they hold across isolates.
export async function limited(db, key, max, windowMs) {
  const since = now() - windowMs;
  const [, , row] = await db.batch([
    db.prepare('DELETE FROM attempts WHERE t < ?').bind(now() - 864e5),
    db.prepare('INSERT INTO attempts (k, t) VALUES (?, ?)').bind(key, now()),
    db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE k = ? AND t >= ?').bind(key, since),
  ]);
  return row.results[0].n > max;
}

// The saved profile: places, score preferences, units and Home. Anything else is refused.
const PLACE_KEYS = { zip: 's', city: 's', state: 's', avg: 'n', peak: 'n', bestStart: 'n', bestEnd: 'n' };
function cleanPlace(p) {
  if (!p || typeof p !== 'object' || !/^\d{5}$/.test(p.zip)) return null;
  const out = {};
  for (const [k, t] of Object.entries(PLACE_KEYS)) {
    const v = p[k];
    if (t === 's' && typeof v === 'string' && v.length <= 80) out[k] = v;
    else if (t === 'n' && typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}
// Every score factor a person can weight. Keep in step with WEIGHTS in public/score.js.
const WEIGHT_KEYS = ['temperature', 'night', 'humidity', 'rain', 'clouds', 'wind', 'air', 'pollen'];
export function cleanPrefs(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const out = {};
  if (p.weights && typeof p.weights === 'object') {
    out.weights = {};
    for (const k of WEIGHT_KEYS) {
      const v = Number(p.weights[k]);
      if (Number.isFinite(v)) out.weights[k] = Math.max(0, Math.min(10, v));
    }
  }
  for (const k of ['idealLoF', 'idealHiF', 'nightLoF', 'nightHiF']) {
    const v = Number(p[k]);
    if (p[k] != null && Number.isFinite(v)) out[k] = Math.max(-20, Math.min(110, v));
  }
  return out;
}
function cleanProfile(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const out = {};
  if (p.places != null) {
    if (!Array.isArray(p.places) || p.places.length > 100) return null;
    out.places = p.places.map(cleanPlace).filter(Boolean);
  }
  if (p.prefs != null) out.prefs = cleanPrefs(p.prefs);
  if (p.units === 'us' || p.units === 'metric') out.units = p.units;
  if (p.home != null) {
    const h = cleanPlace(p.home);
    if (h) out.home = { zip: h.zip, city: h.city || '', state: h.state || '' };
  }
  const json = JSON.stringify(out);
  return json.length <= 16384 ? json : null;
}
const validEmail = e => typeof e === 'string' && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const validPw = p => typeof p === 'string' && p.length >= 8 && p.length <= 200;
const me = u => ({ email: u.email, hasPassword: hasPw(u), profile: u.profile ? JSON.parse(u.profile) : null, updated: u.updated || null });
// Sign in with Google shows only once both of its secrets are set in Cloudflare.
const googleOn = env => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

function json(code, body, setCookie) {
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (setCookie) h['Set-Cookie'] = setCookie;
  return new Response(body === undefined ? null : JSON.stringify(body), { status: code, headers: h });
}
async function body(req) {
  const text = await req.text();
  if (text.length > 32768) throw Object.assign(new Error('too big'), { status: 413 });
  try { return text ? JSON.parse(text) : {}; } catch { throw Object.assign(new Error('bad json'), { status: 400 }); }
}
const TOO_MANY = 'Too many tries. Wait 15 minutes and try again.';

// ---- feedback ----
const FEEDBACK_KINDS = ['bug', 'idea', 'question', 'other'];
const clip = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
// The site owner's account(s): the ADMIN_EMAIL secret, comma-separated, set in the Cloudflare dashboard
// (kept out of the repo since it's public). Without it, nobody can open the inbox.
// Pasted values can carry quotes, spaces or line breaks; those are ignored.
export const ownerEmails = env => String(env.ADMIN_EMAIL || '').toLowerCase().split(/[,;\s]+/)
  .map(s => s.replace(/^["'<]+|["'>]+$/g, '').trim()).filter(Boolean);
export const isOwnerEmail = (env, email) => Boolean(email) && ownerEmails(env).includes(String(email).toLowerCase().trim());
async function admin(db, req, env) {
  const u = await currentUser(db, req);
  return u && isOwnerEmail(env, u.email) ? u : null;
}

// Only a path on this site to go back to after Google, never another site.
function safeNext(n) {
  n = String(n || '/');
  return /^\/(?![\/\\])[^\s]*$/.test(n) && n.length < 500 ? n.replace(/#.*$/, '') : '/';
}
const stateName = req => (new URL(req.url).protocol === 'https:' ? '__Host-wh_gstate' : 'wh_gstate');
function stateCookie(req, value, maxAge) {
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return `${stateName(req)}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}
// Back to the page, with the sign-in box open and the reason in it (no reason: you cancelled).
// The sign-in box lives on the home page, so a failure from another page goes there.
function googleFail(req, next, why) {
  const u = new URL(next, req.url);
  if (why) {
    if (u.pathname !== '/') u.href = new URL('/', req.url).href;
    u.searchParams.set('gerr', why);
    u.hash = 'signin';
  }
  return new Response(null, { status: 302, headers: { Location: u.href, 'Set-Cookie': stateCookie(req, '', 0), 'Cache-Control': 'no-store' } });
}

const routes = {
    // 200 either way so signed-out visitors don't see an error in the console.
  'GET /api/me': async (req, db, ip, env) => {
    const u = await currentUser(db, req);
    return json(200, { ...(u ? me(u) : { email: null }), google: googleOn(env) });
  },

  'POST /api/signup': async (req, db, ip) => {
    if (await limited(db, 'signup:' + ip, 5, 3600e3)) return json(429, { error: 'Too many new accounts from here. Try again later.' });
    const { email, password, profile } = await body(req);
    if (!validEmail(email)) return json(400, { error: 'Enter a valid email address.' });
    if (!validPw(password)) return json(400, { error: 'Use a password of at least 8 characters.' });
    const addr = email.trim();
    if (await db.prepare('SELECT 1 FROM users WHERE email = ?').bind(addr).first())
      return json(409, { error: 'There is already an account with that email. Sign in instead.' });
    const prof = profile ? cleanProfile(profile) : null;
    const u = await db.prepare('INSERT INTO users (email, pw, profile, created) VALUES (?, ?, ?, ?) RETURNING *')
      .bind(addr, await hashPw(password), prof, now()).first();
    return json(201, me(u), await newSession(db, req, u.id));
  },

  'POST /api/login': async (req, db, ip) => {
    if (await limited(db, 'login:' + ip, 10, 15 * 60e3)) return json(429, { error: TOO_MANY });
    const { email, password } = await body(req);
    const u = validEmail(email) ? await db.prepare('SELECT * FROM users WHERE email = ?').bind(email.trim()).first() : null;
    const ok = await checkPw(String(password || ''), u ? u.pw : DUMMY);
    if (u && !ok && !hasPw(u)) return json(401, { error: 'This account uses Sign in with Google. Use the Google button instead.' });
    if (!u || !ok) return json(401, { error: 'That email and password don’t match an account.' });
    return json(200, me(u), await newSession(db, req, u.id));
  },

  'POST /api/logout': async (req, db) => {
    const raw = cookieToken(req);
    if (raw) await db.prepare('DELETE FROM sessions WHERE token = ?').bind(await sha256(raw)).run();
    return json(204, undefined, cookie(req, '', 0));
  },

  'PUT /api/profile': async (req, db) => {
    const u = await currentUser(db, req);
    if (!u) return json(401, { error: 'Not signed in' });
    const prof = cleanProfile((await body(req)).profile);
    if (!prof) return json(400, { error: 'Profile is not valid.' });
    const t = now();
    await db.prepare('UPDATE users SET profile = ?, updated = ? WHERE id = ?').bind(prof, t, u.id).run();
    return json(200, { ok: true, updated: t });
  },

  'POST /api/password': async (req, db, ip) => {
    const u = await currentUser(db, req);
    if (!u) return json(401, { error: 'Not signed in' });
    if (await limited(db, 'login:' + ip, 10, 15 * 60e3)) return json(429, { error: TOO_MANY });
    const { password, newPassword } = await body(req);
    // A Google account has no password yet: it can set one (signed in is proof enough).
    if (hasPw(u) && !(await checkPw(String(password || ''), u.pw))) return json(401, { error: 'Your current password is not right.' });
    if (!validPw(newPassword)) return json(400, { error: 'Use a new password of at least 8 characters.' });
    await db.batch([
      db.prepare('UPDATE users SET pw = ? WHERE id = ?').bind(await hashPw(newPassword), u.id),
      db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
    ]);
    return json(200, { ok: true }, await newSession(db, req, u.id));
  },

  'POST /api/delete-account': async (req, db, ip, env) => {
    const u = await currentUser(db, req);
    if (!u) return json(401, { error: 'Not signed in' });
    if (await limited(db, 'login:' + ip, 10, 15 * 60e3)) return json(429, { error: TOO_MANY });
    const { password } = await body(req);
    if (hasPw(u) && !(await checkPw(String(password || ''), u.pw))) return json(401, { error: 'Your password is not right.' });
    await cancelForUser(env, db, u.id);
    // Email settings (worker/emailalerts.js), if that table exists yet.
    await db.prepare('DELETE FROM email_prefs WHERE user_id = ?').bind(u.id).run().catch(() => {});
    await db.batch([
      db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id),
      db.prepare('DELETE FROM users WHERE id = ?').bind(u.id),
      db.prepare('DELETE FROM subscriptions WHERE user_id = ?').bind(u.id),
    ]);
    return json(204, undefined, cookie(req, '', 0));
  },

  // Sign in with Google (OpenID Connect, authorization code flow). The state, and where to go back to,
  // ride in a short-lived cookie that only this site can read.
  'GET /auth/google': async (req, db, ip, env) => {
    const url = new URL(req.url);
    if (!googleOn(env)) return Response.redirect(`${url.origin}/#signin`, 302);
    const state = b64url(rand(18));
    const next = safeNext(url.searchParams.get('next'));
    const q = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, redirect_uri: `${url.origin}/auth/google/callback`, response_type: 'code',
      scope: 'openid email', state, prompt: 'select_account',
    });
    return new Response(null, { status: 302, headers: {
      Location: `https://accounts.google.com/o/oauth2/v2/auth?${q}`,
      'Set-Cookie': stateCookie(req, `${state}.${b64url(enc.encode(next))}`, 600),
      'Cache-Control': 'no-store',
    } });
  },

  'GET /auth/google/callback': async (req, db, ip, env) => {
    const url = new URL(req.url);
    const m = (req.headers.get('Cookie') || '').match(new RegExp(`(?:^|;\\s*)${stateName(req)}=([^;]+)`));
    const [want, nextB64] = m ? m[1].split('.') : [];
    let next = '/';
    try { next = safeNext(new TextDecoder().decode(unb64url(nextB64))); } catch { /* default */ }
    const fail = (why) => googleFail(req, next, why);
    if (!googleOn(env)) return fail('Sign in with Google isn’t set up yet.');
    if (url.searchParams.get('error')) return fail(null); // cancelled at Google
    const code = url.searchParams.get('code');
    if (!code || !want || url.searchParams.get('state') !== want) return fail('That sign-in link expired. Try again.');
    if (await limited(db, 'login:' + ip, 10, 15 * 60e3)) return fail(TOO_MANY);
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${url.origin}/auth/google/callback`, grant_type: 'authorization_code',
      }),
    });
    const tok = r.ok ? await r.json().catch(() => null) : null;
    // The ID token came straight from Google over TLS, so its claims can be read without checking
    // its signature (Google's OpenID Connect guide says the same); still check who it's for.
    let claims = null;
    try { claims = JSON.parse(new TextDecoder().decode(unb64url(tok.id_token.split('.')[1]))); } catch { /* bad answer */ }
    if (!r.ok) console.error('google token exchange failed', r.status);
    const ok = claims && claims.aud === env.GOOGLE_CLIENT_ID && ['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss)
      && claims.exp * 1000 > now() && validEmail(claims.email);
    if (!ok) return fail('Google didn’t answer as expected. Try again, or use your email and password.');
    if (claims.email_verified !== true && claims.email_verified !== 'true') return fail('Your Google email address isn’t verified yet.');
    const addr = claims.email.trim();
    let u = await db.prepare('SELECT * FROM users WHERE email = ?').bind(addr).first();
    if (!u) u = await db.prepare('INSERT INTO users (email, pw, profile, created) VALUES (?, ?, NULL, ?) RETURNING *').bind(addr, NO_PW, now()).first();
    const h = new Headers({ Location: `${url.origin}${next}`, 'Cache-Control': 'no-store' });
    h.append('Set-Cookie', await newSession(db, req, u.id));
    h.append('Set-Cookie', stateCookie(req, '', 0));
    return new Response(null, { status: 302, headers: h });
  },

  'POST /api/feedback': async (req, db, ip, env) => {
    const b = await body(req);
    // Bots fill the hidden "website" field; pretend it worked.
    if (b.website) return json(200, { ok: true });
    if (await limited(db, 'feedback:' + ip, 6, 3600e3)) return json(429, { error: 'That’s a lot of messages. Try again in an hour.' });
    const message = clip(b.message, 4000);
    if (message.length < 3) return json(400, { error: 'Write a few words first.' });
    const email = clip(b.email, 254);
    if (email && !validEmail(email)) return json(400, { error: 'That email doesn’t look right. Fix it or leave it empty.' });
    const u = await currentUser(db, req);
    const row = {
      kind: FEEDBACK_KINDS.includes(b.kind) ? b.kind : 'other', message, email: email || null, user_id: u ? u.id : null,
      page: clip(b.page, 300) || null, screen: clip(b.screen, 20) || null, theme: clip(b.theme, 10) || null,
      ua: clip(req.headers.get('User-Agent') || '', 300) || null,
    };
    const { id } = await db.prepare(`INSERT INTO feedback (created, kind, message, email, user_id, page, screen, theme, ua)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .bind(now(), row.kind, row.message, row.email, row.user_id, row.page, row.screen, row.theme, row.ua).first();
    return json(201, { ok: true });
  },

  'GET /api/feedback': async (req, db, ip, env) => {
    if (!(await admin(db, req, env))) return json(403, { error: 'Only the site owner can read feedback.' });
    const { results } = await db.prepare('SELECT * FROM feedback ORDER BY id DESC LIMIT 300').all();
    return json(200, { items: results });
  },

  // Site stats for the owner's inbox page (worker/stats.js).
  'GET /api/owner-stats': async (req, db, ip, env) => {
    if (!(await admin(db, req, env))) return json(403, { error: 'Only the site owner can see stats.' });
    return json(200, await ownerStats(db));
  },

  'POST /api/feedback-status': async (req, db, ip, env) => {
    if (!(await admin(db, req, env))) return json(403, { error: 'Only the site owner can change feedback.' });
    const { id, status } = await body(req);
    if (!Number.isInteger(id)) return json(400, { error: 'Bad id' });
    if (status === 'delete') await db.prepare('DELETE FROM feedback WHERE id = ?').bind(id).run();
    else if (status === 'new' || status === 'done') await db.prepare('UPDATE feedback SET status = ? WHERE id = ?').bind(status, id).run();
    else return json(400, { error: 'Bad status' });
    return json(200, { ok: true });
  },
};


// Handles /api/me, /api/signup, /api/login, /api/logout, /api/profile, /api/password,
// /api/delete-account, /api/feedback(-status), /api/owner-stats and /auth/google(/callback). Returns null for any other path.
export async function accounts(req, env) {
  const url = new URL(req.url);
  const route = routes[`${req.method} ${url.pathname}`];
  if (!route) return null;
  if (!env.DB) return json(503, { error: 'Accounts are not set up on this server.' });
  if (req.method !== 'GET') {
    // Same-origin JSON only: a cross-site form or fetch can't reach these routes.
    const origin = req.headers.get('Origin');
    if (origin && origin !== url.origin) return json(403, { error: 'Cross-site request refused' });
    if (!/^application\/json\b/.test(req.headers.get('Content-Type') || '')) return json(415, { error: 'Send JSON' });
  }
  const ip = req.headers.get('CF-Connecting-IP') || 'local';
  try {
    await init(env.DB);
    return await route(req, env.DB, ip, env);
  } catch (e) {
    if (e.status) return json(e.status, { error: 'Bad request' });
    console.error(e);
    return json(500, { error: 'Something went wrong on our end.' });
  }
}
