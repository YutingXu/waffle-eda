"use strict";

// Build and focus a tool group only after its first explicit opening gesture (active-bar.js).
// A group comes from GROUPS (active-bar.js), from a drawing (WaffleDrawingUI.toolGroups) or from WaffleBars (bars.js):
// a user's own group, the "⋯" overflow, or a provided group such as the notebook's Widgets.
// Choosing an item runs it and makes it the button's face (sticky flyouts, bars.js).
globalThis.WaffleActiveBarMenu = (() => {
  const G = globalThis, D = G.document;
  let fly = null, owner = null, back = null;
  const kind = () => D.body.dataset.kind || "schematic";
  function close(refocus = true, instant = false) {
    if (!fly) return;
    const f = fly, surface = G.WaffleSurfaceMotion;
    fly = null;
    if (surface && f.isConnected) surface.popover(f, false, {instant, done:() => f.remove()});
    else f.remove();
    owner?.setAttribute("aria-expanded", "false");
    owner?.removeAttribute("aria-controls");
    if (refocus) back?.focus();
    owner = back = null;
  }
  function open(button) {
    const switching = !!fly?.isConnected;
    close(false, true);
    if (!button.dataset.toolGroup) return null;
    const menu = fly = D.createElement("div"), k = kind();
    menu.id = "active-bar-flyout";
    owner = button; back = G.WaffleShell.opener(button); button.setAttribute("aria-expanded", "true"); button.setAttribute("aria-controls", menu.id);
    const list = G.WaffleBars?.flyout(button, k) ?? G.WaffleActiveBar.rows(button.dataset.toolGroup, k);
    Promise.resolve(list).then(items => {
      if (fly !== menu) return;
      if (!items?.length || !button.isConnected || !button.getClientRects().length || G.WafflePower?.visible?.() === false) {close(false); return;}
      show(menu, button, items, k, switching);
    }, e => { if (fly === menu) { close(false); G.WaffleNavHost?.info(e.message); } });
    return menu;
  }
  function run(row) {
    if (row.run) return row.run();
    if (G.WaffleNavHost) WaffleNavHost.executeKey(row.id); else G.dispatchEvent(new CustomEvent("atrium-command", {detail:row.id}));
  }
  function show(fly, button, list, kind, switching) {
    const C = G.WaffleNavCommon, K = G.WaffleKeymap, rich = button.dataset.toolGroup === "widgets";
    fly.className = "nav-menu nav-flyout"; G.WaffleWorkbench?.wholePixels(fly);
    if (rich) fly.dataset.flyout = "widgets";
    fly.setAttribute("role", "menu");
    fly.setAttribute("aria-label", (button.getAttribute("aria-label") || "Tools") + " tools");
    for (const row of list) {
      if (row.sep) { fly.append(C.el("hr")); continue; }
      if (row.heading) {
        const head = C.el("div", row.heading, "nav-menu-head");
        head.setAttribute("role", "presentation");
        fly.append(head); continue;
      }
      const b = C.el("button", null, "nav-menu-item"); b.type = "button"; b.tabIndex = -1; b.setAttribute("role", "menuitem");
      if (rich) {
        const iconName = /^[a-z0-9-]+$/i.test(row.icon || "") && D.getElementById("i-" + row.icon) ? row.icon : "widgets";
        const glyph = C.el("span", null, "nav-flyout-glyph"); glyph.setAttribute("aria-hidden", "true");
        const svg = D.createElementNS("http://www.w3.org/2000/svg", "svg"); svg.setAttribute("class", "icon"); svg.setAttribute("aria-hidden", "true");
        const use = D.createElementNS("http://www.w3.org/2000/svg", "use"); use.setAttribute("href", "#i-" + iconName);
        svg.append(use); glyph.append(svg);
        const text = C.el("span", null, "nav-flyout-text");
        text.append(C.el("span", row.label, "nav-flyout-title"));
        if (row.detail) text.append(C.el("span", row.detail, "nav-flyout-detail"));
        b.append(glyph, text);
      } else b.append(C.el("span", row.label));
      b.setAttribute("aria-label", row.label); b.disabled = !row.run && !!WaffleNavHost.refusal(row.id);
      const key = K?.hintKey(row.id, kind);
      const desc = [rich && row.detail, key && K.display(key, true)].filter(Boolean).join(" — ");
      if (desc) b.setAttribute("aria-description", desc);
      if (key) C.shortcutBadge(b, key);
      b.onclick = () => {
        close();
        try { run(row); } finally { G.WaffleBars?.choose(button, row, kind); }
      };
      fly.append(b);
    }
    fly.addEventListener("keydown", e => {
      const items = [...fly.querySelectorAll("button:enabled")], at = items.indexOf(D.activeElement), step = {ArrowDown:1, ArrowUp:-1}[e.key];
      if (step) {e.preventDefault(); e.stopPropagation(); items[(at + step + items.length) % items.length]?.focus(); return;}
      if (e.key === "Home" || e.key === "End") {e.preventDefault(); e.stopPropagation(); (e.key === "Home" ? items[0] : items.at(-1))?.focus(); return;}
      if (e.key === "Tab") {e.stopPropagation(); close(); return;}
      if (e.key === "Escape" || e.key === "ArrowLeft") {e.preventDefault(); e.stopPropagation(); close(); return;}
      e.stopPropagation();
    });
    fly.addEventListener("focusout", e => {if (fly.isConnected && !fly.contains(e.relatedTarget)) close(false);});
    fly.addEventListener("mousedown", e => e.preventDefault());
    (D.getElementById("workbench") || D.body).append(fly);
    G.WaffleLayer?.watch?.(fly, button, () => { if (fly.isConnected) close(false, true); });
    const menu = fly;
    G.WaffleLayer?.placed?.(menu, () => {
      menu.style.maxHeight = "";
      const r = button.getBoundingClientRect(), up = innerHeight - menu.offsetHeight - 4;
      menu.style.left = Math.max(4, Math.min(r.left, innerWidth - menu.offsetWidth - 4)) + "px";
      // Under the button, or raised to fit; a menu taller than the window hangs from the button and
      // scrolls, as the other long menus do (WaffleContextMenu.fitMenu, lazy).
      menu.style.top = (up < 4 ? r.bottom + 4 : Math.min(r.bottom + 4, up)) + "px";
      const CM = G.WaffleContextMenu;
      if (CM) CM.fitMenu(menu); else G.WaffleLazy?.need("WaffleContextMenu").then(m => { if (menu.isConnected) m.fitMenu(menu); }, () => {});
    });
    G.WaffleSurfaceMotion?.popover(fly, true, {instant:switching});
    fly.querySelector("button:enabled")?.focus();
  }
  // A flyout closes when a click or focus lands elsewhere, or when its button goes away (a kind
  // change, a re-drawn bar).
  D.addEventListener("keydown", e => {
    if (fly && !fly.isConnected && ["Escape", "Tab", "ArrowLeft"].includes(e.key)) {e.preventDefault(); e.stopPropagation(); close();}
  }, true);
  const outside = e => {if (fly && !fly.contains(e.target) && !owner?.contains(e.target)) close(false);};
  for (const t of ["pointerdown", "focusin"]) D.addEventListener(t, outside, true);
  const gone = () => {if (fly && (!owner?.isConnected || !owner.getClientRects().length)) close(false);};
  new MutationObserver(() => setTimeout(gone)).observe(D.body, {attributes:true, attributeFilter:["data-kind"]});
  return {open, close, show, isOpen: () => !!fly, owner: () => owner};
})();
