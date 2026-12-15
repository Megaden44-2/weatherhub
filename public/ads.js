// Google AdSense ads, placed only when the server says ads are on (worker/ads.js, GET /api/ads).
// While ads are off, the .ad-slot spots stay hidden and nothing is loaded from Google.
// With an ad unit ID, each .ad-slot spot gets a responsive display ad; without one, AdSense Auto ads
// choose the places. Google's own consent message (set up in AdSense) handles EEA/UK/Swiss visitors.
(async () => {
  let cfg;
  try {
    const res = await fetch("/api/ads", { credentials: "same-origin" });
    cfg = res.ok ? await res.json() : null;
  } catch {
    return;
  }
  if (!cfg?.on || !/^ca-pub-\d+$/.test(cfg.client || "")) return;

  const s = document.createElement("script");
  s.async = true;
  s.crossOrigin = "anonymous";
  s.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${cfg.client}`;
  document.head.appendChild(s);
  if (!cfg.slot) return;

  window.adsbygoogle = window.adsbygoogle || [];
  for (const spot of document.querySelectorAll(".ad-slot")) {
    const ins = document.createElement("ins");
    ins.className = "adsbygoogle";
    ins.style.display = "block";
    ins.dataset.adClient = cfg.client;
    ins.dataset.adSlot = cfg.slot;
    ins.dataset.adFormat = "auto";
    ins.dataset.fullWidthResponsive = "true";
    spot.appendChild(ins);
    spot.hidden = false;
    try { window.adsbygoogle.push({}); } catch {}
  }
})();
