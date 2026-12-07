"use strict";
// Paste Special, Paste Array and Rubber Stamp (Edit menu; rubber stamp Ctrl/⌘+R), on
// schematics and boards. They place the editor clipboard through the editor's paste tool,
// so the copies float on the cursor until a click.
//
//   WafflePasteSpecial.build(project, doc, clip, defs, options) -> a paste plan
//     options: {designators:"reannotate"|"keep"|"increment", labels:"keep"|"increment",
//               step:1, keepNets:true, count:1, dx:0, dy:0}
// A plan is what WaffleEditSelection.prepare returns ({items, defs, bounds, commit(at)}):
// items are relative to the click point, commit adds them and returns their ids. Copy k
// (0-based) of an array sits at (k·dx, k·dy) and steps its names by (k + 1)·step.
globalThis.WafflePasteSpecial = (() => {
  const LABEL_KINDS = new Set(["netlabel", "port", "offsheet"]);
  const sig = def => {const {id, ...rest} = def || {}; return JSON.stringify(rest);};
  const step = (t, n) => globalThis.WaffleSchPlace ? WaffleSchPlace.increment(t, n) : String(t).replace(/(\d+)$/, d => String(Math.max(0, +d + n)));
  function nextFree(name, used, n = 1) {
    let t = String(name || "U1"); if (!/\d$/.test(t)) t += "1";
    for (let guard = 0; used.has(t.toUpperCase()) && guard < 100000; guard++) t = step(t, n > 0 ? n : 1);
    return t;
  }
  function build(project, doc, clip, defs, o = {}) {
    const ES = globalThis.WaffleEditSelection, A = globalThis.Waffle;
    if (!clip?.items?.length) throw Error("Copy or cut objects first, then paste them.");
    const count = Math.max(1, Math.min(500, Math.round(+o.count || 1))), inc = Number.isFinite(+o.step) && +o.step ? Math.round(+o.step) : 1;
    const mode = o.designators || "reannotate", dx = +o.dx || 0, dy = +o.dy || 0;
    const sourceItems = o.keepNets === false ? clip.items.filter(i => !A.isImplicitWire?.(i)) : clip.items;
    if (!sourceItems.length) throw Error("Copy or cut objects first, then paste them.");
    const fresh = {...clip, items:sourceItems, cut:false}, copies = [];
    for (let k = 0; k < count; k++) copies.push(ES.prepare(project, doc, fresh, defs));
    // Definitions new to this project: every copy uses the first copy's.
    const first = copies[0], firstNew = new Map();
    for (const [id, d] of first.defs) if (!defs.has(id)) firstNew.set(sig(d), id);
    const used = new Set();
    for (const d of project.documents) for (const i of d.items) if (i.kind === "part" && i.ref && !(doc.kind === "pcb" && d.kind !== "pcb")) used.add(i.ref.toUpperCase());
    const items = [];
    copies.forEach((sub, k) => {
      sub.items.forEach((item, j) => {
        const src = sourceItems[j];
        if (k && item.kind === "part" && !defs.has(item.def)) {const id = firstNew.get(sig(sub.defs.get(item.def))); if (id) item.def = id;}
        if (item.kind === "part" && src?.ref) {
          if (mode === "keep") item.ref = src.ref;
          else if (mode === "increment") item.ref = nextFree(step(src.ref, (k + 1) * inc), used, inc);
          else item.ref = nextFree((/^(.*?)\d+$/.exec(src.ref)?.[1] ?? src.ref.replace(/\?$/, "")) + "1", used);
          used.add(item.ref.toUpperCase());
        }
        if (o.labels === "increment" && LABEL_KINDS.has(item.kind) && typeof item.text === "string") item.text = step(src?.text ?? item.text, (k + 1) * inc);
        if (o.keepNets === false) {
          if (item.kind === "part" && item.pinNets) item.pinNets = {};
          if (typeof item.net === "string") item.net = "";
        }
        if (k && (dx || dy)) A.moveItem(item, k * dx, k * dy);
        items.push(item);
      });
    });
    const planDefs = first.defs;
    return {items, defs:planDefs, bounds:A.docBounds({...doc, outline:[], items}, planDefs), copies:count, commit(at) {
      first.commit(at);
      for (const sub of copies.slice(1)) for (const item of sub.items) {A.moveItem(item, at[0], at[1]); doc.items.push(item);}
      const selectable = items.filter(i => !A.isImplicitWire?.(i));
      return (selectable.length ? selectable : items).map(i => i.id);
    }};
  }

  // ------------------------------------------------------------------ editor glue
  const H = () => globalThis.WaffleNavHost;
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  let last = {designators:"reannotate", labels:"keep", step:1, keepNets:true, count:4, dx:null, dy:0};
  function clipboard() {
    const clip = H()?.clipboard?.();
    if (!clip) {H()?.info("Copy or cut objects first, then paste them.");return null;}
    if (clip.kind !== H().doc().kind) {H().info("The clipboard holds " + (clip.kind === "pcb" ? "board" : "schematic") + " objects: paste them into a " + (clip.kind === "pcb" ? "board layout." : "schematic sheet."));return null;}
    return clip;
  }
  function start(o, stamp = false) {
    const h = H(), clip = clipboard();
    if (!clip) return;
    const make = () => build(h.project(), h.doc(), clip, h.defs(), o);
    try {
      const plan = make();
      if (stamp) plan.again = () => {try {const p = make(); p.again = plan.again; return p;} catch (e) {h.info(e.message); return null;}};
      h.placePlan(plan);
      const shown = plan.items.filter(i => !globalThis.Waffle?.isImplicitWire?.(i)).length || plan.items.length;
      h.info(stamp ? "Rubber stamp: click to place a copy, again for the next; Escape or right-click ends." :
        "Click to place " + (plan.copies > 1 ? plan.copies + " copies (" + shown + " objects)." : shown + (shown === 1 ? " object." : " objects.")));
    } catch (e) {h.info(e.message);}
  }
  function dialog(array) {
    const h = H(), clip = clipboard();
    if (!clip) return;
    const unit = h.units?.() || "mm", U = Waffle.units, grid = h.doc().grid || 1;
    const d = el("dialog", null, "message-dialog ps-dialog"); d.setAttribute("aria-label", array ? "Paste Array" : "Paste Special");
    const form = el("form"), title = el("h2", array ? "Paste Array" : "Paste Special");
    form.method = "dialog"; form.append(title);
    const row = (label, input) => {const l = el("label", null, "ps-row"); l.append(el("span", label), input); input.setAttribute("aria-label", label); form.append(l); return input;};
    const select = (label, value, options) => {const s = el("select"); for (const [v, t] of options) s.add(new Option(t, v)); s.value = value; return row(label, s);};
    const text = (label, value) => {const i = el("input"); i.type = "text"; i.value = value; i.autocomplete = "off"; return row(label, i);};
    const pcb = h.doc().kind === "pcb";
    const des = select("Designators", last.designators, [["reannotate", "Re-annotate (next free)"], ["keep", "Keep original"], ["increment", "Increment by step"]]);
    const labels = pcb ? null : select("Net labels and ports", last.labels, [["keep", "Keep names"], ["increment", "Increment by step"]]);
    const inc = text("Text increment", String(last.step));
    const keepNets = el("input"); keepNets.type = "checkbox"; keepNets.checked = last.keepNets !== false; if (pcb) row("Keep net names", keepNets);
    let count, dx, dy;
    if (array) {
      count = text("Count", String(last.count));
      dx = text("X spacing (" + unit + ")", U.value(last.dx ?? grid * (pcb ? 20 : 8), unit));
      dy = text("Y spacing (" + unit + ")", U.value(last.dy || 0, unit));
    }
    const note = el("p", "", "side-note ps-note"); form.append(note);
    const ok = el("button", array ? "Place array" : "Paste", "is-primary"); ok.type = "submit";
    const cancel = el("button", "Cancel"); cancel.type = "button"; cancel.onclick = () => d.close();
    const actions = el("div", null, "work-actions"); actions.append(cancel, ok);
    form.append(actions); d.append(form); document.body.append(d);
    d.onclose = () => d.remove();
    form.onsubmit = e => {
      e.preventDefault();
      const o = {designators:des.value, labels:labels?.value || "keep", step:Math.round(+inc.value) || 1, keepNets:pcb ? keepNets.checked : true};
      if (array) {
        o.count = Math.round(+count.value); o.dx = U.parse(dx.value, unit); o.dy = U.parse(dy.value, unit);
        if (!(o.count >= 1 && o.count <= 500)) {note.textContent = "Enter a count from 1 to 500."; return;}
        if (!Number.isFinite(o.dx) || !Number.isFinite(o.dy)) {note.textContent = "Enter the spacing as a length, such as 10mm or 400mil."; return;}
      }
      last = {...last, ...o};
      d.close(); start(o);
    };
    globalThis.WaffleShell?.adoptDialog?.(d, {title, body:form, actions, initialFocus:des});
    d.showModal(); des.focus();
  }
  // ------------------------------------------------------------------ Smart Paste
  // Extract named signal entries from clipboard schematic objects (ports, net labels,
  // off-sheet connectors, power ports, sheet symbols) or plain text lines.
  function extractEntries(clip, rawText = "") {
    const out = [], seen = new Set();
    const push = (name, io = "unspecified") => {
      const t = String(name ?? "").trim();
      if (!t || seen.has(t)) return;
      seen.add(t);
      out.push({name: t, io: (globalThis.Waffle?.offsheetIO?.(io) || io || "unspecified")});
    };
    if (clip?.items?.length) {
      const sorted = clip.items.slice().sort((a, b) => (a.y ?? 0) - (b.y ?? 0) || (a.x ?? 0) - (b.x ?? 0));
      for (const i of sorted) {
        if (i.kind === "port" || i.kind === "offsheet") push(i.text, i.io);
        else if (i.kind === "netlabel" || i.kind === "power") push(i.text, "unspecified");
        else if (i.kind === "sheetsymbol") {
          for (const e of i.entries || []) push(globalThis.WaffleSchObjects?.entryPort?.(e.name) || e.name, e.io);
        }
      }
    }
    if (!out.length && typeof rawText === "string" && rawText.trim()) {
      for (const tok of rawText.replace(/\r/g, "").split(/[\n,;]+/)) push(tok);
    }
    return out;
  }

  // Convert extracted ports/labels/entries into a standard floating paste plan for:
  //   "port" | "netlabel" | "offsheet" | "power" | "sheetsymbol" | "sheetentries"
  function smartBuild(project, doc, source, defs, o = {}) {
    const A = globalThis.Waffle, S = globalThis.WaffleSchObjects;
    if (doc?.kind !== "schematic") throw Error("Smart Paste works on a schematic sheet.");
    const entries = Array.isArray(source) ? source : extractEntries(source?.clip || source, source?.text || "");
    if (!entries.length) throw Error("Copy ports, net labels, off-sheet connectors, or a sheet symbol first.");
    const target = o.targetKind || "netlabel";
    const pitch = Number.isFinite(+o.spacing) && +o.spacing > 0 ? +o.spacing : Math.max(2.54, (doc.grid || 1.27) * 2);
    const withWires = !!o.withWires, wireLen = Number.isFinite(+o.wireLength) && +o.wireLength > 0 ? +o.wireLength : 5.08;
    if (target === "sheetentries") {
      const sym = o.symbol || doc.items.find(i => i.kind === "sheetsymbol" && o.selectedIds?.includes?.(i.id));
      if (!sym) throw Error("Select a sheet symbol to paste sheet entries into.");
      return {
        items: [], defs, bounds: null, entries, symbol: sym,
        apply() {
          const wires = S?.entryWires?.(doc, defs, sym);
          const added = S.layoutEntries(entries, sym.entries);
          sym.entries.push(...added);
          S.fitSymbol(sym);
          wires?.apply(); wires?.finish();
          return {added: added.map(e => e.name), touched: [sym, ...(wires?.affected || [])]};
        }
      };
    }
    const items = [];
    if (target === "sheetsymbol") {
      const sym = S.make("sheetsymbol", [0, 0], {name: o.symbolName || "U_Sheet", sheet: o.childSheet || ""});
      sym.entries = S.layoutEntries(entries, []);
      S.fitSymbol(sym, {snug: true});
      items.push(sym);
    } else {
      entries.forEach((e, k) => {
        const y = +(k * pitch).toFixed(6), at = [0, y];
        if (target === "netlabel") items.push({id: A.id(), kind: "netlabel", x: at[0], y: at[1], text: e.name});
        else if (target === "port") items.push(S.make("port", at, {text: e.name, io: o.io || e.io}));
        else if (target === "offsheet") items.push(S.make("offsheet", at, {text: e.name, io: o.io || e.io}));
        else if (target === "power") {
          const style = o.powerStyle || globalThis.WaffleSchPlace?.powerStyleFor?.(e.name) || "bar";
          items.push(S.make("power", at, {text: e.name, style}));
        }
        if (withWires) items.push({id: A.id(), kind: "wire", points: [[at[0], at[1]], [+(at[0] - wireLen).toFixed(6), at[1]]]});
      });
    }
    const bounds = A.docBounds({...doc, outline: [], items}, defs);
    return {items, defs, bounds, copies: 1, commit(at) {
      for (const item of items) {A.moveItem(item, at[0], at[1]); doc.items.push(item);}
      return items.map(i => i.id);
    }};
  }

  function smartDialog() {
    const h = H();
    if (h?.doc?.()?.kind !== "schematic") {h?.info?.("Smart Paste works on a schematic sheet."); return;}
    const clip = h.clipboard?.();
    const entries = extractEntries(clip);
    if (!entries.length) {h.info("Copy ports, net labels, off-sheet connectors, or a sheet symbol first."); return;}
    const d = el("dialog", null, "message-dialog ps-dialog"); d.setAttribute("aria-label", "Smart Paste");
    const form = el("form"), title = el("h2", "Smart Paste"); form.method = "dialog"; form.append(title);
    const row = (label, input) => {const l = el("label", null, "ps-row ui-prop-row"); l.append(el("span", label), input); input.setAttribute("aria-label", label); form.append(l); return input;};
    const sel = el("select", null, "ui-field");
    const selSym = h.doc().items.find(i => i.kind === "sheetsymbol" && h.selection?.().includes(i.id));
    for (const [v, t] of [["netlabel", "Net labels"], ["port", "Ports"], ["offsheet", "Off-sheet connectors"], ["power", "Power ports"], ["sheetsymbol", "New sheet symbol"], ...(selSym ? [["sheetentries", "Entries on " + selSym.name]] : [])]) sel.add(new Option(t, v));
    // Smart default: ports -> net labels, net labels -> ports, sheet symbol -> ports.
    const firstKind = clip?.items?.[0]?.kind;
    sel.value = firstKind === "port" ? "netlabel" : firstKind === "netlabel" ? "port" : firstKind === "sheetsymbol" ? "port" : "netlabel";
    row("Paste as", sel);
    const wires = el("input", null, "ui-checkbox"); wires.type = "checkbox";
    const wRow = el("label", null, "ui-checkbox-row"); wRow.append(wires, el("span", "Attach wire stubs")); form.append(wRow);
    const syncWires = () => {
      const noStubs = sel.value === "sheetsymbol" || sel.value === "sheetentries";
      wires.disabled = noStubs;
      wRow.hidden = noStubs;
      if (noStubs) wires.checked = false;
    };
    sel.onchange = syncWires;
    syncWires();
    const note = el("p", entries.length + " signal" + (entries.length === 1 ? "" : "s") + ": " + entries.slice(0, 5).map(e => e.name).join(", ") + (entries.length > 5 ? "…" : ""), "side-note ps-note");
    form.append(note);
    const ok = el("button", "Paste", "ui-button is-primary"); ok.type = "submit"; ok.dataset.variant = "primary";
    const cancel = el("button", "Cancel", "ui-button"); cancel.type = "button"; cancel.onclick = () => d.close();
    const actions = el("div", null, "ui-dialog-actions work-actions"); actions.append(cancel, ok);
    form.append(actions); d.append(form); document.body.append(d);
    d.onclose = () => d.remove();
    form.onsubmit = e => {
      e.preventDefault();
      try {
        const plan = smartBuild(h.project(), h.doc(), {clip}, h.defs(), {targetKind: sel.value, withWires: !wires.disabled && wires.checked, symbol: selSym, selectedIds: h.selection?.()});
        d.close();
        if (sel.value === "sheetentries") {
          let r;
          h.edit(() => {r = plan.apply();}, "Smart Paste sheet entries", () => r?.touched || []);
          h.info(r?.added?.length ? "Added " + r.added.length + " sheet entr" + (r.added.length === 1 ? "y" : "ies") + "." : "All entries already exist on " + selSym.name + ".");
        } else {
          h.placePlan(plan);
          h.info("Smart Paste: click to place " + plan.items.length + " object" + (plan.items.length === 1 ? "" : "s") + ".");
        }
      } catch (err) {note.textContent = err.message;}
    };
    globalThis.WaffleShell?.adoptDialog?.(d, {title, body: form, actions, initialFocus: sel});
    d.showModal(); sel.focus();
  }

  function install(h) {
    h.registerAction("paste-special", () => dialog(false));
    h.registerAction("paste-array", () => dialog(true));
    h.registerAction("rubber-stamp", () => start({designators:"reannotate", labels:"keep", keepNets:true}, true));
    h.registerAction("sch-smart-paste", smartDialog);
  }
  if (globalThis.WaffleNavHost) install(globalThis.WaffleNavHost);
  return Object.freeze({build, extractEntries, smartBuild, install});
})();
