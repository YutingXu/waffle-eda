"use strict";

// Sheet symbols, sheet entries and free text open a form only when their placement needs input.
globalThis.WaffleSchObjectForms = (() => {
  // A small form. fields: [{key,label,value,options?,type?}]. Resolves values or null. ok names the result (Place while
  // placing, Add for an entry). quick: presets that answer the form at once.
  async function ask(ctx, title, fields, {quick = null, note = "", ok = "Place"} = {}) {
    const K = globalThis.WaffleUIKit, current = WaffleProjectSession.capture(ctx, {document:true, object:false});
    const inputs = {}, body = K.el("div");
    let answer = null;
    for (const f of fields) {
      const input = inputs[f.key] = f.options ? K.select(f.options, {value:f.value}) : f.type === "textarea" ? K.el("textarea", "ui-field") : K.field({value:f.value ?? "", placeholder:f.placeholder});
      if (f.type === "textarea") {input.rows = 4; input.value = f.value ?? "";}
      if (!f.options) {input.autocomplete = "off"; input.spellcheck = false;}
      if (f.required) {input.required = true; input.pattern = ".*\\S.*";}
      if (f.maxLength) input.maxLength = f.maxLength;
      body.append(K.propRow(f.label, input, {top:f.type === "textarea"}));
    }
    const presets = quick && K.toolbar(quick.map(q => K.button(q.label, {size:"sm", run:() => {answer = q.values; dialog.close();}})), {label:"Presets", wrap:true});
    const first = Object.values(inputs)[0];
    const dialog = WaffleShell.dialog({title, size:"small", labelWidth:120, form:true, className:"sch-ask", initialFocus:first,
      body:[note && K.el("p", "ui-section-note", note), presets, body],
      actions:[{label:"Cancel", role:"dismiss"}, {label:ok, role:"primary", run:() => {
        const empty = Object.values(inputs).find(input => !input.checkValidity());
        if (empty) {empty.reportValidity(); return false;}
        answer = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value.trim()]));
      }}]});
    if (first.matches("input")) first.select(); // typing replaces the suggested text
    await dialog.done;
    if (!current()) return null;
    ctx.canvas?.focus?.();
    return answer;
  }
  async function sheetSymbol(c, begin) {
    const A = globalThis.Waffle, sheets = A.everyDocument(c.project()).filter(d => d.kind === "schematic"), others = sheets.filter(d => d.id !== c.doc().id);
    const r = await ask(c, "Place sheet symbol", [
      {key:"name", label:"Designator", value:"U_" + (others[0]?.name || "Sheet").replace(/\s+/g, "_")},
      {key:"sheet", label:"Child sheet", value:others[0]?.id || "*new", options:[...others.map(d => [d.id, d.name]), ["*new", "New sheet…"]]},
      {key:"newName", label:"New sheet name", value:"Sheet " + (sheets.length + 1)}
    ], {note:"Use Repeat(CH,1,4) as the designator for a multi-channel symbol. Entries are created from the child sheet's ports."});
    if (!r) return;
    // Read after the answer: another window's edit can have replaced both. A new sheet joins the project in the edit that places its symbol.
    const doc = c.doc(), project = c.project(), sheet = A.childSheet(project, doc, r), created = sheet ? null : A.projectSheet(project, r.newName || "Sheet", doc), child = sheet || created;
    begin("sheetsymbol", {name:r.name || "U_" + child.name, sheet:child.id, created}, "Click to place the sheet symbol for " + child.name + ".");
  }
  function borderTarget(doc, kind, edgeAt, ctx, p) {
    const tol = 6 / (ctx.view?.scale?.() || 4);
    for (const i of doc.items) {
      if (i.kind !== kind || p[0] < i.x - tol || p[0] > i.x + i.w + tol || p[1] < i.y - tol || p[1] > i.y + i.h + tol) continue;
      const where = edgeAt(i, p);
      if (where.distance <= Math.max(tol, .3)) return {item: i, where};
    }
    return null;
  }
  async function sheetEntry(ctx, p) {
    const A = globalThis.Waffle;
    let doc = ctx.doc();
    const {edgeAt, portsOf, IO, fitSymbol, entryPort, editEntries} = globalThis.WaffleSchObjects;
    const hit = borderTarget(doc, "sheetsymbol", edgeAt, ctx, p);
    if (!hit) {ctx.info("Click on the border of a sheet symbol."); return;}
    const {where} = hit;
    let symbol = hit.item;
    const child = A.childSheet(ctx.project(), doc, symbol);
    const free = portsOf(child).filter(q => !symbol.entries.some(e => entryPort(e.name) === q.name));
    const r = await ask(ctx, "Add sheet entry", [
      {key:"name", label:"Name", value:free[0]?.name || "ENTRY"},
      {key:"io", label:"I/O type", value:free[0]?.io || "unspecified", options:IO.map(v => [v, v[0].toUpperCase() + v.slice(1)])}
    ], {ok:"Add", note:free.length ? "Child ports without an entry: " + free.map(q => q.name).join(", ") : "Name the entry after a port on " + (child?.name || "the child sheet") + "."});
    if (!r?.name) return;
    doc = ctx.doc(); symbol = doc.items.find(i => i.id === symbol.id);
    if (!symbol) return;
    if (symbol.entries.some(e => e.side === where.side && Math.abs(e.offset - where.offset) < 1e-6)) {ctx.info("An entry already sits there."); return;}
    if (editEntries(ctx, symbol, () => {
      symbol.entries.push({id:A.id(), name:r.name, side:where.side, offset:where.offset, io:IO.includes(r.io) ? r.io : "unspecified"});
      fitSymbol(symbol);
    })) ctx.info("Entry " + r.name + " added to " + symbol.name + ".");
  }
  async function harnessConnector(c, begin) {
    const H = globalThis.WaffleSchHarness;
    const presets = Object.entries(H?.PRESETS || {SPI: ["SCK", "MOSI", "MISO", "CS"], I2C: ["SCL", "SDA"], UART: ["TX", "RX"]});
    const quick = presets.map(([name, entries]) => ({label: name, values: {harnessType: name, entries: entries.join(", "), side: "right"}}));
    const r = await ask(c, "Place harness connector", [
      {key: "harnessType", label: "Harness type", value: "SPI", required: true},
      {key: "entries", label: "Entries", value: "SCK, MOSI, MISO, CS"},
      {key: "side", label: "Harness pin side", value: "right", options: [["right", "Right"], ["left", "Left"], ["top", "Top"], ["bottom", "Bottom"]]}
    ], {quick, note: "Choose a preset or enter a harness type and its signal names, separated by commas. Connect matching harness connectors with a signal harness."});
    if (!r?.harnessType) return;
    const entries = String(r.entries || "").split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);
    begin("harnessconnector", {harnessType: r.harnessType, side: r.side || "right", entries}, "Click to place " + r.harnessType + " harness connector.");
  }
  async function harnessEntry(ctx, p) {
    const A = globalThis.Waffle, H = globalThis.WaffleSchHarness;
    let doc = ctx.doc();
    if (!H) return;
    const hit = borderTarget(doc, "harnessconnector", H.edgeAt, ctx, p);
    if (!hit) { ctx.info("Click on the border of a harness connector."); return; }
    const {where} = hit;
    let conn = hit.item;
    const r = await ask(ctx, "Add harness entry", [
      {key: "name", label: "Signal name", value: "SIG" + ((conn.entries?.length || 0) + 1), required: true},
      {key: "harnessType", label: "Nested harness type", value: "", placeholder: "Optional"}
    ], {ok: "Add"});
    if (!r?.name) return;
    doc = ctx.doc(); conn = doc.items.find(i => i.id === conn.id);
    if (!conn) return;
    if ((conn.entries || []).some(e => e.side === where.side && Math.abs(e.offset - where.offset) < 1e-6)) { ctx.info("An entry already sits there."); return; }
    if (globalThis.WaffleSchObjects.editEntries(ctx, conn, () => {
      (conn.entries ||= []).push({id: A.id(), name: r.name, side: where.side, offset: where.offset, ...(r.harnessType ? {harnessType: r.harnessType} : {})});
      H.fitConnector(conn);
    }, "Add harness entry")) ctx.info("Harness entry " + r.name + " added to " + conn.harnessType + ".");
  }
  return {ask, sheetSymbol, sheetEntry, harnessConnector, harnessEntry};
})();
