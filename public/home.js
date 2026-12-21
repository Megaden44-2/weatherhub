// Your Home place: the zip the bare home page (and the logo) opens on, before the device's location
// or the IP guess. Kept in this browser as { zip, city, state }; signed in, the home page also saves
// it to your account (public/app.js, profile.home), so it follows you to other devices.

const KEY = "home";
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function getHome() {
  try {
    const h = JSON.parse(localStorage.getItem(KEY) || "null");
    return h && /^\d{5}$/.test(h.zip) ? { zip: h.zip, city: String(h.city || ""), state: String(h.state || "") } : null;
  } catch {
    return null;
  }
}

// place: { zip, city, state } or null to clear. Tells this page (and other tabs, via "storage").
export function setHome(place) {
  if (place) localStorage.setItem(KEY, JSON.stringify({ zip: place.zip, city: place.city || "", state: place.state || "" }));
  else localStorage.removeItem(KEY);
  dispatchEvent(new Event("homechange"));
}

export const HOME_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 11L12 4l8.5 7M6 9v10.5h4.5v-5.5h3v5.5H18V9"/></svg>';

// The Home line at the top of the Favorites list. href: the link for a zip.
export function renderHomeRow(el, { href = (zip) => `/?zip=${zip}` } = {}) {
  const h = getHome();
  if (!h) {
    el.innerHTML = `<p class="note home-empty">${HOME_ICON}<span>No home set. Open a place, tap <b>•••</b> and choose <b>Make this my Home</b> to have Fairweather open on it.</span></p>`;
    return;
  }
  const name = h.city ? `${h.city}, ${h.state}` : `Zip ${h.zip}`;
  el.innerHTML =
    `<div class="home-set">${HOME_ICON}<a href="${href(h.zip)}" data-zip="${h.zip}" class="saved-name"><strong>${esc(name)}</strong><span>Home · ${h.zip}</span></a>` +
    `<button type="button" class="remove" data-clear-home aria-label="Clear home" title="Clear home">` +
    `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>`;
}

// Wire a Home line: clearing it, and redrawing on any change (this page or another tab).
export function setupHomeRow(el, opts = {}) {
  const draw = () => renderHomeRow(el, opts);
  el.addEventListener("click", (e) => {
    if (e.target.closest("[data-clear-home]")) setHome(null);
  });
  addEventListener("homechange", draw);
  addEventListener("storage", (e) => { if (e.key === KEY) draw(); });
  draw();
}
