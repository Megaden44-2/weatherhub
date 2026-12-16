// The Places drawer on the map page: your saved places and the Top 10, as on the home page.
// Saved places come from this browser (the home page keeps them in step with your account).
// Each row opens the place's year; the pin button shows it on the map.

import { band, cToF, kmhToMph } from "./score.js?v=6";

const $ = (id) => document.getElementById(id);
const SAVED_KEY = "savedPlaces";
const TAB_KEY = "drawerTab";
const BAND_COLORS = { Great: "#7fe3a5", Nice: "#d7ec74", Fair: "#ffcf6e", Poor: "#ff9a76" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function dayName(i) {
  let m = 0;
  while (m < 11 && i >= MONTH_DAYS[m]) i -= MONTH_DAYS[m++];
  return `${MONTHS[m]} ${i + 1}`;
}

export function loadSaved() {
  try {
    const list = JSON.parse(localStorage.getItem(SAVED_KEY) || "[]");
    return Array.isArray(list) ? list.filter((p) => p && /^\d{5}$/.test(p.zip) && Number.isFinite(p.avg)) : [];
  } catch {
    return [];
  }
}

// opts: { scorer, personal, onShow(zip) }
export function setupPlaces(opts) {
  let tab = localStorage.getItem(TAB_KEY) === "top" ? "top" : "places";
  let board = null;
  const loaded = new Map(); // zip -> climate, or null if it couldn't load
  let fetching = false;

  // Your personalized year-round average for a saved place needs its full climate.
  async function fill() {
    if (fetching) return;
    fetching = true;
    try {
      for (const p of loadSaved()) {
        if (loaded.has(p.zip)) continue;
        try {
          const res = await fetch(`/api/climate?zip=${p.zip}`);
          loaded.set(p.zip, res.ok ? await res.json() : null);
        } catch {
          loaded.set(p.zip, null);
        }
        renderSaved();
      }
    } finally {
      fetching = false;
    }
  }
  function personalAvg(c) {
    const d = c.days;
    let sum = 0;
    for (let i = 0; i < 365; i++) {
      sum += opts.scorer.score({
        feelsF: cToF(d.feels[i]), lowF: d.lo?.[i] == null ? null : cToF(d.lo[i]), dewF: cToF(d.dew[i]), wetPct: d.wet[i], cloudPct: d.cloud[i], windMph: kmhToMph(d.wind[i]),
        aqi: d.aqi?.[i] ?? null, pollen: d.pollen?.[i] ?? null,
      });
    }
    return Math.round(sum / 365);
  }
  function shown(p) {
    if (!opts.personal) return { ...p, score: p.avg };
    const c = loaded.get(p.zip);
    if (c === null) return { ...p, score: p.avg };
    return { ...p, score: c ? personalAvg(c) : null };
  }

  const row = (p, n, sub, extra = "") => {
    const name = p.city ? `${p.city}, ${p.state}` : `Zip ${p.zip}`;
    return `<li class="saved-row map-row${extra}"><span class="rank">${n + 1}</span>` +
      `<div class="saved-main"><a href="/?zip=${p.zip}" class="saved-name"><strong>${esc(name)}</strong><span>${sub}</span></a>` +
      `<span class="saved-bar" aria-hidden="true"><span style="width:${p.score ?? 0}%;background:${BAND_COLORS[band(p.score ?? 0)]}"></span></span></div>` +
      `<span class="saved-score" aria-label="Average score ${p.score ?? "loading"}">${p.score ?? "…"}</span>` +
      (opts.onShow ? `<button type="button" class="remove" data-show="${p.zip}" aria-label="Show ${esc(name)} on the map" title="Show on the map">` +
      `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-6-5.4-6-10.5a6 6 0 0 1 12 0C18 15.6 12 21 12 21z"/><circle cx="12" cy="10.5" r="2.2"/></svg></button>` : "") + `</li>`;
  };

  function renderSaved() {
    const list = loadSaved().map(shown).sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || b.peak - a.peak);
    if (opts.personal && list.some((p) => p.score == null)) fill();
    $("placesCount").hidden = list.length === 0;
    $("placesCount").textContent = list.length;
    $("savedEmpty").hidden = list.length > 0;
    $("savedHint").hidden = list.length === 0;
    $("savedHint").textContent = `Ranked by ${opts.personal ? "your personalized" : "the"} year-round average score.${opts.onShow ? " Starred on the map." : " Tap a place to open it."}`;
    $("savedList").innerHTML = list.map((p, n) => row(p, n, `${p.zip} · best ${dayName(p.bestStart)} to ${dayName(p.bestEnd)}`)).join("");
  }

  function boardScore(p) {
    if (!opts.personal) return p.avg;
    const [feels, dew, wet, cloud, wind] = p.inputs;
    const [aqi, pollen] = p.extras || [];
    let sum = 0;
    for (let k = 0; k < 52; k++) {
      sum += opts.scorer.score({ feelsF: feels[k], dewF: dew[k], wetPct: wet[k], cloudPct: cloud[k], windMph: wind[k],
        aqi: aqi?.[k] ?? null, pollen: pollen?.[k] ?? null });
    }
    return Math.round(sum / 52);
  }
  async function loadBoard() {
    if (board) return renderTop();
    board = "loading";
    renderTop();
    try {
      const res = await fetch("/api/leaderboard");
      board = res.ok ? await res.json() : { error: true };
    } catch {
      board = { error: true };
    }
    renderTop();
  }
  function renderTop() {
    if (board === "loading" || !board) {
      $("topHint").textContent = "Loading the leaderboard…";
      $("topList").innerHTML = "";
      return;
    }
    if (board.error) {
      $("topHint").textContent = "Couldn't load the leaderboard. Try again in a minute.";
      board = null;
      return;
    }
    const ranked = board.places.map((p) => ({ ...p, score: boardScore(p) })).sort((a, b) => b.score - a.score || b.peak - a.peak);
    $("topHint").textContent = board.total
      ? `The nicest of ${board.total} places, ranked by ${opts.personal ? "your personalized" : "the"} year-round average score.`
      : "The leaderboard is just getting started.";
    $("topList").innerHTML = ranked.slice(0, 10)
      .map((p, n) => row(p, n, `${p.zip}${p.great != null ? ` · ${p.great} great days a year` : ""}`, " top-row")).join("");
  }

  function setTab(next) {
    tab = next;
    localStorage.setItem(TAB_KEY, tab);
    $("tabPlaces").setAttribute("aria-selected", String(tab === "places"));
    $("tabTop").setAttribute("aria-selected", String(tab === "top"));
    $("panelPlaces").hidden = tab !== "places";
    $("panelTop").hidden = tab !== "top";
    if (tab === "top") loadBoard();
  }
  function setDrawer(open) {
    const drawer = $("drawer");
    if (open) setTab(tab);
    drawer.classList.toggle("open", open);
    drawer.setAttribute("aria-hidden", String(!open));
    drawer.inert = !open;
    $("scrim").hidden = !open;
    $("placesBtn").setAttribute("aria-expanded", String(open));
    if (open) $("drawerClose").focus();
    else if (drawer.contains(document.activeElement)) $("placesBtn").focus();
  }

  $("placesBtn").addEventListener("click", () => setDrawer(!$("drawer").classList.contains("open")));
  $("tabPlaces").addEventListener("click", () => setTab("places"));
  $("tabTop").addEventListener("click", () => setTab("top"));
  $("drawerClose").addEventListener("click", () => setDrawer(false));
  $("scrim").addEventListener("click", () => setDrawer(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("drawer").classList.contains("open")) setDrawer(false);
  });
  for (const list of ["savedList", "topList"]) {
    $(list).addEventListener("click", (e) => {
      const show = e.target.closest("[data-show]");
      if (!show) return;
      if (innerWidth < 1100) setDrawer(false);
      opts.onShow(show.dataset.show);
    });
  }
  // Your account, as on the home page: signing in and managing it happen there.
  fetch("/api/me", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((me) => {
      if (!me || !("email" in me)) return;
      const signedIn = Boolean(me.email);
      $("accountText").textContent = signedIn
        ? `Signed in as ${me.email}. Your places and score settings save to your account.`
        : "Sign in to keep your places and score settings on every device.";
      $("accountBtn").textContent = signedIn ? "Account" : "Sign in";
      $("accountBtn").href = signedIn ? "/#account" : "/#signin";
      $("signupBtn").hidden = signedIn;
      $("account").hidden = false;
    })
    .catch(() => {});
  $("prefsSummary").textContent = opts.personal ? "Your score is personalized · Edit" : "Personalize your score";
  renderSaved();
  // Another tab (the home page) saving or removing a place updates this list and the stars.
  window.addEventListener("storage", (e) => {
    if (e.key === SAVED_KEY) {
      renderSaved();
      opts.onSavedChange?.();
    }
  });
  return { renderSaved };
}
