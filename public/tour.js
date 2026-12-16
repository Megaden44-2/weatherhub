// First-visit tour. Highlights one part of the page at a time with a small Next / Back / Skip bubble.
// It runs by itself once per tour (remembered in localStorage), and the header's "?" button replays it.
// Home has two tours: "intro" on the welcome screen, and "results" the first time a place's year shows.
// The map page has its own. Steps whose part of the page is hidden (say, on a phone) are skipped.
(() => {
  const $ = (s) => document.querySelector(s);
  const isMap = document.body.classList.contains("map-page");
  const phone = () => matchMedia("(max-width: 760px)").matches;
  const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const seen = (k) => { try { return localStorage.getItem("tour:" + k) === "done"; } catch { return true; } };
  const markSeen = (k) => { try { localStorage.setItem("tour:" + k, "done"); } catch {} };

  const welcome = {
    title: "Welcome to Fairweather",
    text: "See what the weather is like all year anywhere in the US, and when it's nicest. Here's a quick look around.",
  };
  const searchStep = {
    target: "#search",
    title: "Look up any place",
    text: "Type a zip code or a city, like Denver or Portland, ME, to see its whole year. Or tap the target button to use where you are.",
  };
  const MAP_STEP = { target: ".site-nav a[href='/map']", title: "Explore the map", text: "Compare the whole country at once: temperature, rain, snow, sunshine and the nice weather score, month by month." };
  const RANKINGS_STEP = { target: ".site-nav a[href='/weather']", title: "City guides and rankings", text: "Month-by-month guides for big US cities, and rankings like the most great days, sunniest and least humid." };
  const TOURS = {
    intro: [
      welcome,
      searchStep,
      MAP_STEP,
      RANKINGS_STEP,
      { target: "#placesBtn", title: "Favorites and settings", text: "Your Home and the places you save live here. Switch °F and °C, light and dark, or send us feedback here too." },
      { title: "Try it now", text: "Search for a place you know. We'll point out a few more things once its year shows up.", then: () => $("#zip")?.focus() },
    ],
    results: [
      { target: "#heroScore", title: "The nice weather score", text: "One number from 0 to 100 for how pleasant the weather is all year. It weighs the daytime high, the overnight low, rain, humidity, clouds and wind." },
      { target: "#scoreChart", title: "Every day of the year", text: "Point at the chart, or tap it, to see the score for any day. Green is great, orange is poor.", wide: true },
      { target: "[data-open-prefs]", title: "Make it yours", text: "Like it hot, or hate humidity? Personalize the score, and add air quality and pollen if they matter to you." },
      { target: "#visitCard", title: "Tap a tile for more", text: "Each tile shows the key number. Tap it to open the full chart, and tap the arrow to close it.", only: "phone" },
      { target: ".view-toggle", title: "Typical year or Live", text: "Typical year shows the averages. Live shows the weather right now and the next 7 days next to what's normal." },
      { target: "#saveBtn", title: "Save, Home and compare", text: "Save a place to rank it in Favorites, make it Home so Fairweather opens on it, or Compare it side by side with somewhere else.", pad: 6, also: "#vsBtn" },
      MAP_STEP,
      RANKINGS_STEP,
      { target: "#placesBtn", title: "Favorites", text: "Your Home, saved places and settings live here. Sign in to keep them on every device." },
    ],
    map: [
      { title: "The US weather map", text: "See what the weather is like across the whole country, any month of the year. Here's how it works." },
      { target: "#layers", title: "Pick what to show", text: "Temperature, rain, snow, humidity, sunshine, air quality, or the nice weather score." },
      { target: ".months", title: "Pick a month", text: "Tap a month, or press play to watch the year go by." },
      { target: ".map-view", title: "Typical or Live", text: "Live shows the weather right now in about 150 big cities." },
      { target: "#map", title: "Tap anywhere", text: "Tap or click a spot on the map to see that place's numbers and open its full year.", spot: "center" },
      { target: "#search .locate-btn", title: "Where are you?", text: "Tap the target button to jump to your own spot on the map." },
      { target: "#detailBtn", title: "Back to the details", text: "Detailed view takes you back to the full year for the place you were looking at." },
    ],
  };

  let ui = null; // { root, ring, box, steps, i, key, last }

  function visible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
  }
  function usable(step) {
    if (step.only === "phone" && !phone()) return false;
    if (step.only === "wide" && phone()) return false;
    if (step.wide && phone()) return false;
    return !step.target || visible($(step.target));
  }

  function build() {
    const root = document.createElement("div");
    root.className = "tour";
    root.innerHTML =
      `<div class="tour-ring" aria-hidden="true"></div>` +
      `<div class="tour-box" role="dialog" aria-modal="true" aria-labelledby="tourTitle" aria-describedby="tourText" tabindex="-1">` +
      `<p class="tour-step"></p><h2 id="tourTitle"></h2><p id="tourText"></p>` +
      `<div class="tour-actions"><button type="button" class="tour-skip">Skip</button>` +
      `<span class="tour-dots" aria-hidden="true"></span>` +
      `<button type="button" class="tour-back pill">Back</button><button type="button" class="tour-next pill solid">Next</button></div></div>`;
    document.body.append(root);
    root.querySelector(".tour-skip").addEventListener("click", () => end());
    root.querySelector(".tour-back").addEventListener("click", () => go(-1));
    root.querySelector(".tour-next").addEventListener("click", () => go(1));
    // Clicking the dimmed page outside the bubble does nothing, so a stray tap doesn't end the tour.
    root.addEventListener("click", (e) => { if (e.target === root) e.stopPropagation(); });
    return { root, ring: root.querySelector(".tour-ring"), box: root.querySelector(".tour-box") };
  }

  function start(key) {
    const steps = TOURS[key].filter(usable);
    if (!steps.length) return;
    // On a first visit straight to a place's page, the results tour starts with the welcome and the search box.
    if (key === "results" && !seen("intro")) steps.unshift(welcome, searchStep);
    end(true);
    ui = { ...build(), steps, i: 0, key, last: document.activeElement };
    markSeen(key);
    if (key === "results") markSeen("intro");
    document.addEventListener("keydown", onKey, true);
    addEventListener("resize", place);
    addEventListener("scroll", place, { passive: true });
    show();
  }

  function end(quiet) {
    if (!ui) return;
    document.removeEventListener("keydown", onKey, true);
    removeEventListener("resize", place);
    removeEventListener("scroll", place);
    ui.root.remove();
    if (!quiet) ui.last?.focus?.({ preventScroll: true });
    ui = null;
  }

  function go(d) {
    if (!ui) return;
    const n = ui.i + d;
    if (n < 0) return;
    if (n >= ui.steps.length) {
      const then = ui.steps[ui.i].then;
      end(!!then);
      return then?.();
    }
    ui.i = n;
    show();
  }

  function onKey(e) {
    if (!ui) return;
    if (e.key === "Escape") { e.preventDefault(); end(); }
    else if (e.key === "ArrowRight") { e.preventDefault(); go(1); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); go(-1); }
    else if (e.key === "Tab") {
      // Keep keyboard focus inside the bubble while the tour is open.
      const f = [...ui.box.querySelectorAll("button:not([hidden])")];
      const at = f.indexOf(document.activeElement);
      e.preventDefault();
      f[(at + (e.shiftKey ? -1 : 1) + f.length) % f.length]?.focus();
    }
  }

  function show() {
    const s = ui.steps[ui.i];
    const { box } = ui;
    const count = ui.steps.length;
    box.querySelector(".tour-step").textContent = `${ui.i + 1} of ${count}`;
    box.querySelector("h2").textContent = s.title;
    box.querySelector("#tourText").textContent = s.text;
    box.querySelector(".tour-dots").innerHTML = ui.steps.map((_, j) => `<i${j === ui.i ? ' class="on"' : ""}></i>`).join("");
    box.querySelector(".tour-back").hidden = ui.i === 0;
    const last = ui.i === count - 1;
    box.querySelector(".tour-next").textContent = last ? "Done" : "Next";
    box.querySelector(".tour-skip").hidden = last;
    const el = s.target && $(s.target);
    if (el && !s.spot) {
      const r = el.getBoundingClientRect();
      // Bring the part into view, leaving room for the bubble.
      if (r.top < 70 || r.bottom > innerHeight - 200) {
        el.scrollIntoView({ block: r.height > innerHeight * 0.5 ? "start" : "center", behavior: reduced() ? "auto" : "smooth" });
      }
    }
    place();
    // Let the smooth scroll settle, then place the ring and bubble again.
    setTimeout(place, reduced() ? 0 : 420);
    box.focus({ preventScroll: true });
    box.querySelector(".tour-next").focus({ preventScroll: true });
  }

  // The ring is a rounded box around the highlighted part whose huge shadow dims the rest of the page.
  // The bubble sits below the part if there's room, else above, else docked to the bottom of the screen.
  function place() {
    if (!ui) return;
    const s = ui.steps[ui.i];
    const { ring, box, root } = ui;
    const el = s.target && $(s.target);
    const gap = 12;
    const vw = document.documentElement.clientWidth;
    let r = null;
    if (el && s.spot === "center") {
      const m = el.getBoundingClientRect();
      const d = Math.min(120, m.width / 3);
      r = { left: m.left + m.width / 2 - d / 2, top: m.top + m.height / 2 - d / 2, width: d, height: d, round: true };
    } else if (el) {
      const m = el.getBoundingClientRect();
      const pad = s.pad ?? 8;
      let { left, top, right, bottom } = m;
      const also = s.also && $(s.also);
      if (also && visible(also)) {
        const a = also.getBoundingClientRect();
        left = Math.min(left, a.left); top = Math.min(top, a.top); right = Math.max(right, a.right); bottom = Math.max(bottom, a.bottom);
      }
      left = Math.max(4, left - pad); top -= pad; right = Math.min(vw - 4, right + pad); bottom += pad;
      r = { left, top, width: right - left, height: bottom - top };
    }
    root.classList.toggle("tour-center", !r);
    ring.hidden = !r;
    box.style.left = box.style.top = "";
    box.classList.remove("docked");
    if (!r) return;
    Object.assign(ring.style, {
      left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`,
      borderRadius: r.round ? "50%" : "16px",
    });
    const bw = box.offsetWidth;
    const bh = box.offsetHeight;
    let top;
    if (r.top + r.height + gap + bh <= innerHeight - 8) top = r.top + r.height + gap;
    else if (r.top - gap - bh >= 8) top = r.top - gap - bh;
    else { box.classList.add("docked"); return; }
    const left = Math.min(Math.max(12, r.left + r.width / 2 - bw / 2), vw - bw - 12);
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
  }

  // Wait until nothing else (the Places drawer, a dialog, the account screen) is in the way.
  function whenFree(fn, tries = 20) {
    const busy = $("#drawer.open") || $("dialog[open]");
    if (!busy) return fn();
    if (tries > 0) setTimeout(() => whenFree(fn, tries - 1), 500);
  }

  // "Show me around" in the Favorites sidebar closes it and replays the tour for what's on screen.
  function current() {
    if (isMap) return "map";
    return $("#results") && !$("#results").hidden ? "results" : "intro";
  }
  document.addEventListener("click", (e) => {
    if (!e.target.closest?.(".tour-btn")) return;
    if ($("#drawer.open")) $("#drawerClose")?.click();
    setTimeout(() => start(current()), 300);
  });

  const auto = (key, delay) => {
    if (seen(key) || ui) return;
    setTimeout(() => whenFree(() => { if (!seen(key) && !ui) start(key); }), delay);
  };

  if (isMap) {
    // Start once the map has loaded (the "Loading the map…" note hides).
    const loading = $("#loading");
    const ready = () => !loading || loading.hidden || getComputedStyle(loading).display === "none";
    const wait = (n = 40) => (ready() ? auto("map", 400) : n > 0 && setTimeout(() => wait(n - 1), 300));
    wait();
    return;
  }
  const results = $("#results");
  const welcomeEl = $("#welcome");
  if (!results || !welcomeEl) return;
  const check = () => {
    if (!results.hidden) {
      if (ui?.key === "intro") end(true);
      auto("results", 700);
    } else if (!welcomeEl.hidden && !location.search.includes("zip=") && !location.hash) auto("intro", 700);
  };
  new MutationObserver(check).observe(results, { attributes: true, attributeFilter: ["hidden"] });
  new MutationObserver(check).observe(welcomeEl, { attributes: true, attributeFilter: ["hidden"] });
  if (document.readyState === "complete") check();
  else addEventListener("load", check);
})();
