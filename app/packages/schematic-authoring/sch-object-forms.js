"use strict";

// Sheet symbols, sheet entries and free text open a form only when their placement needs input.
globalThis.WaffleSchObjectForms = (() => {
  // A small modal form. fields: [{key,label,value,options?,type?}]. Resolves values or null. ok names the result
  // (Place while placing, Add for an entry).
  function ask(ctx, title, fields, {quick = null, note = "", ok: okLabel = "Place"} = {}) {
    const {el, button} = ctx, current = WaffleProjectSession.capture(ctx, {document:true, object:false});
    return new Promise(resolve => {
      const d = el("dialog", null, "message-dialog sch-ask"); d.setAttribute("aria-label", title);
      const form = el("form"); form.method = "dialog"; form.append(el("h2", title));
      if (note) form.append(el("p", note, "side-note"));
      const inputs = {};
      let settled = false;
      // Settle directly from the buttons; the close event (Escape) only cancels.
      const done = value => {
        if (settled) return; settled = true;
        if (d.open) d.close();
        d.remove();
        if (!current()) return resolve(null);
        resolve(value); ctx.canvas?.focus?.();
      };
      if (quick) {
        const row = el("div", null, "sch-quick");
        for (const q of quick) {const b = button(q.label, () => done(q.values)); b.title = q.title || q.label; row.append(b);}
        form.append(row);
      }
      for (const f of fields) {
        const l = el("label", null, "field-row"); l.append(el("span", f.label));
        let input;
        if (f.options) {input = el("select"); for (const [v, t] of f.options) input.add(new Option(t, v));}
        else if (f.type === "textarea") {input = el("textarea"); input.rows = 4;}
        else {input = el("input"); input.type = f.type || "text"; input.autocomplete = "off"; input.spellcheck = false;}
        if (f.required) {input.required = true; input.pattern = ".*\\S.*";}
        if (f.maxLength) input.maxLength = f.maxLength;
        if (f.type === "checkbox") input.checked = !!f.value; else input.value = f.value ?? "";
        input.setAttribute("aria-label", f.label); inputs[f.key] = input; l.append(input); form.append(l);
      }
      const ok = el("button", okLabel, "is-primary"); ok.type = "submit";
      const actions = el("div", null, "work-actions"); actions.append(button("Cancel", () => done(null)), ok);
      form.append(actions); d.append(form); document.body.append(d);
      form.onsubmit = e => {
        e.preventDefault(); const result = {};
        for (const [k, input] of Object.entries(inputs)) result[k] = input.type === "checkbox" ? input.checked : input.value.trim();
        done(result);
      };
      d.onclose = () => done(null);
      const initialFocus = Object.values(inputs)[0] || d.querySelector("button");
      globalThis.WaffleShell?.adoptDialog?.(d, {title:form.firstElementChild, body:form, actions, initialFocus});
      d.showModal(); initialFocus?.focus();
      if (initialFocus?.tagName === "INPUT") initialFocus.select(); // typing replaces the suggested text
    });
  }
  async function sheetSymbol(c, begin) {
    const A = globalThis.Waffle, schematics = c.project().documents.filter(d => d.kind === "schematic"), others = schematics.filter(d => d.id !== c.doc().id);
    const r = await ask(c, "Place sheet symbol", [
      {key:"name", label:"Designator", value:"U_" + (others[0]?.name || "Sheet").replace(/\s+/g, "_")},
      {key:"sheet", label:"Child sheet", value:others[0]?.id || "*new", options:[...others.map(d => [d.id, d.name]), ["*new", "New sheet…"]]},
      {key:"newName", label:"New sheet name", value:"Sheet " + (schematics.length + 1)}
    ], {note:"Use Repeat(CH,1,4) as the designator for a multi-channel symbol. Entries are created from the child sheet's ports."});
    if (!r) return;
    const doc = c.doc(), project = c.project();
    let child = A.childSheet(project, doc, {sheet:r.sheet});
    if (r.sheet === "*new" || !child) {
      child = A.projectSheet(project, r.newName || "Sheet", doc);
      if (c.edit(() => project.documents.push(child), undefined, [{doc:child, items:[], fields:true}]) === false) return;
    }
    begin("sheetsymbol", {name:r.name || "U_" + child.name, sheet:child.id}, "Click to place the sheet symbol for " + child.name + ".");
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
    const {edgeAt, portsOf, IO, fitSymbol, entryPort} = globalThis.WaffleSchObjects;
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
    const touched = [];
    ctx.edit(() => {symbol.entries.push({id:A.id(), name:r.name, side:where.side, offset:where.offset, io:IO.includes(r.io) ? r.io : "unspecified"}); fitSymbol(symbol, {doc, defs:ctx.defs?.(), touched});}, undefined, () => [{doc, items:touched}]);
    ctx.info("Entry " + r.name + " added to " + symbol.name + ".");
  }
  async function harnessConnector(c, begin) {
    const H = globalThis.WaffleSchHarness;
    const presets = Object.entries(H?.PRESETS || {SPI: ["SCK", "MOSI", "MISO", "CS"], I2C: ["SCL", "SDA"], UART: ["TX", "RX"]});
    const quick = presets.map(([name, entries]) => ({label: name, values: {harnessType: name, entries: entries.join(", "), side: "right"}}));
    const r = await ask(c, "Place harness connector", [
      {key: "harnessType", label: "Harness type", value: "SPI", required: true},
      {key: "entries", label: "Entries (comma-separated)", value: "SCK, MOSI, MISO, CS"},
      {key: "side", label: "Harness pin side", value: "right", options: [["right", "Right"], ["left", "Left"], ["top", "Top"], ["bottom", "Bottom"]]}
    ], {quick, note: "Choose a preset or enter a harness type and signal names. Connect matching harness connectors with a Signal Harness."});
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
      {key: "harnessType", label: "Nested harness type (optional)", value: ""}
    ], {ok: "Add"});
    if (!r?.name) return;
    doc = ctx.doc(); conn = doc.items.find(i => i.id === conn.id);
    if (!conn) return;
    if ((conn.entries || []).some(e => e.side === where.side && Math.abs(e.offset - where.offset) < 1e-6)) { ctx.info("An entry already sits there."); return; }
    ctx.edit(() => {
      (conn.entries ||= []).push({id: A.id(), name: r.name, side: where.side, offset: where.offset, ...(r.harnessType ? {harnessType: r.harnessType} : {})});
      H.fitConnector(conn, {doc, defs: ctx.defs?.()});
    }, "Add harness entry", [conn]);
    ctx.info("Harness entry " + r.name + " added to " + conn.harnessType + ".");
  }
  return {ask, sheetSymbol, sheetEntry, harnessConnector, harnessEntry};
})();
