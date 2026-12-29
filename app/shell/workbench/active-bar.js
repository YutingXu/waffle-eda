"use strict";
// Active Bar tooltips and flyout gestures; the flyout and custom bars are lazy (active-bar-menu.js, bars.js).
globalThis.WaffleActiveBar = (() => {
  // Rows in each built-in tool group: [action, scope?, whole?]; the registry names them, whole where its short form needs the menu.
  const GROUPS = {
    select:[["select"], ["pan"], ["move-object"], ["select-all", "", true], ["deselect"]],
    library:[["library"], ["via", "pcb"], ["pcb-pad", "pcb"], ["polygon-pour", "pcb"], ["pcb-pour-cutout", "pcb"], ["label", "pcb"], ["logo", "pcb"],
      ["via-fence", "pcb"], ["junction", "schematic"], ["label", "schematic"], ["sch-power", "schematic"], ["sch-port", "schematic"], ["sch-text", "schematic"]],
    via:[["via", "pcb"], ["pcb-pad", "pcb"], ["via-fence", "pcb"]],
    polygon:[["polygon-pour", "pcb"], ["pcb-pour-cutout", "pcb"], ["pcb-region", "pcb"], ["pcb-fill", "pcb"], ["pcb-keepout-region", "pcb", true],
      ["pcb-keepout-track", "pcb", true], ["board-cutout-poly", "pcb", true], ["board-cutout-rect", "pcb", true]],
    route:[["route", "pcb"], ["route-diffpair", "pcb"], ["length-tune", "pcb"], ["length-tune-pair", "pcb"], ["length-tune-skew", "pcb"],
      ["autoroute-net", "pcb", true], ["fanout", "pcb"], ["route", "schematic"], ["split-wire", "schematic"]],
    measure:[["measure"], ["goto-location"], ["goto-object"]]
  };
  let want = null, pressTimer = 0, suppress = false;
  const G = globalThis, D = G.document, kind = () => D.body.dataset.kind || "schematic", M = () => G.WaffleActiveBarMenu;
  const load = () => G.WaffleLazy.need("WaffleActiveBarMenu");
  // The rows of a built-in group (or a drawing's) for a document kind: [{id, label}].
  function rows(key, k) {
    const group = GROUPS[key] || (k === "drawing" && G.WaffleDrawingUI?.toolGroups?.[key]);
    return group ? group.filter(([, scope]) => !scope || scope === k).map(([id, , whole]) => ({id, label:G.WaffleNavCommon.commandName(id, k, whole)})) : null;
  }
  // A tool advertises a flyout (its corner mark, aria-haspopup and "hold for more") only where its built-in group has
  // two rows or more for the document kind; a group bars.js or a module provides draws its own (bars.js).
  const flyout = (key, k) => !GROUPS[key] || rows(key, k).length > 1;
  function titles() {
    const k = kind();
    for (const b of D.querySelectorAll("#tools .tool[data-tool-group]")) {
      const on = flyout(b.dataset.toolGroup, k);
      if (on === b.classList.contains("has-flyout")) continue;
      if (b.classList.toggle("has-flyout", on)) { b.setAttribute("aria-haspopup", "menu"); b.setAttribute("aria-expanded", "false"); }
      else for (const a of ["aria-haspopup", "aria-expanded", "aria-controls"]) b.removeAttribute(a);
    }
    for (const b of D.querySelectorAll(".menubar [data-kind-label]")) G.WaffleNavCommon.setMenuLabel(b.dataset.action, G.WaffleNavCommon.commandName(b.dataset.action, k));
    for (const b of D.querySelectorAll("#tools .tool[data-action]")) {
      const a = b.dataset.action;
      if (a === "route" || a === "label") continue; // named by the editor
      // A command's button has its name; one of a power net or an extension has its own.
      const named = b.dataset.powerNet == null && !b.classList.contains("ext-tool") ? G.WaffleNavCommon.commandName(a, k, true) : a;
      const base = named !== a ? named.replace(/…$/, "")
        : b.dataset.baseTitle || (b.dataset.baseTitle = (b.getAttribute("aria-label") || b.dataset.tooltip || b.title || "").replace(/\s*\(.*\)$/, ""));
      if (named !== a && b.getAttribute("aria-label") !== base) b.setAttribute("aria-label", base);
      const key = G.WaffleKeymap?.menuHintKey(b, k), more = b.classList.contains("has-flyout") ? " · hold for more" : "";
      G.WaffleNavCommon?.shortcutTitle(b, key ? base : base + more, key, more);
    }
  }
  // Escape, Tab, ← or a click elsewhere cancels a flyout that is still loading.
  function cancel(refocus = true) {
    const b = want; want = null;
    b?.setAttribute("aria-expanded", "false");
    if (refocus && b) G.WaffleShell.opener(b).focus();
  }
  function open(button) {
    if (M()) return M().open(button);
    if (!button.classList.contains("has-flyout")) return null;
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
  function attach() {
    const bar = D.getElementById("tools");
    if (!bar) return;
    titles(); bars();
    G.WaffleKeymap?.onChange?.(titles);
    // Preferences › Toolbars, listed from the start (its code and the bar's load when it opens). A settings
    // import or Reset all that changes the bar or its faces redraws it, also before the bar code loads.
    const t = G.WaffleI18n?.define?.({"bars.toolbars": "Toolbars"}) || (() => "Toolbars");
    G.WaffleLazy.need("WafflePrefs").then(P => {
      P.registerPage?.({id:"toolbars", title:t("bars.toolbars"), order:4.2, follows:true, keywords:"toolbars active bar status bar customise customize buttons tools flyout overflow macros coordinates grid snap zoom problems",
        resetKeys:["workbench.bars", "workbench.barFaces", "workbench.statusBar"], render(c, api) {
          // A body Preferences discards before the page code loads (a search's) is not drawn.
          let stop = null, gone = false;
          G.WaffleLazy.appendOnLoad("WaffleToolbarsPage", c, (ui, into) => { if (!gone) stop = ui.render(into, api); }, m => c.append(api.el("p", "prf-note", m)));
          return () => { gone = true; stop?.(); };
        }});
      for (const key of ["workbench.bars", "workbench.barFaces"]) P.on?.(key, () => queueMicrotask(() => bars()));
    }, () => {});
    new MutationObserver(() => { titles(); bars(); }).observe(D.body, {attributes:true, attributeFilter:["data-kind"]});
    new ResizeObserver(() => { if (bar.scrollWidth > bar.clientWidth + 1) bars(true); }).observe(bar);
    // Every flyout owner opens the same way: a markup tool, a user's group, More tools.
    bar.addEventListener("pointerdown", e => {
      const b = e.target.closest?.(".tool.has-flyout");
      if (!b || e.button !== 0) return;
      clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {suppress = true; G.WaffleShell.focusEditor(); open(b);}, 380);
    });
    for (const t of ["pointerup", "pointerleave", "pointercancel"]) bar.addEventListener(t, () => clearTimeout(pressTimer));
    bar.addEventListener("click", e => {if (suppress) {suppress = false; e.preventDefault(); e.stopPropagation();}}, true);
    bar.addEventListener("contextmenu", e => {
      const b = e.target.closest?.(".tool");
      if (b && !b.classList.contains("has-flyout")) return;
      e.preventDefault();
      if (b) open(b); else load().then(() => G.WaffleBars.menu(), () => {});
    });
    bar.addEventListener("keydown", e => {
      const b = e.target.closest?.(".tool.has-flyout");
      if (b && e.key === "ArrowDown") {e.preventDefault(); e.stopPropagation(); open(b);}
    });
    D.addEventListener("keydown", e => {
      if (want && ["Escape", "Tab", "ArrowLeft"].includes(e.key)) {e.preventDefault(); e.stopPropagation(); cancel();}
    }, true);
    for (const t of ["pointerdown", "focusin"]) D.addEventListener(t, e => {if (want && !want.contains(e.target)) cancel(false);}, true);
  }
  if (D) {
    if (D.readyState === "loading") D.addEventListener("DOMContentLoaded", attach, {once:true}); else attach();
  }
  return {open, close: (...a) => M() ? M().close(...a) : cancel(...a), titles, rows, flyout, GROUPS};
})();
