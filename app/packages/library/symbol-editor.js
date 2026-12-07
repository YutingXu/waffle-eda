"use strict";
// Graphical schematic symbol editor (modal work surface, like the footprint editor; see
// footprint-editor.js for why it is not a document tab). Pins carry number, name,
// electrical type, length, orientation, hidden, inverted, clock, swapGroup, partSwapGroup
// and partSwapSeq; the body is drawn with rectangles, rounded rectangles, polylines,
// polygons, arcs, circles, ellipses/elliptical arcs, cubic Beziers, pin arrays and text.
// Multi-part symbols (gates A, B, …) and general alternate display modes (Normal, De Morgan,
// IEEE, …) use pin.part / shape.part / displayMode (and backwards-compatible alt).
// The Pins tab is a spreadsheet with CSV/TSV paste, swap group controls and a
// "generate from pin list" quick-create. The Models tab manages library-level SPICE and
// IBIS model bindings and pin mappings.
//
// Headless helpers: arcPoints, roundRectPoints, buildRoundRectShape, ellipsePoints,
// buildEllipseShape, bezierPoints, buildBezierShape, buildPolygonShape, generatePinArray,
// displayModesOf, itemDisplayMode, setItemDisplayMode, addDisplayMode, renameDisplayMode,
// removeDisplayMode, filterGate, nextSwapGroupId, assignSwapGroup, clearSwapGroups,
// swapGroupSummary, and model binding helpers (delegated to WaffleLibraryStore).
globalThis.WaffleSymbolEditor = (() => {
  const A = globalThis.Waffle;
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const clone = v => JSON.parse(JSON.stringify(v));
  const G = 2.54;
  const ORIENT = ["left", "up", "right", "down"];
  const DIR = {left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1]};

  // ------------------------------------------------------------------ pure geometry helpers
  function arcPoints(x, y, r, start, end) {
    let sweep = end - start; if (sweep <= 0) sweep += 360;
    const n = Math.max(6, Math.ceil(sweep / 10)), pts = [];
    for (let i = 0; i <= n; i++) { const a = (start + sweep * i / n) * Math.PI / 180; pts.push([r6(x + r * Math.cos(a)), r6(y + r * Math.sin(a))]); }
    return pts;
  }

  function roundRectPoints(x0, y0, x1, y1, radius = 1.27, segsPerCorner = 6) {
    const left = Math.min(x0, x1), right = Math.max(x0, x1);
    const top = Math.min(y0, y1), bottom = Math.max(y0, y1);
    const w = right - left, h = bottom - top;
    if (w <= 0 || h <= 0) return [];
    const r = Math.max(0, Math.min(Number(radius) || 0, w / 2, h / 2));
    if (r <= 1e-6) return [[r6(left), r6(top)], [r6(right), r6(top)], [r6(right), r6(bottom)], [r6(left), r6(bottom)]];
    const n = Math.max(2, segsPerCorner | 0);
    const corners = [
      [right - r, top + r, -90, 0],
      [right - r, bottom - r, 0, 90],
      [left + r, bottom - r, 90, 180],
      [left + r, top + r, 180, 270]
    ];
    const pts = [];
    for (const [cx, cy, a0, a1] of corners) {
      for (let i = 0; i <= n; i++) {
        const a = (a0 + (a1 - a0) * i / n) * Math.PI / 180;
        pts.push([r6(cx + r * Math.cos(a)), r6(cy + r * Math.sin(a))]);
      }
    }
    return pts;
  }

  function buildRoundRectShape(x0, y0, x1, y1, radius = 1.27, extra = {}) {
    const left = r6(Math.min(x0, x1)), right = r6(Math.max(x0, x1));
    const top = r6(Math.min(y0, y1)), bottom = r6(Math.max(y0, y1));
    const w = r6(right - left), h = r6(bottom - top);
    if (w <= 0 || h <= 0) return null;
    const r = r6(Math.max(0, Math.min(Number(radius) || 0, w / 2, h / 2)));
    return {kind: "path", style: "body", closed: true, fill: true, points: roundRectPoints(left, top, right, bottom, r), roundRect: {x: left, y: top, w, h, r}, ...extra};
  }

  // Compatible with WaffleSchCurves.ellipse(shape): c = points[0] - a, p(t) = c + a*cos(t) + b*sin(t).
  function ellipsePoints(cx, cy, rx, ry, startDeg = 0, endDeg = 360) {
    const rxv = Math.abs(Number(rx) || 0), ryv = Math.abs(Number(ry) || 0);
    if (rxv <= 0 || ryv <= 0) return null;
    const s0 = Number(startDeg) || 0;
    let sweep = (Number(endDeg) ?? 360) - s0;
    if (sweep <= 0) sweep += 360;
    if (sweep > 360) sweep = 360;
    const rad0 = s0 * Math.PI / 180;
    const a = [r6(rxv * Math.cos(rad0)), r6(ryv * Math.sin(rad0))];
    const b = [r6(-rxv * Math.sin(rad0)), r6(ryv * Math.cos(rad0))];
    const p0 = [r6(cx + a[0]), r6(cy + a[1])];
    const c0 = [p0[0] - a[0], p0[1] - a[1]];
    const n = Math.max(12, Math.ceil(Math.abs(sweep) / 10));
    const pts = [p0];
    for (let k = 1; k <= n; k++) {
      const ang = (sweep * k / n) * Math.PI / 180;
      pts.push([r6(c0[0] + a[0] * Math.cos(ang) + b[0] * Math.sin(ang)), r6(c0[1] + a[1] * Math.cos(ang) + b[1] * Math.sin(ang))]);
    }
    return {points: pts, ellipse: {a, b, sweep: r6(sweep)}, closed: Math.abs(sweep) >= 360 - 1e-6};
  }

  function buildEllipseShape(cx, cy, rx, ry, startDeg = 0, endDeg = 360, extra = {}) {
    const g = ellipsePoints(cx, cy, rx, ry, startDeg, endDeg);
    if (!g) return null;
    return {kind: "path", style: "body", ...(g.closed ? {closed: true} : {}), points: g.points, ellipse: g.ellipse, ...extra};
  }

  function ellipseParams(shape) {
    if (!shape?.ellipse || !Array.isArray(shape.points) || shape.points.length < 2) return null;
    const {a, b, sweep} = shape.ellipse, p0 = shape.points[0];
    const cx = r6(p0[0] - a[0]), cy = r6(p0[1] - a[1]);
    const rx = r6(Math.hypot(a[0], b[0])), ry = r6(Math.hypot(a[1], b[1]));
    if (!(rx > 0 && ry > 0)) return null;
    const start = r6(Math.atan2(a[1] / ry, a[0] / rx) * 180 / Math.PI);
    const end = r6(start + sweep);
    return {cx, cy, rx, ry, start, end, sweep};
  }

  function cubicAt(p, t) {
    const u = 1 - t, w0 = u * u * u, w1 = 3 * u * u * t, w2 = 3 * u * t * t, w3 = t * t * t;
    return [r6(w0 * p[0][0] + w1 * p[1][0] + w2 * p[2][0] + w3 * p[3][0]),
      r6(w0 * p[0][1] + w1 * p[1][1] + w2 * p[2][1] + w3 * p[3][1])];
  }

  // Compatible with WaffleSchCurves.bezier(shape): controlPoints relative to points[0], even samples per cubic segment.
  function bezierPoints(controlPoints, steps = 16) {
    if (!Array.isArray(controlPoints) || controlPoints.length < 4 || (controlPoints.length - 1) % 3 !== 0) return null;
    const n = Math.max(4, steps | 0);
    const pts = [[r6(controlPoints[0][0]), r6(controlPoints[0][1])]];
    for (let k = 0; k + 3 < controlPoints.length; k += 3) {
      const seg = controlPoints.slice(k, k + 4);
      for (let i = 1; i <= n; i++) pts.push(cubicAt(seg, i / n));
    }
    return pts;
  }

  function buildBezierShape(controlPoints, steps = 16, extra = {}) {
    if (!Array.isArray(controlPoints) || controlPoints.length < 4 || (controlPoints.length - 1) % 3 !== 0) return null;
    const p0 = [r6(controlPoints[0][0]), r6(controlPoints[0][1])];
    const rel = controlPoints.map(q => [r6(q[0] - p0[0]), r6(q[1] - p0[1])]);
    const abs = rel.map(q => [p0[0] + q[0], p0[1] + q[1]]);
    const pts = bezierPoints(abs, steps);
    return {kind: "path", style: "body", points: pts, bezier: {controlPoints: rel}, ...extra};
  }

  function buildPolygonShape(points, closed = true, fill = true, extra = {}) {
    if (!Array.isArray(points) || points.length < (closed ? 3 : 2)) return null;
    return {kind: "path", style: "body", ...(closed ? {closed: true} : {}), ...(closed && fill ? {fill: true} : {}), points: points.map(p => [r6(p[0]), r6(p[1])]), ...extra};
  }

  function incrementPinNumber(str) {
    if (globalThis.WaffleFootprintEditor?.incrementNumber) return WaffleFootprintEditor.incrementNumber(str);
    const s = String(str ?? "1");
    const m = /^(.*?)(\d+)$/.exec(s);
    if (!m) return s + "1";
    const next = String(Number(m[2]) + 1);
    return m[1] + (m[2].length > next.length ? next.padStart(m[2].length, "0") : next);
  }

  function generatePinArray(opts = {}) {
    const count = Math.max(1, Math.min(128, Math.round(Number(opts.count) || 4)));
    const orientation = ORIENT.includes(opts.orientation) ? opts.orientation : "left";
    const length = Number.isFinite(Number(opts.length)) && Number(opts.length) >= 0 ? Number(opts.length) : 2 * G;
    const pitch = Number.isFinite(Number(opts.pitch)) && Number(opts.pitch) > 0 ? Number(opts.pitch) : G;
    const electrical = Number.isInteger(Number(opts.electrical)) ? Number(opts.electrical) : 4;
    const startPos = Array.isArray(opts.startPos) && opts.startPos.length === 2 ? opts.startPos : [0, 0];
    const defaultDir = (orientation === "left" || orientation === "right") ? "down" : "right";
    const stepDir = DIR[opts.stepDir] ? opts.stepDir : defaultDir;
    const dv = DIR[stepDir] || [0, 1];
    const stepX = opts.stepX != null ? Number(opts.stepX) : dv[0] * pitch;
    const stepY = opts.stepY != null ? Number(opts.stepY) : dv[1] * pitch;
    const prefix = String(opts.namePrefix ?? "");
    const nameStart = Number.isFinite(Number(opts.nameStart)) ? Number(opts.nameStart) : 0;
    const busStyle = opts.busStyle === "bracket" ? "bracket" : "plain";
    let num = String(opts.startNumber ?? "1").trim() || "1";
    const out = [];
    for (let i = 0; i < count; i++) {
      const idx = nameStart + i;
      const name = !prefix ? "" : prefix.includes("{i}") ? prefix.replace(/\{i\}/g, String(idx)) : busStyle === "bracket" ? prefix + "[" + idx + "]" : prefix + idx;
      const pin = {
        ...(A?.id ? {nativeId: A.id()} : {}),
        ...(opts.nativeIdOwner ? {nativeIdOwner: opts.nativeIdOwner} : {}),
        number: num,
        name,
        electrical,
        length: r6(length),
        orientation,
        x: r6(startPos[0] + stepX * i),
        y: r6(startPos[1] + stepY * i)
      };
      if (opts.part > 0) pin.part = opts.part;
      if (opts.displayMode != null) setItemDisplayMode(pin, opts.displayMode);
      if (opts.swapGroup && cleanSwap(opts.swapGroup)) pin.swapGroup = cleanSwap(opts.swapGroup);
      if (opts.partSwapGroup && cleanSwap(opts.partSwapGroup)) pin.partSwapGroup = cleanSwap(opts.partSwapGroup);
      if (pin.partSwapGroup && opts.partSwapSeq && cleanSwap(opts.partSwapSeq)) pin.partSwapSeq = cleanSwap(opts.partSwapSeq);
      if (opts.hidden) pin.hidden = true;
      if (opts.inverted) pin.inverted = true;
      if (opts.clock) pin.clock = true;
      out.push(pin);
      num = incrementPinNumber(num);
    }
    return out;
  }

  // ------------------------------------------------------------------ display mode helpers
  function displayModesOf(symbol) {
    if (Array.isArray(symbol?.displayModes) && symbol.displayModes.length) return symbol.displayModes.slice();
    return symbol?.alternate ? ["Normal", "De Morgan"] : ["Normal"];
  }

  function itemDisplayMode(x) {
    if (Number.isInteger(x?.displayMode) && x.displayMode >= 0) return x.displayMode;
    return x?.alt === true ? 1 : x?.alt === false ? 0 : null;
  }

  function setItemDisplayMode(x, mode) {
    if (mode == null || mode === "" || mode === "all") {
      delete x.displayMode;
      delete x.alt;
      return x;
    }
    const m = Math.max(0, mode | 0);
    x.displayMode = m;
    if (m === 0) x.alt = false;
    else if (m === 1) x.alt = true;
    else delete x.alt;
    return x;
  }

  function addDisplayMode(model, name) {
    const modes = displayModesOf(model);
    const label = String(name || "").trim() || (modes.length === 1 ? "De Morgan" : modes.length === 2 ? "IEEE" : "Mode " + (modes.length + 1));
    if (modes.length === 1) {
      for (const s of model.shapes || []) if (itemDisplayMode(s) == null && s.style !== "pin") setItemDisplayMode(s, 0);
    }
    modes.push(label);
    model.displayModes = modes;
    model.alternate = modes.length > 1;
    return modes.length - 1;
  }

  function renameDisplayMode(model, index, name) {
    const modes = displayModesOf(model);
    const t = String(name || "").trim();
    if (!t || index < 0 || index >= modes.length) return false;
    modes[index] = t;
    model.displayModes = modes;
    model.alternate = modes.length > 1;
    return true;
  }

  function removeDisplayMode(model, index) {
    const modes = displayModesOf(model);
    if (index <= 0 || index >= modes.length) return false;
    modes.splice(index, 1);
    const shift = list => list.filter(x => itemDisplayMode(x) !== index).map(x => {
      const m = itemDisplayMode(x);
      if (modes.length <= 1) { delete x.displayMode; delete x.alt; }
      else if (m != null && m > index) setItemDisplayMode(x, m - 1);
      return x;
    });
    model.shapes = shift(model.shapes || []);
    model.pins = shift(model.pins || []);
    model.displayModes = modes;
    model.alternate = modes.length > 1;
    return true;
  }

  // The gate/view filter the canvas applies to placed parts (Waffle.gate), for previews.
  // Accepts boolean `alt` (false -> 0, true -> 1) or integer `displayMode` (0, 1, 2, ...).
  function filterGate(symbol, part = 1, modeOrAlt = 0) {
    const modes = displayModesOf(symbol);
    if (!symbol || !((symbol.parts || 1) > 1 || modes.length > 1)) return symbol;
    const mode = typeof modeOrAlt === "boolean" ? (modeOrAlt ? 1 : 0) : (Number.isInteger(modeOrAlt) && modeOrAlt >= 0 ? modeOrAlt : 0);
    const inGate = x => !(x.part > 0) || x.part === part;
    const inView = x => { const m = itemDisplayMode(x); return m == null || m === mode; };
    return {...symbol, pins: (symbol.pins || []).filter(p => inGate(p) && inView(p)), shapes: (symbol.shapes || []).filter(s => inGate(s) && inView(s))};
  }

  // ------------------------------------------------------------------ swap group helpers
  const cleanSwap = v => { const s = String(v ?? "").trim(); return s && s !== "0" ? s : ""; };
  function nextSwapGroupId(pins, field = "swapGroup") {
    const used = new Set((pins || []).map(p => cleanSwap(p?.[field])).filter(Boolean));
    let n = 1;
    while (used.has(String(n))) n++;
    return String(n);
  }

  function assignSwapGroup(pins, indices, {pinSwapGroup, partSwapGroup, partSwapSeq} = {}) {
    const idxList = [...indices].filter(i => i >= 0 && i < pins.length);
    for (const i of idxList) {
      const p = pins[i];
      if (pinSwapGroup !== undefined) {
        const v = cleanSwap(pinSwapGroup);
        if (v) p.swapGroup = v; else delete p.swapGroup;
      }
      if (partSwapGroup !== undefined) {
        const v = cleanSwap(partSwapGroup);
        if (v) p.partSwapGroup = v; else { delete p.partSwapGroup; delete p.partSwapSeq; }
      }
      if (partSwapSeq !== undefined) {
        const v = cleanSwap(partSwapSeq);
        if (v && cleanSwap(p.partSwapGroup)) p.partSwapSeq = v; else delete p.partSwapSeq;
      }
    }
    return idxList.length;
  }

  function clearSwapGroups(pins, indices, {pin = true, part = true} = {}) {
    const idxList = [...indices].filter(i => i >= 0 && i < pins.length);
    for (const i of idxList) {
      const p = pins[i];
      if (pin) delete p.swapGroup;
      if (part) { delete p.partSwapGroup; delete p.partSwapSeq; }
    }
    return idxList.length;
  }

  function swapGroupSummary(pins) {
    const pinGroups = {}, partGroups = {};
    for (const p of pins || []) {
      const num = String(p?.number ?? "");
      if (p?.swapGroup) (pinGroups[p.swapGroup] ||= []).push(num);
      if (p?.partSwapGroup) (partGroups[p.partSwapGroup] ||= []).push(num);
    }
    return {pinGroups, partGroups};
  }

  const gateName = g => g > 0 ? String.fromCharCode(64 + g) : "All";
  const SWAP_COLORS = ["#1b7a5a", "#2664b8", "#9c5700", "#7c3aed", "#b8325a", "#0d7490"];
  const swapColor = id => {
    let h = 0; const s = String(id || "");
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return SWAP_COLORS[Math.abs(h) % SWAP_COLORS.length];
  };

  // Delegate model binding helpers to WaffleLibraryStore when present.
  const store = () => globalThis.WaffleLibraryStore;

  function open(ctx = {}) {
    const L = WaffleLibrary, ui = L.ui, el = ui.el, S = store();
    if (!globalThis.WaffleCatalogue) globalThis.WaffleLazy?.need?.("WaffleCatalogue")?.catch?.(() => {});
    const source = ctx.def ? clone(ctx.def) : {id: A.id(), name: L.uniqueName({library: ctx.library || []}, "New component"), prefix: "U", value: "", category: "Project components", state: "draft"};
    const tabId = "symbol-editor:" + source.id, openTab = ui.showOpenTab(tabId, !!ctx.asTab);
    if (openTab) return openTab;
    const model = source.symbol ? L.symbolModel(source.symbol) : {pins: [], shapes: [{kind: "path", style: "body", closed: true, fill: true, points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]]}], parts: 1, alternate: false, displayModes: ["Normal"]};
    if (!Array.isArray(model.displayModes) || !model.displayModes.length) model.displayModes = displayModesOf(model);
    const meta = {name: source.name, prefix: source.prefix || "U", value: source.value || "", description: source.description || "", state: S?.lifecycleOf ? S.lifecycleOf(source) : (source.state || "draft"), parameters: {...(source.parameters || {})}};
    const simModels = {
      spice: S ? S.readSpiceModel(source) : (source.spiceModel ? clone(source.spiceModel) : null),
      ibis: S ? S.readIbisModel(source) : (source.ibisModel ? clone(source.ibisModel) : null)
    };
    const dlg = ui.editorSurface("Symbol Editor", "se-dialog", {tabId, icon: "schematic", hostTab: !!ctx.asTab}), title = dlg.heading.querySelector("h2");
    const shortcutText = text => WaffleNavCommon.shortcutParts(text, {enter: "Enter", escape: "Escape", rotate: "Space"});
    let tool = "select", gate = 1, displayMode = 0, selection = {pins: new Set(), shapes: new Set()}, pointer = [0, 0], screenPointer = null, drag = null, drawing = null;
    let template = {number: "1", name: "", electrical: 4, length: 2 * G, orientation: "left"}, tab = "props";
    let roundRectRadius = 1.27;
    let pinArrayOpts = {startNumber: "1", count: 4, namePrefix: "D", nameStart: 0, busStyle: "plain", orientation: "left", length: 2 * G, pitch: G, electrical: 1, stepDir: "down"};
    const undo = [], redo = [];
    // Footprint assignments (active + alternates) are part of the edit state (undo, dirty mark,
    // discard prompt); footprint objects are kept by reference so STEP text is never serialised per step.
    const fpSnapshots = [];
    const fpStamp = () => ({footprint: source.footprint || null, footprints: Array.isArray(source.footprints) ? source.footprints.slice() : null, activeFootprint: source.activeFootprint || null, footprintName: source.footprintName || null, pinMap: source.pinMap ? clone(source.pinMap) : null});
    const sameFpSnap = (a, b) => a.footprint === b.footprint && a.activeFootprint === b.activeFootprint && a.footprintName === b.footprintName &&
      JSON.stringify(a.pinMap) === JSON.stringify(b.pinMap) &&
      (a.footprints === b.footprints || (Array.isArray(a.footprints) && Array.isArray(b.footprints) && a.footprints.length === b.footprints.length && a.footprints.every((x, i) => x === b.footprints[i])));
    const fpIndex = () => {
      const cur = fpStamp();
      let k = fpSnapshots.findIndex(s => sameFpSnap(s, cur));
      if (k < 0) { fpSnapshots.push(cur); k = fpSnapshots.length - 1; }
      return k;
    };
    const state = () => JSON.stringify({model, meta, simModels, fp: fpIndex()});
    let saved = state();
    function change(fn) { const before = state(); fn(); if (state() !== before) { undo.push(before); if (undo.length > 200) undo.shift(); redo.length = 0; } refresh(); }
    function restore(s) {
      const v = JSON.parse(s), snap = fpSnapshots[v.fp];
      Object.assign(model, v.model);
      if (!Array.isArray(model.displayModes) || !model.displayModes.length) model.displayModes = displayModesOf(model);
      if (displayMode >= model.displayModes.length) displayMode = 0;
      Object.assign(meta, v.meta);
      simModels.spice = v.simModels?.spice ?? null;
      simModels.ibis = v.simModels?.ibis ?? null;
      if (snap?.footprint) source.footprint = snap.footprint; else delete source.footprint;
      if (snap?.footprints) source.footprints = snap.footprints.slice(); else delete source.footprints;
      if (snap?.activeFootprint) source.activeFootprint = snap.activeFootprint; else delete source.activeFootprint;
      if (snap?.footprintName) source.footprintName = snap.footprintName; else delete source.footprintName;
      if (snap?.pinMap) source.pinMap = clone(snap.pinMap); else delete source.pinMap;
      clearSel(); refresh();
    }
    function doUndo(back = true) { const f = back ? undo : redo, t = back ? redo : undo; if (!f.length) return; t.push(state()); restore(f.pop()); }
    const clearSel = () => { selection = {pins: new Set(), shapes: new Set()}; };
    const selPins = () => [...selection.pins].map(i => model.pins[i]).filter(Boolean);
    const selShapes = () => [...selection.shapes].map(i => model.shapes[i]).filter(Boolean);
    const hasModes = () => model.displayModes.length > 1 || !!model.alternate;
    const visibleItem = x => {
      if (model.parts > 1 && x.part > 0 && x.part !== gate) return false;
      if (hasModes()) { const m = itemDisplayMode(x); if (m != null && m !== displayMode) return false; }
      return true;
    };
    const tag = () => {
      const t = {};
      if (model.parts > 1) t.part = gate;
      if (hasModes()) setItemDisplayMode(t, displayMode);
      return t;
    };
    function built() { return L.buildSymbol(model); }
    function def() {
      const b = built();
      return {...source, name: meta.name, symbol: filterGate(b.symbol, gate, displayMode), schDrawing: b.schDrawing || undefined};
    }

    // ---------------- layout
    const bar = el("div", null, "fe-toolbar"); bar.setAttribute("role", "toolbar"); bar.setAttribute("aria-label", "Symbol tools");
    const TOOLS = [
      ["select", "Select", "V"],
      ["pin", "Pin", "P"],
      ["pin-array", "Pin array", "N"],
      ["rect", "Rect", "R"],
      ["roundrect", "Round rect", "U"],
      ["line", "Line", "L"],
      ["polygon", "Polygon", "G"],
      ["arc", "Arc", "A"],
      ["circle", "Circle", "C"],
      ["ellipse", "Ellipse", "E"],
      ["bezier", "Bezier", "B"],
      ["text", "Text", "T"]
    ];
    const toolButtons = new Map();
    for (const [id, label, key] of TOOLS) {
      const b = ui.editorTool(label, key, () => setTool(id));
      toolButtons.set(id, b); bar.append(b);
    }
    bar.append(el("span", null, "fe-sep"));
    const gates = el("div", null, "se-gates"); bar.append(gates);
    const canvas = el("canvas", null, "fe-canvas se-canvas"); canvas.tabIndex = 0; canvas.setAttribute("aria-label", "Symbol canvas");
    const statusLine = el("div", null, "fe-status"), coords = el("span", null, "fe-coords"), hint = el("span", null, "fe-hint"); statusLine.append(coords, hint);
    const centre = el("div", null, "fe-centre"); centre.append(canvas, statusLine);
    const side = el("aside", null, "fe-side se-side"), tabs = el("div", null, "se-tabs ui-tabs"), pane = el("div", null, "se-pane"), checks = el("div", null, "fe-checks");
    tabs.dataset.strip = "";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Symbol inspector");
    for (const [k, t] of [["props", "Properties"], ["pins", "Pin table"], ["models", "Models"]]) {
      const b = el("button", t, "ui-tab"); b.type = "button"; b.setAttribute("role", "tab"); b.dataset.tab = k;
      b.onclick = () => { tab = k; renderSide(); }; tabs.append(b);
    }
    side.append(tabs, pane, checks);
    const body = el("div", null, "fe-body"); body.append(bar, centre, side);
    const footer = el("div", null, "lib-actions"), saveButton = ui.button("Save", () => save(false), "lib-primary"), placeButton = ui.button("Save and place", () => save(true));
    ui.shortcut(saveButton, "Save", "Mod+S");
    footer.append(ui.editorKeys("Rotate pin"), ui.button("Cancel", () => tryClose()), placeButton, saveButton);
    dlg.append(body, footer);
    const stage = ui.stage(canvas, {kind: "schematic", def, overlay, item: () => ({part: gate, displayMode, alt: displayMode === 1}), input: {
      tool: () => tool, undo: doUndo, precision: {
        point: p => drag?.aim || snapG(p),
        grips(p, consider) {
          for (const i of selection.pins) {
            const pin = model.pins[i], item = {type: "pin", index: i, id: "pin-" + i};
            if (pin && visibleItem(pin)) { consider([pin.x, pin.y], item); consider(pinBase(pin), item); }
          }
          for (const i of selection.shapes) {
            const s = model.shapes[i];
            if (s && visibleItem(s)) for (const at of s.points || [[s.x, s.y]]) consider(at, {type: "shape", index: i, id: "shape-" + i});
          }
        }
      }, hit(q) {
        const h = hit(q); if (!h) return null;
        const pin = h.type === "pin" && model.pins[h.index];
        return {...h, id: h.type + "-" + h.index, box: pin ? A.bounds([[pin.x, pin.y], pinBase(pin)]) : shapeBox(model.shapes[h.index])};
      }, selected: h => !!selection[h.type === "pin" ? "pins" : "shapes"]?.has(h.index), inspect(h) { clearSel(); selection[h.type === "pin" ? "pins" : "shapes"].add(h.index); tab = "props"; renderSide(); stage.render(); }
    }});

    // ---------------- geometry
    const freeTouch = () => globalThis.WaffleCanvasInput?.ignoreSnap() || globalThis.WaffleTouchPrecision?.free(canvas);
    const isPinTool = () => tool === "pin" || tool === "pin-array";
    const snapG = q => freeTouch() ? q.map(r6) : [r6(A.snap(q[0], G / 2 >= .5 && !isPinTool() && !(drag?.pins) ? G / 2 : G)), r6(A.snap(q[1], G / 2 >= .5 && !isPinTool() && !(drag?.pins) ? G / 2 : G))];
    const pinBase = p => { const d = DIR[p.orientation] || [-1, 0], l = p.length ?? 2 * G; return [p.x - d[0] * l, p.y - d[1] * l]; };
    function hit(q) {
      const tol = 5 / stage.scale();
      for (let i = model.pins.length - 1; i >= 0; i--) { const p = model.pins[i]; if (!visibleItem(p)) continue; if (A.nearSegment(q, [p.x, p.y], pinBase(p)) <= tol) return {type: "pin", index: i}; }
      let best = null, bd = tol;
      model.shapes.forEach((s, i) => {
        if (!visibleItem(s)) return;
        let d;
        if (s.kind === "circle") d = Math.abs(Math.hypot(q[0] - s.x, q[1] - s.y) - s.r);
        else if (s.kind === "text") { const sz = s.size || 1.5, w = String(s.text).length * sz * .6; d = q[0] >= s.x - (s.align === "center" ? w / 2 : 0) && q[0] <= s.x + w && q[1] >= s.y - sz && q[1] <= s.y + .3 ? 0 : Infinity; }
        else { const pts = s.closed ? [...s.points, s.points[0]] : s.points; d = Infinity; for (let k = 1; k < pts.length; k++) d = Math.min(d, A.nearSegment(q, pts[k - 1], pts[k])); if (s.fill && s.closed && insidePoly(q, s.points)) d = Math.min(d, tol * .9); }
        if (d <= bd) { bd = d; best = {type: "shape", index: i}; }
      });
      return best;
    }
    function insidePoly(q, pts) { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const [xi, yi] = pts[i], [xj, yj] = pts[j]; if ((yi > q[1]) !== (yj > q[1]) && q[0] < (xj - xi) * (q[1] - yi) / (yj - yi) + xi) c = !c; } return c; }
    const shapeBox = s => s.kind === "circle" ? [s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r] : s.kind === "text" ? [s.x, s.y - (s.size || 1.5), s.x + String(s.text).length * (s.size || 1.5) * .6, s.y] : A.bounds(s.points);
    function move(s, dx, dy) {
      if (s.points) s.points = s.points.map(([x, y]) => [r6(x + dx), r6(y + dy)]); else { s.x = r6(s.x + dx); s.y = r6(s.y + dy); }
      if (s.arc) { s.arc.x = r6(s.arc.x + dx); s.arc.y = r6(s.arc.y + dy); }
      if (s.roundRect) { s.roundRect.x = r6(s.roundRect.x + dx); s.roundRect.y = r6(s.roundRect.y + dy); }
    }

    // ---------------- overlay
    function drawBadge(c, x, y, text, color) {
      c.save();
      c.font = "600 9px " + ui.mono;
      const w = Math.ceil(c.measureText(text).width) + 8, h = 14;
      c.fillStyle = color;
      c.globalAlpha = 0.9;
      c.beginPath();
      if (c.roundRect) c.roundRect(x - w / 2, y - h / 2, w, h, 4); else c.rect(x - w / 2, y - h / 2, w, h);
      c.fill();
      c.globalAlpha = 1;
      c.fillStyle = "#ffffff";
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(text, x, y + 0.5);
      c.restore();
    }

    function overlay(c, s) {
      const S = s.toScreen;
      c.lineWidth = 1.5; c.strokeStyle = "#0a8f6a";
      for (const p of selPins()) { const a = S([p.x, p.y]), b = S(pinBase(p)); c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.lineWidth = 5; c.globalAlpha = .35; c.stroke(); c.globalAlpha = 1; c.lineWidth = 1.5; c.strokeRect(a[0] - 4, a[1] - 4, 8, 8); }
      for (const sh of selShapes()) { const b = shapeBox(sh); if (!b) continue; const a = S([b[0], b[1]]), z = S([b[2], b[3]]); c.setLineDash([4, 3]); c.strokeRect(a[0] - 3, a[1] - 3, z[0] - a[0] + 6, z[1] - a[1] + 6); c.setLineDash([]); }
      // Hidden pins show as dashed ghosts so they can still be selected.
      c.strokeStyle = "rgba(60,60,160,.6)"; c.setLineDash([3, 3]);
      for (const p of model.pins) if (p.hidden && visibleItem(p)) { const a = S([p.x, p.y]), b = S(pinBase(p)); c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke(); c.fillStyle = "rgba(60,60,160,.8)"; c.font = "10px " + ui.mono; c.fillText(p.name || p.number, b[0] + 3, b[1] - 3); }
      c.setLineDash([]);
      // Connection points (pin tips) as small crosses, like Altium's hot spots.
      c.strokeStyle = "#b04040"; c.lineWidth = 1;
      for (const p of model.pins) if (visibleItem(p)) { const a = S([p.x, p.y]); c.beginPath(); c.moveTo(a[0] - 3, a[1] - 3); c.lineTo(a[0] + 3, a[1] + 3); c.moveTo(a[0] + 3, a[1] - 3); c.lineTo(a[0] - 3, a[1] + 3); c.stroke(); }
      // Visual swap-group badges (pin swap P:<group>, part/gate swap G:<group>).
      for (const p of model.pins) {
        if (!visibleItem(p) || (!p.swapGroup && !p.partSwapGroup)) continue;
        const a = S([p.x, p.y]), b = S(pinBase(p));
        const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
        if (p.swapGroup) drawBadge(c, mx, my + 10, "P:" + p.swapGroup, swapColor("p:" + p.swapGroup));
        if (p.partSwapGroup) drawBadge(c, mx, my + (p.swapGroup ? 25 : 10), "G:" + p.partSwapGroup + (p.partSwapSeq ? "#" + p.partSwapSeq : ""), swapColor("g:" + p.partSwapGroup));
      }
      if (tool === "pin" && screenPointer) {
        const at = snapG(pointer), ghost = {...template, x: at[0], y: at[1]}, a = S(at), b = S(pinBase(ghost));
        c.strokeStyle = "#c08000"; c.lineWidth = 2; c.setLineDash([5, 3]); c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke(); c.setLineDash([]);
        c.fillStyle = "#c08000"; c.font = "11px " + ui.mono; c.fillText(template.number + (template.name ? " " + template.name : ""), b[0] + 4, b[1] - 4);
      }
      if (tool === "pin-array" && screenPointer) {
        const at = snapG(pointer), previewPins = generatePinArray({...pinArrayOpts, startPos: at});
        c.strokeStyle = "#c08000"; c.lineWidth = 1.8; c.setLineDash([5, 3]);
        for (const gp of previewPins) {
          const a = S([gp.x, gp.y]), b = S(pinBase(gp));
          c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke();
        }
        c.setLineDash([]);
        c.fillStyle = "#c08000"; c.font = "10px " + ui.mono;
        for (const gp of previewPins) { const b = S(pinBase(gp)); c.fillText(gp.number + (gp.name ? " " + gp.name : ""), b[0] + 4, b[1] - 3); }
      }
      if (drawing) {
        const pts = [...drawing.points, snapG(pointer)];
        c.strokeStyle = "#c08000"; c.setLineDash([5, 3]); c.beginPath();
        if (drawing.kind === "rect") { const a = S(pts[0]), b = S(pts.at(-1)); c.rect(a[0], a[1], b[0] - a[0], b[1] - a[1]); }
        else if (drawing.kind === "roundrect") {
          const rr = roundRectPoints(pts[0][0], pts[0][1], pts.at(-1)[0], pts.at(-1)[1], roundRectRadius);
          rr.forEach((p, i) => { const q = S(p); if (i) c.lineTo(q[0], q[1]); else c.moveTo(q[0], q[1]); });
          if (rr.length) c.closePath();
        }
        else if (drawing.kind === "circle" || drawing.kind === "arc" && pts.length === 2) { const a = S(pts[0]), b = S(pts.at(-1)); c.arc(a[0], a[1], Math.hypot(b[0] - a[0], b[1] - a[1]), 0, Math.PI * 2); }
        else if (drawing.kind === "ellipse") {
          const cx = (pts[0][0] + pts.at(-1)[0]) / 2, cy = (pts[0][1] + pts.at(-1)[1]) / 2;
          const rx = Math.abs(pts.at(-1)[0] - pts[0][0]) / 2, ry = Math.abs(pts.at(-1)[1] - pts[0][1]) / 2;
          const g = rx > 0 && ry > 0 ? ellipsePoints(cx, cy, rx, ry, 0, 360) : null;
          if (g) g.points.forEach((p, i) => { const q = S(p); if (i) c.lineTo(q[0], q[1]); else c.moveTo(q[0], q[1]); });
        }
        else if (drawing.kind === "arc") { const [cx, cy] = pts[0], r = Math.hypot(pts[1][0] - cx, pts[1][1] - cy), a0 = Math.atan2(pts[1][1] - cy, pts[1][0] - cx) * 180 / Math.PI, a1 = Math.atan2(pts[2][1] - cy, pts[2][0] - cx) * 180 / Math.PI; arcPoints(cx, cy, r, a0, a1).forEach((p, i) => { const q = S(p); if (i) c.lineTo(q[0], q[1]); else c.moveTo(q[0], q[1]); }); }
        else if (drawing.kind === "bezier") {
          pts.forEach((p, i) => { const q = S(p); if (i) c.lineTo(q[0], q[1]); else c.moveTo(q[0], q[1]); });
          c.stroke();
          if (pts.length >= 4 && (pts.length - 1) % 3 === 0) {
            c.setLineDash([]); c.beginPath();
            bezierPoints(pts, 16).forEach((p, i) => { const q = S(p); if (i) c.lineTo(q[0], q[1]); else c.moveTo(q[0], q[1]); });
          }
        }
        else {
          pts.forEach((p, i) => { const q = S(p); if (i) c.lineTo(q[0], q[1]); else c.moveTo(q[0], q[1]); });
          if (drawing.kind === "polygon" && pts.length >= 3) c.closePath();
        }
        c.stroke(); c.setLineDash([]);
      }
      if (drag?.marquee) { const a = S(drag.from), b = S(drag.to); c.strokeStyle = "#0a8f6a"; c.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); }
    }

    // ---------------- tools and pointer
    function setTool(id) {
      globalThis.WaffleCamera.stopWheel(stage.view);
      if ((drawing?.kind === "line" && drawing.points.length > 1) || (drawing?.kind === "polygon" && drawing.points.length > 2)) finishDrawing();
      tool = id; drawing = null;
      if (id === "pin") template.number = nextPinNumber();
      if (id === "pin-array") pinArrayOpts.startNumber = nextPinNumber();
      for (const [k, b] of toolButtons) b.setAttribute("aria-pressed", String(k === id));
      canvas.style.cursor = id === "select" ? "default" : "crosshair";
      const help = {
        select: "Click to select, drag to move on the 2.54 mm grid. Double-click a pin to rename it.",
        pin: ". {rotate} turns it. The next pin follows below.",
        "pin-array": "Click to place a bus / array of pins. {rotate} rotates pin orientation.",
        rect: "Click two corners.",
        roundrect: "Click two corners for a rounded rectangle.",
        line: "Click points. Double-click or press {enter} to finish.",
        polygon: "Click vertices. Double-click or press {enter} to close polygon.",
        arc: "Click the centre, the start and the end (counter-clockwise).",
        circle: "Click the centre, then the radius.",
        ellipse: "Click two bounding-box corners for an ellipse (edit start/end angles for an elliptical arc).",
        bezier: "Click 4 control points (start, ctrl 1, ctrl 2, end). Press {enter} after 4+ points.",
        text: "Click to place text."
      }[id];
      hint.replaceChildren(id === "pin" ? "Click to place pin " + template.number : "", ...shortcutText(help || ""));
      renderSide(); stage.render();
    }
    function nextPinNumber() {
      const nums = model.pins.map(p => String(p.number)), ints = nums.filter(n => /^\d+$/.test(n)).map(Number);
      if (!nums.length) return "1";
      if (ints.length === nums.length) return String(Math.max(...ints) + 1);
      let n = incrementPinNumber(nums.at(-1)); const used = new Set(nums); while (used.has(n)) n = incrementPinNumber(n); return n;
    }
    const localPoint = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    canvas.addEventListener("pointermove", e => {
      screenPointer = localPoint(e); pointer = stage.toLocal(screenPointer);
      const at = snapG(pointer); coords.textContent = "X " + at[0].toFixed(2) + "  Y " + at[1].toFixed(2) + " mm  (" + (at[0] / .254).toFixed(0) + ", " + (at[1] / .254).toFixed(0) + " × 10 mil)";
      if (drag?.move) {
        const d = pointer.map((v, k) => freeTouch() ? v - drag.start[k] : A.snap(v - drag.start[k], drag.pins ? G : G / 2));
        drag.aim = d.map((v, k) => drag.start[k] + v);
        if (d[0] || d[1] || drag.moved) {
          if (drag.copy && !drag.moved) {
            const pins = [], shapes = [];
            for (const [i, x, y] of drag.origin.pins) {
              const pin = {...clone(model.pins[i]), nativeId: A.id(), nativeIdOwner: source.id, number: nextPinNumber()};
              delete pin.id;
              pins.push([model.pins.push(pin) - 1, x, y]);
            }
            for (const [, s] of drag.origin.shapes) shapes.push([model.shapes.push(clone(s)) - 1, s]);
            drag.origin = {pins, shapes}; selection = {pins: new Set(pins.map(a => a[0])), shapes: new Set(shapes.map(a => a[0]))};
          }
          drag.moved = true;
          for (const [i, x, y] of drag.origin.pins) { model.pins[i].x = r6(x + d[0]); model.pins[i].y = r6(y + d[1]); }
          for (const [i, s0] of drag.origin.shapes) { const s = clone(s0); move(s, d[0], d[1]); model.shapes[i] = s; }
        }
      } else if (drag?.marquee) drag.to = pointer;
      stage.render();
    });
    canvas.addEventListener("pointerleave", () => { screenPointer = null; stage.render(); });
    canvas.addEventListener("pointerdown", e => {
      if (e.button !== 0) return;
      canvas.focus(); screenPointer = localPoint(e); pointer = stage.toLocal(screenPointer);
      const at = snapG(pointer);
      if (tool === "select") {
        const h = hit(pointer);
        if (h) {
          const key = h.type === "pin" ? "pins" : "shapes";
          const copy = e.pointerType === "touch" && e.ctrlKey;
          if (e.shiftKey || e.metaKey || e.ctrlKey && !copy) { const set = selection[key]; if (set.has(h.index)) set.delete(h.index); else set.add(h.index); }
          else if (!selection[key].has(h.index)) { clearSel(); selection[key].add(h.index); }
          drag = {move: true, copy, start: pointer, before: state(), pins: selection.pins.size > 0, origin: {pins: [...selection.pins].map(i => [i, model.pins[i].x, model.pins[i].y]), shapes: [...selection.shapes].map(i => [i, clone(model.shapes[i])])}};
        } else { if (!e.shiftKey) clearSel(); drag = {marquee: true, from: pointer, to: pointer}; }
        if (!globalThis.WaffleCanvasInput?.isReplay(e)) canvas.setPointerCapture?.(e.pointerId); renderSide(); stage.render(); return;
      }
      placeAt(at, e);
    });
    function placeAt(at, e) {
      if (tool === "pin") {
        change(() => { model.pins.push({...clone(template), nativeId: A.id(), nativeIdOwner: source.id, x: at[0], y: at[1], ...(model.parts > 1 ? {part: gate} : {})}); });
        template.number = incrementPinNumber(template.number);
        if (/\d+$/.test(template.name)) template.name = incrementPinNumber(template.name);
        hint.replaceChildren("Placed. Next pin " + template.number + ".", ...shortcutText(" Press {escape} to stop placing pins."));
        renderSide(); return;
      }
      if (tool === "pin-array") {
        const created = generatePinArray({...pinArrayOpts, startPos: at, nativeIdOwner: source.id, ...(model.parts > 1 ? {part: gate} : {})});
        change(() => {
          const startIdx = model.pins.length;
          for (const p of created) model.pins.push(p);
          selection = {pins: new Set(created.map((_, k) => startIdx + k)), shapes: new Set()};
        });
        pinArrayOpts.startNumber = nextPinNumber();
        pinArrayOpts.nameStart = (Number(pinArrayOpts.nameStart) || 0) + created.length;
        hint.replaceChildren("Placed " + created.length + " pins.", ...shortcutText(" Press {escape} to stop."));
        renderSide(); return;
      }
      if (tool === "text") { change(() => { model.shapes.push({kind: "text", text: "Text", x: at[0], y: at[1], size: 2.032, align: "left", ...tag()}); }); selection = {pins: new Set(), shapes: new Set([model.shapes.length - 1])}; setTool("select"); return; }
      if (!drawing) { drawing = {kind: tool, points: [at]}; stage.render(); return; }
      if (e.detail > 1 && (tool === "line" || tool === "polygon")) { finishDrawing(); return; }
      drawing.points.push(at);
      if (tool === "rect" || tool === "roundrect" || tool === "circle" || tool === "ellipse"
        || (tool === "arc" && drawing.points.length === 3)
        || (tool === "bezier" && drawing.points.length === 4)) finishDrawing();
      stage.render();
    }
    for (const type of ["pointercancel", "lostpointercapture"]) canvas.addEventListener(type, e => {
      if (e.type === "lostpointercapture" && !drag) return;
      const before = drag?.moved && drag.before; drag = null;
      if (before) restore(before); else stage.render();
    });
    canvas.addEventListener("pointerup", () => {
      if (drag?.move && drag.moved) { undo.push(drag.before); redo.length = 0; refresh(); }
      else if (drag?.marquee) {
        const b = [Math.min(drag.from[0], drag.to[0]), Math.min(drag.from[1], drag.to[1]), Math.max(drag.from[0], drag.to[0]), Math.max(drag.from[1], drag.to[1])];
        if ((b[2] - b[0]) * stage.scale() > 3) {
          model.pins.forEach((p, i) => { if (visibleItem(p) && p.x >= b[0] && p.x <= b[2] && p.y >= b[1] && p.y <= b[3]) selection.pins.add(i); });
          model.shapes.forEach((s, i) => { const r = shapeBox(s); if (visibleItem(s) && r && r[0] >= b[0] && r[2] <= b[2] && r[1] >= b[1] && r[3] <= b[3]) selection.shapes.add(i); });
        }
        renderSide();
      }
      drag = null; stage.render();
    });
    canvas.addEventListener("dblclick", () => {
      if (drawing?.kind === "line" || drawing?.kind === "polygon") { finishDrawing(); return; }
      const h = hit(pointer);
      if (h?.type === "pin") { tab = "props"; renderSide(); pane.querySelector('input[aria-label="Name"]')?.focus(); }
    });
    function finishDrawing() {
      const d = drawing; drawing = null; if (!d) return;
      change(() => {
        const t = tag();
        if (d.kind === "rect") { const [a, b] = d.points; if (a[0] !== b[0] && a[1] !== b[1]) model.shapes.push({kind: "path", style: "body", closed: true, fill: true, points: [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]], ...t}); }
        if (d.kind === "roundrect") { const [a, b] = d.points; const sh = buildRoundRectShape(a[0], a[1], b[0], b[1], roundRectRadius, t); if (sh) model.shapes.push(sh); }
        if (d.kind === "line" && d.points.length > 1) model.shapes.push({kind: "path", style: "body", points: d.points, ...t});
        if (d.kind === "polygon" && d.points.length > 2) { const sh = buildPolygonShape(d.points, true, true, t); if (sh) model.shapes.push(sh); }
        if (d.kind === "circle") { const [a, b] = d.points, r = r6(Math.hypot(b[0] - a[0], b[1] - a[1])); if (r) model.shapes.push({kind: "circle", style: "body", x: a[0], y: a[1], r, ...t}); }
        if (d.kind === "ellipse") {
          const [a, b] = d.points, cx = r6((a[0] + b[0]) / 2), cy = r6((a[1] + b[1]) / 2), rx = r6(Math.abs(b[0] - a[0]) / 2), ry = r6(Math.abs(b[1] - a[1]) / 2);
          const sh = buildEllipseShape(cx, cy, rx, ry, 0, 360, t);
          if (sh) model.shapes.push(sh);
        }
        if (d.kind === "bezier" && d.points.length >= 4 && (d.points.length - 1) % 3 === 0) {
          const sh = buildBezierShape(d.points, 16, t);
          if (sh) model.shapes.push(sh);
        }
        if (d.kind === "arc") {
          const [c, p, q] = d.points, r = r6(Math.hypot(p[0] - c[0], p[1] - c[1]));
          const start = r6(Math.atan2(p[1] - c[1], p[0] - c[0]) * 180 / Math.PI), end = r6(Math.atan2(q[1] - c[1], q[0] - c[0]) * 180 / Math.PI);
          if (r) model.shapes.push({kind: "path", style: "body", points: arcPoints(c[0], c[1], r, start, end), arc: {x: c[0], y: c[1], r, start, end}, ...t});
        }
      });
    }
    // ---------------- keyboard
    dlg.addEventListener("keydown", e => {
      if (ui.activationKey(e)) return;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName), mod = e.metaKey || e.ctrlKey, k = e.key;
      if (mod && k.toLowerCase() === "s") { e.preventDefault(); save(false); return; }
      if (typing) { if (k === "Escape") { e.preventDefault(); e.target.blur(); canvas.focus(); } return; }
      if (mod && k.toLowerCase() === "z") { e.preventDefault(); doUndo(!e.shiftKey); return; }
      if (mod && k.toLowerCase() === "y") { e.preventDefault(); doUndo(false); return; }
      if (k === "Escape") { e.preventDefault(); if (drawing) { drawing = null; stage.render(); } else if (tool !== "select") setTool("select"); else if (selection.pins.size || selection.shapes.size) { clearSel(); renderSide(); stage.render(); } else tryClose(); return; }
      if (k === " ") {
        e.preventDefault();
        if (tool === "pin") { template.orientation = ORIENT[(ORIENT.indexOf(template.orientation) + 1) % 4]; stage.render(); }
        else if (tool === "pin-array") { pinArrayOpts.orientation = ORIENT[(ORIENT.indexOf(pinArrayOpts.orientation) + 1) % 4]; pinArrayOpts.stepDir = (pinArrayOpts.orientation === "left" || pinArrayOpts.orientation === "right") ? "down" : "right"; renderSide(); stage.render(); }
        else if (selection.pins.size) change(() => selPins().forEach(p => { p.orientation = ORIENT[(ORIENT.indexOf(p.orientation) + 1) % 4]; }));
        return;
      }
      if (k === "Enter" && drawing) { e.preventDefault(); finishDrawing(); return; }
      if (k === "Delete" || k === "Backspace") { e.preventDefault(); change(() => { model.pins = model.pins.filter((_, i) => !selection.pins.has(i)); model.shapes = model.shapes.filter((_, i) => !selection.shapes.has(i)); clearSel(); }); return; }
      if (mod && k.toLowerCase() === "a") { e.preventDefault(); selection = {pins: new Set([...model.pins.keys()].filter(i => visibleItem(model.pins[i]))), shapes: new Set([...model.shapes.keys()].filter(i => visibleItem(model.shapes[i])))}; renderSide(); stage.render(); return; }
      if (k.startsWith("Arrow")) { e.preventDefault(); const st = e.shiftKey ? 5 * G : G, d = {ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, -st], ArrowDown: [0, st]}[k]; change(() => { for (const p of selPins()) { p.x = r6(p.x + d[0]); p.y = r6(p.y + d[1]); } for (const s of selShapes()) move(s, d[0], d[1]); }); return; }
      if (mod || e.altKey) return;
      const t = TOOLS.find(([, , key]) => key === k.toUpperCase())?.[0];
      if (t) { e.preventDefault(); setTool(t); return; }
      if (k === "f" || k === "F") { e.preventDefault(); stage.fit(); return; }
      if (k === "+" || k === "=") stage.zoom(1.25); if (k === "-") stage.zoom(.8);
    });

    // ---------------- side panel
    const field = ui.propertyFields(), section = ui.editorSection;
    const ELEC = L.ELECTRICAL.map((t, i) => [String(i), t]);
    const modeOptions = () => [["all", "All modes"], ...model.displayModes.map((m, i) => [String(i), m])];
    function pinFields(s, pins, apply, indices) {
      const same = k => pins.every(p => JSON.stringify(p[k]) === JSON.stringify(pins[0][k])) ? pins[0][k] : undefined;
      const set = (k, v) => apply(p => { if (v === undefined || v === false) delete p[k]; else p[k] = v; });
      if (pins.length === 1) { const pr = el("div", null, "fe-pair"); s.append(pr); field(pr, "Number", pins[0].number, v => set("number", String(v).trim())); field(pr, "Name", pins[0].name, v => set("name", String(v))); }
      field(s, "Electrical type", same("electrical") != null ? String(same("electrical")) : "", v => v !== "" && apply(p => L.setPinElectrical(p, +v)), {values: [["", "—"], ...ELEC]});
      const pr = el("div", null, "fe-pair"); s.append(pr);
      field(pr, "Length", same("length") ?? "", v => set("length", v), {number: true, min: 0});
      field(pr, "Orientation", same("orientation") || "", v => v && set("orientation", v), {values: [["", "—"], ["left", "← Left"], ["right", "→ Right"], ["up", "↑ Up"], ["down", "↓ Down"]]});
      const flags = el("div", null, "se-flags"); s.append(flags);
      for (const [k, t, title] of [["hidden", "Hidden", "Hidden pins keep their connection point; use for implicit power pins"], ["inverted", "Inverted (dot)", ""], ["clock", "Clock", ""], ["hideName", "Hide name", ""], ["hideNumber", "Hide number", ""]]) field(flags, t, pins.every(p => p[k]), v => set(k, v || undefined), {check: true, title});
      if (pins.some(p => p.hidden)) field(s, "Connect to", same("connectTo") ?? "", v => set("connectTo", String(v).trim() || undefined), {title: "Implicit power net for hidden power pins (defaults to pin name when empty)"});
      if (model.parts > 1) field(s, "Gate", same("part") != null ? String(same("part")) : "", v => v !== "" && set("part", +v || undefined), {values: [["", "—"], ["0", "All gates (shared)"], ...Array.from({length: model.parts}, (_, i) => [String(i + 1), "Gate " + gateName(i + 1)])]});
      if (hasModes()) {
        const curModes = pins.map(itemDisplayMode);
        const sameMode = curModes.every(m => m === curModes[0]) ? (curModes[0] == null ? "all" : String(curModes[0])) : "";
        field(s, "Display mode", sameMode, v => { if (v === "") return; apply(p => setItemDisplayMode(p, v === "all" ? null : +v)); }, {values: [["", "—"], ...modeOptions()]});
      }
      // Swap groups (pin swap + part/gate swap + optional seq)
      const sw = el("div", null, "fe-pair"); s.append(sw);
      field(sw, "Pin swap", same("swapGroup") ?? "", v => set("swapGroup", cleanSwap(v) || undefined), {title: "Pin swap group (interchangeable pins within the same gate)"});
      field(sw, "Part swap", same("partSwapGroup") ?? "", v => apply(p => { const c = cleanSwap(v); if (c) p.partSwapGroup = c; else { delete p.partSwapGroup; delete p.partSwapSeq; } }), {title: "Part/gate swap group (equivalent pins across swappable gates)"});
      field(s, "Swap seq", same("partSwapSeq") ?? "", v => apply(p => { const c = cleanSwap(v); if (c && cleanSwap(p.partSwapGroup)) p.partSwapSeq = c; else delete p.partSwapSeq; }), {title: "Optional part swap sequence identifier"});
      if (indices && indices.length) {
        const bulk = el("div", null, "se-table-actions");
        bulk.append(
          ui.button("Assign pin swap", () => change(() => assignSwapGroup(model.pins, indices, {pinSwapGroup: nextSwapGroupId(model.pins, "swapGroup")})), "lib-mini"),
          ui.button("Assign part swap", () => change(() => assignSwapGroup(model.pins, indices, {partSwapGroup: nextSwapGroupId(model.pins, "partSwapGroup")})), "lib-mini"),
          ui.button("Clear swaps", () => change(() => clearSwapGroups(model.pins, indices)), "lib-mini")
        );
        s.append(bulk);
      }
      if (pins.length === 1) { const pq = el("div", null, "fe-pair"); s.append(pq); field(pq, "X", pins[0].x, v => set("x", v), {number: true}); field(pq, "Y", pins[0].y, v => set("y", v), {number: true}); }
    }
    function renderSide() {
      for (const b of tabs.children) {
        const active = b.dataset.tab === tab;
        b.setAttribute("aria-selected", String(active));
        b.setAttribute("aria-pressed", String(active));
      }
      pane.replaceChildren();
      if (tab === "pins") { pinTable(); return; }
      if (tab === "models") { modelsTab(); return; }
      if (tool === "pin") { const s = section(pane, "New pin"); const pr = el("div", null, "fe-pair"); s.append(pr); field(pr, "Number", template.number, v => { template.number = String(v); }); field(pr, "Name", template.name, v => { template.name = String(v); }); pinFields(s, [template], fn => { fn(template); stage.render(); }); return; }
      if (tool === "pin-array") {
        const s = section(pane, "Pin array / bus");
        const r1 = el("div", null, "fe-pair"); s.append(r1);
        field(r1, "Count", pinArrayOpts.count, v => { pinArrayOpts.count = Math.max(1, Math.min(128, Math.round(v))); stage.render(); }, {number: true, min: 1});
        field(r1, "Start #", pinArrayOpts.startNumber, v => { pinArrayOpts.startNumber = String(v).trim() || "1"; stage.render(); });
        const r2 = el("div", null, "fe-pair"); s.append(r2);
        field(r2, "Name prefix", pinArrayOpts.namePrefix, v => { pinArrayOpts.namePrefix = String(v); stage.render(); });
        field(r2, "Start index", pinArrayOpts.nameStart, v => { pinArrayOpts.nameStart = Math.round(v); stage.render(); }, {number: true});
        const r3 = el("div", null, "fe-pair"); s.append(r3);
        field(r3, "Pitch", pinArrayOpts.pitch, v => { if (v > 0) { pinArrayOpts.pitch = v; stage.render(); } }, {number: true, min: 0.254});
        field(r3, "Length", pinArrayOpts.length, v => { if (v >= 0) { pinArrayOpts.length = v; stage.render(); } }, {number: true, min: 0});
        const r4 = el("div", null, "fe-pair"); s.append(r4);
        field(r4, "Orientation", pinArrayOpts.orientation, v => { pinArrayOpts.orientation = v; pinArrayOpts.stepDir = (v === "left" || v === "right") ? "down" : "right"; renderSide(); stage.render(); }, {values: [["left", "← Left"], ["right", "→ Right"], ["up", "↑ Up"], ["down", "↓ Down"]]});
        field(r4, "Step direction", pinArrayOpts.stepDir, v => { pinArrayOpts.stepDir = v; stage.render(); }, {values: [["down", "↓ Down"], ["up", "↑ Up"], ["right", "→ Right"], ["left", "← Left"]]});
        field(s, "Bus style", pinArrayOpts.busStyle, v => { pinArrayOpts.busStyle = v; stage.render(); }, {values: [["plain", "D0, D1, …"], ["bracket", "D[0], D[1], …"]]});
        field(s, "Electrical type", String(pinArrayOpts.electrical), v => { pinArrayOpts.electrical = +v; stage.render(); }, {values: ELEC});
        s.append(el("p", "Click on the canvas to place all " + pinArrayOpts.count + " pins at once.", "fe-note"));
        return;
      }
      if (tool === "roundrect") {
        const s = section(pane, "Rounded rectangle");
        field(s, "Corner radius", roundRectRadius, v => { if (v >= 0) { roundRectRadius = v; stage.render(); } }, {number: true, min: 0});
        return;
      }
      const pins = selPins(), shapes = selShapes();
      if (pins.length) {
        const s = section(pane, pins.length === 1 ? "Pin " + pins[0].number : pins.length + " pins");
        pinFields(s, pins, fn => change(() => pins.forEach(fn)), [...selection.pins]);
      }
      if (shapes.length === 1) {
        const sh = shapes[0];
        const headingLabel = sh.arc ? "Arc" : sh.ellipse ? "Ellipse / elliptical arc" : sh.bezier ? "Bezier curve" : sh.roundRect ? "Rounded rectangle" : sh.kind === "path" ? (sh.closed ? "Rectangle / polygon" : "Polyline") : sh.kind === "circle" ? "Circle" : "Text";
        const s = section(pane, headingLabel);
        if (sh.kind === "text") { field(s, "Text", sh.text, v => change(() => { sh.text = v; })); const pr = el("div", null, "fe-pair"); s.append(pr); field(pr, "Size", sh.size ?? 2.032, v => change(() => { sh.size = v; }), {number: true, min: .1}); field(pr, "Rotation °", sh.angle ?? 0, v => change(() => { sh.angle = v; }), {number: true}); field(s, "Align", sh.align || "left", v => change(() => { sh.align = v; }), {values: ["left", "center", "right"]}); }
        if (sh.roundRect) {
          field(s, "Corner radius", sh.roundRect.r, v => change(() => {
            const rr = sh.roundRect, nr = r6(Math.max(0, Math.min(v, rr.w / 2, rr.h / 2)));
            rr.r = nr;
            sh.points = roundRectPoints(rr.x, rr.y, rr.x + rr.w, rr.y + rr.h, nr);
          }), {number: true, min: 0});
        }
        if (sh.arc) {
          const pr = el("div", null, "fe-pair"); s.append(pr); field(pr, "Radius", sh.arc.r, v => change(() => { sh.arc.r = v; sh.points = arcPoints(sh.arc.x, sh.arc.y, v, sh.arc.start, sh.arc.end); }), {number: true, min: .01});
          const pq = el("div", null, "fe-pair"); s.append(pq); field(pq, "Start °", sh.arc.start, v => change(() => { sh.arc.start = v; sh.points = arcPoints(sh.arc.x, sh.arc.y, sh.arc.r, v, sh.arc.end); }), {number: true}); field(pq, "End °", sh.arc.end, v => change(() => { sh.arc.end = v; sh.points = arcPoints(sh.arc.x, sh.arc.y, sh.arc.r, sh.arc.start, v); }), {number: true});
        }
        if (sh.ellipse) {
          const ep = ellipseParams(sh);
          if (ep) {
            const rebuild = (rx, ry, start, end) => change(() => {
              const g = ellipsePoints(ep.cx, ep.cy, rx, ry, start, end);
              if (!g) return;
              sh.points = g.points; sh.ellipse = g.ellipse;
              if (g.closed) sh.closed = true; else { delete sh.closed; delete sh.fill; }
            });
            const pr = el("div", null, "fe-pair"); s.append(pr);
            field(pr, "Radius X", ep.rx, v => { if (v > 0) rebuild(v, ep.ry, ep.start, ep.end); }, {number: true, min: .01});
            field(pr, "Radius Y", ep.ry, v => { if (v > 0) rebuild(ep.rx, v, ep.start, ep.end); }, {number: true, min: .01});
            const pq = el("div", null, "fe-pair"); s.append(pq);
            field(pq, "Start °", ep.start, v => rebuild(ep.rx, ep.ry, v, ep.end), {number: true});
            field(pq, "End °", ep.end, v => rebuild(ep.rx, ep.ry, ep.start, v), {number: true});
          }
        }
        if (sh.bezier?.controlPoints && sh.points?.length) {
          const p0 = sh.points[0], rel = sh.bezier.controlPoints;
          rel.forEach((cp, idx) => {
            const pr = el("div", null, "fe-pair"); s.append(pr);
            const ax = r6(p0[0] + cp[0] - rel[0][0]), ay = r6(p0[1] + cp[1] - rel[0][1]);
            const updatePt = (nx, ny) => change(() => {
              const abs = rel.map(q => [r6(p0[0] + q[0] - rel[0][0]), r6(p0[1] + q[1] - rel[0][1])]);
              abs[idx] = [r6(nx), r6(ny)];
              const next = buildBezierShape(abs, 16);
              if (next) { sh.points = next.points; sh.bezier = next.bezier; }
            });
            field(pr, "P" + idx + " X", ax, v => updatePt(v, ay), {number: true});
            field(pr, "P" + idx + " Y", ay, v => updatePt(ax, v), {number: true});
          });
        }
        if (sh.kind === "circle") field(s, "Radius", sh.r, v => change(() => { sh.r = v; }), {number: true, min: .01});
        if (sh.kind !== "text") { field(s, "Line width", sh.width ?? "", v => change(() => { sh.width = v || undefined; }), {number: true, min: 0, placeholder: "0.254"}); field(s, "Filled", sh.fill, v => change(() => { sh.fill = v || undefined; if (v && sh.kind === "path") sh.closed = true; }), {check: true}); }
        if (model.parts > 1) field(s, "Gate", String(sh.part ?? 0), v => change(() => { if (+v) sh.part = +v; else delete sh.part; }), {values: [["0", "All gates"], ...Array.from({length: model.parts}, (_, i) => [String(i + 1), "Gate " + gateName(i + 1)])]});
        if (hasModes()) {
          const dm = itemDisplayMode(sh);
          field(s, "Display mode", dm == null ? "all" : String(dm), v => change(() => setItemDisplayMode(sh, v === "all" ? null : +v)), {values: modeOptions()});
        }
      }
      if (!pins.length && !shapes.length) componentProps();
    }
    function componentProps() {
      const s = section(pane, "Component");
      field(s, "Name", meta.name, v => change(() => { meta.name = String(v).trim(); }));
      const pr = el("div", null, "fe-pair"); s.append(pr);
      field(pr, "Prefix", meta.prefix, v => change(() => { meta.prefix = String(v).trim(); })); field(pr, "Default value", meta.value, v => change(() => { meta.value = v; }));
      field(s, "Description", meta.description, v => change(() => { meta.description = v; }));
      const lifeStates = S?.LIFECYCLE_STATES || ["draft", "review", "released", "deprecated", "obsolete"];
      const lifeLabels = S?.LIFECYCLE_LABELS || {draft: "Draft", review: "In Review", released: "Released", deprecated: "Deprecated", obsolete: "Obsolete"};
      field(s, "Lifecycle", meta.state, v => change(() => { meta.state = v; }), {values: lifeStates.map(st => [st, lifeLabels[st] || st])});
      const g = section(pane, "Gates and display modes");
      const row = el("div", null, "fe-pair"); g.append(row);
      field(row, "Gates", model.parts, v => change(() => { const n = Math.max(1, Math.min(26, Math.round(v))); if (n > 1 && model.parts <= 1) { model.pins.forEach(p => { if (p.part == null) p.part = 1; }); model.shapes.forEach(s => { if (s.part == null && s.style !== "pin") s.part = 1; }); } model.parts = n; if (n <= 1) { model.pins.forEach(p => delete p.part); model.shapes.forEach(s => delete s.part); } gate = Math.min(gate, n); }), {number: true, min: 1});
      field(row, "De Morgan view", model.alternate, v => change(() => {
        if (v) {
          if (model.displayModes.length < 2) addDisplayMode(model, "De Morgan");
        } else {
          while (model.displayModes.length > 1) removeDisplayMode(model, model.displayModes.length - 1);
          displayMode = 0;
        }
      }), {check: true});
      const modeList = el("div", null, "se-mode-list");
      model.displayModes.forEach((mName, mi) => {
        const mr = el("div", null, "se-mode-row");
        const inp = el("input", null, "ui-field");
        inp.value = mName;
        inp.setAttribute("aria-label", "Display mode " + (mi + 1) + " name");
        inp.onchange = () => change(() => { renameDisplayMode(model, mi, inp.value); });
        mr.append(inp);
        if (mi > 0) {
          const rm = globalThis.WaffleUIKit
            ? WaffleUIKit.iconButton("minus", "Remove display mode " + mName, {size: "sm", run: () => change(() => { removeDisplayMode(model, mi); if (displayMode >= model.displayModes.length) displayMode = model.displayModes.length - 1; })})
            : ui.button("−", () => change(() => { removeDisplayMode(model, mi); if (displayMode >= model.displayModes.length) displayMode = model.displayModes.length - 1; }), "lib-mini", "quiet");
          mr.append(rm);
        }
        modeList.append(mr);
      });
      g.append(modeList);
      const modeActs = el("div", null, "se-table-actions");
      modeActs.append(ui.button("Add display mode", () => change(() => { displayMode = addDisplayMode(model); }), "lib-mini"));
      if (model.parts > 1) modeActs.append(ui.button("Copy gate " + gateName(gate) + " drawing to every gate", () => change(() => copyGate()), "lib-mini"));
      g.append(modeActs);
      g.append(el("p", "Pins in gate 0 (\"All gates\") — usually power — appear on every gate. Display modes switch alternate symbol views (Normal, De Morgan, IEEE, …).", "fe-note"));
      const fpS = section(pane, "Footprints");
      const K = globalThis.WaffleUIKit;
      const fps = footprintChoices(ctx.library || []);
      const attached = S?.footprintsOf ? S.footprintsOf(source) : (source.footprint ? [source.footprint] : []);
      const activeFpName = (S?.activeFootprintName ? S.activeFootprintName(source) : (source.activeFootprint || source.footprint?.name || "")).toUpperCase();
      field(fpS, "Use footprint of", "", v => {
        const d = fps.find(x => x.id === v);
        if (d) change(() => {
          if (S && Array.isArray(source.footprints) && source.footprints.length) {
            S.addFootprint(source, d.footprint, {activate: true, replace: true});
          } else {
            source.footprint = clone(d.footprint);
            if (source.footprint.name) source.footprintName = source.footprint.name;
          }
        });
      }, {values: [["", source.footprint ? "Keep " + (source.footprint.name || "current") : "— none —"], ...fps.map(d => [d.id, d.label])]});
      if (S) {
        const attachedNames = new Set(attached.map(f => String(f.name || "").trim().toUpperCase()));
        const addChoices = fps.filter(d => !attachedNames.has(String(d.footprint?.name || d.name || "").trim().toUpperCase()));
        if (addChoices.length) {
          field(fpS, "Add alternate", "", v => {
            const d = addChoices.find(x => x.id === v);
            if (d) change(() => { S.addFootprint(source, d.footprint, {activate: !source.footprint}); });
          }, {values: [["", "— attach footprint —"], ...addChoices.map(d => [d.id, d.label])]});
        }
      }
      if (attached.length > 1 && K?.list && K?.row && S) {
        const rows = attached.map(fp => {
          const name = fp.name || "Footprint", isActive = name.trim().toUpperCase() === activeFpName;
          const pads = (fp.pads || []).filter(p => !p.thermalVia).length;
          const row = K.row({
            title: name,
            detail: pads + (pads === 1 ? " pad" : " pads"),
            meta: isActive ? K.badge("Default", "accent") : null,
            current: isActive,
            role: "listitem",
            actions: [K.iconButton("minus", "Remove footprint " + name, {size: "sm", run: e => { e.stopPropagation(); change(() => { S.removeFootprint(source, name); }); }})],
            run: !isActive ? () => change(() => { S.setActiveFootprint(source, name); }) : undefined
          });
          row.dataset.footprintName = name;
          return row;
        });
        fpS.append(K.list(rows, {role: "list", label: "Attached footprints"}));
      }
      // The current footprint, drawn by the board renderer (WaffleCanvas.preview).
      if (source.footprint && globalThis.WaffleCanvas?.preview) {
        const c = el("canvas", null, "se-fp-preview"); c.setAttribute("role", "img"); c.setAttribute("aria-label", "Footprint " + (source.footprint.name || "") + ", " + (source.footprint.pads || []).length + " pads");
        fpS.append(c, el("p", (source.footprint.name || "Footprint") + " · " + ((n => n + (n === 1 ? " pad" : " pads"))((source.footprint.pads || []).filter(p => !p.thermalVia).length)), "fe-note"));
        requestAnimationFrame(() => { if (c.isConnected) try { WaffleCanvas.preview(c, {footprint: source.footprint}, "pcb"); } catch {} });
      }
      const pm = section(pane, "Parameters");
      for (const [k, v] of Object.entries(meta.parameters)) { const r = el("div", null, "fe-pair se-param"); pm.append(r); field(r, "Name", k, nk => change(() => { const val = meta.parameters[k]; delete meta.parameters[k]; if (String(nk).trim()) meta.parameters[String(nk).trim()] = val; })); field(r, "Value", v, nv => change(() => { meta.parameters[k] = nv; })); }
      pm.append(ui.button("Add parameter", () => change(() => { let k = "Parameter", n = 1; while (k in meta.parameters) k = "Parameter " + ++n; meta.parameters[k] = ""; }), "lib-mini"));
    }
    function footprintChoices(library) {
      const C = globalThis.WaffleCatalogue, ids = new Set(library.map(d => d.id));
      let defs = library.filter(d => d.footprint && !d.mirrorOf && d.id !== source.id && !(C && C.hidden(d, ids)));
      if (C) defs = C.uniqueFootprints(defs);
      else { const seen = new Set(); defs = defs.filter(d => { const k = (d.footprint.name || d.name) + "|" + JSON.stringify((d.footprint.pads || []).map(A.terminalGeometry)); if (seen.has(k)) return false; seen.add(k); return true; }); }
      const out = defs.map(d => ({id: d.id, footprint: d.footprint, name: d.footprint.name || d.name, pads: (d.footprint.pads || []).filter(p => !p.thermalVia).length, part: d.name}));
      const byName = new Map(); for (const o of out) byName.set(o.name, (byName.get(o.name) || 0) + 1);
      for (const o of out) { const n = o.pads + (o.pads === 1 ? " pad" : " pads"); o.label = byName.get(o.name) > 1 ? o.name + " (" + n + ", " + o.part + ")" : o.name + " · " + n; }
      return out.sort((a, b) => a.label.localeCompare(b.label, "en", {numeric: true, sensitivity: "base"}));
    }
    function copyGate() {
      const mine = model.shapes.filter(s => s.part === gate);
      model.shapes = model.shapes.filter(s => !(s.part > 0 && s.part !== gate));
      for (let g = 1; g <= model.parts; g++) if (g !== gate) for (const s of mine) model.shapes.push({...clone(s), part: g});
    }

    // ---------------- models tab (library-level SPICE & IBIS bindings)
    function uniquePins() {
      const out = [], seen = new Set();
      for (const p of model.pins) {
        const num = String(p.number ?? "").trim();
        if (!num || seen.has(num)) continue;
        seen.add(num); out.push(p);
      }
      return out;
    }
    function pickLocalFile(accept, onText) {
      const inp = el("input"); inp.type = "file"; inp.accept = accept;
      inp.onchange = () => {
        const file = inp.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => onText(file.name, String(reader.result || ""));
        reader.readAsText(file);
      };
      inp.click();
    }
    function renderPinMapTable(parent, pins, pinMap, targetPlaceholder, onWrite, ariaPrefix) {
      if (!pins.length) { parent.append(el("p", "Add symbol pins first to map them.", "fe-note")); return; }
      const wrap = el("div", null, "se-table-wrap");
      const table = el("table", null, "ui-table se-table ui-sheet-fields");
      const head = el("tr");
      for (const h of ["Pin #", "Pin name", targetPlaceholder]) head.append(el("th", h));
      const thead = el("thead"); thead.append(head); table.append(thead);
      const tbody = el("tbody");
      for (const p of pins) {
        const num = String(p.number), tr = el("tr");
        tr.append(el("td", num), el("td", p.name || "—"));
        const td = el("td"), inp = el("input", null, "ui-field");
        inp.value = pinMap?.[num] || "";
        inp.placeholder = targetPlaceholder;
        inp.setAttribute("aria-label", ariaPrefix + " mapping for pin " + num);
        inp.onchange = () => onWrite(num, inp.value.trim());
        td.append(inp); tr.append(td); tbody.append(tr);
      }
      table.append(tbody); wrap.append(table); parent.append(wrap);
    }
    function modelsTab() {
      const k = globalThis.WaffleUIKit;
      const pins = uniquePins();
      const curDef = build();

      // ---- SPICE section
      const spSec = section(pane, "SPICE model");
      const sp = simModels.spice;
      const ensureSp = () => (simModels.spice ||= {name: meta.name || "", kind: "subckt", subckt: "", modelText: "", file: "", pinMap: {}});
      const spKind = sp ? (sp.kind || "subckt") : "none";
      field(spSec, "Model kind", spKind, v => change(() => {
        if (v === "none") { simModels.spice = null; return; }
        const m = ensureSp(); m.kind = v;
      }), {values: [["none", "None"], ["subckt", "Subcircuit (.subckt)"], ["model", "Model (.model)"], ["builtin", "Built-in"]]});

      if (simModels.spice) {
        const m = simModels.spice;
        const r1 = el("div", null, "fe-pair"); spSec.append(r1);
        field(r1, "SPICE name", m.name || "", v => change(() => { m.name = String(v).trim(); }));
        if (m.kind === "subckt") field(r1, "Subcircuit", m.subckt || "", v => change(() => { m.subckt = String(v).trim(); }));
        else field(r1, "Model file", m.file || "", v => change(() => { m.file = String(v).trim(); }));
        if (m.kind === "subckt") field(spSec, "Model file", m.file || "", v => change(() => { m.file = String(v).trim(); }));
        const ta = el("textarea", null, "ui-field se-paste");
        ta.rows = 5; ta.spellcheck = false; ta.value = m.modelText || "";
        ta.placeholder = ".SUBCKT MY_AMP IN+ IN- VCC VEE OUT\n...\n.ENDS MY_AMP";
        ta.setAttribute("aria-label", "SPICE model text");
        ta.onchange = () => change(() => {
          m.modelText = ta.value;
          const parsed = S?.parseSpiceText?.(ta.value);
          if (parsed?.firstSubckt) {
            m.kind = "subckt";
            if (!m.subckt) m.subckt = parsed.firstSubckt.name;
            if (!m.name) m.name = parsed.firstSubckt.name;
          } else if (parsed?.firstModel) {
            if (!m.name) m.name = parsed.firstModel.name;
          }
        });
        spSec.append(ta);
        const parsedSp = S?.parseSpiceText?.(m.modelText || "") || {subckts: [], models: []};
        const activeSub = parsedSp.subckts.find(x => x.name.toUpperCase() === (m.subckt || m.name || "").toUpperCase()) || parsedSp.firstSubckt;
        if (activeSub?.ports?.length) spSec.append(el("p", "Parsed .SUBCKT " + activeSub.name + " ports: " + activeSub.ports.join(", "), "fe-note"));
        else if (parsedSp.firstModel) spSec.append(el("p", "Parsed .MODEL " + parsedSp.firstModel.name + " (" + parsedSp.firstModel.type + ")", "fe-note"));

        const spActs = el("div", null, "se-table-actions");
        spActs.append(
          ui.button("Load SPICE file…", () => pickLocalFile(".lib,.mod,.sub,.cir,.ckt,.mdl,.sp,.txt", (fname, text) => change(() => {
            const sm = ensureSp(); sm.file = fname; sm.modelText = text;
            const p = S?.parseSpiceText?.(text);
            if (p?.firstSubckt) { sm.kind = "subckt"; sm.subckt = p.firstSubckt.name; sm.name = p.firstSubckt.name; sm.pinMap = S.autoMapSpicePins(pins, p.firstSubckt.ports); }
            else if (p?.firstModel) { sm.kind = "model"; sm.name = p.firstModel.name; }
          })), "lib-mini"),
          ui.button("Auto-map pins", () => change(() => {
            if (!S) return;
            const ports = activeSub?.ports || [];
            if (ports.length) m.pinMap = S.autoMapSpicePins(pins, ports);
          }), "lib-mini"),
          ui.button("Visual mapper…", async () => {
            const L = globalThis.WaffleLazy;
            if (!globalThis.WaffleSpiceImportUI && L) await L.need("WaffleSpiceImportUI");
            const cur = build();
            globalThis.WaffleSpiceImportUI?.open({
              project: {library: [cur]}, def: cur, allowEmbed: false,
              edit: fn => fn(),
              onSaved: updated => change(() => { simModels.spice = S ? S.readSpiceModel(updated) : clone(updated.spiceModel); })
            });
          }, "lib-mini"),
          ui.button("Remove SPICE", () => change(() => { simModels.spice = null; }), "lib-mini")
        );
        spSec.append(spActs);
        renderPinMapTable(spSec, pins, m.pinMap, "SPICE node", (pinNum, val) => change(() => {
          m.pinMap ||= {};
          if (val) m.pinMap[pinNum] = val; else delete m.pinMap[pinNum];
        }), "SPICE");
        if (S) {
          const v = S.validateModelPinMap(curDef, "spice");
          const msg = v.errors[0] || v.warnings[0] || (v.mapped + "/" + v.total + " pins mapped");
          const tone = v.errors.length ? "danger" : v.warnings.length ? "warning" : "success";
          spSec.append(k ? k.statusLine(msg, {tone}) : el("p", msg, "fe-note"));
        }
      }

      // ---- IBIS section
      const ibSec = section(pane, "IBIS model");
      const ib = simModels.ibis;
      const ensureIb = () => (simModels.ibis ||= {file: "", component: "", model: "", text: "", pinMap: {}});
      if (!ib) {
        ibSec.append(el("p", "Attach an IBIS buffer model to automatically resolve pins during Signal Integrity simulation.", "fe-note"));
        const ibInit = el("div", null, "se-table-actions");
        ibInit.append(
          ui.button("Attach IBIS model", () => change(() => { ensureIb(); }), "lib-mini"),
          ui.button("Load IBIS file…", () => pickLocalFile(".ibs,.ibis,.txt", (fname, text) => change(() => {
            const im = ensureIb(); im.file = fname; im.text = text;
            const p = S?.parseIbisText?.(text);
            if (p?.components?.[0]) { im.component = p.components[0].name; im.pinMap = S.autoMapIbisPins(pins, p, im.component); }
            if (p?.models?.[0]) im.model = p.models[0];
          })), "lib-mini")
        );
        ibSec.append(ibInit);
      } else {
        const r1 = el("div", null, "fe-pair"); ibSec.append(r1);
        field(r1, "IBIS file", ib.file || "", v => change(() => { ib.file = String(v).trim(); }));
        field(r1, "IBIS component", ib.component || "", v => change(() => { ib.component = String(v).trim(); }));
        field(ibSec, "Default IBIS model", ib.model || "", v => change(() => { ib.model = String(v).trim(); }));
        const ta = el("textarea", null, "ui-field se-paste");
        ta.rows = 4; ta.spellcheck = false; ta.value = ib.text || "";
        ta.placeholder = "[IBIS Ver] 5.0\n[Component] U1\n[Pin] signal_name model_name\n...";
        ta.setAttribute("aria-label", "IBIS model text");
        ta.onchange = () => change(() => {
          ib.text = ta.value;
          const p = S?.parseIbisText?.(ta.value);
          if (p?.components?.[0] && !ib.component) ib.component = p.components[0].name;
          if (p?.models?.[0] && !ib.model) ib.model = p.models[0];
        });
        ibSec.append(ta);
        const parsedIb = S?.parseIbisText?.(ib.text || "") || {components: [], models: [], selectors: []};
        if (parsedIb.components.length || parsedIb.models.length) {
          ibSec.append(el("p", "Parsed IBIS: " + (parsedIb.components.map(c => c.name).join(", ") || "no component") + (parsedIb.models.length ? " · models: " + parsedIb.models.slice(0, 6).join(", ") : ""), "fe-note"));
        }
        const ibActs = el("div", null, "se-table-actions");
        ibActs.append(
          ui.button("Load IBIS file…", () => pickLocalFile(".ibs,.ibis,.txt", (fname, text) => change(() => {
            ib.file = fname; ib.text = text;
            const p = S?.parseIbisText?.(text);
            if (p?.components?.[0]) { ib.component = p.components[0].name; ib.pinMap = S.autoMapIbisPins(pins, p, ib.component); }
            if (p?.models?.[0]) ib.model = p.models[0];
          })), "lib-mini"),
          ui.button("Auto-map IBIS pins", () => change(() => {
            if (!S) return;
            if (parsedIb.components.length) ib.pinMap = S.autoMapIbisPins(pins, parsedIb, ib.component);
          }), "lib-mini"),
          ui.button("Remove IBIS", () => change(() => { simModels.ibis = null; }), "lib-mini")
        );
        ibSec.append(ibActs);
        renderPinMapTable(ibSec, pins, ib.pinMap, "IBIS pin / model", (pinNum, val) => change(() => {
          ib.pinMap ||= {};
          if (val) ib.pinMap[pinNum] = val; else delete ib.pinMap[pinNum];
        }), "IBIS");
        if (S) {
          const v = S.validateModelPinMap(curDef, "ibis");
          const msg = v.errors[0] || v.warnings[0] || (v.mapped + "/" + v.total + " pins mapped");
          const tone = v.errors.length ? "danger" : v.warnings.length ? "warning" : "success";
          ibSec.append(k ? k.statusLine(msg, {tone}) : el("p", msg, "fe-note"));
        }
      }
    }

    // ---------------- pin table
    function pinTable() {
      const s = el("div", null, "se-table-wrap");
      const table = el("table", null, "ui-table se-table ui-sheet-fields"), head = el("tr");
      table.dataset.checkboxCells = "";
      const cols = [
        ["number", "#"], ["name", "Name"], ["electrical", "Type"], ["orientation", "Side"], ["length", "Len"],
        ...(model.parts > 1 ? [["part", "Gate"]] : []),
        ...(hasModes() ? [["displayMode", "Mode"]] : []),
        ["swapGroup", "Pin Swap"], ["partSwapGroup", "Part Swap"], ["hidden", "Hid"], ["", ""]
      ];
      for (const [, t] of cols) head.append(el("th", t));
      const thead = el("thead"); thead.append(head); table.append(thead);
      const tbody = el("tbody");
      model.pins.forEach((p, i) => {
        const tr = el("tr"); if (selection.pins.has(i)) tr.className = "sel";
        for (const [k] of cols) {
          const td = el("td");
          if (!k) {
            const b = globalThis.WaffleUIKit
              ? WaffleUIKit.iconButton("minus", "Delete pin " + p.number, {size: "sm", run: () => change(() => { model.pins.splice(i, 1); clearSel(); })})
              : ui.button("−", () => change(() => { model.pins.splice(i, 1); clearSel(); }), null, "quiet");
            if (!b.getAttribute("aria-label")) b.setAttribute("aria-label", "Delete pin " + p.number);
            td.append(b);
          }
          else if (k === "electrical") { const sel = el("select"); for (const [v, t] of ELEC) sel.add(new Option(t, v)); sel.value = String(p.electrical ?? 4); sel.onchange = () => change(() => { L.setPinElectrical(p, +sel.value); }); sel.setAttribute("aria-label", "Type of pin " + p.number); td.append(sel); }
          else if (k === "orientation") { const sel = el("select"); for (const [v, t] of [["left", "Left"], ["right", "Right"], ["up", "Top"], ["down", "Bottom"]]) sel.add(new Option(t, v)); sel.value = p.orientation; sel.onchange = () => change(() => { p.orientation = sel.value; }); sel.setAttribute("aria-label", "Side of pin " + p.number); td.append(sel); }
          else if (k === "displayMode") {
            const sel = el("select");
            for (const [v, t] of modeOptions()) sel.add(new Option(t, v));
            const dm = itemDisplayMode(p); sel.value = dm == null ? "all" : String(dm);
            sel.onchange = () => change(() => setItemDisplayMode(p, sel.value === "all" ? null : +sel.value));
            sel.setAttribute("aria-label", "Display mode of pin " + p.number);
            td.append(sel);
          }
          else if (k === "hidden") { const c = el("input"); c.type = "checkbox"; c.checked = !!p.hidden; c.onchange = () => change(() => { if (c.checked) p.hidden = true; else delete p.hidden; }); c.setAttribute("aria-label", "Hide pin " + p.number); td.append(c); }
          else {
            const inp = el("input"); inp.value = p[k] ?? "";
            const lbl = k === "number" ? "Number" : k === "name" ? "Name" : k === "swapGroup" ? "Pin swap" : k === "partSwapGroup" ? "Part swap" : k;
            inp.setAttribute("aria-label", lbl + " of pin " + (i + 1)); inp.dataset.row = i; inp.dataset.col = k;
            inp.onchange = () => change(() => {
              if (k === "length") { const v = Number(inp.value); if (v >= 0) p.length = v; }
              else if (k === "part") { const v = parseInt(inp.value, 10); if (v >= 0) p.part = v; }
              else if (k === "swapGroup") { const v = cleanSwap(inp.value); if (v) p.swapGroup = v; else delete p.swapGroup; }
              else if (k === "partSwapGroup") { const v = cleanSwap(inp.value); if (v) p.partSwapGroup = v; else { delete p.partSwapGroup; delete p.partSwapSeq; } }
              else p[k] = inp.value;
            });
            inp.onkeydown = e => { if (e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); inp.onchange(); const next = table.querySelector('input[data-row="' + (i + (e.key === "ArrowUp" ? -1 : 1)) + '"][data-col="' + k + '"]'); next?.focus(); next?.select(); } };
            inp.onfocus = () => { if (!selection.pins.has(i)) selection = {pins: new Set([i]), shapes: new Set()}; stage.render(); };
            td.append(inp);
          }
          tr.append(td);
        }
        tbody.append(tr);
      });
      table.append(tbody); s.append(table);
      table.addEventListener("paste", e => {
        const text = e.clipboardData?.getData("text/plain") || "";
        if (!/\n|\t/.test(text.trim())) return;
        e.preventDefault();
        const rows = L.pinsFromTable(text), at = +(e.target.dataset?.row ?? model.pins.length);
        change(() => applyRows(rows, at, false));
      });
      pane.append(s);
      const actions = el("div", null, "se-table-actions");
      actions.append(ui.button("Add pin", () => change(() => { const last = model.pins.at(-1); model.pins.push({nativeId: A.id(), nativeIdOwner: source.id, number: nextPinNumber(), name: "", electrical: 4, length: last?.length ?? 2 * G, orientation: last?.orientation || "left", x: last ? last.x : -5.08 - 2 * G, y: last ? r6(last.y + G) : 0, ...(model.parts > 1 ? {part: gate} : {})}); }), "lib-mini"));
      actions.append(ui.button("Copy as TSV", () => globalThis.navigator?.clipboard?.writeText(L.tableFromPins(model.pins, model.parts)), "lib-mini"));
      if (selection.pins.size) {
        actions.append(
          ui.button("Pin swap selected", () => change(() => assignSwapGroup(model.pins, selection.pins, {pinSwapGroup: nextSwapGroupId(model.pins, "swapGroup")})), "lib-mini"),
          ui.button("Part swap selected", () => change(() => assignSwapGroup(model.pins, selection.pins, {partSwapGroup: nextSwapGroupId(model.pins, "partSwapGroup")})), "lib-mini"),
          ui.button("Clear swaps", () => change(() => clearSwapGroups(model.pins, selection.pins)), "lib-mini")
        );
      }
      pane.append(actions);
      const box = section(pane, "Paste or generate from a pin list");
      const ta = el("textarea", null, "se-paste"); ta.rows = 6; ta.placeholder = "Number, Name, Type, Side — paste CSV or TSV from a datasheet or spreadsheet.\n1\tVDD\tpower\n2\tPA0\tio\n3\tGND\tpower";
      ta.setAttribute("aria-label", "Pin list"); ta.spellcheck = false; box.append(ta);
      const parsed = el("p", null, "fe-note"); box.append(parsed);
      ta.oninput = () => { const rows = L.pinsFromTable(ta.value); parsed.textContent = rows.length ? rows.length + " pins: " + rows.slice(0, 6).map(r => r.number + " " + r.name).join(", ") + (rows.length > 6 ? "…" : "") : ""; };
      const acts = el("div", null, "se-table-actions"); box.append(acts);
      acts.append(ui.button("Generate symbol", () => { const rows = L.pinsFromTable(ta.value); if (!rows.length) { parsed.textContent = "Paste at least one pin."; return; } change(() => generate(rows)); stage.fit(); }, "lib-primary"),
        ui.button("Update pins by number", () => { const rows = L.pinsFromTable(ta.value); change(() => applyRows(rows, 0, true)); }, "lib-mini"));
      acts.append(ui.button("Symbol Wizard…", () => { globalThis.WaffleLazy?.need("WaffleSymbolWizard").then(W => W.open({...ctx, library: ctx.library || [], text: ta.value, name: meta.name, prefix: meta.prefix, apply: m => { change(() => { model.pins = m.pins; model.shapes = m.shapes; model.parts = m.parts; model.alternate = false; model.displayModes = ["Normal"]; gate = 1; displayMode = 0; clearSel(); }); stage.fit(); }}), e => { hint.textContent = e.message; }); }, "lib-mini"));
      box.append(el("p", "Generate lays the pins out around a fresh body: power on top, ground at the bottom, inputs left, outputs right, buses together in order. Update keeps positions and changes names and types of matching numbers, adding new pins below.", "fe-note"));
    }
    function applyRows(rows, at, byNumber) {
      if (byNumber) {
        const map = new Map(model.pins.map(p => [String(p.number), p]));
        let y = Math.max(0, ...model.pins.map(p => p.y)) + G;
        for (const r of rows) {
          const p = map.get(String(r.number));
          if (p) {
            p.name = r.name; L.setPinElectrical(p, r.electrical);
            if (r.hidden) p.hidden = true;
            if (r.swapGroup) p.swapGroup = r.swapGroup;
            if (r.partSwapGroup) p.partSwapGroup = r.partSwapGroup;
            if (r.partSwapSeq) p.partSwapSeq = r.partSwapSeq;
          } else {
            model.pins.push({nativeId: A.id(), nativeIdOwner: source.id, number: r.number, name: r.name, electrical: r.electrical, length: 2 * G, orientation: "left", x: -5.08 - 2 * G, y: r6(y), ...(r.swapGroup ? {swapGroup: r.swapGroup} : {}), ...(r.partSwapGroup ? {partSwapGroup: r.partSwapGroup} : {}), ...(r.partSwapSeq ? {partSwapSeq: r.partSwapSeq} : {})});
            y += G;
          }
        }
        return;
      }
      rows.forEach((r, k) => {
        const p = model.pins[at + k];
        if (p) {
          Object.assign(p, {number: r.number, name: r.name}, r.hidden ? {hidden: true} : {}, r.swapGroup ? {swapGroup: r.swapGroup} : {}, r.partSwapGroup ? {partSwapGroup: r.partSwapGroup} : {}, r.partSwapSeq ? {partSwapSeq: r.partSwapSeq} : {});
          L.setPinElectrical(p, r.electrical);
        } else {
          const last = model.pins.at(-1);
          model.pins.push({nativeId: A.id(), nativeIdOwner: source.id, number: r.number, name: r.name, electrical: r.electrical, length: last?.length ?? 2 * G, orientation: last?.orientation || "left", x: last?.x ?? -5.08 - 2 * G, y: r6((last?.y ?? -G) + G), ...(r.swapGroup ? {swapGroup: r.swapGroup} : {}), ...(r.partSwapGroup ? {partSwapGroup: r.partSwapGroup} : {}), ...(r.partSwapSeq ? {partSwapSeq: r.partSwapSeq} : {})});
        }
      });
    }
    function generate(rows) {
      const g = L.symbolFromGates(rows, model.parts > 1 && rows.some(r => r.part > 0) ? model.parts : 1);
      model.pins = g.pins; model.shapes = g.shapes;
      clearSel();
    }
    // ---------------- gates & display modes toolbar
    function renderGates() {
      gates.replaceChildren();
      if (model.parts > 1) for (let g = 1; g <= model.parts; g++) { const b = ui.button(gateName(g), () => { gate = g; clearSel(); refresh(); }, "lib-chip"); b.title = "Show gate " + gateName(g); b.setAttribute("aria-pressed", String(g === gate)); gates.append(b); }
      if (hasModes()) {
        model.displayModes.forEach((mName, mi) => {
          const b = ui.button(mName, () => { displayMode = mi; clearSel(); refresh(); }, "lib-chip");
          b.title = "Switch to display mode: " + mName;
          b.setAttribute("aria-pressed", String(mi === displayMode));
          gates.append(b);
        });
      }
    }
    function renderChecks() {
      checks.replaceChildren();
      const k = globalThis.WaffleUIKit;
      const d = build(), v = L.validateDef(d);
      const spVal = S && simModels.spice ? S.validateModelPinMap(d, "spice") : null;
      const ibVal = S && simModels.ibis ? S.validateModelPinMap(d, "ibis") : null;
      const allErrors = [...v.errors, ...(spVal?.errors || []), ...(ibVal?.errors || [])];
      const allWarnings = [...v.warnings, ...(spVal?.warnings || []), ...(ibVal?.warnings || [])];
      const off = model.pins.filter(p => Math.abs(p.x / G - Math.round(p.x / G)) > 1e-6 || Math.abs(p.y / G - Math.round(p.y / G)) > 1e-6);
      const summary = allErrors.length ? allErrors.length + " error(s)" : allWarnings.length || off.length ? (allWarnings.length + (off.length ? 1 : 0)) + " warning(s)" : "All clear";
      const tone = allErrors.length ? "danger" : (allWarnings.length || off.length) ? "warning" : "success";
      const rows = [];
      if (k) {
        for (const e of allErrors) rows.push(k.row({title: e, icon: k.dot("danger"), role: "listitem"}));
        for (const w of allWarnings) rows.push(k.row({title: w, icon: k.dot("warning"), role: "listitem"}));
        if (off.length) rows.push(k.row({title: off.length + " pin tip(s) are off the 2.54 mm grid; wires may not connect.", icon: k.dot("warning"), role: "listitem"}));
        const listEl = rows.length ? k.list(rows, {role: "list", label: "Symbol checks"}) : null;
        const modeSummary = hasModes() ? " · " + model.displayModes.length + " modes" : "";
        const stats = k.statusLine(model.pins.length + " pins" + (model.parts > 1 ? " · " + model.parts + " gates" : "") + modeSummary);
        checks.append(k.section("Checks", {quiet: true, actions: [k.badge(summary, tone)]}, ...(listEl ? [listEl, stats] : [stats])));
      } else {
        const ul = el("ul");
        for (const e of allErrors) ul.append(el("li", e, "lvl-error"));
        for (const w of allWarnings) ul.append(el("li", w, "lvl-warning"));
        if (off.length) ul.append(el("li", off.length + " pin tip(s) are off the 2.54 mm grid; wires may not connect.", "lvl-warning"));
        checks.append(ul);
      }
    }
    function heading() { return "Symbol Editor — " + meta.name; }
    function refresh() {
      title.textContent = heading();
      saveButton.textContent = state() === saved ? "Save" : "Save •";
      const obsolete = meta.state === "obsolete";
      placeButton.disabled = obsolete;
      placeButton.title = obsolete ? "Obsolete components cannot be placed." : "";
      renderGates(); renderSide(); renderChecks(); stage.render();
    }
    function build() {
      const b = built(), d = {...source, name: meta.name, prefix: meta.prefix, value: meta.value, state: meta.state, symbol: b.symbol};
      b.symbol.pins.forEach((p, i) => { const m = model.pins[i]; if (m?.noConnect) p.noConnect = true; if (m?.alternates?.length) p.alternates = m.alternates.slice(); }); // symwiz: keep no-connect and alternate functions
      if (meta.description) d.description = meta.description; else delete d.description;
      if (Object.keys(meta.parameters).length) d.parameters = {...meta.parameters}; else delete d.parameters;
      if (b.schDrawing) d.schDrawing = b.schDrawing; else delete d.schDrawing;
      if (S) {
        S.setSpiceModel(d, simModels.spice);
        S.setIbisModel(d, simModels.ibis);
      } else {
        if (simModels.spice) d.spiceModel = clone(simModels.spice); else delete d.spiceModel;
        if (simModels.ibis) d.ibisModel = clone(simModels.ibis); else delete d.ibisModel;
      }
      delete d.sourceSymbolShapes;
      return d;
    }
    function save(place) {
      const d = build(), v = L.validateDef(d, {footprintWarnings: false});
      if (!v.ok) { hint.textContent = v.errors[0]; hint.classList.add("bad"); return; }
      if (d.state === "released" && S?.canTransition) {
        const chk = S.canTransition(d, "released");
        if (!chk.ok) { hint.textContent = chk.errors[0]; hint.classList.add("bad"); return; }
      }
      if (place && d.state === "obsolete") { hint.textContent = S?.obsoleteMessage ? S.obsoleteMessage(d) : "Obsolete components cannot be placed."; hint.classList.add("bad"); return; }
      saved = state(); dlg.close(); ctx.commit?.(d, place);
    }
    let discarded = null;
    const unsaved = () => { const s = state(); return s !== saved && s !== discarded; };
    function mayDiscard() {
      if (!unsaved()) return true;
      if (typeof confirm === "function" && !confirm("Discard the changes to this symbol?")) return false;
      discarded = state(); return true;
    }
    function tryClose() { if (mayDiscard()) dlg.close(); }
    dlg.requestClose = () => tryClose();
    Object.assign(dlg, {unsaved, mayDiscard, keepDraft: () => { discarded = null; }});
    ui.paletteSurface(dlg, "symbol", canvas, stage, {
      pins: () => model.pins,
      select: i => { clearSel(); gate = model.pins[i].part || gate; selection.pins.add(i); refresh(); },
      hitAt: point => hit(point),
      insert(id, point) {
        if (!dlg.open) return;
        canvas.focus(); setTool(id);
        placeAt(snapG(point), {});
        if (id === "pin") { clearSel(); selection.pins.add(model.pins.length - 1); setTool("select"); }
      },
      commands: () => [
        ...(undo.length ? [{key: "cmd:symbol:undo", kind: "command", label: "Undo", detail: "Symbol Editor", run: () => doUndo()}] : []),
        ...(redo.length ? [{key: "cmd:symbol:redo", kind: "command", label: "Redo", detail: "Symbol Editor", run: () => doUndo(false)}] : [])
      ]
    });
    title.textContent = heading();
    ui.showSurface(dlg);
    setTool("select"); refresh(); stage.observe(); canvas.focus();
    return dlg.editor = {
      dialog: dlg, model, meta, simModels, stage, setTool, build, change,
      generate: rows => change(() => generate(rows)),
      setTab: t => { tab = t; renderSide(); },
      setGate: g => { gate = g; refresh(); },
      setDisplayMode: m => { displayMode = Math.max(0, Math.min(m | 0, model.displayModes.length - 1)); clearSel(); refresh(); }
    };
  }
  return Object.freeze({
    open,
    arcPoints, roundRectPoints, buildRoundRectShape, ellipsePoints, buildEllipseShape, ellipseParams, bezierPoints, buildBezierShape, buildPolygonShape, generatePinArray,
    displayModesOf, itemDisplayMode, setItemDisplayMode, addDisplayMode, renameDisplayMode, removeDisplayMode, filterGate,
    nextSwapGroupId, assignSwapGroup, clearSwapGroups, swapGroupSummary,
    parseSpiceText: (...a) => store()?.parseSpiceText(...a),
    parseIbisText: (...a) => store()?.parseIbisText(...a),
    readSpiceModel: (...a) => store()?.readSpiceModel(...a),
    readIbisModel: (...a) => store()?.readIbisModel(...a),
    setSpiceModel: (...a) => store()?.setSpiceModel(...a),
    setIbisModel: (...a) => store()?.setIbisModel(...a),
    syncDefModels: (...a) => store()?.syncDefModels(...a),
    autoMapSpicePins: (...a) => store()?.autoMapSpicePins(...a),
    autoMapIbisPins: (...a) => store()?.autoMapIbisPins(...a),
    validateModelPinMap: (...a) => store()?.validateModelPinMap(...a)
  });
})();
