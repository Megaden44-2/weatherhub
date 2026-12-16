// "Send feedback or report a bug" in the Favorites sidebar: a small dialog that posts to /api/feedback
// (worker/feedback.js). It adds the page, screen size and theme so bug reports can be reproduced.
(() => {
  const KINDS = [["bug", "Bug"], ["idea", "Idea"], ["question", "Question"], ["other", "Other"]];
  let dlg;

  function build() {
    dlg = document.createElement("dialog");
    dlg.id = "feedbackDlg";
    dlg.className = "dlg";
    dlg.setAttribute("aria-labelledby", "fbTitle");
    dlg.innerHTML = `
      <form class="dlg-body" novalidate>
        <h2 id="fbTitle">Send feedback</h2>
        <p class="summary">Found a bug, have an idea, or a question? It goes straight to the person who builds Fairweather.</p>
        <div class="fb-step">
          <div class="seg fb-kind" role="radiogroup" aria-label="What is it about?">
            ${KINDS.map(([k, label], i) => `<button type="button" role="radio" data-kind="${k}" aria-checked="${i === 0}" aria-pressed="${i === 0}">${label}</button>`).join("")}
          </div>
          <label for="fbMsg">Message</label>
          <textarea id="fbMsg" rows="5" maxlength="4000" required placeholder="What happened, or what would make Fairweather better?"></textarea>
          <label for="fbEmail">Your email, if you'd like a reply (optional)</label>
          <input id="fbEmail" type="email" autocomplete="email" maxlength="254">
          <div class="fb-hp" aria-hidden="true"><label for="fbWebsite">Leave this empty</label><input id="fbWebsite" tabindex="-1" autocomplete="off"></div>
          <p class="note fb-ctx">We'll include the page you're on and your screen size, to help track down bugs.</p>
          <p id="fbErr" class="err" role="alert"></p>
          <div class="dlg-actions">
            <button type="button" class="pill" data-close>Cancel</button>
            <button type="submit" class="pill solid" id="fbSend">Send</button>
          </div>
        </div>
        <div class="fb-done" hidden>
          <p class="fb-thanks">Thanks! Your message was sent.</p>
          <div class="dlg-actions"><button type="button" class="pill solid" data-close>Done</button></div>
        </div>
      </form>`;
    document.body.append(dlg);
    const $ = (s) => dlg.querySelector(s);
    let kind = "bug";
    for (const b of dlg.querySelectorAll("[data-kind]")) {
      b.addEventListener("click", () => {
        kind = b.dataset.kind;
        for (const o of dlg.querySelectorAll("[data-kind]")) {
          o.setAttribute("aria-checked", String(o === b));
          o.setAttribute("aria-pressed", String(o === b));
        }
      });
    }
    for (const b of dlg.querySelectorAll("[data-close]")) b.addEventListener("click", () => dlg.close());
    dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
    $("form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const message = $("#fbMsg").value.trim();
      const email = $("#fbEmail").value.trim();
      if (message.length < 3) return ($("#fbErr").textContent = "Write a few words first.");
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return ($("#fbErr").textContent = "That email doesn't look right. Fix it or leave it empty.");
      $("#fbErr").textContent = "";
      $("#fbSend").disabled = true;
      $("#fbSend").textContent = "Sending…";
      try {
        const r = await fetch("/api/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            kind, message, email,
            website: $("#fbWebsite").value,
            page: location.pathname + location.search + location.hash,
            screen: `${innerWidth}x${innerHeight}`,
            theme: document.documentElement.dataset.theme || "",
          }),
        });
        const out = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(out.error || "Couldn't send that. Try again in a minute.");
        $("#fbMsg").value = "";
        $(".fb-step").hidden = true;
        $(".fb-done").hidden = false;
        $(".fb-done [data-close]").focus();
      } catch (err) {
        $("#fbErr").textContent = err.message || "Couldn't send that. Check your connection and try again.";
      } finally {
        $("#fbSend").disabled = false;
        $("#fbSend").textContent = "Send";
      }
    });
  }

  async function open() {
    if (!dlg) build();
    const $ = (s) => dlg.querySelector(s);
    $(".fb-step").hidden = false;
    $(".fb-done").hidden = true;
    $("#fbErr").textContent = "";
    // Close the sidebar first so the dialog isn't behind it.
    if (document.querySelector("#drawer.open")) document.getElementById("drawerClose")?.click();
    dlg.showModal();
    $("#fbMsg").focus();
    if (!$("#fbEmail").value) {
      try {
        const me = await (await fetch("/api/me", { credentials: "same-origin", cache: "no-store" })).json();
        if (me.email && !$("#fbEmail").value) $("#fbEmail").value = me.email;
      } catch {}
    }
  }

  document.addEventListener("click", (e) => {
    if (e.target.closest?.(".feedback-btn")) open();
  });
  // /#feedback opens it, so a link anywhere (the footer, an email) can point here.
  if (location.hash === "#feedback") addEventListener("load", () => setTimeout(open, 300));
})();
