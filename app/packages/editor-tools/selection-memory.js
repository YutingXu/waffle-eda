"use strict";
// WaffleSelectionMemory: Altium's Selection Memory as RTS control groups (lazy).
//
//   Mod+1…9        store the selection in memory N (an empty selection clears it)
//   Shift+1…9      add the selection to memory N, as in Altium (also Mod+Shift+1…9, the only one for 8 on boards)
//   Alt+1…9        recall memory N (select its objects); recall it again within 400 ms to fly the
//                  camera to the group, as a double-tapped control group does in a strategy game
//   Window › Panels › Selection memory lists the groups; each row's Select, Fly, Store, Add and Clear show when they apply.
//
// Plain 1…9 stay free: 1, 2 and 3 are Altium's board planning, 2D and 3D view keys, and 2, 3 and 4
// are routing keys. Memories hold object IDs per document and persist in this browser (bounded).
globalThis.WaffleSelectionMemory = (() => {
  const STORE = "atrium.selmem.v1", SLOTS = 9, MAX_IDS = 20000, MAX_DOCS = 64, TAP_MS = 400;
  const host = () => globalThis.WaffleNavHost;
  let mem = {}, panel = null, lastTap = null;

  // ---------------------------------------------------------------- model (pure on `mem`)
  const shared = globalThis.WaffleShared(STORE, {changed: () => render(), text: () => JSON.stringify(mem), read(text) {
    const o = JSON.parse(text || "{}"), out = {};
    if (!o || typeof o !== "object") throw Error("These are not selection memories.");
    for (const [doc, slots] of Object.entries(o)) {
      if (!slots || typeof slots !== "object") continue;
      const s = {};
      for (const [n, ids] of Object.entries(slots)) if (+n >= 1 && +n <= SLOTS && Array.isArray(ids)) s[n] = ids.filter(x => typeof x === "string").slice(0, MAX_IDS);
      out[doc] = s;
    }
    mem = out;
  }});
  shared.sync();
  const slot = (doc, n) => mem[doc]?.[n] || [];
  // `ids`: what the slot holds from now on, made from what it held.
  function put(doc, n, ids) {
    shared.change(() => {
      const s = mem[doc] || {}, next = ids(slot(doc, n));
      if (next.length) s[n] = [...new Set(next)].slice(0, MAX_IDS); else delete s[n];
      delete mem[doc]; if (Object.keys(s).length) mem[doc] = s;
      for (const k of Object.keys(mem).slice(0, -MAX_DOCS)) delete mem[k];
    });
    render();
  }
  // IDs that still exist in the document (deleted objects drop out quietly).
  const alive = (d, ids) => { const have = new Set(d.items.map(i => i.id)); return ids.filter(id => have.has(id)); };

  // ---------------------------------------------------------------- actions
  function store(n, add) {
    const H = host(); if (!H?.doc) return;
    const d = H.doc(), sel = H.selection();
    if (!sel.length && !add) { put(d.id, n, () => []); H.info?.("Selection memory " + n + " cleared."); return; }
    if (!sel.length) { H.info?.("Select objects first, then add them to memory " + n + "."); return; }
    put(d.id, n, held => add ? [...alive(d, held), ...sel] : sel);
    H.info?.((add ? "Added to" : "Stored in") + " selection memory " + n + ": " + count(slot(d.id, n).length) + "." + shortcutText("selmem-recall-" + n, " recalls it."));
  }
  function recall(n) {
    const H = host(); if (!H?.doc) return;
    const d = H.doc(), held = alive(d, slot(d.id, n)), shown = new Set(H.selectableItems().map(i => i.id)), ids = held.filter(id => shown.has(id)), now = Date.now();
    const twice = lastTap && lastTap.n === n && lastTap.doc === d.id && now - lastTap.t < TAP_MS;
    lastTap = {n, doc: d.id, t: now};
    if (!held.length) { H.info?.("Selection memory " + n + " is empty." + shortcutText("selmem-store-" + n, " stores the selection.")); return; }
    const left = held.length - ids.length, kept = left ? " " + left + " filtered out or hidden." : "";
    H.select(ids, ids[0]);
    if (twice) { flyTo(d, ids); lastTap = null; H.info?.("Selection memory " + n + ": " + count(ids.length) + " in view." + kept); }
    else H.info?.("Selection memory " + n + ": " + count(ids.length) + " selected. Again to fly there." + kept);
  }
  function boxOf(d, ids) {
    const H = host(), C = globalThis.WaffleNavCommon, set = new Set(ids);
    let box = null;
    for (const i of d.items) if (set.has(i.id)) { const b = C?.itemBox?.(d, H.defs(), i); if (b) box = box ? C.union(box, b) : b; }
    return box;
  }
  function flyTo(d, ids) {
    const H = host(), box = boxOf(d, ids), c = H?.canvas?.(); if (!box || !c) return;
    const cam = globalThis.WaffleNavCommon.cameraFor(box, c.clientWidth || 800, c.clientHeight || 600, H.view().camera(), {margin: .35, maxFactor: 16});
    if (globalThis.WaffleCamera?.flyTo) { WaffleCamera.settle?.(); WaffleCamera.flyTo(cam); } else { H.view().restoreCamera({...H.view().camera(), ...cam}); H.redraw(); }
  }
  const count = n => n + (n === 1 ? " object" : " objects");
  function key(id) { return globalThis.WaffleKeymap?.hintKey(id, host()?.doc?.()?.kind); }

  // ---------------------------------------------------------------- panel
  function summary(d, ids) {
    const kinds = new Map(), set = new Set(ids);
    for (const i of d.items) if (set.has(i.id)) kinds.set(i.kind, (kinds.get(i.kind) || 0) + 1);
    return [...kinds].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => n + " " + k + (n === 1 ? "" : "s")).join(", ");
  }
  function shortcutText(id, suffix) {
    const visual = globalThis.WaffleKeymap?.display(key(id));
    return visual ? " " + visual + suffix : "";
  }
  // A library popover card: a row per slot (its key, the object count and kinds), whose valid commands show as icon
  // buttons on the chosen row, on hover and on focus. With objects selected and no slot chosen, the first empty slot
  // is chosen, so its Store shows.
  let K = null, list = null, chosen = null;
  function build() {
    list = K.list([], {label: "Selection memories"});
    panel = K.popover({title: "Selection memory", body: [list], status: " ", onClose: () => show(false)});
    panel.classList.add("cam-panel", "selection-memory-card"); panel.dataset.anchor = "right";
    list.addEventListener("click", e => { const row = e.target.closest(".ui-row"); if (row && !e.target.closest("button")) { chosen = +row.dataset.slot; render(); } });
    WafflePaneHost.watchCard(panel, list, {follow: true});
  }
  // The panel is a card in the active canvas stage, placed clear of the canvas controls.
  const stage = () => host().canvas().parentElement;
  function render() {
    if (!panel || panel.hidden) return;
    const H = host(), d = H?.doc?.(); if (!d) return;
    const sel = H.selection().length, NC = globalThis.WaffleNavCommon;
    const ids = n => alive(d, slot(d.id, n)), slots = Array.from({length: SLOTS}, (_, i) => i + 1);
    const pick = chosen ?? (sel ? slots.find(n => !ids(n).length) : null);
    const act = (icon, title, run, binding, suffix) => { const b = K.iconButton(icon, title, {size: "sm", run}); NC?.shortcutTitle(b, title, binding, suffix); return b; };
    const hadFocus = list.contains(document.activeElement);
    list.replaceChildren(...slots.map(n => {
      const held = ids(n), actions = [];
      if (held.length) actions.push(act("select", "Select memory " + n, () => recall(n), key("selmem-recall-" + n)),
        act("fit", "Fly the camera to memory " + n, () => flyTo(d, held), key("selmem-recall-" + n), " twice"));
      if (sel) actions.push(act("save", "Store the selection in memory " + n, () => store(n, false), key("selmem-store-" + n)),
        act("plus", "Add the selection to memory " + n, () => store(n, true), key("selmem-add-" + n)));
      if (held.length) actions.push(act("delete", "Clear memory " + n, () => put(d.id, n, () => [])));
      const row = K.row({title: held.length ? count(held.length) : "Empty", detail: held.length ? summary(d, held) : null,
        icon: WaffleShortcut.render(String(n)), selected: n === pick, actions});
      row.dataset.slot = String(n);
      return row;
    }));
    if (hadFocus) list.querySelector('[aria-selected="true"] button, .ui-row button')?.focus({preventScroll: true});
    panel.querySelector(".ui-status-text").textContent = sel ? count(sel) + " selected · Store in the selected slot" : "Select objects, then Store.";
  }
  // Open: shown and in the page (a card whose pane went away is closed).
  const isOpen = () => !!panel && panel.isConnected && !panel.hidden;
  async function show(on = !isOpen()) {
    const focusMoved = host()?.watchFocus?.();
    if (on) K ??= await WaffleLazy.need("WaffleUIKit");
    if (on && !panel) build();
    if (panel) {
      if (on && panel.parentElement !== stage()) stage().append(panel);
      const surface = globalThis.WaffleSurfaceMotion;
      if (surface) surface.popover(panel, on);
      else panel.hidden = !on;
    }
    globalThis.WaffleNavCommon?.setChecked?.("selection-memory", !!on);
    if (on) { chosen = null; render(); WafflePaneHost.placeCard(panel); if (!focusMoved?.()) (panel.querySelector(".ui-row button") || panel.querySelector(".ui-close"))?.focus({preventScroll: true}); }
    else host()?.canvas?.()?.focus?.();
  }

  function attach(H) {
    H.registerAction("selection-memory", () => show(!isOpen()));
    for (let n = 1; n <= SLOTS; n++) {
      H.registerAction("selmem-store-" + n, () => store(n, false));
      H.registerAction("selmem-add-" + n, () => store(n, true));
      H.registerAction("selmem-recall-" + n, () => recall(n));
    }
    for (const t of ["selection", "document", "change"]) H.on(t, render);
    globalThis.WaffleKeymap?.onChange(render);
  }
  if (globalThis.WaffleNavCommon?.ready && globalThis.document) globalThis.WaffleNavCommon.ready(attach);

  return {store, recall, show, slot, put, isOpen, _reset() { shared.change(() => { mem = {}; }); }};
})();
