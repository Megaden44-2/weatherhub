// "Great-day alerts", "Great-day emails" and "Weekly email" in the Favorites sidebar settings: a push notification around 6 PM when
// tomorrow's forecast scores 80+ (with your own score weights) at one of your saved places.
// Turning it on subscribes this browser through the service worker (sw.js shows the notification)
// and sends the saved places, score settings, units and time zone to /api/alerts (worker/alerts.js).
// While it's on, those are sent again whenever they change, so alerts follow your favorites.
(() => {
  const settings = document.querySelector(".drawer-settings");
  if (!settings) return;
  const ON_KEY = "alertsOn";
  const SENT_KEY = "alertsSent"; // what the server last got, to send only changes

  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isOn = () => localStorage.getItem(ON_KEY) === "1";

  const box = document.createElement("div");
  box.className = "alerts-set";
  box.innerHTML = `
    <div class="set-row"><span id="alertsLbl">Great-day alerts</span>
      <div class="seg" role="group" aria-labelledby="alertsLbl">
        <button type="button" data-alerts="off" aria-pressed="true">Off</button>
        <button type="button" data-alerts="on" aria-pressed="false">On</button>
      </div>
    </div>
    <p class="set-note" id="alertsNote" aria-live="polite"></p>
    <div class="email-alerts" hidden>
      <div class="set-row"><span id="emailLbl">Great-day emails</span>
        <div class="seg" role="group" aria-labelledby="emailLbl">
          <button type="button" data-email="off" aria-pressed="true">Off</button>
          <button type="button" data-email="on" aria-pressed="false">On</button>
        </div>
      </div>
      <p class="set-note" id="emailNote" aria-live="polite"></p>
      <div class="set-row"><span id="weeklyLbl">Weekly email</span>
        <div class="seg" role="group" aria-labelledby="weeklyLbl">
          <button type="button" data-weekly="off" aria-pressed="true">Off</button>
          <button type="button" data-weekly="on" aria-pressed="false">On</button>
        </div>
      </div>
      <p class="set-note" id="weeklyNote" aria-live="polite"></p>
    </div>`;
  const rows = settings.querySelectorAll(".set-row");
  (rows[rows.length - 1] || settings.firstChild).after(box);
  const note = box.querySelector("#alertsNote");
  const btns = box.querySelectorAll("[data-alerts]");

  function savedPlaces() {
    try {
      const list = JSON.parse(localStorage.getItem("savedPlaces") || "[]");
      return Array.isArray(list) ? list.filter((p) => p && /^\d{5}$/.test(p.zip)).map((p) => ({ zip: p.zip, city: p.city || "", state: p.state || "" })) : [];
    } catch {
      return [];
    }
  }
  function prefs() {
    try { return JSON.parse(localStorage.getItem("prefs") || "null"); } catch { return null; }
  }

  function show(state, message) {
    const on = state === "on";
    for (const b of btns) b.setAttribute("aria-pressed", String((b.dataset.alerts === "on") === on));
    btns[1].disabled = state === "unsupported";
    if (message) {
      note.textContent = message;
      return;
    }
    if (on) {
      const n = savedPlaces().length;
      note.innerHTML = n
        ? `Around 6 PM, you'll get a notification when tomorrow scores 80+ at one of your ${n === 1 ? "saved place" : `${n} saved places`}. <button type="button" class="link-btn" data-alerts-test>Send a test</button>`
        : "On. Save a place with its star to get alerts for it.";
    } else {
      note.textContent = "Get a notification around 6 PM when tomorrow looks great at one of your saved places.";
    }
  }

  async function api(method, path, body) {
    const res = await fetch(path, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true,
    });
    if (!res.ok && res.status !== 204) throw new Error((await res.json().catch(() => ({}))).error || "Something went wrong. Try again.");
    return res.status === 204 ? null : res.json();
  }

  async function subscription() {
    const reg = await navigator.serviceWorker.ready;
    return reg.pushManager.getSubscription();
  }

  // Sends places and settings when they've changed since last time (or always, with force).
  async function sync(force = false) {
    if (!supported || !isOn()) return;
    const sub = await subscription();
    if (!sub) { // the browser dropped it (site data cleared, permission taken back)
      localStorage.removeItem(ON_KEY);
      localStorage.removeItem(SENT_KEY);
      show("off");
      return;
    }
    const payload = {
      subscription: sub.toJSON(),
      places: savedPlaces(),
      prefs: prefs(),
      units: localStorage.getItem("units") === "metric" ? "metric" : "us",
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
    const stamp = JSON.stringify([payload.subscription.endpoint, payload.places, payload.prefs, payload.units, payload.tz]);
    if (!force && stamp === localStorage.getItem(SENT_KEY)) return;
    await api("PUT", "/api/alerts", payload);
    localStorage.setItem(SENT_KEY, stamp);
    show("on");
  }

  const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

  async function turnOn() {
    if (Notification.permission === "denied") {
      show("off", "Notifications are blocked for this site. Allow them in your browser's site settings, then try again.");
      return;
    }
    note.textContent = "Turning on…";
    const perm = await Notification.requestPermission();
    if (perm !== "granted") {
      show("off", perm === "denied"
        ? "Notifications are blocked for this site. Allow them in your browser's site settings, then try again."
        : "Alerts need permission to show notifications.");
      return;
    }
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await (await fetch("/api/alerts/key")).json();
    const old = await reg.pushManager.getSubscription();
    if (old) await old.unsubscribe(); // made with another key, or stale: start fresh
    await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(publicKey) });
    localStorage.setItem(ON_KEY, "1");
    await sync(true);
  }

  async function turnOff() {
    const sub = await subscription().catch(() => null);
    localStorage.removeItem(ON_KEY);
    localStorage.removeItem(SENT_KEY);
    show("off");
    if (sub) {
      await api("DELETE", "/api/alerts", { endpoint: sub.endpoint }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
  }

  for (const b of btns) {
    b.addEventListener("click", async () => {
      const want = b.dataset.alerts === "on";
      if (want === isOn()) return;
      try {
        await (want ? turnOn() : turnOff());
      } catch (err) {
        console.error(err);
        if (want) localStorage.removeItem(ON_KEY);
        show(isOn() ? "on" : "off", err.message || "Something went wrong. Try again.");
      }
    });
  }
  box.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-alerts-test]");
    if (!t) return;
    t.disabled = true;
    try {
      await sync(true);
      const sub = await subscription();
      await api("POST", "/api/alerts/test", { endpoint: sub.endpoint });
      show("on", "Test sent. It should show up in a few seconds.");
    } catch (err) {
      show("on", err.message);
    }
  });

  // ---------- great-day emails (worker/emailalerts.js): signed-in accounts, places from the profile ----------
  const emailBox = box.querySelector(".email-alerts");
  const emailNote = box.querySelector("#emailNote");
  const emailBtns = box.querySelectorAll("[data-email]");
  const escHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  let email = null; // the last status from the server

  const weeklyNote = box.querySelector("#weeklyNote");
  const weeklyBtns = box.querySelectorAll("[data-weekly]");

  function showEmail(message) {
    const s = email;
    // Signed out, the sidebar's account box lists the emails as locked, with a Sign up button.
    if (!s || !s.enabled || !s.signedIn) { emailBox.hidden = true; return; }
    emailBox.hidden = false;
    for (const b of emailBtns) b.setAttribute("aria-pressed", String((b.dataset.email === "on") === s.greatDay));
    for (const b of weeklyBtns) b.setAttribute("aria-pressed", String((b.dataset.weekly === "on") === s.weekly));
    emailBtns[1].disabled = !s.signedIn;
    weeklyBtns[1].disabled = !s.signedIn;
    const addr = `<strong>${escHtml(s.email || "")}</strong>`;
    // The weekly note carries the account-wide messages (sign in, confirm, errors).
    emailNote.innerHTML = !s.signedIn ? ""
      : s.greatDay ? `Emailing ${addr} around 6 PM when tomorrow scores 80+ at one of your account's saved places.`
      : `Get the same heads-up by email at ${addr}.`;
    if (message) weeklyNote.textContent = message;
    else if (!s.signedIn) weeklyNote.textContent = "Sign in at the top of this sidebar to get emails. They use your account's saved places.";
    else if ((s.greatDay || s.weekly) && !s.verified) weeklyNote.innerHTML = `Check your inbox at ${addr} and tap Confirm to start. <button type="button" class="link-btn" data-email-resend>Send it again</button>`;
    else weeklyNote.textContent = s.weekly
      ? "Sunday mornings: the week ahead at your saved places, day by day."
      : "Every Sunday morning, the week ahead at your saved places.";
    emailNote.hidden = !emailNote.innerHTML;
  }
  async function refreshEmail() {
    try {
      const res = await fetch("/api/email-alerts", { cache: "no-store" });
      if (res.ok) email = await res.json();
    } catch { /* offline: keep what's shown */ }
    showEmail();
  }
  async function setEmail(extra) {
    try {
      email = await api("PUT", "/api/email-alerts", { tz: Intl.DateTimeFormat().resolvedOptions().timeZone, ...extra });
      showEmail(email.confirmSent ? `We sent a confirmation email to ${email.email}. Tap the link in it to start.` : "");
    } catch (err) {
      showEmail(err.message);
    }
  }
  for (const b of emailBtns) {
    b.addEventListener("click", () => {
      const want = b.dataset.email === "on";
      if (email && want !== email.greatDay) setEmail({ greatDay: want });
    });
  }
  for (const b of weeklyBtns) {
    b.addEventListener("click", () => {
      const want = b.dataset.weekly === "on";
      if (email && want !== email.weekly) setEmail({ weekly: want });
    });
  }
  box.addEventListener("click", (e) => {
    if (e.target.closest("[data-email-resend]")) setEmail({ resend: true });
  });
  refreshEmail();
  addEventListener("accountchange", refreshEmail); // public/app.js signed in or out
  // Signing in or out happens in this same sidebar: check again whenever it opens.
  const drawer = document.getElementById("drawer");
  if (drawer) {
    new MutationObserver(() => { if (drawer.classList.contains("open")) refreshEmail(); })
      .observe(drawer, { attributes: true, attributeFilter: ["class"] });
  }

  if (!supported) {
    show("unsupported", ios && !navigator.standalone
      ? "On iPhone and iPad, add Fairweather to your Home Screen first (Share, then Add to Home Screen), then turn alerts on from there."
      : "This browser can't show notifications.");
    return;
  }
  show(isOn() ? "on" : "off");
  // Keep the server in step with saved places, weights and units as they change.
  const quietSync = () => sync().catch(() => {});
  setTimeout(quietSync, 1500);
  setInterval(quietSync, 20000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") quietSync(); });
})();
