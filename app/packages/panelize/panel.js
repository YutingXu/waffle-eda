"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleBoardShape && typeof require === "function") require("../../kernel/geometry/board-shape-core.js");
if (!globalThis.WafflePanelGeometry && typeof require === "function") require("./panel-geometry.js");
if (!globalThis.WaffleBodyModels && typeof require === "function") require("../../kernel/model/body-models.js");
// Panelization (Tools › Panelize…): a panel document that places boards in an
// embedded array, in the manner of Altium's embedded board arrays and EasyEDA's
// panel editor. The panel stores references and parameters only; every view,
// check and output reads the referenced boards as they are now, so edits to a
// board flow into its panel.
//
// Panel document: {id, kind:"panel", name, grid, items:[], outline:[], notes:[], panel:{...}}
//   panel = {version:1, board:<pcb id>, rows, cols, spacing (mm between boards),
//     rotation (0|90|180|270, every instance), cells:{"r,c":{board?, rotation?, mirror?, skip?}},
//     separation:"mousebite"|"vscore",
//     rails:{top,bottom,left,right (booleans), width},
//     tabs:{width, perEdge, hole, pitch, offset},       mouse-bite tab routing
//     fiducials:{enabled, diameter, opening}, tooling:{enabled, diameter, inset},
//     text:{enabled, size, revision, date}, fabProfile?:<fab profile id for checks>,
//     Optional (added 2026-11-19; still panel version 1, a minor addition: older Waffle ignores them):
//     spacingY?        mm between rows when it differs from `spacing` (which is then the column gap)
//     alternate?       "rows"|"cols"|"both": every other row / column / checkerboard cell turns 180°
//     tabs.manual?     {"r,c:side": [fraction along the edge, ...]}: dragged tab centres (0..1 from the
//                      left/top end of that board edge); an edge listed here ignores tabs.perEdge
//     thieving?        {enabled, pattern:"dots"|"hatch", size, pitch, clearance}: copper on the rails
//     mill?            {radius}: routing-bit radius; inside corners of the routed profile are filleted
//     preset?          id of the preset the panel started from (PRESETS), informational
//     Optional (added 2026-12-01, still version 1):
//     cuts?            {"x:<n>"|"y:<n>"|"rail:<side>": "vscore"|"mousebite"}: the separation of one gap, between
//                      columns n and n+1, rows n and n+1, or the array and a rail; other gaps use `separation`.
//                      A V-score line crosses the whole panel, so a gap is a whole row or column gap. On a panel
//                      with both kinds a V-score gap is 0 wide and its boards are routed as one piece.
//   Keys this build does not know are kept as they are (a newer Waffle's fields round-trip).
// Rows count from the top of the panel, columns from the left (0-based in cells).
//
// Geometry is rectilinear: instances rotate by quarter turns, and tab routing
// separates each board along its bounding box. The routed profile is the
// boundary of rails ∪ boards ∪ tabs (panel-geometry.js).
//
// Outputs reuse the fabrication writers (fab-outputs.js): each board is
// analysed once and its plotted features are repeated through each instance's
// transform. Mouse bites and tooling holes are NPTH, fiducials are copper with a
// mask opening, rail text is top overlay, and V-score lines go to their own
// mechanical layer (the first free one from Mechanical 2, X2 file function Vcut,
// *.GM2), the convention JLCPCB and PCBWay accept for V-cut lines. Panel pick and place gives each instance's
// parts a suffix: R1 of instance 3 is R1_3.
//
// ALL FAB LIMITS USED BY THE PANEL CHECK ARE APPROXIMATE.
globalThis.WafflePanel = (() => {
  const VERSION = 1;
  const {trace, routed, fillet, routedProfile, placeTabs, railFeatures, pen, thief} = globalThis.WafflePanelGeometry;
  const A = () => globalThis.Waffle;
  const F = () => globalThis.WaffleFabOutputs;
  const APPROX = "Panel checks are approximate. Check the panel against the fab's current panelization rules before ordering.";
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const fin = v => typeof v === "number" && Number.isFinite(v);
  const fail = m => { throw Error(m); };
  const r4 = v => Math.round(v * 1e4) / 1e4 + 0;
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const clamp = (v, lo, hi, d) => v != null && fin(+v) ? Math.min(hi, Math.max(lo, +v)) : d;
  const quarter = v => ((Math.round((+v || 0) / 90) * 90) % 360 + 360) % 360;

  // Fallback panel limits when the fab profile has none (fab-profiles.js panelRules).
  const GENERIC = Object.freeze({vendor: "Generic", approximate: true, vScoreClearance: .5, vScoreMinPanel: [70, 70], maxPanel: [500, 500],
    routeGap: 1.6, minWeb: .3, biteHole: .6, bitePitch: .95, vScoreLineGap: 2, edgeClearance: .3, tabPartClearance: 1, vScorePartClearance: 1, sources: []});

  const DEFAULTS = Object.freeze({version: VERSION, rows: 2, cols: 2, spacing: 2, rotation: 0, separation: "mousebite",
    rails: Object.freeze({top: true, bottom: true, left: false, right: false, width: 5}),
    tabs: Object.freeze({width: 3, perEdge: 2, hole: .6, pitch: .95, offset: 0}),
    fiducials: Object.freeze({enabled: true, diameter: 1, opening: 2}),
    tooling: Object.freeze({enabled: true, diameter: 2, inset: 4}),
    text: Object.freeze({enabled: true, size: 1.2, revision: "", date: true})});
  const THIEVING = Object.freeze({enabled: false, pattern: "dots", size: 1, pitch: 2, clearance: 1});
  const ALTERNATE = ["none", "rows", "cols", "both"];
  const KNOWN = new Set(["version", "board", "rows", "cols", "spacing", "spacingY", "rotation", "alternate", "separation", "rails", "tabs", "fiducials", "tooling",
    "text", "cells", "fabProfile", "thieving", "mill", "preset", "cuts"]);
  const GAP_KEY = /^(?:(x|y):(0|[1-9]\d*)|rail:(top|bottom|left|right))$/;
  // The gaps of a panel ("x:n" between columns, "y:n" between rows, "rail:<side>" to each rail) and
  // the effective cut of one: cuts[key] ?? separation. Layout, checks and notes all derive from these.
  const gapKeysOf = P => [...Array.from({length: P.cols - 1}, (_, n) => "x:" + n), ...Array.from({length: P.rows - 1}, (_, n) => "y:" + n),
    ...(P.rails.width > 0 ? ["left", "right", "top", "bottom"].filter(s => P.rails[s]).map(s => "rail:" + s) : [])];
  const cutOf = (P, key) => (key != null && P.cuts?.[key]) || P.separation;
  // Every gap V-scored (a panel without gaps: its separation).
  const allScored = P => { const keys = gapKeysOf(P); return keys.length ? keys.every(k => cutOf(P, k) === "vscore") : P.separation === "vscore"; };

  // Presets: a fab-ready starting point in one click. Each sets the separation, frame and features;
  // rows and columns only where the name says so. What applying one keeps: applyPreset.
  const PRESETS = Object.freeze([
    {id: "jlc-vscore-2x2", name: "JLC 2×2 V-score", hint: "Four boards abutting, V-cut, 5 mm rails top and bottom with fiducials and tooling holes (JLCPCB).",
      params: {rows: 2, cols: 2, separation: "vscore", spacing: 0, rails: {top: true, bottom: true, left: false, right: false, width: 5},
        fiducials: {enabled: true, diameter: 1, opening: 2}, tooling: {enabled: true, diameter: 2, inset: 4}, text: {enabled: true, date: true}, mill: {radius: 0}}, vendor: "JLCPCB"},
    {id: "mousebite-5mm-rails", name: "Mouse-bite tabs, 5 mm rails", hint: "2 mm routed gaps, 3 mm tabs with 0.5 mm mouse bites, 5 mm rails top and bottom.",
      params: {separation: "mousebite", spacing: 2, rails: {top: true, bottom: true, left: false, right: false, width: 5},
        tabs: {width: 3, perEdge: 2, hole: .5, pitch: .8, offset: 0}, fiducials: {enabled: true, diameter: 1, opening: 2}, tooling: {enabled: true, diameter: 2, inset: 4},
        text: {enabled: true, date: true}, mill: {radius: 1}}},
    {id: "frame-mousebite", name: "Frame with mouse bites", hint: "A 5 mm frame on all four sides holds every board; best for odd shapes and heavy parts.",
      params: {separation: "mousebite", spacing: 2.4, rails: {top: true, bottom: true, left: true, right: true, width: 5},
        tabs: {width: 3, perEdge: 2, hole: .5, pitch: .8, offset: 0}, fiducials: {enabled: true, diameter: 1, opening: 2}, tooling: {enabled: true, diameter: 2, inset: 4},
        text: {enabled: true, date: true}, mill: {radius: 1}}},
    {id: "assembly-frame", name: "Assembly frame, copper thieving", hint: "Frame with fiducials, tooling holes and dotted copper on the rails for even plating.",
      params: {separation: "mousebite", spacing: 2.4, rails: {top: true, bottom: true, left: true, right: true, width: 7},
        tabs: {width: 3, perEdge: 2, hole: .5, pitch: .8, offset: 0}, fiducials: {enabled: true, diameter: 1, opening: 2}, tooling: {enabled: true, diameter: 2.5, inset: 4},
        text: {enabled: true, date: true}, thieving: {enabled: true, pattern: "dots", size: 1, pitch: 2, clearance: 1}, mill: {radius: 1}}},
    {id: "proto-pair", name: "Prototype pair, no rails", hint: "Two boards joined by mouse-bite tabs, no frame: the smallest order.",
      params: {rows: 1, cols: 2, separation: "mousebite", spacing: 2, rails: {top: false, bottom: false, left: false, right: false, width: 5},
        tabs: {width: 3, perEdge: 2, hole: .5, pitch: .8, offset: 0}, fiducials: {enabled: false}, tooling: {enabled: false}, text: {enabled: false}, mill: {radius: 1}}},
    {id: "flex-frame", name: "Flex frame, bridge tabs", hint: "For flexible boards: 1 mm tabs without holes, cut by laser, in a 5 mm frame with copper on all four sides. Use 3 mm spacing with steel stiffeners.",
      params: {separation: "mousebite", spacing: 2, rails: {top: true, bottom: true, left: true, right: true, width: 5},
        tabs: {width: 1, perEdge: 2, hole: 0, offset: 0}, fiducials: {enabled: true, diameter: 1, opening: 2}, tooling: {enabled: true, diameter: 2, inset: 4},
        text: {enabled: true, date: true}, thieving: {enabled: true, pattern: "hatch", size: 1, pitch: 2, clearance: 1}, mill: {radius: 0}}}
  ].map(p => Object.freeze(p)));

  // ------------------------------------------------------------------ data
  const SUB_KEYS = {rails: ["top", "bottom", "left", "right", "width"], tabs: ["width", "perEdge", "hole", "pitch", "offset", "manual"], fiducials: ["enabled", "diameter", "opening"],
    tooling: ["enabled", "diameter", "inset"], text: ["enabled", "size", "revision", "date"], thieving: ["enabled", "pattern", "size", "pitch", "clearance"], mill: ["radius"]};
  function normalize(raw) {
    const p = plain(raw) ? raw : {}, d = DEFAULTS, out = {version: VERSION};
    out.board = typeof p.board === "string" ? p.board : "";
    out.rows = Math.round(clamp(p.rows, 1, 30, d.rows));
    out.cols = Math.round(clamp(p.cols, 1, 30, d.cols));
    // A separation or alternation a newer Waffle wrote is kept as written (drawn as mouse-bites / not alternated).
    const other = v => typeof v === "string" && v.length <= 32 && /^[a-z][\w-]*$/.test(v);
    out.separation = p.separation === "vscore" ? "vscore" : p.separation !== "mousebite" && other(p.separation) ? p.separation : "mousebite";
    const cuts = {}, r = plain(p.rails) ? p.rails : {};
    for (const [k, v] of Object.entries(plain(p.cuts) ? p.cuts : {})) {
      const m = GAP_KEY.exec(k);
      if (m && !(m[1] && +m[2] >= (m[1] === "x" ? out.cols : out.rows) - 1) && (v === "vscore" || v === "mousebite" || other(v))) cuts[k] = v;
    }
    const rails = {top: r.top ?? d.rails.top, bottom: r.bottom ?? d.rails.bottom, left: r.left ?? d.rails.left, right: r.right ?? d.rails.right, width: r4(clamp(r.width, 0, 50, d.rails.width))};
    for (const k of ["top", "bottom", "left", "right"]) rails[k] = rails[k] === true;
    // Boards abut by default when every gap is V-scored.
    out.spacing = r4(clamp(p.spacing, 0, 50, allScored({...out, rails, cuts}) ? 0 : d.spacing));
    if (p.spacingY != null && fin(+p.spacingY)) { const y = r4(clamp(p.spacingY, 0, 50, out.spacing)); if (y !== out.spacing) out.spacingY = y; }
    out.rotation = quarter(p.rotation);
    if (Object.keys(cuts).length) out.cuts = cuts;
    if ((ALTERNATE.includes(p.alternate) || other(p.alternate)) && p.alternate !== "none") out.alternate = p.alternate;
    out.rails = rails;
    const t = plain(p.tabs) ? p.tabs : {};
    out.tabs = {width: r4(clamp(t.width, .3, 50, d.tabs.width)), perEdge: Math.round(clamp(t.perEdge, 0, 12, d.tabs.perEdge)),
      hole: r4(clamp(t.hole, 0, 3, d.tabs.hole)), pitch: r4(clamp(t.pitch, .1, 10, d.tabs.pitch)), offset: r4(clamp(t.offset, -2, 2, d.tabs.offset))};
    if (plain(t.manual)) {
      const manual = {};
      for (const [k, v] of Object.entries(t.manual)) {
        const m = /^(\d+),(\d+):(left|right|top|bottom)$/.exec(k);
        if (!m || !Array.isArray(v) || +m[1] >= out.rows || +m[2] >= out.cols) continue;
        manual[k] = [...new Set(v.filter(x => fin(+x)).map(x => r4(clamp(x, 0, 1, .5))))].sort((a, b) => a - b).slice(0, 12);
      }
      if (Object.keys(manual).length) out.tabs.manual = manual;
    }
    const f = plain(p.fiducials) ? p.fiducials : {};
    out.fiducials = {enabled: f.enabled ?? d.fiducials.enabled, diameter: r4(clamp(f.diameter, .2, 5, d.fiducials.diameter)), opening: r4(clamp(f.opening, .2, 10, d.fiducials.opening))};
    out.fiducials.enabled = out.fiducials.enabled === true;
    if (out.fiducials.opening < out.fiducials.diameter) out.fiducials.opening = out.fiducials.diameter;
    const g = plain(p.tooling) ? p.tooling : {};
    out.tooling = {enabled: (g.enabled ?? d.tooling.enabled) === true, diameter: r4(clamp(g.diameter, .5, 6.5, d.tooling.diameter)), inset: r4(clamp(g.inset, 1, 50, d.tooling.inset))};
    const x = plain(p.text) ? p.text : {};
    out.text = {enabled: (x.enabled ?? d.text.enabled) === true, size: r4(clamp(x.size, .5, 10, d.text.size)),
      revision: typeof x.revision === "string" ? x.revision.slice(0, 40) : "", date: (x.date ?? d.text.date) === true};
    out.cells = {};
    if (plain(p.cells)) for (const [k, v] of Object.entries(p.cells)) {
      const m = /^(\d+),(\d+)$/.exec(k);
      if (!m || !plain(v) || +m[1] >= out.rows || +m[2] >= out.cols) continue;
      const c = {};
      if (typeof v.board === "string" && v.board) c.board = v.board;
      if (v.rotation != null) c.rotation = quarter(v.rotation);
      if (v.skip === true) c.skip = true;
      if (v.mirror === true) c.mirror = true;
      if (Object.keys(c).length) out.cells[k] = c;
    }
    if (typeof p.fabProfile === "string" && p.fabProfile) out.fabProfile = p.fabProfile.slice(0, 80);
    if (plain(p.thieving)) {
      const h = p.thieving, D = THIEVING;
      out.thieving = {enabled: h.enabled === true, pattern: h.pattern === "hatch" ? "hatch" : "dots", size: r4(clamp(h.size, .2, 5, D.size)),
        pitch: r4(clamp(h.pitch, .5, 20, D.pitch)), clearance: r4(clamp(h.clearance, 0, 10, D.clearance))};
      if (out.thieving.pitch < out.thieving.size * 1.2) out.thieving.pitch = r4(out.thieving.size * 1.2);
      if (!out.thieving.enabled && JSON.stringify({...out.thieving, enabled: false}) === JSON.stringify({...D})) delete out.thieving;
    }
    if (plain(p.mill)) { const r = r4(clamp(p.mill.radius, 0, 5, 0)); if (r > 0) out.mill = {radius: r}; }
    // Fields a newer Waffle wrote inside the sub-objects stay too.
    for (const k of ["rails", "tabs", "fiducials", "tooling", "text", "thieving", "mill"]) if (plain(p[k])) {
      const extra = Object.entries(p[k]).filter(([f]) => !(SUB_KEYS[k] || []).includes(f) && f !== "__proto__");
      if (extra.length) out[k] = {...out[k] || {}, ...Object.fromEntries(extra)};
    }
    if (plain(p.cells)) for (const [k, v] of Object.entries(p.cells)) if (plain(v) && /^\d+,\d+$/.test(k)) {
      const extra = Object.entries(v).filter(([f]) => !["board", "rotation", "skip", "mirror"].includes(f) && f !== "__proto__");
      if (extra.length && out.cells[k] || extra.length && +k.split(",")[0] < out.rows && +k.split(",")[1] < out.cols) out.cells[k] = {...out.cells[k] || {}, ...Object.fromEntries(extra)};
    }
    if (typeof p.preset === "string" && PRESETS.some(x => x.id === p.preset)) out.preset = p.preset;
    // Forward compatibility: fields a newer Waffle wrote stay as they are.
    for (const [k, v] of Object.entries(p)) if (!KNOWN.has(k) && !(k in out)) out[k] = v;
    return out;
  }
  // The panel with a preset applied: keeps the board, the cells and any field the preset does not set, but not what was
  // set for the old arrangement alone (hand-placed tabs, a row gap of its own, alternation, the cuts of single gaps).
  // One for a board house checks against that house's profile for the panel's board.
  function applyPreset(raw, id, project) {
    const pr = PRESETS.find(x => x.id === id || x.name === id) || fail("Unknown panel preset " + id + ". Presets: " + PRESETS.map(x => x.id).join(", ") + ".");
    const cur = normalize(raw), q = pr.params, next = {...cur, ...q, preset: pr.id};
    for (const k of ["rails", "tabs", "fiducials", "tooling", "text", "thieving"]) if (q[k]) next[k] = {...(cur[k] || {}), ...q[k]};
    if (next.tabs) delete next.tabs.manual;
    if (!q.thieving && next.thieving) next.thieving = {...next.thieving, enabled: false};
    delete next.spacingY;
    for (const k of ["alternate", "cuts"]) if (!(k in q)) delete next[k];
    if (pr.vendor) next.fabProfile = globalThis.WaffleFabProfiles.ofHouse(firstBoard(project, next), pr.vendor, defsOf(project)).id;
    return normalize(next);
  }
  const defsOf = project => new Map((project.library || []).map(d => [d.id, d]));
  function firstBoard(project, P) { let first; visitCells(project, P, board => { first ||= board; }); return first; }
  // The preset a new panel of this board starts from.
  const startPreset = (board, defs) => globalThis.WaffleRigidFlex?.builtStack(board, defs)?.main?.flex ? "flex-frame" : "mousebite-5mm-rails";
  // Structural check used by model.js validate (minimal: the shape, never the board).
  // lenient: a file from a newer version (model.js): an unknown separation or alternation is kept.
  function validate(raw, lenient) {
    if (!plain(raw)) fail("A panel must be an object.");
    if (raw.version != null && raw.version !== VERSION) fail("Unsupported panel version.");
    if (typeof raw.board !== "string") fail("A panel must name its board.");
    for (const k of ["rows", "cols", "spacing", "rotation"]) if (raw[k] != null && !fin(raw[k])) fail("Panel " + k + " must be a number.");
    if (raw.separation != null && !["mousebite", "vscore"].includes(raw.separation) && !(lenient && typeof raw.separation === "string")) fail("Panel separation must be mousebite or vscore.");
    for (const k of ["rails", "tabs", "fiducials", "tooling", "text", "cells", "thieving", "mill"]) if (raw[k] != null && !plain(raw[k])) fail("Panel " + k + " must be an object.");
    if (raw.spacingY != null && !fin(raw.spacingY)) fail("Panel spacingY must be a number.");
    if (raw.alternate != null && !ALTERNATE.includes(raw.alternate) && !(lenient && typeof raw.alternate === "string")) fail("Panel alternate must be none, rows, cols or both.");
    if (raw.cuts != null && !plain(raw.cuts)) fail("Panel cuts must be an object.");
    for (const [k, v] of Object.entries(raw.cuts || {})) {
      const m = GAP_KEY.exec(k), n = m?.[1] && raw[m[1] === "x" ? "cols" : "rows"];
      if (!lenient && (!m || fin(n) && +m[2] >= n - 1)) fail("Panel cuts: " + k + " is not a gap of this array. Use x:<n> (between columns n and n+1), y:<n> (between rows n and n+1) or rail:<side>, counting from 0.");
      if (!["mousebite", "vscore"].includes(v) && !(lenient && typeof v === "string")) fail("Panel cuts must be mousebite or vscore.");
    }
    if (raw.tabs?.manual != null && !plain(raw.tabs.manual)) fail("Panel tabs.manual must be an object.");
    for (const k of ["rails", "tabs", "fiducials", "tooling", "text", "thieving", "mill"]) if (raw[k]) for (const v of Object.values(raw[k])) if (typeof v === "number" && !Number.isFinite(v)) fail("Panel " + k + " has an invalid number.");
    return raw;
  }
  // What a caller sends must land on the array: normalize drops the cells of a row that has gone, which is right for a
  // saved panel and a silent loss in a request. first: the number the caller counts cells from.
  function requireCells({rows, cols, cells, tabs}, first = 0) {
    for (const [what, set, form, from] of [["cells", cells, /^(\d+),(\d+)$/, first], ["tabs.manual", tabs?.manual, /^(\d+),(\d+):(?:left|right|top|bottom)$/, 0]]) for (const key of Object.keys(set || {})) {
      const m = form.exec(key);
      if (!m || +m[1] < from || +m[2] < from || +m[1] >= rows + from || +m[2] >= cols + from) fail("Panel " + what + ": " + key + " is not on this array of " + rows + " × " + cols + " (rows × columns). Use " + (what === "cells" ? "row,column" : "row,column:side") + ", counting from " + from + ".");
    }
  }
  const boardsOf = project => (project?.documents || []).filter(d => d.kind === "pcb");
  function selectBoard(project, ref) {
    const board = ref == null ? A().boardSelection(project, {}).board : A().findDocument(project, ref, "pcb");
    return board || fail(ref == null ? "The project has no board layout to panelize." : "The project has no board layout " + ref + ".");
  }
  function panelOf(project, ref) {
    if (plain(ref) && ref.kind === "panel") return ref;
    const d = ref == null ? project.documents.find(x => x.kind === "panel") : A().findDocument(project, ref, "panel");
    return d || fail(ref == null ? "The project has no panel. Use Tools › Panelize… or the panelize tool first." : "The project has no panel " + ref + ".");
  }
  // A new panel document (not added to the project).
  function create(project, options = {}) {
    const board = selectBoard(project, options.board);
    const used = new Set(project.documents.map(d => d.name.trim().toLowerCase()));
    let name = String(options.name || board.name + " panel").slice(0, 120), n = 2;
    const base = name;
    while (used.has(name.toLowerCase())) name = base + " " + n++;
    const id = A()?.id ? A().id() : "panel-" + Math.random().toString(36).slice(2, 10);
    const panel = normalize({...options, board: board.id});
    const own = !options.fabProfile && globalThis.WaffleFabProfiles?.ofBoard(board)?.id;
    if (own) panel.fabProfile = own;
    return {id, kind: "panel", name, grid: 1, items: [], outline: [], notes: [], panel};
  }

  // ------------------------------------------------------------------ boards
  // What a panel needs of a board, in board coordinates. rect: its outline is its box, or that box with its corners
  // rounded or cut a little (`corners`), which a V-score cut makes square. arcs: the exact arc behind each run of `poly`.
  function boardInfo(board, defs) {
    const outline = Array.isArray(board.outline) && board.outline.length >= 3 ? board.outline : null;
    const box = outline ? A().bounds(outline) : A().docBounds(board, defs) || [0, 0, 10, 10], [x0, y0, x1, y1] = box, w = x1 - x0, h = y1 - y0;
    const shape = globalThis.WaffleBoardShape?.fresh?.(board) || null;
    const poly = outline ? outline.filter((p, i, a) => !i || p[0] !== a[i - 1][0] || p[1] !== a[i - 1][1]) : [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const near = .01, n = poly.length, on = ([x, y]) => Math.min(x - x0, x1 - x, y - y0, y1 - y) <= near;
    const square = poly.every(on) && [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].every(c => poly.some(p => Math.hypot(p[0] - c[0], p[1] - c[1]) <= near));
    const area = WaffleBoardShape.polyArea(poly), dent = (p, i) => { // how far a vertex lies inside the line between its neighbours
      const a = poly[(i + n - 1) % n], b = poly[(i + 1) % n], d = Math.hypot(b[0] - a[0], b[1] - a[1]);
      return d > 0 ? Math.sign(area) * ((p[1] - a[1]) * (b[0] - a[0]) - (p[0] - a[0]) * (b[1] - a[1])) / d : 0;
    };
    const corners = !square && w * h - Math.abs(area) <= w * h * 1e-4 && poly.every((p, i) => dent(p, i) <= .001);
    return {board, box, w, h, rect: square || corners, corners, outline: !!outline, poly, shape, arcs: outlineArcs(shape, poly), center: [(x0 + x1) / 2, (y0 + y1) / 2]};
  }
  // The arcs of a stored board shape with the run of outline points each was flattened to: {from, n (lines), arc}.
  function outlineArcs(shape, poly) {
    const B = WaffleBoardShape, out = [], near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-3;
    let from = 0;
    for (const seg of shape?.contour || []) {
      const points = seg.kind === "arc" ? B.arcPoints(seg) : [seg.a, seg.b], n = points.length - 1;
      if (!points.every((p, k) => near(p, poly[(from + k) % poly.length]))) return [];
      if (seg.kind === "arc" && n > 1) out.push({from, n, arc: seg});
      from += n;
    }
    return from === poly.length ? out : [];
  }

  // ------------------------------------------------------------------ layout
  const SIDES = ["left", "right", "top", "bottom"];
  // Keep incomplete panels editable, but never export just the cells that resolved.
  function visitCells(project, P, visit) {
    const boards = new Map(), errors = [];
    const diagnostic = (code, message) => errors.push({code, message});
    for (let r = 0; r < P.rows; r++) for (let c = 0; c < P.cols; c++) {
      const o = P.cells[r + "," + c] || {};
      if (o.skip) continue;
      // Only explicit cell selectors allow legacy names. Keep their cache
      // entries separate from the primary ID, even for identical strings.
      const ref = o.board || null;
      if (!boards.has(ref)) {
        try {
          const board = ref ? selectBoard(project, ref) : project.documents.find(d => d.kind === "pcb" && d.id === P.board);
          if (!board) fail("The project has no board layout " + P.board + ".");
          boards.set(ref, board);
        } catch (e) {
          boards.set(ref, null);
          const where = o.board ? "Cell " + (r + 1) + "," + (c + 1) : "Panel board";
          diagnostic("board", where + ": " + e.message);
        }
      }
      const board = boards.get(ref);
      if (board) visit(board, r, c, o);
    }
    if (!boards.size) diagnostic("empty", "The panel has no boards.");
    return errors;
  }
  function requireSources(errors) {
    const problem = errors.find(e => e.code === "board" || e.code === "empty");
    if (problem) fail(problem.message);
  }
  function sourceBoards(project, ref, {allowIncomplete = false} = {}) {
    const doc = panelOf(project, ref), boards = new Set();
    const errors = visitCells(project, normalize(doc.panel), board => boards.add(board));
    if (!allowIncomplete) requireSources(errors);
    return [...boards];
  }
  // Every position of the panel: instances with their transforms, rails, tabs, holes,
  // fiducials, V-score lines, rail text and the routed profile. Model coordinates (mm, Y down),
  // panel frame from (0, 0) to (W, H).
  function layout(project, doc, defs, options = {}) {
    const P = normalize(doc.panel), warnings = [];
    defs ||= defsOf(project);
    const vs = allScored(P), gx = P.spacing, gy = P.spacingY ?? P.spacing, g = Math.min(gx, gy);
    const rgx = vs ? 0 : Math.max(gx, 0), rgy = vs ? 0 : Math.max(gy, 0), rg = Math.min(rgx, rgy);
    const turn180 = (r, c) => (P.alternate === "rows" && r % 2 === 1) || (P.alternate === "cols" && c % 2 === 1) || (P.alternate === "both" && (r + c) % 2 === 1) ? 180 : 0;
    const cells = [], infos = new Map();
    const errors = visitCells(project, P, (board, r, c, o) => {
      if (!infos.has(board)) infos.set(board, boardInfo(board, defs));
      const b = infos.get(board);
      const rot = o.rotation ?? (P.rotation + turn180(r, c)) % 360, turn = rot % 180 !== 0;
      cells.push({r, c, b, rot, mirror:o.mirror === true, w: turn ? b.h : b.w, h: turn ? b.w : b.h});
    });
    const colW = Array(P.cols).fill(0), rowH = Array(P.rows).fill(0);
    for (const x of cells) { colW[x.c] = Math.max(colW[x.c], x.w); rowH[x.r] = Math.max(rowH[x.r], x.h); }
    const R = P.rails, rw = R.width > 0 ? R.width : 0;
    const has = s => R[s] && rw > 0;
    // The effective cut of each gap (cutOf). The gap a board side faces: "x:n", "y:n", "rail:<side>" or null (the panel
    // edge, scored only when every gap is). vs: every gap scored.
    const scored = key => cutOf(P, key) === "vscore";
    const gapKeys = gapKeysOf(P);
    const kinds = gapKeys.length ? gapKeys.map(scored) : [vs], anyV = kinds.includes(true), anyRouted = kinds.includes(false), mixed = anyV && anyRouted;
    const face = (i, side) => side === "left" ? (i.col > 0 ? "x:" + (i.col - 1) : has("left") ? "rail:left" : null) : side === "right" ? (i.col < P.cols - 1 ? "x:" + i.col : has("right") ? "rail:right" : null)
      : side === "top" ? (i.row > 0 ? "y:" + (i.row - 1) : has("top") ? "rail:top" : null) : i.row < P.rows - 1 ? "y:" + i.row : has("bottom") ? "rail:bottom" : null;
    const vEdge = (i, side, key = face(i, side)) => key == null ? vs : scored(key);
    // A V-score gap is 0 wide beside routed gaps; a panel scored throughout keeps its spacing (two lines per gap).
    const width = key => key[0] === "r" ? (scored(key) ? 0 : Math.max(key === "rail:left" || key === "rail:right" ? gx : gy, 0)) : mixed && scored(key) ? 0 : key[0] === "x" ? gx : gy;
    const ox = has("left") ? rw + width("rail:left") : 0, oy = has("top") ? rw + width("rail:top") : 0;
    const colX = [], rowY = [];
    let acc = ox; for (let c = 0; c < P.cols; c++) { colX[c] = acc; acc += colW[c] + (c < P.cols - 1 ? width("x:" + c) : 0); }
    const boardsRight = acc;
    acc = oy; for (let r = 0; r < P.rows; r++) { rowY[r] = acc; acc += rowH[r] + (r < P.rows - 1 ? width("y:" + r) : 0); }
    const boardsBottom = acc;
    const W = r6(boardsRight + (has("right") ? width("rail:right") + rw : 0)), H = r6(boardsBottom + (has("bottom") ? width("rail:bottom") + rw : 0));
    const instances = cells.map((x, k) => {
      const box = [colX[x.c], rowY[x.r], colX[x.c] + x.w, rowY[x.r] + x.h].map(r6);
      const center = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2], bc = x.b.center, rot = x.rot;
      const mirror = x.mirror;
      const inner = mirror ? Math.max(0, globalThis.WaffleStackup.copperLayers(x.b.board, defs).length - 2) : 0;
      const transform = A().boardTransform(bc, center, rot, mirror, inner), at = transform.at;
      return {index:k+1, row:x.r, col:x.c, instancePath:[x.r+","+x.c], board:x.b.board, info:x.b, rotation:rot, mirror, box, T:at, transform, poly:x.b.poly.map(at)};
    });
    // The places without a board, big enough to pick when a whole row or column is empty.
    const filled = new Set(instances.map(i => i.instancePath[0])), empty = [];
    for (let r = 0; r < P.rows; r++) for (let c = 0; c < P.cols; c++) if (!filled.has(r + "," + c)) {
      const x = Math.max(0, 4 - colW[c]) / 2, y = Math.max(0, 4 - rowH[r]) / 2;
      empty.push({row: r, col: c, empty: true, box: [colX[c] - x, rowY[r] - y, colX[c] + colW[c] + x, rowY[r] + rowH[r] + y].map(r6)});
    }
    const blocking = (code, message) => errors.push(Waffle.units.record({code, message}, "message"));
    // Boards beside a V-score gap, with the gaps.
    const scoredBy = new Map();
    for (const i of instances) for (const side of SIDES) if (vEdge(i, side)) { if (!scoredBy.has(i.info)) scoredBy.set(i.info, new Set()); scoredBy.get(i.info).add(face(i, side)); }
    for (const b of new Set(instances.map(i => i.info))) {
      if (!b.outline) warnings.push(b.board.name + " has no board outline; its extents were used.");
      else if (!b.rect && scoredBy.has(b)) blocking("vscore-shape", b.board.name + " is not rectangular; V-score cuts straight lines through the whole panel and cannot follow its outline" +
        (mixed ? " (it borders the V-score " + [...scoredBy.get(b)].map(gapName).join(", ") + ")" : "") + ". Use tab routing.");
      else if (b.corners && scoredBy.has(b)) warnings.push(b.board.name + " has rounded or cut corners. V-score cuts straight through, so its corners come out square. Use tab routing to keep them.");
    }
    const usedCols = new Set(instances.map(i => i.col)), usedRows = new Set(instances.map(i => i.row));
    const routedSplit = (used, axis) => [...used].some(c => [...used].some(d => d > c && Array.from({length: d - c}, (_, k) => axis + ":" + (c + k)).some(key => !scored(key))));
    const railShut = instances.length > 0 && gapKeys.some(k => k[0] === "r" && !scored(k) && width(k) <= 0);
    if (anyRouted && ((gx <= 0 && routedSplit(usedCols, "x")) || (gy <= 0 && routedSplit(usedRows, "y")) || railShut))
      blocking("route-gap-zero", ["Tab routing needs space between the boards" + (railShut ? " and the rails" : "") + " for the router; set a spacing (", 1.6, " or more) or use V-score."]);
    const rails = [];
    if (has("top")) rails.push({side: "top", rect: [0, 0, W, rw]});
    if (has("bottom")) rails.push({side: "bottom", rect: [0, r6(H - rw), W, H]});
    if (has("left")) rails.push({side: "left", rect: [0, 0, rw, H]});
    if (has("right")) rails.push({side: "right", rect: [r6(W - rw), 0, W, H]});

    // Tabs and mouse bites (tab routing only).
    const held = placeTabs(P, instances, rails, {gap: [gx, gy], railGap: (side, horiz) => has(side) ? width("rail:" + side) : horiz ? rgy : rgx, routed: (i, side) => !vEdge(i, side)});
    const {tabs, bites, skipped} = held;
    // V-score lines across the whole panel at every board edge inside it that faces a V-score gap.
    const vlines = [], EDGES = [["left", "x", 0], ["right", "x", 2], ["top", "y", 1], ["bottom", "y", 3]];
    if (anyV) {
      const xs = new Set(), ys = new Set();
      for (const i of instances) for (const [side, axis, k] of EDGES) if (vEdge(i, side)) (axis === "x" ? xs : ys).add(i.box[k]);
      // A line is cut across the whole panel, so it must not cross any board.
      const clear = (k, v) => instances.every(i => !(i.box[k] < v - 1e-6 && i.box[k + 2] > v + 1e-6));
      for (const x of [...xs].sort((a, b) => a - b)) if (x > 1e-6 && x < W - 1e-6 && clear(0, x)) vlines.push({axis: "x", at: x, a: [x, 0], b: [x, H]});
      for (const y of [...ys].sort((a, b) => a - b)) if (y > 1e-6 && y < H - 1e-6 && clear(1, y)) vlines.push({axis: "y", at: y, a: [0, y], b: [W, y]});
      const cut = new Set(vlines.map(l => l.axis + r6(l.at)));
      for (const i of instances) for (const [axis, v, lim] of EDGES.filter(([side]) => vEdge(i, side)).map(([, axis, k]) => [axis, i.box[k], axis === "x" ? W : H]))
        if (v > 1e-6 && v < lim - 1e-6 && !cut.has(axis + r6(v))) {
          blocking("vscore-misaligned", "Board " + i.index + " (" + i.board.name + ") has an edge that no V-score line can reach without cutting another board. Give every board in a row the same height and every board in a column the same width, or use tab routing.");
          break;
        }
    }
    // Fiducials, tooling holes and text on the rails.
    const {fiducials, tooling, texts, ...onRails} = railFeatures(P, instances.length ? rails : [], W, H, railText(P, instances, doc, options.date));
    for (const message of onRails.errors) blocking("rail-features", message);
    warnings.push(...held.warnings, ...onRails.warnings);
    const thieving = thief(P, rails, fiducials, tooling, texts, vlines);
    // Routed profile. Boards beside a V-score gap abut and route as one piece (their boxes join the rectangles).
    const joined = new Set(mixed ? instances.filter(i => SIDES.some(side => vEdge(i, side))) : []), alone = instances.filter(i => !joined.has(i));
    const arcs = alone.flatMap(i => i.info.arcs.map(({from, n, arc}) => ({points: Array.from({length: n + 1}, (_, k) => i.poly[(from + k) % i.poly.length]),
      arc: WaffleBoardShape.placeContour([arc], i.T, i.rotation, i.mirror)[0]})));
    const traced = !anyRouted ? {...trace([[0, 0, W, H]]), segs: null} :
      routedProfile([...rails.map(r => r.rect), ...tabs.map(t => t.rect), ...instances.filter(i => joined.has(i)).map(i => i.box)], alone.map(i => i.poly), arcs, P.mill?.radius || 0);
    if (traced.open) blocking("outline", "The routed outline of the panel does not close, so parts of a board could be routed away. Move the tabs or change the spacing.");
    if (traced.outer.length > 1) blocking("pieces", "The panel falls apart into " + traced.outer.length + " pieces: add rails or tabs so every board is held.");
    const cutouts = [], cutoutRegions = {};
    for (const i of instances) {
      const place = c => WaffleBoardShape.placeContour(c, i.T, i.rotation, i.mirror), own = {cutouts: (i.info.shape?.cutouts || []).map(place)};
      if (i.info.shape) WaffleBoardShape.mapCutoutRegions(i.info.shape, own, place);
      for (const [n, region] of Object.entries(own.cutoutRegions || {})) cutoutRegions[cutouts.length + +n] = region;
      cutouts.push(...own.cutouts);
    }
    return {params: P, W, H, instances, empty, rails, tabs, bites, fiducials, tooling, texts, vlines, skipped, warnings, errors, thieving, vcut: vlines.length ? vcutLayer(instances, defs) : null,
      profile: {outer: traced.outer, holes: traced.holes, cutouts, cutoutRegions, segs: traced.segs}, vscore: vs, spacing: g, spacingX: gx, spacingY: gy, railGap: rg, colX, rowY, colW, rowH,
      gaps: gapKeys.map(key => ({key, cut: scored(key) ? "vscore" : "mousebite", width: width(key)})), scored: anyV, routed: anyRouted, mixed,
      edgeCut: (i, side) => vEdge(i, side) ? "vscore" : "mousebite"};
  }
  // The words on the first rail: the boards, the revision and the date.
  function railText(P, instances, doc, given) {
    const names = [...new Set(instances.map(i => i.board.name))], chosen = given == null ? null : new Date(given), date = chosen && Number.isFinite(+chosen) ? chosen : null;
    const now = new Date(), two = v => String(v).padStart(2, "0");
    const iso = date ? date.toISOString().slice(0, 10) : now.getFullYear() + "-" + two(now.getMonth() + 1) + "-" + two(now.getDate());
    return [names.join(" + ") || doc.name, P.text.revision ? "Rev " + P.text.revision : "", P.text.date ? iso : ""].filter(Boolean).join("  ");
  }
  // The layer of the V-score lines, for the outputs, the notes and the canvas: the first mechanical layer from
  // Mechanical 2 that no board draws on, so the lines never share a file with board artwork.
  function vcutLayer(instances, defs) {
    const used = new Set(), seen = new Set();
    for (const {board, mirror, transform} of instances) {
      if (seen.has(board.id + "|" + mirror)) continue;
      seen.add(board.id + "|" + mirror);
      const add = layer => { if (layer?.startsWith("Mechanical ")) used.add(transform.layer(layer)); }, footprints = new Set();
      for (const item of board.items) {
        add(item.layer);
        for (const label of item.boardLabels || []) add(label.layer);
        const fp = item.kind === "part" && A().placedFootprint(defs, item, board);
        if (fp && !footprints.has(fp)) { footprints.add(fp); for (const shape of fp.shapes || []) add(shape.layer); }
      }
    }
    let n = 2; while (used.has("Mechanical " + n)) n++;
    return vcutNumbered(n);
  }
  const vcutNumbered = n => ({...VCUT, ext: "GM" + n, title: "Mechanical " + n + " (V-Cut)", layer: "Mechanical " + n});
  // One board without rails has no line to cut (G.vcut null).
  const scoredText = G => "V-score (" + (G.vcut ? "lines on " + G.vcut.layer + " / " + G.vcut.ext : "no lines") + ")";
  // How each side of a board's outline box (board coordinates: top is min Y) is separated in a panel,
  // over every instance of the board: {top, right, bottom, left} → ["vscore"] | ["mousebite"] | both.
  function boardEdges(project, ref, boardId) {
    const G = layout(project, panelOf(project, ref)), out = {top: new Set(), right: new Set(), bottom: new Set(), left: new Set()};
    for (const i of G.instances) if (i.board.id === boardId) {
      const b = i.info.box, mid = {top: [(b[0] + b[2]) / 2, b[1]], right: [b[2], (b[1] + b[3]) / 2], bottom: [(b[0] + b[2]) / 2, b[3]], left: [b[0], (b[1] + b[3]) / 2]};
      for (const [side, m] of Object.entries(mid)) {
        const q = i.T(m), d = {left: Math.abs(q[0] - i.box[0]), right: Math.abs(q[0] - i.box[2]), top: Math.abs(q[1] - i.box[1]), bottom: Math.abs(q[1] - i.box[3])};
        out[side].add(G.edgeCut(i, SIDES.reduce((x, y) => d[y] < d[x] ? y : x)));
      }
    }
    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v]]));
  }
  // "x:0" -> "gap between columns 1 and 2" (1-based, as the dialog and the notes count).
  const gapName = key => { const m = GAP_KEY.exec(key); return !m ? key : m[3] ? "gap to the " + m[3] + " rail" : "gap between " + (m[1] === "x" ? "columns " : "rows ") + (+m[2] + 1) + " and " + (+m[2] + 2); };
  const gapList = (G, cut) => G.gaps.filter(g => g.cut === cut).map(g => gapName(g.key).replace(/^gap /, "")).join(", ");
  const segsOf = loop => loop.map((p, i) => ({kind: "line", a: p, b: loop[(i + 1) % loop.length]}));
  function shapeOf(G) {
    const outer = G.profile.outer[0];
    if (!outer) return null;
    const {segs, holes, cutouts, cutoutRegions} = G.profile, slots = segs?.holes || holes.map(segsOf);
    const regions = Object.entries(cutoutRegions).map(([n, region]) => [slots.length + +n, region]);  // the routed slots come first
    return {version: 1, contour: segs?.outer[0] || segsOf(outer), cutouts: [...slots, ...cutouts], ...(regions.length && {cutoutRegions: Object.fromEntries(regions)}),
      source: "panel", sig: globalThis.WaffleBoardShape?.signature?.(outer)};
  }
  function textStrokes(G) {
    const out = [];
    for (const t of G.texts) for (const s of WafflePCBText.strokeText(t.value, t.at, t.angle, t.size).strokes) out.push(s);
    return out;
  }

  // ------------------------------------------------------------------ fabrication model
  function placedRuns(arcs, at) {
    if (!arcs) return arcs;
    const placed = arcs.slice();
    for (let i = 3; i + 1 < placed.length; i += 5) {
      const p = at([placed[i], placed[i + 1]]);
      placed[i] = p[0]; placed[i + 1] = p[1];
    }
    return placed;
  }
  function xf(f, {at:T, turn, mirror, angle, layer}) {
    const g = {...f};
    if (f.at) g.at = T(f.at);
    if (f.c) g.c = T(f.c);
    if (f.arc) g.arc = A().transformArc(f.arc, T, turn, mirror);
    if (f.points) g.points = f.points.map(T);
    if (f.holes) g.holes = f.holes.map(h => h.map(T));
    if (f.bridged) g.bridged = f.bridged.map(T);
    if (f.contour) g.contour = WaffleBoardShape.placeContour(f.contour,T,turn,mirror);
    if (f.holeContours) g.holeContours = f.holeContours.map(c => WaffleBoardShape.placeContour(c,T,turn,mirror));
    if (f.rings) g.rings = f.rings.map(r => { const o = new Float64Array(r.length); for (let i = 0; i + 1 < r.length; i += 2) { const q = T([r[i], r[i + 1]]); o[i] = q[0]; o[i + 1] = q[1]; } return o; });
    if (f.pad) g.pad = {...f.pad, angle: angle(f.pad.angle),
      ...(mirror && f.pad.poly && {poly:f.pad.poly.map(([x,y]) => [-x,y])})};
    if (f.arcs) g.arcs = placedRuns(f.arcs, T);
    if (f.layer) g.layer = layer(f.layer);
    return g;
  }
  // How the outputs tell the parts of a panel's boards apart: R1 of board 2 is R1_2.
  const refSuffix = index => "_" + index;
  const VCUT = Object.freeze({key: "vcut", ext: "GM2", title: "Mechanical 2 (V-Cut)", group: "Mechanical", fileFunction: "Vcut", polarity: "Positive"});
  // What a mirrored copy of a board made with these copper layers (rigid-flex.js builtStack) lacks in a panel, or "".
  const mirrorProblem = (board, stack, {layer}) => stack.some(l => !stack.includes(layer(l))) ? board.name + " has copper on one side only, so a mirrored copy has it on a layer the panel does not have." : "";
  // How the build-up of `other` differs from that of `base`, "" when one panel can carry both. A board
  // without a stored layer stack says nothing about its materials, so only its thickness counts.
  // Mirrored boards have their stack the other way up.
  function stackDifference(base, other) {
    const S = WaffleStackup, stackOf = x => WaffleRigidFlex.builtStack(x.board, x.defs);
    const rows = x => { const list = stackOf(x).layers.filter(l => l.thickness > 0 && l.type !== "Surface Finish"); return x.mirror ? list.reverse() : list; };
    const a = rows(base), b = rows(other), total = list => list.reduce((s, l) => s + l.thickness, 0), text = l => l ? [l.name + " " + (l.material ? l.material + " " : ""), l.thickness] : "nothing";
    if (Math.abs(total(a) - total(b)) > 5e-4) return [total(a), " against ", total(b), " thick"];
    if (!S.stored(base.board) || !S.stored(other.board)) return "";
    const same = (p, q) => p && q && p.type === q.type && String(p.material || "").trim().toLowerCase() === String(q.material || "").trim().toLowerCase() && Math.abs(p.thickness - q.thickness) <= 5e-4;
    for (let i = 0; i < Math.max(a.length, b.length); i++) if (!same(a[i], b[i])) return [text(a[i]), " against ", text(b[i])];
    return "";
  }
  // The instance whose build-up is that of the panel: the first that lies as its board is drawn, and only without one the
  // first, whose stack is then turned over. ODB++ repeats the boards that lie so, on the same stack.
  const leadOf = (G, board) => { const list = board ? G.instances.filter(i => i.board === board) : G.instances; return list.find(i => !i.mirror) || list[0]; };
  const lying = (inst, stack) => stack && inst.mirror ? WaffleStackup.turnedOver(stack, inst.transform.layer) : stack;
  const stackupOf = G => { const lead = leadOf(G); return lead && (lead.mirror && WaffleStackup.stored(lead.board) ? lying(lead, WaffleStackup.stored(lead.board)) : lead.board.stackup); };
  // Per-board fab models, the board-level reasons a panel cannot be built (rigid-flex, mixed copper
  // stacks) and what a panel can carry but the fab must know. Geometry reasons are in layout().errors.
  function boardProblems(project, G, options = {}) {
    const Fo = F(), models = new Map(), problems = [], warnings = [];
    const modelOf = b => { if (!models.has(b.id)) models.set(b.id, Fo.analyse(project, b.id, {variant:options.variant, provenance:options.provenance})); return models.get(b.id); };
    if (!G.instances.length) return {modelOf, problems, warnings};
    const lead = leadOf(G), base = modelOf(lead.board);
    for (const b of [...new Set(G.instances.map(i => i.board))]) {
      const m = modelOf(b);
      if (m.flex?.resolved.mixed) problems.push({code: "rigid-flex", message: b.name + " is rigid-flex: its layer stack differs from region to region, which a panel does not carry. Panelize boards with one layer stack only, or let the fab panelize."});
      const flex = d => !!modelOf(d).physicalStack?.main?.flex;
      if (flex(b) !== flex(lead.board)) problems.push({code: "flex-mismatch", message: (flex(b) ? b.name + " is a flexible board and " + lead.board.name + " is rigid" : b.name + " is rigid and " + lead.board.name + " is a flexible board") + ": they are made from different materials. Give each its own panel."});
      if (m.stack.join("|") !== base.stack.join("|")) problems.push({code: "stack-mismatch", message: b.name + " (" + m.stack.length + " copper layers) cannot share a panel with " + lead.board.name + " (" + base.stack.length + "): every board in a panel needs the same copper stack."});
      const turned = G.instances.find(i => i.board === b && i.mirror);
      const lost = turned && mirrorProblem(b, m.stack, turned.transform);
      if (lost) problems.push({code: "mirror-stack", message: lost + " Turn off “Flipped” for this board."});
    }
    // Polyimide cannot be scored, and the holes of a mouse bite start a tear.
    if (base.physicalStack?.main?.flex) {
      if (G.vlines.length) warnings.push({code: "flex-vscore", message: "The boards are flexible and cannot be V-scored. Use tabs without holes instead (preset Flex frame, bridge tabs)."});
      if (G.bites.length) warnings.push({code: "flex-bites", message: "The boards are flexible and mouse bites can start a tear. Set the hole diameter of the tabs to 0 (preset Flex frame, bridge tabs)."});
    }
    // Boards of different build-up may share a panel, as in Altium Designer, which warns.
    const from = {board:lead.board, defs:base.defs, mirror:lead.mirror}, seen = new Set();
    if (!problems.length) for (const i of [lead, ...G.instances]) {
      const key = i.board.id + "|" + !!i.mirror;
      if (seen.has(key)) continue;
      seen.add(key);
      const difference = seen.size > 1 && stackDifference(from, {board:i.board, defs:modelOf(i.board).defs, mirror:i.mirror});
      const label = x => x.board.name + (x.mirror ? " (flipped)" : "");
      if (difference) warnings.push(Waffle.units.record({code: "stack-difference", message: [label(from) + " and " + label(i) + " have different layer stacks: ", difference, ". A panel is made with one build-up."]}, "message"));
    }
    return {modelOf, problems, warnings};
  }
  // Both panel representations need the layout and the source boards in their own coordinates.
  function prepare(project, ref, options = {}) {
    if (!F()) fail("Fabrication outputs are not loaded.");
    const doc = panelOf(project, ref), defs = defsOf(project);
    const G = layout(project, doc, defs, options);
    requireSources(G.errors);
    const {modelOf, problems, warnings} = boardProblems(project, G, options);
    const blockers = [...G.errors, ...problems];
    if (blockers.length) fail("The panel cannot be fabricated: " + blockers.map(e => e.message).join(" "));
    return {doc, layout: G, modelOf, warnings};
  }
  // The side of an instance's own board that faces `side` of the panel.
  const inSide = (inst, side) => inst.mirror ? side === "Top" ? "Bottom" : "Top" : side;
  // The fabrication notes of the flex boards: one block for each board and way up, headed with the
  // designator suffixes of its instances.
  function flexNotes(project, G, modelOf, drawing) {
    const groups = new Map();
    for (const i of G.instances) { const key = i.board.id + "|" + !!i.mirror; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(i); }
    return [...groups.values()].flatMap((list, n) => {
      const [{board, mirror}] = list, m = modelOf(board);
      return m.flex?.notes.length ? [...(n ? [""] : []), ...WaffleRigidFlex.fabNotes(m.doc, m.defs, m.flex.resolved, project, {drawing, mirror, board: board.name + " (" + list.map(i => "_" + i.index).join(", ") + ")"})] : [];
    });
  }
  // What the outputs say of the copper of every instance (fab-outputs.js copperFor), combined; placed: its regions.
  function joinedCopper(all, placed) {
    const cs = all.filter(Boolean), imp = cs.filter(c => c.imported), warning = [...new Set(cs.map(c => c.warning).filter(Boolean))].join(" ");
    return cs.length ? {state: ["pending", "filled"].find(s => cs.some(c => c.state === s)) || (placed ? "current" : "none"), regions: [], pending: [...new Set(cs.flatMap(c => c.pending))],
      filled: [...new Set(cs.flatMap(c => c.filled))], imported: imp.length ? {count: imp.reduce((n, c) => n + c.imported.count, 0), fresh: imp.every(c => c.imported.fresh)} : null, ...(warning && {warning})} : null;
  }
  // A model WaffleFabOutputs.plan/generate/gerber/drill/pickPlace accept, for the whole panel.
  function analyse(project, ref, options = {}, prepared) {
    const {doc, layout: G, modelOf, warnings = []} = prepared || prepare(project, ref, options), Fo = F();
    const lead = leadOf(G), base = modelOf(lead.board), physicalStack = lying(lead, base.physicalStack), models = [...new Set(G.instances.map(inst => modelOf(inst.board)))], notes = new Map(), note = (m, n = 1) => notes.set(m, (notes.get(m) || 0) + n);
    if (options.omitUnconnectedMidLayerPads === true)
      note("Panel output retains inner-layer lands. Apply isolated-land omission to an individual board.");
    // Every layer any board plots (a mechanical layer may exist on one board only).
    const layers = new Map(), optInMechanical = new Set();
    for (const m of models) {
      for (const key of m.layers.keys()) {
        if (!layers.has(key)) {
          layers.set(key, []);
          if (m.optInMechanical?.has(key)) optInMechanical.add(key);
        } else if (!m.optInMechanical?.has(key)) {
          // Any constituent board that plots this layer by default enables it for the panel.
          optInMechanical.delete(key);
        }
      }
    }
    // Coverlay, stiffener and bend drawing layers of flex boards. A mirrored board has them on the other side.
    const flexLayers = new Map(), drawing = models.some(m => m.flex) ? Fo.regionDrawingNumber(layers, optInMechanical) : 15;
    for (const inst of G.instances) for (const L of modelOf(inst.board).flex?.layers || []) {
      const key = inst.transform.layer(L.key);
      if (!flexLayers.has(key)) flexLayers.set(key, WaffleRigidFlex.filmLayer(key, drawing));
      if (!layers.has(key)) layers.set(key, []);
    }
    const flex = flexLayers.size ? {layers: [...flexLayers.values()], notes: flexNotes(project, G, modelOf, drawing), coverOpenings: {}, exposed: {Top: [], Bottom: []}} : null;
    // A side has a solder mask film when any board has a solder mask there.
    if (flex) for (const side of ["Top", "Bottom"]) if (G.instances.every(i => modelOf(i.board).flex?.coverOpenings[inSide(i, side)])) flex.coverOpenings[side] = [];
    // A panel repeats the nets and designators of its boards, which are apart on it: each instance has its own
    // (B2_GND, R1_2). boardNets: the name of each on its board, by which the board's rules know it.
    const drills = [], parts = [], dnp = new Set(), boardNets = new Map();
    const partDefs = G.instances.some(i => i.mirror) ? new Map(base.defs) : base.defs;
    const ownNames = inst => {
      const nets = new Map(), ref = ref => ref + refSuffix(inst.index), net = net => {
        let own = nets.get(net);
        if (own === undefined) { nets.set(net, own = net && "B" + inst.index + "_" + net); if (net) boardNets.set(own, net); }
        return own;
      };
      // A placed copy of a feature or drill gets its names.
      return {ref, net, name(f) { if (f.net) f.net = net(f.net); if (f.ref) f.ref = ref(f.ref); f.instance = inst.index; return f; }};
    };
    let pourRegions = 0;
    for (const inst of G.instances) {
      if (options.odbRepeat && !inst.mirror) continue;
      const m = modelOf(inst.board), own = ownNames(inst);
      for (const [msg, n] of m.notes) if (!notes.has(msg)) notes.set(msg, n);
      for (const [key, list] of m.layers) {
        const target = layers.get(inst.transform.layer(key));
        if (!target) continue;
        for (const f of list) {
          if (f.text) continue; // labels and notes are written for the panel below
          const placed = own.name(xf(f, inst.transform));
          if (inst.mirror && Array.isArray(f.span)) {
            placed.span = [m.stack.length - 1 - f.span[1], m.stack.length - 1 - f.span[0]];
          }
          target.push(placed);
        }
      }
      if (flex) for (const list of ["coverOpenings", "exposed"]) for (const [side, open] of Object.entries(flex[list]))
        for (const f of m.flex?.[list][inSide(inst, side)] || []) open.push({...xf(f, inst.transform), instance: inst.index});
      for (const h of m.drills) drills.push(own.name({...h, at: inst.T(h.at),
        ...(inst.mirror && {span: [m.stack.length - 1 - h.span[1], m.stack.length - 1 - h.span[0]],
          ...(h.stated && {stated: [m.stack.length - 1 - h.stated[1], m.stack.length - 1 - h.stated[0]]}),
          ...(Array.isArray(h.viaSpan) ? {viaSpan: [m.stack.length - 1 - h.viaSpan[1], m.stack.length - 1 - h.viaSpan[0]]} : {}),
          ...(h.backdrill && {backdrill: h.backdrill === "top" ? "bottom" : "top", stop: inst.transform.layer(h.stop)})}),
        ...(h.endpoints ? {endpoints: h.endpoints.map(inst.T)} : {})}));
      for (const p of m.parts) {
        const at = inst.T([p.item.x, p.item.y]);
        const item = {...p.item, x: at[0], y: at[1], angle: inst.transform.angle(p.item.angle), ref: own.ref(p.item.ref || "?")};
        // Its pins' nets, with those only the footprint names.
        const pins = Object.entries({...Object.fromEntries((p.fp?.pads || []).filter(q => q.net).map(q => [String(q.number ?? ""), q.net])), ...p.item.pinNets});
        if (pins.length) item.pinNets = Object.fromEntries(pins.map(([pin, net]) => [pin, own.net(net)]));
        let {fp, def} = p;
        if (inst.mirror) {
          item.layer = inst.transform.layer(p.item.layer || "Top");
          if (fp) { fp = A().pcbMirror.footprint(fp, inst.transform.inner); def = WaffleBoardEdit.turnOver(item, def, m.defs, partDefs, inst.transform.inner); }
        }
        parts.push({...p, item, def, fp, side: inst.transform.layer(p.side), instance: inst.index, sourceRef: String(p.item.ref || "?").trim()});
        if (m.dnp?.has(p.item)) dnp.add(item);
      }
      pourRegions += m.pourRegions || 0;
    }
    // Panel features.
    const last = base.stack.length - 1;
    for (const b of G.bites) drills.push({at: b.at, d: b.d, plated: false, span: [0, last], via: false, use: "mousebite"});
    for (const t of G.tooling) drills.push({at: t.at, d: t.d, plated: false, span: [0, last], via: false, use: "tooling"});
    for (const f of G.fiducials) for (const side of ["Top", "Bottom"]) {
      layers.get(side)?.push({t: "flash", at: f.at, pad: Fo.padGeom("circle", f.d, f.d, 0), fn: "FiducialPad,Global", net: ""});
      for (const film of [layers.get(side + " mask"), flex?.coverOpenings[side]]) film?.push({t: "flash", at: f.at, pad: Fo.padGeom("circle", f.d, f.d, 0), expand: "mask", expandBy: (f.opening - f.d) / 2});
    }
    // Copper thieving on the rails: every copper layer, no net, under the mask.
    if (G.thieving.dots.length || G.thieving.hatch.length) {
      const th = G.thieving, dot = Fo.padGeom("circle", th.size, th.size, 0);
      for (const key of base.stack) {
        const list = layers.get(key);
        if (!list) continue;
        for (const at of th.dots) list.push({t: "flash", at, pad: dot, fn: "NonConductor", net: ""});
        for (const h of th.hatch) list.push({t: "stroke", points: h, width: th.size, fn: "NonConductor", net: ""});
      }
      note("Panel: copper thieving on the rails (" + (th.dots.length ? th.dots.length + (th.dots.length === 1 ? " dot" : " dots") : th.hatch.length + (th.hatch.length === 1 ? " hatch line" : " hatch lines")) + " on every copper layer).");
    }
    if (flex?.notes.length && !options.odbRepeat) {
      const labels = G.instances.flatMap(i => modelOf(i.board).flex?.notes.length ? WaffleRigidFlex.drawingLabels(modelOf(i.board).flex.resolved, {mirror: i.mirror, place: i.T, board: "_" + i.index}) : []);
      layers.get(WaffleRigidFlex.REGION_DRAWING).push(...Fo.drawingText(labels, flex.notes, [0, 0, G.W, G.H], note));
    }
    const silk = layers.get("Silk");
    if (silk) for (const s of textStrokes(G)) silk.push({t: "stroke", points: s, width: pen(G.texts[0])});
    const extraLayers = [];
    if (G.vlines.length) {
      // V-cut gets a mechanical layer no board uses, so it never shares a file name with board artwork.
      const taken = new Set(Fo.gerberLayers({stack: base.stack, layers, outline: [], flex, doc: base.doc, defs: base.defs,
        stackStored: false, physicalStack}).map(l => l.ext));
      // The outputs may still number a film of their own there (the region drawing of a flex board).
      let n = +G.vcut.ext.slice(2); while (taken.has("GM" + n)) n++;
      const {layer, ...vcut} = G.vcut = vcutNumbered(n);
      const list = G.vlines.map(l => ({t: "stroke", points: [l.a, l.b], width: .1}));
      for (const l of G.vlines) {
        const at = l.axis === "x" ? [l.at + .4, 2.2] : [.6, l.at - .4];
        for (const s of WafflePCBText.strokeText("V-CUT", at, l.axis === "x" ? -90 : 0, 1).strokes) list.push({t: "stroke", points: s, width: .12});
      }
      layers.set("vcut", list);
      extraLayers.push(vcut);
      note("V-score lines are on " + layer + " (" + vcut.ext + " in Gerber, document_vcut in ODB++, V_CUT in IPC-2581). Tell the fab they are V-cut lines when you order.");
    }
    for (const w of G.warnings) note("Panel: " + w);
    for (const w of warnings) note("Panel: " + w.message);
    const outer = G.profile.outer[0] || [[0, 0], [G.W, 0], [G.W, G.H], [0, G.H]];
    const shape = globalThis.WaffleBoardShape ? shapeOf(G) : null;
    if (!shape) note("Panel profile: only the outer frame was plotted, because the board shape module is not loaded.");
    const pdoc = {...base.doc, id: doc.id, name: doc.name, stackup: stackupOf(G)};
    delete pdoc.origin;
    // Which copper the boards plot (fab-outputs.js copperText): every instance's, combined.
    const copper = joinedCopper(G.instances.map(i => modelOf(i.board).copper), pourRegions);
    return Fo.prepareDrills({doc: pdoc, defs: partDefs, project, stack: base.stack, stackStored: base.stackStored,
      physicalStack, ...(!lead.mirror && {getDrillPairs:base.getDrillPairs}), expansionRules: base.expansionRules, dnp, layers, optInMechanical, drills, parts,
      outline: outer, boardShape: shape, extents: [0, 0, G.W, G.H], pours: base.pours, copper, pourRegions, notes, flex, extraLayers, panel: G, boardNets,
      ...(options.odbRepeat && {odbBoards:new Map(G.instances.filter(i => !i.mirror).map(i => [i.board.id, modelOf(i.board)]))})});
  }
  const baseName = s => (F()?.baseName ? F().baseName(s) : String(s || "Panel").replace(/[\\/:*?"<>|]/g, "-"));
  // Like WaffleFabOutputs.build, for a panel: {name, files, warnings, model, options}.
  function build(project, ref, options = {}) {
    const Fo = F(), model = analyse(project, ref, options), p = Fo.plan(model, options);
    const files = p.files.map(f => ({name: f.name, kind: f.kind, title: f.title, ...Fo.generate(model, p, f)}));
    files.push({name: baseName(model.doc.name) + "-Panel.txt", kind: "panel", title: "Panel description", content: describe(model.panel, model.doc.name)});
    files.push({name: baseName(model.doc.name) + "-Panel-Drawing.svg", kind: "panel", title: "Panel drawing (V-cuts, tabs, dimensions)", content: drawingOf(model.panel, model.doc.name, options)});
    return {name: baseName(model.doc.name) + "-Fabrication.zip", files, warnings: [...new Set([...Fo.warnings(model), ...(p.extraWarnings || [])])], model, options: p.options};
  }
  const tabText = P => P.tabs.hole > 0 ? "tab routing with mouse bites" : "tab routing, tabs without holes";
  // Half a turn is the same either way.
  const turnOf = i => i.rotation + " deg" + (i.rotation % 180 ? " clockwise" : "") + (i.mirror ? ", flipped (bottom side up)" : "");
  function describe(G, name) {
    const P = G.params, L = ["Panel " + name, "Size: " + r4(G.W) + " x " + r4(G.H) + " mm", "Array: " + P.rows + (P.rows === 1 ? " row" : " rows") + " x " + P.cols + (P.cols === 1 ? " column" : " columns") + ", " + G.instances.length + (G.instances.length === 1 ? " board" : " boards"),
      "Separation: " + (G.mixed ? "V-score and " : "") + (!G.routed ? scoredText(G) : tabText(P) + " (" + G.tabs.length + (G.tabs.length === 1 ? " tab" : " tabs") + (P.tabs.hole > 0 ? ", " + G.bites.length + (G.bites.length === 1 ? " NPTH hole" : " NPTH holes") + " " + P.tabs.hole + " mm at " + P.tabs.pitch + " mm pitch" : " " + P.tabs.width + " mm wide") + ")"),
      ...(G.mixed ? ["  " + scoredText(G) + ": " + gapList(G, "vscore"), "  Tab routing: " + gapList(G, "mousebite")] : []),
      "Board spacing: " + (G.spacingX === G.spacingY ? G.spacingX + " mm" : G.spacingX + " mm between columns, " + G.spacingY + " mm between rows") +
        (P.alternate ? "; every other " + (P.alternate === "both" ? "cell" : P.alternate === "rows" ? "row" : "column") + " turned 180 deg" : ""),
      ...(P.mill ? ["Routing: inside corners filleted for a " + r4(P.mill.radius * 2) + " mm bit"] : []), "Rails: " + (G.rails.map(r => r.side).join(", ") || "none") + (G.rails.length ? " (" + P.rails.width + " mm)" : ""),
      "Fiducials: " + G.fiducials.length + (G.fiducials.length ? " (" + P.fiducials.diameter + " mm copper, " + P.fiducials.opening + " mm mask opening, both sides)" : ""),
      "Tooling holes: " + G.tooling.length + (G.tooling.length ? " (" + P.tooling.diameter + " mm NPTH)" : ""),
      ...(G.thieving.dots.length || G.thieving.hatch.length ? ["Copper thieving on the rails: " + G.thieving.pattern + ", " + P.thieving.size + " mm at " + P.thieving.pitch + " mm pitch, every copper layer"] : []), "", "Instances (designator suffix, position of the board centre from the panel lower-left, rotation):"];
    for (const i of G.instances) L.push("  _" + i.index + "  " + i.board.name + "  row " + (i.row + 1) + " col " + (i.col + 1) + "  X " + r4((i.box[0] + i.box[2]) / 2) + " Y " + r4(G.H - (i.box[1] + i.box[3]) / 2) + "  " + turnOf(i));
    L.push("", APPROX);
    return L.join("\r\n") + "\r\n";
  }

  // ------------------------------------------------------------------ panel drawing (fab drawing, SVG)
  // Outline, boards, tabs, mouse bites, tooling, fiducials, every V-cut labelled with its position,
  // overall and pitch dimensions and the panel description as notes. Millimetres, Y down, black on white.
  // XML text and double-quoted attributes; control characters are not allowed in XML 1.0.
  const esc = t => String(t).replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;"})[c]).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  function drawingOf(G, name, options = {}) {
    const n = v => r4(v), M = 22, W = G.W, H = G.H, notes = describe(G, name).trim().split(/\r\n/).filter(l => l !== APPROX);
    const VW = W + 2 * M, VH = H + 2 * M + 6 + notes.length * 3.2 + 8, o = [];
    const path = loop => "M" + loop.map(p => n(p[0]) + " " + n(p[1])).join("L") + "Z";
    o.push('<?xml version="1.0" encoding="UTF-8"?>', '<svg xmlns="http://www.w3.org/2000/svg" width="' + n(VW) + 'mm" height="' + n(VH) + 'mm" viewBox="' + [-M, -M, n(VW), n(VH)].join(" ") + '" font-family="Helvetica, Arial, sans-serif">',
      "<title>" + esc(name) + " panel drawing</title>", '<rect x="' + -M + '" y="' + -M + '" width="' + n(VW) + '" height="' + n(VH) + '" fill="#fff"/>');
    o.push('<g fill="none" stroke="#000" stroke-width="0.2">');
    for (const l of [...G.profile.outer, ...G.profile.holes]) o.push('<path d="' + path(l) + '"/>');
    o.push("</g>", '<g fill="#e6e6e6" stroke="#666" stroke-width="0.08">');
    for (const t of G.tabs) o.push('<rect x="' + n(t.rect[0]) + '" y="' + n(t.rect[1]) + '" width="' + n(t.rect[2] - t.rect[0]) + '" height="' + n(t.rect[3] - t.rect[1]) + '"/>');
    o.push("</g>", '<g fill="none" stroke="#555" stroke-width="0.1" stroke-dasharray="0.8 0.5">');
    for (const i of G.instances) o.push('<path d="' + path(i.poly) + '"/>');
    o.push("</g>", '<g font-size="2.2" text-anchor="middle" fill="#333">');
    for (const i of G.instances) o.push('<text x="' + n((i.box[0] + i.box[2]) / 2) + '" y="' + n((i.box[1] + i.box[3]) / 2 + .8) + '">' + i.index + " · " + esc(i.board.name) + (i.rotation ? " · " + i.rotation + "°" + (i.rotation % 180 ? " clockwise" : "") : "") + (i.mirror ? " · flipped" : "") + "</text>");
    o.push("</g>", '<g fill="#fff" stroke="#000" stroke-width="0.06">');
    for (const b of G.bites) o.push('<circle cx="' + n(b.at[0]) + '" cy="' + n(b.at[1]) + '" r="' + n(b.d / 2) + '"/>');
    for (const t of G.tooling) o.push('<circle cx="' + n(t.at[0]) + '" cy="' + n(t.at[1]) + '" r="' + n(t.d / 2) + '"/><path d="M' + n(t.at[0] - t.d) + " " + n(t.at[1]) + "h" + n(2 * t.d) + "M" + n(t.at[0]) + " " + n(t.at[1] - t.d) + "v" + n(2 * t.d) + '"/>');
    for (const f of G.fiducials) o.push('<circle cx="' + n(f.at[0]) + '" cy="' + n(f.at[1]) + '" r="' + n(f.opening / 2) + '" stroke-dasharray="0.3 0.2"/><circle cx="' + n(f.at[0]) + '" cy="' + n(f.at[1]) + '" r="' + n(f.d / 2) + '" fill="#000"/>');
    o.push("</g>");
    if (G.vlines.length) {
      o.push('<g stroke="#c00" stroke-width="0.18" stroke-dasharray="2 0.6 0.4 0.6" fill="#c00" font-size="1.8">');
      for (const l of G.vlines) {
        if (l.axis === "x") o.push('<path d="M' + n(l.at) + " -6V" + n(H + 6) + '"/><text stroke="none" x="' + n(l.at) + '" y="-7" text-anchor="middle">V-CUT X ' + n(l.at) + "</text>");
        else o.push('<path d="M-6 ' + n(l.at) + "H" + n(W + 6) + '"/><text stroke="none" x="' + n(W + 7) + '" y="' + n(l.at + .6) + '">V-CUT Y ' + n(H - l.at) + "</text>");
      }
      o.push("</g>");
    }
    // Dimensions: overall width (below), height (left), first board pitch (above).
    const dim = (x0, y0, x1, y1, label, side) => {
      const horiz = y0 === y1, a = 1.2, t = horiz ? [n((x0 + x1) / 2), n(y0 + (side > 0 ? 3 : -1.2))] : [n(x0 + (side > 0 ? 3 : -1.5)), n((y0 + y1) / 2)];
      o.push('<path d="M' + n(x0) + " " + n(y0) + "L" + n(x1) + " " + n(y1) + (horiz ? "M" + n(x0) + " " + n(y0 - a) + "v" + 2 * a + "M" + n(x1) + " " + n(y1 - a) + "v" + 2 * a : "M" + n(x0 - a) + " " + n(y0) + "h" + 2 * a + "M" + n(x1 - a) + " " + n(y1) + "h" + 2 * a) + '"/>' +
        '<text stroke="none" x="' + t[0] + '" y="' + t[1] + '" text-anchor="middle"' + (horiz ? "" : ' transform="rotate(-90 ' + t[0] + " " + t[1] + ')"') + ">" + label + "</text>");
    };
    o.push('<g stroke="#000" stroke-width="0.12" fill="#000" font-size="2">');
    dim(0, H + 8, W, H + 8, n(W) + " mm", 1); dim(-8, 0, -8, H, n(H) + " mm", -1);
    const cols = [...new Set(G.instances.filter(i => i.row === G.instances[0].row).map(i => i.box[0]))].sort((a, b) => a - b);
    if (cols.length > 1 && !G.vlines.some(l => l.axis === "x")) dim(cols[0], -10, cols[1], -10, "pitch " + n(cols[1] - cols[0]) + " mm", -1);
    o.push("</g>", '<g font-size="2.2" fill="#000">');
    notes.forEach((l, k) => o.push('<text x="0" y="' + n(H + 16 + k * 3.2) + '" xml:space="preserve">' + esc(l) + "</text>"));
    o.push('<text x="0" y="' + n(H + 16 + notes.length * 3.2 + 2) + '" font-size="1.8" fill="#555">' + esc(APPROX) + (options.date instanceof Date ? " Drawn " + options.date.toISOString().slice(0, 10) + "." : "") + "</text>");
    o.push("</g>", "</svg>", "");
    return o.join("\n");
  }
  function drawing(project, ref, options = {}) {
    const doc = panelOf(project, ref), G = layout(project, doc, null, options);
    requireSources(G.errors);
    return {name: baseName(doc.name) + "-Panel-Drawing.svg", content: drawingOf(G, doc.name, options)};
  }

  // ------------------------------------------------------------------ fill a panel size
  // Most boards of the panel's board within maxW x maxH mm (e.g. JLCPCB's 100 x 100 price break),
  // trying the current rotation and a quarter turn. Uniform boards (cells with other boards are ignored).
  function fitArray(project, ref, max = [100, 100], options = {}) {
    const doc = panelOf(project, ref), base = normalize(doc.panel), best = {rows: 0, cols: 0, count: 0, rotation: base.rotation, size: null};
    for (const rot of options.rotate === false ? [base.rotation] : [base.rotation, (base.rotation + 90) % 360]) {
      const one = layout(project, {...doc, panel: {...base, rows: 1, cols: 1, cells: {}, rotation: rot, tabs: {...base.tabs, manual: undefined}}}, null);
      const inst = one.instances[0];
      if (!inst) continue;
      const w = inst.box[2] - inst.box[0], h = inst.box[3] - inst.box[1], gx = one.spacingX, gy = one.spacingY;
      for (let rows = 1; rows <= 30; rows++) for (let cols = 1; cols <= 30; cols++) {
        const W = one.W + (cols - 1) * (w + gx), Hh = one.H + (rows - 1) * (h + gy);
        if (W > max[0] + 1e-6 || Hh > max[1] + 1e-6) continue;
        const count = rows * cols;
        if (count > best.count || (count === best.count && best.size && W * Hh < best.size[0] * best.size[1])) Object.assign(best, {rows, cols, count, rotation: rot, size: [r4(W), r4(Hh)]});
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ headless (run_command panel_report / panel_setup)
  // panel_report: read-only summary, check and output list. panel_setup: create or change a panel
  // (preset, params, fill), changing `project` in place; the MCP server turns that into a proposal. `cells` count rows and
  // columns from 1 both ways; `panel` is the stored object, whose keys count from 0.
  const PARAM_KEYS = {rows: "rows", cols: "cols", spacing: "spacing", spacing_y: "spacingY", rotation: "rotation", alternate: "alternate", separation: "separation", cuts: "cuts",
    rails: "rails", tabs: "tabs", fiducials: "fiducials", tooling: "tooling", text: "text", thieving: "thieving", mill: "mill", cells: "cells", fab_profile: "fabProfile"};
  function report(project, doc, options = {}) {
    const G = layout(project, doc, null, options), c = check(project, doc, options), pt = p => [r4(p[0]), r4(G.H - p[1])];
    let outputs = null, blocked = null;
    try { const F0 = F(); if (F0) { const m = analyse(project, doc, options); outputs = [...F0.plan(m, options).files.map(f => f.name), baseName(doc.name) + "-Panel.txt", baseName(doc.name) + "-Panel-Drawing.svg"]; } }
    catch (e) { blocked = e.message; }
    return {panel_id: doc.id, name: doc.name, preset: G.params.preset || null, board: G.instances[0]?.board.name || null, boards: G.instances.length,
      board_names: [...new Set(G.instances.map(i => i.board.name))], size: [r4(G.W), r4(G.H)], separation: G.params.separation, spacing: [r4(G.spacingX), r4(G.spacingY)],
      ...(G.params.cuts && {gaps: G.gaps.map(g => ({gap: g.key, cut: g.cut, width: r4(g.width)}))}),
      tabs: G.tabs.length, mouse_bites: G.bites.length, vscore_lines: G.vlines.map(l => ({axis: l.axis, at: r4(l.axis === "x" ? l.at : G.H - l.at)})),
      fiducials: G.fiducials.length, tooling_holes: G.tooling.length, thieving: G.thieving.dots.length + G.thieving.hatch.length, mill_radius: G.params.mill?.radius || 0,
      instances: G.instances.map(i => ({index: i.index, board: i.board.name, row: i.row + 1, col: i.col + 1, rotation: i.rotation, ...(i.mirror && {mirror:true}), center: pt([(i.box[0] + i.box[2]) / 2, (i.box[1] + i.box[3]) / 2])})),
      check: c.items, errors: c.items.filter(i => i.level === "error").length, warnings: c.items.filter(i => i.level === "warning").length, fab_profile: c.profile,
      // The panel check (check) reads the panel and, with boards on it, each board placed: those are the objects.
      examined: A().examined([doc, ...G.instances.map(i => i.board)], G.instances.length ? ["panel", "boards"] : ["panel"], G.instances.length),
      outputs, blocked, cells: renumbered(G.params.cells, 1), panel: G.params, presets: PRESETS.map(x => ({id: x.id, name: x.name, hint: x.hint})), approximate: true, note: APPROX,
      coordinates: "mm from the panel's lower-left corner, Y up"};
  }
  function headless(project, a = {}) {
    const date = a.date ? new Date(a.date) : undefined, opts = date && !Number.isNaN(+date) ? {date} : {};
    if (a.op === "report") {
      const o = {...opts, ...(a.fab_profile ? {fabProfile: a.fab_profile} : {})};
      if (a.panel_id != null || project.documents.some(d => d.kind === "panel")) return {...report(project, panelOf(project, a.panel_id ?? null), o), exists: true};
      // No panel yet: report the panel the default preset would make (nothing is added).
      const doc = create(project, {board: a.document_id});
      doc.panel = applyPreset(doc.panel, a.preset || startPreset(selectBoard(project, a.document_id), defsOf(project)), project);
      return {...report(project, doc, o), panel_id: null, exists: false, note: "The project has no panel yet; this is what panel_setup with the " + doc.panel.preset + " preset would make. " + APPROX};
    }
    if (a.op !== "setup") fail("Unknown panel operation " + a.op + ".");
    const panels = project.documents.filter(d => d.kind === "panel");
    let old = a.panel_id != null ? panelOf(project, a.panel_id) : null;
    const board = old ? null : selectBoard(project, a.document_id);
    if (!old && a.new !== true) old = panels.find(d => d.panel?.board === board.id) || null;
    // The project changes only once everything has passed.
    const created = !old, doc = old ? {...old} : create(project, {board: board.id, name: a.name});
    let next = normalize(doc.panel);
    if (a.document_id != null && !created) next.board = selectBoard(project, a.document_id).id;
    const start = created && startPreset(selectBoard(project, next.board), defsOf(project));
    if (a.preset || start === "flex-frame") next = applyPreset(next, a.preset || start, project);
    const q = a.params || {};
    for (const [k, key] of Object.entries(PARAM_KEYS)) if (q[k] !== undefined) next[key] = plain(q[k]) && plain(next[key]) && k !== "cells" ? {...next[key], ...q[k]} : q[k];
    if (q.cuts) { next.cuts = Object.fromEntries(Object.entries(next.cuts).filter(([, v]) => v != null)); validate({board: "", rows: next.rows, cols: next.cols, cuts: next.cuts}); }
    if (Array.isArray(a.fill)) {
      const f = fitArray(project, {...doc, panel: next}, a.fill);
      if (!f.count) fail("Not even one board fits " + a.fill.join(" x ") + " mm with these rails and spacing.");
      Object.assign(next, {rows: f.rows, cols: f.cols, rotation: f.rotation});
    }
    const {rows, cols} = normalize(next);
    requireCells({rows, cols, cells: plain(q.cells) ? q.cells : null, tabs: plain(q.tabs) ? q.tabs : null}, 1);
    if (plain(q.cells)) next.cells = renumbered(q.cells, -1);
    doc.panel = normalize(next);
    if (a.name && !created) doc.name = String(a.name).slice(0, 120);
    validate(doc.panel);
    const result = {...report(project, doc, opts), created};
    if (created) project.documents.push(doc); else Object.assign(old, {name: doc.name, panel: doc.panel});
    return result;
  }
  // Cells by "row,column", counted from another first number: the commands count from 1, the panel from 0.
  const renumbered = (cells, by) => Object.fromEntries(Object.entries(cells).map(([k, v]) => [k.split(",").map(n => +n + by).join(), v]));

  // ------------------------------------------------------------------ preview / STEP document
  function movePour(r, {at:T, layer}) {
    const P = globalThis.WafflePCBPours;
    const rings = P.contours(r).map(ring => Array.from({length: ring.length / 2}, (_, i) => T([ring[2 * i], ring[2 * i + 1]])));
    return P.region(rings, layer(r.layer), r.net, r.arcs && {arcs: placedRuns(r.arcs, T)});
  }
  function panelItems(G) {
    const items = [];
    let n = 0;
    const pad = (at, extra) => items.push({id: "panel:" + (++n), kind: "pad", x: at[0], y: at[1], angle: 0, number: "", net: "", ...extra});
    for (const b of G.bites) pad(b.at, {layer: "Multi", shape: "round", w: b.d, h: b.d, drill: b.d, plated: false});
    for (const t of G.tooling) pad(t.at, {layer: "Multi", shape: "round", w: t.d, h: t.d, drill: t.d, plated: false});
    for (const f of G.fiducials) for (const layer of ["Top", "Bottom"]) pad(f.at, {layer, shape: "round", w: f.d, h: f.d, maskExpansion: (f.opening - f.d) / 2});
    for (const l of G.vlines) items.push({id: "panel:" + (++n), kind: "graphic", layer: G.vcut.layer, points: [l.a, l.b], width: .15});
    for (const at of G.thieving.dots) for (const layer of ["Top", "Bottom"]) pad(at, {layer, shape: "round", w: G.thieving.size, h: G.thieving.size});
    for (const h of G.thieving.hatch) for (const layer of ["Top", "Bottom"]) items.push({id: "panel:" + (++n), kind: "track", layer, points: h, width: G.thieving.size, net: ""});
    if (F()) for (const s of textStrokes(G)) items.push({id: "panel:" + (++n), kind: "graphic", layer: "Silk", points: s, width: pen(G.texts[0])});
    return items;
  }
  // Keep the layout transform and generated tooling shared with the flattened view.
  // Occurrence identity is the authored row/column, independent of skipped cells.
  function resolvedPlacement(project, doc, defs) {
    const layout = WafflePanel.layout(project, doc, defs);
    const board = {id: doc.id, kind: "pcb", name: doc.name, items: panelItems(layout),
      outline: layout.profile.outer[0] || [], stackup: stackupOf(layout)};
    return {board, profile: layout.profile, instances: layout.instances};
  }
  const projections = new WeakMap();
  const projectionOf = doc => projections.get(doc);
  const definitionsFor = (doc, defs) => projectionOf(doc)?.defs || defs;
  const occurrenceId = (inst, id) => "P" + inst.index + ":" + id;
  function occurrenceItem(item, inst, originalDefs, mappedDefs) {
    const {layer, inner, mirror, turn} = inst.transform;
    const PCB = globalThis.WafflePCBAppearance;
    const out = A().transformItem(item, inst.transform, WaffleLayers.boardLayer);
    out.id = occurrenceId(inst,item.id);
    if (item.groupId) out.groupId = occurrenceId(inst,item.groupId);
    delete out.locked;
    if (mirror && item.kind === "part") {
      const source = PCB.readDefinition(originalDefs, item.def, inst.board);
      if (source?.footprint) WaffleBoardEdit.turnOver(out, source, originalDefs, mappedDefs, inner);
    }
    if (item.kind === "part") {
      const placedRows = rows => turn || mirror ? rows.map(row=>{
        const pose=PCB.annotationText(item,row);
        return {...row,at:mirror?[-row.at[0],row.at[1]]:row.at,angle:mirror?-pose.angle:pose.angle,
          justify:pose.justify,upright:false,mirrored:pose.mirrored!==mirror,layer:layer(row.layer)};
      }) : rows;
      const rows=PCB.sourceLabelRows(inst.board,item);
      if(rows)out.boardLabels=placedRows(rows);
      if(Array.isArray(item.hiddenBoardLabels))out.hiddenBoardLabels=placedRows(item.hiddenBoardLabels);
    }
    return out;
  }
  // The STEP models that the parts of this board name, and the board's own 3D bodies in their place on the panel.
  function bodiesOf({board, transform}, parts, flat) {
    const own = {bodies3d: WaffleBodyModels.placed(board.bodies3d || [], A().transformItem({kind: "part", x: 0, y: 0, angle: 0, layer: "Top"}, transform, WaffleLayers.boardLayer))};
    WaffleBodyModels.add(flat, [...parts, own], board);
    flat.bodies3d.push(...own.bodies3d);
  }
  // The stack of the flat board, for STEP: that of its board with the most copper layers, saved and then made (rigid-flex.js
  // builtStack), with the regions, bends and stiffeners of every instance in their own places. note: the boards whose main
  // stack is another than that one. A panel of rigid boards alone has one stack (leadOf). The frame has the stack
  // that board is made with, without stiffeners: a one-layer flex is a substack, and its main stack is nowhere in the panel.
  function placedStack(G, outer, defs) {
    const S = WaffleStackup, RF = globalThis.WaffleRigidFlex, boards = [...new Set(G.instances.map(i => i.board))];
    const resolved = new Map(RF && boards.map(b => [b, RF.regionsResolved(b, defs)])), all = [...resolved.values()];
    if (!all.some(R => R.flexBoard)) return {stackup: stackupOf(G)};
    const made = new Map(boards.map(b => [b, RF.builtStack(b, defs)])), copper = b => made.get(b).layers.filter(S.isCopper).map(l => l.key);
    const base = boards.reduce((a, b) => (S.copperLayers(b, defs).length - S.copperLayers(a, defs).length || copper(b).length - copper(a).length) > 0 ? b : a);
    if (S.unreadable(base)) return {stackup: {...base.stackup, regions: [], bends: [], stiffeners: []}};
    const lead = leadOf(G, base), {derived, ...main} = lying(lead, S.get(base, defs)), stacks = new Map(), notes = [], regions = [], bends = [], stiffeners = [];
    const drilled = S.layerDepths(main).filter(p => S.isCopper(p.row)), top = drilled[0], bottom = drilled.at(-1);
    for (const {board, mirror, index, poly, transform: {at, layer}} of G.instances) {
      const R = resolved.get(board), key = board.id + "|" + mirror;
      const add = (list, row, fields) => list.push({id: index + "-" + list.length, name: row.name + "_" + index, ...fields});
      if (!stacks.has(key)) {
        const mains = !R.regions.length || R.regions.some(r => r.stack === "main");
        const difference = mains && Waffle.units.sentence(stackDifference({board: base, defs, mirror: lead.mirror}, {board, defs, mirror})) || S.unreadable(board).replace(/\.$/, "");
        const lost = mirror && mirrorProblem(board, copper(board), {layer});
        if (lost) notes.push(lost);
        // A mirrored board made with substacks alone is turned over in its own place, its copper in the planes that copper
        // has in the frame: depth is where the first copper layer of each then starts (rigid-flex.js stackFacts). Where that
        // would lift copper out of the main stack, which the drills go through, or that stack is turned over itself, it is
        // turned over like any other board.
        const foils = r => r.layers.filter(S.isCopper), whole = mirror && !lead.mirror && R.regions.find(r => r.stack === made.get(board).main?.id);
        const turn = whole && foils(whole)[0].z0 + foils(whole).at(-1).z1, within = whole && R.regions.every(r => turn - foils(r).at(-1).z1 > top.z - 1e-6 && turn - foils(r)[0].z0 < bottom.end + 1e-6);
        const depth = id => { const r = within && R.regions.find(r => r.stack === id); return r && {depth: turn - foils(r).at(-1).z1}; };
        if (difference) notes.push(base.name + " and " + board.name + (mirror ? " (flipped)" : "") + " have different layer stacks: " + difference + ". The model has one build-up, that of " + base.name + ".");
        stacks.set(key, new Map(S.substacks(board, defs).slice(1).map((s, n) => [s.id, {...s, id: "s" + index + "-" + n, turned: mirror, ...depth(s.id),
          layers: mirror ? s.layers.map(l => l.key ? {...l, key: layer(l.key)} : l).reverse() : s.layers}])));
      }
      for (const r of R.regions.length ? R.regions : [{name: board.name}]) add(regions, r, {stack: stacks.get(key).get(r.stack)?.id || "main", points: r.points?.map(at) || poly});
      for (const b of R.bends) add(bends, b, {a: at(b.a), b: at(b.b), angle: mirror ? -b.angle : b.angle, radius: b.radius, width: b.width, dynamic: b.dynamic, order: b.order});
      for (const s of R.stiffeners) if (s.region == null) add(stiffeners, s, {side: layer(s.side), material: s.material, thickness: s.thickness, points: s.points.map(at)});
    }
    const frame = S.substacks(main).filter(s => s.id === made.get(base).main?.id).map(s => ({...s, id: "frame", turned: lead.mirror, layers: s.layers.filter(l => l.type !== "Stiffener")}));
    // The slots by their exact corners, as the STEP model cuts them (geometry-material.js), not by the coarser chords.
    const slots = G.profile.segs?.holes.map(h => WaffleBoardShape.flattenContour(h, .001)) || G.profile.holes;
    return {stackup: {...main, substacks: [...frame, ...[...stacks.values()].flatMap(m => [...m.values()])], bends, stiffeners,
      regions: all.some(R => R.split) ? [...regions, ...frameRegions(outer, slots, regions, frame[0]?.id || "main")] : []}, note: notes.join(" ")};
  }
  // Rings that each take the corners the others have on their edges: where two of them follow one line they then have
  // the same edges, and cutting one by the other leaves no strip of rounding.
  function sharedCorners(rings) {
    const reach = 5e-6, corners = WaffleSpatial.create(rings.flat(), ([x, y]) => [x - reach, y - reach, x + reach, y + reach]);
    return rings.map(ring => ring.flatMap((a, i) => {
      const b = ring[(i + 1) % ring.length], dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy), along = new Map();
      for (const p of length ? corners.query(A().bounds([a, b])) : []) {
        const x = p[0] - a[0], y = p[1] - a[1], t = (x * dx + y * dy) / length;
        if (t > 0 && t < length && Math.abs(x * dy - y * dx) <= reach * length) along.set(t, p);
      }
      return [a, ...[...along].sort((p, q) => p[0] - q[0]).map(([, p]) => p)];
    }));
  }
  // The material that is no board (rails and tabs), as regions of that stack. A region has no holes, so it is cut
  // through the middle of each.
  function frameRegions(outer, gaps, regions, stack) {
    const M = globalThis.WaffleGeometryMaterial, ring = loop => loop.map(s => s.a), out = [];
    const [edge, ...cuts] = sharedCorners([outer, ...gaps, ...regions.map(r => r.points)]);
    for (const island of M.split([{outer: segsOf(edge), holes: []}], cuts)[1]) {
      const [x0, y0, x1, y1] = A().bounds(ring(island.outer)), xs = island.holes.map(h => { const b = A().bounds(ring(h)); return (b[0] + b[2]) / 2; }).sort((a, b) => a - b);
      const parts = !xs.length ? [island] : [x0, ...xs].flatMap((x, i) => M.split([island], [[[x, y0], [xs[i] ?? x1, y0], [xs[i] ?? x1, y1], [x, y1]]])[0]);
      for (const part of parts) out.push({id: "frame-" + out.length, name: "Panel frame", stack, points: ring(part.outer)});
    }
    return out;
  }
  // The panel as an ordinary board document (kind "pcb"): what the canvas draws and STEP exports. options.copper
  // or silk (STEP): with the copper each board's own outputs plot, filled on that board where it is out of date. The panel
  // is never poured as one board: it has another outline and other rules.
  function flatten(project, doc, defs, options = {}) {
    defs ||= defsOf(project);
    const G = layout(project, doc, defs, options), items = [], pours = [], first = G.instances[0]?.board;
    const placedPours = new Map(), copperOf = new Map(), records = options.canvas ? new Map() : null, instances = options.canvas ? new Map() : null;
    const projectedDefs = G.instances.some(inst => inst.mirror) ? new Map(defs) : defs;
    const artwork = !options.canvas && (options.copper || options.silk);
    let copperError, hasBase = false, baseProject = null, mixedBaseProject = false;
    const baseOfBoard = new Map();
    for (const inst of G.instances) {
      if (!baseOfBoard.has(inst.board)) {
        const b = WaffleCopper.baseOf(inst.board, project);
        if (b.doc !== inst.board) {
          if (hasBase && b.project !== baseProject) mixedBaseProject = true;
          hasBase = true;
          baseProject ??= b.project;
        }
        baseOfBoard.set(inst.board, b.doc !== inst.board ? b : null);
      }
    }
    const flatBaseProject = hasBase && !mixedBaseProject && [...baseOfBoard.values()].every(Boolean) ? baseProject : project;
    const baseItems = hasBase ? [] : null;
    const models = {bodies3d: [], bodyModels: []};
    for (const inst of G.instances) {
      instances?.set(inst.instancePath[0], inst);
      const from = items.length, cuBase = baseOfBoard.get(inst.board);
      for (const source of inst.board.items) {
        const item=occurrenceItem(source,inst,defs,projectedDefs);
        // STEP needs unique occurrence IDs and the original key for variant lookups. Its parts have the names of the
        // other outputs (R1_2); the designator stays, as the rules name it.
        if (!options.canvas && item.kind === "part") {
          item.refSuffix = refSuffix(inst.index);
          if (!source.link) item[A().partParameters.occurrenceSource] = source.id;
        }
        records?.set(item.id,{item,owner:{kind:"item",documentId:inst.board.id,instancePath:inst.instancePath,id:source.id}});
        items.push(item);
        if (baseItems) {
          if (cuBase && source.kind === "part") {
            const baseSrc = WaffleCopper.basePart(cuBase.doc, source.id, cuBase.project);
            if (baseSrc && baseSrc !== source) {
              const baseItem = occurrenceItem(baseSrc, inst, defs, projectedDefs);
              if (!options.canvas) {
                baseItem.refSuffix = item.refSuffix;
                if (!baseSrc.link) baseItem[A().partParameters.occurrenceSource] = baseSrc.id;
              }
              baseItems.push(baseItem);
            } else baseItems.push(item);
          } else baseItems.push(item);
        }
      }
      if (!options.canvas) bodiesOf(inst, items.slice(from), models);
      if (!placedPours.has(inst.board)) {
        let regions = [];
        try {
          if (artwork) { const c = (F() || fail("Fabrication outputs are not loaded.")).boardCopper(project, inst.board.id, options.fab); copperOf.set(inst.board, c); regions = c.regions || []; }
          else if (globalThis.WafflePolygonPour?.inspectCopper) regions = WaffleCopper.currentRegions(WafflePolygonPour.inspectCopper(inst.board, defs, {project}));
          else if (!options.canvas && F()?.pourStatus) regions = F().pourStatus(inst.board, defs, project) === "current" ? WaffleCopper.regions(inst.board) : WaffleCopper.regions(inst.board).filter(r => r.polygon == null);
          else regions = WaffleCopper.regions(inst.board).filter(r => r.polygon == null);
        } catch (error) { copperError ||= error.message; /* said with the copper (fab-outputs.js copperFor) */ }
        placedPours.set(inst.board, regions);
      }
      if (globalThis.WafflePCBPours) for (const r of placedPours.get(inst.board)) { try { pours.push(movePour(r, inst.transform)); } catch { /* undecodable region */ } }
    }
    const tooling = panelItems(G);
    items.push(...tooling);
    if (baseItems) baseItems.push(...tooling);
    const outer = G.profile.outer[0] || [[0, 0], [G.W, 0], [G.W, G.H], [0, G.H]];
    const flat = {id: doc.id + ":view", kind: "pcb", name: doc.name, grid: first?.grid || .25, items, outline: outer, notes: [], panelView: doc.id};
    const shape = globalThis.WaffleBoardShape ? shapeOf(G) : null;
    if (shape) flat.boardShape = shape;
    for (const key of Object.keys(models)) if (models[key].length) flat[key] = models[key];
    const {stackup, note} = options.canvas ? {stackup: stackupOf(G)} : placedStack(G, outer, defs);
    if (stackup) flat.stackup = stackup;
    const notes = [note, !options.canvas && G.vlines.length && "The model shows the panel before it is scored: it has no V-score grooves."].filter(Boolean);
    if (notes.length) flat.stackNote = notes.join(" ");
    const rules = first && globalThis.WaffleRules?.stored?.(first, project);
    if (rules) flat.rules = rules;  // the flattened panel is a board outside the project: it carries its rules
    const flatBase = baseItems ? {...flat, items: baseItems} : null;
    if (pours.length) {
      flat.pcbDrawing = {annotations:{},pours};
      if (flatBase) flatBase.pcbDrawing = flat.pcbDrawing;
      flat.sourcePourSignature = globalThis.WafflePCBPours.signature(flatBase || flat, projectedDefs, flatBase ? flatBaseProject : project);
      if (flatBase) flatBase.sourcePourSignature = flat.sourcePourSignature;
    }
    if (flatBase) WaffleCopper.shareCopper(flat, flatBase, flatBaseProject, project);
    if (artwork) flat.panelCopper = copperError ? {error:copperError} : joinedCopper(G.instances.map(i => copperOf.get(i.board)), pours.length);
    A().bindProjectOwner?.(flat, project, {derived: true});
    const boardPours = options.canvas ? new Map() : null;
    if (boardPours) {
      for (const [b, regs] of placedPours) {
        boardPours.set(b, {
          pours: b.pcbDrawing?.pours,
          count: b.pcbDrawing?.pours?.length ?? 0,
          sig: b.sourcePourSignature,
          hasPours: regs.length > 0,
          hasPolygons: (b.items || []).some(WaffleCopper.isPour)
        });
      }
    }
    const result={doc:flat,layout:G,defs:projectedDefs};
    projections.set(flat,{doc:flat,defs:projectedDefs,root:doc,project,records,instances,boardPours,mirrored:projectedDefs!==defs});
    return result;
  }
  function projectedItem(projection, owner) {
    if(owner.kind!=="item")return;
    if(!owner.instancePath.length)return owner.documentId===projection.root.id?owner.id:undefined;
    const inst=projection.instances?.get(owner.instancePath[0]);
    if(inst?.board.id===owner.documentId)return occurrenceId(inst,owner.id);
  }
  function projectedChanges(projection, since) {
    return projection.deltaFrom===since && projection.delta || projection.geometry?.changes(since);
  }
  function poursUnchanged(projection) {
    if (!projection.boardPours) return true;
    for (const [b, bp] of projection.boardPours) {
      if (b.pcbDrawing?.pours !== bp.pours || (b.pcbDrawing?.pours?.length ?? 0) !== bp.count || b.sourcePourSignature !== bp.sig) return false;
    }
    return true;
  }
  function updateProjection(projection, delta, defs) {
    if(delta.kind!=="incremental" || !poursUnchanged(projection))return false;
    const updates=[], boards=new Map(), nextDefs=new Map();
    for(const owner of delta.owners){
      const id=projectedItem(projection,owner), prior=projection.records.get(id);
      const inst=projection.instances.get(owner.instancePath[0]);
      if(!prior || !inst || !projection.project.documents.includes(inst.board))return false;
      const bp=projection.boardPours?.get(inst.board);
      if(bp && (bp.hasPours || bp.count > 0 || bp.hasPolygons))return false;
      if(!boards.has(inst.board))boards.set(inst.board,globalThis.WaffleJournal?.documentItems(inst.board,projection.project)?.byId);
      const source=boards.get(inst.board)?.get(owner.id);
      if(!source)return false;
      updates.push([prior.item,occurrenceItem(source,inst,defs,nextDefs)]);
      if(source.kind==="part" && source.def)nextDefs.set(source.def,defs.get(source.def));
    }
    if(projection.mirrored){
      for(const [id,def] of nextDefs)if(def)projection.defs.set(id,def);else projection.defs.delete(id);
    }else projection.defs=defs;
    for(const [before,after] of updates){
      for(const key of Object.keys(before))if(!Object.hasOwn(after,key))delete before[key];
      Object.assign(before,after);
    }
    return true;
  }
  // The editor keeps its projected item identities across a local source edit.
  // Keyed per project (WeakMap<project, WeakMap<doc, entry>>) so host and foreign projects never collide.
  const views = new WeakMap();
  const viewsFor = project => {
    let byDoc = views.get(project);
    if (!byDoc) views.set(project, byDoc = new WeakMap());
    return byDoc;
  };
  const q4 = v => typeof v === "number" ? Math.round(v * 1e4) | 0 : 0;
  const intBuf = new Int32Array(512);
  let intN = 0;
  const flushInt = (fnv, h) => { if (!intN) return h; const n = intN; intN = 0; return fnv(intBuf.subarray(0, n), h); };
  const pushInt = (fnv, h, v) => { if (intN === intBuf.length) h = flushInt(fnv, h); intBuf[intN++] = v | 0; return h; };
  const pushStr = (fnv, h, s) => typeof s === "string" ? fnv(s, flushInt(fnv, h)) : h;
  function hashPoly(fnv, h, pts) {
    if (!Array.isArray(pts) || !pts.length) return h;
    h = pushInt(fnv, h, pts.length);
    for (let m = 0; m < pts.length; m++) { const q = pts[m]; h = pushInt(fnv, pushInt(fnv, h, q4(q[0])), q4(q[1])); }
    return flushInt(fnv, h);
  }
  function hashVal(fnv, h, v, depth = 0) {
    if (v == null) return pushInt(fnv, h, 1);
    const t = typeof v;
    if (t === "number") return pushInt(fnv, h, q4(v));
    if (t === "string") return fnv(v, flushInt(fnv, h));
    if (t === "boolean") return pushInt(fnv, h, v ? 3 : 2);
    if (t !== "object" || depth > 5) return h;
    if (Array.isArray(v)) {
      h = pushInt(fnv, h, v.length);
      for (let m = 0; m < v.length; m++) h = hashVal(fnv, h, v[m], depth + 1);
      return h;
    }
    for (const key in v) if (Object.hasOwn(v, key)) h = hashVal(fnv, fnv(key, flushInt(fnv, h)), v[key], depth + 1);
    return h;
  }
  function itemsDigest(items) {
    const fnv = globalThis.WaffleGeometry.fnv1a, PB = globalThis.WafflePackedBoard;
    intN = 0;
    let h = fnv([items.length | 0]);
    for (let k = 0; k < items.length; k++) {
      const i = items[k];
      if (PB?.is?.(i)) {
        h = pushInt(fnv, pushInt(fnv, pushInt(fnv, h, PB.boardId(i)), PB.revision(i)), PB.slot(i));
        continue;
      }
      const pts = Array.isArray(i.points) ? i.points : null;
      const flags = (i.mirror ? 1 : 0) | (i.plated === false ? 2 : i.plated ? 4 : 0) | (i.dnp ? 8 : 0) |
        (i.shelved ? 16 : 0) | (i.cutout ? 32 : 0) | (i.fill ? 64 : 0) | (i.closed ? 128 : 0) | (i.holeOnly ? 256 : 0);
      h = pushInt(fnv, h, flags);
      if (typeof i.x === "number") h = pushInt(fnv, h, q4(i.x));
      if (typeof i.y === "number") h = pushInt(fnv, h, q4(i.y));
      if (typeof i.angle === "number") h = pushInt(fnv, h, q4(i.angle));
      if (typeof i.width === "number") h = pushInt(fnv, h, q4(i.width));
      if (typeof i.diameter === "number") h = pushInt(fnv, h, q4(i.diameter));
      if (typeof i.drill === "number") h = pushInt(fnv, h, q4(i.drill));
      if (typeof i.w === "number") h = pushInt(fnv, h, q4(i.w));
      if (typeof i.h === "number") h = pushInt(fnv, h, q4(i.h));
      if (typeof i.r === "number") h = pushInt(fnv, h, q4(i.r));
      if (typeof i.size === "number") h = pushInt(fnv, h, q4(i.size));
      if (typeof i.slotLength === "number") h = pushInt(fnv, h, q4(i.slotLength));
      if (typeof i.slotAngle === "number") h = pushInt(fnv, h, q4(i.slotAngle));
      if (pts) h = hashPoly(fnv, h, pts);
      h = pushStr(fnv, h, i.id); h = pushStr(fnv, h, i.kind); h = pushStr(fnv, h, i.layer);
      h = pushStr(fnv, h, i.fromLayer); h = pushStr(fnv, h, i.toLayer); h = pushStr(fnv, h, i.net);
      h = pushStr(fnv, h, i.shape); h = pushStr(fnv, h, i.text); h = pushStr(fnv, h, i.ref);
      h = pushStr(fnv, h, i.value); h = pushStr(fnv, h, i.def); h = pushStr(fnv, h, i.footprintName);
      if (i.arc) h = hashVal(fnv, h, i.arc);
      if (i.parameters) h = hashVal(fnv, h, i.parameters);
      if (i.boardLabels) h = hashVal(fnv, h, i.boardLabels);
      if (i.designator) h = hashVal(fnv, h, i.designator);
      if (i.pinNets) h = hashVal(fnv, h, i.pinNets);
      if (i.padStack) h = hashVal(fnv, h, i.padStack);
      if (i.poly) h = hashVal(fnv, h, i.poly);
      if (i.regionShape) h = hashVal(fnv, h, i.regionShape);
    }
    return flushInt(fnv, h);
  }
  function foreignStamp(project, doc, boards, snapshot, active) {
    const fnv = globalThis.WaffleGeometry.fnv1a;
    const out = [project.library, project.library?.length ?? -1, project.documents, project.documents?.length ?? -1,
      project.parameters, project.rules, project.activeVariant, doc.name, JSON.stringify(doc.panel)];
    if (!boards.length) {
      for (const d of project.documents || []) if (d.kind === "pcb") out.push(d);
      return out;
    }
    const J = globalThis.WaffleJournal;
    for (const board of boards) {
      if (!project.documents?.includes(board)) return null;
      const v = J?.documentVersions?.(board, project, true) ?? (active?.documents?.includes?.(board) ? J?.documentVersions?.(board, active, true) : null);
      const itemTag = v ? `${v.floor}:${v.items}:${v.pours}:${v.outer}:${v.library}:${v.parameters}:${v.project}`
        : (snapshot || Object.isFrozen(board.items)) ? "frozen" : itemsDigest(board.items);
      out.push(board, board.name, board.rules, board.outline, board.outline?.length ?? -1,
        hashPoly(fnv, 0, board.outline), board.boardShape, board.stackup, board.pcbDrawing, board.pcbDrawing?.pours,
        board.pcbDrawing?.pours?.length ?? -1, board.sourcePourSignature, board.items, board.items.length, itemTag);
    }
    return out;
  }
  const sameStamp = (a, b, snapshot) => a && b && a.length === b.length && a.every((v, k) => Object.is(v, b[k]) || snapshot && b[k] === "frozen");
  function bindGeometry(doc,geometry) {
    const host=globalThis.WaffleNavHost, active=host?.project?.(), projected=active && views.get(active)?.get(doc);
    if(projected && !projected.geometry && projected.project===active && geometry?.revision.rootId===doc.id && projected.rev===host?.revision?.()){
      projected.geometry=geometry;projected.revision=geometry.revision;projected.provider=globalThis.WaffleResolvedGeometry;
    }
  }
  function view(doc, defs, project, opts) {
    const host=globalThis.WaffleNavHost, active=host?.project?.();
    if(project===undefined)project=A().projectOf?.(doc) || globalThis.WaffleSignals?.projectOf?.(doc) || (active?.documents?.includes?.(doc) ? active : null);
    if(!project)return null;
    const isHost=active===project, rev=isHost ? host?.revision?.() : undefined, snapshot=!isHost && !!opts?.snapshot;
    const byDoc=viewsFor(project), prior=byDoc.get(doc), provider=globalThis.WaffleResolvedGeometry;
    const sameLib=prior?.library===project.library && prior.libraryLength===(project.library?.length ?? -1);
    const same=prior?.project===project && prior.parameters===doc.panel;
    defs ||= same && sameLib ? prior.sourceDefs : defsOf(project);
    const stamp=!isHost && same && prior.sourceDefs===defs && prior.stamp ? foreignStamp(project, doc, prior.boards, snapshot, active) : null;
    const unchanged=same && prior.sourceDefs===defs && (isHost ? prior.isHost && Number.isFinite(rev) && prior.rev===rev : !!stamp && sameStamp(prior.stamp, stamp, snapshot));
    if(unchanged && prior.provider===provider)return prior.doc;
    try{
      const geometry=isHost ? host.boardGeometry?.(doc) : null, revision=geometry?.revision;
      const from=same && isHost && prior.isHost ? prior.revision : null;
      const delta=from && revision!==from ? geometry?.changes(from) : null;
      const reuse=unchanged || same && isHost && prior.isHost && poursUnchanged(prior) && (from && from === revision || delta && updateProjection(prior,delta,defs));
      const next=reuse?prior:projectionOf(flatten(project,doc,defs,{canvas:true}).doc);
      if(reuse && !next.mirrored)next.defs=defs;
      const boards=reuse ? prior.boards : [...new Set([...(next.instances?.values() || [])].map(i => i.board))];
      const nextStamp=isHost ? null : (stamp && reuse ? stamp : foreignStamp(project, doc, boards, snapshot, active));
      Object.assign(next,{rev,isHost,project,library:project.library,libraryLength:project.library?.length ?? -1,parameters:doc.panel,sourceDefs:defs,provider,geometry,revision,deltaFrom:from,delta,boards,stamp:nextStamp});
      byDoc.set(doc,next);
      return next.doc;
    }catch(e){
      const fallback={id:doc.id+":view",kind:"pcb",name:doc.name,grid:1,items:[],outline:[],notes:[String(e.message)]};
      A().bindProjectOwner?.(fallback, project, {derived: true});
      return fallback;
    }
  }
  // STEP (or glTF) of the whole panel through step-export.js.
  function stepInput(project, panel, options) {
    const {doc, defs, layout:G} = flatten(project, panel, null, options);
    requireSources(G.errors);
    const stepDoc = {...doc};
    const documents = [...project.documents.filter(d => d.kind !== "panel"), stepDoc];
    const flatProject = {...project, library:[...defs.values()], documents};
    WaffleCopper.inheritCopper(stepDoc, doc, project, flatProject);
    A().bindProjectOwner?.(stepDoc, flatProject, {derived: true});
    return {project: flatProject, doc: stepDoc};
  }
  function step(project, ref, options = {}) {
    const S = globalThis.WaffleSTEP || fail("3D export is not loaded.");
    const {project:flat, doc} = stepInput(project, panelOf(project, ref), options);
    const r = S.build(flat, doc, options);
    return {...r, name: r.name.replace(/^[^.]*/, baseName(doc.name))};
  }

  // ------------------------------------------------------------------ fab limits
  function profileFor(project, doc, id, G, flex = false) {
    const FP = globalThis.WaffleFabProfiles, P = G?.params || normalize(doc.panel);
    const board = G ? G.instances[0]?.board : firstBoard(project, P);
    const pid = flex ? "Flex" : id || P.fabProfile || FP?.ofBoard(board)?.id || FP?.ofHouse(board, "JLCPCB", defsOf(project)).id;
    let prof = null;
    if (!flex) try { prof = FP?.get?.(pid) || null; } catch { prof = null; }
    const own = FP?.panelRules?.(prof || pid), rules = {...GENERIC, ...own};
    return {profile: prof, id: prof?.id || pid, general: !own, rules: {...rules, edgeClearance: prof?.edgeClearance ?? rules.edgeClearance, minHole: prof?.minHole ?? .3, silkHeight: prof?.silkHeight ?? .8}};
  }

  // ------------------------------------------------------------------ geometry helpers for checks
  // Panel checks use capsules along the shared centerlines and land outlines.
  function copperShapes(model) {
    const C = WaffleGeometryCurves, L = WaffleResolvedLand, tolerance = .002;
    const out = [], copper = new Set(model.stack);
    let sid = 0;
    for (const [layer, list] of model.layers) {
      if (!copper.has(layer)) continue;
      for (const f of list) {
        sid++;
        const net = f.net || "";
        if (f.t === "stroke") {
          const points = f.arc ? C.flatten([C.arcEdge(f.arc)], tolerance) : f.points;
          for (const {a,b} of C.lineEdges(points)) out.push({a,b,r:f.width/2,net,layer,sid});
        } else if (f.t === "flash" && f.pad) {
          const g = f.pad;
          if (g.shape === "circle" || g.shape === "obround") {
            const {core,r} = L.core(g,f.at), [a,b=a] = core;
            out.push({a,b,r,net,layer,pad:true,sid});
          } else {
            const pts = F().padOutline(g).map(p => A().world(p, {x: f.at[0], y: f.at[1], angle: g.angle || 0}));
            for (let i = 0; i < pts.length; i++) out.push({a: pts[i], b: pts[(i + 1) % pts.length], r: 0, net, layer, pad: true, sid});
          }
        } else if (f.t === "region" || f.t === "pour") {
          const rings = f.t === "pour" ? f.rings.map(r => { const p = []; for (let i = 0; i + 1 < r.length; i += 2) p.push([r[i], r[i + 1]]); return p; }) : [f.points, ...(f.holes || [])];
          for (const ring of rings) for (let i = 0; i < ring.length; i++) out.push({a: ring[i], b: ring[(i + 1) % ring.length], r: 0, net, layer, edge: true, sid});
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ components against tabs and V-score
  // Per board (board coordinates): component boxes (courtyard, else the footprint's extent) and
  // edge features (pads within reach of the outline: edge connectors, gold fingers, castellations).
  function features(board, defs) {
    const parts = [], edge = [], poly = boardInfo(board, defs).poly;
    let polyIdx = null;
    if (poly.length >= 48 && globalThis.WaffleSpatial?.create) {
      const edges = poly.map((a, i) => {
        const b = poly[(i + 1) % poly.length];
        return {a, b, box: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]};
      });
      polyIdx = globalThis.WaffleSpatial.create(edges, e => e.box);
    }
    const near = polyIdx
      ? (c, rad) => {
        const lim = rad + .3, q = lim + Math.max(1e-9, (Math.abs(c[0]) + Math.abs(c[1]) + lim) * 1e-12);
        return polyIdx.query([c[0] - q, c[1] - q, c[0] + q, c[1] + q]).some(e => A().nearSegment(c, e.a, e.b) <= lim);
      }
      : (c, rad) => { for (let i = 0; i < poly.length; i++) if (A().nearSegment(c, poly[i], poly[(i + 1) % poly.length]) <= rad + .3) return true; return false; };
    const padAt = (pad, item, ref) => {
      if (pad.drill > 0 && pad.plated === false) return;
      const c = item ? A().world([pad.x || 0, pad.y || 0], item) : [pad.x, pad.y], rad = Math.max(pad.w || 0, pad.h || 0, pad.drill || 0) / 2;
      if (rad > 0 && near(c, rad)) edge.push({ref, box: [c[0] - rad, c[1] - rad, c[0] + rad, c[1] + rad]});
    };
    for (const i of board.items) {
      if (i.kind === "pad" && fin(i.x) && fin(i.y)) { padAt(i, null, i.number ? "pad " + i.number : "pad"); continue; }
      if (i.kind !== "part") continue;
      const def = defs.get(i.def), fp = A().placedFootprint(defs, i, board);
      if (!fp) continue;
      const court = Array.isArray(fp.courtyard) ? fp.courtyard.filter(q => Array.isArray(q)) : [];
      let local = court.length >= 3 ? court : null;
      if (!local) { try { local = A().symbolPoints(fp); } catch { local = null; } }
      const b = local?.length ? A().bounds(local) : null;
      if (b) parts.push({ref: i.ref || "?", box: A().bounds([[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]].map(q => A().world(q, i)))});
      for (const pad of fp.pads || []) padAt(pad, i, (i.ref || "?") + "." + (pad.number ?? ""));
    }
    const fid = board.items.some(i => i.kind === "part" && (/^FID/i.test(i.ref || "") || /fiducial/i.test(defs.get(i.def)?.name || "")));
    return {parts, edge, fiducials: fid};
  }
  const boxXf = (b, inst) => A().bounds([[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]].map(inst.T));
  const boxGap = (a, b) => Math.hypot(Math.max(0, a[0] - b[2], b[0] - a[2]), Math.max(0, a[1] - b[3], b[1] - a[3]));
  const overlaps = (a, b) => a[0] < b[2] - 1e-6 && b[0] < a[2] - 1e-6 && a[1] < b[3] - 1e-6 && b[1] < a[3] - 1e-6;
  function partChecks(project, G, defs, rules, name, add) {
    const per = new Map(), list = [], mkIdx = arr => arr.length > 16 && globalThis.WaffleSpatial?.create ? globalThis.WaffleSpatial.create(arr, e => e.box) : null;
    for (const inst of G.instances) {
      if (!per.has(inst.board)) per.set(inst.board, features(inst.board, defs));
      const f = per.get(inst.board);
      const parts = f.parts.map(x => ({ref: x.ref, box: boxXf(x.box, inst)}));
      const edge = f.edge.map(x => ({ref: x.ref, box: boxXf(x.box, inst)}));
      let partsBox = null;
      if (parts.length) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const p of parts) { if (p.box[0] < x0) x0 = p.box[0]; if (p.box[1] < y0) y0 = p.box[1]; if (p.box[2] > x1) x1 = p.box[2]; if (p.box[3] > y1) y1 = p.box[3]; }
        partsBox = [x0, y0, x1, y1];
      }
      list.push({inst, parts, edge, partsBox, partIdx: null, edgeIdx: null});
    }
    const byIndex = new Map(list.map(x => [x.inst.index, x]));
    const partsOf = (x, q) => {
      if (x.parts.length <= 16 || !globalThis.WaffleSpatial?.create) return x.parts;
      return (x.partIdx ??= mkIdx(x.parts)).query(q);
    };
    const edgesOf = (x, q) => {
      if (x.edge.length <= 16 || !globalThis.WaffleSpatial?.create) return x.edge;
      return (x.edgeIdx ??= mkIdx(x.edge)).query(q);
    };
    const label = (x, ref) => "board " + x.inst.index + " " + ref;
    // Tabs on edge connectors (error) or next to components (warning).
    let close = 0, first = null;
    const tClr = rules.tabPartClearance, tQ = Math.max(0, tClr) + 1e-6;
    for (const t of G.tabs) {
      const sides = [byIndex.get(t.instance), typeof t.to === "number" ? byIndex.get(t.to) : null].filter(Boolean);
      for (const x of sides) {
        const pad = edgesOf(x, [t.rect[0] - .5 - 1e-6, t.rect[1] - .5 - 1e-6, t.rect[2] + .5 + 1e-6, t.rect[3] + .5 + 1e-6])
          .find(e => overlaps([e.box[0] - .5, e.box[1] - .5, e.box[2] + .5, e.box[3] + .5], t.rect));
        if (pad) add("error", "tab-edge-connector", "A tab lands on the edge connector or castellation " + label(x, pad.ref) + ": move the tab (drag it on the canvas) so the edge stays clean.", [(t.rect[0] + t.rect[2]) / 2, (t.rect[1] + t.rect[3]) / 2]);
        const part = partsOf(x, [t.rect[0] - tQ, t.rect[1] - tQ, t.rect[2] + tQ, t.rect[3] + tQ]).find(p => boxGap(p.box, t.rect) < tClr - 1e-6);
        if (part) { close++; first ??= {t, x, part}; }
      }
    }
    if (close) add("warning", "tab-component", [close + " tab" + (close === 1 ? " is" : "s are") + " within ", tClr, " of a component (first: " + label(first.x, first.part.ref) + "); breaking the tab stresses it. Drag the tab along the edge."], [(first.t.rect[0] + first.t.rect[2]) / 2, (first.t.rect[1] + first.t.rect[3]) / 2]);
    // V-score through or near components.
    const vClr = rules.vScorePartClearance, vQ = Math.max(0, vClr) + 1e-6;
    for (const l of G.vlines) {
      const k = l.axis === "x" ? 0 : 1;
      for (const x of list) {
        if (!x.partsBox || l.at < x.partsBox[k] - vQ || l.at > x.partsBox[k + 2] + vQ) continue;
        const cands = partsOf(x, l.axis === "x" ? [l.at - vQ, x.partsBox[1] - 1, l.at + vQ, x.partsBox[3] + 1] : [x.partsBox[0] - 1, l.at - vQ, x.partsBox[2] + 1, l.at + vQ]);
        for (const p of cands) {
          const lo = p.box[k], hi = p.box[k + 2], d = l.at < lo ? lo - l.at : l.at > hi ? l.at - hi : -1;
          const at = l.axis === "x" ? [l.at, (p.box[1] + p.box[3]) / 2] : [(p.box[0] + p.box[2]) / 2, l.at];
          if (d < 0) add("error", "vscore-component", ["The V-score line at " + l.axis.toUpperCase() + " ", l.axis === "x" ? l.at : G.H - l.at, " runs through " + label(x, p.ref) + "."], at);
          else if (d < vClr - 1e-6) add("warning", "vscore-component", [label(x, p.ref) + " is ", d, " from the V-score line at " + l.axis.toUpperCase() + " ", l.axis === "x" ? l.at : G.H - l.at, "; keep ", vClr, " for " + name + "."], at);
        }
      }
    }
    // Components overhanging their board into a neighbour or a rail.
    const instIdx = G.instances.length > 24 && globalThis.WaffleSpatial?.create ? globalThis.WaffleSpatial.create(G.instances, o => o.box) : null;
    for (const x of list) for (const p of x.parts) {
      const b = x.inst.box;
      if (p.box[0] >= b[0] - .01 && p.box[1] >= b[1] - .01 && p.box[2] <= b[2] + .01 && p.box[3] <= b[3] + .01) continue;
      const hit = (instIdx ? instIdx.query(p.box) : G.instances).find(o => o !== x.inst && overlaps(o.box, p.box)) || G.rails.find(r => overlaps(r.rect, p.box));
      const over = r4(Math.max(b[0] - p.box[0], b[1] - p.box[1], p.box[2] - b[2], p.box[3] - b[3]));
      if (hit) add("error", "part-overhang", [label(x, p.ref) + " overhangs its board by ", over, " into " + (hit.index ? "board " + hit.index : "the " + hit.side + " rail") + ". Increase the spacing or rotate the board."], [(p.box[0] + p.box[2]) / 2, (p.box[1] + p.box[3]) / 2]);
      else add("info", "part-overhang", [label(x, p.ref) + " overhangs its board edge by ", over, " into the routing gap."], [(p.box[0] + p.box[2]) / 2, (p.box[1] + p.box[3]) / 2]);
    }
    for (const [b, f] of per) if (!f.fiducials && f.parts.length) add("info", "local-fiducials", b.name + " has no fiducials of its own (FID1…); the panel's global fiducials are on the rails. Add 2–3 per board for fine-pitch parts.");
  }

  // What a panel of flexible boards needs besides: its frame, its tabs and the room between the boards.
  function flexChecks(G, modelOf, rules, name, add) {
    const P = G.params, [lo, hi] = rules.tabWidth, [mw, mh] = rules.minPanel;
    if (Math.min(G.W, G.H) < Math.min(mw, mh) - 1e-6 || Math.max(G.W, G.H) < Math.max(mw, mh) - 1e-6) add("warning", "panel-size", ["The panel is ", G.W, " x ", G.H, ", smaller than ", mw, " x ", mh, " for " + name + "."]);
    if (G.tabs.length && (P.tabs.width < lo - 1e-6 || P.tabs.width > hi + 1e-6)) add("warning", "flex-tab", ["Tabs are ", P.tabs.width, " wide; " + name + " wants ", lo, " to ", hi, "."]);
    const steel = G.instances.some(i => modelOf(i.board).flex?.resolved.stiffeners.some(s => /steel/i.test(s.material || ""))), need = steel ? rules.routeGapSteel : rules.routeGap;
    const gap = Math.min(...(G.mixed ? G.gaps.filter(g => g.cut !== "vscore").map(g => g.width) : [G.spacingX, G.spacingY]));
    if (G.routed && gap < need - 1e-6) add("warning", "route-gap", ["Board spacing ", gap, " is below the ", need, " " + (steel ? "that boards with steel stiffeners need" : "gap") + " for " + name + "."]);
    if (G.rails.length < 4) add("warning", "flex-frame", "Flexible boards need a stiff panel: turn on the rails of all four sides for " + name + ".");
  }

  // ------------------------------------------------------------------ panel check
  function check(project, ref, options = {}) {
    const doc = panelOf(project, ref), defs = defsOf(project);
    const G = layout(project, doc, defs, options), P = G.params, out = [];
    const add = (level, code, message, at) => out.push(Waffle.units.record({level, code, message, ...(at ? {at: at.map(r4)} : {})}, "message")), said = x => x.said?.message || x.message;
    for (const w of G.warnings) add("warning", "board", w);
    for (const e of G.errors) add("error", e.code, said(e));
    if (!G.instances.length) return {items: out, profile: profileFor(project, doc, options.fabProfile, G).id, approximate: true, note: APPROX, size: [G.W, G.H]};
    let blocked = G.errors.length > 0, modelOf = null;
    try { const r = boardProblems(project, G, options); modelOf = r.modelOf; for (const e of r.problems) add("error", e.code, said(e)); for (const w of r.warnings) add("warning", w.code, said(w)); blocked ||= r.problems.length > 0; }
    catch (e) { add("warning", "analyse", "The boards could not be analysed: " + e.message); blocked = true; }
    const flex = !!modelOf?.(G.instances[0].board).physicalStack?.main?.flex, {rules, general, id: profileId, profile} = profileFor(project, doc, options.fabProfile, G, flex);
    const maker = (profile?.short || rules.short || profileId) + " (approximate)", name = general ? "a typical fab (approximate)" : maker;
    if (general) add("info", "profile", "Waffle has no panel limits for " + (profile?.name || profileId) + ". The panel was checked against those of a typical fab instead.");
    const [mw, mh] = rules.maxPanel || [Infinity, Infinity];
    if (Math.max(G.W, G.H) > Math.max(mw, mh) + 1e-6 || Math.min(G.W, G.H) > Math.min(mw, mh) + 1e-6)
      add("error", "panel-size", ["The panel is ", G.W, " x ", G.H, ", larger than ", mw, " x ", mh, " for " + name + "."]);
    if (flex) flexChecks(G, modelOf, rules, name, add);
    if (G.scored) {
      const [vw, vh] = rules.vScoreMinPanel || [0, 0];
      if (Math.min(G.W, G.H) < Math.min(vw, vh) - 1e-6 || Math.max(G.W, G.H) < Math.max(vw, vh) - 1e-6)
        add("error", "vscore-panel-size", ["V-score panels need at least ", vw, " x ", vh, " for " + name + "; this panel is ", G.W, " x ", G.H, ". Add rails or boards, or use tab routing."]);
      const sorted = {x: G.vlines.filter(l => l.axis === "x").map(l => l.at), y: G.vlines.filter(l => l.axis === "y").map(l => l.at)};
      for (const k of ["x", "y"]) for (let i = 1; i < sorted[k].length; i++) if (sorted[k][i] - sorted[k][i - 1] < rules.vScoreLineGap - 1e-6)
        add("warning", "vscore-gap", ["Parallel V-score lines ", sorted[k][i] - sorted[k][i - 1], " apart; " + name + " wants at least ", rules.vScoreLineGap, ". Use 0 spacing or at least ", rules.vScoreLineGap, "."]);
    }
    // Routed gaps: all of them, or (with V-score gaps beside them) the ones that are routed.
    const routedWidths = G.mixed ? [...new Set(G.gaps.filter(g => g.cut !== "vscore").map(g => g.width))] : [G.spacing];
    if (G.routed) {
      if (!flex && Math.min(...routedWidths) < rules.routeGap - 1e-6) add("warning", "route-gap", ["Board spacing ", Math.min(...routedWidths), " is below the ", rules.routeGap, " routing gap for " + name + "."]);
      if ((P.tabs.perEdge > 0 || P.tabs.manual) && !G.tabs.length) add("error", "no-tabs", "No tab could be placed: check the spacing and the rails.");
      if (P.tabs.hole > 0) {
        const web = P.tabs.pitch - P.tabs.hole;
        if (web < rules.minWeb - 1e-6) add("error", "bite-web", ["Mouse-bite holes ", P.tabs.hole, " at ", P.tabs.pitch, " pitch leave ", web, " between holes; " + name + " wants at least ", rules.minWeb, "."]);
        if (P.tabs.hole < rules.minHole - 1e-6) add("error", "bite-hole", ["Mouse-bite holes of ", P.tabs.hole, " are below the ", rules.minHole, " minimum hole for " + maker + "."]);
        if (P.tabs.hole >= P.tabs.width) add("error", "bite-tab", "Mouse-bite holes are as wide as the tab.");
      } else if (!flex && G.tabs.length) add("info", "solid-tabs", "Tabs have no mouse-bite holes: boards must be cut out.");
      for (const s of G.skipped) add("warning", "tab-fit", ["Board " + s.index + " " + s.side + " edge: ", s.reason, "."]);
    }
    if (P.mill && G.routed) {
      const gaps = (G.mixed ? routedWidths : [G.spacingX, G.spacingY]).filter(v => v > 0), min = gaps.length ? Math.min(...gaps) : 0;
      if (min && P.mill.radius * 2 > min + 1e-6) add("error", "mill-gap", ["A ", P.mill.radius * 2, " routing bit does not fit the ", min, " gap between boards. Widen the spacing or lower the mill radius."]);
    }
    partChecks(project, G, defs, rules, name, add);
    if ((P.fiducials.enabled || P.tooling.enabled || P.text.enabled) && !G.rails.length) add("warning", "no-rails", "Fiducials, tooling holes and text need rails.");
    if (G.rails.length && P.rails.width < Math.max(P.fiducials.enabled ? P.fiducials.opening + 1 : 0, P.tooling.enabled ? P.tooling.diameter + 1.5 : 0, 3))
      add("warning", "rail-width", ["Rails of ", P.rails.width, " are narrow for the fiducials and tooling holes; ", 5, " is usual."]);
    if (G.texts.length && G.texts[0].size < rules.silkHeight - 1e-6) add("warning", "text-height", ["Rail text ", G.texts[0].size, " is below the ", rules.silkHeight, " silkscreen height for " + maker + "."]);
    // Copper against V-score lines and mouse-bite holes.
    if (!blocked && (G.vlines.length || G.bites.length)) {
      let model = null;
      // The layout and board models above are the ones a panel output is made from.
      try { model = analyse(project, doc, options, {doc, layout: G, modelOf}); } catch (e) { add("warning", "analyse", "Copper could not be checked: " + e.message); }
      if (model) {
        // Copper in the spatial grid by its capsule box: a shape outside a query box grown by the
        // clearance is farther than the clearance, and hits come back in shape order.
        const shapes = copperShapes(model), grid = WaffleSpatial.create(shapes, s => [Math.min(s.a[0], s.b[0]) - s.r, Math.min(s.a[1], s.b[1]) - s.r, Math.max(s.a[0], s.b[0]) + s.r, Math.max(s.a[1], s.b[1]) + s.r]);
        const around = (a, b, m) => grid.query([Math.min(a[0], b[0]) - m, Math.min(a[1], b[1]) - m, Math.max(a[0], b[0]) + m, Math.max(a[1], b[1]) + m]);
        for (const l of G.vlines) {
          let min = Infinity, at = null;
          for (const s of around(l.a, l.b, rules.vScoreClearance)) {
            const d = WaffleGeometry.segmentDistance(s.a, s.b, l.a, l.b) - s.r;
            if (d < min) { min = d; at = l.axis === "x" ? [l.at, s.a[1]] : [s.a[0], l.at]; }
          }
          if (min < rules.vScoreClearance - 1e-6) add("error", "vscore-copper", ["Copper ", Math.max(0, min), " from the V-score line at " + l.axis.toUpperCase() + " ", l.axis === "x" ? l.at : G.H - l.at, "; keep ", rules.vScoreClearance, " for " + name + "."], at);
        }
        let near = 0, worst = Infinity, where = null;
        for (const b of G.bites) {
          for (const s of around(b.at, b.at, rules.edgeClearance + b.d / 2)) {
            const d = A().nearSegment(b.at, s.a, s.b) - s.r - b.d / 2;
            if (d < rules.edgeClearance - 1e-6) { near++; if (d < worst) { worst = d; where = b.at; } break; }
          }
        }
        if (near) add("warning", "bite-copper", [near + " mouse-bite hole" + (near === 1 ? " is" : "s are") + " closer than ", rules.edgeClearance, " to copper (closest ", Math.max(0, worst), "). Move the tabs or the copper."], where);
      }
    }
    return {items: out, profile: profileId, approximate: true, note: APPROX, size: [G.W, G.H], boards: G.instances.length, tabs: G.tabs.length, bites: G.bites.length, vlines: G.vlines.length};
  }

  // ------------------------------------------------------------------ order notes
  // Short notes for the fab's order form, derived from the board (and panel). Approximate.
  // Smallest gap between copper of two different nets on one layer (pads, tracks, vias, regions
  // and pours). Objects without a net are left out, as DRC's clearance rule does by default.
  // {min, touching} with min null when nothing qualifies.
  function minSpace(model) {
    const shapes = copperShapes(model).filter(s => s.net), cell = 1, grid = new Map();
    if (shapes.length > 200000) return {min: null, touching: 0};
    const from = new Float64Array(shapes.length * 2);
    shapes.forEach((s, i) => {
      const x0 = Math.floor((Math.min(s.a[0], s.b[0]) - s.r) / cell), x1 = Math.floor((Math.max(s.a[0], s.b[0]) + s.r) / cell);
      const y0 = Math.floor((Math.min(s.a[1], s.b[1]) - s.r) / cell), y1 = Math.floor((Math.max(s.a[1], s.b[1]) + s.r) / cell);
      from[2 * i] = x0 - 1; from[2 * i + 1] = y0 - 1;
      for (let x = x0 - 1; x <= x1; x++) for (let y = y0 - 1; y <= y1; y++) { const k = s.layer + "|" + x + "," + y; if (!grid.has(k)) grid.set(k, {x, y, list: []}); grid.get(k).list.push(i); }
    });
    let best = Infinity, touching = 0;
    // Two shapes can share many cells. The first of them, in both directions, measures the pair.
    for (const {x, y, list} of grid.values()) for (let p = 0; p < list.length; p++) for (let q = p + 1; q < list.length; q++) {
      const i = list[p], j = list[q], a = shapes[i], b = shapes[j];
      if (a.net === b.net || a.sid === b.sid) continue;
      if (Math.max(from[2 * i], from[2 * j]) !== x || Math.max(from[2 * i + 1], from[2 * j + 1]) !== y) continue;
      const d = WaffleGeometry.segmentDistance(a.a, a.b, b.a, b.b) - a.r - b.r;
      if (d <= 1e-6) touching++; else if (d < best) best = d;
    }
    return {min: Number.isFinite(best) ? best : null, touching};
  }
  function facts(project, board, model) {
    const defs = model.defs, f = {board: board.name, layers: model.stack.length};
    const ext = model.extents; f.size = [r4(ext[2] - ext[0]), r4(ext[3] - ext[1])];
    const stack = model.stackStored ? model.physicalStack : null, t = stack ? WaffleStackup.thickness(board, defs, stack) : null;
    f.thickness = t > 0 ? r4(t) : null;
    const outer = stack?.layers.find(l => l.key === model.stack[0]);
    f.outerCopperOz = outer?.thickness > 0 ? r4(outer.thickness / .035) : null;
    const widths = board.items.filter(i => i.kind === "track" && i.width > 0 && model.stack.includes(i.layer)).map(i => i.width);
    f.minTrack = widths.length ? r4(Math.min(...widths)) : null;
    const sp = minSpace(model); f.minSpace = sp.min == null ? null : r4(sp.min); f.touching = sp.touching;
    const holes = model.drills.filter(h => !h.backdrill).map(h => h.d);
    f.minHole = holes.length ? r4(Math.min(...holes)) : null;
    const vias = model.drills.filter(h => h.via && !h.backdrill).map(h => h.d);
    f.minViaDrill = vias.length ? r4(Math.min(...vias)) : null;
    // Castellated: plated holes whose centre is on (or within the hole radius of) the board edge.
    const ring = model.outline;
    let cast = 0;
    if (ring?.length >= 3) for (const h of model.drills) if (h.plated && !h.via) {
      let d = Infinity; for (let i = 0; i < ring.length; i++) d = Math.min(d, A().nearSegment(h.at, ring[i], ring[(i + 1) % ring.length]));
      if (d <= h.d / 2 + 1e-3) cast++;
    }
    f.castellated = cast;
    let imp = false, profiles = 0;
    try {
      const rules = globalThis.WaffleRules?.effective?.(board, project);
      imp = !!rules?.list?.some(r => r.enabled !== false && r.impedanceProfile);
      profiles = globalThis.WaffleStackup?.stored?.(board)?.impedanceProfiles?.length || 0;
    } catch { imp = false; }
    f.impedance = imp; f.impedanceProfiles = profiles;
    f.bottomParts = model.parts.some(p => p.side === "Bottom");
    f.topParts = model.parts.some(p => p.side !== "Bottom");
    f.parts = WafflePickAndPlace.fittedPlacements(model).length;
    return f;
  }
  // The panel's facts from those of each of its boards: the tightest value of any, and the parts of every instance.
  function panelFacts(G, own) {
    const all = [...own.values()], least = key => { const v = all.map(f => f[key]).filter(x => x != null); return v.length ? Math.min(...v) : null; };
    const sum = key => all.reduce((n, f) => n + f[key], 0), placed = G.instances.map(i => ({mirror: i.mirror, ...own.get(i.board)}));
    return {...all[0], minTrack: least("minTrack"), minSpace: least("minSpace"), touching: sum("touching"), minHole: least("minHole"), minViaDrill: least("minViaDrill"),
      castellated: sum("castellated"), impedance: all.some(f => f.impedance), impedanceProfiles: sum("impedanceProfiles"),
      bottomParts: placed.some(f => f.mirror ? f.topParts : f.bottomParts), topParts: placed.some(f => f.mirror ? f.bottomParts : f.topParts),
      parts: placed.reduce((n, f) => n + f.parts, 0)};
  }
  // With the name the fab asks for the layer, where it has names (fab-profiles.js) and makes that thickness.
  const stiffenerName = (s, made) => {
    const m = made?.find(x => x.material.test(s.material || ""));
    return !m ? "" : m.mm.some(t => Math.abs(t - s.thickness) < 5e-4) ? ", layer name " + m.code + s.side[0].toLowerCase() + "_" + s.thickness.toFixed(3).replace(/0{1,2}$/, "") : ", not a thickness the fab lists (" + m.mm.join(", ") + " mm)";
  };
  const stiffenerFacts = (R, made) => R.stiffeners.map((s, i) => ("Stiffener S" + (i + 1) + ":").padEnd(21) + s.name + ", " + s.side.toLowerCase() + " side, " + (s.material || "material not set") + ", " + r4(s.thickness) + " mm thick, " +
    r4(s.box[2] - s.box[0]) + " x " + r4(s.box[3] - s.box[1]) + " mm (GST" + s.side[0] + ")" + stiffenerName(s, made));
  // What an order form asks about a flex or rigid-flex board, from its regions (rigid-flex.js).
  function flexFacts(R, model, made) {
    // One copper layer has no dielectric between copper: its base is the film under the copper.
    const films = g => g.copper.length > 1 ? g.layers.filter(l => l.type === "Dielectric") : g.layers.slice(g.layers.findIndex(l => l.key === g.copper[0]) + 1).filter(l => l.type === "Coverlay");
    const all = R.regions.every(g => g.flex), base = [...new Set(R.regions.filter(g => g.flex).flatMap(films).map(l => l.material).filter(Boolean))];
    const cover = ["Top", "Bottom"].filter(s => R.regions.some(g => g.coverlay[s])), bare = Object.keys(model.flex.coverOpenings);
    return ["Board type:          " + (all ? "flexible (FPC), not rigid FR-4" : "rigid-flex"), "Flex base material:  " + (base.join(", ") || "not set in the stack-up"),
      "Coverlay:            " + (cover.length ? cover.join(" and ").toLowerCase() + " (" + cover.map(s => "GC" + s[0]).join(", ") + "), drawn where the coverlay is" : "none"),
      "Solder mask:         " + (bare.length === 2 ? "none" : bare.length ? (bare[0] === "Top" ? "bottom" : "top") + " only" : "top and bottom"),
      "Stiffeners:          " + (R.stiffeners.length || "none"), ...stiffenerFacts(R, made),
      "Bends:               " + (R.bends.length ? R.bends.length + (R.bends.some(b => b.dynamic) ? ", flexed in use (dynamic)" : ", static") : "none")];
  }
  function orderNotes(project, ref, options = {}) {
    const Fo = F() || fail("Fabrication outputs are not loaded.");
    const doc = ref == null ? A().boardSelection(project, {}).board : A().findDocument(project, ref);
    if (!doc) fail(plain(ref) ? "Choose a document in this project." : "The project has no document " + ref + ".");
    let panel = null, board = doc, boards = [doc];
    if (doc.kind === "panel") {
      panel = doc;
      const selected = A().boardSelection(project, {panel: doc.id}, sourceBoards);
      board = options.board == null ? selected.board : selectBoard(project, options.board);
      boards = selected.sourceBoards;
      if (!boards.includes(board)) fail(board.name + " is not on the panel.");
    }
    if (board.kind !== "pcb") fail("Choose a board layout or a panel.");
    // The notes are on the whole panel, or on the one board of it that is asked for.
    const whole = panel && options.board == null, others = boards.filter(b => b !== board), names = list => list.map(b => b.name).join(", ");
    const modelOf = b => Fo.analyse(project, b.id, options.variant !== undefined ? {variant: options.variant} : undefined);
    const model = modelOf(board), G = panel && layout(project, panel, model.defs, options), own = new Map([[board, facts(project, board, model)]]);
    if (whole) for (const b of others) own.set(b, facts(project, b, modelOf(b)));
    const f = whole ? panelFacts(G, own) : own.get(board);
    const R = model.flex?.resolved, flex = !!R?.flexBoard;
    const FP = globalThis.WaffleFabProfiles, asked = FP?.get(options.fabProfile), vendor = options.vendor || (options.fabProfile ? asked : FP?.get(FP.ofBoard(board)?.id))?.vendor || "";
    // The fab profiles describe rigid boards. A flex board is compared with its own fab preset.
    const prof = flex ? null : options.fabProfile ? asked : vendor && FP?.ofHouse(board, vendor, model.defs) || null;
    const mm = v => v == null ? "n/a" : r4(v).toFixed(3) + " mm";
    const L = ["Order notes: " + (whole && others.length ? panel : board).name + (vendor ? " (" + vendor + ")" : ""), "Derived from the design by Waffle" + (options.date instanceof Date ? " on " + options.date.toISOString().slice(0, 10) : "") + ". Approximate: check every value against the order form.", ""];
    const named = FP?.outputLayout?.(vendor)?.stiffeners;
    if (whole && others.length) L.push("Boards:              " + boards.map(b => b.name + " (" + G.instances.filter(i => i.board === b).length + ")").join(", ") + ". The values are the tightest of any of them.");
    else if (others.length) L.push("Also on the panel:   " + names(others) + ". These notes are on " + board.name + " only.");
    if (flex && whole && others.length) L.push("Flex data:           of " + board.name);
    if (flex) L.push(...flexFacts(R, model, named));
    L.push("Layers:              " + f.layers);
    for (const [b, {size}] of own) L.push("Board size:          " + size[0] + " x " + size[1] + " mm" + (own.size > 1 ? " (" + b.name + ")" : ""));
    if (panel) {
      const P = G.params;
      L.push("Delivery:            panel by customer, " + P.rows + " x " + P.cols + " (" + G.instances.length + (G.instances.length === 1 ? " board" : " boards") + "), " + r4(G.W) + " x " + r4(G.H) + " mm, " + (G.mixed ? "V-score and " + tabText(P) : !G.routed ? "V-score" : tabText(P)) +
        (G.rails.length ? ", " + P.rails.width + " mm rails (" + G.rails.map(r => r.side).join(", ") + ")" : ", no rails") + (G.fiducials.length ? ", fiducials" : "") + (G.tooling.length ? ", tooling holes" : ""));
      const flipped = G.instances.filter(i => i.mirror);
      if (flipped.length) L.push("Flipped boards:      " + flipped.map(i => "_" + i.index).join(", ") + " (bottom side up)");
      if (G.mixed) L.push("V-scored gaps:       " + gapList(G, "vscore"), "Routed gaps:         " + gapList(G, "mousebite") + (P.tabs.hole > 0 ? " (tabs with mouse bites)" : " (tabs without holes)"));
      if (flex) L.push(...boardProblems(project, G, options).warnings.filter(w => w.code.startsWith("flex-")).map(w => "Note:                " + w.message));
    } else L.push("Delivery:            single boards");
    if (flex) L.push("Thickness:           " + [...new Map(R.regions.map(g => [g.stack, r4(g.thickness) + " mm" + (R.mixed ? " in " + g.stackName : "")])).values()].join(", ") + " (stack-up" + (R.stiffeners.length ? ", without stiffeners" : "") + ")");
    else L.push("Thickness:           " + (f.thickness ? f.thickness + " mm (stack-up)" : "1.6 mm assumed (no stored stack-up)"));
    L.push("Outer copper:        " + (f.outerCopperOz ? f.outerCopperOz + " oz (stack-up)" : "1 oz assumed (no stored stack-up)"));
    L.push("Min track:           " + mm(f.minTrack));
    L.push("Min space:           " + mm(f.minSpace) + " (copper of different nets: pads, tracks, vias, regions and pours)" + (f.touching ? "; " + f.touching + (f.touching === 1 ? " pair of different nets touches" : " pairs of different nets touch") + ": run DRC" : ""));
    L.push("Min hole:            " + mm(f.minHole) + (f.minViaDrill != null ? " (min via drill " + mm(f.minViaDrill) + ")" : ""));
    L.push("Castellated holes:   " + (f.castellated ? "yes (" + f.castellated + (f.castellated === 1 ? " plated hole" : " plated holes") + " on the board edge)" : "no"));
    L.push("Impedance control:   " + (f.impedance ? "yes (routing rules use impedance profiles; send the stack-up)" : "no" + (f.impedanceProfiles ? " (profiles are defined but no rule uses them)" : "")));
    L.push("Assembly sides:      " + (f.parts ? (f.topParts && f.bottomParts ? "top and bottom" : f.bottomParts ? "bottom" : "top") + ", " + f.parts + (f.parts === 1 ? " placement" : " placements") + (whole ? " on the panel" : "") : "none"));
    const compare = prof => {
      const issues = [];
      if (f.minTrack != null && f.minTrack < prof.track - 1e-6) issues.push("min track below " + prof.track + " mm");
      if (f.minSpace != null && f.minSpace < prof.space - 1e-6) issues.push("min space below " + prof.space + " mm");
      if (f.minHole != null && f.minHole < prof.minHole - 1e-6) issues.push("min hole below " + prof.minHole + " mm");
      if (prof.layers && (f.layers < prof.layers[0] || f.layers > prof.layers[1])) issues.push(f.layers + " layers outside " + prof.layers.join("–"));
      L.push("", "Against " + prof.name + " (approximate): " + (issues.length ? issues.join("; ") + "." : "within the profile's limits."));
    };
    if (prof) compare(prof);
    if (flex) {
      const limits = globalThis.WaffleFabPresets?.limits?.(board), made = limits?.material === "Polyimide";
      if (made && !R.mixed) compare({name: limits.name, track: limits.track, space: limits.space, minHole: limits.minHole, layers: [limits.layers, limits.layers]});
      else L.push("", "Not compared with a fab profile: " + (made ? limits.name + " is for boards that are flexible throughout" : "no profile for a " + (R.regions.every(g => g.flex) ? "flexible" : "rigid-flex") + " board is chosen, and the limits for rigid boards do not apply") + ". Ask the fab for its limits.");
      if (R.mixed && vendor === "JLCPCB") L.push("JLCPCB makes flexible boards but does not offer rigid-flex.");
      L.push("Describe the stiffeners, the coverlay files and the bends in the order: a fab may ignore files it does not expect.");
      L.push("", ...(panel ? analyse(project, panel, options).flex : model.flex).notes);
    } else if (R?.stiffeners.length) L.push("", ...stiffenerFacts(R, named), "Describe the stiffeners in the order: a fab may ignore files it does not expect.");
    // For a flex board, the pages on panels of rigid boards give way to the one on flex panels.
    const src = [...(FP?.outputLayout?.(vendor)?.sources || []).filter(s => !flex || !/panelization/.test(s)), ...(flex ? panel && FP?.panelRules?.("Flex").sources || [] : FP?.panelRules?.(prof || vendor)?.sources || [])];
    if (src.length) L.push("", "Sources:", ...[...new Set(src)].map(s => "  " + s));
    return {text: L.join("\r\n") + "\r\n", facts: f, vendor, profile: prof?.id || null};
  }

  // ------------------------------------------------------------------ panel BOM
  // Panel assembly orders match BOM designators against the pick and place file. The panel CPL
  // names each instance's parts R1_1, R1_2, ... (unique designators, which is what JLCPCB's
  // assembly upload checks), so the BOM of a panel order lists the same designators: each board
  // designator is expanded to one per instance of that board and quantities are multiplied.
  // We chose this over board designators plus an instance column because no fab we checked
  // documents such a column; unique designators are accepted everywhere. Rewrites `report` (bom.js
  // report shape) in place; returns warnings.
  function panelBom(project, ref, report, rows, board) {
    const boards = panelRows(project, ref, rows, board), warnings = [];
    const dc = report.columns.findIndex(c => c.key === "designator"), qc = report.columns.findIndex(c => c.key === "quantity");
    if (dc < 0) warnings.push("The BOM has no Designator column, so it cannot be matched to the panel pick and place file.");
    for (const [i, row] of report.rows.entries()) {
      if (dc >= 0) row[dc] = rows[i].refs.join(", ");
      if (qc >= 0) row[qc] = rows[i].refs.length;
    }
    if (dc >= 0) warnings.push("Panel BOM: designators carry the instance suffix (_1 … _" + Math.max(0, ...[...boards.values()].flat()) + ") to match the panel pick and place file.");
    return {warnings, boards};
  }
  // The rows of a BOM (bom.js build) for the panel: `refs` gets one designator per instance of the board a part is on,
  // and `partRefs` those of each of its parts. Returns the instances of each board, by its id.
  function panelRows(project, ref, rows, board) {
    const G = layout(project, panelOf(project, ref)), boards = new Map();
    requireSources(G.errors);
    for (const i of G.instances) boards.set(i.board.id, [...boards.get(i.board.id) || [], i.index]);
    for (const row of rows) {
      row.partRefs = row.parts.map(p => (boards.get(p.scope || board.id) || []).map(k => p.ref + refSuffix(k)));
      row.refs = row.partRefs.flat();
    }
    return boards;
  }

  // ------------------------------------------------------------------ UI (panel-ui.js, loaded on first use)
  // The dialog, the canvas handles and the Properties panel live in panel-ui.js so headless runners
  // (MCP, output jobs) never load them. WaffleLazy loads it with panel.css.
  const hasDOM = () => typeof document !== "undefined" && !!document.createElement;
  // The UI module's global, read by name so headless loaders (the import worker, MCP) see no dependency on it.
  const UI_GLOBAL = "WafflePanel" + "UI", panelUI = () => globalThis[UI_GLOBAL] || null;
  function ui() {
    if (panelUI()) return Promise.resolve(panelUI());
    const L = globalThis.WaffleLazy;
    if (!L?.need) return Promise.reject(Error("The panel editor did not load."));
    L.register?.(UI_GLOBAL, {scripts: ["packages/panelize/panel-ui.js"], css: ["packages/panelize/panel.css"]});
    return L.need(UI_GLOBAL).then(() => panelUI() || Promise.reject(Error("The panel editor did not load.")));
  }
  function open(host, options = {}) {
    if (panelUI()) return panelUI().open(host, options);
    const focusMoved = host.watchFocus(), current = WaffleProjectSession.capture(host, {document:true});
    return ui().then(U => current() ? host.afterWait(focusMoved, () => U.open(host, options)) : null, e => current() && host.info?.(e.message));
  }
  // Properties panel while a panel is the active document (editor.js calls this synchronously).
  function inspect(node, host) {
    if (panelUI()) { panelUI().inspect(node, host); return; }
    node.append(Object.assign(document.createElement("h2"), {textContent: host.doc().name}));
    ui().then(U => { if (node.isConnected && host.doc()?.kind === "panel") { node.replaceChildren(); U.inspect(node, host); host.redraw?.(); } }, () => {});
  }

  function install() {
    const N = globalThis.WaffleNavCommon;
    N?.ready?.(host => {
      host.registerAction("panelize", () => open(host));
      // A panel document shown (opened project, tab switch, undo): its canvas handles need panel-ui.js.
      const want = () => { if (host.doc?.()?.kind === "panel" && !panelUI()) ui().then(() => host.redraw?.(), () => {}); };
      host.on?.("document", want);
      want();
    });
  }
  if (hasDOM()) install();

  const exported = Object.freeze({VERSION, DEFAULTS, GENERIC, APPROX, VCUT, PRESETS, THIEVING, applyPreset, startPreset, fillet, features, drawing, fitArray, headless, report, normalize, validate, requireCells, create, layout, trace, prepare, analyse, build, describe, flatten, resolvedPlacement, definitionsFor, projectionOf, projectedItem, projectedChanges, bindGeometry, view, stepInput, step,
    check, orderNotes, facts, profileFor, open, inspect, panelOf, sourceBoards, boardEdges, panelBoards: boardsOf, panelBom, panelRows, routed, boardProblems});
  WaffleKernelHost.provide("panel", exported);
  WaffleKernelHost.when("model", W => W.registerValidator("panel", {
    document(d, {invalid, lenient}) { if (d.kind === "panel") try { validate(d.panel, lenient); } catch { throw invalid(); } }
  }), "validator:panel");
  return exported;
})();
