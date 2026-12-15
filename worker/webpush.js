// Web Push from the Worker, with no outside library and no paid service: the browser's own push
// service (Google, Mozilla, Apple or Microsoft) delivers the message for free.
//
// - VAPID (RFC 8292): each request carries a short JWT signed with the site's own P-256 key, so push
//   services know the message comes from the server the browser subscribed to.
// - Message encryption (RFC 8291, "aes128gcm" from RFC 8188): only the subscribed browser can read it.
//
// The site's key pair is made on first use and kept in D1 (table settings), so there's nothing to
// set up in the Cloudflare dashboard. Preview builds use their own database, so their own key.

const enc = new TextEncoder();

export const b64u = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export function unb64u(s) {
  const bin = atob(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

// ---------- the site's VAPID key pair ----------

let keysCache = null;
// { publicKey: base64url of the 65-byte uncompressed point, privateJwk }. Made once, then read from D1.
export async function vapidKeys(db) {
  if (keysCache) return keysCache;
  await db.prepare("CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)").run();
  let row = await db.prepare("SELECT v FROM settings WHERE k = 'vapid'").first();
  if (!row) {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const v = JSON.stringify({ publicKey: b64u(raw), privateJwk: { kty: "EC", crv: "P-256", d: jwk.d, x: jwk.x, y: jwk.y } });
    // Two requests at once: the first insert wins and both read it back, so everyone gets one key.
    await db.prepare("INSERT OR IGNORE INTO settings (k, v) VALUES ('vapid', ?)").bind(v).run();
    row = await db.prepare("SELECT v FROM settings WHERE k = 'vapid'").first();
  }
  keysCache = JSON.parse(row.v);
  return keysCache;
}
export function forgetKeys() { keysCache = null; } // tests

// "vapid t=<JWT>, k=<public key>" for a push service's origin.
export async function vapidAuth(endpoint, keys, subject, now = Date.now()) {
  const header = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(enc.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: subject,
  })));
  const key = await crypto.subtle.importKey("jwk", keys.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  // WebCrypto gives the raw r||s signature, which is what a JWT wants.
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${header}.${claims}`));
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${keys.publicKey}`;
}

// ---------- message encryption (RFC 8291) ----------

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

// Encrypts text for one subscription ({ p256dh, auth }, base64url). Returns the request body.
// salt and serverKeys can be passed in by tests; normally both are new for every message.
export async function encrypt(text, { p256dh, auth }, { salt, serverKeys } = {}) {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  salt ??= crypto.getRandomValues(new Uint8Array(16));
  serverKeys ??= await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", serverKeys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, serverKeys.privateKey, 256));

  const ikm = await hkdf(authSecret, shared, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  const plain = concat(enc.encode(text), new Uint8Array([2])); // 2: the last (and only) record
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, plain));

  const head = new Uint8Array(21);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096); // record size
  head[20] = asPublic.length;
  return concat(head, asPublic, sealed);
}

// Push services a subscription may point at. Anything else is refused, so the Worker never
// sends requests to an address someone made up.
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/, /\.notify\.windows\.com$/, /\.push\.apple\.com$/,
];
export function validEndpoint(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && url.length <= 1000 && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

// Sends one message. Returns "sent", "gone" (the browser unsubscribed: forget it) or "failed".
export async function sendPush(sub, message, keys, { subject, ttl = 12 * 3600, topic } = {}) {
  const body = await encrypt(JSON.stringify(message), sub);
  const headers = {
    Authorization: await vapidAuth(sub.endpoint, keys, subject),
    "Content-Encoding": "aes128gcm",
    "Content-Type": "application/octet-stream",
    TTL: String(ttl),
    Urgency: "normal",
  };
  if (topic) headers.Topic = topic; // a newer message with the same topic replaces one not yet delivered
  const res = await fetch(sub.endpoint, { method: "POST", headers, body });
  if (res.ok) return "sent";
  if (res.status === 404 || res.status === 410) return "gone";
  console.error("push", new URL(sub.endpoint).hostname, res.status, (await res.text()).slice(0, 200));
  return "failed";
}
