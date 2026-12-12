"use strict";
// Active Bar tooltips and flyout gestures; the flyout and custom bars are lazy (active-bar-menu.js, bars.js).
globalThis.WaffleActiveBar = (() => {
  let want = null, pressTimer = 0, suppress = false;
  const G = globalThis, D = document, kind = () => D.body.dataset.kind || "schematic", M = () => G.WaffleActiveBarMenu;
  const load = () => G.WaffleLazy.need("WaffleActiveBarMenu");
  function titles() {
    for (const b of D.querySelectorAll("#tools .tool[data-action]")) {
      const a = b.dataset.action;
      if (a === "route" || a === "label") continue; // named by the editor
      const base = b.dataset.baseTitle || (b.dataset.baseTitle = (b.getAttribute("aria-label") || b.dataset.tooltip || b.title || "").replace(/\s*\(.*\)$/, ""));
      const key = G.WaffleKeymap?.menuHintKey(b, kind()), more = b.dataset.toolGroup ? " · hold for more" : "";
      G.WaffleNavCommon?.shortcutTitle(b, key ? base : base + more, key, more);
    }
  }
  // Escape, Tab, ← or a click elsewhere cancels a flyout that is still loading.
  function cancel(refocus = true) {
    const b = want; want = null;
    b?.setAttribute("aria-expanded", "false");
    if (refocus) b?.focus();
  }
  function open(button) {
    if (M()) return M().open(button);
    if (!button.dataset.toolGroup) return null;
    want = button; button.setAttribute("aria-expanded", "true");
    load().then(m => { if (want === button) { want = null; m.open(button); } }, e => { if (want === button) { cancel(false); G.WaffleNavHost?.info(e.message); } });
    return null;
  }
  // A kind with a custom bar or flyout face stays hidden until bars.js draws it.
  function bars(overflow) {
    const bar = D.getElementById("tools");
    if (G.WaffleBars || !bar) return;
    let hold = false;
    try { hold = !!(G.WafflePref.get("workbench.bars")?.active?.[kind()] || G.WafflePref.get("workbench.barFaces")?.[kind()]); } catch {}
    if (!hold && !overflow) return;
    if (hold) bar.dataset.pending = "";
    load().then(() => G.WaffleBars.sync(), () => {}).finally(() => delete bar.dataset.pending);
  }
  function statusBar() {
    if (G.WaffleStatusBar) { G.WaffleStatusBar.apply(); return; }
    let has = false;
    try { has = !!G.WafflePref?.get("workbench.statusBar"); } catch {}
    if (has) G.WaffleLazy.need("WaffleStatusBar").then(S => S.apply(), () => {});
  }
  function attach() {
    const bar = D.getElementById("tools"), foot = D.querySelector("footer.statusbar");
    if (foot) {
      statusBar();
      foot.addEventListener("contextmenu", e => {
        e.preventDefault();
        G.WaffleLazy.need("WaffleStatusBar").then(S => S.menu(e), () => {});
      });
    }
    if (!bar) return;
    titles(); bars();
    G.WaffleKeymap?.onChange?.(titles);
    // Preferences › Toolbars, listed from the start (its code and the bar's load when it opens). A settings
    // import or Reset all that changes the bar or its faces redraws it, also before the bar code loads.
    const t = G.WaffleI18n?.define?.({"bars.toolbars": "Toolbars"}) || (() => "Toolbars");
    G.WaffleLazy.need("WafflePrefs").then(P => {
      P.registerPage?.({id:"toolbars", title:t("bars.toolbars"), order:4.2, keywords:"toolbars active bar status bar customise customize buttons tools flyout overflow macros coordinates grid snap zoom problems",
        resetKeys:["workbench.bars", "workbench.barFaces", "workbench.statusBar"], render(c, api) { G.WaffleLazy.appendOnLoad("WaffleToolbarsPage", c, (ui, into) => ui.render(into, api), m => c.append(api.el("p", "prf-note", m))); }});
      for (const key of ["workbench.bars", "workbench.barFaces"]) P.on?.(key, () => queueMicrotask(() => bars()));
      P.on?.("workbench.statusBar", () => queueMicrotask(() => statusBar()));
    }, () => {});
    new MutationObserver(() => { titles(); bars(); }).observe(D.body, {attributes:true, attributeFilter:["data-kind"]});
    new ResizeObserver(() => { if (bar.scrollWidth > bar.clientWidth + 1) bars(true); }).observe(bar);
    // Every flyout owner opens the same way: a markup tool, a user's group, More tools.
    bar.addEventListener("pointerdown", e => {
      const b = e.target.closest?.(".tool[data-tool-group]");
      if (!b || e.button !== 0) return;
      clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {suppress = true; open(b);}, 380);
    });
    for (const t of ["pointerup", "pointerleave", "pointercancel"]) bar.addEventListener(t, () => clearTimeout(pressTimer));
    bar.addEventListener("click", e => {if (suppress) {suppress = false; e.preventDefault(); e.stopPropagation();}}, true);
    bar.addEventListener("contextmenu", e => {
      const b = e.target.closest?.(".tool");
      if (b && !b.dataset.toolGroup) return;
      e.preventDefault();
      if (b) open(b); else load().then(() => G.WaffleBars.menu(), () => {});
    });
    bar.addEventListener("keydown", e => {
      const b = e.target.closest?.(".tool[data-tool-group]");
      if (b && e.key === "ArrowDown") {e.preventDefault(); e.stopPropagation(); open(b);}
    });
    D.addEventListener("keydown", e => {
      if (want && ["Escape", "Tab", "ArrowLeft"].includes(e.key)) {e.preventDefault(); e.stopPropagation(); cancel();}
    }, true);
    for (const t of ["pointerdown", "focusin"]) D.addEventListener(t, e => {if (want && !want.contains(e.target)) cancel(false);}, true);
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", attach, {once:true}); else attach();
  }
  return {open, close: (...a) => M() ? M().close(...a) : cancel(...a), titles};
})();
