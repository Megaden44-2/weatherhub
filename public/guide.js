// City guide pages: the same Favorites sidebar as the home page and the map (Home, saved places, account).
import "./shell.js?v=2"; // the shared header buttons and Favorites sidebar: first, before anything looks for them
import { isDefaultPrefs, makeScorer } from "./score.js?v=6";
import { setupPlaces } from "./map-places.js?v=7";
import { attachSearch } from "./search.js?v=2";
import { addLocateButton, locateZip } from "./locate.js?v=2";
import "./embed-ui.js?v=1"; // "Embed on your site" button on city guides

const prefs = (() => {
  try {
    const p = JSON.parse(localStorage.getItem("prefs") || "null");
    return p && typeof p === "object" && !isDefaultPrefs(p) ? p : null;
  } catch {
    return null;
  }
})();
setupPlaces({ scorer: makeScorer(prefs), personal: Boolean(prefs) });

const form = document.querySelector(".top .search");
if (form) {
  attachSearch(form, form.querySelector("input"), { onPick: ({ zip }) => { location.href = `/?zip=${zip}`; } });
  // "Use my location", as on the home page and the map: opens your nearest zip's year.
  addLocateButton(form, async () => {
    try {
      location.href = `/?zip=${(await locateZip()).zip}`;
    } catch (err) {
      alertNote(err.message);
    }
  });
}
// A short note under the header (guide pages have no status line of their own).
function alertNote(text) {
  let note = document.getElementById("locNote");
  if (!note) {
    note = document.createElement("p");
    note.id = "locNote";
    note.className = "loc-hint";
    note.setAttribute("role", "status");
    document.querySelector("header.top")?.after(note);
  }
  note.textContent = text;
}

// Units: guide pages are written in °F, but the setting here is the same one the home page and map use.
const unitBtns = document.querySelectorAll("#drawer .units button");
const showUnits = () => unitBtns.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.units === (localStorage.getItem("units") === "metric" ? "metric" : "us"))));
unitBtns.forEach((b) => b.addEventListener("click", () => {
  localStorage.setItem("units", b.dataset.units);
  showUnits();
}));
showUnits();
