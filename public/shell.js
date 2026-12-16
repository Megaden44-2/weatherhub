// The site's shared header buttons and Favorites sidebar, one copy for every page (home, map, city
// guides, rankings and the rest). Imported first by app.js, map.js and guide.js, so it runs before
// anything else on the page looks for them:
// - the header's buttons (Map, City guides, Favorites) are rewritten from NAV below. Pages ship the
//   same markup for the first paint; this keeps a page cached from an older deploy in step too.
//   On the map, Map becomes "Detailed view", back to the place last open on the home page.
// - the sidebar (drawer and scrim) is added at the end of <body>; pages keep no copy of their own, and
//   any old copy in a cached page is replaced.
// The page's own script wires the sidebar up: app.js on the home page, map-places.js elsewhere.

import "./plus.js?v=1"; // Fairweather Plus: the sidebar's Plus box, the limits and the "Get Plus" dialog

const ICONS = {
  map: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4L3 6.5v13.5l6-2.5 6 2.5 6-2.5V4l-6 2.5zM9 4v13.5M15 6.5V20"/></svg>',
  detail: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20V10M9.33 20V4M14.67 20v-7M20 20V7"/></svg>',
  guides: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6.5C10 5 7 4.5 3.5 5v14c3.5-.5 6.5 0 8.5 1.5 2-1.5 5-2 8.5-1.5V5C17 4.5 14 5 12 6.5zM12 6.5v14"/></svg>',
  lock: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  star: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>',
};
const path = location.pathname;
const onMap = path === "/map";
const inGuides = /^\/(weather|rankings|compare|where-to-go|top-25)(\/|$)/.test(path);
const lastZip = (() => {
  try {
    const z = localStorage.getItem("lastZip");
    return /^\d{5}$/.test(z || "") ? z : null;
  } catch {
    return null;
  }
})();
const count = (() => {
  try {
    return JSON.parse(localStorage.getItem("savedPlaces") || "[]").filter((p) => p && /^\d{5}$/.test(p.zip) && Number.isFinite(p.avg)).length;
  } catch {
    return 0;
  }
})();
const NAV =
  (onMap
    ? `<a href="${lastZip ? `/?zip=${lastZip}` : "/"}" id="detailBtn" class="places-btn nav-btn" aria-label="Detailed view">${ICONS.detail}<span>Detailed view</span></a>`
    : `<a href="/map" class="places-btn nav-btn" aria-label="Map">${ICONS.map}<span>Map</span></a>`) +
  `<a href="/weather" class="places-btn nav-btn" aria-label="City guides"${inGuides ? ' aria-current="page"' : ""}>${ICONS.guides}<span>City guides</span></a>` +
  `<button type="button" id="placesBtn" class="places-btn nav-btn" aria-controls="drawer" aria-expanded="false" aria-label="Favorites: home, saved places and settings">` +
  `${ICONS.star}<span>Favorites</span><span id="placesCount" class="count"${count ? "" : " hidden"}>${count || ""}</span></button>`;
const nav = document.querySelector("header .site-nav");
if (nav) nav.innerHTML = NAV;

const DRAWER = `<aside id="drawer" class="drawer" aria-label="Favorites and settings" aria-hidden="true" inert>
  <div class="drawer-head">
    <h2>Favorites</h2>
    <button type="button" id="drawerClose" class="remove" aria-label="Close">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
    </button>
  </div>
  <div id="panelPlaces" class="panel">
  <div id="account" class="account" hidden>
    <p id="accountText">A free account unlocks:</p>
    <ul class="perks" aria-label="What a free account adds">
      <li><button type="button" data-perk>${ICONS.lock}<span>Favorites, Home and score settings on all your devices</span><b>Sign up</b></button></li>
      <li><button type="button" data-perk>${ICONS.lock}<span>An email the evening before a great day</span><b>Sign up</b></button></li>
      <li><button type="button" data-perk>${ICONS.lock}<span>A weekly email with the week ahead</span><b>Sign up</b></button></li>
    </ul>
    <div id="acctGoogle" class="acct-google" hidden></div>
    <div class="account-actions">
      <button type="button" id="accountBtn" class="pill solid">Sign in</button>
      <button type="button" id="signupBtn" class="pill">Create account</button>
    </div>
  </div>
  <div id="adfree" class="account adfree" hidden></div>
  <button type="button" class="pill wide" data-open-prefs>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/></svg><span id="prefsSummary">Personalize your score</span>
  </button>
  <div id="homeRow" class="home-row"></div>
  <p id="savedHint" class="summary" hidden></p>
  <ol id="savedList" class="saved-list"></ol>
  <p id="savedFull" class="note saved-full" hidden></p>
  <p id="savedEmpty" class="note">No saved places yet. Open a place and tap Save to add it here.</p>
  </div>
  <section class="drawer-settings" aria-label="Settings">
    <div class="set-row"><span id="unitsLbl">Units</span>
      <div class="units" role="group" aria-labelledby="unitsLbl">
        <button type="button" data-units="us" aria-pressed="true">°F</button>
        <button type="button" data-units="metric" aria-pressed="false">°C</button>
      </div>
    </div>
    <div class="set-row"><span id="themeLbl">Theme</span>
      <div class="seg" role="group" aria-labelledby="themeLbl">
        <button type="button" data-theme-set="light" aria-pressed="true">Light</button>
        <button type="button" data-theme-set="dark" aria-pressed="false">Dark</button>
      </div>
    </div>
    <button type="button" class="set-link tour-btn">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.3a2.6 2.6 0 0 1 5 .9c0 1.8-2.5 2.2-2.5 3.8M12 17.2v.1"/></svg><span>Show me around</span>
    </button>
    <button type="button" class="set-link feedback-btn">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 5.5h15v10h-8l-4.5 3.5v-3.5h-2.5z"/></svg><span>Send feedback or report a bug</span>
    </button>
    <p class="set-legal"><a href="/about">About</a> · <a href="/about-data">About the data</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></p>
  </section>
</aside>`;

for (const id of ["drawer", "scrim"]) document.getElementById(id)?.remove();
const scrim = document.createElement("div");
scrim.id = "scrim";
scrim.className = "scrim";
scrim.hidden = true;
const tpl = document.createElement("template");
tpl.innerHTML = DRAWER.trim();
document.body.append(scrim, tpl.content);
// "Show me around" needs the page's tour (public/tour.js): only the home page and the map have one.
if (!document.querySelector('script[src*="tour.js"]')) document.querySelector("#drawer .tour-btn")?.remove();
