"use strict";
// List panel (Panels → List; SCH List on schematics, PCB List on boards): docked windowed
// grid with inline edit, spreadsheet column paste, and single-undo bulk apply.
globalThis.WafflePCBList = (() => {
  const C = globalThis.WaffleNavCommon, A = () => globalThis.Waffle;
  const KINDS = {part: "Component", track: "Track", via: "Via", pad: "Pad", label: "Text", polygon: "Polygon", graphic: "Graphic"};
  const SCH_KINDS = {
    part: "Component", wire: "Wire", bus: "Bus", busentry: "Bus Entry", netlabel: "Net Label", power: "Power Port", port: "Port",
    offsheet: "Off Sheet Connector", junction: "Junction", label: "Text", textframe: "Text Frame", note: "Note", noerc: "No ERC", directive: "Directive",
    sheetsymbol: "Sheet Symbol", harnessconnector: "Harness Connector", signalharness: "Signal Harness",
    graphic: "Graphic", image: "Image", imageMarkup: "Image Annotation", compilemask: "Compile Mask", blanket: "Blanket"
  };
  const kindsOf = doc => doc?.kind === "schematic" ? SCH_KINDS : KINDS;
  const itemKind = (doc, i) => {
    const k = i?.kind;
    if (doc?.kind !== "schematic") return k;
    return k === "textframe" ? (A()?.isNoteTextFrame?.(i) ? "note" : "textframe") : k === "text" ? "label" : k;
  };
  const kindLabel = i => KINDS[i?.kind] || SCH_KINDS[itemKind({kind: "schematic"}, i)] || i?.kind;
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
    return globalThis.WaffleSchObjects?.rotatable ? WaffleSchObjects.rotatable(i) : (i.kind === "image" && !!i.asset) || ["port", "offsheet", "busentry"].includes(i.kind);
  };
  const parseBool = raw => /^(1|y|yes|true|t|on)$/i.test(raw) ? true : /^(0|n|no|false|f|off)$/i.test(raw) ? false : null;
  const setOrDel = (obj, k, val) => { if (val) obj[k] = val; else delete obj[k]; };
  const schNetOf = (i, doc, ctx) => doc?.kind !== "schematic" ? "" : i.kind === "bus" ? (i.net || "") : A().itemNet(doc, i, ctx?.nets);

  const FIELDS = [
    {key: "sheet", label: "Sheet", sch: true, read: (i, doc) => doc?.name || ""},
    {key: "kind", label: "Object", read: kindLabel},
    {key: "name", label: "Designator / Text", read: i => i.kind === "part" ? i.ref : i.kind === "pad" ? i.number ?? "" : i.kind === "sheetsymbol" ? i.name ?? "" : i.kind === "harnessconnector" ? i.harnessType ?? "" : NAMED.has(i.kind) ? i.text ?? "" : "", edit: ["part", ...NAMED, "sheetsymbol"]},
    {key: "value", label: "Comment", read: i => i.kind === "part" ? i.value ?? "" : "", edit: ["part"]},
    {key: "schNet", label: "Net", sch: true, read: schNetOf, edit: ["netlabel", "power", "port", "offsheet", "bus"]},
    {key: "libRef", label: "Symbol", sch: true, read: (i, _d, ctx) => i.kind === "part" ? ctx?.defs?.get?.(i.def)?.name || "" : ""},
    {key: "footprint", label: "Footprint", sch: true, read: (i, _d, ctx) => { if (i.kind !== "part") return ""; return A().placedFootprint(ctx?.defs, i, _d)?.name || i.footprintName || ""; }, edit: ["part"]},
    {key: "io", label: "I/O Type", sch: true, read: i => i.kind === "port" || i.kind === "offsheet" ? (A()?.offsheetIO?.(i.io) || i.io || "unspecified") : "", edit: ["port", "offsheet"]},
    {key: "style", label: "Style", sch: true, read: i => i.kind === "power" ? (i.style || "gnd") : i.kind === "noerc" ? (i.symbol || (Array.isArray(i.checks) && i.checks.length ? "triangle" : "cross")) : "", edit: ["power", "noerc"]},
    {key: "layer", label: "Layer", pcb: true, read: i => i.layer || (i.kind === "via" ? "Multi" : i.kind === "part" ? "Top" : ""), edit: ["track", "label", "graphic", "polygon", "pad"]},
    {key: "net", label: "Net", pcb: true, read: i => i.kind === "part" ? "" : i.net || "", edit: ["track", "via", "pad", "polygon"]},
    {key: "x", label: "X", length: true, read: i => i.points ? i.points[0][0] : i.x, edit: ["part", "via", "pad", "label", ...PLACED]},
    {key: "y", label: "Y", length: true, read: i => i.points ? i.points[0][1] : i.y, edit: ["part", "via", "pad", "label", ...PLACED]},
    {key: "w", label: "Width", sch: true, length: true, read: i => SIZED_KINDS.includes(i.kind) ? i.w ?? null : i.kind === "port" ? i.width ?? null : null, edit: [...SIZED_KINDS, "port"], min: .01},
    {key: "h", label: "Height", sch: true, length: true, read: i => SIZED_KINDS.includes(i.kind) ? i.h ?? null : null, edit: SIZED_KINDS, min: .01},
    {key: "width", label: "Width", pcb: true, length: true, read: i => i.kind === "track" || i.kind === "graphic" || i.kind === "polygon" ? i.width : null, edit: ["track", "graphic"], min: .001},
    {key: "lineWidth", label: "Line Width", sch: true, length: true, read: i => i.kind === "wire" || i.kind === "bus" || i.kind === "signalharness" || i.kind === "graphic" ? i.width ?? null : null, edit: ["wire", "bus", "signalharness", "graphic"], min: .001},
    {key: "size", label: "Size", pcb: true, length: true, read: i => i.kind === "via" ? i.diameter : i.kind === "pad" ? i.w : i.kind === "label" ? i.size : null, edit: ["via", "pad", "label"], min: .001},
    {key: "schSize", label: "Text Size", sch: true, length: true, read: i => i.kind === "label" || i.kind === "netlabel" || i.kind === "textframe" || i.kind === "busentry" ? i.size ?? null : null, edit: ["label", "netlabel", "textframe", "busentry"], min: .01},
    {key: "drill", label: "Hole", pcb: true, length: true, read: i => i.kind === "via" || i.kind === "pad" ? i.drill ?? null : null, edit: ["via", "pad"], min: 0},
    {key: "rotation", label: "Rotation", read: (i, doc) => canRotate(i, doc) ? i.angle || 0 : null, edit: ROTATABLE},
    {key: "mirrored", label: "Mirrored", sch: true, bool: true, read: i => i.kind === "part" ? (i.mirror ? "Yes" : "No") : "", edit: ["part"]},
    {key: "componentKind", label: "Type", sch: true, read: (i, _d, ctx) => i.kind === "part" ? (globalThis.WaffleSchObjects?.componentKind?.(i, ctx?.defs?.get?.(i.def)) || i.componentKind || "standard") : "", edit: ["part"]},
    {key: "netClass", label: "Net Class", sch: true, read: i => i.netClass || "", edit: ["netlabel", "port", "power", "offsheet", "wire", "directive", "blanket"]},
    {key: "locked", label: "Locked", sch: true, bool: true, read: i => i.locked ? "Yes" : "No", edit: ["part", "wire", "bus", "signalharness", "graphic", ...PLACED, "label"]},
    {key: "length", label: "Length", pcb: true, length: true, read: i => i.points && i.kind === "track" ? A().pathLength(i) : null}
  ];
  const FIELD = Object.fromEntries(FIELDS.map(f => [f.key, f]));

  const fieldAllowed = (f, doc) => !!f && !(f.pcb && doc?.kind === "schematic") && !(f.sch && doc?.kind === "pcb");
  function editable(field, item, doc) {
    const f = FIELD[field];
    if (!item || !f?.edit?.includes(item.kind) || !fieldAllowed(f, doc)) return false;
    if ((field === "net" && item.kind === "polygon" && item.cutout) || (field === "name" && isRichTextFrame(item))) return false;
    if (field === "rotation") return canRotate(item, doc);
    return !((field === "w" || field === "h") && item.kind === "blanket" && Array.isArray(item.points));
  }

  function rows(doc, defs, {kinds = null, ids = null, conn = null, project = null, instanceId = null} = {}) {
    const want = ids ? new Set(ids) : null, ks = kinds ? new Set(kinds) : null, out = [];
    // The sheet's nets by their compiled names (WaffleHierarchy.sheetNets: instanceId's on a repeated sheet), read
    // on the first row that needs one.
    let c = conn || undefined;
    const ctx = {defs, nets: () => c ??= globalThis.WaffleHierarchy.sheetNets(project, doc, defs || new Map(), undefined, instanceId)};
    for (const i of doc.items) {
      if (want && !want.has(i.id)) continue;
      const k = itemKind(doc, i);
      if ((ks && !ks.has(k)) || !kindsOf(doc)[k] || A().isImplicitWire?.(i)) continue;
      const cells = {};
      for (const f of FIELDS) cells[f.key] = f.read(i, doc, ctx);
      out.push({id: i.id, docId: doc.id, sheet: doc.name || "", kind: k, item: i, cells});
    }
    return out;
  }
  function projectRows(project, defs, {kinds = null, ids = null, docIds = null} = {}) {
    const allowed = docIds ? new Set(docIds) : null, out = [];
    for (const d of project?.documents || []) if (d.kind === "schematic" && (!allowed || allowed.has(d.id))) out.push(...rows(d, defs, {kinds, ids, project}));
    return out;
  }
  function apply(doc, defs, ids, field, text, {unit = "mm", layers = null, touched = null} = {}) {
    const f = FIELD[field], U = A().units, want = new Set(ids), res = {changed: 0, skipped: 0, errors: []};
    const err = m => { res.errors.push(m); return res; };
    if (!f?.edit || !fieldAllowed(f, doc)) return err("“" + (f?.label || field) + "” cannot be edited.");
    const raw = String(text ?? "").trim();
    let num = null, boolVal = null;
    if (f.length) {
      num = U.parse(raw, unit);
      if (!Number.isFinite(num) || Math.abs(num) > 1e7 || (f.min != null && num < f.min))
        return err("Enter a length such as 0.25mm or 10mil" + (f.min ? " (at least " + U.format(f.min, unit) + ")" : "") + ".");
    }
    if (f.bool && (boolVal = parseBool(raw)) === null) return err("Enter Yes or No.");
    if (field === "rotation") {
      num = Number(raw.replace(/°$/, ""));
      if (!Number.isFinite(num)) return err("Enter an angle in degrees.");
      num = ((num % 360) + 360) % 360;
      if (doc?.kind === "schematic") {
        const snapped = Math.round(num / 90) * 90;
        if (Math.abs(num - snapped) > 1e-6) return err("Schematic rotation must be a multiple of 90°.");
        num = snapped % 360;
      }
    }
    if (field === "io") {
      const validIO = globalThis.WaffleSchObjects?.IO || ["unspecified", "input", "output", "bidirectional"];
      if (!validIO.includes(raw.toLowerCase())) return err("I/O type must be one of: " + validIO.join(", ") + ".");
    }
    if (field === "componentKind") {
      const validCK = globalThis.WaffleSchObjects?.COMPONENT_KINDS || ["standard", "mechanical", "graphical", "netTie", "netTieNoBom", "standardNoBom", "jumper"];
      if (!validCK.includes(raw)) return err("Component type must be one of: " + validCK.join(", ") + ".");
    }
    if (field === "layer" && layers && !layers.includes(raw)) return err("Unknown layer “" + raw + "”. Use one of: " + layers.join(", ") + ".");
    if ((field === "name" || field === "schNet") && !raw) return err(field === "schNet" ? "Enter a net name." : "Enter a designator or text.");

    const refs = field === "name" ? new Set(doc.items.filter(i => i.kind === "part" && !want.has(i.id)).map(i => i.ref)) : null;
    const targets = doc.items.filter(i => want.has(i.id));
    const WE = doc.kind === "schematic" && ["mirrored", "x", "y", "rotation"].includes(field) ? globalThis.WaffleWireEdit : null;
    const beforePolys = WE?.wireSnapshot ? WE.wireSnapshot(doc, defs, targets.filter(i => i.kind === "part")) : [];
    const schMoved = [];
    for (const i of targets) {
      if (!editable(field, i, doc)) { res.skipped++; continue; }
      const def = defs?.get?.(i.def);
      let moved;
      switch (field) {
        case "name":
          if (i.kind === "part") { if (refs.has(raw) || want.size > 1) { res.skipped++; continue; } i.ref = raw; }
          else if (i.kind === "sheetsymbol") i.name = raw;
          else { if (i.role === "frame" && raw.length > 300) { res.skipped++; continue; } i.text = raw; if (i.kind === "netlabel" && i.autoName) delete i.autoName; }
          break;
        case "value": i.value = raw; break;
        case "schNet":
          if (i.kind === "bus") i.net = raw;
          else { i.text = raw; if (i.kind === "netlabel" && i.autoName) delete i.autoName; }
          break;
        case "footprint": setOrDel(i, "footprintName", raw); break;
        case "io": { const io = raw.toLowerCase(); setOrDel(i, "io", i.kind === "offsheet" && io === "unspecified" ? "" : io); break; }
        case "style":
          if (i.kind === "power") {
            if (!Object.hasOwn(globalThis.WaffleSchObjects?.POWER || {gnd: 4, signal: 5, earth: 6, bar: 2, arrow: 1, circle: 0, wave: 3}, raw)) { res.skipped++; continue; }
            i.style = raw;
          } else if (i.kind === "noerc") {
            if (!(globalThis.WaffleSchObjects?.NOERC_SYMBOLS || ["cross", "thinCross", "triangle", "circle", "checkbox"]).includes(raw)) { res.skipped++; continue; }
            setOrDel(i, "symbol", raw === "cross" ? "" : raw);
          }
          break;
        case "w": case "h":
          if (i.kind === "port") { if (field === "w") i.width = num; else { res.skipped++; continue; } }
          else if (i.kind === "sheetsymbol" || i.kind === "harnessconnector") moved = globalThis.WaffleSchObjects?.resizeBox?.(doc, defs, i, field, num) || (i[field] = num, [i]);
          else i[field] = num;
          break;
        case "lineWidth": case "width": i.width = num; break;
        case "schSize": i.size = num; break;
        case "mirrored":
          moved = A().transformPart(doc, i, def, {mirror: boolVal}, undefined, {defs, avoidPinShorts: true});
          if (!i.mirror) delete i.mirror;
          if (WE) schMoved.push(...moved);
          break;
        case "componentKind": setOrDel(i, "componentKind", raw === "standard" ? "" : raw); break;
        case "netClass": setOrDel(i, "netClass", raw); break;
        case "locked": setOrDel(i, "locked", boolVal ? true : ""); break;
        case "net": i.net = raw; break;
        case "layer": i.layer = raw; break;
        case "drill":
          if (i.kind === "via" && num >= i.diameter) { res.skipped++; continue; }
          if (i.kind === "pad") {
            if (num >= Math.min(i.w, i.h) && num > 0) { res.skipped++; continue; }
            const next = A().padDimensions(i, "drill", num);
            for (const k of ["drill", "layer", "slotLength", "slotAngle", "holeOnly", "plated"]) if (Object.hasOwn(next, k)) i[k] = next[k]; else delete i[k];
            break;
          }
          i.drill = num; break;
        case "size":
          if (i.kind === "via") { if (num <= (i.drill || 0)) { res.skipped++; continue; } i.diameter = num; }
          else if (i.kind === "pad") {
            const height = Number(((i.h || num) * (num / (i.w || num))).toFixed(6));
            if (i.drill > 0 && i.drill >= Math.min(num, height)) { res.skipped++; continue; }
            i.w = num; i.h = height;
          } else i.size = num;
          break;
        case "x": case "y":
          if (i.kind === "part") { moved = A().transformPart(doc, i, def, {[field]: num}, undefined, {defs}); if (WE) schMoved.push(...moved); }
          else if (i.kind === "blanket" && Array.isArray(i.points) && i.points.length >= 3)
            A().moveItem(i, field === "x" ? num - i.points[0][0] : 0, field === "y" ? num - i.points[0][1] : 0);
          else i[field] = num;
          break;
        case "rotation":
          if (i.kind === "part") { moved = A().transformPart(doc, i, def, {angle: num}, undefined, {defs}); if (WE) schMoved.push(...moved); } else i.angle = num;
          break;
        default: res.skipped++; continue;
      }
      if (touched) for (const item of moved || [i]) touched.add(item);
      res.changed++;
    }
    if (WE?.finish && (schMoved.length || beforePolys.length)) {
      const wired = WE.finish(doc, defs, schMoved, {allowSplit: want.size === 1, beforePolys});
      if (touched) for (const item of wired) touched.add(item);
    }
    return res;
  }

  function applyAcross(project, defs, targets, field, text, opts = {}) {
    const byDoc = new Map(), docs = new Map((project?.documents || []).map(d => [d.id, d]));
    for (const t of targets || []) {
      const d = t.doc || docs.get(t.docId); if (!d) continue;
      let ids = byDoc.get(d); if (!ids) byDoc.set(d, ids = []); ids.push(t.id);
    }
    const out = {changed: 0, skipped: 0, errors: [], touchedScopes: []};
    for (const [d, ids] of byDoc) {
      const touched = new Set(), r = apply(d, defs, ids, field, text, {...opts, touched});
      out.changed += r.changed; out.skipped += r.skipped;
      for (const e of r.errors) if (!out.errors.includes(e)) out.errors.push(e);
      if (touched.size) out.touchedScopes.push({doc: d, items: [...touched]});
    }
    return out;
  }

  // ------------------------------------------------------------------ UI
  let host = null, panel = null, ui = null, list = [], picked = new Set(), activeR = 0, activeC = 1, editor = null, timer = 0, rawCache = null, activeCols = [];
  const naturalCompare = new Intl.Collator("en", {numeric: true}).compare;
  const state = {scope: "selection", kind: "", query: "", sortKey: "", sortDir: 1};
  const rowKey = r => (r.docId ? r.docId + ":" : "") + r.id;
  const fieldsForCache = new Map();
  const FIELDS_FOR = k => {
    let hit = fieldsForCache.get(k);
    if (hit) return hit;
    const dummy = {kind: k, def: "d", points: ["track", "wire", "bus", "signalharness", "graphic", "polygon"].includes(k) ? [[0, 0], [1, 0]] : null, x: 0, y: 0, w: 1, h: 1, diameter: 1, drill: 0, size: 1, width: 1, angle: 0, ref: "", text: "", value: "", number: "", net: k === "wire" || k === "bus" ? "N" : "", layer: "Top", io: "unspecified", style: "gnd"};
    const dummyDoc = {kind: "schematic", name: ""}, dummyCtx = {defs: new Map([["d", {name: "X"}]])};
    hit = FIELDS.filter(f => f.key === "kind" || f.key === "sheet" || f.edit?.includes(k) || (v => v != null && v !== "")(f.read(dummy, dummyDoc, dummyCtx))).map(f => f.key);
    fieldsForCache.set(k, hit);
    return hit;
  };
  const columns = (kind = state.kind) => {
    const isSch = (host?.doc?.()?.kind || "pcb") === "schematic", allowed = kind ? new Set(FIELDS_FOR(kind)) : null;
    return FIELDS.filter(f => !(f.pcb && isSch) && !(f.sch && !isSch) && !(f.key === "sheet" && state.scope !== "all-sheets") && (!allowed || f.key === "kind" || f.key === "sheet" || allowed.has(f.key)));
  };
  const listTitle = () => host?.doc?.().kind === "schematic" ? "SCH List" : "PCB List";
  const clearData = () => { list = []; picked.clear(); rawCache = null; };

  function compute() {
    const d = host.doc();
    if (d.kind !== "pcb" && d.kind !== "schematic") { list = []; rawCache = null; return; }
    const proj = host.project?.() || null, rev = typeof host.revision === "function" ? host.revision() : null;
    const sel = state.scope === "selection" ? host.selection() : null, selSig = sel ? [...sel].join(",") : "";
    const instanceId = d.kind === "schematic" ? WaffleNavCommon.paletteInstance(host, d.id) || null : null;
    let base;
    if (rawCache && rev != null && rawCache.project === proj && rawCache.doc === d && rawCache.rev === rev &&
        rawCache.scope === state.scope && rawCache.kind === state.kind && rawCache.selSig === selSig && rawCache.instanceId === instanceId) base = rawCache.rows;
    else {
      base = d.kind === "schematic" && state.scope === "all-sheets" && proj
        ? projectRows(proj, host.defs(), {kinds: state.kind ? [state.kind] : null})
        : rows(d, host.defs(), {kinds: state.kind ? [state.kind] : null, ids: sel, project: proj, instanceId});
      rawCache = rev != null ? {project: proj, doc: d, rev, scope: state.scope, kind: state.kind, selSig, instanceId, rows: base} : null;
    }
    activeCols = columns();
    const rawQ = state.query.trim();
    const qf = rawQ ? globalThis.WaffleQueryFilter?.compile?.(rawQ, proj, d, {
      defs: host.defs?.(), revision: rev,
      docs: d.kind === "schematic" && state.scope === "all-sheets" && proj ? proj.documents : [d]
    }) : null;
    if (qf && (qf.mode === "query" || qf.mode === "error")) {
      list = base.filter(r => r.kind === "part" ? qf.matchesPart(r.item || r.cells.name) : qf.matchesItem(r.item || {id: r.id, ref: r.cells.name, net: r.cells.net || r.cells.schNet, kind: r.kind}));
    } else {
      const q = rawQ.toLowerCase();
      list = q ? base.filter(r => {
        if (r._hayCols !== activeCols) {
          r._hayCols = activeCols;
          r._hay = activeCols.map(f => String(r.cells[f.key] ?? "")).join("\0").toLowerCase();
        }
        return r._hay.includes(q);
      }) : base.slice();
    }
    if (state.sortKey && FIELD[state.sortKey]) {
      const key = state.sortKey, dir = state.sortDir;
      list.sort((a, b) => {
        const va = a.cells[key], vb = b.cells[key];
        return (typeof va === "number" && typeof vb === "number" ? va - vb : naturalCompare(String(va ?? ""), String(vb ?? ""))) * dir;
      });
    }
    const live = new Set(list.map(rowKey));
    for (const k of [...picked]) if (!live.has(k)) picked.delete(k);
  }
  const fmt = (f, v) => v == null || v === "" ? "" : f.length && typeof v === "number" ? A().units.value(v, host.units()).toString() : f.key === "rotation" ? Number(v.toFixed(3)) + "°" : String(v);

  function build() {
    panel = C.el("section", null, "pl-panel"); panel.setAttribute("role", "region"); panel.setAttribute("aria-label", "PCB List"); panel.hidden = true;
    const grip = C.el("div", null, "msg-grip pl-grip"); grip.setAttribute("aria-hidden", "true");
    // One toolbar that wraps in a dock column: the scope and kind, the filter, then the bulk setter once there are rows.
    const head = C.el("header", null, "pl-head ui-toolbar"); head.dataset.table = ""; head.dataset.wrap = "";
    const mkSel = (aria, onChange) => { const s = C.el("select", null, "ui-compact-field"); s.setAttribute("aria-label", aria); if (onChange) s.onchange = () => onChange(s.value); return s; };
    const scope = mkSel("Rows", v => { state.scope = v; refresh(); });
    scope.add(new Option("Selected objects", "selection")); scope.add(new Option("All objects", "all"));
    const kind = mkSel("Object kind", v => { state.kind = v; refresh(); });
    const filter = C.el("input", null, "ui-compact-field"); filter.placeholder = "Filter objects"; filter.setAttribute("aria-label", "Filter objects"); filter.spellcheck = false;
    let filterTimer = 0;
    filter.oninput = () => {
      state.query = filter.value;
      clearTimeout(filterTimer);
      if (globalThis.WaffleQueryFilter?.looksLikeQuery?.(state.query)) filterTimer = setTimeout(refresh, 90);
      else refresh();
    };
    const filterWrap = WaffleUI.searchField(filter, {type: "search", size: "compact"});
    filter.addEventListener("keydown", e => e.stopPropagation());
    globalThis.WaffleLazy?.queryFilter?.(filter, {project: () => host.project?.(), doc: () => host.doc?.(), onReady: () => refresh(), onAccept: () => { state.query = filter.value; refresh(); }});
    const field = mkSel("Field to set");
    const value = C.el("input", null, "ui-compact-field"); value.type = "text"; value.placeholder = "Value"; value.setAttribute("aria-label", "New value"); value.spellcheck = false;
    const applyBtn = C.button("Set", bulk, "pl-apply ui-button", "Set this field on the chosen rows (one undo step)");
    applyBtn.dataset.variant = "primary"; applyBtn.dataset.size = "sm";
    value.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); bulk(); } e.stopPropagation(); });
    const close = C.button("×", () => toggle(false), "ui-close msg-close", "Close List"), title = C.el("h2", "PCB List");
    head.append(title, scope, kind, filterWrap, C.el("span", null, "ui-toolbar-spacer"), field, value, applyBtn, close);
    const scroller = C.el("div", null, "pl-grid"); scroller.tabIndex = 0;
    scroller.setAttribute("role", "grid"); scroller.setAttribute("aria-label", "Board objects"); scroller.setAttribute("aria-multiselectable", "true");
    const table = C.el("table", null, "ui-table"), thead = C.el("thead"), tbody = C.el("tbody");
    // With no rows the grid gives way to what is missing and, for an empty selection, the action that fills it.
    const empty = C.el("div", null, "ui-empty"), emptyTitle = C.el("p", "Nothing selected", "ui-empty-title"), emptyText = C.el("p"), emptyActions = C.el("div", null, "ui-empty-actions");
    emptyActions.append(C.button("Show all objects", () => { state.scope = ui.scope.value = "all"; refresh(); }, "ui-button"));
    empty.append(emptyTitle, emptyText, emptyActions);
    table.append(thead, tbody); scroller.append(table, empty);
    const foot = C.el("footer", null, "msg-foot"), status = C.el("span"), hint = C.el("span", null, "msg-hint");
    hint.append("Click selects · Shift-click extends the selection · Double-click or ", WaffleShortcut.render("F2", {variant: "inline"}), " edits · ", WaffleShortcut.render("Mod+V", {variant: "inline"}), " pastes a column");
    status.setAttribute("role", "status"); foot.append(status, hint);
    panel.append(grip, head, scroller, foot); document.body.append(panel);
    const grid = WaffleWindowedTable(scroller, tbody, () => columns().length, paintRow, {rowHeight: 22});
    ui = {title, scope, kind, kindFor: null, field, value, applyBtn, scroller, table, empty, emptyTitle, emptyText, emptyActions, thead, tbody, grid, status};
    tbody.addEventListener("click", e => { const tr = e.target.closest("tr[data-r]"); if (!tr) return; const td = e.target.closest("td[data-c]"); clickRow(Number(tr.dataset.r), td ? Number(td.dataset.c) : activeC, e); });
    tbody.addEventListener("dblclick", e => { const td = e.target.closest("td[data-c]"), tr = e.target.closest("tr[data-r]"); if (td && tr) beginEdit(Number(tr.dataset.r), Number(td.dataset.c)); });
    scroller.addEventListener("keydown", keys); scroller.addEventListener("paste", pasteColumn);
    grip.onpointerdown = e => {
      e.preventDefault();
      const start = e.clientY, height = panel.getBoundingClientRect().height;
      globalThis.WafflePointerDrag.follow(grip, e, {move: m => { panel.style.height = Math.max(120, Math.min(innerHeight * .8, height + start - m.clientY)) + "px"; grid.refresh(); }});
    };
  }

  function header() {
    const tr = C.el("tr"), cols = activeCols.length ? activeCols : columns();
    for (const f of cols) {
      const th = C.el("th"), active = state.sortKey === f.key;
      const label = f.label + (f.length ? " (" + host.units() + ")" : "") + (active ? (state.sortDir > 0 ? " ▲" : " ▼") : "");
      th.scope = "col";
      if (active) th.setAttribute("aria-sort", state.sortDir > 0 ? "ascending" : "descending");
      if (f.edit) th.classList.add("pl-editable");
      th.append(WaffleUI.nativeButton(label, () => { if (state.sortKey === f.key) state.sortDir = -state.sortDir; else { state.sortKey = f.key; state.sortDir = 1; } refresh(); }, null, null, {variant: "quiet", size: "sm"}));
      tr.append(th);
    }
    ui.thead.replaceChildren(tr);
    const fields = cols.filter(f => f.edit && list.some(r => editable(f.key, r.item, host?.doc?.()))), prev = ui.field.value;
    ui.field.replaceChildren(...fields.map(f => new Option(f.label, f.key)));
    if (fields.some(f => f.key === prev)) ui.field.value = prev;
    ui.field.disabled = ui.value.disabled = ui.applyBtn.disabled = !fields.length || !list.length;
  }

  function paintRow(tr, r, i) {
    const chosen = picked.has(rowKey(r)), cols = activeCols.length ? activeCols : columns(), curDoc = host?.doc?.();
    tr.setAttribute("aria-selected", String(chosen)); tr.classList.toggle("is-picked", chosen);
    cols.forEach((f, c) => {
      const td = C.el("td", fmt(f, r.cells[f.key])); td.dataset.c = String(c);
      if (f.length || f.key === "rotation") td.className = "num";
      if (f.edit && editable(f.key, r.item, curDoc)) td.classList.add("pl-can-edit");
      if (i === activeR && c === activeC) { td.classList.add("active"); td.id = "pl-active-cell"; }
      tr.append(td);
    });
  }

  function refresh() {
    if (!panel || panel.hidden || editor) return;
    const dk = host.doc().kind;
    if (ui.kindFor !== dk) {
      ui.kindFor = dk;
      const kinds = kindsOf(host.doc()), sheet = dk === "schematic";
      if (state.kind && !kinds[state.kind]) state.kind = "";
      if (!sheet && state.scope === "all-sheets") state.scope = "all";
      ui.scope.replaceChildren(new Option("Selected objects", "selection"), new Option(sheet ? "All objects (this sheet)" : "All objects", "all"), ...(sheet ? [new Option("All schematic sheets", "all-sheets")] : []));
      ui.scope.value = state.scope;
      const plural = l => l === "No ERC" ? l : /[^aeiou]y$/i.test(l) ? l.slice(0, -1) + "ies" : /s$/.test(l) ? l + "es" : l + "s";
      ui.kind.replaceChildren(new Option("All kinds", ""), ...Object.entries(kinds).map(([k, l]) => new Option(plural(l), k)));
      ui.kind.value = state.kind;
      ui.title.textContent = listTitle(); panel.setAttribute("aria-label", listTitle());
      ui.scroller.setAttribute("aria-label", sheet ? "Sheet objects" : "Board objects");
    }
    compute(); header();
    activeR = Math.min(activeR, Math.max(0, list.length - 1)); activeC = Math.min(activeC, columns().length - 1);
    ui.status.textContent = !list.length ? "" : list.length + " object" + (list.length === 1 ? "" : "s") + (picked.size ? " · " + picked.size + " chosen" : "");
    ui.applyBtn.textContent = "Set on " + (picked.size || list.length);
    for (const n of [ui.field, ui.value, ui.applyBtn]) n.hidden = !list.length;
    const listed = dk === "pcb" || dk === "schematic", unselected = listed && state.scope === "selection";
    ui.table.hidden = !list.length; ui.empty.hidden = !!list.length;
    ui.emptyTitle.hidden = ui.emptyActions.hidden = !unselected;
    ui.emptyText.textContent = !listed ? "Open a schematic sheet or a board layout to list its objects."
      : unselected ? "Select objects on the " + (dk === "pcb" ? "board" : "sheet") + ", or show all objects." : "No objects of this kind.";
    ui.grid.refresh(list);
    if (list.length) ui.scroller.setAttribute("aria-activedescendant", "pl-active-cell");
  }

  function selectPickedOnCurrentDoc(requireNonEmpty = false) {
    const curId = host.doc()?.id, curIds = list.filter(x => picked.has(rowKey(x)) && (!x.docId || x.docId === curId)).map(x => x.id);
    if (!requireNonEmpty || curIds.length) host.select(curIds);
  }
  const togglePick = k => { if (picked.has(k)) picked.delete(k); else picked.add(k); };
  function clickRow(r, c, e) {
    const row = list[r]; if (!row) return;
    if (e.shiftKey && list[activeR]) for (let k = Math.min(activeR, r), end = Math.max(activeR, r); k <= end; k++) picked.add(rowKey(list[k]));
    else if (e.ctrlKey || e.metaKey) togglePick(rowKey(row));
    else picked = new Set([rowKey(row)]);
    activeR = r; activeC = c;
    if (state.scope !== "selection") { if (row.docId && row.docId !== host.doc()?.id) host.selectDocument?.(row.docId); selectPickedOnCurrentDoc(true); }
    refresh();
  }
  function keys(e) {
    if (editor) return;
    const cols = columns().length, stop = () => { e.preventDefault(); e.stopPropagation(); };
    const mv = {ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], PageDown: [10, 0], PageUp: [-10, 0]}[e.key];
    if (mv) {
      stop();
      activeR = Math.max(0, Math.min(list.length - 1, activeR + mv[0])); activeC = Math.max(0, Math.min(cols - 1, activeC + mv[1]));
      if (e.shiftKey && mv[0] && list[activeR]) picked.add(rowKey(list[activeR]));
      ui.grid.scrollTo(activeR); refresh(); return;
    }
    if (e.key === " " && list[activeR]) { stop(); togglePick(rowKey(list[activeR])); if (state.scope !== "selection") selectPickedOnCurrentDoc(); refresh(); return; }
    if ((e.key === "a" || e.key === "A") && (e.ctrlKey || e.metaKey)) { stop(); picked = new Set(list.map(rowKey)); refresh(); return; }
    if (e.key === "F2" || e.key === "Enter") { stop(); beginEdit(activeR, activeC); return; }
    if (e.key === "Escape") { stop(); if (picked.size) { picked.clear(); refresh(); } else toggle(false); return; }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { stop(); beginEdit(activeR, activeC, e.key); return; }
    if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
  }

  const targetsFor = row => picked.has(rowKey(row)) && picked.size > 1 ? list.filter(x => picked.has(rowKey(x))) : [row];
  function beginEdit(r, c, initial) {
    const row = list[r], f = columns()[c];
    if (!row || !f || !editable(f.key, row.item, host?.doc?.())) { host.info(f ? "“" + f.label + "” is read-only for " + (FIELD.kind.read(row?.item || {}) || "this object") + "." : ""); return; }
    activeR = r; activeC = c; ui.grid.refresh();
    const td = ui.tbody.querySelector('tr[data-r="' + r + '"] td[data-c="' + c + '"]');
    if (!td) return;
    const layers = f.key === "layer" ? layerChoices(row.item) : null;
    const input = layers ? C.el("select") : C.el("input");
    if (layers) for (const l of layers) input.add(new Option(l, l)); else { input.type = "text"; input.spellcheck = false; }
    input.value = initial ?? (f.length ? fmt(f, row.cells[f.key]) : f.key === "rotation" ? String(row.cells.rotation) : String(row.cells[f.key] ?? ""));
    input.className = "ui-field pl-cell-editor"; input.dataset.gridEditing = "";
    input.setAttribute("aria-label", f.label + " for " + (targetsFor(row).length > 1 ? targetsFor(row).length + " objects" : FIELD.kind.read(row.item)));
    td.replaceChildren(input); editor = input;
    const finish = commit => { if (editor !== input) return; editor = null; if (commit) set(targetsFor(row), f.key, input.value); refresh(); ui.scroller.focus({preventScroll: true}); };
    input.addEventListener("keydown", e => {
      e.stopPropagation();
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); finish(true); if (e.key === "Tab") { activeC = Math.max(0, Math.min(columns().length - 1, activeC + (e.shiftKey ? -1 : 1))); refresh(); } }
      else if (e.key === "Escape") { e.preventDefault(); finish(false); }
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
    const cur = host.doc(), rowsList = targets.map(t => typeof t === "string" ? {doc: cur, docId: cur.id, id: t} : {doc: t.doc || (t.docId === cur.id ? cur : null), ...t});
    let res = null;
    host.settle?.();
    try {
      host.edit(() => {
        res = applyAcross(host.project?.(), host.defs(), rowsList, field, text, {unit: host.units()});
        if (res.errors.length || !res.changed) throw Object.assign(Error(res.errors[0] || "Nothing changed."), {quiet: !res.errors.length});
      }, undefined, () => res?.touchedScopes || []);
    } catch (e) { host.info(e.message); return res; }
    host.info(FIELD[field].label + " set on " + res.changed + " object" + (res.changed === 1 ? "" : "s") + (res.skipped ? " · " + res.skipped + " skipped" : "") + " (one undo step)");
    return res;
  }
  function bulk() {
    const targets = picked.size ? list.filter(r => picked.has(rowKey(r))) : list;
    if (targets.length && ui.field.value && set(targets, ui.field.value, ui.value.value)?.changed) ui.value.select();
  }
  function pasteColumn(e) {
    if (editor) return;
    const text = e.clipboardData?.getData("text/plain"); if (!text) return;
    const f = columns()[activeC], lines = text.replace(/\r/g, "").split("\n").filter((l, k, a) => l !== "" || k < a.length - 1).map(l => l.split("\t")[0]);
    if (!f?.edit) { host.info("“" + (f?.label || "This column") + "” is read-only."); return; }
    e.preventDefault();
    const docs = new Map((host.project?.()?.documents || [host.doc()]).map(d => [d.id, d])), touchedByDoc = new Map();
    let changed = 0, failed = 0;
    host.settle?.();
    try {
      host.edit(() => {
        lines.forEach((v, k) => {
          const row = list[activeR + k]; if (!row) return;
          const d = docs.get(row.docId) || host.doc();
          let t = touchedByDoc.get(d); if (!t) touchedByDoc.set(d, t = new Set());
          const r = apply(d, host.defs(), [row.id], f.key, v, {unit: host.units(), touched: t});
          changed += r.changed; if (r.errors.length) failed++;
        });
        if (!changed) throw Error("Nothing pasted.");
      }, undefined, () => [...touchedByDoc.entries()].filter(([, s]) => s.size).map(([doc, s]) => ({doc, items: [...s]})));
    } catch (err) { host.info(err.message); return; }
    host.info("Pasted " + changed + " " + f.label.toLowerCase() + " value" + (changed === 1 ? "" : "s") + (failed ? " · " + failed + " rejected" : "") + " (one undo step)");
  }

  function toggle(show) {
    if (typeof document === "undefined") return;
    if (!panel) build();
    const on = show ?? panel.hidden;
    panel.hidden = !on; C.setChecked("pcb-list", on);
    if (on) { refresh(); ui.scroller.focus({preventScroll: true}); }
    else { clearData(); ui.grid.refresh([]); host.canvas()?.focus(); }
  }
  function open({scope = null, kind = null} = {}) {
    if (!panel) build();
    if (scope) { state.scope = scope; ui.scope.value = scope; }
    if (kind != null) { state.kind = kind; ui.kind.value = kind; }
    toggle(true);
  }
  const schedule = () => { rawCache = null; if (!panel || panel.hidden) return; clearTimeout(timer); timer = setTimeout(refresh, 60); };
  function attach(h) {
    host = h;
    host.registerAction("pcb-list", () => toggle());
    host.on("change", schedule); host.on("document", schedule);
    host.on("replace", () => { clearData(); schedule(); });
    host.onProjectScope?.(s => s.add(clearData));
    host.on("selection", () => { if (state.scope === "selection") schedule(); });
    if (typeof document !== "undefined") C.menuItem("panels", "pcb-list", "List", {after: "nets-panel", checkable: true});
  }
  C?.ready(attach);

  return {rows, projectRows, apply, applyAcross, editable, FIELDS, FIELDS_FOR, columns, KINDS, SCH_KINDS, open, toggle, isOpen: () => !!panel && !panel.hidden, attach};
})();
