// Fairweather service worker: lets the site install as a Home Screen app and open without a connection.
// Pages and files always come from the network first, so a new deploy shows up right away; each answer is
// kept in a cache, which is used only when the network fails. With nothing cached, an offline page shows.
// /api/climate answers are kept the same way, so places already looked at still open offline.
// Change VERSION to drop everything cached by an older worker.
const VERSION = "v1";
const CACHE = `fairweather-${VERSION}`;
const PRECACHE = ["/", "/offline", "/favicon.svg", "/icon-192.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // fonts, map tiles: the browser's own cache handles them
  if (url.pathname.startsWith("/api/") && url.pathname !== "/api/climate") return; // accounts, live weather: never stale
  event.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok && res.type === "basic" && !res.redirected) {
        const copy = res.clone();
        event.waitUntil(caches.open(CACHE).then((c) => c.put(req, copy)));
      }
      return res;
    } catch (err) {
      const hit = await caches.match(req, { ignoreVary: true });
      if (hit) return hit;
      if (req.mode === "navigate") return (await caches.match("/offline")) || Response.error();
      throw err;
    }
  })());
});
