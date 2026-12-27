"use strict";
// Customisable status bar (workbench.statusBar preference, Preferences › Toolbars › Status Bar,
// and the status bar's context menu). Lazy: nav-common.js loads it when workbench.statusBar is set or
// changes, for the context menu, and with Preferences › Toolbars.
//
//   "workbench.statusBar" (WafflePrefs):
//     { version: 1, hidden?: [id…], order?: { left?: [id…], right?: [id…] } }
//   Only stored when customized; null or equal to default removes the preference.
//   An item is every node with its data-sb-item. Visibility uses data-sb-hidden so user customization
//   never fights with data-scope or lazy module .hidden toggles (variants, revisions, git branch).
globalThis.WaffleStatusBar = (() => {
  const G = globalThis, D = G.document, PREF = "workbench.statusBar", VERSION = 1;
  const t = G.WaffleI18n?.define?.({
    "statusbar.menu_title": "Status bar",
    "statusbar.customise": "Customise status bar…",
    "statusbar.reset": "Reset status bar",
    "statusbar.item_coords": "Coordinates",
    "statusbar.item_coords_detail": "Pointer X and Y position",
    "statusbar.item_grid": "Grid and units",
    "statusbar.item_grid_detail": "Grid spacing, visibility and units",
    "statusbar.item_snap": "Snap",
    "statusbar.item_snap_detail": "Object and grid snap",
    "statusbar.item_tool": "Active tool",
    "statusbar.item_tool_detail": "Current editing tool",
    "statusbar.item_status": "Status message",
    "statusbar.item_status_detail": "Hints and action feedback",
    "statusbar.item_problems": "Problems",
    "statusbar.item_problems_detail": "ERC, DRC and DFM issue count",
    "statusbar.item_history": "Git branch",
    "statusbar.item_history_detail": "Shown in Git repositories",
    "statusbar.item_variant": "Assembly variant",
    "statusbar.item_variant_detail": "Shown when variants exist",
    "statusbar.item_revision": "Board revision",
    "statusbar.item_revision_detail": "Shown when revisions are tracked",
    "statusbar.item_zoom": "Zoom and fit",
    "statusbar.item_zoom_detail": "Zoom controls and presets"
  }) || (k => k);

  const ITEMS = Object.freeze([
    Object.freeze({id:"coords", side:"left", labelKey:"statusbar.item_coords", detailKey:"statusbar.item_coords_detail"}),
    Object.freeze({id:"grid", side:"left", labelKey:"statusbar.item_grid", detailKey:"statusbar.item_grid_detail"}),
    Object.freeze({id:"snap", side:"left", labelKey:"statusbar.item_snap", detailKey:"statusbar.item_snap_detail"}),
    Object.freeze({id:"tool", side:"left", labelKey:"statusbar.item_tool", detailKey:"statusbar.item_tool_detail"}),
    Object.freeze({id:"status", side:"left", labelKey:"statusbar.item_status", detailKey:"statusbar.item_status_detail"}),
    Object.freeze({id:"problems", side:"right", labelKey:"statusbar.item_problems", detailKey:"statusbar.item_problems_detail"}),
    Object.freeze({id:"history", side:"right", after:".status-sep-project", labelKey:"statusbar.item_history", detailKey:"statusbar.item_history_detail"}),
    Object.freeze({id:"variant", side:"right", after:".status-sep-project", labelKey:"statusbar.item_variant", detailKey:"statusbar.item_variant_detail"}),
    Object.freeze({id:"revision", side:"right", after:".status-sep-project", labelKey:"statusbar.item_revision", detailKey:"statusbar.item_revision_detail"}),
    Object.freeze({id:"zoom", side:"right", labelKey:"statusbar.item_zoom", detailKey:"statusbar.item_zoom_detail"})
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
    return {hidden, left, right, customized: !!norm};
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
  // Each item's default position is a slot, marked by a comment. Slot k of a side holds the k-th id of the
  // effective order, so a reset is the identity and nothing but the items ever moves: separators stay as
  // group boundaries, and chips or extension nodes stay where their owners put them.
  let observer = null, applying = false, pendingTab = false, slots = null;
  const barEl = () => D.querySelector("footer.statusbar");
  const nodesOf = (parent, id) => [...parent.querySelectorAll(':scope > [data-sb-item="' + id + '"]')];

  function mark(bar, right) {
    const out = {left: [], right: []};
    let chain = null;
    for (const item of ITEMS) {
      const parent = item.side === "left" ? bar : right, m = D.createComment("sb-slot");
      // An item that its module adds later has its slot after the anchor, in default order.
      const at = item.after ? chain || parent.querySelector(":scope > " + item.after) : nodesOf(parent, item.id)[0];
      if (!at) parent.insertBefore(m, parent === bar ? right : null);
      else if (item.after) at.after(m);
      else at.before(m);
      if (item.after) chain = m;
      out[item.side].push(m);
    }
    return out;
  }

  // Chips and lines that other modules add to the left side (Unsaved, progress, DRC hover, routing notices,
  // extension status, sync…) belong to the status message and travel with it, in their order around it, so a
  // reorder and a reset take them along. Separators and the items themselves stay out of it.
  const FIXED = ".status-sep,.status-right,[data-sb-item]";
  const groupOf = (parent, id) => [...parent.children].filter(n => n.dataset.sbItem === id || (id === "status" && !n.matches(FIXED)));

  // Moves only the items (with their chips) outside their slot (between its marker and the next), keeping focus.
  function place(parent, marks, ids) {
    marks.forEach((m, k) => {
      const nodes = groupOf(parent, ids[k]), end = marks[k + 1];
      const inSlot = n => (m.compareDocumentPosition(n) & 4) && (!end || (n.compareDocumentPosition(end) & 4));
      if (nodes.every(inSlot)) return;
      const focus = D.activeElement, held = focus && nodes.some(n => n.contains(focus));
      m.after(...nodes);
      if (held && D.activeElement !== focus) focus.focus({preventScroll: true});
    });
  }

  function apply() {
    const bar = barEl(), right = bar?.querySelector(":scope > .status-right");
    if (!right) return;
    const eff = effective();
    applying = true;
    try {
      for (const node of bar.querySelectorAll("[data-sb-item]")) node.toggleAttribute("data-sb-hidden", eff.hidden.has(node.dataset.sbItem));
      if (!slots?.left[0].isConnected) slots = mark(bar, right);
      place(bar, slots.left, eff.left);
      place(right, slots.right, eff.right);
      delete bar.dataset.sbPending;
    } finally {
      observer?.takeRecords();
      applying = false;
    }
    if (eff.customized) {
      if (!observer && typeof MutationObserver === "function") {
        observer = new MutationObserver(() => { if (!applying) apply(); });
        observer.observe(bar, {childList: true});
        observer.observe(right, {childList: true});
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
    const H = G.WaffleNavHost, focusMoved = H.watchFocus();
    pendingTab = true;
    G.WaffleToolbarsPage?.selectTab?.("status");
    G.WaffleLazy.need("WafflePrefs").then(P => {
      H.afterWait(focusMoved, () => P.open("toolbars"));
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
    // Git branch, variant and revision exist only in some projects: the quick menu lists what this project shows,
    // and Preferences lists every item.
    // An item hidden by the layout (Coordinates on a narrow window) is left out too; one the user hid stays listed.
    const present = id => [...bar.querySelectorAll('[data-sb-item="' + id + '"]')]
      .some(node => !node.hidden && (node.hasAttribute("data-sb-hidden") || node.getClientRects().length > 0));
    const entries = [
      ...DEFAULT_ORDER.left.filter(present).map(entry),
      "-",
      ...DEFAULT_ORDER.right.filter(present).map(entry),
      "-",
      {label: t("statusbar.customise"), enabled: true, run: customise},
      {label: t("statusbar.reset"), enabled: eff.customized, run: reset}
    ];
    const target = event?.target?.closest?.(".status-action, summary, button, select") || bar;
    const box = target.getBoundingClientRect();
    const pointer = !!(event && (event.clientX || event.clientY));
    // Like the bar's own menus, it opens above the bar and clears its top edge (2 px, the Grid menu's gap).
    const x = pointer ? event.clientX : box.left, y = bar.getBoundingClientRect().top - 2;
    G.WaffleLazy.need("WaffleContextMenu").then(CM => {
      CM.popup({host: G.WaffleNavHost}, entries, t("statusbar.menu_title"), x, y, target, {pointer, above: true});
    }, e => G.WaffleNavHost?.info?.(e.message));
  }

  G.WaffleNavCommon?.ready?.(h => h.registerAction?.("customise-status-bar", customise));
  apply();

  return Object.freeze({...model, effective, setVisible, setOrder, reset, apply, menu, customise, consumePendingTab});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleStatusBar;
