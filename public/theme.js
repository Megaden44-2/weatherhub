// Light and dark theme. An inline script in each page's <head> sets data-theme on <html> before the page paints
// (saved choice, else the device setting); this file keeps it in step with the device setting and runs the
// Light / Dark switch in the Favorites sidebar, which saves the choice.
(() => {
  const root = document.documentElement;
  const media = matchMedia("(prefers-color-scheme: dark)");
  const saved = () => { try { return localStorage.getItem("theme"); } catch { return null; } };
  const apply = (theme) => {
    root.dataset.theme = theme;
    // The place page colors the browser's bar to match its sky instead (renderSky in app.js).
    if (!document.querySelector(".sky")) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#0f1013" : "#f4f5f7");
    for (const b of document.querySelectorAll("[data-theme-set]")) b.setAttribute("aria-pressed", String(b.dataset.themeSet === theme));
  };
  apply(root.dataset.theme === "dark" ? "dark" : root.dataset.theme === "light" ? "light" : media.matches ? "dark" : "light");
  media.addEventListener("change", (e) => {
    if (saved()) return;
    apply(e.matches ? "dark" : "light");
    window.dispatchEvent(new CustomEvent("themechange", { detail: root.dataset.theme }));
  });
  document.addEventListener("click", (e) => {
    const btn = e.target.closest?.("[data-theme-set]");
    if (!btn) return;
    const theme = btn.dataset.themeSet === "dark" ? "dark" : "light";
    if (theme === root.dataset.theme) return;
    try { localStorage.setItem("theme", theme); } catch {}
    apply(theme);
    window.dispatchEvent(new CustomEvent("themechange", { detail: theme }));
  });
})();

// Service worker (public/sw.js): makes the site installable as a Home Screen app and lets it open offline.
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

// Fetch a page as soon as its link is touched, or hovered for a moment, so it's ready by the time the tap
// lands. The service worker (sw.js) holds it for the navigation that follows. Only links to other pages of
// this site; links the page handles itself (data-zip) and the API are left alone.
(() => {
  if (!("serviceWorker" in navigator) || navigator.connection?.saveData) return;
  const done = new Set();
  const target = (e) => {
    const a = e.target.closest?.("a[href]");
    if (!a || a.target || a.hasAttribute("download") || a.dataset.zip) return null;
    const url = new URL(a.href, location.href);
    url.hash = "";
    if (url.origin !== location.origin || url.pathname.startsWith("/api/") || /\.\w+$/.test(url.pathname)) return null;
    if (url.pathname === location.pathname && url.search === location.search) return null;
    return url.href;
  };
  const go = (href) => {
    if (!href || done.has(href) || !navigator.serviceWorker.controller) return;
    done.add(href);
    setTimeout(() => done.delete(href), 25000); // the worker keeps it 30 seconds
    fetch(href, { headers: { "X-Fw-Prefetch": "1" }, credentials: "same-origin" }).catch(() => {});
  };
  let timer;
  document.addEventListener("touchstart", (e) => go(target(e)), { passive: true, capture: true });
  document.addEventListener("mousedown", (e) => go(target(e)), { capture: true });
  document.addEventListener("mouseover", (e) => {
    const href = target(e);
    clearTimeout(timer);
    if (href) timer = setTimeout(() => go(href), 80);
  }, { passive: true });
})();
