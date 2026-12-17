"use strict";
// Layer sets (Altium's layer sets): named layer-visibility presets for a board.
// Built in: All layers, Signal layers, Plane layers, Non-signal layers, Mechanical layers.
// Custom sets are saved with the board as doc.layerSets = [{name, shown:[layer, ...]}].
//
// The PCB layer bar (pcb-layer-bar.js) offers these sets and loads their editor on a selection.
//
// Headless API (pure):
//   WaffleLayerSets.layers(doc, defs, copper?)  -> {copper:[{key, type}], other:[key]}
//   WaffleLayerSets.shown(doc, defs, setId)      -> layer keys visible in that set
//   WaffleLayerSets.validate(list)               -> list (throws on a bad doc.layerSets)
globalThis.WaffleLayerSets = (() => {
  const MAX_SETS = 32, MAX_NAME = 60;
  const BUILTIN = [["all", "All layers"], ["signal", "Signal layers"], ["plane", "Plane layers"], ["nonsignal", "Non-signal layers"], ["mech", "Mechanical layers"]];
  const STANDARD = ["Silk", "Bottom silk", "Top mask", "Bottom mask", "Top paste", "Bottom paste", "Mechanical", "Keepout", "Multi"];
  const isMech = k => /mech|keep-?out|outline|dimension|assembly|courtyard|fab/i.test(k);
  const validName = s => typeof s === "string" && !!s.trim() && s === s.trim() && s.length <= MAX_NAME && !/[\u0000-\u001f]/.test(s);
  function validate(list) {
    if (!Array.isArray(list) || list.length > MAX_SETS) throw Error("Layer sets must be a list of at most " + MAX_SETS + ".");
    const names = new Set();
    for (const s of list) {
      if (!s || typeof s !== "object" || !validName(s.name) || names.has(s.name.toLowerCase()) || !Array.isArray(s.shown) || s.shown.length > 300 || !s.shown.every(k => typeof k === "string" && k.length <= 64))
        throw Error("A layer set is malformed.");
      names.add(s.name.toLowerCase());
    }
    return list;
  }
  const custom = doc => Array.isArray(doc?.layerSets) ? doc.layerSets.filter(s => s && validName(s.name) && Array.isArray(s.shown)) : [];
  // What saving, renaming or deleting a set changes, for the undo journal: the board's list of sets.
  const SETS = d => [{doc:d, items:[], fields:["layerSets"]}];
  // Board layers: copper with its stack-up type (Signal / Plane) and every non-copper layer used.
  function layers(doc, defs, copperKeys) {
    let copper = [];
    try {
      const st = globalThis.WaffleStackup?.get?.(doc, defs);
      if (st?.layers) copper = st.layers.filter(l => l.key && (l.type === "Signal" || l.type === "Plane")).map(l => ({key:l.key, type:l.type}));
    } catch {copper = [];}
    const keys = copperKeys || copper.map(c => c.key);
    if (!copper.length || copperKeys) {const t = new Map(copper.map(c => [c.key, c.type])); copper = keys.map(k => ({key:k, type:t.get(k) || "Signal"}));}
    const isCopper = new Set(copper.map(c => c.key)), other = new Set(STANDARD);
    const add = k => {if (k && !isCopper.has(k) && !/^(Top|Bottom|Inner \d+)$/.test(k)) other.add(k);};
    for (const i of doc.items) {
      add(i.layer);
      if (i.kind === "part") {const g = Waffle.placedFootprint(defs, i, doc); for (const p of [...(g?.shapes || []), ...(g?.pads || [])]) add(p.layer);}
    }
    return {copper, other:[...other]};
  }
  function shown(doc, defs, id, copperKeys) {
    const L = layers(doc, defs, copperKeys), cu = L.copper, all = [...cu.map(c => c.key), ...L.other];
    if (id.startsWith("custom:")) {const s = custom(doc).find(x => x.name === id.slice(7)); return s ? s.shown.filter(k => all.includes(k)) : null;}
    switch (id) {
      case "all": return all;
      case "signal": return [...cu.filter(c => c.type === "Signal").map(c => c.key), "Multi"];
      case "plane": return [...cu.filter(c => c.type === "Plane").map(c => c.key), "Multi"];
      case "nonsignal": return L.other.slice();
      case "mech": return L.other.filter(isMech);
    }
    return null;
  }
  const label = id => BUILTIN.find(b => b[0] === id)?.[1] || (id.startsWith("custom:") ? id.slice(7) : id);

  // ------------------------------------------------------------------ UI
  let host = null;
  const active = new Map();   // board id -> set id (view state, not saved)
  function universe() {const d = host.doc(); return layers(d, host.defs(), host.copperLayers?.());}
  // Hide everything outside the set. The current copper layer stays visible (it is the
  // drawing layer), so a set without copper still leaves one routable layer.
  function applySet(id) {
    const d = host.doc();
    if (d.kind !== "pcb") {host.info("Layer sets apply to board layouts."); return false;}
    const want = shown(d, host.defs(), id, host.copperLayers?.());
    if (!want) {host.info("No layer set " + label(id) + "."); return false;}
    const U = universe(), keep = new Set(want), hidden = host.hiddenLayers();
    const cur = host.activeLayer?.();
    if (cur && !keep.has(cur) && !want.some(k => U.copper.some(c => c.key === k))) keep.add(cur);
    if (!U.copper.some(c => keep.has(c.key)) && U.copper[0]) keep.add(U.copper[0].key);
    for (const k of [...U.copper.map(c => c.key), ...U.other]) {if (keep.has(k)) hidden.delete(k); else hidden.add(k);}
    active.set(d.id, id);
    refresh();
    host.info("Layer set: " + label(id) + " · " + keep.size + " layers shown");
    return true;
  }
  function refresh() {
    try {globalThis.dispatchEvent?.(new Event("atrium-pcb-appearance"));} catch {host.redraw();}
  }
  function currentShown() {
    const U = universe(), hidden = host.hiddenLayers();
    return [...U.copper.map(c => c.key), ...U.other].filter(k => !hidden.has(k));
  }
  // Why a set cannot take a name: a new set replaces a saved set of the same name; a renamed one (from) does not.
  function refusal(d, name, from) {
    if (!validName(name)) return "Give the layer set a name (up to " + MAX_NAME + " characters).";
    if (BUILTIN.some(b => b[1].toLowerCase() === name.toLowerCase())) return name + " is a built-in layer set.";
    if (from != null && custom(d).some(s => s.name.toLowerCase() === name.toLowerCase() && s.name !== from)) return "A layer set named " + name + " already exists.";
    return "";
  }
  function saveAs(name) {
    const d = host.doc(); name = String(name || "").trim();
    const why = refusal(d, name);
    if (why) throw Error(why);
    const list = custom(d).filter(s => s.name !== name);
    if (list.length >= MAX_SETS) throw Error("A board keeps at most " + MAX_SETS + " layer sets.");
    const set = {name, shown:currentShown()};
    host.edit(() => {d.layerSets = [...list, set];}, undefined, SETS(d));
    active.set(d.id, "custom:" + name);
    refresh();
    host.info("Saved layer set " + name + " (" + set.shown.length + " layers)");
  }
  function remove(name) {
    const d = host.doc(), list = custom(d).filter(s => s.name !== name);
    host.edit(() => {if (list.length) d.layerSets = list; else delete d.layerSets;}, undefined, SETS(d));
    if (active.get(d.id) === "custom:" + name) active.delete(d.id);
    refresh();
  }
  function rename(from, to) {
    const d = host.doc(); to = String(to || "").trim();
    const why = refusal(d, to, from);
    if (why) throw Error(why);
    host.edit(() => {d.layerSets = custom(d).map(s => s.name === from ? {...s, name:to} : s);}, undefined, SETS(d));
    if (active.get(d.id) === "custom:" + from) active.set(d.id, "custom:" + to);
    refresh();
  }
  // Layer sets dialog: show a set, save the layers shown now as a set, rename or delete saved sets (the row's menu).
  // Resolves with the dialog; null on a document that is not a board.
  function manage(saveNow) {
    if (host.doc().kind !== "pcb") {host.info("Open a board layout to use layer sets."); return null;}
    return WaffleLazy.need("WaffleUIKit").then(K => open(K, saveNow));
  }
  function open(K, saveNow) {
    const list = K.list([], {label:"Layer sets"});
    let dlg = null;
    const status = message => dlg.update({status:message ? K.statusLine(message, {tone:"danger"}) : null});
    const safe = fn => (...a) => {try {status(""); fn(...a);} catch (e) {status(e.message);}};
    const rowOf = id => [...list.children].find(r => r.dataset.id === id);
    function paint(focusId) {
      const d = host.doc(), cur = active.get(d.id);
      const sets = [...BUILTIN.map(([id, name]) => ({id, name, meta:"Built in"})), ...custom(d).map(s => ({id:"custom:" + s.name, name:s.name, meta:s.shown.length + " layers"}))];
      list.replaceChildren(...sets.map(s => {
        const saved = s.id.startsWith("custom:");
        const row = K.row({title:s.name, meta:s.meta, selected:s.id === cur,
          menu:saved ? () => [{label:"Rename…", run:() => renameRow(row, s.name)}, "-", {label:"Delete", run:safe(() => {remove(s.name); paint();})}] : null});
        row.dataset.id = s.id;
        row.tabIndex = -1;
        row.addEventListener("click", safe(() => {if (!("editing" in row.dataset) && applySet(s.id)) paint(s.id);}));
        return row;
      }));
      const home = rowOf(focusId) || rowOf(cur) || list.firstElementChild;
      home.tabIndex = 0;
      if (focusId) home.focus();
    }
    // The list is one tab stop: arrows, Home and End move through the sets; Enter or Space shows one.
    list.addEventListener("keydown", e => {
      const rows = [...list.children], at = rows.indexOf(e.target);
      if (at < 0) return;
      if (e.key === "Enter" || e.key === " ") {e.preventDefault(); e.target.click(); return;}
      const to = e.key === "ArrowDown" ? at + 1 : e.key === "ArrowUp" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : null;
      if (to == null) return;
      e.preventDefault();
      const next = rows[Math.max(0, Math.min(rows.length - 1, to))];
      for (const r of rows) r.tabIndex = r === next ? 0 : -1;
      next.focus();
    });
    async function renameRow(row, name) {
      const to = await K.nameRow(row, {label:"Layer set name", validate:to => refusal(host.doc(), to, name)});
      if (to && to !== name) safe(() => {rename(name, to); paint("custom:" + to);})();
    }
    // The + names a new row in place; the name saves the layers shown now under it.
    async function add() {
      const d = host.doc(), taken = n => custom(d).some(s => s.name.toLowerCase() === "layer set " + n);
      let n = custom(d).length + 1;
      while (taken(n)) n++;
      const row = K.row({title:""});
      list.append(row);
      const name = await K.nameRow(row, {value:"Layer set " + n, label:"Name for the layers shown now", validate:name => refusal(d, name)});
      row.remove();
      if (name) safe(() => {saveAs(name); paint("custom:" + name);})();
      else plus.focus();
    }
    const plus = K.iconButton("plus", "Save the layers shown now", {size:"sm", run:add});
    paint();
    dlg = WaffleShell.dialog({title:"Layer sets", size:"small", frame:"banded",
      body:[K.el("p", null, "Show a named group of layers. Save the layers shown now as a set; sets are stored with the board."), K.section("Sets", {quiet:true, actions:[plus]}, list)],
      initialFocus:() => list.querySelector('[tabindex="0"]'), onClose:() => host.canvas()?.focus()});
    if (saveNow) add();
    return dlg;
  }
  // A choice from the layer bar's picker: "all", "signal", ..., "custom:Name", "save", "manage".
  function choose(value) {
    if (!host) return false;
    if (value === "manage") return !!manage(false);
    if (value === "save") return !!manage(true);
    return applySet(value);
  }
  function attach(h) {
    host = h;
    host.registerAction("layer-sets", () => manage(false));
  }
  if (typeof document !== "undefined") globalThis.WaffleNavCommon?.ready(attach);
  return {BUILTIN, layers, shown, validate, label, choose, applySet, saveAs, remove, rename, manage, attach, active:id => active.get(id)};
})();
