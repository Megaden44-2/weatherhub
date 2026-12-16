// Fairweather service worker: lets the site install as a Home Screen app, open without a connection, and
// move between pages without waiting on files it already has.
// - Pages: from the network first, so a new deploy shows up right away; the last copy of each is kept for
//   offline, with an offline page when there's none. A page that theme.js fetched ahead (when a link is
//   touched or hovered) is used if it's under 30 seconds old.
// - Fonts and /vendor/ never change at the same address: from this cache, fetched once.
// - Scripts, styles, images and /data/: straight from this cache, and refreshed in the background for next
//   time (stale-while-revalidate). Their ?v= changes when they do, so a new deploy's pages ask for the new
//   files; even a file whose ?v= wasn't bumped is up to date one page view later.
// - /api/climate: network first (the browser's own cache keeps it 30 days), this cache only when offline.
//   Other /api/* never go through here: accounts, live weather.
// It also shows great-day alerts (public/alerts.js, worker/alerts.js) and opens the place when one is tapped.
// Change VERSION to drop everything cached by an older worker.
const VERSION = "v2";
const CACHE = `fairweather-${VERSION}`;
const PRECACHE = ["/", "/offline", "/favicon.svg", "/icon-192.png", "/fonts/inter-latin.woff2"];
const PREFETCH_MS = 30000;
const prefetched = new Map(); // page url -> { at, res: Promise<Response> }, read by the navigation that follows

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

const keep = (res) => res.ok && res.type === "basic" && !res.redirected;

// Store a copy. A ?v= file seen for the first time (prune) replaces the copies of its older versions.
async function store(req, res, prune) {
  const cache = await caches.open(CACHE);
  const url = new URL(req.url);
  if (prune && url.searchParams.has("v")) {
    for (const old of await cache.keys()) {
      const u = new URL(old.url);
      if (u.pathname === url.pathname && u.search !== url.search) await cache.delete(old);
    }
  }
  await cache.put(req, res);
}

function fromNetwork(event, req, prune = false) {
  return fetch(req).then((res) => {
    if (keep(res)) event.waitUntil(store(req, res.clone(), prune));
    return res;
  });
}

async function networkFirst(event, req) {
  try {
    return await fromNetwork(event, req);
  } catch (err) {
    const hit = await caches.match(req, { ignoreVary: true });
    if (hit) return hit;
    if (req.mode === "navigate") return (await caches.match("/offline")) || Response.error();
    throw err;
  }
}

async function page(event, req) {
  const ahead = prefetched.get(req.url);
  prefetched.delete(req.url);
  if (ahead && Date.now() - ahead.at < PREFETCH_MS) {
    const res = await ahead.res.catch(() => null);
    if (res && keep(res)) {
      event.waitUntil(store(req, res.clone()));
      return res;
    }
  }
  return networkFirst(event, req);
}

async function cacheFirst(event, req) {
  return (await caches.match(req)) || fromNetwork(event, req, true);
}

async function staleWhileRevalidate(event, req) {
  const hit = await caches.match(req);
  const fresh = fromNetwork(event, req, !hit);
  if (!hit) return fresh;
  event.waitUntil(fresh.catch(() => {}));
  return hit;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // map tiles, ads: the browser's own cache handles them
  const path = url.pathname;
  if (req.headers.get("X-Fw-Prefetch") === "1") {
    // theme.js fetching a page ahead of a tap: fetch it once and hand it to the navigation that follows.
    const clean = new Request(req.url, { credentials: "same-origin" });
    for (const [k, v] of prefetched) if (Date.now() - v.at > PREFETCH_MS) prefetched.delete(k);
    if (!prefetched.has(req.url)) prefetched.set(req.url, { at: Date.now(), res: fetch(clean) });
    const done = () => new Response(null, { status: 204 });
    event.respondWith(prefetched.get(req.url).res.then(done, done));
    return;
  }
  if (path.startsWith("/api/")) {
    if (path === "/api/climate") event.respondWith(networkFirst(event, req));
    return; // accounts, live weather: never stale
  }
  if (req.mode === "navigate") return event.respondWith(page(event, req));
  if (path.startsWith("/fonts/") || path.startsWith("/vendor/")) return event.respondWith(cacheFirst(event, req));
  if (/\.(js|css|png|svg|json|webmanifest|bin|woff2)$/.test(path) || path.startsWith("/data/")) {
    return event.respondWith(staleWhileRevalidate(event, req));
  }
  event.respondWith(networkFirst(event, req));
});

// A great-day alert (or a test) from worker/alerts.js: { title, body, url, tag }.
self.addEventListener("push", (event) => {
  let m = {};
  try {
    m = event.data ? event.data.json() : {};
  } catch {
    m = { body: event.data ? event.data.text() : "" };
  }
  event.waitUntil(self.registration.showNotification(m.title || "Fairweather", {
    body: m.body || "",
    icon: "/icon-192.png",
    tag: m.tag || "fairweather",
    data: { url: m.url || "/" },
  }));
});

// Tapping it opens the place: in a Fairweather window that's already open, or a new one.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin && "focus" in w) {
        await w.focus();
        return "navigate" in w ? w.navigate(url) : undefined;
      }
    }
    return self.clients.openWindow(url);
  })());
});
