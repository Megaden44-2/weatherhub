// "Go ad-free" in the Favorites sidebar (#adfree), on every page. Asks GET /api/billing what to show:
// nothing while ad-free subscriptions aren't set up, the monthly and yearly prices to subscribe with
// Stripe Checkout, or "Ad-free" with a link to Stripe's page for managing the subscription.
(() => {
  const box = document.getElementById("adfree");
  if (!box) return;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (p) => new Intl.NumberFormat(undefined, { style: "currency", currency: (p.currency || "usd").toUpperCase(), minimumFractionDigits: p.amount % 100 ? 2 : 0 }).format(p.amount / 100);
  const per = { month: "month", year: "year", week: "week", day: "day" };
  const back = () => location.pathname + location.search.replace(/([?&])(adfree|cs)=[^&]*&?/g, "$1").replace(/([?&])(adfree|cs)=[^&]*&?/g, "$1").replace(/[?&]$/, "") + location.hash;
  // Back from Stripe Checkout: ?adfree=thanks&cs=<Checkout Session>. Confirmed with Stripe once.
  let checkout = new URLSearchParams(location.search).get("cs");
  let info = null;

  async function post(path, body) {
    const r = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.url) throw new Error(data.error || "That didn't work. Please try again.");
    return data.url;
  }

  function render(note = "") {
    if (!info?.available) {
      // Only the site owner's account is told what's missing from the setup.
      if (info?.setup?.length) {
        box.innerHTML = `<p><strong>Ad-free setup (only you see this):</strong></p><ul>${info.setup.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`;
        box.hidden = false;
      } else box.hidden = true;
      return;
    }
    const thanks = new URLSearchParams(location.search).get("adfree") === "thanks";
    const test = info.test ? `<p class="note">Test mode: use card 4242 4242 4242 4242, any future date and any CVC.</p>` : "";
    if (info.adFree) {
      const day = info.renews ? new Date(info.renews).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" }) : "";
      const renews = day ? ` ${info.ending ? "Ends" : "Renews"} ${day}.` : "";
      box.innerHTML = `<p><strong>Ad-free.</strong> Thanks for supporting Fairweather!${info.status === "past_due" ? " Your last payment didn't go through. Update your card to stay ad-free." : esc(renews)}</p>
        <div class="account-actions"><button type="button" class="pill" data-portal>Manage subscription</button></div>${test}`;
    } else {
      const plans = info.plans.map((p) => `<button type="button" class="pill${p.plan === "yearly" ? " solid" : ""}" data-plan="${esc(p.plan)}">${esc(money(p))} / ${esc(per[p.interval] || p.interval || p.plan)}</button>`).join("");
      const lede = thanks
        ? "Thanks! Your payment is going through. This updates in a moment."
        : info.signedIn
          ? "Remove all ads on every device you sign in on. Cancel any time."
          : "Remove all ads on every device. Create a free account or sign in first, then pick a plan.";
      box.innerHTML = `<p><strong>Go ad-free.</strong> ${esc(lede)}</p>
        <div class="account-actions">${info.signedIn ? plans : `<button type="button" class="pill solid" data-signup>Create account</button>`}</div>
        ${info.manage ? `<p class="note"><button type="button" class="link" data-portal>Manage past subscription</button></p>` : ""}${test}`;
    }
    // Only the site owner's account gets this: Stripe's last webhook was refused.
    if (info.webhookError) box.insertAdjacentHTML("beforeend", `<p class="err"><strong>Setup (only you see this):</strong> ${esc(info.webhookError)}</p>`);
    if (note) box.insertAdjacentHTML("beforeend", `<p class="err" role="alert">${esc(note)}</p>`);
    box.hidden = false;
  }

  let loading = false;
  async function load() {
    if (loading) return;
    loading = true;
    if (checkout) {
      const session = checkout;
      checkout = null;
      await fetch("/api/billing/confirm", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session }) }).catch(() => {});
    }
    try {
      const r = await fetch("/api/billing", { credentials: "same-origin" });
      info = r.ok ? await r.json() : null;
    } catch {
      info = null;
    }
    loading = false;
    render();
    // Just back from Checkout: the webhook can take a few seconds, so check again until it lands.
    if (info?.available && !info.adFree && new URLSearchParams(location.search).get("adfree") === "thanks" && (load.tries = (load.tries || 0) + 1) < 8) {
      setTimeout(load, 2500);
    }
  }

  box.addEventListener("click", async (e) => {
    const t = e.target.closest("button");
    if (!t) return;
    if (t.dataset.signup !== undefined) {
      const btn = document.getElementById("signupBtn");
      if (btn && btn.tagName === "BUTTON") btn.click();
      else location.href = "/#signup";
      return;
    }
    const plan = t.dataset.plan;
    if (!plan && t.dataset.portal === undefined) return;
    box.querySelectorAll("button").forEach((b) => { b.disabled = true; });
    try {
      location.href = plan ? await post("/api/billing/checkout", { plan, back: back() }) : await post("/api/billing/portal", { back: back() });
    } catch (err) {
      render(err.message);
    }
  });

  // The home page's account dialog says when someone signs in or out.
  addEventListener("accountchange", load);
  load();
})();
