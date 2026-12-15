// Search box shared by every page: takes a 5-digit zip code or a city name, with suggestions as you type.
// City names come from public/data/places/<2 letters>.json (built by scripts/build-places.py), rows
// [name, state, zip, population, key] biggest first, loaded only when someone types those letters.

const STATES = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut",
  DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland",
  MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana",
  NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
  RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah",
  VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", PR: "Puerto Rico",
};
const MAX_SUGGESTIONS = 8;

// Same rule as key() in scripts/build-places.py: "Coeur d'Alene" -> "coeur dalene".
export function normalize(text) {
  return text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/['.]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

const STATE_NAMES = Object.fromEntries(Object.entries(STATES).map(([code, name]) => [normalize(name), code]));

const shards = new Map();
function shard(prefix) {
  if (!shards.has(prefix)) {
    shards.set(prefix, fetch(`/data/places/${prefix}.json`).then((r) => (r.ok ? r.json() : [])).catch(() => {
      shards.delete(prefix); // try again next time
      return [];
    }));
  }
  return shards.get(prefix);
}

// Ways to read the text: "portland", or "portland" in Maine for "Portland, ME" / "portland me" /
// "portland maine". A trailing state only counts when a name is left in front of it.
function readings(text) {
  const out = [];
  const comma = text.lastIndexOf(",");
  if (comma > 0) {
    const name = normalize(text.slice(0, comma));
    const st = stateOf(normalize(text.slice(comma + 1)));
    if (name && st) out.push({ name, state: st, strict: true });
    else if (name && !normalize(text.slice(comma + 1))) out.push({ name });
    else if (name) out.push({ name, statePrefix: normalize(text.slice(comma + 1)) });
  }
  const all = normalize(text);
  const words = all.split(" ");
  for (let n = Math.min(3, words.length - 1); n >= 1; n--) {
    const st = stateOf(words.slice(-n).join(" "));
    if (st) out.push({ name: words.slice(0, -n).join(" "), state: st });
  }
  out.push({ name: all });
  return out.filter((r) => r.name.replace(/ /g, "").length >= 2);
}

function stateOf(text) {
  if (!text) return null;
  const up = text.toUpperCase();
  if (up.length === 2 && STATES[up]) return up;
  return STATE_NAMES[text] || null;
}

// Places matching the text, exact names first, then names that start with it, biggest first within each.
export async function findPlaces(text, limit = MAX_SUGGESTIONS) {
  const found = [];
  const seen = new Set();
  for (const r of readings(text)) {
    const rows = await shard(r.name.replace(/ /g, "").slice(0, 2));
    const hits = rows.filter((row) => (row[4] === r.name || row[4].startsWith(r.name)) &&
      (!r.state || row[1] === r.state) &&
      (!r.statePrefix || row[1].toLowerCase().startsWith(r.statePrefix) || normalize(STATES[row[1]] || "").startsWith(r.statePrefix)));
    hits.sort((a, b) => (b[4] === r.name) - (a[4] === r.name) || b[3] - a[3]);
    for (const [name, state, zip] of hits) {
      const id = `${name}|${state}`;
      if (seen.has(id)) continue;
      seen.add(id);
      found.push({ name, state, zip, label: `${name}, ${state}` });
    }
    // A reading with a state that matched is what was meant; don't pad it with other states.
    if (r.state && found.length) break;
  }
  return found.slice(0, limit);
}

// What pressing Enter on this text opens: a zip, or the best matching place. null when nothing matches.
export async function resolve(text) {
  const t = text.trim();
  if (/^\d{5}$/.test(t)) return { zip: t, label: t };
  if (/^\d+$/.test(t)) return null;
  return (await findPlaces(t, 1))[0] || null;
}

let uid = 0;

// Wires a form's text input up as a zip-or-city combobox. onPick({ zip, label }) runs for a chosen
// suggestion or a submitted search. When nothing matches, the browser's own form bubble says so.
export function attachSearch(form, input, { onPick }) {
  const id = `suggest-${++uid}`;
  const list = document.createElement("ul");
  list.id = id;
  list.className = "suggest";
  list.setAttribute("role", "listbox");
  list.hidden = true;
  form.classList.add("has-suggest");
  form.append(list);
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", id);
  input.setAttribute("aria-expanded", "false");
  input.autocomplete = "off";
  input.spellcheck = false;
  // Clicking into the box selects what's there (usually the current zip), so typing replaces it.
  // The mouseup right after focusing would clear that selection, so skip it once.
  let justFocused = false;
  input.addEventListener("focus", () => {
    input.select();
    justFocused = true;
  });
  input.addEventListener("mouseup", (e) => {
    if (justFocused) e.preventDefault();
    justFocused = false;
  });

  let items = [];
  let active = -1;
  let seq = 0;

  const close = () => {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    active = -1;
  };
  const highlight = (i) => {
    active = i;
    [...list.children].forEach((li, j) => li.setAttribute("aria-selected", String(j === i)));
    if (i >= 0) input.setAttribute("aria-activedescendant", `${id}-${i}`);
    else input.removeAttribute("aria-activedescendant");
  };
  const pick = (place) => {
    close();
    input.value = place.label;
    onPick(place);
  };

  input.addEventListener("input", async () => {
    input.setCustomValidity("");
    const text = input.value.trim();
    const mine = ++seq;
    if (/^\d*$/.test(text) || normalize(text).replace(/ /g, "").length < 2) return close();
    const found = await findPlaces(text);
    if (mine !== seq) return; // a newer keystroke won
    items = found;
    list.replaceChildren(...found.map((p, i) => {
      const li = document.createElement("li");
      li.id = `${id}-${i}`;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", "false");
      const name = document.createElement("span");
      name.textContent = p.name;
      const where = document.createElement("span");
      where.className = "suggest-st";
      where.textContent = `${STATES[p.state] || p.state} · ${p.zip}`;
      li.append(name, where);
      // mousedown, so the input keeps focus and the blur below doesn't close the list first
      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
        pick(p);
      });
      return li;
    }));
    if (!found.length) {
      const li = document.createElement("li");
      li.className = "suggest-none";
      li.textContent = "No US city or town by that name";
      list.append(li);
    }
    // Line the list up under the input, wherever it sits in its form.
    list.style.left = `${input.offsetLeft}px`;
    list.style.top = `${input.offsetTop + input.offsetHeight + 6}px`;
    list.style.minWidth = `${input.offsetWidth}px`;
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
    highlight(-1);
  });

  input.addEventListener("keydown", (e) => {
    if (list.hidden || !items.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = items.length;
      highlight(e.key === "ArrowDown" ? (active + 1) % n : (active - 1 + n) % n);
    } else if (e.key === "Escape") {
      close();
    }
  });
  input.addEventListener("blur", () => {
    justFocused = false;
    close();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!list.hidden && active >= 0 && items[active]) return pick(items[active]);
    const text = input.value.trim();
    if (!text) return;
    seq++; // drop suggestions still loading
    const place = await resolve(text);
    if (place) pick(place);
    else {
      close();
      input.setCustomValidity(/^\d+$/.test(text)
        ? "Enter a 5-digit US zip code."
        : `No US city or town called "${text}". Try a zip code, or a name like "Portland, ME".`);
      input.reportValidity();
    }
  });
}
