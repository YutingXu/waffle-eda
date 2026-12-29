"use strict";
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Dynamic symbols: placeholder connector symbols whose pins are defined as you wire them
// (KiCad 10-style dynamic connectors).
//
// A dynamic connector is a library definition of its own, marked def.dynamic:
//   def.dynamic = {body:[x0,y0,x1,y1] (symbol mm, Y down), rows:1|2, pitch,
//                  pins:[{number, name, x, y, orientation, auto?}]}
//   def.symbol / def.schDrawing are rebuilt from dynamic.pins (WaffleLibrary.buildSymbol), and
//   def.footprint is a through-hole header from the IPC wizard header family that tracks the
//   pin count (1×N, or 2×ceil(N/2) with rows 2).
// A wire whose end lands on the body edge, away from the existing pins, adds a pin there
// (settle(), which editor.js runs inside every edit). The pin takes the net label of its wire,
// or its number; auto-named pins follow a net label added later. Pins can be renamed and
// renumbered (reordered) in place; freeze() turns the definition into a normal library symbol
// through WaffleLibrary.replaceDef and opens it in the symbol editor.
globalThis.WaffleDynamicSymbol = (() => {
  const A = () => globalThis.Waffle;
  const G = 2.54, EPS = 1e-4, MAX_PINS = 400;
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const fail = m => { throw Error(m); };
  const isDynamic = d => !!d && d.dynamic !== null && typeof d.dynamic === "object" && Array.isArray(d.dynamic.pins);
  const natural = (a, b) => String(a).localeCompare(String(b), undefined, {numeric: true});

  // ------------------------------------------------------------------ geometry
  function bodyShapes(dyn) {
    const [x0, y0, x1, y1] = dyn.body;
    return [{kind: "path", style: "body", closed: true, fill: true, points: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(p => p.map(r6))},
      {kind: "text", text: "dynamic", x: r6(x0 + .5), y: r6(y1 - .6), size: 1.27, align: "left", style: "body"}];
  }
  // Edge of the body a symbol-local point sits on (corners excluded), or null.
  function edgeOf(body, q) {
    const [x0, y0, x1, y1] = body, inY = q[1] > y0 + EPS && q[1] < y1 - EPS, inX = q[0] > x0 + EPS && q[0] < x1 - EPS;
    if (inY && Math.abs(q[0] - x0) < EPS) return "left";
    if (inY && Math.abs(q[0] - x1) < EPS) return "right";
    if (inX && Math.abs(q[1] - y0) < EPS) return "up";
    if (inX && Math.abs(q[1] - y1) < EPS) return "down";
    return null;
  }
  // World point -> symbol coordinates of a placed part (inverse of Waffle.world).
  function local(p, item) {
    const q = A().rotate([p[0] - (item.x || 0), p[1] - (item.y || 0)], -(item.angle || 0));
    return [r6(item.mirror ? -q[0] : q[0]), r6(q[1])];
  }
  // Whether world point p lies on an open body edge of a dynamic connector (corners excluded).
  function onEdge(part, def, p) {
    return !!(part && isDynamic(def) && Array.isArray(def.dynamic.body) && edgeOf(def.dynamic.body, local(p, part)));
  }
  // Snap world point p onto the nearest open body edge of a dynamic connector within tolerance.
  // Aligns the coordinate along the edge to `step` when snap is on (> 0). Returns {point, edge, distance} or null.
  function snapEdge(part, def, p, {step = 0, tolerance = 0} = {}) {
    if (!part || !isDynamic(def) || !(tolerance > 0)) return null;
    const body = def.dynamic.body;
    if (!Array.isArray(body) || body.length < 4) return null;
    const [x0, y0, x1, y1] = body;
    if (!(x1 - x0 > 2 * EPS && y1 - y0 > 2 * EPS)) return null;
    const edges = [
      {edge: "left", ls: [x0, y0], le: [x0, y1]},
      {edge: "right", ls: [x1, y0], le: [x1, y1]},
      {edge: "up", ls: [x0, y0], le: [x1, y0]},
      {edge: "down", ls: [x0, y1], le: [x1, y1]}
    ];
    const q = step > 0 ? [A().snap(p[0], step), A().snap(p[1], step)] : null;
    let best = null;
    for (const {edge, ls, le} of edges) {
      const a = A().world(ls, part), b = A().world(le, part);
      const dx = b[0] - a[0], dy = b[1] - a[1], len2 = dx * dx + dy * dy, len = Math.sqrt(len2);
      if (!(len > 2 * EPS)) continue;
      const tRaw = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
      if (tRaw * len <= EPS || (1 - tRaw) * len <= EPS) continue;
      const distance = Math.hypot(p[0] - (a[0] + tRaw * dx), p[1] - (a[1] + tRaw * dy));
      if (distance > tolerance || (best && distance >= best.distance)) continue;
      let t = tRaw;
      if (q) {
        const tSnap = ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / len2;
        if (tSnap * len > EPS && (1 - tSnap) * len > EPS) t = tSnap;
        else {
          const axis = Math.abs(dx) < EPS ? 1 : Math.abs(dy) < EPS ? 0 : -1;
          if (axis >= 0) {
            const lo = Math.min(a[axis], b[axis]), hi = Math.max(a[axis], b[axis]);
            if (Math.ceil((lo + EPS) / step) <= Math.floor((hi - EPS) / step)) continue;
          }
        }
      }
      const point = [r6(a[0] + t * dx), r6(a[1] + t * dy)];
      if (edgeOf(body, local(point, part)) !== edge) continue;
      best = {point, edge, distance};
    }
    return best;
  }
  // Snap world point p to the nearest dynamic connector body edge in a schematic document.
  function snapEdgeInDoc(doc, defs, p, {step = 0, tolerance = 0, hide = null, exclude = null} = {}) {
    if (doc?.kind !== "schematic" || !(tolerance > 0)) return null;
    const defOfId = defs?.get ? id => defs.get(id) : id => defs?.[id];
    let best = null, tol = tolerance;
    for (const i of doc.items || []) {
      if (i.kind !== "part" || i.id === exclude || hide?.has?.(i)) continue;
      const def = defOfId(i.def);
      if (!isDynamic(def)) continue;
      const hit = snapEdge(i, def, p, {step, tolerance: tol});
      if (hit && (!best || hit.distance < tol)) { best = {...hit, part: i, def}; tol = hit.distance; }
    }
    return best;
  }
  const pinLength = dyn => Math.min(G, Math.max(1.27, (dyn.body[2] - dyn.body[0]) / 4));

  // ------------------------------------------------------------------ definitions
  function header(n, rows, id) {
    const W = globalThis.WaffleFootprintWizard;
    const cols = rows === 2 ? Math.max(1, Math.ceil(n / 2)) : Math.max(1, n);
    if (W?.generate) {
      try {
        const def = W.generate({family: "header", rows: rows === 2 ? 2 : 1, cols, pitch: 2.54, lead: .64, numbering: "zigzag", symbol: false, id});
        if (def?.footprint) return def.footprint;
      } catch { /* fall back to plain pads */ }
    }
    // Without the wizard (headless runners that skip it): plain 1.7 mm pads, 1.0 mm drill.
    const pads = [];
    for (let i = 0; i < Math.max(1, n); i++) {
      const r = rows === 2 ? i % 2 : 0, c = rows === 2 ? Math.floor(i / 2) : i;
      pads.push({number: String(i + 1), x: r6((r - (rows === 2 ? .5 : 0)) * 2.54), y: r6((c - (cols - 1) / 2) * 2.54), w: 1.7, h: 1.7, drill: 1, shape: i ? "round" : "rect", angle: 0});
    }
    return {name: "HDR" + (rows === 2 ? "2X" : "1X") + cols, pads, shapes: []};
  }
  // Rebuild symbol, pin text and footprint from def.dynamic.
  function rebuild(def) {
    const dyn = def.dynamic, L = globalThis.WaffleLibrary;
    const len = pinLength(dyn);
    // Split across sheets (addPart): dyn.parts gates share the body; each pin belongs to one gate.
    const parts = Math.max(1, dyn.parts | 0 || 1);
    const model = {pins: dyn.pins.map(p => ({number: p.number, name: p.name, x: p.x, y: p.y, orientation: p.orientation, length: len, electrical: 4, ...(parts > 1 ? {part: p.part || 1} : {})})),
      shapes: parts > 1 ? Array.from({length: parts}, (_, k) => bodyShapes(dyn).map(s => ({...s, part: k + 1}))).flat() : bodyShapes(dyn), parts};
    if (L?.buildSymbol) {
      const built = L.buildSymbol(model);
      def.symbol = built.symbol;
      if (built.schDrawing) def.schDrawing = built.schDrawing; else delete def.schDrawing;
    } else {
      def.symbol = {pins: model.pins.map(p => ({...p})), shapes: model.shapes};
      delete def.schDrawing;
    }
    const count = Math.max(1, dyn.pins.length);
    if (!def.footprint || (def.footprint.pads || []).length !== count || dyn.footprintRows !== dyn.rows) {
      def.footprint = header(count, dyn.rows, def.id);
      dyn.footprintRows = dyn.rows;
    }
    return def;
  }
  function make(o = {}) {
    const rows = o.rows === 2 ? 2 : 1, h = Math.max(2, Math.min(200, o.height | 0 || 6)) * G, w = Math.max(2, Math.min(20, o.width | 0 || 4)) * G;
    const def = {id: A().id(), name: o.name || "Dynamic Connector", prefix: o.prefix || "J", value: o.value ?? "CONN", category: "Connectors",
      description: "Dynamic connector: wire to its edge to add pins.",
      dynamic: {body: [r6(-w / 2), r6(-h / 2), r6(w / 2), r6(h / 2)], rows, pitch: G, pins: []}};
    return rebuild(def);
  }
  // Where a connector or one of its parts lands: on the sheet's snap grid, or at p with snap off. As in
  // Altium Designer, the snap grid places the part and the symbol keeps its own (2.54 mm) sizes, so a
  // 1.27 mm grid keeps the body edges, and so the pins wired to them, on the grid.
  const sheetPoint = (doc, p) => { const g = A().snapStep(doc); return [A().snap(p?.[0] ?? 0, g), A().snap(p?.[1] ?? 0, g)]; };
  // Place a new dynamic connector (its own definition) at p on a schematic. Returns {def, part}.
  function place(project, doc, p, o = {}) {
    if (doc?.kind !== "schematic") fail("Dynamic connectors go on a schematic sheet.");
    const def = make(o);
    project.library.push(def);
    const part = A().instantiate(project, def, sheetPoint(doc, p), o.angle || 0);
    doc.items.push(part);
    return {def, part};
  }
  // Grow the body so the next pin slot on the left/right edges stays free.
  function grow(dyn) {
    const [, y0, , y1] = dyn.body, sides = dyn.pins.filter(p => p.orientation === "left" || p.orientation === "right");
    const bottomPins = dyn.pins.some(p => p.orientation === "down");
    if (!bottomPins && sides.some(p => p.y >= y1 - G - EPS) && y1 - y0 < 200 * G) dyn.body = [dyn.body[0], y0, dyn.body[2], r6(y1 + G)];
  }

  // ------------------------------------------------------------------ settle (editor.js edit())
  // Adds a pin for every wire end on a dynamic body edge, names pins from net labels.
  // Returns the number of pins added or renamed.
  function settle(project, doc) {
    if (doc?.kind !== "schematic" || !project?.library?.some?.(isDynamic)) return 0;
    const dynDefs = new Map(project.library.filter(isDynamic).map(d => [d.id, d]));
    const parts = doc.items.filter(i => i.kind === "part" && dynDefs.has(i.def));
    if (!parts.length) return 0;
    const ends = [];
    for (const w of doc.items) if (w.kind === "wire" && w.points?.length >= 2 && !A()?.isImplicitWire?.(w)) ends.push(w.points[0], w.points.at(-1));
    const endsIndex = ends.length > 16 && globalThis.WaffleSpatial?.create
      ? WaffleSpatial.create(ends.map((p, idx) => ({p, idx})), e => [e.p[0], e.p[1], e.p[0], e.p[1]], 25.4)
      : null;
    const slack = (x, y) => Math.max(1e-9, (Math.abs(x) + Math.abs(y)) * 1e-12);
    const bodyBox = (part, body) => {
      const [x0, y0, x1, y1] = body;
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (const c of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) {
        const w = A().world(c, part);
        if (w[0] < bx0) bx0 = w[0]; if (w[0] > bx1) bx1 = w[0];
        if (w[1] < by0) by0 = w[1]; if (w[1] > by1) by1 = w[1];
      }
      const m = 2 * EPS + slack(Math.max(Math.abs(bx0), Math.abs(bx1)), Math.max(Math.abs(by0), Math.abs(by1)));
      return [bx0 - m, by0 - m, bx1 + m, by1 + m];
    };
    const touched = new Set(), library = [];
    let changes = 0;
    for (const part of parts) {
      const def = dynDefs.get(part.def), dyn = def.dynamic;
      const gate = dyn.parts > 1 ? part.unit || part.part || 1 : 0;
      let maxNum = 0;
      for (const x of dyn.pins) { const n = parseInt(x.number, 10); if (Number.isFinite(n) && n > maxNum) maxNum = n; }
      const tryEnd = p => {
        if (dyn.pins.length >= MAX_PINS) return false;
        const q = local(p, part), edge = edgeOf(dyn.body, q);
        if (!edge || dyn.pins.some(x => (!gate || (x.part || 1) === gate) && Math.abs(x.x - q[0]) < EPS && Math.abs(x.y - q[1]) < EPS)) return false;
        const number = String(++maxNum);
        dyn.pins.push({number, name: number, x: q[0], y: q[1], orientation: edge, auto: true, ...(gate ? {part: gate} : {})});
        const prevY1 = dyn.body[3];
        grow(dyn); touched.add(def); changes++;
        return dyn.body[3] !== prevY1;
      };
      if (!endsIndex) {
        for (const p of ends) { if (dyn.pins.length >= MAX_PINS) break; tryEnd(p); }
      } else {
        let cursor = -1;
        while (dyn.pins.length < MAX_PINS) {
          const hits = endsIndex.query(bodyBox(part, dyn.body));
          let grew = false;
          for (const {p, idx} of hits) {
            if (idx <= cursor) continue;
            cursor = idx;
            if (tryEnd(p)) { grew = true; break; }
          }
          if (!grew) break;
        }
      }
    }
    for (const def of touched) { rebuild(def); library.push(def); }
    // Auto-named pins take the net label of their net.
    const auto = parts.some(part => dynDefs.get(part.def).dynamic.pins.some(p => p.auto));
    if (auto) {
      let net = null;
      try { net = A().connectivity(doc, new Map(project.library.map(d => [d.id, d]))); } catch { net = null; }
      if (net) for (const part of parts) {
        const def = dynDefs.get(part.def);
        let renamed = false;
        for (const pin of def.dynamic.pins) {
          // A pin of another part (on another sheet) has no net here: keep its name.
          if (!pin.auto || (def.dynamic.parts > 1 && (pin.part || 1) !== (part.unit || part.part || 1))) continue;
          const n = net.byPin.get(part.id + "/" + pin.number), name = n && !A().isAutoNetName(n, net) ? n : pin.number;
          if (name !== pin.name) { pin.name = name; renamed = true; }
        }
        if (renamed) { rebuild(def); changes++; library.push(def); }
      }
    }
    globalThis.WaffleJournal?.wrote?.({library}, project);
    return changes;
  }

  // ------------------------------------------------------------------ pin edits
  function defOf(project, idOrPart) {
    const d = project.library.find(x => x.id === idOrPart) || project.library.find(x => x.id === idOrPart?.def);
    if (!isDynamic(d)) fail("That part is not a dynamic connector.");
    return d;
  }
  function rename(project, defId, number, name) {
    const def = defOf(project, defId), pin = def.dynamic.pins.find(p => p.number === String(number)) || fail("The connector has no pin " + number + ".");
    const n = String(name ?? "").trim().slice(0, 100);
    pin.name = n || pin.number;
    if (n) delete pin.auto; else pin.auto = true;
    return rebuild(def);
  }
  // order: pin numbers in their new order; pin k gets number k+1 (positions stay, so wires stay).
  function reorder(project, defId, order) {
    const def = defOf(project, defId), pins = def.dynamic.pins;
    const by = new Map(pins.map(p => [p.number, p])), seen = new Set();
    const list = order.map(String).map(n => { const p = by.get(n); if (!p || seen.has(n)) fail("Give each pin number once."); seen.add(n); return p; });
    for (const p of pins) if (!seen.has(p.number)) list.push(p);
    list.forEach((p, i) => { const was = p.number; p.number = String(i + 1); if (p.auto && p.name === was) p.name = p.number; });
    def.dynamic.pins = list;
    return rebuild(def);
  }
  function move(project, defId, number, delta) {
    const def = defOf(project, defId), order = def.dynamic.pins.map(p => p.number).sort(natural), i = order.indexOf(String(number)), j = i + delta;
    if (i < 0 || j < 0 || j >= order.length) return def;
    [order[i], order[j]] = [order[j], order[i]];
    return reorder(project, defId, order);
  }
  function setRows(project, defId, rows) { const def = defOf(project, defId); def.dynamic.rows = rows === 2 ? 2 : 1; return rebuild(def); }
  // Another part (gate) of the same connector on any sheet: same designator and link, the next unit.
  // Pins wired to it are numbered on from the other parts.
  // touched (optional): a list that receives what the call changed, as the undo journal's hints.
  function addPart(project, defId, doc, p, touched) {
    if (doc?.kind !== "schematic") fail("Dynamic connector parts go on a schematic sheet.");
    const def = defOf(project, defId), dyn = def.dynamic, have = Math.max(1, dyn.parts | 0 || 1);
    if (have >= 26) fail("A dynamic connector has at most 26 parts.");
    const first = project.documents.flatMap(d => d.items).find(i => i.kind === "part" && i.def === def.id) || fail("Place the connector first.");
    if (have === 1) for (const pin of dyn.pins) pin.part = 1;
    dyn.parts = have + 1;
    for (const d of project.documents) {
      const ungated = d.items.filter(i => i.kind === "part" && i.def === def.id && !(i.unit || i.part));
      for (const i of ungated) i.unit = 1;
      if (ungated.length) touched?.push({doc: d, items: ungated});
    }
    rebuild(def);
    const part = A().instantiate(project, def, sheetPoint(doc, p), 0, first);
    part.unit = dyn.parts;
    doc.items.push(part);
    touched?.push({doc, items: [part]}, {library: [def]});
    return part;
  }
  // A normal library symbol from a dynamic one, through the symbol editor's model (same pin
  // positions, so wires stay connected). Returns the frozen definition.
  // o.touched (optional): a list that receives what the call changed, as the undo journal's hints.
  function freeze(project, defId, o = {}) {
    const def = defOf(project, defId), L = globalThis.WaffleLibrary;
    if (!def.dynamic.pins.length) fail("Wire at least one pin before freezing the connector.");
    rebuild(def);
    const frozen = JSON.parse(JSON.stringify(def));
    delete frozen.dynamic;
    frozen.name = o.name || (def.name === "Dynamic Connector" ? "Connector " + def.dynamic.pins.length + (def.dynamic.pins.length === 1 ? " pin" : " pins") : def.name);
    frozen.description = "Connector, " + def.dynamic.pins.length + (def.dynamic.pins.length === 1 ? " pin" : " pins");
    frozen.symbol.shapes = frozen.symbol.shapes.filter(s => !(s.kind === "text" && s.text === "dynamic"));
    if (L?.replaceDef) L.replaceDef(project, frozen, {touched: o.touched});
    else { project.library[project.library.indexOf(def)] = frozen; o.touched?.push({library: [def, frozen]}); }
    return frozen;
  }

  // ------------------------------------------------------------------ headless (MCP run_command dynamic_symbol)
  const row = d => ({def_id: d.id, name: d.name, rows: d.dynamic?.rows, pins: (d.dynamic?.pins || d.symbol?.pins || []).map(p => ({number: p.number, name: p.name, x: p.x, y: p.y, side: p.orientation})),
    footprint_pads: d.footprint?.pads?.length || 0, dynamic: isDynamic(d)});
  // What headless() answered, read again once the edit has settled: the connector may have grown with what it joined, and
  // a part placed in a Master has its channel's designator.
  function settledRow(project, r) {
    const def = project.library.find(d => d.id === r.def_id), part = r.designator && project.documents.find(d => d.id === r.document_id)?.items.find(i => i.id === r.part_id);
    return {...r, ...(def && row(def)), ...(part && {designator: part.ref})};
  }
  function headless(project, a = {}) {
    const op = a.op || "list";
    const sheet = () => {
      const d = a.document_id == null ? project.documents.find(x => x.kind === "schematic") :
        Waffle.findDocument(project, a.document_id, "schematic") || Waffle.findDocument(project, a.document_id);
      if (!d) fail("The project has no schematic" + (a.document_id != null ? " " + a.document_id : "") + ".");
      if (d.kind !== "schematic") fail("Choose a schematic document.");
      return d;
    };
    const target = () => {
      if (a.def_id) {
        const d = project.library.find(x => x.id === a.def_id);
        if (!isDynamic(d)) fail("def_id " + a.def_id + " is " + (d ? "not a dynamic connector" : "no library definition") + ". Op list lists the dynamic connector definitions.");
        return d.id;
      }
      if (a.designator) {
        for (const d of project.documents) for (const i of d.items) if (i.kind === "part" && i.ref === a.designator && isDynamic(project.library.find(x => x.id === i.def))) return i.def;
        fail("designator " + a.designator + " names no dynamic connector. Op list lists the dynamic connectors.");
      }
      fail("Give def_id or designator.");
    };
    if (a.def_id != null || a.designator != null) target(); // refused when it names no dynamic connector, whatever the operation
    if (op === "list") return {connectors: project.library.filter(isDynamic).map(row)};
    if (op === "place") { const doc = sheet(); const r = place(project, doc, [a.x ?? 0, a.y ?? 0], {rows: a.rows, height: a.height, width: a.width, name: a.name}); return {document_id: doc.id, part_id: r.part.id, designator: r.part.ref, ...row(r.def)}; }
    if (op === "settle") { const doc = sheet(); return {document_id: doc.id, changes: settle(project, doc), connectors: project.library.filter(isDynamic).map(row)}; }
    const id = target();
    if (op === "rename") return row(rename(project, id, a.number, a.name));
    if (op === "reorder") return row(reorder(project, id, a.order || []));
    if (op === "rows") return row(setRows(project, id, a.rows));
    if (op === "add_part") { const doc = sheet(), part = addPart(project, id, doc, [a.x ?? 0, a.y ?? 0]); return {document_id: doc.id, part_id: part.id, unit: part.unit, ...row(defOf(project, id))}; }
    if (op === "finalise") return row(freeze(project, id, {name: a.name}));
    if (op === "freeze") return row(freeze(project, id, {name: a.name}));
    fail("Unknown dynamic symbol operation " + op + ".");
  }

  // ------------------------------------------------------------------ editor UI
  let H = null;
  // What a pin rename, renumbering or row change writes, for the undo journal: the connector's definition.
  const LIBRARY = def => [{library: [def]}];
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function selectedDynamic(host) {
    const p = host.project(), doc = host.doc(), sel = new Set(host.selection());
    const part = doc.items.find(i => sel.has(i.id) && i.kind === "part" && isDynamic(p.library.find(d => d.id === i.def)));
    return part || null;
  }
  function placeCommand(host) {
    const doc = host.doc();
    if (doc?.kind !== "schematic") { host.info("Open a schematic sheet to place a dynamic connector."); return; }
    const at = host.pointer?.() || [0, 0];
    let made = null;
    if (host.edit(() => { made = place(host.project(), doc, at); }, undefined, () => [{doc, items: [made.part]}, {library: [made.def]}]) === false) return;
    host.select([made.part.id], made.part.id);
    host.info("Placed " + made.part.ref + ". Draw wires to its edge to add pins; Design → Library → Dynamic connector pins… renames, reorders and freezes them.");
  }
  // A banded dialog: the pins as a flush table (Pin, Name, Side, and the moves as row actions), the footprint and the
  // header rows under it, the part's commands as footer utilities and a lone Close.
  async function pinsDialog(host) {
    const part = selectedDynamic(host);
    if (!part) { host.info("Select a dynamic connector on the schematic first."); return null; }
    const current = WaffleProjectSession.capture(host, {document: true, object: false});
    const K = await WaffleLazy.need("WaffleUIKit");
    if (!current()) return null;
    const def = () => host.project().library.find(x => x.id === part.def);
    let d = null, message = "";
    // An error takes the footer status until the next edit.
    const report = text => { message = text; paint(); };
    const safe = fn => (...a) => {
      if (!current()) { d?.close(); return; }
      try { message = ""; fn(...a); } catch (e) { report(e.message); }
    };
    const table = el("table", null, "ui-table ui-sheet-fields"), head = el("tr"), body = el("tbody"), thead = el("thead");
    for (const [t, cls] of [["Pin", "is-number"], ["Name"], ["Side"], [""]]) head.append(el("th", t, cls));
    head.children[1].style.inlineSize = "100%"; // the Name column takes the room the others leave
    thead.append(head); table.append(thead, body);
    const footprint = K.propRow("Footprint", "", {clip: true}), footprintName = footprint.querySelector(".ui-prop-value");
    const rows = K.checkbox("Two-row header footprint", {onChange: safe(on => { host.edit(() => setRows(host.project(), part.def, on ? 2 : 1), undefined, LIBRARY(part.def)); paint(); })});
    const edit = (cur, fn) => safe(() => { host.edit(() => fn(host.project(), cur.id), undefined, LIBRARY(cur)); paint(); });
    function paint() {
      const cur = def();
      if (!isDynamic(cur)) { d?.close(); return; }
      const pins = [...cur.dynamic.pins].sort((a, b) => natural(a.number, b.number));
      body.replaceChildren(...pins.map(p => {
        const tr = el("tr"), name = K.field({value: p.auto ? "" : p.name, label: "Name of pin " + p.number}), moves = el("span", null, "ui-row-actions");
        name.placeholder = p.name;
        name.onchange = edit(cur, (project, id) => rename(project, id, p.number, name.value));
        moves.dataset.reveal = "";
        moves.append(K.iconButton("chevron-up", "Move up pin " + p.number, {size: "sm", run: edit(cur, (project, id) => move(project, id, p.number, -1))}),
          K.iconButton("chevron-down", "Move down pin " + p.number, {size: "sm", run: edit(cur, (project, id) => move(project, id, p.number, 1))}));
        const cells = [el("td", p.number, "is-number"), el("td"), el("td", p.orientation[0].toUpperCase() + p.orientation.slice(1)), el("td")];
        cells[1].append(name); cells[3].append(moves); tr.append(...cells);
        return tr;
      }));
      if (!pins.length) {
        const tr = el("tr"), td = el("td"); td.colSpan = 4;
        td.append(K.empty({text: "No pins yet. Draw a wire to the connector's edge to add one."})); tr.append(td); body.append(tr);
      }
      rows.querySelector("input").checked = cur.dynamic.rows === 2;
      footprintName.textContent = cur.footprint?.name || "";
      footprint.title = footprintName.textContent;
      const status = message ? K.statusLine(message, {tone: "danger"}) : pins.length + " pin" + (pins.length === 1 ? "" : "s");
      d?.update({status});
    }
    const close = then => () => { queueMicrotask(() => current() && then()); };
    const actions = [];
    if (host.act) actions.push({label: "Add part on another sheet…", role: "utility", run: close(() => host.act("dynamic-connector-add-part"))},
      {label: "Finalise…", role: "utility", run: close(() => host.act("dynamic-connector-finalise"))});
    else actions.push({label: "Freeze as library symbol", role: "utility", run: () => {
      if (!current()) return;
      let frozen = null;
      const touched = [];
      try { host.edit(() => { frozen = freeze(host.project(), part.def, {touched}); }, undefined, () => touched); }
      catch (e) { report(e.message); return false; }
      host.info(frozen.name + " is now a normal library symbol.");
      const L = globalThis.WaffleLibraryPanelUI;
      if (L?.openSymbolEditor) queueMicrotask(() => L.openSymbolEditor({info: host.info, currentProject: host.project, edit: host.edit, placeDef: null}, host.project().library.find(x => x.id === frozen.id)));
    }});
    actions.push({label: "Close", role: "primary"});
    d = WaffleShell.dialog({title: "Dynamic connector pins · " + part.ref, frame: "banded", labelWidth: 120, actions, status: " ",
      body: [el("p", "Pins are added where wires meet the body edge. Rename them here; the arrows renumber them (wires stay put)."), table, footprint, rows],
      onClose: () => host.redraw?.()});
    paint();
    return d;
  }
  function install(host) {
    H = host;
    host.registerAction("dynamic-connector", () => placeCommand(host));
    host.registerAction("dynamic-connector-pins", () => pinsDialog(host));
  }
  const boot = () => globalThis.WaffleNavCommon?.ready?.(install);
  if (globalThis.WaffleNavCommon) boot(); else if (globalThis.document?.addEventListener) document.addEventListener("DOMContentLoaded", boot, {once: true});

  return Object.freeze({isDynamic, make, place, settle, rebuild, rename, reorder, move, setRows, addPart, freeze, headless, settledRow, edgeOf, local, onEdge, snapEdge, snapEdgeInDoc, header, install});
})();
