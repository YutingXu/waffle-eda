"use strict";
// List panel (Panels → List; Altium's SCH List and PCB List in one panel): a docked, windowed
// grid of the selected objects, or of every object of a kind, on the sheet or board in view.
// It is titled SCH List on a sheet and PCB List on a board; board-only columns hide on sheets.
// Edit a cell in place (double-click, F2 or type), paste a column from a spreadsheet,
// or set one field on every selected row with the bulk-edit bar. Each edit is one undo
// step however many objects it touches.
//
// Headless API (pure):
//   WafflePCBList.rows(doc, defs, {kinds, ids})                → [{id, kind, item, cells}]
//   WafflePCBList.apply(doc, defs, ids, field, text, {unit})    → {changed, skipped, errors}  (mutates; call inside edit())
//   WafflePCBList.editable(field, item, doc?)                   → bool
globalThis.WafflePCBList = (() => {
  const C = globalThis.WaffleNavCommon;
  const A = () => globalThis.Waffle;
  // One List panel for both editors (Altium's SCH List and PCB List): the same grid, editing and
  // bulk-set; the object kinds and the board-only columns (pcb:true) follow the document.
  const KINDS = {part:"Component", track:"Track", via:"Via", pad:"Pad", label:"Text", polygon:"Polygon", graphic:"Graphic"};
  const SCH_KINDS = {part:"Component", wire:"Wire", bus:"Bus", busentry:"Bus Entry", netlabel:"Net Label", power:"Power Port", port:"Port",
    offsheet:"Off Sheet Connector", junction:"Junction", label:"Text", textframe:"Text Frame", note:"Note", noerc:"No ERC", directive:"Directive",
    sheetsymbol:"Sheet Symbol", harnessconnector:"Harness Connector", signalharness:"Signal Harness",
    graphic:"Graphic", image:"Image", imageMarkup:"Image Annotation", compilemask:"Compile Mask", blanket:"Blanket"};
  const kindsOf = doc => doc?.kind === "schematic" ? SCH_KINDS : KINDS;
  const itemKind = (doc, i) => {
    const k = i?.kind;
    if (doc?.kind !== "schematic") return k;
    if (k === "textframe") return A()?.isNoteTextFrame?.(i) ? "note" : "textframe";
    if (k === "text") return "label";
    return k;
  };
  const kindLabel = i => {
    const k = itemKind({kind:"schematic"}, i);
    return KINDS[i?.kind] || SCH_KINDS[k] || i?.kind;
  };
  const isRichTextFrame = i => !!A()?.isRichTextFrame?.(i);
  const NAMED = new Set(["label", "netlabel", "power", "port", "offsheet", "text", "textframe", "note", "directive", "compilemask", "blanket"]);
  const PLACED = ["netlabel", "power", "port", "offsheet", "text", "textframe", "note", "busentry", "noerc", "directive", "junction", "sheetsymbol", "harnessconnector", "image", "compilemask", "blanket"];
  const SIZED_KINDS = ["sheetsymbol", "harnessconnector", "textframe", "note", "image", "compilemask", "blanket"];
  const PCB_ROTATABLE = ["part", "pad", "label"];
  const ROTATABLE = ["part", "pad", "label", "netlabel", "port", "offsheet", "busentry", "directive", "image"];
  const canRotate = (i, doc) => {
    if (!i) return false;
    if (doc?.kind === "pcb") return PCB_ROTATABLE.includes(i.kind);
    if (i.kind === "part" || i.kind === "label" || i.kind === "netlabel") return true;
    if (i.kind === "pad") return doc?.kind !== "schematic";
    if (i.kind === "power") return false;
    return globalThis.WaffleSchObjects?.rotatable
      ? WaffleSchObjects.rotatable(i)
      : (i.kind === "image" && !!i.asset) || ["port", "offsheet", "busentry"].includes(i.kind);
  };
  const BOOL_TRUE = /^(1|y|yes|true|t|on)$/i, BOOL_FALSE = /^(0|n|no|false|f|off)$/i;
  const parseBool = raw => BOOL_TRUE.test(raw) ? true : BOOL_FALSE.test(raw) ? false : null;
  const schNetOf = (i, doc, ctx) => {
    if (i.kind === "wire") return ctx?.conn?.byWire?.get(i.id) || i.net || "";
    if (i.kind === "bus") return i.net || "";
    if (i.kind === "netlabel" || i.kind === "power" || i.kind === "port" || i.kind === "offsheet") return i.text || "";
    return "";
  };
  // Field, header, which kinds have it, which kinds may edit it.
  // pcb:true columns appear on PCB List only; sch:true columns appear on SCH List only.
  const FIELDS = [
    {key:"sheet", label:"Sheet", sch:true, read:(i, doc) => doc?.name || ""},
    {key:"kind", label:"Object", read:kindLabel},
    {key:"name", label:"Designator / Text", read:i => i.kind === "part" ? i.ref : i.kind === "pad" ? i.number ?? "" : i.kind === "sheetsymbol" ? i.name ?? "" : i.kind === "harnessconnector" ? i.harnessType ?? "" : NAMED.has(i.kind) ? i.text ?? "" : "",
      edit:["part", ...NAMED, "sheetsymbol"]},
    {key:"value", label:"Comment", read:i => i.kind === "part" ? i.value ?? "" : "", edit:["part"]},
    {key:"schNet", label:"Net", sch:true, read:schNetOf, edit:["netlabel", "power", "port", "offsheet", "bus"]},
    {key:"libRef", label:"Symbol", sch:true, read:(i, doc, ctx) => i.kind === "part" ? ctx?.defs?.get?.(i.def)?.name || "" : ""},
    {key:"footprint", label:"Footprint", sch:true, read:(i, doc, ctx) => {
      if (i.kind !== "part") return "";
      const def = ctx?.defs?.get?.(i.def);
      return A()?.resolveFootprint?.(def, i)?.name || i.footprintName || def?.footprint?.name || "";
    }, edit:["part"]},
    {key:"io", label:"I/O Type", sch:true, read:i => i.kind === "port" || i.kind === "offsheet" ? (A()?.offsheetIO?.(i.io) || i.io || "unspecified") : "", edit:["port", "offsheet"]},
    {key:"style", label:"Style", sch:true, read:i => i.kind === "power" ? (i.style || "gnd") : i.kind === "noerc" ? (i.symbol || (Array.isArray(i.checks) && i.checks.length ? "triangle" : "cross")) : "", edit:["power", "noerc"]},
    {key:"layer", label:"Layer", pcb:true, read:i => i.layer || (i.kind === "via" ? "Multi" : i.kind === "part" ? "Top" : ""), edit:["track", "label", "graphic", "polygon", "pad"]},
    {key:"net", label:"Net", pcb:true, read:i => i.kind === "part" ? "" : i.net || "", edit:["track", "via", "pad", "polygon"]},
    {key:"x", label:"X", length:true, read:i => i.points ? i.points[0][0] : i.x, edit:["part", "via", "pad", "label", ...PLACED]},
    {key:"y", label:"Y", length:true, read:i => i.points ? i.points[0][1] : i.y, edit:["part", "via", "pad", "label", ...PLACED]},
    {key:"w", label:"Width", sch:true, length:true, read:i => SIZED_KINDS.includes(i.kind) ? i.w ?? null : i.kind === "port" ? i.width ?? null : null, edit:[...SIZED_KINDS, "port"], min:.01},
    {key:"h", label:"Height", sch:true, length:true, read:i => SIZED_KINDS.includes(i.kind) ? i.h ?? null : null, edit:SIZED_KINDS, min:.01},
    {key:"width", label:"Width", pcb:true, length:true, read:i => i.kind === "track" || i.kind === "graphic" || i.kind === "polygon" ? i.width : null, edit:["track", "graphic"], min:.001},
    {key:"lineWidth", label:"Line Width", sch:true, length:true, read:i => i.kind === "wire" || i.kind === "bus" || i.kind === "signalharness" || i.kind === "graphic" ? i.width ?? null : null, edit:["wire", "bus", "signalharness", "graphic"], min:.001},
    {key:"size", label:"Size", pcb:true, length:true, read:i => i.kind === "via" ? i.diameter : i.kind === "pad" ? i.w : i.kind === "label" ? i.size : null, edit:["via", "pad", "label"], min:.001},
    {key:"schSize", label:"Text Size", sch:true, length:true, read:i => i.kind === "label" || i.kind === "netlabel" || i.kind === "textframe" || i.kind === "busentry" ? i.size ?? null : null, edit:["label", "netlabel", "textframe", "busentry"], min:.01},
    {key:"drill", label:"Hole", pcb:true, length:true, read:i => i.kind === "via" || i.kind === "pad" ? i.drill ?? null : null, edit:["via", "pad"], min:0},
    {key:"rotation", label:"Rotation", read:(i, doc) => canRotate(i, doc) ? i.angle || 0 : null, edit:ROTATABLE},
    {key:"mirrored", label:"Mirrored", sch:true, bool:true, read:i => i.kind === "part" ? (i.mirror ? "Yes" : "No") : "", edit:["part"]},
    {key:"componentKind", label:"Type", sch:true, read:(i, doc, ctx) => i.kind === "part" ? (globalThis.WaffleSchObjects?.componentKind?.(i, ctx?.defs?.get?.(i.def)) || i.componentKind || "standard") : "", edit:["part"]},
    {key:"netClass", label:"Net Class", sch:true, read:i => i.netClass || "", edit:["netlabel", "port", "power", "offsheet", "wire", "directive", "blanket"]},
    {key:"locked", label:"Locked", sch:true, bool:true, read:i => i.locked ? "Yes" : "No", edit:["part", "wire", "bus", "signalharness", "graphic", ...PLACED, "label"]},
    {key:"length", label:"Length", pcb:true, length:true, read:i => i.points && i.kind === "track" ? A().pathLength(i) : null}
  ];
  const FIELD = Object.fromEntries(FIELDS.map(f => [f.key, f]));
  const editable = (field, item, doc) => {
    const f = FIELD[field];
    if (!item || !f?.edit?.includes(item.kind) || (f.pcb && doc?.kind === "schematic") || (f.sch && doc?.kind === "pcb")) return false;
    if (field === "net" && item.kind === "polygon" && item.cutout) return false;
    if (field === "name" && isRichTextFrame(item)) return false;
    if (field === "rotation") return canRotate(item, doc);
    if ((field === "w" || field === "h") && item.kind === "blanket" && Array.isArray(item.points)) return false;
    return true;
  };

  function rows(doc, defs, {kinds = null, ids = null, conn = null} = {}) {
    const want = ids ? new Set(ids) : null, ks = kinds ? new Set(kinds) : null, out = [];
    const needConn = doc?.kind === "schematic" && !conn && (!ks || ks.has("wire")) && doc.items.some(i => i.kind === "wire");
    const c = needConn ? (() => { try { return A().connectivity(doc, defs || new Map()); } catch { return null; } })() : conn;
    const ctx = {defs, conn: c};
    for (const i of doc.items) {
      if (want && !want.has(i.id)) continue;
      const k = itemKind(doc, i);
      if (ks && !ks.has(k)) continue;
      if (!kindsOf(doc)[k] || A().isImplicitWire?.(i)) continue;
      const cells = {};
      for (const f of FIELDS) cells[f.key] = f.read(i, doc, ctx);
      out.push({id:i.id, docId:doc.id, sheet:doc.name || "", kind:k, item:i, cells});
    }
    return out;
  }
  // Enumerate schematic rows across all schematic sheets in a project.
  function projectRows(project, defs, {kinds = null, ids = null, docIds = null} = {}) {
    const allowedDocs = docIds ? new Set(docIds) : null, out = [];
    for (const d of project?.documents || []) {
      if (d.kind !== "schematic" || (allowedDocs && !allowedDocs.has(d.id))) continue;
      out.push(...rows(d, defs, {kinds, ids}));
    }
    return out;
  }
  // Apply one field to many objects. Text is parsed in the display unit (suffixes win).
  function apply(doc, defs, ids, field, text, {unit = "mm", layers = null, touched = null} = {}) {
    const f = FIELD[field], U = A().units, want = new Set(ids), res = {changed:0, skipped:0, errors:[]};
    if (!f?.edit || (f.pcb && doc?.kind === "schematic") || (f.sch && doc?.kind === "pcb")) {res.errors.push("“" + (f?.label || field) + "” cannot be edited."); return res;}
    const raw = String(text ?? "").trim();
    let num = null, boolVal = null;
    if (f.length) {
      num = U.parse(raw, unit);
      if (!Number.isFinite(num) || Math.abs(num) > 1e7 || (f.min != null && num < f.min)) {res.errors.push("Enter a length such as 0.25mm or 10mil" + (f.min ? " (at least " + U.format(f.min, unit) + ")" : "") + "."); return res;}
    }
    if (f.bool) {
      boolVal = parseBool(raw);
      if (boolVal === null) {res.errors.push("Enter Yes or No."); return res;}
    }
    if (field === "rotation") {
      num = Number(raw.replace(/°$/, ""));
      if (!Number.isFinite(num)) {res.errors.push("Enter an angle in degrees."); return res;}
      num = ((num % 360) + 360) % 360;
      if (doc?.kind === "schematic") {
        const snapped = Math.round(num / 90) * 90;
        if (Math.abs(num - snapped) > 1e-6) {res.errors.push("Schematic rotation must be a multiple of 90°."); return res;}
        num = snapped % 360;
      }
    }
    if (field === "io") {
      const validIO = globalThis.WaffleSchObjects?.IO || ["unspecified", "input", "output", "bidirectional"];
      if (!validIO.includes(raw.toLowerCase())) {res.errors.push("I/O type must be one of: " + validIO.join(", ") + "."); return res;}
    }
    if (field === "componentKind") {
      const validCK = globalThis.WaffleSchObjects?.COMPONENT_KINDS || ["standard", "mechanical", "graphical", "netTie", "netTieNoBom", "standardNoBom", "jumper"];
      if (!validCK.includes(raw)) {res.errors.push("Component type must be one of: " + validCK.join(", ") + "."); return res;}
    }
    if (field === "layer" && layers && !layers.includes(raw)) {res.errors.push("Unknown layer “" + raw + "”. Use one of: " + layers.join(", ") + "."); return res;}
    if ((field === "name" || field === "schNet") && !raw) {res.errors.push(field === "schNet" ? "Enter a net name." : "Enter a designator or text."); return res;}
    const refs = field === "name" ? new Set(doc.items.filter(i => i.kind === "part" && !want.has(i.id)).map(i => i.ref)) : null;
    for (const i of doc.items) {
      if (!want.has(i.id)) continue;
      if (!editable(field, i, doc)) {res.skipped++; continue;}
      const def = defs?.get?.(i.def);
      let moved;
      switch (field) {
        case "name":
          if (i.kind === "part") {if (refs.has(raw) || want.size > 1) {res.skipped++; continue;} i.ref = raw;}
          else if (i.kind === "sheetsymbol") i.name = raw;
          else {if (i.role === "frame" && raw.length > 300) {res.skipped++; continue;} i.text = raw; if (i.kind === "netlabel" && i.autoName) delete i.autoName;}
          break;
        case "value": i.value = raw; break;
        case "schNet":
          if (i.kind === "bus") i.net = raw;
          else {i.text = raw; if (i.kind === "netlabel" && i.autoName) delete i.autoName;}
          break;
        case "footprint":
          if (!raw) delete i.footprintName; else i.footprintName = raw;
          break;
        case "io": {
          const io = raw.toLowerCase();
          if (i.kind === "offsheet" && io === "unspecified") delete i.io; else i.io = io;
          break;
        }
        case "style":
          if (i.kind === "power") {
            const styles = globalThis.WaffleSchObjects?.POWER || {gnd:4, signal:5, earth:6, bar:2, arrow:1, circle:0, wave:3};
            if (!Object.hasOwn(styles, raw)) {res.skipped++; continue;}
            i.style = raw;
          } else if (i.kind === "noerc") {
            const syms = globalThis.WaffleSchObjects?.NOERC_SYMBOLS || ["cross", "thinCross", "triangle", "circle", "checkbox"];
            if (!syms.includes(raw)) {res.skipped++; continue;}
            if (raw === "cross") delete i.symbol; else i.symbol = raw;
          }
          break;
        case "w": case "h":
          if (i.kind === "port") {if (field === "w") i.width = num; else {res.skipped++; continue;}}
          else if (i.kind === "sheetsymbol") {
            const wires = globalThis.WaffleSchObjects?.entryWires?.(doc, defs, i);
            i[field] = num; globalThis.WaffleSchObjects?.reflow?.(i);
            wires?.apply(); wires?.finish();
            moved = wires ? [i, ...wires.affected] : [i];
          } else if (i.kind === "harnessconnector" && globalThis.WaffleSchHarness?.connectorWires) {
            const H = WaffleSchHarness, wires = H.connectorWires(doc, defs, i);
            i[field] = num; H.reflow?.(i);
            wires?.apply(); wires?.finish();
            moved = wires ? [i, ...wires.affected] : [i];
          } else i[field] = num;
          break;
        case "lineWidth": i.width = num; break;
        case "schSize": i.size = num; break;
        case "mirrored": {
          moved = A().transformPart(doc, i, def, {mirror: boolVal}, undefined, {defs, avoidPinShorts: true});
          if (!i.mirror) delete i.mirror;
          const ws = moved.filter(o => o.kind === "wire");
          if (ws.length && globalThis.WaffleWireEdit?.autoJunctions) moved = [...moved, ...WaffleWireEdit.autoJunctions(doc, ws)];
          break;
        }
        case "componentKind":
          if (raw === "standard") delete i.componentKind; else i.componentKind = raw;
          break;
        case "netClass":
          if (raw) i.netClass = raw; else delete i.netClass;
          break;
        case "locked":
          if (boolVal) i.locked = true; else delete i.locked;
          break;
        case "net": i.net = raw; break;
        case "layer": i.layer = raw; break;
        case "width": i.width = num; break;
        case "drill":
          if (i.kind === "via" && num >= i.diameter) {res.skipped++; continue;}
          if (i.kind === "pad") {
            if (num >= Math.min(i.w, i.h) && num > 0) {res.skipped++; continue;}
            const next = A().padDimensions(i, "drill", num);
            for (const k of ["drill", "layer", "slotLength", "slotAngle", "holeOnly", "plated"]) {
              if (Object.hasOwn(next, k)) i[k] = next[k]; else delete i[k];
            }
            break;
          }
          i.drill = num; break;
        case "size":
          if (i.kind === "via") {if (num <= (i.drill || 0)) {res.skipped++; continue;} i.diameter = num;}
          else if (i.kind === "pad") {
            const k = num / (i.w || num), height = Number(((i.h || num) * k).toFixed(6));
            if (i.drill > 0 && i.drill >= Math.min(num, height)) {res.skipped++; continue;}
            i.w = num; i.h = height;
          }
          else i.size = num;
          break;
        case "x": case "y":
          if (i.kind === "part") moved = A().transformPart(doc, i, def, {[field]:num}, undefined, {defs});
          else if (i.kind === "blanket" && Array.isArray(i.points) && i.points.length >= 3) {
            const dx = field === "x" ? num - (i.x || 0) : 0, dy = field === "y" ? num - (i.y || 0) : 0;
            A().moveItem(i, dx, dy);
          } else i[field] = num;
          break;
        case "rotation":
          if (i.kind === "part") moved = A().transformPart(doc, i, def, {angle:num}, undefined, {defs}); else i.angle = num;
          break;
        default: res.skipped++; continue;
      }
      if (touched) for (const item of moved || [i]) touched.add(item);
      res.changed++;
    }
    return res;
  }
  // Apply one field across targets spanning multiple schematic sheets. targets: [{docId, id}] or row objects.
  function applyAcross(project, defs, targets, field, text, opts = {}) {
    const byDoc = new Map(), docs = new Map((project?.documents || []).map(d => [d.id, d]));
    for (const t of targets || []) {
      const d = t.doc || docs.get(t.docId); if (!d) continue;
      if (!byDoc.has(d)) byDoc.set(d, []);
      byDoc.get(d).push(t.id);
    }
    const out = {changed:0, skipped:0, errors:[], touchedScopes:[]};
    for (const [d, ids] of byDoc) {
      const touched = new Set();
      const r = apply(d, defs, ids, field, text, {...opts, touched});
      out.changed += r.changed; out.skipped += r.skipped;
      for (const e of r.errors) if (!out.errors.includes(e)) out.errors.push(e);
      if (touched.size) out.touchedScopes.push({doc:d, items:[...touched]});
    }
    return out;
  }

  // ------------------------------------------------------------------ UI
  let host = null, panel = null, ui = null, list = [], picked = new Set(), activeR = 0, activeC = 1, editor = null, timer = 0;
  let rawCache = null, activeCols = [];
  const naturalCompare = new Intl.Collator("en", {numeric: true}).compare;
  const state = {scope:"selection", kind:"", query:"", sortKey:"", sortDir:1};
  const rowKey = r => (r.docId ? r.docId + ":" : "") + r.id;
  const fieldsForCache = new Map();
  const FIELDS_FOR = k => {
    let hit = fieldsForCache.get(k);
    if (hit) return hit;
    const dummy = {kind:k, points:k === "track" || k === "wire" || k === "bus" || k === "graphic" || k === "polygon" ? [[0, 0], [1, 0]] : null, x:0, y:0, w:1, h:1, diameter:1, drill:0, size:1, width:1, angle:0, ref:"", text:"", value:"", number:"", net:"", layer:"Top", io:"unspecified", style:"gnd"};
    const dummyDoc = {kind:"schematic", name:""};
    hit = FIELDS.filter(f => {
      if (f.key === "kind" || f.key === "sheet" || f.edit?.includes(k)) return true;
      const v = f.read(dummy, dummyDoc);
      return v != null && v !== "";
    }).map(f => f.key);
    fieldsForCache.set(k, hit);
    return hit;
  };
  const columns = (kind = state.kind) => {
    const dk = host?.doc?.()?.kind || "pcb", isSch = dk === "schematic";
    const allowed = kind ? new Set(FIELDS_FOR(kind)) : null;
    return FIELDS.filter(f => {
      if (f.pcb && isSch) return false;
      if (f.sch && !isSch) return false;
      if (f.key === "sheet" && state.scope !== "all-sheets") return false;
      return !allowed || f.key === "kind" || f.key === "sheet" || allowed.has(f.key);
    });
  };
  const listTitle = () => host?.doc?.().kind === "schematic" ? "SCH List" : "PCB List";
  function clearData() {
    list = [];
    picked.clear();
    rawCache = null;
  }
  function compute() {
    const d = host.doc();
    if (d.kind !== "pcb" && d.kind !== "schematic") {list = []; rawCache = null; return;}
    const proj = host.project?.() || null;
    const rev = typeof host.revision === "function" ? host.revision() : null;
    const sel = state.scope === "selection" ? host.selection() : null;
    const selSig = sel ? [...sel].join(",") : "";
    let base;
    if (rawCache && rev != null && rawCache.project === proj && rawCache.doc === d && rawCache.rev === rev &&
        rawCache.scope === state.scope && rawCache.kind === state.kind && rawCache.selSig === selSig) {
      base = rawCache.rows;
    } else {
      if (d.kind === "schematic" && state.scope === "all-sheets" && proj) {
        base = projectRows(proj, host.defs(), {kinds:state.kind ? [state.kind] : null});
      } else {
        base = rows(d, host.defs(), {kinds:state.kind ? [state.kind] : null, ids:sel});
      }
      rawCache = rev != null ? {project:proj, doc:d, rev, scope:state.scope, kind:state.kind, selSig, rows:base} : null;
    }
    activeCols = columns();
    const q = state.query.trim().toLowerCase();
    if (q) {
      list = base.filter(r => activeCols.some(f => String(r.cells[f.key] ?? "").toLowerCase().includes(q)));
    } else {
      list = base.slice();
    }
    if (state.sortKey && FIELD[state.sortKey]) {
      const key = state.sortKey, dir = state.sortDir;
      list.sort((a, b) => {
        const va = a.cells[key], vb = b.cells[key];
        if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
        return naturalCompare(String(va ?? ""), String(vb ?? "")) * dir;
      });
    }
    const live = new Set(list.map(rowKey));
    for (const k of [...picked]) if (!live.has(k)) picked.delete(k);
  }
  function fmt(f, v) {
    if (v == null || v === "") return "";
    if (f.length && typeof v === "number") return A().units.value(v, host.units()).toString();
    if (f.key === "rotation") return Number(v.toFixed(3)) + "°";
    return String(v);
  }
  function build() {
    panel = C.el("section", null, "pl-panel"); panel.setAttribute("role", "region"); panel.setAttribute("aria-label", "PCB List"); panel.hidden = true;
    const grip = C.el("div", null, "msg-grip pl-grip"); grip.setAttribute("aria-hidden", "true");
    const head = C.el("header", null, "pl-head ui-toolbar"); head.dataset.table = "";
    const scope = C.el("select", null, "ui-compact-field"); scope.setAttribute("aria-label", "Rows");
    scope.add(new Option("Selected objects", "selection")); scope.add(new Option("All objects", "all"));
    scope.onchange = () => {state.scope = scope.value; refresh();};
    const kind = C.el("select", null, "ui-compact-field"); kind.setAttribute("aria-label", "Object kind");
    kind.onchange = () => {state.kind = kind.value; refresh();};
    const filter = C.el("input", null, "ui-compact-field"); filter.type = "search"; filter.placeholder = "Filter…"; filter.setAttribute("aria-label", "Filter objects"); filter.spellcheck = false;
    filter.oninput = () => {state.query = filter.value; refresh();};
    filter.addEventListener("keydown", e => e.stopPropagation());
    const countNode = C.el("span", null, "pl-count");
    const field = C.el("select", null, "ui-compact-field"); field.setAttribute("aria-label", "Field to set");
    const value = C.el("input", null, "ui-compact-field"); value.type = "text"; value.placeholder = "Value"; value.setAttribute("aria-label", "New value"); value.spellcheck = false;
    const applyBtn = C.button("Set", bulk, "pl-apply ui-button", "Set this field on the chosen rows (one undo step)");
    applyBtn.dataset.variant = "primary"; applyBtn.dataset.size = "sm";
    value.addEventListener("keydown", e => {if (e.key === "Enter") {e.preventDefault(); bulk();} e.stopPropagation();});
    const close = C.button("×", () => toggle(false), "ui-close msg-close", "Close List");
    const title = C.el("h2", "PCB List");
    head.append(title, scope, kind, filter, countNode, C.el("span", null, "ui-toolbar-spacer"), C.el("span", "Set", "pl-label"), field, value, applyBtn, close);
    const scroller = C.el("div", null, "pl-grid"); scroller.tabIndex = 0;
    scroller.setAttribute("role", "grid"); scroller.setAttribute("aria-label", "Board objects"); scroller.setAttribute("aria-multiselectable", "true");
    const table = C.el("table", null, "ui-table"), thead = C.el("thead"), tbody = C.el("tbody");
    table.append(thead, tbody); scroller.append(table);
    const foot = C.el("footer", null, "msg-foot"), status = C.el("span"), hint = C.el("span", null, "msg-hint");
    hint.append("Click selects · Shift-click extends the selection · Double-click or ", WaffleShortcut.render("F2", {variant:"inline"}),
      " edits · ", WaffleShortcut.render("Mod+V", {variant:"inline"}), " pastes a column");
    status.setAttribute("role", "status"); foot.append(status, hint);
    panel.append(grip, head, scroller, foot);
    document.body.append(panel);
    const grid = WaffleWindowedTable(scroller, tbody, () => columns().length, paintRow, {rowHeight:22});
    ui = {title, scope, kind, kindFor: null, countNode, field, value, applyBtn, scroller, thead, tbody, grid, status};
    tbody.addEventListener("click", e => {const tr = e.target.closest("tr[data-r]"); if (!tr) return; const td = e.target.closest("td[data-c]"); clickRow(Number(tr.dataset.r), td ? Number(td.dataset.c) : activeC, e);});
    tbody.addEventListener("dblclick", e => {const td = e.target.closest("td[data-c]"), tr = e.target.closest("tr[data-r]"); if (td && tr) beginEdit(Number(tr.dataset.r), Number(td.dataset.c));});
    scroller.addEventListener("keydown", keys);
    scroller.addEventListener("paste", pasteColumn);
    grip.onpointerdown = e => {
      e.preventDefault();
      const start = e.clientY, height = panel.getBoundingClientRect().height;
      globalThis.WafflePointerDrag.follow(grip, e, {move: m => {panel.style.height = Math.max(120, Math.min(innerHeight * .8, height + start - m.clientY)) + "px"; grid.refresh();}});
    };
  }
  function header() {
    const tr = C.el("tr"), cols = activeCols.length ? activeCols : columns();
    cols.forEach(f => {
      const th = C.el("th"), sort = C.el("button", f.label + (f.length ? " (" + host.units() + ")" : ""), "ui-sheet-sort");
      sort.type = "button";
      if (state.sortKey === f.key) sort.dataset.dir = state.sortDir > 0 ? "asc" : "desc";
      sort.onclick = () => {if (state.sortKey === f.key) state.sortDir = -state.sortDir; else {state.sortKey = f.key; state.sortDir = 1;} refresh();};
      th.scope = "col"; if (f.edit) th.classList.add("pl-editable"); th.append(sort); tr.append(th);
    });
    ui.thead.replaceChildren(tr);
    const fields = cols.filter(f => f.edit && list.some(r => editable(f.key, r.item, host?.doc?.())));
    const prev = ui.field.value;
    ui.field.replaceChildren(...fields.map(f => new Option(f.label, f.key)));
    if (fields.some(f => f.key === prev)) ui.field.value = prev;
    ui.field.disabled = ui.value.disabled = ui.applyBtn.disabled = !fields.length || !list.length;
  }
  function paintRow(tr, r, i) {
    const chosen = picked.has(rowKey(r));
    tr.setAttribute("aria-selected", String(chosen));
    if (chosen) tr.classList.add("is-picked"); else tr.classList.remove("is-picked");
    const cols = activeCols.length ? activeCols : columns(), curDoc = host?.doc?.();
    cols.forEach((f, c) => {
      const td = C.el("td", fmt(f, r.cells[f.key]));
      td.dataset.c = String(c);
      if (f.length || f.key === "rotation") td.className = "num";
      if (f.edit && editable(f.key, r.item, curDoc)) td.classList.add("pl-can-edit");
      if (i === activeR && c === activeC) {td.classList.add("active"); td.id = "pl-active-cell";}
      tr.append(td);
    });
  }
  function refresh() {
    if (!panel || panel.hidden) return;
    if (editor) return;
    // The document kind picks the title (SCH List / PCB List) and the object kinds.
    const dk = host.doc().kind;
    if (ui.kindFor !== dk) {
      ui.kindFor = dk;
      const kinds = kindsOf(host.doc()), sheet = dk === "schematic";
      if (state.kind && !kinds[state.kind]) state.kind = "";
      if (!sheet && state.scope === "all-sheets") state.scope = "all";
      ui.scope.replaceChildren(new Option("Selected objects", "selection"), new Option(sheet ? "All objects (this sheet)" : "All objects", "all"),
        ...(sheet ? [new Option("All schematic sheets", "all-sheets")] : []));
      ui.scope.value = state.scope;
      const plural = label => label === "No ERC" ? label : /[^aeiou]y$/i.test(label) ? label.slice(0, -1) + "ies" : /s$/.test(label) ? label + "es" : label + "s";
      ui.kind.replaceChildren(new Option("All kinds", ""), ...Object.entries(kinds).map(([k, label]) => new Option(plural(label), k)));
      ui.kind.value = state.kind;
      ui.title.textContent = listTitle(); panel.setAttribute("aria-label", listTitle());
      ui.scroller.setAttribute("aria-label", sheet ? "Sheet objects" : "Board objects");
    }
    compute(); header();
    activeR = Math.min(activeR, Math.max(0, list.length - 1)); activeC = Math.min(activeC, columns().length - 1);
    ui.countNode.textContent = list.length + " object" + (list.length === 1 ? "" : "s") + (picked.size ? " · " + picked.size + " chosen" : "");
    ui.applyBtn.textContent = "Set on " + (picked.size || list.length);
    if (dk !== "pcb" && dk !== "schematic") ui.status.textContent = "Open a schematic sheet or a board layout to list its objects.";
    else if (!list.length) ui.status.textContent = state.scope === "selection" ? "Select objects on the " + (dk === "pcb" ? "board" : "sheet") + ", or show all objects." : "No objects of this kind.";
    else ui.status.textContent = "";
    ui.grid.refresh(list);
    if (list.length) ui.scroller.setAttribute("aria-activedescendant", "pl-active-cell");
  }
  function clickRow(r, c, e) {
    const row = list[r]; if (!row) return;
    if (e.shiftKey && list[activeR]) {const [a, b] = [Math.min(activeR, r), Math.max(activeR, r)]; for (let k = a; k <= b; k++) picked.add(rowKey(list[k]));}
    else if (e.ctrlKey || e.metaKey) {const k = rowKey(row); if (picked.has(k)) picked.delete(k); else picked.add(k);}
    else {picked = new Set([rowKey(row)]);}
    activeR = r; activeC = c;
    // Selecting rows selects the objects on the active sheet (or switches sheet when in All sheets mode).
    if (state.scope !== "selection") {
      if (row.docId && row.docId !== host.doc()?.id) host.selectDocument?.(row.docId);
      const curId = host.doc()?.id;
      const curIds = list.filter(x => picked.has(rowKey(x)) && (!x.docId || x.docId === curId)).map(x => x.id);
      if (curIds.length) host.select(curIds);
    }
    refresh();
  }
  function keys(e) {
    if (editor) return;
    const cols = columns().length;
    const mv = {ArrowDown:[1, 0], ArrowUp:[-1, 0], ArrowLeft:[0, -1], ArrowRight:[0, 1], PageDown:[10, 0], PageUp:[-10, 0]}[e.key];
    if (mv) {
      e.preventDefault(); e.stopPropagation();
      activeR = Math.max(0, Math.min(list.length - 1, activeR + mv[0])); activeC = Math.max(0, Math.min(cols - 1, activeC + mv[1]));
      if (e.shiftKey && mv[0] && list[activeR]) picked.add(rowKey(list[activeR]));
      ui.grid.scrollTo(activeR); refresh(); return;
    }
    if (e.key === " " && list[activeR]) {e.preventDefault(); e.stopPropagation(); const k = rowKey(list[activeR]); if (picked.has(k)) picked.delete(k); else picked.add(k); if (state.scope !== "selection") {const curId = host.doc()?.id; host.select(list.filter(x => picked.has(rowKey(x)) && (!x.docId || x.docId === curId)).map(x => x.id));} refresh(); return;}
    if ((e.key === "a" || e.key === "A") && (e.ctrlKey || e.metaKey)) {e.preventDefault(); e.stopPropagation(); picked = new Set(list.map(rowKey)); refresh(); return;}
    if (e.key === "F2" || e.key === "Enter") {e.preventDefault(); e.stopPropagation(); beginEdit(activeR, activeC); return;}
    if (e.key === "Escape") {e.preventDefault(); e.stopPropagation(); if (picked.size) {picked.clear(); refresh();} else toggle(false); return;}
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {e.preventDefault(); e.stopPropagation(); beginEdit(activeR, activeC, e.key); return;}
    if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
  }
  // Rows an edit applies to: every chosen row when the edited row is one of them.
  const targetsFor = row => picked.has(rowKey(row)) && picked.size > 1 ? list.filter(x => picked.has(rowKey(x))) : [row];
  function beginEdit(r, c, initial) {
    const row = list[r], f = columns()[c];
    if (!row || !f || !editable(f.key, row.item, host?.doc?.())) {host.info(f ? "“" + f.label + "” is read-only for " + (FIELD.kind.read(row || {}) || "this object") + "." : ""); return;}
    activeR = r; activeC = c; ui.grid.refresh();
    const td = ui.tbody.querySelector('tr[data-r="' + r + '"] td[data-c="' + c + '"]');
    if (!td) return;
    const layers = f.key === "layer" ? layerChoices(row.item) : null;
    const input = layers ? C.el("select") : C.el("input");
    if (layers) for (const l of layers) input.add(new Option(l, l)); else {input.type = "text"; input.spellcheck = false;}
    input.value = initial ?? (f.length ? fmt(f, row.cells[f.key]) : f.key === "rotation" ? String(row.cells.rotation) : String(row.cells[f.key] ?? ""));
    input.className = "ui-field pl-cell-editor"; input.dataset.gridEditing = ""; input.setAttribute("aria-label", f.label + " for " + (targetsFor(row).length > 1 ? targetsFor(row).length + " objects" : FIELD.kind.read(row.item)));
    td.replaceChildren(input); editor = input;
    const finish = commit => {
      if (editor !== input) return;
      editor = null;
      if (commit) set(targetsFor(row), f.key, input.value);
      refresh(); ui.scroller.focus({preventScroll:true});
    };
    input.addEventListener("keydown", e => {
      e.stopPropagation();
      if (e.key === "Enter" || e.key === "Tab") {e.preventDefault(); finish(true); if (e.key === "Tab") {activeC = Math.min(columns().length - 1, activeC + (e.shiftKey ? -1 : 1)); refresh();}}
      else if (e.key === "Escape") {e.preventDefault(); finish(false);}
    });
    input.addEventListener("blur", () => finish(true));
    input.focus(); if (input.select && initial == null) input.select();
  }
  function layerChoices(item) {
    const copper = globalThis.WaffleCanvas?.routingLayers?.(host.doc(), host.defs()) || ["Top", "Bottom"];
    if (item.kind === "track" || (item.kind === "polygon" && !item.cutout)) return copper;
    if (item.kind === "pad" || (item.kind === "polygon" && item.cutout)) return [...copper, "Multi"];
    return [...new Set([...copper, "Silk", "Bottom silk", "Mechanical", item.layer].filter(Boolean))];
  }
  function set(targets, field, text) {
    const rowsList = targets.map(t => typeof t === "string" ? {doc:host.doc(), docId:host.doc().id, id:t} : t);
    let res = null, scopes = [];
    try {
      host.edit(() => {
        if (state.scope === "all-sheets" && host.project?.()) {
          res = applyAcross(host.project(), host.defs(), rowsList, field, text, {unit:host.units()});
          scopes = res.touchedScopes;
        } else {
          const d = host.doc(), touched = new Set();
          res = apply(d, host.defs(), rowsList.map(r => r.id), field, text, {unit:host.units(), touched});
          if (touched.size) scopes = [{doc:d, items:[...touched]}];
        }
        if (res.errors.length || !res.changed) throw Object.assign(Error(res.errors[0] || "Nothing changed."), {quiet:!res.errors.length});
      }, undefined, () => scopes);
    } catch (e) {host.info(e.message); return res;}
    host.info(FIELD[field].label + " set on " + res.changed + " object" + (res.changed === 1 ? "" : "s") + (res.skipped ? " · " + res.skipped + " skipped" : "") + " (one undo step)");
    return res;
  }
  function bulk() {
    const targets = picked.size ? list.filter(r => picked.has(rowKey(r))) : list;
    if (!targets.length || !ui.field.value) return;
    if (set(targets, ui.field.value, ui.value.value)?.changed) ui.value.select();
  }
  // Paste lines from a spreadsheet down the active column, starting at the active row.
  function pasteColumn(e) {
    if (editor) return;
    const text = e.clipboardData?.getData("text/plain"); if (!text) return;
    const f = columns()[activeC], lines = text.replace(/\r/g, "").split("\n").filter((l, k, a) => l !== "" || k < a.length - 1).map(l => l.split("\t")[0]);
    if (!f?.edit) {host.info("“" + (f?.label || "This column") + "” is read-only."); return;}
    e.preventDefault();
    const docs = new Map((host.project?.()?.documents || [host.doc()]).map(d => [d.id, d]));
    const touchedByDoc = new Map(); let changed = 0, failed = 0;
    try {
      host.edit(() => {
        lines.forEach((v, k) => {
          const row = list[activeR + k]; if (!row) return;
          const d = docs.get(row.docId) || host.doc();
          let t = touchedByDoc.get(d); if (!t) touchedByDoc.set(d, t = new Set());
          const r = apply(d, host.defs(), [row.id], f.key, v, {unit:host.units(), touched:t});
          changed += r.changed; if (r.errors.length) failed++;
        });
        if (!changed) throw Error("Nothing pasted.");
      }, undefined, () => [...touchedByDoc.entries()].filter(([, s]) => s.size).map(([doc, s]) => ({doc, items:[...s]})));
    } catch (err) {host.info(err.message); return;}
    host.info("Pasted " + changed + " " + f.label.toLowerCase() + " value" + (changed === 1 ? "" : "s") + (failed ? " · " + failed + " rejected" : "") + " (one undo step)");
  }
  function toggle(show) {
    if (typeof document === "undefined") return;
    if (!panel) build();
    const on = show ?? panel.hidden;
    panel.hidden = !on;
    C.setChecked("pcb-list", on);
    if (on) {refresh(); ui.scroller.focus({preventScroll:true});}
    else {clearData(); ui.grid.refresh([]); host.canvas()?.focus();}
  }
  function open({scope = null, kind = null} = {}) {
    if (!panel) build();
    if (scope) {state.scope = scope; ui.scope.value = scope;}
    if (kind != null) {state.kind = kind; ui.kind.value = kind;}
    toggle(true);
  }
  function schedule() {rawCache = null; if (!panel || panel.hidden) return; clearTimeout(timer); timer = setTimeout(refresh, 60);}

  function attach(h) {
    host = h;
    host.registerAction("pcb-list", () => toggle());
    host.on("change", schedule);
    host.on("document", schedule);
    host.on("replace", () => {clearData(); schedule();});
    host.onProjectScope?.(s => s.add(clearData));
    host.on("selection", () => {if (state.scope === "selection") schedule();});
    if (typeof document === "undefined") return;
    C.menuItem("panels", "pcb-list", "List", {after:"nets-panel", checkable:true});
  }
  C?.ready(attach);

  return {rows, projectRows, apply, applyAcross, editable, FIELDS, FIELDS_FOR, columns, KINDS, SCH_KINDS, open, toggle, isOpen:() => !!panel && !panel.hidden, attach};
})();
