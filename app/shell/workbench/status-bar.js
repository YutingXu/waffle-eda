"use strict";
// Customisable status bar (workbench.statusBar preference, Preferences › Toolbars › Status Bar,
// and right-click context menu on footer.statusbar). Lazy: active-bar.js loads this when
// workbench.statusBar is set, on right-click on the status bar, or when opening Preferences › Toolbars.
//
//   "workbench.statusBar" (WafflePrefs):
//     { version: 1, hidden?: [id…], order?: { left?: [id…], right?: [id…] } }
//   Only stored when customized; null or equal to default removes the preference.
//   Visibility uses data-sb-hidden so user customization never fights with data-scope or lazy
//   module .hidden toggles (variants, revisions, git branch).
globalThis.WaffleStatusBar = (() => {
  const G = globalThis, D = G.document, PREF = "workbench.statusBar", VERSION = 1;
  const t = G.WaffleI18n?.define?.({
    "statusbar.menu_title": "Status Bar",
    "statusbar.customise": "Customise Status Bar…",
    "statusbar.reset": "Reset Status Bar",
    "statusbar.item_coords": "Coordinates",
    "statusbar.item_coords_detail": "Pointer X and Y position",
    "statusbar.item_grid": "Grid & Units",
    "statusbar.item_grid_detail": "Grid spacing, visibility and units",
    "statusbar.item_snap": "Snap",
    "statusbar.item_snap_detail": "Object and grid snap",
    "statusbar.item_tool": "Active Tool",
    "statusbar.item_tool_detail": "Current editing tool",
    "statusbar.item_status": "Status Message",
    "statusbar.item_status_detail": "Hints and action feedback",
    "statusbar.item_problems": "Problems",
    "statusbar.item_problems_detail": "ERC, DRC and DFM issue count",
    "statusbar.item_history": "Git Branch",
    "statusbar.item_history_detail": "Shown in Git repositories",
    "statusbar.item_variant": "Assembly Variant",
    "statusbar.item_variant_detail": "Shown when variants exist",
    "statusbar.item_revision": "Board Revision",
    "statusbar.item_revision_detail": "Shown when revisions are tracked",
    "statusbar.item_zoom": "Zoom & Fit",
    "statusbar.item_zoom_detail": "Zoom controls and presets"
  }) || (k => k);

  const ITEMS = Object.freeze([
    Object.freeze({id:"coords", side:"left", selector:"#coords", labelKey:"statusbar.item_coords", detailKey:"statusbar.item_coords_detail"}),
    Object.freeze({id:"grid", side:"left", selector:"#status-grid-menu", labelKey:"statusbar.item_grid", detailKey:"statusbar.item_grid_detail"}),
    Object.freeze({id:"snap", side:"left", selector:".status-snap", labelKey:"statusbar.item_snap", detailKey:"statusbar.item_snap_detail"}),
    Object.freeze({id:"tool", side:"left", selector:"#tool-value", labelKey:"statusbar.item_tool", detailKey:"statusbar.item_tool_detail"}),
    Object.freeze({id:"status", side:"left", selector:"#status", labelKey:"statusbar.item_status", detailKey:"statusbar.item_status_detail"}),
    Object.freeze({id:"problems", side:"right", selector:"#status-problems", labelKey:"statusbar.item_problems", detailKey:"statusbar.item_problems_detail"}),
    Object.freeze({id:"history", side:"right", selector:".hv-status", labelKey:"statusbar.item_history", detailKey:"statusbar.item_history_detail"}),
    Object.freeze({id:"variant", side:"right", selector:".variant-switch", labelKey:"statusbar.item_variant", detailKey:"statusbar.item_variant_detail"}),
    Object.freeze({id:"revision", side:"right", selector:".revision-chip", labelKey:"statusbar.item_revision", detailKey:"statusbar.item_revision_detail"}),
    Object.freeze({id:"zoom", side:"right", selector:".view-palette", labelKey:"statusbar.item_zoom", detailKey:"statusbar.item_zoom_detail"})
  ]);
  const BY_ID = new Map(ITEMS.map(item => [item.id, item]));
  const DEFAULT_ORDER = Object.freeze({
    left: Object.freeze(ITEMS.filter(i => i.side === "left").map(i => i.id)),
    right: Object.freeze(ITEMS.filter(i => i.side === "right").map(i => i.id))
  });

  const object = v => !!v && typeof v === "object" && !Array.isArray(v);
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

  // ------------------------------------------------------------------ pure model
  function cleanSide(list, side) {
    const def = DEFAULT_ORDER[side];
    if (!Array.isArray(list)) return def.slice();
    const seen = new Set(), out = [];
    for (const id of list) {
      if (typeof id === "string" && !seen.has(id) && BY_ID.get(id)?.side === side) {
        seen.add(id);
        out.push(id);
      }
    }
    for (const id of def) if (!seen.has(id)) out.push(id);
    return out;
  }

  function normalize(value) {
    if (!object(value) || (value.version ?? VERSION) !== VERSION) return null;
    const hidden = Array.isArray(value.hidden)
      ? [...new Set(value.hidden.filter(id => typeof id === "string" && BY_ID.has(id)))]
      : [];
    const orderIn = object(value.order) ? value.order : {};
    const left = cleanSide(orderIn.left, "left");
    const right = cleanSide(orderIn.right, "right");
    const customLeft = !same(left, DEFAULT_ORDER.left);
    const customRight = !same(right, DEFAULT_ORDER.right);
    if (!hidden.length && !customLeft && !customRight) return null;
    const out = {version: VERSION};
    if (hidden.length) out.hidden = hidden;
    if (customLeft || customRight) {
      out.order = {};
      if (customLeft) out.order.left = left;
      if (customRight) out.order.right = right;
    }
    return out;
  }

  function effectiveFrom(value) {
    const norm = normalize(value);
    const hidden = new Set(norm?.hidden || []);
    const left = norm?.order?.left ? norm.order.left.slice() : DEFAULT_ORDER.left.slice();
    const right = norm?.order?.right ? norm.order.right.slice() : DEFAULT_ORDER.right.slice();
    return {hidden, left, right, customLeft: !same(left, DEFAULT_ORDER.left), customRight: !same(right, DEFAULT_ORDER.right), customized: !!norm};
  }

  const labelOf = id => { const item = BY_ID.get(id); return item ? t(item.labelKey) : id; };
  const detailOf = id => { const item = BY_ID.get(id); return item ? t(item.detailKey) : ""; };
  const model = {PREF, VERSION, ITEMS, DEFAULT_ORDER, normalize, effectiveFrom, labelOf, detailOf};
  if (!D) return Object.freeze(model);

  // ------------------------------------------------------------------ storage
  const stored = () => { try { return normalize(G.WafflePref?.get(PREF)); } catch { return null; } };
  const effective = () => effectiveFrom(stored());
  function store(value) {
    const next = normalize(value), P = G.WafflePrefs;
    if (!next) { if (P) P.reset([PREF]); else G.WafflePref?.set(PREF, null); }
    else (P || G.WafflePref)?.set(PREF, next);
    apply();
  }

  function setVisible(id, visible) {
    if (!BY_ID.has(id)) return;
    const eff = effective();
    if (visible) eff.hidden.delete(id); else eff.hidden.add(id);
    store({version: VERSION, hidden: [...eff.hidden], order: {left: eff.left, right: eff.right}});
  }

  function setOrder(side, ids) {
    if (side !== "left" && side !== "right") return;
    const eff = effective();
    const order = {left: eff.left, right: eff.right, [side]: cleanSide(ids, side)};
    store({version: VERSION, hidden: [...eff.hidden], order});
  }

  function reset() {
    store(null);
  }

  // ------------------------------------------------------------------ DOM application
  let observer = null, applying = false, pendingTab = false;
  const barEl = () => D.querySelector("footer.statusbar");

  function setHiddenFlag(node, hidden) {
    if (hidden) node.setAttribute("data-sb-hidden", "");
    else node.removeAttribute("data-sb-hidden");
  }

  function applyOrder(bar, right, eff) {
    const customSides = [eff.customLeft && "left", eff.customRight && "right"].filter(Boolean).join(" ");
    if (customSides) bar.dataset.sbCustomOrder = customSides;
    else delete bar.dataset.sbCustomOrder;

    // Left side: restore default positions around the zone separators, or apply custom sequence.
    if (eff.customLeft) {
      const sepCoords = bar.querySelector(":scope > .status-sep-coords");
      const sepCanvas = bar.querySelector(":scope > .status-sep-canvas");
      const tail = right || null;
      const beforeStatus = [...bar.children].filter(n => n.matches("#unsaved, .ann-chip, .pcb-flip-badge, .route-feel-chip, .route-pair-offer, .route-stitch-offer, .status-progress"));
      for (const id of eff.left) {
        const item = BY_ID.get(id);
        const nodes = [...bar.querySelectorAll(":scope > " + item.selector)];
        if (id === "status") {
          for (const extra of beforeStatus) bar.insertBefore(extra, tail);
        }
        for (const n of nodes) bar.insertBefore(n, tail);
      }
      if (sepCoords) bar.insertBefore(sepCoords, tail);
      if (sepCanvas) bar.insertBefore(sepCanvas, tail);
    } else if (bar.dataset.sbWasCustomLeft) {
      const sepCoords = bar.querySelector(":scope > .status-sep-coords");
      const sepCanvas = bar.querySelector(":scope > .status-sep-canvas");
      const tail = right || null;
      const beforeStatus = [...bar.children].filter(n => n.matches("#unsaved, .ann-chip, .pcb-flip-badge, .route-feel-chip, .route-pair-offer, .route-stitch-offer, .status-progress"));
      const place = sel => { for (const n of bar.querySelectorAll(":scope > " + sel)) bar.insertBefore(n, tail); };
      place("#coords");
      if (sepCoords) bar.insertBefore(sepCoords, tail);
      place("#status-grid-menu");
      place(".status-snap");
      if (sepCanvas) bar.insertBefore(sepCanvas, tail);
      place("#tool-value");
      for (const extra of beforeStatus) bar.insertBefore(extra, tail);
      place("#status");
    }
    if (eff.customLeft) bar.dataset.sbWasCustomLeft = "1";
    else delete bar.dataset.sbWasCustomLeft;

    // Right side: restore default positions around .status-sep-project / .status-sep-view, or apply custom sequence.
    if (right) {
      const more = right.querySelector(":scope > #status-more");
      const docKind = right.querySelector(":scope > #doc-kind");
      const sepProject = right.querySelector(":scope > .status-sep-project");
      const sepView = right.querySelector(":scope > .status-sep-view");
      if (eff.customRight) {
        for (const id of eff.right) {
          const item = BY_ID.get(id);
          for (const n of right.querySelectorAll(":scope > " + item.selector)) right.insertBefore(n, more);
        }
        if (docKind) right.insertBefore(docKind, more);
        if (sepProject) right.insertBefore(sepProject, more);
        if (sepView) right.insertBefore(sepView, more);
      } else if (right.dataset.sbWasCustomRight) {
        const place = sel => { for (const n of right.querySelectorAll(":scope > " + sel)) right.insertBefore(n, more); };
        place("#status-problems");
        if (docKind) right.insertBefore(docKind, more);
        if (sepProject) right.insertBefore(sepProject, more);
        place(".hv-status");
        place(".variant-switch");
        place(".revision-chip");
        if (sepView) right.insertBefore(sepView, more);
        place(".view-palette");
      }
      if (eff.customRight) right.dataset.sbWasCustomRight = "1";
      else delete right.dataset.sbWasCustomRight;
    }
  }

  function apply() {
    const bar = barEl();
    if (!bar) return;
    const right = bar.querySelector(":scope > .status-right");
    const eff = effective();
    applying = true;
    try {
      for (const item of ITEMS) {
        const hide = eff.hidden.has(item.id);
        for (const node of bar.querySelectorAll(item.selector)) setHiddenFlag(node, hide);
      }
      applyOrder(bar, right, eff);
    } finally {
      observer?.takeRecords();
      applying = false;
    }
    if (eff.customized) {
      if (!observer && typeof MutationObserver === "function") {
        observer = new MutationObserver(() => { if (!applying) apply(); });
        observer.observe(bar, {childList: true});
        if (right) observer.observe(right, {childList: true});
      }
    } else if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  // ------------------------------------------------------------------ UI entry points
  function consumePendingTab() {
    const v = pendingTab;
    pendingTab = false;
    return v;
  }

  function customise() {
    pendingTab = true;
    G.WaffleToolbarsPage?.selectTab?.("status");
    G.WaffleLazy.need("WafflePrefs").then(P => {
      P.open("toolbars");
      G.WaffleToolbarsPage?.selectTab?.("status");
    }, e => G.WaffleNavHost?.info?.(e.message));
  }

  function menu(event) {
    const bar = barEl();
    if (!bar) return;
    const eff = effective();
    const entry = id => ({
      label: labelOf(id),
      checked: !eff.hidden.has(id),
      enabled: true,
      run: () => setVisible(id, eff.hidden.has(id))
    });
    const entries = [
      ...DEFAULT_ORDER.left.map(entry),
      "-",
      ...DEFAULT_ORDER.right.map(entry),
      "-",
      {label: t("statusbar.customise"), enabled: true, run: customise},
      {label: t("statusbar.reset"), enabled: eff.customized, run: reset}
    ];
    const target = event?.target?.closest?.(".status-action, summary, button, select") || bar;
    const box = target.getBoundingClientRect();
    const pointer = !!(event && (event.clientX || event.clientY));
    const x = pointer ? event.clientX : box.left;
    const y = pointer ? event.clientY : box.top;
    G.WaffleLazy.need("WaffleContextMenu").then(CM => {
      CM.popup({host: G.WaffleNavHost}, entries, t("statusbar.menu_title"), x, y, target, {pointer});
    }, e => G.WaffleNavHost?.info?.(e.message));
  }

  // Sync whenever workbench.statusBar changes (e.g., settings import or Restore Defaults).
  const watchPrefs = P => P?.on?.(PREF, () => apply());
  if (G.WafflePrefs) watchPrefs(G.WafflePrefs);
  else G.WaffleLazy?.need?.("WafflePrefs").then(watchPrefs, () => {});
  G.WaffleNavCommon?.ready?.(h => h.registerAction?.("customise-status-bar", customise));
  apply();

  return Object.freeze({...model, effective, setVisible, setOrder, reset, apply, menu, customise, consumePendingTab});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleStatusBar;
