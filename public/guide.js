// City guide pages: the same Favorites sidebar as the home page and the map (Home, saved places, account).
import { isDefaultPrefs, makeScorer } from "./score.js?v=6";
import { setupPlaces } from "./map-places.js?v=5";
import { attachSearch } from "./search.js?v=2";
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
if (form) attachSearch(form, form.querySelector("input"), { onPick: ({ zip }) => { location.href = `/?zip=${zip}`; } });
