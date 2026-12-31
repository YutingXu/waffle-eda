"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleDrawingFab && typeof require === "function") require("./drawing-fab.js");
if (!globalThis.WaffleDrawingTemplates && typeof require === "function") require("./drawing-templates.js");
// Drawings (Project › Add drawing…): fabrication and assembly drawings kept live against
// the board, in the manner of a draftsman document. A drawing is a project document of kind
// "drawing" that holds sheets with placed views. Views store only references and placement;
// every view, table and dimension reads the board as it is now (drawing-views.js), so board
// edits flow into the drawing and its PDF.
//
// Drawing document: {id, kind:"drawing", name, grid, items:[], outline:[], notes:[],
//   sheet:{size, orientation, titleBlock:"none"}  (the editor's sheet underneath sheet 1),
//   drawing:{version:1, board:<pcb id>, parameters:{Title, DocumentNumber, DrawnBy, ...},
//     sheets:[{id, name, size, orientation, titleBlock}],
//     views:[{id, sheet, type, x, y, scale, side?, board?, title?, options:{...}}],
//       type: board | assembly | isometric | drill-table | layer-stack | bom | notes | revisions
//             | section {parent, a:[x,y], b:[x,y], label}   cut along a → b (board mm) of its parent
//             | detail  {parent, center:[x,y], radius, label} magnified circle of its parent
//       x, y: top-left on the sheet (mm); scale: board views paper/board, tables text size
//       options.breaks (board, assembly): [{axis:"x"|"y", from, to}] board ranges cut out by break lines
//     dimensions:[{id, sheet, view, type:"linear"|"radial"|"ordinate", a, b?, points?, axis?,
//       offset?, angle?, kind?, precision?, text?}]   anchors: see drawing-views.js resolve()
//     notes:[{id, text}]   numbered in order
//     callouts:[{id, sheet, note, view?, at?, point?, x, y}]
//     revisions:[{id, rev, date, description, by}]
//     texts:[{id, sheet, x, y, text, height?, angle?, bold?}]          free text, sheet mm
//     lines:[{id, sheet, points:[[x,y],...], weight?, style?}]}}       free lines, sheet mm
//
// API (DOM-free parts run headless for MCP export_drawing / edit_drawing):
//   create(project, {name, board, preset, size, date})  -> new drawing document (not added)
//   apply(project, docOrRef, ops)                       -> results; edits the drawing in place
//   summary(project, docOrRef)                          -> sheets, views (boxes), dimension values
//   pages(project, doc, {date, color, board}) / build(project, {documents, paper, date, board}) / exportPDF(...)
//                                                       board: the ID of the board the output covers, for a drawing of none
//   normalize(raw) / validate(raw)                       the stored form
globalThis.WaffleDrawing = (() => {
  const VERSION = 1;
  const V = () => globalThis.WaffleDrawingViews;
  const A = () => globalThis.Waffle;
  const PDF = () => globalThis.WafflePDF;
  const MM = 72 / 25.4;
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const fin = v => typeof v === "number" && Number.isFinite(v);
  const str = v => typeof v === "string";
  const fail = m => { throw Error(m); };
  // The object an edit operation names in op[key]. A missing key is named: set_* operations take id, the rest take
  // the kind (view, note). A note also answers to its number.
  const named = (list, op, key, what) => {
    const v = op[key];
    if (v == null) fail(op.op + " needs " + key + ": the " + what + "'s ID" + (what === "note" ? " or number" : "") + ".");
    return list.find(x => x.id === v) || what === "note" && fin(v) && list[v - 1] || fail("The drawing has no " + what + " " + v + ".");
  };
  const r4 = v => Math.round(v * 1e4) / 1e4 + 0;
  const clamp = (v, lo, hi, d) => fin(+v) && v !== null && v !== "" ? Math.min(hi, Math.max(lo, +v)) : d;
  const newId = () => globalThis.Waffle?.id?.() || "d" + Math.random().toString(36).slice(2, 11);
  const VIEW_TYPES = Object.freeze(["board", "assembly", "isometric", "drill-table", "layer-stack", "stackup-legend", "impedance-table", "bom", "notes", "revisions", "section", "detail"]);
  const VIEW_LABELS = Object.freeze({board: "Board fabrication view", assembly: "Assembly view", isometric: "3D isometric view", "drill-table": "Drill table",
    "layer-stack": "Layer stack table", "stackup-legend": "Graphical stackup legend", "impedance-table": "Impedance table", bom: "Bill of materials", notes: "Notes", revisions: "Revision table", section: "Section view", detail: "Detail view"});
  const TABLE_TYPES = Object.freeze(["drill-table", "layer-stack", "stackup-legend", "impedance-table", "bom", "notes", "revisions"]);
  const OPTION_KEYS = {board: ["drillSymbols", "caption", "breaks"], assembly: ["designators", "values", "pads", "caption", "breaks"], isometric: ["caption"],
    "drill-table": ["layerPairs", "compact"], "layer-stack": ["overlay"], "stackup-legend": ["overlay", "spans", "mil"], "impedance-table": [],
    bom: ["rows"], notes: ["width", "flex"], section: ["zscale", "caption"], detail: ["caption"]};
  const WEIGHTS = ["thin", "medium", "thick", "heavy"], STYLES = ["solid", "dashed", "chain", "dotted"];
  const ANCHOR_KINDS = new Set(["corner", "vertex", "cutout", "hole", "part", "arc", "point"]);
  const DEFAULT_NOTES = ["Board material and thickness: see the layer stack table.", "Dimensions are in millimetres. Hole sizes are finished sizes.",
    "Drill symbols match the drill table. Plated and non-plated holes are listed separately.", "Remove burrs and sharp edges."];

  // ------------------------------------------------------------------ stored form
  const text = (v, n) => str(v) ? v.slice(0, n) : "";
  const point = (q, lim) => Array.isArray(q) && q.length === 2 && q.every(v => fin(v) && Math.abs(v) < lim) ? [r4(q[0]), r4(q[1])] : null;
  // Section and detail letters (I, O, Q, S, X and Z are skipped: they read as digits).
  const LETTERS = "ABCDEFGHJKLMNPRTUVWY";
  const letterAt = n => (n >= LETTERS.length ? letterAt(Math.floor(n / LETTERS.length) - 1) : "") + LETTERS[n % LETTERS.length];
  function anchor(a) {
    if (!plain(a) || !ANCHOR_KINDS.has(a.k)) return null;
    const out = {k: a.k};
    if (a.k === "corner") out.c = ["tl", "tr", "bl", "br", "c"].includes(a.c) ? a.c : "tl";
    if (a.k === "vertex" || a.k === "cutout" || a.k === "arc") out.i = Math.max(0, Math.min(1e6, Math.round(+a.i || 0)));
    if (a.k === "cutout") out.j = Math.max(0, Math.min(1e6, Math.round(+a.j || 0)));
    if (a.k === "arc") out.where = a.where === "contour" ? "contour" : Math.max(0, Math.min(1e4, Math.round(+a.where || 0)));
    if (a.k === "hole" && (str(a.ref) || fin(a.ref))) { out.ref = String(a.ref).slice(0, 64); out.pin = String(a.pin ?? "").slice(0, 32); }
    // Free holes (vias): the via's item ID, net and size, so the anchor survives a move or a re-import.
    if (a.k === "hole" && out.ref == null) {
      if (str(a.id) && a.id) out.id = a.id.slice(0, 64);
      if (str(a.net) && a.net) out.net = a.net.slice(0, 128);
      if (fin(a.d) && a.d > 0 && a.d < 100) out.d = r4(a.d);
    }
    if (a.k === "part") out.ref = text(String(a.ref ?? ""), 64);
    if (Array.isArray(a.at) && a.at.length === 2 && a.at.every(v => fin(v) && Math.abs(v) < 1e6)) out.at = [r4(a.at[0]), r4(a.at[1])];
    if ((a.k === "point" || a.k === "hole" && out.ref == null) && !out.at) return null;
    return out;
  }
  // Forward compatibility: fields, option keys, views, dimensions and anchors a newer Waffle wrote are
  // kept unchanged through normalize (and so through every edit); drawing-views.js draws unknown views
  // as a placeholder box and skips what it can't measure. Keys this build knows are still repaired.
  const clone = v => v === undefined ? v : JSON.parse(JSON.stringify(v));
  const setKey = (o, k, v) => Object.defineProperty(o, k, {value: v, enumerable: true, writable: true, configurable: true});
  const KNOWN = Object.fromEntries(Object.entries({
    top: ["version", "board", "parameters", "titleBlock", "sheets", "views", "notes", "dimensions", "callouts", "revisions", "texts", "lines"],
    sheet: ["id", "name", "size", "orientation", "titleBlock"],
    view: ["id", "sheet", "type", "x", "y", "scale", "side", "board", "title", "parent", "label", "a", "b", "center", "radius", "options"],
    option: Object.values(OPTION_KEYS).flat(), note: ["id", "text"],
    dimension: ["id", "sheet", "view", "type", "a", "b", "axis", "kind", "angle", "points", "offset", "precision", "text"],
    callout: ["id", "sheet", "note", "view", "at", "point", "x", "y"], revision: ["id", "rev", "date", "description", "by"],
    text: ["id", "sheet", "x", "y", "text", "height", "angle", "bold"], line: ["id", "sheet", "points", "weight", "style"]
  }).map(([k, v]) => [k, new Set(v)]));
  const keep = (o, raw, known) => { for (const k of Object.keys(raw)) if (!known.has(k) && !Object.hasOwn(o, k)) setKey(o, k, clone(raw[k])); return o; };
  const newerAnchor = a => plain(a) && !ANCHOR_KINDS.has(a.k);
  const newerDimension = m => !["linear", "radial", "ordinate"].includes(m.type) || [m.a, m.b, ...(Array.isArray(m.points) ? m.points : [])].some(newerAnchor);
  function options(type, raw) {
    const o = {}, keys = OPTION_KEYS[type] || [];
    if (!plain(raw)) return o;
    for (const k of keys) {
      if (k === "rows") { if (raw.rows != null) o.rows = Math.round(clamp(raw.rows, 1, 200, 40)); }
      else if (k === "width") { if (raw.width != null) o.width = r4(clamp(raw.width, 20, 800, 130)); }
      else if (k === "zscale") { if (raw.zscale != null) o.zscale = r4(clamp(raw.zscale, 1, 50, 1)); }
      else if (k === "breaks") {
        const list = (Array.isArray(raw.breaks) ? raw.breaks : []).filter(b => plain(b) && (b.axis === "x" || b.axis === "y") && fin(b.from) && fin(b.to) && Math.abs(b.to - b.from) > 1e-3 && Math.abs(b.from) < 1e5 && Math.abs(b.to) < 1e5)
          .slice(0, 8).map(b => ({axis: b.axis, from: r4(Math.min(b.from, b.to)), to: r4(Math.max(b.from, b.to))}));
        if (list.length) o.breaks = list;
      }
      else if (typeof raw[k] === "boolean") o[k] = raw[k];
    }
    return keep(o, raw, KNOWN.option);
  }
  function normalize(raw) {
    const d = plain(raw) ? raw : {}, out = {version: VERSION};
    out.board = text(d.board, 256);
    out.parameters = {};
    if (plain(d.parameters)) for (const [k, v] of Object.entries(d.parameters).slice(0, 32)) if (/^[A-Za-z_][\w]{0,63}$/.test(k) && str(v) && v.trim()) out.parameters[k] = v.slice(0, 256);
    if (plain(d.titleBlock)) {
      if (globalThis.WaffleDrawingTemplates?.normalizeTitleBlock) {
        const tb = globalThis.WaffleDrawingTemplates.normalizeTitleBlock(d.titleBlock);
        if (tb) out.titleBlock = tb;
      } else {
        out.titleBlock = clone(d.titleBlock);
      }
    }
    const ids = new Set(), uid = v => { let id = str(v) && v && v.length <= 64 && !ids.has(v) ? v : newId(); while (ids.has(id)) id = newId(); ids.add(id); return id; };
    const list = (v, n) => Array.isArray(v) ? v.slice(0, n).filter(plain) : [];
    out.sheets = list(d.sheets, 50).map((s, i) => keep({id: uid(s.id), name: text(s.name, 80).trim() || "Sheet " + (i + 1), size: V()?.SIZES?.[s.size] ? s.size : "A3",
      orientation: s.orientation === "portrait" ? "portrait" : "landscape", titleBlock: s.titleBlock !== false}, s, KNOWN.sheet));
    if (!out.sheets.length) out.sheets.push({id: uid(null), name: "Sheet 1", size: "A3", orientation: "landscape", titleBlock: true});
    const sheetIds = new Set(out.sheets.map(s => s.id)), first = out.sheets[0].id, sheetOf = v => sheetIds.has(v) ? v : first;
    out.views = list(d.views, 200).map(v => {
      // A view type from a newer Waffle: kept as it is (its own ID and sheet, repaired only when unusable).
      if (!VIEW_TYPES.includes(v.type)) { const o = clone(v); o.id = uid(v.id); if (o.sheet !== sheetOf(o.sheet)) o.sheet = first; return o; }
      const o = {id: uid(v.id), sheet: sheetOf(v.sheet), type: v.type, x: r4(clamp(v.x, -5000, 5000, 20)), y: r4(clamp(v.y, -5000, 5000, 20)), scale: r4(+v.scale > 0 ? clamp(v.scale, .01, 100, 1) : 1)};
      if (v.type === "assembly") o.side = v.side === "Bottom" ? "Bottom" : "Top";
      if (str(v.board) && v.board) o.board = v.board.slice(0, 256);
      if (str(v.title) && v.title.trim()) o.title = v.title.slice(0, 120);
      if (v.type === "section" || v.type === "detail") {
        o.parent = str(v.parent) ? v.parent.slice(0, 64) : "";
        const L = str(v.label) ? v.label.trim().toUpperCase() : "";
        if (/^[A-Z]{1,3}$/.test(L)) o.label = L;
        if (v.type === "section") { o.a = point(v.a, 1e5); o.b = point(v.b, 1e5); }
        else { o.center = point(v.center, 1e5); o.radius = r4(clamp(v.radius, .1, 1000, 5)); }
      }
      o.options = options(v.type, v.options);
      return keep(o, v, KNOWN.view);
    });
    // Section and detail views follow their parent board or assembly view: without one (or without
    // their cut or circle) they are dropped. Each gets a letter no other linked view uses.
    {
      const parents = new Map(out.views.filter(v => v.type === "board" || v.type === "assembly").map(v => [v.id, v]));
      out.views = out.views.filter(v => v.type !== "section" && v.type !== "detail" || parents.has(v.parent) && (v.type === "detail" ? !!v.center : !!v.a && !!v.b && Math.hypot(v.b[0] - v.a[0], v.b[1] - v.a[1]) > 1e-3));
      const linked = out.views.filter(v => v.type === "section" || v.type === "detail"), used = new Set();
      for (const v of linked) { if (v.label && !used.has(v.label)) used.add(v.label); else delete v.label; }
      let n = 0;
      for (const v of linked) if (!v.label) { while (used.has(letterAt(n))) n++; v.label = letterAt(n); used.add(v.label); }
    }
    const viewIds = new Set(out.views.map(v => v.id));
    out.notes = list(d.notes, 100).map(n => keep({id: uid(n.id), text: text(n.text, 2000)}, n, KNOWN.note));
    const noteIds = new Set(out.notes.map(n => n.id)), opaque = new WeakSet();
    out.dimensions = list(d.dimensions, 500).filter(m => viewIds.has(m.view) || m.view == null && newerDimension(m)).map(m => {
      // A dimension type or anchor kind from a newer Waffle: kept as it is, on its view's sheet.
      if (newerDimension(m)) { const o = clone(m); o.id = uid(m.id); o.sheet = m.view != null ? out.views.find(v => v.id === m.view).sheet : sheetOf(m.sheet); opaque.add(o); return o; }
      const o = {id: uid(m.id), sheet: out.views.find(v => v.id === m.view).sheet, view: m.view, type: m.type, a: anchor(m.a)};
      if (m.type === "linear") { o.b = anchor(m.b); o.axis = ["x", "y", "aligned"].includes(m.axis) ? m.axis : "x"; }
      if (m.type === "radial") { o.kind = m.kind === "radius" ? "radius" : "diameter"; o.angle = r4(clamp(m.angle, -360, 360, 45)); }
      if (m.type === "ordinate") { o.axis = m.axis === "y" ? "y" : "x"; o.points = (Array.isArray(m.points) ? m.points.slice(0, 100) : []).map(anchor).filter(Boolean); }
      o.offset = r4(clamp(m.offset, -500, 500, m.type === "radial" ? 6 : m.type === "ordinate" ? 6 : -8));
      if (m.precision != null) o.precision = Math.round(clamp(m.precision, 0, 4, 2));
      if (str(m.text) && m.text) o.text = m.text.slice(0, 120);
      return keep(o, m, KNOWN.dimension);
    }).filter(m => opaque.has(m) || m.a && (m.type !== "linear" || m.b));
    out.callouts = list(d.callouts, 300).filter(c => noteIds.has(c.note)).map(c => {
      const o = {id: uid(c.id), sheet: sheetOf(c.sheet), note: c.note, x: r4(clamp(c.x, -5000, 5000, 20)), y: r4(clamp(c.y, -5000, 5000, 20))};
      if (viewIds.has(c.view)) { o.view = c.view; o.sheet = out.views.find(v => v.id === c.view).sheet; const a = newerAnchor(c.at) ? clone(c.at) : anchor(c.at); if (a) o.at = a; }
      if (Array.isArray(c.point) && c.point.length === 2 && c.point.every(v => fin(v) && Math.abs(v) < 5000)) o.point = [r4(c.point[0]), r4(c.point[1])];
      return keep(o, c, KNOWN.callout);
    });
    out.revisions = list(d.revisions, 100).map(r => keep({id: uid(r.id), rev: text(r.rev, 16), date: text(r.date, 32), description: text(r.description, 300), by: text(r.by, 64)}, r, KNOWN.revision));
    out.texts = list(d.texts, 500).map(x => {
      const o = {id: uid(x.id), sheet: sheetOf(x.sheet), x: r4(clamp(x.x, -5000, 5000, 20)), y: r4(clamp(x.y, -5000, 5000, 20)), text: text(x.text, 2000)};
      if (fin(x.height) && x.height > 0) o.height = r4(clamp(x.height, .5, 50, 2.5));
      if (fin(x.angle) && x.angle % 360) o.angle = r4((x.angle % 360 + 360) % 360);
      if (x.bold === true) o.bold = true;
      return keep(o, x, KNOWN.text);
    }).filter(x => x.text.trim());
    out.lines = list(d.lines, 500).map(l => keep({id: uid(l.id), sheet: sheetOf(l.sheet), points: (Array.isArray(l.points) ? l.points.slice(0, 200) : []).map(q => point(q, 5000)).filter(Boolean),
      weight: WEIGHTS.includes(l.weight) ? l.weight : "medium", style: STYLES.includes(l.style) ? l.style : "solid"}, l, KNOWN.line)).filter(l => l.points.length >= 2);
    return keep(out, d, KNOWN.top);
  }
  const collections = ["sheets", "views", "dimensions", "notes", "callouts", "revisions", "texts", "lines"];
  const defaultSheets = new WeakMap();
  // Older drawings and native projections omit collections with no records.
  // Keep a stable sheet identity for a blank document until it is first edited.
  function drawingData(doc) {
    const raw = doc.drawing;
    if (raw?.sheets?.length && plain(raw.parameters) && collections.every(key => Array.isArray(raw[key]))) return raw;
    const data = {version:VERSION,board:"",...raw,parameters:plain(raw?.parameters) ? raw.parameters : {}};
    for (const key of collections) if (!Array.isArray(data[key])) data[key] = [];
    if (!data.sheets.length) {
      let sheet = defaultSheets.get(doc);
      if (!sheet) {
        sheet = normalize({sheets:[doc.sheet || {}]}).sheets[0];
        defaultSheets.set(doc,sheet);
      }
      data.sheets = [sheet];
    }
    return data;
  }
  // Loading: the structure must be readable; normalize() repairs values within it.
  function validate(raw) {
    if (!plain(raw)) fail("This file is not a supported Waffle project.");
    if (raw.version != null && raw.version !== VERSION) fail("This drawing was saved by a newer version of Waffle.");
    for (const k of collections) if (raw[k] != null && !Array.isArray(raw[k])) fail("This file is not a supported Waffle project.");
    if (raw.parameters != null && !plain(raw.parameters)) fail("This file is not a supported Waffle project.");
    if (raw.titleBlock != null && !plain(raw.titleBlock)) fail("This file is not a supported Waffle project.");
    normalize(raw);
    return true;
  }
  // The editor's own sheet under sheet 1 (sch-appearance.js draws it before the overlay).
  function syncSheet(doc) {
    const s = doc.drawing.sheets[0];
    doc.sheet = {size: s.size, orientation: s.orientation, titleBlock: "none"};
  }

  // ------------------------------------------------------------------ lookups
  const drawingsOf = project => project.documents.filter(d => d.kind === "drawing");
  const boardsOf = project => project.documents.filter(d => d.kind === "pcb");
  function drawingOf(project, ref) {
    if (plain(ref) && ref.kind === "drawing") return ref;
    if (ref == null) return drawingsOf(project)[0] || fail("The project has no drawing. Create one with create.");
    return A().findDocument(project, ref, "drawing") || fail("The project has no drawing " + ref + ".");
  }
  function requireBoard(project, ref) {
    return A().findDocument(project, ref, "pcb") || fail("The project has no PCB layout " + ref + ".");
  }
  function boardOf(project, drawing, view) {
    // Section and detail views show their parent's board.
    if (view?.parent && !view.board) { const up = (drawing.views || []).find(v => v.id === view.parent); if (up && up !== view) view = up; }
    const want = view?.board || drawing.board;
    return (want ? project.documents.find(d => d.kind === "pcb" && d.id === want) : A().boardSelection(project, {}).board) || null;
  }
  // Report stale IDs even on sheets where no view requests geometry (e.g. notes).
  function missingBoards(project, drawing) {
    const ids = new Set([drawing.board, ...drawing.views.map(v => v.board)]);
    return [...ids].filter(id => id && !boardOf(project, {board:id})).map(id => "The drawing references missing PCB layout " + id + ".");
  }
  // A drawing without a board of its own shows the project's default one, except in views that are of no board by themselves.
  function referencesBoard(project, doc, board) {
    const D = doc.drawing, unbound = v => ["notes", "revisions", "bom"].includes(v?.type);
    return !!D && ((D.board && boardOf(project, D) === board) ||
      (D.views || []).some(v => (v?.board || !D.board && !unbound(v)) && boardOf(project, D, v) === board));
  }
  // Whether a board's outputs include the drawing: it shows that board, or no board of the project.
  const shownWith = (project, doc, board) => referencesBoard(project, doc, board) || !boardsOf(project).some(b => referencesBoard(project, doc, b));

  // ------------------------------------------------------------------ context (geometry, cache)
  // Board signature: views are rebuilt only when the board or the library changed.
  function hashText(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193); return (h >>> 0).toString(36) + ":" + s.length; }
  function boardSig(project, board) {
    return hashText(JSON.stringify([board.items, board.outline, board.boardShape || null, board.stackup || null, board.pcbDrawing?.pours?.length || 0, project.activeVariant || null, project.library.length]));
  }
  // A preview uses its own view object, so it can reuse the unchanged views' layouts.
  function contextFor(project, doc, o = {}) {
    const D = drawingData(doc), cache = o.cache || {sigs: new Map(), geo: new Map(), iso: new Map()};
    cache.heights ||= new Map();
    if (!cache.memo || cache.rev !== o.revision) {
      cache.rev = o.revision;
      cache.sigs.clear();
      cache.memo = new WeakMap();
    }
    const sig = b => { if (!cache.sigs.has(b.id)) cache.sigs.set(b.id, boardSig(project, b)); return cache.sigs.get(b.id); };
    // A drawing without a board of its own is of the one the output covers (o.board), else of the project's default.
    const shown = view => boardOf(project, D.board || !o.board ? D : {...D, board: o.board}, view);
    const ctx = {project, doc, drawing: D, board: o.board, date: o.date instanceof Date ? o.date : null, dateText:o.dateText, variant: o.variant,
      boardDoc: () => shown(null),
      geometry(view) {
        const b = shown(view);
        if (!b) fail("The drawing has no board. Add a PCB layout to the project.");
        const s = sig(b), hit = cache.geo.get(b.id);
        if (hit && hit.sig === s && hit.project === project) return hit.G;
        const G = V().geometry(project, b, {variant: o.variant});
        cache.geo.set(b.id, {sig: s, G, project});
        return G;
      },
      iso(view) {
        const b = shown(view);
        if (!b) return null;
        const s = sig(b), hit = cache.iso.get(b.id);
        let I = hit && hit.sig === s && hit.project === project ? hit.I : undefined;
        if (I === undefined) {
          try { I = V().isometric(project, b, {variant: o.variant}); } catch (e) { I = null; ctx.problem?.("3D view: " + e.message); }
          cache.iso.set(b.id, {sig: s, I, project});
        }
        for (const note of I?.notes || []) ctx.problem?.("3D view: " + note);
        return I;
      },
      // Component heights for section views (from the 3D export), per board revision.
      heights(view) {
        const b = shown(view);
        if (!b) return new Map();
        const s = sig(b), hit = cache.heights.get(b.id);
        if (hit && hit.sig === s && hit.project === project) return hit.H;
        let H = new Map();
        try { H = V().heights(project, b, {variant: o.variant}); } catch (e) { ctx.problem?.("Section view: component heights: " + e.message); }
        cache.heights.set(b.id, {sig: s, H, project});
        return H;
      },
      memo(view, key, fn) {
        let entry = cache.memo.get(view);
        if (entry?.key !== key) cache.memo.set(view, entry = {key, value: fn()});
        return entry.value;
      }};
    return ctx;
  }

  // ------------------------------------------------------------------ creating
  function uniqueName(project, base) {
    const names = new Set(project.documents.map(d => d.name.trim().toLowerCase()));
    if (!names.has(base.toLowerCase())) return base;
    let n = 2; while (names.has((base + " " + n).toLowerCase())) n++;
    return base + " " + n;
  }
  function extentsOf(project, board) {
    const Ah = A(), defs = new Map(project.library.map(d => [d.id, d]));
    const b = board?.outline?.length >= 3 ? Ah.bounds(board.outline) : board ? Ah.docBounds(board, defs) : null;
    return b && b[2] > b[0] && b[3] > b[1] ? b : [0, 0, 50, 40];
  }
  // Starting layout: a fabrication sheet (board view with overall and hole dimensions, drill
  // and layer stack tables, notes, revisions) and an assembly sheet (top and bottom assembly,
  // 3D view, BOM). Every position stays editable.
  function populate(project, doc, preset, date, opts = {}) {
    const D = doc.drawing, board = boardOf(project, D, null), e = extentsOf(project, board), bw = e[2] - e[0], bh = e[3] - e[1];
    const ctx = contextFor(project, doc, {date});
    const S = s => V().sheetSize(s), fit = V().fitScale;
    const boxOf = v => { try { return V().box(v, ctx); } catch { return [v.x, v.y, v.x + 60, v.y + 30]; } };
    const sheets = [];
    const want = preset === "fabrication" || preset === "fabrication-full" ? [preset] : preset === "assembly" ? ["asm"] : ["fab", "asm"];
    let targets;
    if (opts.sheet) {
      const sh = typeof opts.sheet === "object" ? opts.sheet : sheetRef(D, opts.sheet);
      if (opts.size) sh.size = opts.size;
      if (opts.orientation) sh.orientation = opts.orientation;
      targets = [{sh, sheetIndex: Math.max(0, D.sheets.indexOf(sh)), k: want[0]}];
      for (let j = 1; j < want.length; j++) {
        const extra = {id: newId(), name: want[j] === "asm" ? "Assembly" : "Fabrication", size: sh.size || "A3", orientation: sh.orientation || "landscape", titleBlock: true};
        D.sheets.push(extra);
        targets.push({sh: extra, sheetIndex: D.sheets.length - 1, k: want[j]});
      }
    } else {
      const baseSize = opts.size || D.sheets[0]?.size || "A3";
      const baseOrientation = opts.orientation || D.sheets[0]?.orientation || "landscape";
      D.sheets = want.map((k, i) => ({id: newId(), name: k === "asm" ? "Assembly" : "Fabrication", size: opts.size || D.sheets[i]?.size || baseSize, orientation: opts.orientation || D.sheets[i]?.orientation || baseOrientation, titleBlock: true}));
      targets = want.map((k, i) => ({sh: D.sheets[i], sheetIndex: i, k}));
    }
    const regions = board && globalThis.WaffleRigidFlex?.regionsResolved(board, new Map(project.library.map(d => [d.id, d]))), flex = regions?.flexBoard;
    if (!D.notes.length) D.notes = (preset === "fabrication-full" && globalThis.WaffleDrawingTemplates?.FAB_NOTES ? globalThis.WaffleDrawingTemplates.FAB_NOTES : DEFAULT_NOTES).map(t => ({id: newId(), text: t}));
    if (flex && D.notes.length && [DEFAULT_NOTES.at(-1), globalThis.WaffleDrawingTemplates?.FAB_NOTES.at(-1)].includes(D.notes.at(-1).text)) D.notes.at(-1).text = globalThis.WaffleDrawingTemplates.FLEX_NOTE;
    if (!D.revisions.length) D.revisions = [{id: newId(), rev: "A", date: (date instanceof Date ? date : new Date()).toISOString().slice(0, 10), description: "Initial release", by: ""}];
    const fitRight = (v, maxX) => {
      const b = boxOf(v), w = b[2] - b[0], avail = maxX - v.x;
      if (w > avail && avail > 20 && v.scale > .25) {
        v.scale = r4(Math.max(.25, Math.floor((v.scale * avail / w) * 20) / 20));
      }
      return boxOf(v);
    };
    const titleBlockSize = (sh, sheetIndex) => {
      if (sh.titleBlock === false) return {w: V().TB.w, h: 0};
      const DT = globalThis.WaffleDrawingTemplates;
      if (DT?.resolveTitleBlock && D.titleBlock) {
        try {
          const res = DT.resolveTitleBlock(ctx, sheetIndex, V().titleFields(ctx, sheetIndex));
          return {w: res.w || V().TB.w, h: res.h || V().TB.h};
        } catch { /* fallback */ }
      }
      return {w: V().TB.w, h: V().TB.h};
    };
    for (const {sh, sheetIndex, k} of targets) {
      const z = S(sh), m = z.margin, aw = z.w - 2 * m, ah = z.h - 2 * m;
      sheets.push(sh);
      if (k === "fab" || k === "fabrication" || k === "fabrication-full") {
        const fabFull = k === "fabrication-full";
        const scale = fit(bw, bh, aw * (fabFull ? .48 : .56), ah * .55);
        const view = {id: newId(), sheet: sh.id, type: "board", x: m + 22, y: m + 24, scale, options: {}};
        D.views.push(view);
        D.dimensions.push({id: newId(), sheet: sh.id, view: view.id, type: "linear", a: {k: "corner", c: "tl"}, b: {k: "corner", c: "tr"}, axis: "x", offset: -9},
          {id: newId(), sheet: sh.id, view: view.id, type: "linear", a: {k: "corner", c: "tl"}, b: {k: "corner", c: "bl"}, axis: "y", offset: -9});
        // A radial dimension on the largest hole (mounting holes first), when there is one.
        try {
          const G = ctx.geometry(view), big = [...G.holes].sort((a, b) => b.d - a.d || a.plated - b.plated)[0];
          if (big) D.dimensions.push({id: newId(), sheet: sh.id, view: view.id, type: "radial", kind: "diameter", angle: 45, offset: 7,
            a: big.ref != null ? {k: "hole", ref: big.ref, pin: String(big.pin), at: big.at} : {k: "hole", at: big.at, ...(big.id ? {id: big.id} : {}), ...(big.net ? {net: big.net} : {}), d: big.d}});
        } catch { /* no geometry yet */ }
        const vb = boxOf(view), right = vb[2] + 18, maxX = z.w - m;
        const drill = {id: newId(), sheet: sh.id, type: "drill-table", x: right, y: m + 12, scale: 1, options: fabFull ? {layerPairs: true} : {}};
        const db = fitRight(drill, maxX);
        D.views.push(drill);
        if (fabFull) {
          // One legend for each stack the board is made with, above the title block.
          const several = flex && regions.mixed ? regions.stacks.filter(id => regions.regions.some(g => g.stack === id)) : [null], room = z.h - m - titleBlockSize(sh, sheetIndex).h - 40 - db[3];
          const legs = several.map(s => ({id: newId(), sheet: sh.id, type: "stackup-legend", x: right, y: 0, scale: .85, options: {spans: true, ...(s ? {substack: s} : {})}}));
          const imp = {id: newId(), sheet: sh.id, type: "impedance-table", x: right, y: 0, scale: .85, options: {}};
          const stackUp = () => [...legs, imp].reduce((y, v) => { v.y = r4(y + 8); return fitRight(v, maxX)[3]; }, db[3]) - db[3];
          for (let high = stackUp(); several.length > 1 && high > room && legs[0].scale > .4; high = stackUp()) for (const v of [...legs, imp]) v.scale = r4(v.scale - .05);
          D.views.push(...legs, imp);
        } else {
          const ls = {id: newId(), sheet: sh.id, type: "layer-stack", x: right, y: db[3] + 8, scale: 1, options: {}};
          fitRight(ls, maxX);
          D.views.push(ls);
        }
        const tbDim = titleBlockSize(sh, sheetIndex);
        const rev = {id: newId(), sheet: sh.id, type: "revisions", x: Math.max(m, z.w - m - tbDim.w), y: 0, scale: 1, options: {}};
        const rb = fitRight(rev, maxX);
        rev.y = z.h - m - tbDim.h - 6 - (rb[3] - rb[1]);
        const notesBaseW = Math.min(150, aw * .45);
        const availLeft = rev.x - (m + 8) - 6;
        const notesW = availLeft >= 40 ? Math.min(notesBaseW, availLeft) : Math.max(40, Math.min(notesBaseW, aw - 16));
        const notes = {id: newId(), sheet: sh.id, type: "notes", x: m + 8, y: vb[3] + 12, scale: 1, options: {width: notesW, ...(flex ? {flex: true} : {})}};
        D.views.push(notes, rev);
        // A callout from the last note to the board's upper-right corner.
        const note = D.notes.at(-1);
        D.callouts.push({id: newId(), sheet: sh.id, note: note.id, view: view.id, at: {k: "corner", c: "tr"}, x: r4(vb[2] + 8), y: r4(view.y - 4)});
      } else {
        const bottom = (() => { try { return ctx.geometry({}).parts.some(p => p.side === "Bottom"); } catch { return false; } })();
        const maxX = z.w - m;
        const scale = fit(bw, bh, bottom ? aw * .28 : aw * .5, ah * .5);
        const top = {id: newId(), sheet: sh.id, type: "assembly", side: "Top", x: m + 12, y: m + 14, scale, options: {designators: true, values: false, pads: true}};
        D.views.push(top);
        let tb = boxOf(top);
        if (bottom) { const bv = {id: newId(), sheet: sh.id, type: "assembly", side: "Bottom", x: tb[2] + 14, y: m + 14, scale, options: {designators: true, pads: true}}; D.views.push(bv); tb = [tb[0], tb[1], boxOf(bv)[2], Math.max(tb[3], boxOf(bv)[3])]; }
        let iso = null, isoBox = null;
        if (globalThis.WaffleSTEP) {
          iso = {id: newId(), sheet: sh.id, type: "isometric", x: m + 12, y: tb[3] + 10, scale: 1, options: {}};
          const ib = boxOf(iso), room = [aw * .45, z.h - m - (tb[3] + 10) - 12];
          const k = Math.max(.1, Math.min(4, room[0] / Math.max(1, ib[2] - ib[0]), room[1] / Math.max(1, ib[3] - ib[1] - 7)));
          iso.scale = r4(Math.floor(k * 20) / 20 || .1);
          isoBox = boxOf(iso);
        }
        const bom = {id: newId(), sheet: sh.id, type: "bom", x: tb[2] + 14, y: m + 12, scale: .8, options: {rows: 30}};
        let bb = fitRight(bom, maxX);
        if (bb[2] > maxX + 1e-6 || maxX - bom.x < 60) {
          // Right column is too narrow for the BOM: place it below the assembly views beside isometric without overlapping.
          bom.y = r4(tb[3] + 10);
          bom.scale = .8;
          if (iso && isoBox) {
            bom.x = r4(isoBox[2] + 14);
            bb = fitRight(bom, maxX);
            if (bb[2] > maxX + 1e-6 || maxX - bom.x < 80) {
              const isoOrigW = Math.max(1, isoBox[2] - isoBox[0]);
              const bomMinW = Math.min(aw * .65, Math.max(80, (bb[2] - bb[0]) * (.4 / Math.max(.25, bom.scale))));
              const targetIsoW = Math.max(20, aw - bomMinW - 26);
              if (targetIsoW < isoOrigW && iso.scale > .1) {
                iso.scale = r4(Math.max(.1, Math.floor((iso.scale * targetIsoW / isoOrigW) * 20) / 20));
                isoBox = boxOf(iso);
              }
              bom.x = r4(isoBox[2] + 14);
              bom.scale = .8;
              bb = fitRight(bom, maxX);
              if (bb[2] > maxX + 1e-6) {
                bom.x = m + 12;
                bom.y = r4(isoBox[3] + 8);
                bom.scale = .8;
                fitRight(bom, maxX);
              }
            }
          } else {
            bom.x = m + 12;
            fitRight(bom, maxX);
          }
        }
        D.views.push(bom);
        if (iso) D.views.push(iso);
      }
    }
    return sheets;
  }
  function applyTemplateToDrawing(project, doc, tplRaw, o = {}) {
    const DT = globalThis.WaffleDrawingTemplates;
    if (!DT) fail("Drawing templates module is not loaded.");
    const tpl = DT.getTemplate(project, tplRaw ?? fail("A template needs its name or definition.")) || fail("Unknown drawing template " + tplRaw + ".");
    const D = doc.drawing;
    const sheet = o.sheet != null ? sheetRef(D, o.sheet) : D.sheets[0];
    const targetSize = (o.size && V()?.SIZES?.[o.size]) ? o.size : (V()?.SIZES?.[tpl.size] ? tpl.size : (sheet?.size || "A3"));
    const targetOrientation = (o.orientation === "portrait" || o.orientation === "landscape")
      ? o.orientation
      : (tpl.orientation === "portrait" ? "portrait" : "landscape");
    if (sheet) {
      sheet.size = targetSize;
      sheet.orientation = targetOrientation;
      sheet.titleBlock = true;
    }
    if (tpl.titleBlock) {
      const tb = DT.normalizeTitleBlock(tpl.titleBlock);
      if (tb) D.titleBlock = tb; else delete D.titleBlock;
    } else {
      delete D.titleBlock;
    }
    if (plain(tpl.parameters)) D.parameters = {...D.parameters, ...tpl.parameters};
    if (Array.isArray(tpl.notes) && tpl.notes.length && (o.replaceNotes || !D.notes.length)) {
      D.notes = tpl.notes.map(t => ({id: newId(), text: String(t)}));
    }
    const targetId = sheet?.id || D.sheets[0].id;
    if (o.replaceViews) {
      const gone = new Set(D.views.filter(v => v.sheet === targetId).map(v => v.id));
      D.views = D.views.filter(v => v.sheet !== targetId);
      D.dimensions = D.dimensions.filter(m => !gone.has(m.view));
      D.callouts = D.callouts.filter(c => !gone.has(c.view));
    }
    const sheetEmpty = !D.views.some(v => v.sheet === targetId);
    if (o.populate !== false) {
      if (tpl.views?.length && (o.replaceViews || sheetEmpty)) {
        for (const tv of tpl.views) {
          if (!VIEW_TYPES.includes(tv.type)) continue;
          D.views.push({
            id: newId(), sheet: targetId, type: tv.type, x: tv.x, y: tv.y, scale: tv.scale,
            ...(tv.side ? {side: tv.side} : {}), ...(tv.title ? {title: tv.title} : {}),
            options: options(tv.type, tv.options)
          });
        }
      } else if (tpl.preset && tpl.preset !== "empty" && boardOf(project, D, null) && (o.replaceViews || sheetEmpty)) {
        const useSheet = sheet && (o.replaceViews || o.sheet != null || D.sheets.length > 1);
        populate(project, doc, tpl.preset, o.date, useSheet
          ? {sheet, size: targetSize, orientation: targetOrientation}
          : {size: targetSize, orientation: targetOrientation});
      }
    }
    doc.drawing = normalize(D);
    syncSheet(doc);
    return tpl;
  }
  function create(project, o = {}) {
    const board = o.board ? requireBoard(project, o.board) : boardsOf(project)[0] || null;
    const DT = globalThis.WaffleDrawingTemplates;
    const tpl = o.template && DT ? DT.getTemplate(project, o.template) : null;
    const size = V()?.SIZES?.[o.size] ? o.size : (tpl && V()?.SIZES?.[tpl.size] ? tpl.size : "A3");
    const orientation = o.orientation === "portrait" || o.orientation === "landscape"
      ? o.orientation
      : (tpl?.orientation === "portrait" ? "portrait" : "landscape");
    const D = normalize({
      board: board?.id || "",
      sheets: [{name: "Sheet 1", size, orientation}],
      parameters: {...(tpl?.parameters || {}), ...(o.parameters || {})},
      ...(tpl?.titleBlock ? {titleBlock: tpl.titleBlock} : {})
    });
    const doc = {id: newId(), kind: "drawing", name: uniqueName(project, text(o.name, 120).trim() || "Drawing"), grid: 1, items: [], outline: [], notes: [], drawing: D};
    if (tpl) {
      applyTemplateToDrawing(project, doc, tpl, {
        date: o.date,
        replaceNotes: true,
        ...(o.size && V()?.SIZES?.[o.size] ? {size: o.size} : {}),
        ...(o.orientation === "portrait" || o.orientation === "landscape" ? {orientation: o.orientation} : {})
      });
    } else if (board && o.preset !== "empty") {
      populate(project, doc, o.preset || "full", o.date, {size, orientation});
    }
    doc.drawing = normalize(doc.drawing);
    syncSheet(doc);
    return doc;
  }

  // ------------------------------------------------------------------ operations
  // Anchors in operations: an anchor object, a short string ("corner:tl", "vertex:3",
  // "cutout:0:2", "hole:J1.1", "part:U1", "arc:contour:2"), or a board point [x, y] / {x, y}
  // that snaps to the nearest feature within 0.5 mm (else stays a fixed point).
  function parseAnchor(a, G, circle) {
    if (str(a)) {
      const m = /^(corner|vertex|cutout|hole|part|arc):(.+)$/.exec(a.trim()) || fail("Unknown anchor " + a + ".");
      const [k, rest] = [m[1], m[2]];
      if (k === "corner") return {k, c: rest};
      if (k === "vertex") return {k, i: +rest};
      if (k === "cutout") { const [i, j] = rest.split(":").map(Number); return {k, i, j}; }
      if (k === "part") return {k, ref: rest};
      if (k === "arc") { const [w, i] = rest.split(":"); return {k, where: w === "contour" ? "contour" : +w, i: +i}; }
      const dot = rest.lastIndexOf(".");
      return dot > 0 ? {k: "hole", ref: rest.slice(0, dot), pin: rest.slice(dot + 1)} : fail("A hole anchor reads hole:<designator>.<pin>.");
    }
    const p = Array.isArray(a) ? a : plain(a) && fin(a.x) && fin(a.y) && a.k == null ? [a.x, a.y] : null;
    if (p && p.every(fin)) {
      let best = null, dist = .5;
      for (const s of V().snaps(G, circle ? "circle" : "point")) { const d = Math.hypot(s.p[0] - p[0], s.p[1] - p[1]); if (d < dist) { dist = d; best = s; } }
      return best ? {...best.a, at: best.p} : {k: "point", at: p};
    }
    return plain(a) ? a : fail("Each dimension needs its anchors.");
  }
  const kindOf = (D, id) => D.views.some(v => v.id === id) ? "view" : D.dimensions.some(v => v.id === id) ? "dimension" : D.callouts.some(v => v.id === id) ? "callout"
    : D.notes.some(v => v.id === id) ? "note" : D.revisions.some(v => v.id === id) ? "revision" : D.sheets.some(v => v.id === id) ? "sheet"
    : (D.texts || []).some(v => v.id === id) ? "text" : (D.lines || []).some(v => v.id === id) ? "line" : null;
  // A board point for a section cut or a detail centre: [x, y], {x, y}, or an anchor string.
  function boardPoint(a, G, what) {
    if (str(a)) { const r = V().resolve(parseAnchor(a, G, false), G); return r ? r.p.slice() : fail("The " + what + " anchor " + a + " does not resolve."); }
    const p = Array.isArray(a) ? a : plain(a) ? [a.x, a.y] : null;
    return p && p.length === 2 && p.every(fin) ? [p[0], p[1]] : fail("The " + what + " needs a board point [x, y] in mm.");
  }
  // A sensible view scale for a detail: 2.5× its parent's, on the standard list.
  const detailScale = parent => V().SCALES.slice().reverse().find(s => s >= (parent.scale || 1) * 2.5 - 1e-9) || V().SCALES[0];
  // Vertical exaggeration so the board in a section reads at least 3 mm thick on paper.
  const zscaleFor = (G, s) => { const T = G.thickness > 0 ? G.thickness : 1.6; return T * s >= 3 ? 1 : Math.min(10, Math.ceil(3 / (T * s))); };
  function sheetRef(D, ref) {
    if (ref == null || ref === "") return D.sheets[0];
    if (fin(ref)) return D.sheets[ref - 1] || fail("The drawing has no sheet " + ref + ".");
    return D.sheets.find(s => s.id === ref || s.name === ref) || fail("The drawing has no sheet " + ref + ".");
  }
  // A free spot for a new view: below everything else on the sheet, else at the top left.
  function freeSpot(project, doc, sheet, skip) {
    const ctx = contextFor(project, doc), z = V().sheetSize(sheet);
    let y = z.margin + 12;
    for (const v of doc.drawing.views) if (v.sheet === sheet.id && v.id !== skip) { try { y = Math.max(y, V().box(v, ctx)[3] + 10); } catch { /* skip */ } }
    return [z.margin + 12, Math.min(y, z.h - z.margin - 20)];
  }
  function apply(project, ref, ops) {
    const doc = drawingOf(project, ref), results = [];
    if (!Array.isArray(ops)) fail("ops must be a list of operations.");
    if (ops.length > 200) fail("At most 200 operations per call.");
    // All or nothing: a failing operation leaves the drawing as it was.
    const before = {drawing: doc.drawing, name: doc.name, sheet: doc.sheet};
    try { return applyAll(project, doc, ops, results); }
    catch (e) { Object.assign(doc, before); throw e; }
  }
  function applyAll(project, doc, ops, results) {
    let D = normalize(drawingData(doc));
    doc.drawing = D;
    const ctx = () => contextFor(project, doc);
    for (const raw of ops) {
      const op = plain(raw) ? raw : fail("Each operation must be an object.");
      const done = (o = {}) => results.push({op: op.op, ...o});
      switch (op.op) {
        case "rename": doc.name = text(op.name, 120).trim() || doc.name; done({name: doc.name}); break;
        case "set_board": { const want = op.board ?? fail("set_board needs board: a PCB layout's ID or name."), b = requireBoard(project, want); D.board = b.id; done({board: b.id}); break; }
        case "set_parameters": {
          if (!plain(op.parameters)) fail("parameters must be an object of strings.");
          for (const [k, v] of Object.entries(op.parameters)) { if (!str(v) || !v.trim()) delete D.parameters[k]; else D.parameters[k] = v; }
          done({parameters: Object.keys(D.parameters).length}); break;
        }
        case "set_title_block": {
          const DT = globalThis.WaffleDrawingTemplates;
          if (op.titleBlock == null) { delete D.titleBlock; done({style: "waffle", customFields: 0}); break; }
          if (!plain(op.titleBlock)) fail("titleBlock must be an object.");
          const tb = DT?.normalizeTitleBlock ? DT.normalizeTitleBlock(op.titleBlock) : null;
          if (tb) D.titleBlock = tb; else delete D.titleBlock;
          done({style: tb?.style || "waffle", customFields: tb?.customFields?.length || 0}); break;
        }
        case "apply_template": {
          const tpl = applyTemplateToDrawing(project, doc, op.template, {sheet: op.sheet, replaceViews: !!op.replaceViews, replaceNotes: !!op.replaceNotes, date: op.date});
          D = doc.drawing;
          done({template: tpl.id, name: tpl.name}); break;
        }
        case "add_sheet": {
          if (D.sheets.length >= 50) fail("A drawing holds at most 50 sheets.");
          const s = {id: newId(), name: text(op.name, 80).trim() || "Sheet " + (D.sheets.length + 1), size: V().SIZES[op.size] ? op.size : D.sheets.at(-1)?.size || "A3",
            orientation: op.orientation === "portrait" ? "portrait" : "landscape", titleBlock: op.title_block !== false};
          D.sheets.push(s); done({id: s.id}); break;
        }
        case "set_sheet": {
          const s = sheetRef(D, op.sheet);
          if (op.name != null) s.name = text(op.name, 80).trim() || s.name;
          if (op.size != null) s.size = V().SIZES[op.size] ? op.size : fail("Unknown sheet size " + op.size + ".");
          if (op.orientation != null) s.orientation = op.orientation === "portrait" ? "portrait" : "landscape";
          if (op.title_block != null) s.titleBlock = op.title_block !== false;
          done({id: s.id}); break;
        }
        case "add_view": {
          if (!VIEW_TYPES.includes(op.type)) fail("Unknown view type " + op.type + ". Use one of " + VIEW_TYPES.join(", ") + ".");
          const s = sheetRef(D, op.sheet), at = fin(op.x) && fin(op.y) ? [op.x, op.y] : freeSpot(project, doc, s);
          const v = {id: newId(), sheet: s.id, type: op.type, x: at[0], y: at[1], scale: 1, options: options(op.type, op.options)};
          if (op.type === "assembly") v.side = op.side === "Bottom" ? "Bottom" : "Top";
          if (op.type === "section" || op.type === "detail") {
            const up = D.views.find(x => x.id === op.parent) || fail("A " + op.type + " view needs parent: the ID of a board or assembly view.");
            if (!V().BOARD_TYPES.has(up.type)) fail("A " + op.type + " view is taken from a board or assembly view.");
            const G = ctx().geometry(up);
            v.parent = up.id;
            if (str(op.label) && op.label.trim()) v.label = op.label.trim().toUpperCase();
            if (op.type === "section") {
              v.a = boardPoint(op.a ?? fail("A section view needs its cutting line a and b."), G, "section"); v.b = boardPoint(op.b ?? fail("A section view needs its cutting line a and b."), G, "section");
              if (Math.hypot(v.b[0] - v.a[0], v.b[1] - v.a[1]) < .01) fail("The section's cutting line needs two different points.");
              v.scale = fin(op.scale) && op.scale > 0 ? op.scale : up.scale;
              v.options = options("section", {zscale: zscaleFor(G, v.scale), ...(plain(op.options) ? op.options : {})});
            } else {
              v.center = boardPoint(op.center ?? fail("A detail view needs its centre."), G, "detail");
              v.radius = fin(op.radius) && op.radius > 0 ? op.radius : 5;
              v.scale = fin(op.scale) && op.scale > 0 ? op.scale : detailScale(up);
            }
            D.views.push(v);
            done({id: v.id, scale: v.scale, label: normalize(D).views.find(x => x.id === v.id)?.label || null}); break;
          }
          if (op.board) v.board = requireBoard(project, op.board).id;
          if (str(op.title) && op.title.trim()) v.title = op.title.slice(0, 120);
          if (fin(op.scale) && op.scale > 0) v.scale = op.scale;
          else if (V().BOARD_TYPES.has(op.type)) { const e = extentsOf(project, boardOf(project, D, v)), z = V().sheetSize(s); v.scale = V().fitScale(e[2] - e[0], e[3] - e[1], (z.w - 2 * z.margin) * .45, (z.h - 2 * z.margin) * .45); }
          D.views.push(v); done({id: v.id, scale: v.scale}); break;
        }
        case "set_view": {
          const v = named(D.views, op, "id", "view");
          if (!VIEW_TYPES.includes(v.type) && [op.scale, op.side, op.title, op.options, op.label, op.a, op.b, op.center, op.radius].some(x => x != null)) fail("View " + op.id + " is from a newer version of Waffle: only its position and sheet can change here.");
          if (fin(op.x)) v.x = op.x; if (fin(op.y)) v.y = op.y;
          if (op.scale != null) v.scale = fin(op.scale) && op.scale > 0 ? op.scale : fail("scale must be a positive number.");
          if (op.sheet != null) { v.sheet = sheetRef(D, op.sheet).id; for (const m of D.dimensions) if (m.view === v.id) m.sheet = v.sheet; for (const c of D.callouts) if (c.view === v.id) c.sheet = v.sheet; }
          if (op.side != null && v.type === "assembly") v.side = op.side === "Bottom" ? "Bottom" : "Top";
          if (op.title != null) { if (str(op.title) && op.title.trim()) v.title = op.title.slice(0, 120); else delete v.title; }
          if (plain(op.options)) v.options = options(v.type, {...v.options, ...op.options});
          if (v.type === "section" || v.type === "detail") {
            const up = D.views.find(x => x.id === v.parent), G = up ? ctx().geometry(up) : null;
            if (op.label != null) { if (str(op.label) && op.label.trim()) v.label = op.label.trim().toUpperCase(); else delete v.label; }
            if (G && v.type === "section") { if (op.a != null) v.a = boardPoint(op.a, G, "section"); if (op.b != null) v.b = boardPoint(op.b, G, "section"); }
            if (G && v.type === "detail") { if (op.center != null) v.center = boardPoint(op.center, G, "detail"); if (op.radius != null) v.radius = fin(op.radius) && op.radius > 0 ? op.radius : fail("radius must be a positive number."); }
          }
          done({id: v.id}); break;
        }
        case "add_break": {
          const v = named(D.views, op, "view", "view");
          if (!V().BOARD_TYPES.has(v.type)) fail("Break lines go on a board or assembly view.");
          if (op.axis !== "x" && op.axis !== "y") fail("A break needs axis x (a vertical break across a wide board) or y.");
          if (!fin(op.from) || !fin(op.to) || Math.abs(op.to - op.from) < .01) fail("A break needs from and to: the board range (mm) it removes.");
          const e = ctx().geometry(v).extents, lo = op.axis === "x" ? e[0] : e[1], hi = op.axis === "x" ? e[2] : e[3];
          const f = Math.max(lo, Math.min(op.from, op.to)), to = Math.min(hi, Math.max(op.from, op.to));
          if (!(to - f > .01)) fail("The break lies outside the board.");
          v.options = options(v.type, {...v.options, breaks: [...(v.options?.breaks || []), {axis: op.axis, from: f, to}]});
          done({id: v.id, breaks: v.options.breaks?.length || 0}); break;
        }
        case "add_text": {
          const s = sheetRef(D, op.sheet), x = {id: newId(), sheet: s.id, x: +op.x, y: +op.y, text: text(op.text, 2000)};
          if (!fin(x.x) || !fin(x.y)) fail("Text needs its position x, y on the sheet (mm).");
          if (!x.text.trim()) fail("Text needs text.");
          if (fin(op.height)) x.height = op.height; if (fin(op.angle)) x.angle = op.angle; if (op.bold === true) x.bold = true;
          D.texts.push(x); done({id: x.id}); break;
        }
        case "set_text": {
          const x = named(D.texts, op, "id", "text");
          if (op.text != null) { const v = text(op.text, 2000); if (!v.trim()) fail("Text needs text."); x.text = v; }
          for (const k of ["x", "y", "height", "angle"]) if (fin(op[k])) x[k] = op[k];
          if (typeof op.bold === "boolean") { if (op.bold) x.bold = true; else delete x.bold; }
          done({id: x.id}); break;
        }
        case "add_line": {
          const s = sheetRef(D, op.sheet), pts = (Array.isArray(op.points) ? op.points : []).map(q => point(Array.isArray(q) ? q : plain(q) ? [q.x, q.y] : null, 5000));
          if (pts.length < 2 || pts.some(q => !q)) fail("A line needs points: at least two [x, y] sheet positions (mm).");
          const l = {id: newId(), sheet: s.id, points: pts, weight: WEIGHTS.includes(op.weight) ? op.weight : "medium", style: STYLES.includes(op.style) ? op.style : "solid"};
          D.lines.push(l); done({id: l.id}); break;
        }
        case "set_line": {
          const l = named(D.lines, op, "id", "line");
          if (op.points != null) { const pts = (Array.isArray(op.points) ? op.points : []).map(q => point(q, 5000)); if (pts.length < 2 || pts.some(q => !q)) fail("A line needs at least two points."); l.points = pts; }
          if (op.weight != null) l.weight = WEIGHTS.includes(op.weight) ? op.weight : fail("weight is one of " + WEIGHTS.join(", ") + ".");
          if (op.style != null) l.style = STYLES.includes(op.style) ? op.style : fail("style is one of " + STYLES.join(", ") + ".");
          done({id: l.id}); break;
        }
        case "add_dimension": {
          const v = named(D.views, op, "view", "view");
          if (!V().FRAMED.has(v.type)) fail("Dimensions go on a board, assembly or detail view.");
          if (!["linear", "radial", "ordinate"].includes(op.type)) fail("A dimension is linear, radial or ordinate.");
          const G = ctx().geometry(v), m = {id: newId(), sheet: v.sheet, view: v.id, type: op.type, a: parseAnchor(op.a, G, op.type === "radial")};
          if (op.type === "linear") { m.b = parseAnchor(op.b ?? fail("A linear dimension needs anchors a and b."), G, false); m.axis = op.axis || "x"; }
          if (op.type === "radial") { m.kind = op.kind; if (fin(op.angle)) m.angle = op.angle; }
          if (op.type === "ordinate") { m.axis = op.axis || "x"; m.points = (Array.isArray(op.points) ? op.points : []).map(p => parseAnchor(p, G, false)); }
          for (const k of ["offset", "precision"]) if (fin(op[k])) m[k] = op[k];
          if (str(op.text)) m.text = op.text;
          const value = V().measure(normalize({...D, dimensions: [m]}).dimensions[0] || fail("The dimension's anchors are not valid."), ctx());
          if (!value) fail("The dimension does not resolve: " + (op.type === "radial" ? "radial dimensions need a hole or an arc." : "check its anchors."));
          D.dimensions.push(m); D = doc.drawing = normalize(D);
          done({id: m.id, value: value.value, resolved: value.ok}); break;
        }
        case "set_dimension": {
          const m = named(D.dimensions, op, "id", "dimension");
          if (newerDimension(m)) fail("Dimension " + op.id + " is from a newer version of Waffle and can't be edited here.");
          for (const k of ["offset", "angle", "precision"]) if (fin(op[k])) m[k] = op[k];
          if (op.text != null) { if (str(op.text) && op.text) m.text = op.text; else delete m.text; }
          if (op.axis != null) m.axis = op.axis;
          if (op.kind != null) m.kind = op.kind;
          done({id: m.id}); break;
        }
        case "add_note": { const n = {id: newId(), text: text(op.text, 2000)}; if (!n.text.trim()) fail("A note needs text."); D.notes.push(n); done({id: n.id, number: D.notes.length}); break; }
        case "set_note": { const n = named(D.notes, op, "id", "note"); n.text = text(op.text, 2000); done({id: n.id}); break; }
        case "add_callout": {
          const n = named(D.notes, op, "note", "note");
          const c = {id: newId(), note: n.id, x: +op.x, y: +op.y, sheet: sheetRef(D, op.sheet).id};
          if (!fin(c.x) || !fin(c.y)) fail("A callout needs its balloon position x, y on the sheet.");
          if (op.view != null) {
            const v = named(D.views, op, "view", "view");
            c.view = v.id; c.sheet = v.sheet;
            if (op.at != null) c.at = parseAnchor(op.at, ctx().geometry(v), false);
          } else if (Array.isArray(op.point)) c.point = op.point;
          D.callouts.push(c); done({id: c.id, number: D.notes.indexOf(n) + 1}); break;
        }
        case "add_revision": { const r = {id: newId(), rev: text(op.rev, 16), date: text(op.date, 32), description: text(op.description, 300), by: text(op.by, 64)}; if (!r.rev) fail("A revision needs rev."); D.revisions.push(r); done({id: r.id}); break; }
        case "remove": {
          const k = kindOf(D, op.id ?? fail("remove needs id: the ID of a sheet, view, dimension, callout, note, revision, text or line.")) || fail("The drawing has nothing with ID " + op.id + ".");
          if (k === "sheet") { if (D.sheets.length < 2) fail("A drawing keeps at least one sheet."); const gone = new Set(D.views.filter(v => v.sheet === op.id).map(v => v.id)); D.sheets = D.sheets.filter(s => s.id !== op.id); D.views = D.views.filter(v => !gone.has(v.id)); D.callouts = D.callouts.filter(c => c.sheet !== op.id); D.texts = D.texts.filter(x => x.sheet !== op.id); D.lines = D.lines.filter(x => x.sheet !== op.id); }
          if (k === "view") D.views = D.views.filter(v => v.id !== op.id);
          if (k === "dimension") D.dimensions = D.dimensions.filter(v => v.id !== op.id);
          if (k === "callout") D.callouts = D.callouts.filter(v => v.id !== op.id);
          if (k === "note") D.notes = D.notes.filter(v => v.id !== op.id);
          if (k === "revision") D.revisions = D.revisions.filter(v => v.id !== op.id);
          if (k === "text") D.texts = D.texts.filter(v => v.id !== op.id);
          if (k === "line") D.lines = D.lines.filter(v => v.id !== op.id);
          done({id: op.id, kind: k}); break;
        }
        default: fail("Unknown drawing operation " + op.op + ".");
      }
      D = doc.drawing = normalize(D);
    }
    syncSheet(doc);
    return results;
  }

  // ------------------------------------------------------------------ summary
  function summary(project, ref, o = {}) {
    const doc = drawingOf(project, ref), ctx = contextFor(project, doc, o), D = ctx.drawing, problems = missingBoards(project, D);
    ctx.problem = m => problems.push(m);
    const board = boardOf(project, D, null);
    if (board) {
      try { const G = ctx.geometry({}); if (G.stacked) problems.push(G.stacked + " drill hit" + (G.stacked === 1 ? " is" : "s are") + " stacked on another of the same size (a re-import may have duplicated vias); the drill table counts every hit."); } catch { /* reported per view */ }
    }
    const sheets = D.sheets.map((s, i) => {
      const z = V().sheetSize(s);
      const views = D.views.filter(v => v.sheet === s.id).map(v => {
        let b = null;
        try { b = V().box(v, ctx).map(r4); } catch (e) { problems.push(VIEW_LABELS[v.type] + ": " + e.message); }
        return {id: v.id, type: v.type, ...(VIEW_TYPES.includes(v.type) ? {} : {newer: true}), ...(v.side ? {side: v.side} : {}), ...(v.parent ? {parent: v.parent, label: v.label || null} : {}),
          ...(v.options?.breaks?.length ? {breaks: v.options.breaks.length} : {}), x: v.x, y: v.y, scale: v.scale,
          scale_text: V().BOARD_TYPES.has(v.type) || V().LINKED.has(v.type) ? V().ratio(v.scale) : null, box: b,
          off_sheet: !!b && (b[0] < 0 || b[1] < 0 || b[2] > z.w || b[3] > z.h)};
      });
      const dims = D.dimensions.filter(m => m.sheet === s.id).map(m => {
        let r = null;
        try { r = V().measure(m, ctx); } catch (e) { problems.push("Dimension: " + e.message); }
        if (newerDimension(m)) { /* from a newer version: kept, not measured */ } else if (!r) problems.push("A " + m.type + " dimension lost its view or anchors.");
        else if (!r.ok) problems.push("A " + m.type + " dimension's board feature is gone; it shows its last position.");
        return {id: m.id, type: m.type, view: m.view, value: r ? (Array.isArray(r.value) ? r.value.map(v => r4(v)) : r4(r.value)) : null, resolved: !!r?.ok};
      });
      return {id: s.id, number: i + 1, size: z.size, orientation: s.orientation, width_mm: z.w, height_mm: z.h, views, dimensions: dims,
        texts: (D.texts || []).filter(x => x.sheet === s.id).length, lines: (D.lines || []).filter(x => x.sheet === s.id).length,
        callouts: D.callouts.filter(c => c.sheet === s.id).map(c => ({id: c.id, note: D.notes.findIndex(n => n.id === c.note) + 1}))};
    });
    return {id: doc.id, board: board?.id || null, sheets, notes: D.notes.length, revisions: D.revisions.map(r => r.rev), problems: [...new Set(problems)],
      untrusted_design_text: {name: doc.name, board_name: board?.name || "", sheet_names: D.sheets.map(s => s.name), notes: D.notes.map(n => n.text), texts: (D.texts || []).map(x => x.text),
        revisions: D.revisions.map(r => ({rev: r.rev, description: r.description, by: r.by, date: r.date})), parameters: {...D.parameters}}};
  }

  // ------------------------------------------------------------------ PDF
  const PRINT = {paper: "#ffffff", ink: "#000000", muted: "#4a4a4a", faint: "#cfcfcf", dim: "#000000", dnp: "#c0281e", px: 0};
  function paintPresentation(c, project, doc, o = {}) {
    const D = normalize(drawingData(doc)), origins = sheetOrigins(D), notes = [];
    const ctx = contextFor(project, {...doc, drawing:D}, {date:o.date,variant:o.variant});
    ctx.problem = message => notes.push(message);
    const env = o.color === "mono" ? {...PRINT, faint:"#ffffff",dnp:"#000000"} : PRINT;
    D.sheets.forEach((sheet, i) => {
      c.save();
      try {
        c.translate(origins[i][0], origins[i][1]);
        V().paintSheet(c, ctx, sheet, i, env);
        c.strokeStyle = "#1453a3"; c.lineWidth = .5;
        for (const {id,kind} of selectionEntries(D, o.selection ?? [])) {
          if (sheetOfObject(D,kind,id) !== sheet.id) continue;
          const box = objectBox(ctx,kind,id);
          if (box) c.strokeRect(box[0],box[1],box[2]-box[0],box[3]-box[1]);
        }
      }
      finally { c.restore(); }
    });
    return notes;
  }
  // One page per sheet, at the sheet's own size (1:1).
  function pages(project, ref, o = {}) {
    const P = PDF() || fail("PDF output needs the PDF module."), doc = drawingOf(project, ref), D = normalize(drawingData(doc));
    const missing = missingBoards(project, D);
    if (missing.length) fail(missing.join(" "));
    const ctx = contextFor(project, {...doc,drawing:D}, {date:o.date,dateText:o.dateText,variant:o.variant,cache:o.cache,board:o.board});
    const notes = [];
    ctx.problem = m => notes.push(m);
    const env = o.color === "mono" ? {...PRINT, faint: "#ffffff", dnp: "#000000"} : PRINT;
    return {notes, list: D.sheets.map((s, i) => {
      const z = V().sheetSize(s), W = z.w * MM, H = z.h * MM;
      const rec = P.recorder(W, H, {}), c = rec.ctx;
      c.scale(MM, MM);
      V().paintSheet(c, ctx, s, i, env);
      return {w: W, h: H, list: rec.list, title: doc.name + " — " + s.name, doc: doc.id, kind: "drawing", sheet: s.id, sheetSize: z.size, area: [0, 0, W, H]};
    })};
  }
  // Paper smaller than the sheet: tile each sheet over pages of that paper at 1:1.
  const PAPER = {A4: [210, 297], A3: [297, 420], A2: [420, 594], Letter: [215.9, 279.4], Tabloid: [279.4, 431.8]};
  // paper: a name (A4, A3, A2, Letter, Tabloid, or any WafflePrint paper) or [width, height] in mm.
  // o.orientation: "landscape" | "portrait" | "auto" (follow the sheet); o.margin in mm (default 8).
  // The Print dialog (print.js) tiles drawing sheets through this too, so print and export agree.
  function tile(page, paper, notes, o = {}) {
    const P = PDF(), dims = Array.isArray(paper) ? paper : PAPER[paper] || globalThis.WafflePrint?.PAPER?.[paper] || fail("Unknown paper " + paper + ".");
    const [a, b] = dims, land = o.orientation === "landscape" ? true : o.orientation === "portrait" ? false : page.w >= page.h;
    const W = (land ? Math.max(a, b) : Math.min(a, b)) * MM, H = (land ? Math.min(a, b) : Math.max(a, b)) * MM, m = (fin(o.margin) ? Math.max(0, Math.min(50, o.margin)) : 8) * MM, ar = [m, m, W - m, H - m];
    if (page.w <= W + .5 && page.h <= H + .5) return [page];
    const grid = P.tiles(page.w, page.h, ar, 6 * MM);
    notes.push(page.title + " was tiled at 1:1 over " + grid.length + " " + (Array.isArray(paper) ? +a.toFixed(1) + " × " + +b.toFixed(1) + " mm" : paper) + " pages.");
    return grid.map(t => {
      const marks = P.recorder(W, H, {}), c = marks.ctx;
      c.fillStyle = "#000"; c.font = "6.5px Helvetica"; c.textBaseline = "bottom";
      c.fillText(page.title + " · tile " + (t.index + 1) + " of " + t.count + " (row " + (t.row + 1) + ", column " + (t.col + 1) + ") · 1:1, 6 mm overlap", ar[0], ar[1] - 2);
      c.strokeStyle = "#000"; c.lineWidth = .3; c.setLineDash([3, 2]); c.beginPath();
      if (t.col < t.cols - 1) { c.moveTo(ar[2] - 6 * MM, ar[1]); c.lineTo(ar[2] - 6 * MM, ar[3]); }
      if (t.row < t.rows - 1) { c.moveTo(ar[0], ar[3] - 6 * MM); c.lineTo(ar[2], ar[3] - 6 * MM); }
      c.stroke();
      return {...page, w: W, h: H, list: [...P.shift(page.list, t.dx, t.dy, ar), ...marks.list], title: page.title + " — tile " + (t.index + 1) + " of " + t.count, tile: t, area: ar};
    });
  }
  function build(project, o = {}) {
    const docs = Array.isArray(o.documents) && o.documents.length ? o.documents.map(r => drawingOf(project, r)) : drawingsOf(project);
    if (!docs.length) fail("The project has no drawings. Add one with Project › Add drawing….");
    const out = [], notes = [], started = Date.now();
    for (const d of docs) {
      const r = pages(project, d, o);
      notes.push(...r.notes);
      for (const p of r.list) out.push(...(o.paper ? tile(p, o.paper, notes) : [p]));
    }
    return {pages: out, notes: [...new Set(notes)], elapsed: Date.now() - started,
      bytes(extra = {}) {
        const pdf = PDF().document({title: o.title || (docs.length === 1 ? docs[0].name : project.name), subject: "Waffle drawing", date: o.date instanceof Date ? o.date : null, compress: o.compress});
        for (const p of out) pdf.page(p.w, p.h, p.list);
        pdf.outline(docs.map(d => ({title: d.name, page: out.findIndex(p => p.doc === d.id), x: 0, y: 0, open: true,
          children: out.map((p, k) => [p, k]).filter(([p]) => p.doc === d.id).map(([p, k]) => ({title: p.title.slice(d.name.length + 3) || p.title, page: k, x: 0, y: 0}))})));
        return pdf.bytes(extra);
      }};
  }
  const exportPDF = (project, o) => build(project, o).bytes();
  const safeStem = (name, fallback = "Drawing") =>
    String(name || fallback).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").trim() || fallback;
  const fileName = (name) => safeStem(name, "Drawing") + ".pdf";
  // Vector SVG export: renders each drawing sheet through WafflePDF.recorder + WafflePDF.svg
  // (the same vector pipeline used by PDF export and print.js).
  function svgPages(project, ref, o = {}) {
    const P = PDF() || fail("SVG export needs the PDF module.");
    if (!P.recorder || !P.svg) fail("SVG export needs the print module.");
    const doc = drawingOf(project, ref), D = normalize(drawingData(doc));
    const r = pages(project, {...doc, drawing: D}, o);
    return {notes: r.notes, list: r.list.map((p, i) => {
      const s = D.sheets[i], z = V().sheetSize(s);
      const svg = '<?xml version="1.0" encoding="UTF-8"?>\n' + P.svg(p.w, p.h, p.list, {width: z.w, height: z.h, unit: "mm"});
      return {sheet: s.id, name: s.name, title: p.title, size: z.size, w: z.w, h: z.h, svg};
    })};
  }
  function exportSVG(project, ref, o = {}) {
    const res = svgPages(project, ref, o);
    if (o.all) return res.list;
    const idx = fin(o.sheetIndex) ? Math.max(0, Math.min(res.list.length - 1, o.sheetIndex)) : 0;
    return res.list[idx]?.svg || "";
  }
  function svgZipEntries(project, ref, o = {}) {
    const items = Array.isArray(o.sheets) ? o.sheets
      : (() => {
        const docs = Array.isArray(ref) ? ref.map(r => drawingOf(project, r)) : [drawingOf(project, ref)];
        const out = [];
        for (const doc of docs) for (const sh of svgPages(project, doc, o).list) out.push({doc, sh});
        return out;
      })();
    const multiDoc = o.multiDoc ?? (new Set(items.map(x => x.doc?.id).filter(Boolean)).size > 1);
    const defaultPrefix = safeStem(o.baseName || items[0]?.doc?.name, "Drawing");
    const used = new Set();
    return items.map((item, i) => {
      const sh = item.sh || item;
      const doc = item.doc;
      const prefix = multiDoc ? safeStem(doc?.name, "Drawing") : defaultPrefix;
      const slug = String(sh.name || "Sheet").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "") || ("Sheet-" + (i + 1));
      const stem = prefix + "-" + (i + 1) + "-" + slug;
      let entryName = stem + ".svg";
      let k = 2;
      while (used.has(entryName)) {
        entryName = stem + "-" + k + ".svg";
        k++;
      }
      used.add(entryName);
      return {name: entryName, data: sh.svg};
    });
  }

  // ------------------------------------------------------------------ sheets on the canvas, boxes and selection
  const GAP = 24, ORIGIN = -12.7;     // sheets side by side; sheet 1 sits where the editor draws its sheet
  function sheetOrigins(D) {
    let x = ORIGIN;
    return D.sheets.map(s => { const z = V().sheetSize(s), o = [x, ORIGIN, z.w, z.h]; x += z.w + GAP; return o; });
  }
  // The sheet under a world point, and the point in that sheet's millimetres.
  function locate(D, w) {
    const os = sheetOrigins(D);
    for (let i = 0; i < os.length; i++) { const [x, y, ww, hh] = os[i]; if (w[0] >= x - 4 && w[0] <= x + ww + 4 && w[1] >= y - 4 && w[1] <= y + hh + 4) return {i, sheet: D.sheets[i], p: [w[0] - x, w[1] - y]}; }
    return null;
  }
  function fitBox(doc) {
    if (!V()) return null;
    const os = sheetOrigins(normalize(drawingData(doc))), last = os.at(-1);
    return [ORIGIN, ORIGIN, last[0] + last[2], ORIGIN + Math.max(...os.map(o => o[3]))];
  }
  // The sheet box of any selectable object (views, dimensions, callouts, text, lines).
  function objectBox(ctx, kind, id) {
    const D = ctx.drawing;
    try {
      if (kind === "view") { const v = D.views.find(x => x.id === id); return v ? V().box(v, ctx) : null; }
      if (kind === "dimension") { const m = D.dimensions.find(x => x.id === id), r = m && V().measure(m, ctx); return r ? bboxOf([...r.lines.flat(), ...r.texts.map(t => t.at)]) : null; }
      if (kind === "callout") { const cl = D.callouts.find(x => x.id === id); return cl ? [cl.x - 3.4, cl.y - 3.4, cl.x + 3.4, cl.y + 3.4] : null; }
      if (kind === "text") { const t = D.texts.find(x => x.id === id); return t ? V().textBox(t) : null; }
      if (kind === "line") { const l = D.lines.find(x => x.id === id); return l ? bboxOf(l.points) : null; }
    } catch { return null; }
    return null;
  }
  const bboxOf = pts => pts.length ? [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))] : null;
  const sheetOfObject = (D, kind, id) => (kind === "view" ? D.views : kind === "dimension" ? D.dimensions : kind === "callout" ? D.callouts : kind === "text" ? D.texts : kind === "line" ? D.lines : []).find(x => x.id === id)?.sheet;
  const drawingLists={view:"views",dimension:"dimensions",callout:"callouts",text:"texts",line:"lines"};
  const listOf=(D,kind)=>D[drawingLists[kind]]||[];
  function selectionEntries(D, ids) {
    if (!ids.length) return [];
    const wanted = new Set(ids), byId = new Map();
    for (const kind of Object.keys(drawingLists)) for (const item of listOf(D,kind))
      if (wanted.has(item.id)) byId.set(item.id,{id:item.id,kind});
    return ids.map(id => byId.get(id)).filter(Boolean);
  }
  function retainSelection(doc, ids) {
    const selection = selectionEntries(drawingData(doc),ids).map(item => item.id), selected = new Set(selection);
    return {selection, missingSelection:ids.filter(id => !selected.has(id))};
  }

  const exported = Object.freeze({VERSION, VIEW_TYPES, VIEW_LABELS, TABLE_TYPES, WEIGHTS, STYLES, fin, r4, normalize, validate, create, populate, apply, summary, pages, build, exportPDF, svgPages, exportSVG, svgZipEntries, fileName,
    contextFor, paintPresentation, drawingOf, drawingData, referencesBoard, shownWith, boardsOf, boardOf, uniqueName, kindOf, detailScale, safeStem, fitBox, sheetOrigins, locate, objectBox, sheetOfObject,
    drawingLists, listOf, selectionEntries, retainSelection, parseAnchor, syncSheet, tile});
  WaffleKernelHost.provide("drawing", exported);
  WaffleKernelHost.when("model", W => W.registerValidator("drawing", {
    document(d, {invalid}) { if (d.kind === "drawing") try { validate(d.drawing); } catch { throw invalid(); } }
  }), "validator:drawing");
  return exported;
})();
