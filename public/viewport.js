// Keeps pop-up dialogs inside the part of the screen you can actually see on phones.
// Phone browsers leave the page's layout size alone when the on-screen keyboard opens (and iPhone's 100vh
// includes the area under Safari's toolbars), so a dialog centered on the page can end up under the keyboard
// or under the status bar, where its buttons can't be tapped. This publishes the visible area as CSS
// variables (--vv-top, --vv-h) and sets html.kb while the keyboard is up; styles.css places .dlg with them.
(() => {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  let frame = 0;
  const update = () => {
    frame = 0;
    root.style.setProperty("--vv-top", `${Math.round(vv.offsetTop)}px`);
    root.style.setProperty("--vv-h", `${Math.round(vv.height)}px`);
    // A keyboard takes well over 120px; pinch zoom also shrinks the visual viewport, so require a text field to have focus.
    const typing = document.activeElement?.matches?.("input, textarea, [contenteditable]");
    root.classList.toggle("kb", Boolean(typing) && innerHeight - vv.height > 120);
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
  vv.addEventListener("resize", schedule);
  vv.addEventListener("scroll", schedule);
  document.addEventListener("focusin", schedule);
  document.addEventListener("focusout", () => setTimeout(schedule, 50));
  update();
})();
