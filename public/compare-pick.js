// The two-place picker on /compare (worker/compare.js). Two of the big cities with guides open their own
// comparison page; anything else (a small town, a zip code) opens in the app, which compares any two zips.

import { attachSearch, resolve } from "./search.js?v=2";
import { slug } from "./visit.js";

const form = document.getElementById("pick");
const inputs = [document.getElementById("pickA"), document.getElementById("pickB")];
const cities = new Set(JSON.parse(document.getElementById("pickCities").textContent));
const picked = [null, null];

const keyOf = (p) => (p.name ? `${slug(p.name)}-${p.state.toLowerCase()}` : null);

function open(a, b) {
  const keys = [keyOf(a), keyOf(b)];
  location.href = keys.every((k) => cities.has(k)) && keys[0] !== keys[1]
    ? `/compare/${keys.sort().join("-vs-")}`
    : `/?zip=${a.zip}&vs=${b.zip}&view=year`;
}

inputs.forEach((input, i) => {
  attachSearch(input.parentElement, input, {
    onPick: (place) => {
      picked[i] = place;
      if (inputs[1 - i].value.trim()) form.requestSubmit(); // both chosen: open it
      else inputs[1 - i].focus();
    },
  });
  input.addEventListener("input", () => (picked[i] = null));
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  for (const [i, input] of inputs.entries()) {
    picked[i] ||= await resolve(input.value);
    if (!picked[i]) {
      input.setCustomValidity("No US zip code, city or town by that name.");
      input.reportValidity();
      return;
    }
  }
  if (picked[0].zip === picked[1].zip) {
    inputs[1].setCustomValidity("Pick two different places.");
    inputs[1].reportValidity();
    return;
  }
  open(...picked);
});
