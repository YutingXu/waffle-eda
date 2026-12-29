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
  function nextFree(name, used, n = 1, cursors = null) {
    let t = String(name || "U1"); if (!/\d$/.test(t)) t += "1";
    const delta = n > 0 ? n : 1;
    const m = /^(.*?)(\d+)$/.exec(t);
    if (!cursors || !m) {
      for (let guard = 0; used.has(t.toUpperCase()) && guard < 100000; guard++) t = step(t, delta);
      return t;
    }
    const prefix = m[1], digits = m[2], start = +digits;
    if (!Number.isSafeInteger(start) || !used.has(t.toUpperCase())) return t;
    const prefixUp = prefix.toUpperCase();
    const pad = digits.length > 1 && digits[0] === "0" && step("01", 1) === "02" ? digits.length : 0;
    const fmt = num => pad ? String(num).padStart(pad, "0") : String(num);
    let firstNum = start, baseSteps = 0;
    if (pad === 0 && digits.length > 1 && digits[0] === "0") {
      firstNum = start + delta;
      baseSteps = 1;
    }
    const key = prefixUp + "\0" + delta + "\0" + (firstNum % delta) + "\0" + pad;
    const span = cursors.get(key);
    let num = firstNum, steps = baseSteps;
    if (span && firstNum >= span.lo && firstNum <= span.hi) {
      const jump = Math.min(100000 - baseSteps, Math.floor((span.hi - firstNum) / delta) + 1);
      num = firstNum + jump * delta;
      steps = baseSteps + jump;
    }
    while (steps < 100000 && used.has(prefixUp + fmt(num))) {
      num += delta;
      steps++;
    }
    const verifiedHi = num - delta;
    if (verifiedHi >= firstNum) {
      if (span && firstNum >= span.lo && firstNum <= span.hi + delta) {
        if (verifiedHi > span.hi) span.hi = verifiedHi;
      } else if (!span || verifiedHi - firstNum > span.hi - span.lo) {
        cursors.set(key, {lo: firstNum, hi: verifiedHi});
      }
    }
    return prefix + fmt(num);
  }
  function build(project, doc, clip, defs, o = {}) {
    const ES = globalThis.WaffleEditSelection, A = globalThis.Waffle;
    if (!clip?.items?.length) throw Error("Copy or cut objects first, then paste them.");
    const count = Math.max(1, Math.min(500, Math.round(+o.count || 1))), inc = Number.isFinite(+o.step) && +o.step ? Math.round(+o.step) : 1;
    const mode = o.designators || "reannotate", dx = +o.dx || 0, dy = +o.dy || 0;
    const sourceItems = o.keepNets === false ? clip.items.filter(i => !A.isImplicitWire?.(i)) : clip.items;
    if (!sourceItems.length) throw Error("Copy or cut objects first, then paste them.");
    const fresh = {...clip, items:sourceItems, cut:false}, copies = [];
    const batch = {shared: null, nextRef: null, skipBounds: true, skipRef: true};
    if (globalThis.WafflePastePlan?.prepare) {
      for (let k = 0; k < count; k++) copies.push(WafflePastePlan.prepare(project, doc, fresh, defs, batch));
    } else {
      copies.push(ES.prepare(project, doc, fresh, defs));
      if (globalThis.WafflePastePlan?.prepare) {
        for (let k = 1; k < count; k++) copies.push(WafflePastePlan.prepare(project, doc, fresh, defs, batch));
      } else {
        for (let k = 1; k < count; k++) copies.push(ES.prepare(project, doc, fresh, defs));
      }
    }
    // Definitions new to this project: every copy uses the first copy's.
    const first = copies[0], firstNew = new Map();
    if (first.defs !== defs) for (const [id, d] of first.defs) if (!defs.has(id)) firstNew.set(sig(d), id);
    const used = new Set(), cursors = new Map();
    for (const d of A.everyDocument(project)) for (const i of d.items) if (i.kind === "part" && i.ref && !(doc.kind === "pcb" && d.kind !== "pcb")) used.add(i.ref.toUpperCase());
    const items = [];
    copies.forEach((sub, k) => {
      const packageRef = A.packageRefs(first.defs);
      sub.items.forEach((item, j) => {
        const src = sourceItems[j];
        if (k && item.kind === "part" && !first.defs.has(item.def)) {const id = firstNew.get(sig(sub.defs.get(item.def))); if (id) item.def = id;}
        if (item.kind === "part" && src?.ref) {
          if (mode === "keep") item.ref = src.ref;
          else if (mode === "increment") packageRef(item, src.ref, () => nextFree(step(src.ref, (k + 1) * inc), used, inc, cursors));
          else packageRef(item, src.ref, () => nextFree((/^(.*?)\d+$/.exec(src.ref)?.[1] ?? src.ref.replace(/\?$/, "")) + "1", used, 1, cursors));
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
    return {items, defs:planDefs, bounds:A.docBounds({...doc, outline:[], items}, planDefs), copies:count, library:first.library, commit(at) {
      first.commit(at);
      for (const sub of copies.slice(1)) for (const item of sub.items) {A.moveItem(item, at[0], at[1]); doc.items.push(item);}
      // The first copy's commit wrote the rule book's checks for its calculations; those of the other copies are written once they are in.
      if (copies.length > 1 && items.some(i => i.calculation?.primaryAssertionId || i.calculation?.assertions?.length)) globalThis.WaffleCalculations?.syncRules(project);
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
  // The plans need the paste planner (and the notebook for rich text), which a plain Paste loads: the first
  // Paste Special, Paste Array or rubber stamp of a session loads them here, on the sheet it started on.
  async function start(o, stamp = false, clip = clipboard()) {
    const h = H();
    if (!clip) return;
    const make = () => build(h.project(), h.doc(), clip, h.defs(), o);
    try {
      const target = h.doc(), pending = globalThis.WaffleEditSelection.demand(clip, h.project());
      if (pending) { await pending; if (h.doc() !== target) return; }
      const plan = stamp ? stamped(make(), make, h) : make();
      h.placePlan(plan);
      const shown = plan.items.filter(i => !globalThis.Waffle?.isImplicitWire?.(i)).length || plan.items.length;
      h.info(stamp ? "Rubber stamp: click to place a copy, again for the next; Escape or right-click ends." :
        "Click to place " + (plan.copies > 1 ? plan.copies + " copies (" + shown + " objects)." : shown + (shown === 1 ? " object." : " objects.")));
    } catch (e) {h.info(e.message);}
  }
  // A rubber stamp: the next copy is made anew and keeps how this one was turned and mirrored on the cursor, which
  // is what changed in its objects between the plan and the click.
  function stamped(plan, make, h) {
    const json = (item, key) => JSON.stringify(item[key]), made = structuredClone(plan.items), commit = plan.commit;
    let held = plan.items;
    plan.commit = at => {held = structuredClone(plan.items); return commit(at);};
    plan.again = () => {
      try {
        const next = make(), fresh = stamped(next, make, h);
        next.items.forEach((item, k) => {
          for (const key of new Set([...Object.keys(made[k]), ...Object.keys(held[k])])) if (json(made[k], key) !== json(held[k], key)) {
            if (key in held[k]) item[key] = structuredClone(held[k][key]); else delete item[key];
          }
        });
        next.bounds = globalThis.Waffle.docBounds({...h.doc(), outline:[], items:next.items}, next.defs);
        return fresh;
      } catch (e) {h.info(e.message); return null;}
    };
    return plan;
  }
  // Smart paste's form.
  function openModal(titleText, okLabel, build) {
    const d = el("dialog", null, "message-dialog ps-dialog"); d.setAttribute("aria-label", titleText);
    const form = el("form"), title = el("h2", titleText);
    form.method = "dialog"; form.append(title);
    const row = (label, input) => {const l = el("label", null, "ps-row ui-prop-row"); l.append(el("span", label), input); input.setAttribute("aria-label", label); form.append(l); return input;};
    const select = (label, value, options) => {const s = el("select", null, "ui-field"); for (const [v, t] of options) s.add(new Option(t, v)); s.value = value; return row(label, s);};
    const note = el("p", "", "side-note ps-note");
    const {initialFocus, onSubmit} = build({d, form, row, select, note});
    form.append(note);
    const ok = el("button", okLabel, "ui-button is-primary"); ok.type = "submit"; ok.dataset.variant = "primary";
    const cancel = el("button", "Cancel", "ui-button"); cancel.type = "button"; cancel.onclick = () => d.close();
    const actions = el("div", null, "ui-dialog-actions work-actions"); actions.append(cancel, ok);
    form.append(actions); d.append(form); document.body.append(d);
    d.onclose = () => d.remove();
    form.onsubmit = e => { e.preventDefault(); onSubmit(); };
    globalThis.WaffleShell?.adoptDialog?.(d, {title, body: form, actions, initialFocus});
    d.showModal(); initialFocus?.focus();
  }
  // Paste special and Paste array: one small form (array adds Count and the spacing, the document unit inside the
  // fields); an entry it cannot take goes to the footer status.
  async function dialog(array) {
    const h = H(), clip = clipboard();
    if (!clip) return;
    const current = WaffleProjectSession.capture(h, {document:true, object:false});
    const K = await WaffleLazy.need("WaffleUIKit");
    if (!current()) return;
    const unit = h.units?.() || "mm", U = Waffle.units, grid = h.doc().grid || 1, pcb = h.doc().kind === "pcb";
    const text = value => K.field({value}), measure = value => K.field({value, unit}), input = node => node.querySelector?.("input") || node;
    const des = K.select([["reannotate", "Re-annotate (next free)"], ["keep", "Keep original"], ["increment", "Increment by step"]], {value:last.designators});
    const labels = pcb ? null : K.select([["keep", "Keep names"], ["increment", "Increment by step"]], {value:last.labels});
    const inc = text(String(last.step));
    const keepNets = K.checkbox("Keep net names", {checked:last.keepNets !== false});
    const count = array ? text(String(last.count)) : null;
    const dx = array ? measure(U.value(last.dx ?? grid * (pcb ? 20 : 8), unit)) : null;
    const dy = array ? measure(U.value(last.dy || 0, unit)) : null;
    const body = [K.propRow("Designators", des), labels && K.propRow("Net labels and ports", labels), K.propRow("Text increment", inc),
      pcb && K.propRow("", keepNets), count && K.propRow("Count", count), dx && K.propRow("X spacing", dx), dy && K.propRow("Y spacing", dy)].filter(Boolean);
    const place = () => {
      const o = {designators:des.value, labels:labels?.value || "keep", step:Math.round(+inc.value) || 1, keepNets:pcb ? keepNets.firstElementChild.checked : true};
      const refuse = text => { d.update({status:K.statusLine(text, {tone:"danger"})}); return false; };
      if (array) {
        o.count = Math.round(+count.value); o.dx = U.parse(input(dx).value, unit); o.dy = U.parse(input(dy).value, unit);
        if (!(o.count >= 1 && o.count <= 500)) return refuse("Enter a count from 1 to 500.");
        if (!Number.isFinite(o.dx) || !Number.isFinite(o.dy)) return refuse("Enter the spacing as a length, such as 10mm or 400mil.");
      }
      last = {...last, ...o};
      queueMicrotask(() => current() && start(o, false, clip));
    };
    const d = WaffleShell.dialog({title:array ? "Paste array" : "Paste special", size:"small", labelWidth:120, form:true, body, initialFocus:des,
      actions:[{label:"Cancel", role:"dismiss"}, {label:array ? "Place array" : "Paste", role:"primary", run:place}]});
    return d;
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
          let added = [];
          const touched = S.withEntryWires(doc, defs, sym, () => {
            added = S.layoutEntries(entries, sym.entries);
            sym.entries.push(...added);
            S.fitSymbol(sym);
          });
          return {added: added.map(e => e.name), touched};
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
        if (target === "netlabel") items.push({id: A.id(), kind: "netlabel", x: 0, y, text: e.name});
        else if (target === "port" || target === "offsheet") items.push(S.make(target, at, {text: e.name, io: o.io || e.io}));
        else if (target === "power") items.push(S.make("power", at, {text: e.name, style: o.powerStyle}));
        if (withWires) items.push({id: A.id(), kind: "wire", points: [at, [+(-wireLen).toFixed(6), y]]});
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
    const clip = h.clipboard?.(), entries = extractEntries(clip);
    if (!entries.length) {h.info("Copy ports, net labels, off-sheet connectors, or a sheet symbol first."); return;}
    const current = WaffleProjectSession.capture(h, {document:true, object:false});
    let selSym = h.doc().items.find(i => i.kind === "sheetsymbol" && h.selection?.().includes(i.id));
    openModal("Smart Paste", "Paste", ({d, form, select, note}) => {
      const defTarget = {netlabel: "port", sheetsymbol: "port"}[clip?.items?.[0]?.kind] || "netlabel";
      const sel = select("Paste as", defTarget, [
        ["netlabel", "Net labels"], ["port", "Ports"], ["offsheet", "Off-sheet connectors"],
        ["power", "Power ports"], ["sheetsymbol", "New sheet symbol"],
        ...(selSym ? [["sheetentries", "Entries on " + selSym.name]] : [])
      ]);
      const wires = el("input", null, "ui-checkbox"); wires.type = "checkbox";
      const wRow = el("label", null, "ui-checkbox-row"); wRow.append(wires, el("span", "Attach wire stubs")); form.append(wRow);
      const syncWires = () => {
        const noStubs = sel.value === "sheetsymbol" || sel.value === "sheetentries";
        wires.disabled = wRow.hidden = noStubs;
        if (noStubs) wires.checked = false;
      };
      sel.onchange = syncWires; syncWires();
      note.textContent = entries.length + " signal" + (entries.length === 1 ? "" : "s") + ": " + entries.slice(0, 5).map(e => e.name).join(", ") + (entries.length > 5 ? "…" : "");
      return {
        initialFocus: sel,
        onSubmit() {
          if (!current()) { d.close(); return; }
          selSym &&= h.doc().items.find(i => i.id === selSym.id);
          try {
            const plan = smartBuild(h.project(), h.doc(), {clip}, h.defs(), {targetKind: sel.value, withWires: !wires.disabled && wires.checked, symbol: selSym, selectedIds: h.selection?.()});
            if (sel.value === "sheetentries") {
              let r;
              Waffle.editOrThrow(h, () => {r = plan.apply();}, "Smart Paste sheet entries", () => r?.touched || []);
              d.close();
              h.info(r?.added?.length ? "Added " + r.added.length + " sheet entr" + (r.added.length === 1 ? "y" : "ies") + "." : "All entries already exist on " + selSym.name + ".");
            } else {
              d.close();
              h.placePlan(plan);
              h.info("Smart Paste: click to place " + plan.items.length + " object" + (plan.items.length === 1 ? "" : "s") + ".");
            }
          } catch (err) {note.textContent = err.message;}
        }
      };
    });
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
