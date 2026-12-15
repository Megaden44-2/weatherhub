// Light and dark theme. An inline script in each page's <head> sets data-theme on <html> before the page paints
// (saved choice, else the device setting); this file keeps it in step with the device setting and runs the
// header's moon/sun button, which saves the choice.
(() => {
  const root = document.documentElement;
  const media = matchMedia("(prefers-color-scheme: dark)");
  const saved = () => { try { return localStorage.getItem("theme"); } catch { return null; } };
  const apply = (theme) => {
    root.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#0f1013" : "#f4f5f7");
    for (const b of document.querySelectorAll(".theme-btn")) b.setAttribute("aria-pressed", String(theme === "dark"));
  };
  apply(root.dataset.theme === "dark" ? "dark" : root.dataset.theme === "light" ? "light" : media.matches ? "dark" : "light");
  media.addEventListener("change", (e) => {
    if (saved()) return;
    apply(e.matches ? "dark" : "light");
    window.dispatchEvent(new CustomEvent("themechange", { detail: root.dataset.theme }));
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest?.(".theme-btn")) return;
    const theme = root.dataset.theme === "dark" ? "light" : "dark";
    try { localStorage.setItem("theme", theme); } catch {}
    apply(theme);
    window.dispatchEvent(new CustomEvent("themechange", { detail: theme }));
  });
})();
