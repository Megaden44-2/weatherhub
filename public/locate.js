// "Use my location": the device's own position (browser geolocation), turned into the nearest zip by
// /api/where?lat=&lon=. The browser asks the visitor the first time; after they allow it once,
// pages can use it again without a button press (locationAllowed). Coordinates are rounded to about
// 100 m before they leave the page and the server doesn't keep them.

const ALLOWED = "geoAllowed"; // localStorage flag, for browsers without navigator.permissions

// True when this site may read the device's location without the browser asking again.
export async function locationAllowed() {
  if (!("geolocation" in navigator)) return false;
  try {
    const p = await navigator.permissions.query({ name: "geolocation" });
    return p.state === "granted";
  } catch {
    return localStorage.getItem(ALLOWED) === "1";
  }
}

export class LocateError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind; // "denied" | "unavailable" | "timeout" | "unsupported" | "nozip"
  }
}

// The device's position: { lat, lon }. Rejects with a LocateError.
export function devicePosition({ timeout = 10000 } = {}) {
  if (!("geolocation" in navigator)) return Promise.reject(new LocateError("unsupported", "This browser can't share your location. Search by zip code or city instead."));
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        localStorage.setItem(ALLOWED, "1");
        resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude });
      },
      (err) => {
        if (err.code === 1) {
          localStorage.removeItem(ALLOWED);
          reject(new LocateError("denied", "Location is turned off for this site. You can turn it on in your browser's site settings, or search by zip code or city."));
        } else if (err.code === 3) reject(new LocateError("timeout", "Finding your location took too long. Try again, or search by zip code or city."));
        else reject(new LocateError("unavailable", "Your device couldn't find its location. Try again, or search by zip code or city."));
      },
      { enableHighAccuracy: false, timeout, maximumAge: 10 * 60 * 1000 }
    );
  });
}

// The zip nearest a point, or null outside the US.
export async function zipNear({ lat, lon }) {
  const res = await fetch(`/api/where?lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}`);
  if (!res.ok) throw new Error(`where ${res.status}`);
  return (await res.json()).zip;
}

// Both steps: { zip, lat, lon }. Rejects with a LocateError.
export async function locateZip(opts) {
  const at = await devicePosition(opts);
  const zip = await zipNear(at).catch(() => {
    throw new LocateError("unavailable", "Couldn't look up your zip code. Try again in a moment.");
  });
  if (!zip) throw new LocateError("nozip", "You seem to be outside the US. Fairweather covers US zip codes; search for one instead.");
  try { localStorage.setItem(HERE, zip); } catch {}
  return { zip, ...at };
}

// The zip the device's location last pointed to ("where you are"), or null. Live weather there is free
// (public/plus.js).
const HERE = "hereZip";
export function hereZip() {
  try {
    const z = localStorage.getItem(HERE);
    return /^\d{5}$/.test(z || "") ? z : null;
  } catch {
    return null;
  }
}

// The round "Use my location" button, put in a search form just before its submit button. A page can have it
// in its HTML already (index.html, map.html), so the search box doesn't shrink when this script arrives.
export function addLocateButton(form, onClick) {
  const b = form.querySelector(".locate-btn") || document.createElement("button");
  b.type = "button";
  b.className = "locate-btn";
  b.title = "Use my location";
  b.setAttribute("aria-label", "Use my location");
  b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="6.5"/><circle cx="12" cy="12" r="2" class="dot"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3"/></svg>';
  b.addEventListener("click", async () => {
    if (b.classList.contains("busy")) return;
    b.classList.add("busy");
    b.setAttribute("aria-busy", "true");
    try {
      await onClick();
    } finally {
      b.classList.remove("busy");
      b.removeAttribute("aria-busy");
    }
  });
  if (!b.isConnected) form.querySelector('button[type="submit"]').before(b);
  return b;
}
