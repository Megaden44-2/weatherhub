// "Embed this": options, a live preview and the paste code for the blog widget (worker/embed.js).
// Used as a dialog on city guides and the zip page (openEmbed), and inline on /embed (mountEmbed).
import { EMBED_SIZES, embedSnippet, embedSrc } from "./embed-snippet.js?v=1";

const OPTIONS = [
  ["size", "Size", [["full", "Full"], ["compact", "Compact"]]],
  ["units", "Units", [["f", "°F"], ["c", "°C"]]],
  ["theme", "Theme", [["light", "Light"], ["dark", "Dark"]]],
];

let uid = 0;

// Fills `root` with the embed panel for `place` ({ city, state } or { zip, city, state, guide }).
// Returns { setPlace(place) } so /embed can switch places.
export function mountEmbed(root, place) {
  const id = `emb${++uid}`;
  const opts = { size: "full", units: localStorage.getItem("units") === "metric" ? "c" : "f", theme: "light" };
  root.classList.add("embed-panel");
  root.innerHTML = `
    <div class="embed-opts">
      ${OPTIONS.map(([key, label, values]) => `<div class="embed-opt"><span id="${id}${key}">${label}</span>
        <div class="seg" role="group" aria-labelledby="${id}${key}">${values.map(([v, text]) =>
          `<button type="button" data-${key}="${v}" aria-pressed="${opts[key] === v}">${text}</button>`).join("")}</div></div>`).join("")}
    </div>
    <div class="embed-preview"><iframe title="Widget preview"></iframe></div>
    <div class="embed-actions">
      <label for="${id}code">Paste this into your page's HTML</label>
      <button type="button" class="pill solid embed-copy">Copy code</button>
    </div>
    <textarea id="${id}code" class="embed-code" readonly rows="5" spellcheck="false"></textarea>
    <p class="note embed-note">Free for any site. Please keep the link under the widget.</p>`;
  const frame = root.querySelector("iframe");
  const code = root.querySelector("textarea");
  const copy = root.querySelector(".embed-copy");

  function render() {
    const { width, height } = EMBED_SIZES[opts.size];
    const src = embedSrc(location.origin, place, opts);
    if (frame.getAttribute("src") !== src) frame.src = src;
    frame.width = width;
    frame.height = height;
    frame.title = `${place.city ? `${place.city}, ${place.state}` : place.zip} widget preview`;
    code.value = embedSnippet(location.origin, place, opts);
    for (const [key] of OPTIONS) {
      for (const b of root.querySelectorAll(`[data-${key}]`)) b.setAttribute("aria-pressed", String(b.dataset[key] === opts[key]));
    }
  }

  root.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    for (const [key] of OPTIONS) {
      if (b.dataset[key]) {
        opts[key] = b.dataset[key];
        render();
      }
    }
  });
  code.addEventListener("focus", () => code.select());
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(code.value);
    } catch {
      code.select();
      document.execCommand("copy");
    }
    copy.textContent = "Copied!";
    setTimeout(() => { copy.textContent = "Copy code"; }, 1800);
  });
  render();
  return { setPlace(p) { place = p; render(); } };
}

let dlg, panel;

export function openEmbed(place) {
  if (!dlg) {
    dlg = document.createElement("dialog");
    dlg.className = "dlg embed-dlg";
    dlg.setAttribute("aria-labelledby", "embedTitle");
    dlg.innerHTML = `<div class="dlg-body">
      <div class="embed-head"><h2 id="embedTitle"></h2>
        <button type="button" class="remove" data-close aria-label="Close"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
      <p class="summary">Add this climate card to your blog or website. It's free and updates on its own.</p>
      <div class="embed-mount"></div>
    </div>`;
    document.body.append(dlg);
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg || e.target.closest("[data-close]")) dlg.close();
    });
  }
  dlg.querySelector("#embedTitle").textContent = `Embed ${place.city ? `${place.city}, ${place.state}` : place.zip}`;
  if (panel) panel.setPlace(place);
  else panel = mountEmbed(dlg.querySelector(".embed-mount"), place);
  dlg.showModal();
}

// Any [data-embed] button opens the dialog for its data-city / data-state / data-zip / data-guide.
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-embed]");
  if (!b) return;
  const { city, state, zip, guide } = b.dataset;
  openEmbed(zip ? { zip, city, state, guide } : { city, state });
});
