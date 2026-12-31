"use strict";
// Related components (Altium "Related Components"): a library part names its alternates (parts
// that can replace it) and its associated hardware (heatsinks, sockets, screws, mating
// connectors: parts fitted with it). Design › Library › Related components…, MCP
// related_components. Stored on the library part (format 1.3), optional:
//   def.related = [{kind:"alternate"|"associated", def?, mpn?, manufacturer?, qty?, note?}]
// An entry names a library part (def, by id) or an orderable part (mpn). qty is per placed part
// (associated hardware only). Older builds keep the field unchanged (unknown part fields stay).
globalThis.WaffleRelated = (() => {
  const KINDS = ["alternate", "associated"], MAX = 50;
  const KIND_NAMES = {alternate: "Alternate", associated: "Associated hardware"};
  const fail = m => { throw Error(m); };
  const str = (v, n) => typeof v === "string" && v.length <= n && !/[\u0000-\u001f]/.test(v);
  const plain = o => o !== null && typeof o === "object" && !Array.isArray(o);
  const libOf = p => Array.isArray(p?.library) ? p.library : fail("The project has no library.");
  const defOf = (p, id) => libOf(p).find(d => d.id === id || d.name === id) || fail("The library has no part " + id + ".");
  // A clean copy of one entry; throws on anything unexpected.
  function clean(e, p, owner) {
    if (!plain(e)) fail("A related component must be an object.");
    for (const k of Object.keys(e)) if (!["kind", "def", "mpn", "manufacturer", "qty", "note"].includes(k)) fail("A related component has the unsupported setting " + k + ".");
    if (!KINDS.includes(e.kind)) fail("A related component is an alternate or associated hardware.");
    const out = {kind: e.kind};
    if (e.def != null) {
      if (!str(e.def, 256) || !e.def) fail("A related component names a library part by its ID.");
      if (p) { const d = defOf(p, e.def); if (d.id === owner) fail("A part cannot be related to itself."); out.def = d.id; } else out.def = e.def;
    }
    if (e.mpn != null && e.mpn !== "") { if (!str(e.mpn, 120)) fail("The part number is too long."); out.mpn = e.mpn.trim(); }
    if (!out.def && !out.mpn) fail("A related component needs a library part or a manufacturer part number.");
    if (e.manufacturer != null && e.manufacturer !== "") { if (!str(e.manufacturer, 120)) fail("The manufacturer name is too long."); out.manufacturer = e.manufacturer.trim(); }
    if (e.qty != null) { if (e.kind !== "associated" || !Number.isInteger(e.qty) || e.qty < 1 || e.qty > 1000) fail("Associated hardware takes a whole quantity from 1 to 1000."); out.qty = e.qty; }
    if (e.note != null && e.note !== "") { if (!str(e.note, 500)) fail("The note is too long."); out.note = e.note; }
    return out;
  }
  function validate(list, p, owner) {
    if (list == null) return [];
    if (!Array.isArray(list) || list.length > MAX) fail("A part has at most " + MAX + " related components.");
    const out = list.map(e => clean(e, p, owner)), seen = new Set();
    for (const e of out) { const k = e.kind + "|" + (e.def || "") + "|" + (e.mpn || "").toLowerCase(); if (seen.has(k)) fail("A related component is listed twice."); seen.add(k); }
    return out;
  }
  const label = (p, e) => { const d = e.def ? libOf(p).find(x => x.id === e.def) : null; return (d ? d.name : e.def || "") + (e.mpn ? (d || e.def ? " · " : "") + (e.manufacturer ? e.manufacturer + " " : "") + e.mpn : ""); };
  function list(p, id) {
    const d = defOf(p, id);
    return (Array.isArray(d.related) ? d.related : []).map((e, index) => ({index, ...e, label: label(p, e), missing: !!e.def && !libOf(p).some(x => x.id === e.def)}));
  }
  function set(p, id, entries) {
    const d = defOf(p, id), next = validate(entries, p, d.id);
    if (next.length) d.related = next; else delete d.related;
    globalThis.WaffleLibraryStore?.invalidate?.(d);
    return d;
  }
  const add = (p, id, e) => set(p, id, [...(defOf(p, id).related || []), e]);
  function remove(p, id, index) {
    const cur = [...(defOf(p, id).related || [])];
    if (!(index >= 0 && index < cur.length)) fail("No related component at that position.");
    cur.splice(index, 1);
    return set(p, id, cur);
  }
  // Parts that list this one as related (the reverse view: "used as alternate for …").
  const usedBy = (p, id) => libOf(p).filter(d => (d.related || []).some(e => e.def === id)).map(d => ({def: d.id, name: d.name, kinds: [...new Set(d.related.filter(e => e.def === id).map(e => e.kind))]}));
  // Associated hardware a board needs: per library part placed, qty × placements.
  function hardware(p, doc) {
    const count = new Map();
    for (const i of doc?.items || []) if (i.kind === "part" && i.def) count.set(i.def, (count.get(i.def) || 0) + 1);
    const out = [];
    for (const [defId, n] of count) {
      const d = libOf(p).find(x => x.id === defId);
      for (const e of d?.related || []) if (e.kind === "associated") out.push({for: d.name, item: label(p, e), def: e.def || null, mpn: e.mpn || null, qty: n * (e.qty || 1), ...(e.note ? {note: e.note} : {})});
    }
    return out;
  }
  // MCP related_components: {op: list|add|remove|set|hardware, part, entry?, entries?, index?, document_id?}
  function headless(p, a = {}, docOf) {
    const op = a.op || "list";
    if (op === "hardware") { const doc = docOf ? docOf(p, a, "pcb") : null; return {document_id: doc?.id || null, hardware: hardware(p, doc)}; }
    if (!a.part) fail("Name the library part (part).");
    if (op === "add") add(p, a.part, a.entry || fail("Give the entry to add."));
    else if (op === "remove") remove(p, a.part, a.index);
    else if (op === "set") set(p, a.part, a.entries || []);
    else if (op !== "list") fail("Unknown operation " + op + ".");
    const d = defOf(p, a.part);
    return {part: d.id, name: d.name, related: list(p, d.id).map(({index, label, missing, ...e}) => ({...e, label, ...(missing ? {missing} : {})})), used_by: usedBy(p, d.id)};
  }

  // ---------------------------------------------------------------- dialog
  // One library part's alternates and hardware over the form that adds one; Add keeps the dialog open, its result and
  // errors on the footer's status line. Enter in a field adds nothing, as on main (Add is no default action).
  let shown = null;
  async function open(host) {
    // The library edited is the one of the project and draft the dialog was asked for.
    const cmd = WaffleProjectSession.command(host, {document: false});
    const K = globalThis.WaffleUIKit || await WaffleLazy.need("WaffleUIKit");
    if (!cmd.isCurrent()) return null;
    const {project: p, doc} = cmd, sel = new Set(host.selection?.() || []);
    const placed = (doc?.items || []).find(i => sel.has(i.id) && i.kind === "part");
    let current = placed?.def || p.library[0]?.id || null;
    if (shown?.open) shown.close();
    const pick = K.select([...p.library].sort((a, b) => String(a.name).localeCompare(String(b.name))).map(x => [x.id, x.name]),
      {value: current || "", label: "Library part", onChange: v => { current = v; paint(); }});
    const kind = K.select(KINDS.map(k => [k, KIND_NAMES[k]]), {label: "Kind", onChange: () => syncQty()});
    const lib = K.select([["", "Part number only"], ...p.library.map(x => [x.id, x.name])], {label: "Related library part"});
    const text = (label, max) => { const f = K.field({label}); f.maxLength = max; return f; };
    const mpn = text("Manufacturer part number", 120), mfr = text("Manufacturer", 120), note = text("Note", 500);
    const qty = K.stepper({value: 1, min: 1, max: 1000, step: 1, label: "Quantity per part"});
    const syncQty = () => { qty.input.disabled = kind.value !== "associated"; };
    syncQty();
    const rows = WaffleNavCommon.el("div"), back = WaffleNavCommon.el("p");
    const say = (t, tone) => d.update({status: t ? K.statusLine(t, {tone}) : null});
    const edit = (change, done) => {
      try { if (cmd.edit(change, undefined, [{library: [current]}]) === false) { say(host.lastInfo(), "danger"); return false; } }
      catch (err) { say(err.message, "danger"); return false; }
      done(); return true;
    };
    function paint(focusAt) {
      back.textContent = "";
      if (!current) { rows.replaceChildren(K.empty({text: "The library is empty."})); return; }
      const items = list(cmd.project, current), removers = [];
      const groups = KINDS.map(k => [k, items.filter(e => e.kind === k)]).filter(([, mine]) => mine.length).map(([k, mine]) =>
        K.section(KIND_NAMES[k], {quiet: true}, K.list(mine.map(e => {
          const title = e.label + (e.qty > 1 ? " × " + e.qty : "") + (e.missing ? " (not in the library)" : "");
          const drop = K.iconButton("delete", "Remove " + title, {size: "sm", run: () => edit(() => remove(cmd.project, current, e.index), () => { paint(items.indexOf(e)); say("Removed."); })});
          removers.push(drop);
          return K.row({title, detail: e.note || "", role: "listitem", reveal: false, actions: [drop]});
        }), {role: "list", label: KIND_NAMES[k]})));
      rows.replaceChildren(...(groups.length ? groups : [K.empty({text: "No alternates or associated hardware yet."})]));
      // After a removal the focus stays in the list: the next row's Remove, or the library part when none is left.
      if (focusAt != null) (removers[Math.min(focusAt, removers.length - 1)] || pick).focus();
      const by = usedBy(cmd.project, current);
      back.hidden = !by.length;
      if (by.length) back.textContent = "Listed as related by: " + by.map(b => b.name + " (" + b.kinds.map(k => KIND_NAMES[k].toLowerCase()).join(", ") + ")").join(", ");
    }
    const addEntry = () => {
      const e = {kind: kind.value, ...(lib.value ? {def: lib.value} : {}), mpn: mpn.value, manufacturer: mfr.value, note: note.value,
        ...(kind.value === "associated" ? {qty: Math.max(1, Math.round(+qty.input.value || 1))} : {})};
      edit(() => add(cmd.project, current, e), () => { mpn.value = mfr.value = note.value = ""; lib.value = ""; paint(); say("Added."); });
      return false;
    };
    const d = shown = WaffleShell.dialog({title: "Related components", labelWidth: 160,
      body: [K.propRow("Library part", pick, {help: "Alternates can replace this part; associated hardware is fitted with it (heatsinks, sockets, screws, mating connectors)."}),
        K.section("Alternates and hardware", {quiet: true}, rows, back),
        K.section("Add a related component", {}, K.propRow("Kind", kind), K.propRow("Related library part", lib), K.propRow("Manufacturer part number", mpn),
          K.propRow("Manufacturer", mfr), K.propRow("Quantity per part", qty), K.propRow("Note", note))],
      actions: [{label: "Close", role: "dismiss"}, {label: "Add", role: "primary", default: false, run: addEntry}], initialFocus: pick});
    paint();
    return d;
  }
  function install(host) { host.registerAction?.("related-components", () => open(host)); }
  if (typeof document !== "undefined" && globalThis.WaffleNavCommon?.ready) WaffleNavCommon.ready(install);
  return Object.freeze({KINDS, validate, list, set, add, remove, usedBy, hardware, headless, open});
})();
