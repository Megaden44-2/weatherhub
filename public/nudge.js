// Gentle sign-up nudges on the home page. None of them ever blocks the page, each shows once (kept
// in localStorage), and none shows to someone signed in:
// - a small card at the bottom after you save a 2nd favorite, set Home or personalize your score:
//   those live only in this browser until you make an account;
// - a one-time banner on your 3rd visit, when you keep coming back to the same place, offering
//   great-day emails for it.
// The page (public/app.js) tells this module when those things happen and how to open the sign-up box.

const GOOGLE_G =
  '<svg viewBox="0 0 18 18" aria-hidden="true" class="g-logo"><path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62z"/><path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18z"/><path fill="#FBBC05" d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1z"/><path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58z"/></svg>';

// "Continue with Google": a plain link to the Worker's /auth/google, which comes back to this page.
export function googleLink(cls = "google-btn") {
  const next = location.pathname + location.search;
  return `<a class="${cls}" href="/auth/google?next=${encodeURIComponent(next)}">${GOOGLE_G}<span>Continue with Google</span></a>`;
}

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Count visits: one per browser session.
let visits = Number(store.get("nudge:visits")) || 0;
try {
  if (!sessionStorage.getItem("nudge:visit")) {
    sessionStorage.setItem("nudge:visit", "1");
    store.set("nudge:visits", String(++visits));
  }
} catch { /* storage off: no counting, no banner */ }

let page = null; // { signedIn(), accountsOn(), google(), openSignup(lede) } from app.js
export function initNudges(hooks) { page = hooks; }

const ready = () => page && page.accountsOn() && !page.signedIn() && !document.querySelector("dialog[open]");

// ---- the "save to an account" card ----
const SAVE_TEXT = {
  saved: "Your favorites are only in this browser. Make a free account to have them on your phone and computer.",
  home: (place) => `${place} is your Home in this browser. Make a free account to open on it from any device.`,
  prefs: "Your score settings are only in this browser. Make a free account to keep them on every device.",
};
export function nudgeSave(reason, place = "") {
  if (store.get("nudge:save") || !ready()) return;
  store.set("nudge:save", String(Date.now()));
  const text = typeof SAVE_TEXT[reason] === "function" ? SAVE_TEXT[reason](place || "This place") : SAVE_TEXT[reason];
  const card = document.createElement("div");
  card.className = "nudge-card";
  card.setAttribute("role", "status");
  card.innerHTML = `<button type="button" class="nudge-x" aria-label="Not now">×</button>
    <p><strong>Keep this on every device</strong>${esc(text)}</p>
    <div class="nudge-actions">${page.google() ? googleLink() : ""}<button type="button" class="pill solid" data-nudge-signup>Create free account</button></div>`;
  const close = () => { card.classList.remove("show"); setTimeout(() => card.remove(), 250); };
  card.querySelector(".nudge-x").addEventListener("click", close);
  card.querySelector("[data-nudge-signup]").addEventListener("click", () => {
    close();
    page.openSignup();
  });
  document.body.append(card);
  requestAnimationFrame(() => card.classList.add("show"));
}

// ---- 3rd-visit banner ----
// Called each time a place finishes loading. Counts the place's views and shows the banner once.
export function placeShown(c) {
  let views = {};
  try { views = JSON.parse(store.get("nudge:views") || "{}") || {}; } catch { /* start over */ }
  // One view per place per visit.
  let seenNow = false;
  try {
    const key = "nudge:seen:" + c.zip;
    seenNow = Boolean(sessionStorage.getItem(key));
    sessionStorage.setItem(key, "1");
  } catch { /* fine */ }
  if (!seenNow) {
    views[c.zip] = (views[c.zip] || 0) + 1;
    const keep = Object.entries(views).sort((a, b) => b[1] - a[1]).slice(0, 40);
    store.set("nudge:views", JSON.stringify(Object.fromEntries(keep)));
  }
  if (visits < 3 || (views[c.zip] || 0) < 3 || store.get("nudge:banner") || !ready()) return;
  if (store.get("tour:intro") !== "done") return; // the first-visit tour is still to come
  const bar = document.getElementById("nudgeBar");
  if (!bar) return;
  store.set("nudge:banner", String(Date.now()));
  const name = c.place?.city || `zip ${c.zip}`;
  bar.innerHTML = `<span>You keep checking <strong>${esc(name)}</strong>. Want an email when it'll be a great day there?</span>
    <button type="button" class="loc-hint-use" data-nudge-alerts>Get great-day emails</button>
    <button type="button" class="loc-hint-close" aria-label="Dismiss">×</button>`;
  bar.hidden = false;
  bar.querySelector(".loc-hint-close").addEventListener("click", () => { bar.hidden = true; });
  bar.querySelector("[data-nudge-alerts]").addEventListener("click", () => {
    bar.hidden = true;
    afterAuth({ alerts: c.zip });
    page.openSignup(`Make a free account and we'll email you the evening before a great day in ${name}. You can turn it off any time.`);
  });
}

// What to do once signed in (the sign-up box, or coming back from Google): kept for this tab only.
export function afterAuth(v) {
  try {
    if (v) sessionStorage.setItem("nudge:after", JSON.stringify(v));
    else {
      const got = JSON.parse(sessionStorage.getItem("nudge:after") || "null");
      sessionStorage.removeItem("nudge:after");
      return got;
    }
  } catch {
    return null;
  }
}
