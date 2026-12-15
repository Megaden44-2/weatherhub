// City guide pages: the same Places sidebar as the home page and the map (saved places, Top 10, account).
import { isDefaultPrefs, makeScorer } from "./score.js";
import { setupPlaces } from "./map-places.js?v=2";

const prefs = (() => {
  try {
    const p = JSON.parse(localStorage.getItem("prefs") || "null");
    return p && typeof p === "object" && !isDefaultPrefs(p) ? p : null;
  } catch {
    return null;
  }
})();
setupPlaces({ scorer: makeScorer(prefs), personal: Boolean(prefs) });
