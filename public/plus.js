// Fairweather Plus: one paid plan (no ads, plus the perks below), on every page. Imported by shell.js.
//
// Free vs Plus, once Plus can be bought (GET /api/billing says `limits`; until then nothing is limited):
// - Live and Forecast views on the zip page: free where you are (the device's location, public/locate.js) and for your
//   first favorite; any other place takes Plus.
// - Favorites: free keeps FREE_PLACES saved places. Places saved before the limit stay.
// - Live and forecast maps: temperature (highs) and the Fairweather score are free; the other layers take Plus.
// The limits are a nudge in the page, not a lock on the data: /api/now and /api/live-map stay open.
//
// Also draws the Plus box in the Favorites sidebar (#adfree) and the "Get Plus" dialog (upsell()).
// Pages listen for "pluschange" to redraw when the answer from the server arrives or changes.

import { hereZip } from "./locate.js?v=3";

export const FREE_PLACES = 3;
export const FREE_LIVE_LAYERS = new Set(["hi", "score"]);

const KEY = "plus"; // last answer, so the first paint already knows: { limits, plus }
const PREVIEW = "plusPreview"; // the site owner's "see it as a free account" switch
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const LOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
export const LOCK_ICON = LOCK;
const PERKS = [
  ["live", "Live weather and forecasts for any place, not just where you are"],
  ["places", "Unlimited favorites (free keeps 3)"],
  ["layers", "Every live and forecast map layer: rain and snow radar, feels like, humidity, wind, clouds, UV and air quality"],
  ["ads", "No ads"],
];

let state = (() => {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || "null");
    return { limits: Boolean(s?.limits), plus: Boolean(s?.plus) };
  } catch {
    return { limits: false, plus: false };
  }
})();
let info = null; // the full GET /api/billing answer

const preview = () => {
  try { return localStorage.getItem(PREVIEW) === "1"; } catch { return false; }
};
// True when the free limits apply to this visitor right now.
export const limited = () => state.limits && (!state.plus || preview());
export const hasPlus = () => state.plus && !preview();

// Live weather for this zip is free (or the visitor has Plus).
export function liveFree(zip) {
  if (!limited()) return true;
  if (zip && zip === hereZip()) return true;
  try {
    return JSON.parse(localStorage.getItem("savedPlaces") || "[]")[0]?.zip === zip;
  } catch {
    return false;
  }
}

function setState(next) {
  const changed = next.limits !== state.limits || next.plus !== state.plus;
  state = next;
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {}
  if (changed) dispatchEvent(new Event("pluschange"));
}

// ---------- the server's answer ----------
const money = (p) => new Intl.NumberFormat(undefined, { style: "currency", currency: (p.currency || "usd").toUpperCase(), minimumFractionDigits: p.amount % 100 ? 2 : 0 }).format(p.amount / 100);
const per = { month: "month", year: "year", week: "week", day: "day" };
const back = () => location.pathname + location.search.replace(/([?&])(adfree|cs)=[^&]*&?/g, "$1").replace(/([?&])(adfree|cs)=[^&]*&?/g, "$1").replace(/[?&]$/, "") + location.hash;
// Back from Stripe Checkout: ?adfree=thanks&cs=<Checkout Session>. Confirmed with Stripe once.
let checkout = new URLSearchParams(location.search).get("cs");
const thanks = () => new URLSearchParams(location.search).get("adfree") === "thanks";

let loading = null;
let tries = 0;
export function refreshPlus() {
  loading ||= (async () => {
    if (checkout) {
      const session = checkout;
      checkout = null;
      await fetch("/api/billing/confirm", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session }) }).catch(() => {});
    }
    try {
      const r = await fetch("/api/billing", { credentials: "same-origin", cache: "no-store" });
      info = r.ok ? await r.json() : null;
    } catch {
      info = null;
    }
    // A failed request keeps the last answer rather than flipping the limits on or off.
    if (info) setState({ limits: Boolean(info.available && info.limits), plus: Boolean(info.plus || info.adFree) });
    renderBox();
    if (dlg?.open) renderDialog();
    // Just back from Checkout: the webhook can take a few seconds, so check again until it lands.
    if (info?.available && !info.plus && !info.adFree && thanks() && ++tries < 8) setTimeout(refreshPlus, 2500);
  })().finally(() => (loading = null));
  return loading;
}

async function post(path, body) {
  const r = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.url) throw new Error(data.error || "That didn't work. Please try again.");
  return data.url;
}

function signUp() {
  const btn = document.getElementById("signupBtn");
  if (btn && btn.tagName === "BUTTON" && !btn.closest("[hidden]")) {
    if (dlg?.open) dlg.close();
    btn.click();
  } else location.href = "/#signup";
}

// The buttons that buy Plus, or the sign-up step before that. Shared by the sidebar box and the dialog.
function buyButtons() {
  if (!info?.signedIn) return `<button type="button" class="pill solid" data-signup>Create free account</button>`;
  return info.plans.map((p) => `<button type="button" class="pill${p.plan === "yearly" ? " solid" : ""}" data-plan="${esc(p.plan)}">${esc(money(p))} / ${esc(per[p.interval] || p.interval || p.plan)}</button>`).join("");
}
const testNote = () => (info?.test ? `<p class="note">Test mode: use card 4242 4242 4242 4242, any future date and any CVC.</p>` : "");

async function onClick(e, root, rerender) {
  const t = e.target.closest("button");
  if (!t || !root.contains(t)) return;
  if (t.dataset.signup !== undefined) return signUp();
  if (t.dataset.preview !== undefined) {
    try { preview() ? localStorage.removeItem(PREVIEW) : localStorage.setItem(PREVIEW, "1"); } catch {}
    renderBox();
    dispatchEvent(new Event("pluschange"));
    return;
  }
  const plan = t.dataset.plan;
  if (!plan && t.dataset.portal === undefined) return;
  root.querySelectorAll("button").forEach((b) => { b.disabled = true; });
  try {
    location.href = plan ? await post("/api/billing/checkout", { plan, back: back() }) : await post("/api/billing/portal", { back: back() });
  } catch (err) {
    rerender(err.message);
  }
}

// ---------- the Plus box in the Favorites sidebar ----------
let box = null;
function renderBox(note = "") {
  box ||= document.getElementById("adfree");
  if (!box) return;
  if (!info?.available) {
    // Only the site owner's account is told what's missing from the setup.
    if (info?.setup?.length) {
      box.innerHTML = `<p><strong>Plus setup (only you see this):</strong></p><ul>${info.setup.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`;
      box.hidden = false;
    } else box.hidden = true;
    return;
  }
  if (info.plus || info.adFree) {
    const day = info.renews ? new Date(info.renews).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" }) : "";
    const renews = day ? ` ${info.ending ? "Ends" : "Renews"} ${day}.` : "";
    box.innerHTML = `<p><strong>${LOCK.replace("<svg", '<svg class="plus-ic"')}Fairweather Plus.</strong> Thanks for supporting Fairweather!${info.status === "past_due" ? " Your last payment didn't go through. Update your card to keep Plus." : esc(renews)}</p>
      <div class="account-actions"><button type="button" class="pill" data-portal>Manage subscription</button></div>${testNote()}`;
  } else {
    const lede = thanks()
      ? "Thanks! Your payment is going through. This updates in a moment."
      : info.signedIn
        ? "Cancel any time."
        : "Create a free account or sign in first, then pick a plan.";
    box.innerHTML = `<p><strong>Get Fairweather Plus</strong></p>
      <ul class="plus-perks">${PERKS.map(([, t]) => `<li>${esc(t)}</li>`).join("")}</ul>
      <p class="note plus-lede">${esc(lede)}</p>
      <div class="account-actions">${buyButtons()}</div>
      ${info.manage ? `<p class="note"><button type="button" class="link" data-portal>Manage past subscription</button></p>` : ""}${testNote()}`;
  }
  // The site owner can look at the site as a free account does, to check the limits.
  if (info.owner && (info.plus || info.adFree)) {
    box.insertAdjacentHTML("beforeend", `<p class="note">Only you see this: <button type="button" class="link" data-preview>${preview() ? "Stop previewing as a free account" : "Preview as a free account"}</button></p>`);
  }
  // Only the site owner's account gets this: Stripe's last webhook was refused.
  if (info.webhookError) box.insertAdjacentHTML("beforeend", `<p class="err"><strong>Setup (only you see this):</strong> ${esc(info.webhookError)}</p>`);
  if (note) box.insertAdjacentHTML("beforeend", `<p class="err" role="alert">${esc(note)}</p>`);
  box.hidden = false;
}

// ---------- the "Get Plus" dialog ----------
const WHY = {
  live: ["Live weather anywhere", "Free accounts get live weather where you are and for your first favorite. Plus shows it for every place."],
  places: ["Save more places", `Free keeps ${FREE_PLACES} favorites. Plus saves as many as you like.`],
  layers: ["Every live and forecast map layer", "Temperature and the Fairweather score are free. Plus adds rain and snow radar, feels like, humidity, wind, clouds, UV and air quality."],
};
let dlg = null;
let why = "live";
function renderDialog(note = "") {
  const [title, lede] = WHY[why] || WHY.live;
  const body = dlg.querySelector(".dlg-body");
  const ready = info?.available;
  body.innerHTML = `
    <p class="plus-kicker">${LOCK}Fairweather Plus</p>
    <h2 id="plusTitle">${esc(title)}</h2>
    <p class="summary">${esc(lede)}</p>
    <ul class="plus-perks">${PERKS.map(([k, t]) => `<li${k === why ? ' class="hit"' : ""}>${esc(t)}</li>`).join("")}</ul>
    ${ready ? `<p class="note plus-lede">${info.signedIn ? "Cancel any time." : "Create a free account or sign in first, then pick a plan."}</p>` : `<p class="note">Loading prices…</p>`}
    <div class="dlg-actions"><button type="button" class="pill" data-close>Not now</button>${ready ? buyButtons() : ""}</div>
    ${ready ? testNote() : ""}${note ? `<p class="err" role="alert">${esc(note)}</p>` : ""}`;
}

export function upsell(reason = "live") {
  why = reason;
  if (!dlg) {
    dlg = document.createElement("dialog");
    dlg.id = "plusDlg";
    dlg.className = "dlg plus-dlg";
    dlg.setAttribute("aria-labelledby", "plusTitle");
    dlg.innerHTML = `<div class="dlg-body"></div>`;
    document.body.append(dlg);
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg || e.target.closest("[data-close]")) return dlg.close();
      onClick(e, dlg, renderDialog);
    });
  }
  // Close the sidebar first so the dialog isn't behind it.
  if (document.querySelector("#drawer.open")) document.getElementById("drawerClose")?.click();
  renderDialog();
  dlg.showModal();
  if (!info) refreshPlus();
}

// ---------- wiring ----------
document.addEventListener("click", (e) => {
  if (box && box.contains(e.target)) onClick(e, box, renderBox);
});
// The account dialog says when someone signs in or out.
addEventListener("accountchange", () => refreshPlus());
addEventListener("storage", (e) => {
  if (e.key === KEY || e.key === PREVIEW) {
    if (e.key === KEY) try { state = { ...state, ...JSON.parse(e.newValue || "{}") }; } catch {}
    dispatchEvent(new Event("pluschange"));
  }
});
// shell.js adds the sidebar after importing this module, so wait for the page before the first draw.
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => refreshPlus());
else queueMicrotask(() => refreshPlus());
