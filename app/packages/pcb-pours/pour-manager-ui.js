"use strict";
// Pours panel (Window › Panels › Polygon pour manager; Tools › Polygon pours › Polygon pour manager): Altium's
// Polygon Pour Manager as a dock panel, non-modal, beside the board. Lazy: nothing here loads or
// listens until the panel is first opened, and while it is closed a board edit costs nothing.
//   List     every pour in pour order: name, net, layer, state (Current, Stale, Failed with its
//            reason and Retry, Shelved, Not poured, Cutout), copper area, islands (dead ones
//            counted) and the last refill this session. Click a row: the pour is selected on the
//            board and zoomed to; a pour selected on the board highlights its row.
//   Bulk     Repour all, Repour stale, Repour selected, Shelve all, Restore all.
//   Pour     the selected pour's settings, each change one undo step; the rest of its settings are in Properties
//            (polygon-pour-ui.js, which also has the names both use). Repour, Shelve / Restore, pour order.
// No hover pop-ups: every control says what it does in its label (the panel opts out of cut-text tooltips).
//
// The pours and their edits are pour-manager.js (WafflePourManager), which loads first; the MCP server
// loads only that file.
//   WafflePourManagerUI.open({host}) / toggle(host, on) -> whether the panel shows
globalThis.WafflePourManagerUI = (() => {
  const G = globalThis;
  const {PP, fail, STYLES, FILLS, order, rows, find, setField, move, shelve, affected, bounds} = G.WafflePourManager;

  const I18N = G.WaffleI18n || {define: m => (k, a) => m[k].replace(/\{(\w+)\}/g, (s, n) => a?.[n] ?? s)};
  // ")" is ")" after a placeholder (scripts/i18n-extract.py ends a define() table at the first "})").
  const t = I18N.define({
    "pours.title": "Polygon pour manager",
    "pours.repour_all": "Repour all",
    "pours.repour_stale": "Repour stale",
    "pours.repour_selected": "Repour selected",
    "pours.shelve_all": "Shelve all",
    "pours.restore_all": "Restore all",
    "pours.list": "Polygon pours",
    "pours.empty": "This board has no polygon pours. Place one with Place › Polygon pour.",
    "pours.no_board": "Open a board layout to manage its pours.",
    "pours.state.poured": "Current",
    "pours.state.empty": "Empty",
    "pours.state.outline": "Outline only",
    "pours.more": "More",
    "pours.more_bulk": "More pour actions",
    "pours.more_selected": "More actions for {name}",
    "pours.one": "1 pour",
    "pours.total": "{n} pours",
    "pours.stale_count": "{n} stale",
    "pours.failed_count": "{n} failed",
    "pours.shelved_count": "{n} shelved",
    "pours.state.stale": "Stale",
    "pours.state.pending": "Pending",
    "pours.state.unknown": "Unverified",
    "pours.state.failed": "Failed",
    "pours.state.shelved": "Shelved",
    "pours.state.unpoured": "Not poured",
    "pours.state.cutout": "Cutout",
    "pours.islands_one": "{n} island", "pours.islands": "{n} islands",
    "pours.dead": "{n} dead",
    "pours.no_copper": "no copper (every island removed)",
    "pours.refilled": "refilled {time}",
    "pours.never": "not refilled this session",
    "pours.failed": "Kept its previous copper: {reason}.",
    "pours.failed_bare": "No copper: {reason}.",
    "pours.retry": "Try again",
    "pours.locked": "Locked",
    "pours.selected": "Pour",
    "pours.none_selected": "Select a pour in the list or on the board to edit it.",
    "pours.f.locked": "Locked",
    "pours.all_copper": "All copper layers",
    "pours.repour": "Repour",
    "pours.shelve": "Shelve",
    "pours.restore": "Restore",
    "pours.up": "Pour earlier",
    "pours.down": "Pour later",
    "pours.properties": "Properties…",
    "pours.said.changed": "{name}: {field} changed. It repours with the live pours, or use Repour.",
    "pours.said.order": "Pour order changed. Repour to apply it.",
    "pours.said.repoured_one": "Repoured {n} pour.", "pours.said.repoured": "Repoured {n} pours.",
    "pours.said.nothing": "Select pours to repour.",
    "pours.said.shelved_one": "Shelved {n} pour.", "pours.said.shelved": "Shelved {n} pours.",
    "pours.said.restored_one": "Restored and repoured {n} pour.", "pours.said.restored": "Restored and repoured {n} pours."
  });
  // A setting has the name it has in the Polygon pour window.
  const word = k => G.WafflePolygonPourUI.word(k);
  let host = null, panel = null, ui = null, timer = 0, busy = false, lastClick = null;
  const selected = new Set();
  let rowsNow = [];
  function el(tag, text, cls, attrs) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs, {booleanAttrs: true}); }
  const K = G.WaffleUIKit, btn = (text, run) => K.button(text, {run});
  const boardDoc = () => { const d = host?.doc?.(); return d?.kind === "pcb" ? d : null; };
  const U = () => G.Waffle?.units, unit = () => host?.units?.() === "mil" ? "mil" : "mm";
  const show = mm => mm == null ? "" : U() ? String(U().value(mm, unit())) : String(+(+mm).toFixed(4));
  const parse = text => U() ? U().parse(text, unit()) : parseFloat(text);
  const layerLabel = r => r.layer === "Multi" ? t("pours.all_copper") : r.layer;
  const nameOf = r => r.name || ((r.cutout ? t("pours.state.cutout") : (r.net || word("pours.no_net"))) + " on " + layerLabel(r));
  const say = (text, bad) => { if (!ui) return; ui.status.textContent = text; ui.status.classList.toggle("bad", !!bad); };
  function build() {
    const dock = document.getElementById("properties");
    if (!dock) return false;
    panel = el("section", null, "panel panel-pours", {"aria-label": t("pours.title"), "data-no-cut-tooltip": ""}); panel.hidden = true;
    const count = el("p", "", "pm-count");
    const all = btn(t("pours.repour_all"), () => doRepour(null)), stale = btn(t("pours.repour_stale"), () => doRepour(rowsNow.filter(r => r.state === "stale" || r.state === "unpoured" || r.state === "failed").map(r => r.id)));
    const sel = btn(t("pours.repour_selected"), () => doRepour([...selected])), shelveAll = btn(t("pours.shelve_all"), () => doShelve(null, true)), restoreAll = btn(t("pours.restore_all"), () => doShelve(null, false));
    const more = K.menuButton(t("pours.more"), [stale, sel, shelveAll, restoreAll], {variant:"secondary", size:"md"});
    more.setAttribute("aria-label", t("pours.more_bulk"));
    const bulk = K.toolbar([all, more, count], {label: t("pours.list"), wrap: true});
    const list = el("div", null, "ui-list pm-options", {role: "listbox", "aria-label": t("pours.list"), "aria-multiselectable": "true", tabindex: "0"});
    const empty = el("p", "", "ui-empty pm-empty", {role: "status"}), scroll = el("div", null, "pm-list pane-scroll");
    scroll.append(list, empty);
    const detail = el("div", null, "pm-detail");
    const status = el("p", "", "pm-status", {role: "status"});
    panel.append(bulk, scroll, detail, status);
    dock.append(panel);
    ui = {count, list, empty, detail, status, all, stale, sel, shelveAll, restoreAll};
    list.addEventListener("keydown", keys);
    const spec = {id: "pours", title: t("pours.title"), element: panel, area: "right", action: "pour-manager", scope: "pcb"};
    if (G.WaffleDock?.register) G.WaffleDock.register(spec); else (G.WaffleDockPending ||= []).push(spec);
    return true;
  }
  // One undo step per change; the panel repaints on the editor's change event. The undo journal is told
  // the pours fn changed (the list it fills) and the two fields shelving strips the copper from.
  function change(label, fn) {
    const doc = boardDoc();
    if (!doc) return;
    const touched = [];
    try { let out; Waffle.editOrThrow(host, () => { out = fn(doc, touched); }, undefined, () => [{doc, items: touched, fields: ["pcbDrawing", "sourcePourSignature"]}]); say(label); return out; } catch (e) { say(Waffle.units.told(e, "message", unit()), true); paint(); }
  }
  // said: what to say once the pours are filled; kept: what the command left alone.
  async function doRepour(ids, said = n => t(n === 1 ? "pours.said.repoured_one" : "pours.said.repoured", {n}), kept = "") {
    if (busy) return;
    if (ids && !ids.length) { say(t("pours.said.nothing"), true); return; }
    busy = true;
    try {
      const doc = boardDoc(), P = PP();
      if (!doc) return;
      host.settle?.();
      if (!P.polygons(doc).length) fail("This board has no poured polygons (shelved and cutout polygons do not pour).");
      const only = ids ? affected(doc, ids) : undefined;
      const r = await G.WafflePolygonPourUI.repour(doc, host.defs(), {project: host.project(), only}, fn => host.edit(fn, undefined, () => P.repourHint(doc, only)), say);
      if (!r) return;
      say(P.repouredText(r, said(P.pourOutcome(r).repoured.length)) + kept);
    } catch (e) { say(e.message, true); } finally { busy = false; paint(); }
  }
  async function doShelve(ids, on) {
    let kept = "";
    if (!ids) { // the whole board: locked pours stay as they are
      const locks = G.Waffle.locks, all = order(boardDoc()).filter(p => !p.cutout && !!p.shelved !== !!on), free = all.filter(p => !locks.is(p));
      ids = free.map(p => p.id); kept = locks.kept(all.length - free.length);
    }
    const done = change("", (doc, touched) => shelve(doc, ids, on, touched));
    if (!done) return; // refused: change() said why
    if (on) { say(t(done.length === 1 ? "pours.said.shelved_one" : "pours.said.shelved", {n: done.length}) + kept); return; }
    if (done.length) await doRepour(done, () => t(done.length === 1 ? "pours.said.restored_one" : "pours.said.restored", {n: done.length}), kept);
    else if (kept) say(kept.trim());
  }
  function select(ids, zoom) {
    selected.clear(); for (const id of ids) selected.add(id);
    syncSelection();
    try {
      host.select?.(ids);
      if (zoom && ids.length) {
        const doc = boardDoc(); let b = null;
        for (const id of ids) { const q = bounds(find(doc, id)); b = b ? [Math.min(b[0], q[0]), Math.min(b[1], q[1]), Math.max(b[2], q[2]), Math.max(b[3], q[3])] : q; }
        host.zoomTo?.(b);
      }
    } catch { /* the board changed */ }
    paintDetail();
  }
  function row(r) {
    const displayState = r.state === "poured" && !r.regions ? (r.fill === "outline" ? "outline" : "empty") : r.state;
    const on = selected.has(r.id), node = el("div", null, "ui-row pm-row pm-" + (displayState === "empty" ? "empty-copper" : displayState === "outline" ? "outlines-only" : displayState), {role: "option", "aria-selected": String(on), "data-id": r.id, id: "pm-opt-" + r.id});
    const line = el("div", null, "pm-line");
    line.append(el("span", r.cutout ? "–" : String(r.priority), "pm-order"), el("span", nameOf(r), "pm-name"));
    if (r.locked) line.append(el("span", t("pours.locked"), "ui-badge"));
    const tone = {poured: "success", empty: "warning", stale: "warning", unpoured: "warning", failed: "danger"}[displayState];
    line.append(el("span", t("pours.state." + displayState), "ui-badge", tone ? {"data-tone": tone} : undefined));
    const meta = el("div", null, "pm-meta");
    const bits = [r.cutout ? t("pours.state.cutout") : (r.net || word("pours.no_net")), layerLabel(r)];
    if (!r.regions && r.fill !== "outline" && (r.state === "poured" || r.state === "stale")) bits.push(t("pours.no_copper"));
    if (r.regions) bits.push(U().sentence([U().area(r.area)], unit()), t(r.islands === 1 ? "pours.islands_one" : "pours.islands", {n: r.islands}) + (r.dead ? " (" + t("pours.dead", {n: r.dead}) + ")" : ""));
    if (!r.cutout && r.enabled) bits.push(r.refill ? t("pours.refilled", {time: WaffleNavCommon.when(r.refill.at)}) : t("pours.never"));
    meta.textContent = bits.join(" · ");
    // A library list row: the pour's line and meta stack in the row's text column.
    const text = el("div", null, "ui-row-text"); text.append(line, meta); node.append(text);
    if (r.state === "failed") text.append(el("p", t(r.regions ? "pours.failed" : "pours.failed_bare", {reason: r.reason}), "pm-why"));
    if (r.warning) text.append(el("p", r.warning, "pm-why"));
    node.onclick = e => {
      if (e.target.closest("button")) return;
      let ids = [r.id];
      if (e.shiftKey && lastClick) { const a = rowsNow.findIndex(x => x.id === lastClick), b = rowsNow.findIndex(x => x.id === r.id); ids = rowsNow.slice(Math.min(a, b), Math.max(a, b) + 1).map(x => x.id); }
      else if (e.metaKey || e.ctrlKey) ids = selected.has(r.id) ? [...selected].filter(x => x !== r.id) : [...selected, r.id];
      lastClick = r.id;
      select(ids, ids.length === 1);
    };
    return node;
  }
  let copperPreparation;
  function paint() {
    clearTimeout(timer); timer = 0;
    if (!panel || panel.hidden || !ui) return;
    const doc = boardDoc();
    const P = PP();
    rowsNow = doc ? rows(doc, host.defs(), {project: host.project()}) : [];
    if(rowsNow.some(r=>r.state==="pending"||r.state==="unknown")){
      // (a live refill that ends with the copper as it was tells no change)
      const work=P.live.prepare(doc,host.defs())||P.live.owes(doc)&&P.live.settled(doc);
      if(work&&work!==copperPreparation){
        copperPreparation=work;
        work.then(()=>{if(copperPreparation===work){copperPreparation=null;schedule();}});
      }
    }
    for (const id of [...selected]) if (!rowsNow.some(r => r.id === id)) selected.delete(id);
    const keep = document.activeElement === ui.list;
    ui.list.replaceChildren(...rowsNow.map(row));
    ui.list.hidden = !rowsNow.length;
    ui.empty.hidden = !!rowsNow.length;
    if (!rowsNow.length) {
      const message = t(doc ? "pours.empty" : "pours.no_board");
      if (ui.empty.textContent !== message) ui.empty.textContent = message;
    }
    const st = k => rowsNow.filter(r => r.state === k).length;
    const summary = [rowsNow.length === 1 ? t("pours.one") : t("pours.total", {n: rowsNow.length})];
    for (const state of ["stale", "failed", "shelved"]) {
      const n = st(state);
      if (n) summary.push(t("pours." + state + "_count", {n}));
    }
    ui.count.textContent = summary.join(" · ");
    ui.stale.disabled = !rowsNow.some(r => r.state === "stale" || r.state === "unpoured" || r.state === "failed");
    ui.shelveAll.disabled = !rowsNow.some(r => !r.cutout && r.enabled);
    ui.restoreAll.disabled = !rowsNow.some(r => !r.enabled);
    ui.all.disabled = !rowsNow.some(r => !r.cutout && r.enabled);
    syncSelection();
    paintDetail();
    if (keep) (rowsNow.length ? ui.list : panel.closest(".dock-group")?.querySelector('[data-dock-tab="pours"]'))?.focus({preventScroll: true});
  }
  function syncSelection() {
    if (!ui) return;
    for (const n of ui.list.children) { const on = selected.has(n.dataset?.id); n.setAttribute?.("aria-selected", String(on)); }
    ui.sel.disabled = !selected.size;
    const first = [...selected][0];
    if (first) { ui.list.setAttribute("aria-activedescendant", "pm-opt-" + first); ui.list.querySelector('[data-id="' + CSS.escape(first) + '"]')?.scrollIntoView?.({block: "nearest"}); }
    else ui.list.removeAttribute("aria-activedescendant");
  }
  // The selected pour's settings (one pour selected), each change one undo step.
  function paintDetail() {
    if (ui) G.WaffleUIKit.redraw(ui.detail, showDetail, () => [[boardDoc()?.id, ...selected].join(), host.project(), boardDoc()]);
  }
  function showDetail() {
    const doc = boardDoc(), r = selected.size === 1 && rowsNow.find(x => x.id === [...selected][0]);
    if (!doc || !r) { ui.detail.replaceChildren(el("p", t("pours.none_selected"), "pm-hint")); return; }
    const form = [], set = (key, label) => v => change(t("pours.said.changed", {name: nameOf(r), field: label}), (d, touched) => setField(d, r.id, key, v, touched, host.defs()));
    // Library property rows: the unit is inside the field. data-key finds a setting's control.
    const select = (key, label, options, value) => {
      const s = K.select(options, {value, label, onChange: set(key, label)}); s.dataset.key = key; form.push(K.propRow(label, s));
    };
    const text = (key, label, value, onset, placeholder, unit) => {
      const box = K.field({value, label, placeholder, unit}), i = box.matches("input") ? box : box.querySelector("input");
      i.dataset.key = key; i.spellcheck = false; if (key !== "name") i.inputMode = "decimal";
      const commit = () => { if (i.value !== value) onset(i.value); };
      i.onchange = commit; i.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); commit(); } else if (e.key === "Escape") { e.stopPropagation(); i.value = value; i.blur(); } };
      form.push(K.propRow(label, box)); return i;
    };
    const length = (key, label, value, blank) => text(key, label, show(value || (blank ? null : 0)), v => {
      const mm = v.trim() === "" ? null : parse(v);
      if (mm != null && Number.isNaN(mm)) { say("Enter a length" + (blank ? ", or leave it blank." : "."), true); paint(); return; }
      set(key, label)(mm);
    }, blank, unit());
    const onOff = (key, label, value) => { const box = K.switchRow(label, {checked: value, hideLabel: true, onChange: set(key, label)}); box.querySelector("input").dataset.key = key; form.push(K.propRow(label, box)); };
    text("name", word("pours.f.name"), r.name, v => set("name", word("pours.f.name"))(v));
    if (!r.cutout) {
      const nets = new Set([""]);
      for (const i of doc.items) { if (i.net) nets.add(i.net); for (const n of Object.values(i.pinNets || {})) if (n) nets.add(n); }
      nets.add(r.net);
      select("net", word("pours.f.net"), [...nets].sort((a, b) => a.localeCompare(b, undefined, {numeric: true})).map(n => [n, n || word("pours.no_net")]), r.net);
    }
    let layers = ["Top", "Bottom"];
    try { layers = host.copperLayers?.() || G.WaffleStackup?.copperLayers(doc, host.defs()) || layers; } catch { /* default */ }
    const layerOpts = layers.map(k => [k, k]);
    if (r.cutout) layerOpts.push(["Multi", t("pours.all_copper")]);
    if (!layerOpts.some(([v]) => v === r.layer)) layerOpts.push([r.layer, r.layer]);
    select("layer", word("pours.f.layer"), layerOpts, r.layer);
    if (!r.cutout) {
      length("clearance", word("pours.f.clearance"), r.clearance, word("pours.f.rules"));
      select("connectStyle", word("pours.f.connect"), STYLES.map(s => [s, word("pours.style." + s)]), r.connectStyle);
      select("fill", word("pours.f.fill"), FILLS.map(f => [f, word("pours.fill." + f)]), r.fill);
      onOff("removeIslands", word("pours.f.dead"), r.removeIslands);
      text("islandArea", word("pours.f.island_area"), r.islandArea ? String(U().fromMm2(r.islandArea, unit())) : "", v => set("islandArea", word("pours.f.island_area"))(v.trim() === "" ? 0 : U().toMm2(parseFloat(v), unit())), "0", unit() + "²");
      const neck = length("neckWidth", word("pours.f.necks"), r.neckWidth || null, word("pours.f.off"));
      if (r.fill !== "solid") neck.disabled = true;
      length("arcApproximation", word("pours.f.arc"), r.arcApproximation);
      length("minWidth", word("pours.f.min_prim"), r.minWidth);
    }
    onOff("locked", t("pours.f.locked"), r.locked);
    const actions = [];
    if (!r.cutout) {
      const properties = btn(t("pours.properties"), () => {
        const p = boardDoc()?.items.find(i => i.id === r.id);
        if (p) WafflePolygonPourUI.openOn(host, {polygon: p});
      });
      const rep = btn(t(r.state === "failed" ? "pours.retry" : "pours.repour"), () => doRepour([r.id])); rep.disabled = !r.enabled;
      actions.push(rep, r.enabled ? btn(t("pours.shelve"), () => doShelve([r.id], true)) : btn(t("pours.restore"), () => doShelve([r.id], false)));
      const up = btn(t("pours.up"), () => change(t("pours.said.order"), (d, touched) => move(d, [r.id], -1, touched))), down = btn(t("pours.down"), () => change(t("pours.said.order"), (d, touched) => move(d, [r.id], 1, touched)));
      up.disabled = r.priority === 1; down.disabled = r.priority === rowsNow.filter(x => !x.cutout).length;
      const more = K.menuButton(t("pours.more"), [up, down, properties], {variant:"secondary", size:"md"});
      more.setAttribute("aria-label", t("pours.more_selected", {name:nameOf(r)}));
      actions.push(more);
    }
    const bar = actions.length ? [K.toolbar(actions, {label: t("pours.selected")})] : [];
    ui.detail.replaceChildren(K.section(t("pours.selected") + ": " + nameOf(r), {}, ...bar, ...form));
  }
  function keys(e) {
    if (e.target !== ui.list) return;
    const step = {ArrowDown: 1, ArrowUp: -1}[e.key];
    if (step) {
      e.preventDefault();
      const i = rowsNow.findIndex(r => selected.has(r.id)), j = Math.max(0, Math.min(rowsNow.length - 1, i < 0 ? 0 : i + step));
      if (e.altKey && i >= 0) { change(t("pours.said.order"), (d, touched) => move(d, [...selected], step, touched)); return; }
      if (rowsNow[j]) select([rowsNow[j].id], false);
    } else if (e.key === "Enter" && selected.size) { e.preventDefault(); select([...selected], true); }
    else if (e.key === "Escape") { e.preventDefault(); host.canvas?.()?.focus?.(); }
  }
  function schedule() { if (!panel || panel.hidden || timer) return; timer = setTimeout(() => { if (!busy) paint(); else timer = 0; }, 150); }
  // A pour selected on the board: its row is highlighted (other objects leave the list's selection).
  function boardSelection() {
    if (!panel || panel.hidden) return;
    const ids = (host.selection?.() || []).filter(id => rowsNow.some(r => r.id === id));
    if (!ids.length || ids.length === selected.size && ids.every(id => selected.has(id))) return;
    selected.clear(); for (const id of ids) selected.add(id);
    syncSelection(); paintDetail();
  }
  function toggle(show) {
    if (!panel && !build()) return false;
    const on = show ?? panel.hidden;
    panel.hidden = !on;
    if (on && !G.WaffleDock) document.body.classList.remove("hide-right");
    G.WaffleNavCommon?.setChecked?.("pour-manager", on);
    if (on) {
      if (!boardDoc()) {
        const p = host.project?.(), b = p && G.Waffle.currentBoard(p);
        if (b) host.selectDocument?.(b.id);
      }
      for (const id of host.selection?.() || []) if ((boardDoc()?.items || []).some(i => i.id === id && i.kind === "polygon")) selected.add(id);
      paint(); ui.list.focus({preventScroll: true});
    } else host.canvas?.()?.focus?.();
    return on;
  }
  function attach(h) {
    if (host === h) return;
    host = h;
    h.registerAction?.("pour-manager", () => { try { toggle(); } catch (e) { h.info?.(e.message); } });
    for (const ev of ["change", "document", "replace"]) h.on?.(ev, schedule);
    h.on?.("selection", boardSelection);
  }
  if (typeof document !== "undefined" && G.WaffleNavCommon?.ready) G.WaffleNavCommon.ready(attach);

  return Object.freeze({toggle: (h, on) => { if (h) attach(h); return toggle(on); }, open: ctx => { if (ctx?.host) attach(ctx.host); return toggle(true); }, isOpen: () => !!panel && !panel.hidden, attach});
})();
