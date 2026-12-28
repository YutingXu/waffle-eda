"use strict";
if (!globalThis.WaffleFootprintEditor && typeof require === "function") try { require("./footprint-editor.js"); } catch {}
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
  const DIR = A.PIN_DIR;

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
    return WaffleFootprintEditor.incrementNumber(str);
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
      const pin = /** @type {PinDef} */ ({
        ...(A?.id ? {nativeId: A.id()} : {}),
        ...(opts.nativeIdOwner ? {nativeIdOwner: opts.nativeIdOwner} : {}),
        number: num,
        name,
        electrical,
        length: r6(length),
        orientation,
        x: r6(startPos[0] + stepX * i),
        y: r6(startPos[1] + stepY * i)
      });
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

  function assignSwapGroup(pins, indices, /** @type {{pinSwapGroup?: string, partSwapGroup?: string, partSwapSeq?: string}} */ {pinSwapGroup, partSwapGroup, partSwapSeq} = {}) {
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
  const ORIENT_OPTS = [["left", "← Left"], ["right", "→ Right"], ["up", "↑ Up"], ["down", "↓ Down"]];

  function footprintChoices(library, {excludeId = null, uniquePads = false} = {}) {
    const C = globalThis.WaffleCatalogue, ids = new Set(library.map(d => d.id));
    let defs = library.filter(d => d.footprint && !d.mirrorOf && d.id !== excludeId && !(C && C.hidden(d, ids)));
    if (C) defs = C.uniqueFootprints(defs);
    else { const seen = new Set(); defs = defs.filter(d => { const k = (d.footprint.name || d.name) + "|" + JSON.stringify((d.footprint.pads || []).map(A.terminalGeometry)); if (seen.has(k)) return false; seen.add(k); return true; }); }
    const padCount = fp => { const list = (fp.pads || []).filter(p => !p.thermalVia); return uniquePads ? new Set(list.map(p => String(p.number))).size : list.length; };
    const out = defs.map(d => ({id: d.id, footprint: d.footprint, name: d.footprint.name || d.name, pads: padCount(d.footprint), part: d.name}));
    const byName = new Map(); for (const o of out) byName.set(o.name, (byName.get(o.name) || 0) + 1);
    for (const o of out) { const n = o.pads + (o.pads === 1 ? " pad" : " pads"); o.label = byName.get(o.name) > 1 ? o.name + " (" + n + ", " + o.part + ")" : o.name + " · " + n; }
    return out.sort((a, b) => a.label.localeCompare(b.label, "en", {numeric: true, sensitivity: "base"}));
  }

  function open(ctx = {}) {
    const L = WaffleLibrary, ui = WaffleLibraryPanelUI.ui, el = ui.el, S = store(), FE = WaffleFootprintEditor, SH = FE._shared;
    if (!globalThis.WaffleCatalogue) globalThis.WaffleLazy?.need?.("WaffleCatalogue")?.catch?.(e => globalThis.WaffleNavHost.info(e.message));
    const source = ctx.def ? clone(ctx.def) : {id: A.id(), name: L.uniqueName({library: ctx.library || []}, "New component"), prefix: "U", value: "", category: "Project components", state: "draft"};
    const tabId = "symbol-editor:" + source.id, openTab = ui.showOpenTab(tabId, !!ctx.asTab);
    if (openTab) return openTab;
    const model = source.symbol ? L.symbolModel(source.symbol, source) : {pins: [], shapes: [{kind: "path", style: "body", closed: true, fill: true, points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]]}], parts: 1, alternate: false, displayModes: ["Normal"]};
    if (!Array.isArray(model.displayModes) || !model.displayModes.length) model.displayModes = displayModesOf(model);
    const meta = {name: source.name, prefix: source.prefix || "U", value: source.value || "", description: source.description || "", state: S?.lifecycleOf ? S.lifecycleOf(source) : (source.state || "draft"), parameters: {...(source.parameters || {})}};
    const simModels = {
      spice: S ? S.readSpiceModel(source) : (source.spiceModel ? clone(source.spiceModel) : null),
      ibis: S ? S.readIbisModel(source) : (source.ibisModel ? clone(source.ibisModel) : null)
    };
    const frame = SH.editorFrame(ui, el, {asTab: !!ctx.asTab, tabId, icon: "schematic", editor: "Symbol editor", className: "se-dialog", rotateLabel: "Rotate pin",
      onSave: () => save(false), onSavePlace: () => save(true), onCancel: () => tryClose()});
    const {dlg, saveButton, placeButton} = frame, K = globalThis.WaffleUIKit;
    let rotateKey = ""; // what turns a pin in the hand, in the chosen key set
    const shortcutText = text => WaffleNavCommon.shortcutParts(text, {enter: "Enter", escape: "Escape", rotate: rotateKey});
    let tool = "select", gate = 1, displayMode = 0, selection = {pins: new Set(), shapes: new Set()}, pointer = [0, 0], screenPointer = null, drag = null, drawing = null;
    let template = {number: "1", name: "", electrical: 4, length: 2 * G, orientation: "left"}, tab = "props";
    let roundRectRadius = 1.27;
    let pinArrayOpts = {startNumber: "1", count: 4, namePrefix: "D", nameStart: 0, busStyle: "plain", orientation: "left", length: 2 * G, pitch: G, electrical: 1, stepDir: "down"};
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
    const snapshot = () => JSON.stringify({model, meta, simModels, fp: fpIndex()});
    const clearSel = () => { selection = {pins: new Set(), shapes: new Set()}; };
    function restore(s, selected) {
      const v = JSON.parse(s), snap = fpSnapshots[v.fp];
      Object.assign(model, v.model);
      if (!Array.isArray(model.displayModes) || !model.displayModes.length) model.displayModes = displayModesOf(model);
      if (displayMode >= model.displayModes.length) displayMode = 0;
      Object.assign(meta, v.meta);
      simModels.spice = v.simModels?.spice ?? null;
      simModels.ibis = v.simModels?.ibis ?? null;
      for (const k of ["footprint", "footprints", "activeFootprint", "footprintName", "pinMap"]) {
        if (!snap?.[k]) delete source[k];
        else source[k] = k === "footprints" ? snap[k].slice() : k === "pinMap" ? clone(snap[k]) : snap[k];
      }
      if (selected) selection = selected; else clearSel();
      refresh();
    }
    const hist = SH.createHistory({snapshot, restore, refresh, dlg, name: () => meta.name, save: () => save(false), cancelDrag: () => cancelDrag(),
      reveal: ctx.asTab ? () => globalThis.WaffleDocViews.show(tabId) : null});
    const {undo, redo, change, doUndo, tryClose} = hist;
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
      // Drawn as save (build) stores it: the editor's own pin text, no longer a style-preference drawing.
      return {...source, name: meta.name, symbol: filterGate(b.symbol, gate, displayMode), schDrawing: b.schDrawing || undefined, sourceSymbolShapes: undefined};
    }

    // ---------------- layout
    const TOOLS = [
      ["select", "Select", "V"], ["pin", "Pin", "P"], ["pin-array", "Pin array", "N"], ["rect", "Rect", "R"],
      ["roundrect", "Round rect", "U"], ["line", "Line", "L"], ["polygon", "Polygon", "G"], ["arc", "Arc", "A"],
      ["circle", "Circle", "C"], ["ellipse", "Ellipse", "E"], ["bezier", "Bezier", "B"], ["text", "Text", "T"]
    ];
    const {bar, toolButtons, nameTools} = SH.buildToolbar(ui, el, TOOLS, "Symbol tools", setTool);
    const gates = el("div", null, "se-gates"); bar.append(gates);
    const canvas = el("canvas", null, "fe-canvas se-canvas"); canvas.tabIndex = 0; canvas.setAttribute("aria-label", "Symbol canvas");
    const statusLine = el("div", null, "fe-status"), coords = el("span", null, "fe-coords"), hint = el("span", null, "fe-hint"); statusLine.append(coords, hint);
    const centre = el("div", null, "fe-centre"); centre.append(canvas, statusLine);
    // The inspector's three views switch its region (strip tabs over it); Checks stay at its foot.
    const side = el("aside", null, "ed-inspector"), pane = el("div", null, "ui-workspace-controls ed-props"), checks = el("div", null, "ui-workspace-controls ed-checks");
    const tabs = K.tabs([["props", "Properties"], ["pins", "Pins"], ["models", "Models"]], {value: tab, strip: true, label: "Symbol inspector", panel: pane,
      onChange: k => { tab = k; renderSide(); }});
    side.append(tabs, pane, checks);
    const body = el("div", null, "ui-split-workspace ed-frame"), layout = el("div", null, "ed-body"); layout.append(bar, centre, side); body.append(layout);
    frame.mount(body);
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
    const SYM_BOX_OPTS = {pcbText: false, textSize: 1.5, textRatio: .6};
    const shapeBox = s => FE.shapeBox(s, SYM_BOX_OPTS);
    function hit(q) {
      const tol = 5 / stage.scale();
      for (let i = model.pins.length - 1; i >= 0; i--) { const p = model.pins[i]; if (!visibleItem(p)) continue; if (A.nearSegment(q, [p.x, p.y], pinBase(p)) <= tol) return {type: "pin", index: i}; }
      let best = null, bd = tol;
      model.shapes.forEach((s, i) => {
        if (!visibleItem(s)) return;
        const d = FE.shapeDistance(s, q, {fillDist: tol * .9, textPad: .3, boxOpts: SYM_BOX_OPTS});
        if (d <= bd) { bd = d; best = {type: "shape", index: i}; }
      });
      return best;
    }
    const move = FE.moveShape;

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
          if (rr.length) SH.tracePath(c, rr, S, true);
        }
        else if (drawing.kind === "circle" || drawing.kind === "arc" && pts.length === 2) { const a = S(pts[0]), b = S(pts.at(-1)); c.arc(a[0], a[1], Math.hypot(b[0] - a[0], b[1] - a[1]), 0, Math.PI * 2); }
        else if (drawing.kind === "ellipse") {
          const cx = (pts[0][0] + pts.at(-1)[0]) / 2, cy = (pts[0][1] + pts.at(-1)[1]) / 2;
          const rx = Math.abs(pts.at(-1)[0] - pts[0][0]) / 2, ry = Math.abs(pts.at(-1)[1] - pts[0][1]) / 2;
          const g = rx > 0 && ry > 0 ? ellipsePoints(cx, cy, rx, ry, 0, 360) : null;
          if (g) SH.tracePath(c, g.points, S);
        }
        else if (drawing.kind === "arc") { const [cx, cy] = pts[0], r = Math.hypot(pts[1][0] - cx, pts[1][1] - cy), a0 = Math.atan2(pts[1][1] - cy, pts[1][0] - cx) * 180 / Math.PI, a1 = Math.atan2(pts[2][1] - cy, pts[2][0] - cx) * 180 / Math.PI; SH.tracePath(c, arcPoints(cx, cy, r, a0, a1), S); }
        else if (drawing.kind === "bezier") {
          SH.tracePath(c, pts, S); c.stroke();
          if (pts.length >= 4 && (pts.length - 1) % 3 === 0) { c.setLineDash([]); SH.tracePath(c, bezierPoints(pts, 16), S); }
        }
        else SH.tracePath(c, pts, S, drawing.kind === "polygon" && pts.length >= 3);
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
      showHelp();
      renderSide(); stage.render();
    }
    function showHelp() {
      const help = {
        select: "Click to select, drag to move on the 2.54 mm grid. Double-click a pin to rename it.",
        pin: ".[ {rotate} turns it.] The next pin follows below.",
        "pin-array": "Click to place a bus / array of pins.[ {rotate} rotates pin orientation.]",
        rect: "Click two corners.",
        roundrect: "Click two corners for a rounded rectangle.",
        line: "Click points. Double-click or press {enter} to finish.",
        polygon: "Click vertices. Double-click or press {enter} to close polygon.",
        arc: "Click the centre, the start and the end (counter-clockwise).",
        circle: "Click the centre, then the radius.",
        ellipse: "Click two bounding-box corners for an ellipse (edit start/end angles for an elliptical arc).",
        bezier: "Click 4 control points (start, ctrl 1, ctrl 2, end). Press {enter} after 4+ points.",
        text: "Click to place text."
      }[tool];
      hint.replaceChildren(tool === "pin" ? "Click to place pin " + template.number : "", ...shortcutText(help || ""));
    }
    const nextPinNumber = () => FE.nextNumber(model.pins);
    const localPoint = e => SH.localPoint(canvas, e);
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
          drag = {move: true, copy, start: pointer, before: snapshot(), selection, pins: selection.pins.size > 0, origin: {pins: [...selection.pins].map(i => [i, model.pins[i].x, model.pins[i].y]), shapes: [...selection.shapes].map(i => [i, clone(model.shapes[i])])}};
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
        hint.replaceChildren("Placed " + WaffleI18n.plural(created.length, "pin") + ".", ...shortcutText(" Press {escape} to stop."));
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
    const cancelDrag = () => SH.abortDrag(drag, () => { drag = null; }, restore, () => stage.render());
    for (const type of ["pointercancel", "lostpointercapture"]) canvas.addEventListener(type, cancelDrag);
    canvas.addEventListener("pointerup", () => {
      if (drag?.move && drag.moved) { hist.push(drag.before); refresh(); }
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
    const nextOrient = (o, by) => ORIENT[(ORIENT.indexOf(o) + by + 4) % 4], pinInHand = () => tool === "pin" || tool === "pin-array";
    // Turns the pin or the array to place, or the selected pins: in the middle of a drag as a part of it.
    function turn(by) {
      if (tool === "pin") template.orientation = nextOrient(template.orientation, by);
      else if (tool === "pin-array") { const o = pinArrayOpts.orientation = nextOrient(pinArrayOpts.orientation, by); pinArrayOpts.stepDir = o === "left" || o === "right" ? "down" : "right"; }
      else {
        const pins = () => selPins().forEach(p => { p.orientation = nextOrient(p.orientation, by); });
        if (!drag) { change(pins); return; }
        pins(); drag.moved = true;
      }
      renderSide(); stage.render();
    }
    SH.bindEditorKeys(dlg, {
      ui, canvas, frame, tools: TOOLS, nameTools, stage, doUndo, save, tryClose, cancelDrag,
      onKeys: keyOf => { const key = keyOf("rotate-ccw", {tool: "place", held: true, count: 0}); if (key !== rotateKey) { rotateKey = key; showHelp(); } },
      placing: pinInHand, dragging: () => !!drag, pointer: () => screenPointer,
      commands: () => { const turns = pinInHand() || selection.pins.size > 0 && (!drag || drag.move); return {"rotate-ccw": turns && (() => turn(-1)), "rotate-cw": turns && (() => turn(1))}; },
      getTool: () => tool, setTool, getDrawing: () => drawing, cancelDrawing: () => { drawing = null; stage.render(); },
      hasSelection: () => selection.pins.size || selection.shapes.size,
      clearSelection: () => { clearSel(); renderSide(); stage.render(); },
      selectAll: () => { selection = {pins: new Set([...model.pins.keys()].filter(i => visibleItem(model.pins[i]))), shapes: new Set([...model.shapes.keys()].filter(i => visibleItem(model.shapes[i])))}; renderSide(); stage.render(); },
      onEnter: () => { if (!drawing) return false; finishDrawing(); return true; },
      onDelete: () => change(() => { model.pins = model.pins.filter((_, i) => !selection.pins.has(i)); model.shapes = model.shapes.filter((_, i) => !selection.shapes.has(i)); clearSel(); }),
      onArrow: (k, shift) => {
        const st = shift ? 5 * G : G, d = {ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, -st], ArrowDown: [0, st]}[k];
        change(() => { for (const p of selPins()) { p.x = r6(p.x + d[0]); p.y = r6(p.y + d[1]); } for (const s of selShapes()) move(s, d[0], d[1]); });
      }
    });

    // ---------------- side panel
    const field = ui.propertyFields(), section = SH.inspectorSection;
    const rowBox = (parent, cls = "fe-pair") => SH.makeRowBox(el, parent, cls);
    const ELEC = L.ELECTRICAL.map((t, i) => [String(i), t]);
    const modeOptions = () => [["all", "All modes"], ...model.displayModes.map((m, i) => [String(i), m])];
    const swapButtons = (indices, pinLabel, partLabel) => [
      ui.button(pinLabel, () => change(() => assignSwapGroup(model.pins, indices, {pinSwapGroup: nextSwapGroupId(model.pins, "swapGroup")})), "lib-mini"),
      ui.button(partLabel, () => change(() => assignSwapGroup(model.pins, indices, {partSwapGroup: nextSwapGroupId(model.pins, "partSwapGroup")})), "lib-mini"),
      ui.button("Clear swaps", () => change(() => clearSwapGroups(model.pins, indices)), "lib-mini")
    ];
    function pinFields(s, pins, apply, indices) {
      const same = k => SH.sameProp(pins, k);
      const set = (k, v) => apply(p => { if (v === undefined || v === false) delete p[k]; else p[k] = v; });
      if (pins.length === 1) { const pr = rowBox(s); field(pr, "Number", pins[0].number, v => set("number", String(v).trim())); field(pr, "Name", pins[0].name, v => set("name", String(v))); }
      field(s, "Electrical type", same("electrical") != null ? String(same("electrical")) : "", v => v !== "" && apply(p => L.setPinElectrical(p, +v)), {values: [["", "—"], ...ELEC]});
      const pr = rowBox(s);
      field(pr, "Length", same("length") ?? "", v => set("length", v), {number: true, min: 0});
      field(pr, "Orientation", same("orientation") || "", v => v && set("orientation", v), {values: [["", "—"], ...ORIENT_OPTS]});
      const flags = rowBox(s, "se-flags");
      for (const [k, t, title] of [["hidden", "Hidden", "Hidden pins keep their connection point; use for implicit power pins"], ["inverted", "Inverted (dot)", ""], ["clock", "Clock", ""], ["hideName", "Hide name", ""], ["hideNumber", "Hide number", ""]]) field(flags, t, pins.every(p => p[k]), v => set(k, v || undefined), {check: true, title});
      if (pins.some(p => p.hidden)) field(s, "Connect to", same("connectTo") ?? "", v => set("connectTo", String(v).trim() || undefined), {title: "Implicit power net for hidden power pins (defaults to pin name when empty)"});
      if (model.parts > 1) field(s, "Gate", same("part") != null ? String(same("part")) : "", v => v !== "" && set("part", +v || undefined), {values: [["", "—"], ["0", "All gates (shared)"], ...Array.from({length: model.parts}, (_, i) => [String(i + 1), "Gate " + gateName(i + 1)])]});
      if (hasModes()) {
        const curModes = pins.map(itemDisplayMode);
        const sameMode = curModes.every(m => m === curModes[0]) ? (curModes[0] == null ? "all" : String(curModes[0])) : "";
        field(s, "Display mode", sameMode, v => { if (v === "") return; apply(p => setItemDisplayMode(p, v === "all" ? null : +v)); }, {values: [["", "—"], ...modeOptions()]});
      }
      const sw = rowBox(s);
      field(sw, "Pin swap", same("swapGroup") ?? "", v => set("swapGroup", cleanSwap(v) || undefined), {title: "Pin swap group (interchangeable pins within the same gate)"});
      field(sw, "Part swap", same("partSwapGroup") ?? "", v => apply(p => { const c = cleanSwap(v); if (c) p.partSwapGroup = c; else { delete p.partSwapGroup; delete p.partSwapSeq; } }), {title: "Part/gate swap group (equivalent pins across swappable gates)"});
      field(s, "Swap seq", same("partSwapSeq") ?? "", v => apply(p => { const c = cleanSwap(v); if (c && cleanSwap(p.partSwapGroup)) p.partSwapSeq = c; else delete p.partSwapSeq; }), {title: "Optional part swap sequence identifier"});
      if (indices?.length) rowBox(s, "se-table-actions").append(...swapButtons(indices, "Assign pin swap", "Assign part swap"));
      if (pins.length === 1) { const pq = rowBox(s); field(pq, "X", pins[0].x, v => set("x", v), {number: true}); field(pq, "Y", pins[0].y, v => set("y", v), {number: true}); }
    }
    function renderSide() {
      tabs.select(tab);
      pane.replaceChildren();
      if (tab === "pins") { pinTable(); return; }
      if (tab === "models") { modelsTab(); return; }
      if (tool === "pin") { const s = section(pane, "New pin"); const pr = rowBox(s); field(pr, "Number", template.number, v => { template.number = String(v); }); field(pr, "Name", template.name, v => { template.name = String(v); }); pinFields(s, [template], fn => { fn(template); stage.render(); }); return; }
      if (tool === "pin-array") {
        const s = section(pane, "Pin array / bus");
        const r1 = rowBox(s);
        field(r1, "Count", pinArrayOpts.count, v => { pinArrayOpts.count = Math.max(1, Math.min(128, Math.round(v))); stage.render(); }, {number: true, min: 1});
        field(r1, "Start #", pinArrayOpts.startNumber, v => { pinArrayOpts.startNumber = String(v).trim() || "1"; stage.render(); });
        const r2 = rowBox(s);
        field(r2, "Name prefix", pinArrayOpts.namePrefix, v => { pinArrayOpts.namePrefix = String(v); stage.render(); });
        field(r2, "Start index", pinArrayOpts.nameStart, v => { pinArrayOpts.nameStart = Math.round(v); stage.render(); }, {number: true});
        const r3 = rowBox(s);
        field(r3, "Pitch", pinArrayOpts.pitch, v => { if (v > 0) { pinArrayOpts.pitch = v; stage.render(); } }, {number: true, min: 0.254});
        field(r3, "Length", pinArrayOpts.length, v => { if (v >= 0) { pinArrayOpts.length = v; stage.render(); } }, {number: true, min: 0});
        const r4 = rowBox(s);
        field(r4, "Orientation", pinArrayOpts.orientation, v => { pinArrayOpts.orientation = v; pinArrayOpts.stepDir = (v === "left" || v === "right") ? "down" : "right"; renderSide(); stage.render(); }, {values: ORIENT_OPTS});
        field(r4, "Step direction", pinArrayOpts.stepDir, v => { pinArrayOpts.stepDir = v; stage.render(); }, {values: [["down", "↓ Down"], ["up", "↑ Up"], ["right", "→ Right"], ["left", "← Left"]]});
        field(s, "Bus style", pinArrayOpts.busStyle, v => { pinArrayOpts.busStyle = v; stage.render(); }, {values: [["plain", "D0, D1, …"], ["bracket", "D[0], D[1], …"]]});
        field(s, "Electrical type", String(pinArrayOpts.electrical), v => { pinArrayOpts.electrical = +v; stage.render(); }, {values: ELEC});
        s.append(el("p", "Click on the canvas to place " + WaffleI18n.plural(pinArrayOpts.count, "pin") + " at once.", "fe-note"));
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
        if (sh.kind === "text") { field(s, "Text", sh.text, v => change(() => { sh.text = v; })); const pr = rowBox(s); field(pr, "Size", sh.size ?? 2.032, v => change(() => { sh.size = v; }), {number: true, min: .1}); field(pr, "Rotation °", sh.angle ?? 0, v => change(() => { sh.angle = v; }), {number: true}); field(s, "Align", sh.align || "left", v => change(() => { sh.align = v; }), {values: ["left", "center", "right"]}); }
        if (sh.roundRect) {
          field(s, "Corner radius", sh.roundRect.r, v => change(() => {
            const rr = sh.roundRect, nr = r6(Math.max(0, Math.min(v, rr.w / 2, rr.h / 2)));
            rr.r = nr;
            sh.points = roundRectPoints(rr.x, rr.y, rr.x + rr.w, rr.y + rr.h, nr);
          }), {number: true, min: 0});
        }
        if (sh.arc) {
          const pr = rowBox(s); field(pr, "Radius", sh.arc.r, v => change(() => { sh.arc.r = v; sh.points = arcPoints(sh.arc.x, sh.arc.y, v, sh.arc.start, sh.arc.end); }), {number: true, min: .01});
          const pq = rowBox(s); field(pq, "Start °", sh.arc.start, v => change(() => { sh.arc.start = v; sh.points = arcPoints(sh.arc.x, sh.arc.y, sh.arc.r, v, sh.arc.end); }), {number: true}); field(pq, "End °", sh.arc.end, v => change(() => { sh.arc.end = v; sh.points = arcPoints(sh.arc.x, sh.arc.y, sh.arc.r, sh.arc.start, v); }), {number: true});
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
            const pr = rowBox(s);
            field(pr, "Radius X", ep.rx, v => { if (v > 0) rebuild(v, ep.ry, ep.start, ep.end); }, {number: true, min: .01});
            field(pr, "Radius Y", ep.ry, v => { if (v > 0) rebuild(ep.rx, v, ep.start, ep.end); }, {number: true, min: .01});
            const pq = rowBox(s);
            field(pq, "Start °", ep.start, v => rebuild(ep.rx, ep.ry, v, ep.end), {number: true});
            field(pq, "End °", ep.end, v => rebuild(ep.rx, ep.ry, ep.start, v), {number: true});
          }
        }
        if (sh.bezier?.controlPoints && sh.points?.length) {
          const p0 = sh.points[0], rel = sh.bezier.controlPoints;
          rel.forEach((cp, idx) => {
            const pr = rowBox(s);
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
      field(s, "Prefix", meta.prefix, v => change(() => { meta.prefix = String(v).trim(); }));
      field(s, "Default value", meta.value, v => change(() => { meta.value = v; }));
      field(s, "Description", meta.description, v => change(() => { meta.description = v; }));
      field(s, "Lifecycle", meta.state, v => change(() => { meta.state = v; }), {values: SH.lifecycleOptions()});
      const g = section(pane, "Gates and display modes", [K.iconButton("plus", "Add display mode", {size: "sm", run: () => change(() => { displayMode = addDisplayMode(model); })})]);
      field(g, "Gates", model.parts, v => change(() => { const n = Math.max(1, Math.min(26, Math.round(v))); if (n > 1 && model.parts <= 1) { model.pins.forEach(p => { if (p.part == null) p.part = 1; }); model.shapes.forEach(s => { if (s.part == null && s.style !== "pin") s.part = 1; }); } model.parts = n; if (n <= 1) { model.pins.forEach(p => delete p.part); model.shapes.forEach(s => delete s.part); } gate = Math.min(gate, n); }), {number: true, min: 1});
      field(g, "De Morgan view", model.alternate, v => change(() => {
        if (v) { if (model.displayModes.length < 2) addDisplayMode(model, "De Morgan"); }
        else { while (model.displayModes.length > 1) removeDisplayMode(model, model.displayModes.length - 1); displayMode = 0; }
      }), {check: true});
      // Each display mode is a named field on the caption column; every mode but the first can be removed.
      model.displayModes.forEach((mName, mi) => {
        const inp = K.field({value: mName, label: "Display mode " + (mi + 1) + " name"});
        inp.onchange = () => change(() => { renameDisplayMode(model, mi, inp.value); });
        const rmRun = () => change(() => { removeDisplayMode(model, mi); if (displayMode >= model.displayModes.length) displayMode = model.displayModes.length - 1; });
        g.append(K.propRow("Display mode", mi > 0 ? K.fieldWith(inp, K.iconButton("minus", "Remove display mode " + mName, {size: "sm", run: rmRun})) : inp));
      });
      if (model.parts > 1) g.append(K.button("Copy gate " + gateName(gate) + " drawing to every gate", {size: "sm", run: () => change(() => copyGate())}));
      g.append(el("p", "Pins in gate 0 (\"All gates\") — usually power — appear on every gate. Display modes switch alternate symbol views (Normal, De Morgan, IEEE, …).", "fe-note"));
      const fps = footprintChoices(ctx.library || [], {excludeId: source.id});
      const attached = S?.footprintsOf ? S.footprintsOf(source) : (source.footprint ? [source.footprint] : []);
      const attachedNames = new Set(attached.map(f => String(f.name || "").trim().toUpperCase()));
      const addChoices = S ? fps.filter(d => !attachedNames.has(String(d.footprint?.name || d.name || "").trim().toUpperCase())) : [];
      const fpS = section(pane, "Footprints", addChoices.length ? [K.menuButton("Add alternate", addChoices.map(d => ({label: d.label,
        run: () => change(() => { S.addFootprint(source, d.footprint, {activate: !source.footprint}); })})))] : []);
      const activeFpName = (S?.activeFootprintName ? S.activeFootprintName(source) : (source.activeFootprint || source.footprint?.name || "")).toUpperCase();
      field(fpS, "Use footprint of", "", v => {
        const d = fps.find(x => x.id === v);
        if (d) change(() => {
          if (S && Array.isArray(source.footprints) && source.footprints.length) S.addFootprint(source, d.footprint, {activate: true, replace: true});
          else { source.footprint = clone(d.footprint); if (source.footprint.name) source.footprintName = source.footprint.name; }
        });
      }, {title: source.footprint?.name, values: [["", source.footprint ? "Keep current" : "None"], ...fps.map(d => [d.id, d.label])]});
      if (attached.length > 1 && S && globalThis.WaffleLibraryInspector?.buildFootprintList) {
        fpS.append(WaffleLibraryInspector.buildFootprintList(attached, activeFpName, {
          label: "Attached footprints",
          canRemove: () => true,
          onRemove: name => change(() => { S.removeFootprint(source, name); }),
          onSelect: name => change(() => { S.setActiveFootprint(source, name); })
        }));
      }
      if (source.footprint && globalThis.WaffleCanvas?.preview) {
        const c = el("canvas", null, "se-fp-preview"), n = (source.footprint.pads || []).filter(p => !p.thermalVia).length;
        c.setAttribute("role", "img"); c.setAttribute("aria-label", "Footprint " + (source.footprint.name || "") + ", " + WaffleI18n.plural((source.footprint.pads || []).length, "pad"));
        fpS.append(c, el("p", (source.footprint.name || "Footprint") + " · " + n + (n === 1 ? " pad" : " pads"), "fe-note"));
        requestAnimationFrame(() => { if (c.isConnected) try { WaffleCanvas.preview(c, {footprint: source.footprint}, "pcb"); } catch {} });
      }
      const addParameter = () => change(() => { let k = "Parameter", n = 1; while (k in meta.parameters) k = "Parameter " + ++n; meta.parameters[k] = ""; });
      const pm = section(pane, "Parameters", [K.iconButton("plus", "Add parameter", {size: "sm", run: addParameter})]);
      for (const [k, v] of Object.entries(meta.parameters)) { const r = rowBox(pm, "fe-pair se-param"); field(r, "Name", k, nk => change(() => { const val = meta.parameters[k]; delete meta.parameters[k]; if (String(nk).trim()) meta.parameters[String(nk).trim()] = val; })); field(r, "Value", v, nv => change(() => { meta.parameters[k] = nv; })); }
    }
    function copyGate() {
      const mine = model.shapes.filter(s => s.part === gate);
      model.shapes = model.shapes.filter(s => !(s.part > 0 && s.part !== gate));
      for (let g = 1; g <= model.parts; g++) if (g !== gate) for (const s of mine) model.shapes.push({...clone(s), part: g});
    }

    // ---------------- models tab (library-level SPICE & IBIS bindings)
    const uniquePins = () => S?.uniqueSymbolPins ? S.uniqueSymbolPins(model.pins) : model.pins.filter((p, i, a) => String(p.number ?? "").trim() && a.findIndex(q => String(q.number ?? "").trim() === String(p.number ?? "").trim()) === i);
    // Delayed tools belong to the open draft, including its current pin map.
    let request = 0;
    function captureDraft() {
      const id = ++request, before = snapshot();
      return () => dlg.open && id === request && snapshot() === before;
    }
    function pickLocalFile(accept, onText) {
      const current = captureDraft();
      ui.pickFiles({accept, multiple: false}).then(files => {
        const file = files?.[0];
        if (!file || !current()) return;
        const reader = new FileReader();
        reader.onload = () => current() && onText(file.name, String(reader.result || ""));
        reader.readAsText(file);
      });
    }
    function appendModelText(parent, {rows, value, placeholder, label, onChange}) {
      const ta = el("textarea", null, "ui-field se-paste");
      ta.rows = rows; ta.spellcheck = false; ta.value = value || "";
      ta.placeholder = placeholder; ta.setAttribute("aria-label", label);
      ta.onchange = () => onChange(ta.value);
      parent.append(ta);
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
      const k = globalThis.WaffleUIKit, pins = uniquePins(), curDef = build();
      const appendModelFooter = (sec, modelObj, kind, placeholder, ariaPrefix) => {
        renderPinMapTable(sec, pins, modelObj.pinMap, placeholder, (pinNum, val) => change(() => {
          modelObj.pinMap ||= {};
          if (val) modelObj.pinMap[pinNum] = val; else delete modelObj.pinMap[pinNum];
        }), ariaPrefix);
        if (S) {
          const v = S.validateModelPinMap(curDef, kind);
          const msg = v.errors[0] || v.warnings[0] || (v.mapped + "/" + WaffleI18n.plural(v.total, "pin") + " mapped");
          const tone = v.errors.length ? "danger" : v.warnings.length ? "warning" : "success";
          sec.append(k ? k.statusLine(msg, {tone}) : el("p", msg, "fe-note"));
        }
      };

      // ---- SPICE section
      const spSec = section(pane, "SPICE model");
      const ensureSp = () => (simModels.spice ||= {name: meta.name || "", kind: "subckt", subckt: "", modelText: "", file: "", pinMap: {}});
      field(spSec, "Model kind", simModels.spice ? (simModels.spice.kind || "subckt") : "none", v => change(() => {
        if (v === "none") { simModels.spice = null; return; }
        ensureSp().kind = v;
      }), {values: [["none", "None"], ["subckt", "Subcircuit (.subckt)"], ["model", "Model (.model)"], ["builtin", "Built-in"]]});

      if (simModels.spice) {
        const m = simModels.spice, r1 = rowBox(spSec);
        field(r1, "SPICE name", m.name || "", v => change(() => { m.name = String(v).trim(); }));
        if (m.kind === "subckt") {
          field(r1, "Subcircuit", m.subckt || "", v => change(() => { m.subckt = String(v).trim(); }));
          field(spSec, "Model file", m.file || "", v => change(() => { m.file = String(v).trim(); }));
        } else field(r1, "Model file", m.file || "", v => change(() => { m.file = String(v).trim(); }));
        appendModelText(spSec, {
          rows: 5, value: m.modelText, label: "SPICE model text",
          placeholder: ".SUBCKT MY_AMP IN+ IN- VCC VEE OUT\n...\n.ENDS MY_AMP",
          onChange: text => change(() => {
            m.modelText = text;
            const parsed = S?.parseSpiceText?.(text);
            if (parsed?.firstSubckt) { m.kind = "subckt"; if (!m.subckt) m.subckt = parsed.firstSubckt.name; if (!m.name) m.name = parsed.firstSubckt.name; }
            else if (parsed?.firstModel && !m.name) m.name = parsed.firstModel.name;
          })
        });
        const parsedSp = S?.parseSpiceText?.(m.modelText || "") || {subckts: [], models: []};
        const activeSub = parsedSp.subckts.find(x => x.name.toUpperCase() === (m.subckt || m.name || "").toUpperCase()) || parsedSp.firstSubckt;
        if (activeSub?.ports?.length) spSec.append(el("p", "Parsed .SUBCKT " + activeSub.name + " ports: " + activeSub.ports.join(", "), "fe-note"));
        else if (parsedSp.firstModel) spSec.append(el("p", "Parsed .MODEL " + parsedSp.firstModel.name + " (" + parsedSp.firstModel.type + ")", "fe-note"));
        rowBox(spSec, "se-table-actions").append(
          ui.button("Load SPICE file…", () => pickLocalFile(".lib,.mod,.sub,.cir,.ckt,.mdl,.sp,.txt", (fname, text) => change(() => {
            const sm = ensureSp(); sm.file = fname; sm.modelText = text;
            const p = S?.parseSpiceText?.(text);
            if (p?.firstSubckt) { sm.kind = "subckt"; sm.subckt = p.firstSubckt.name; sm.name = p.firstSubckt.name; sm.pinMap = S.autoMapSpicePins(pins, p.firstSubckt.ports); }
            else if (p?.firstModel) { sm.kind = "model"; sm.name = p.firstModel.name; }
          })), "lib-mini"),
          ui.button("Auto-map pins", () => change(() => { if (S && activeSub?.ports?.length) m.pinMap = S.autoMapSpicePins(pins, activeSub.ports); }), "lib-mini"),
          ui.button("Visual mapper…", async () => {
            const current = captureDraft();
            if (!globalThis.WaffleSpiceImportUI) await globalThis.WaffleLazy.need("WaffleSpiceImportUI");
            if (!current()) return;
            const cur = build();
            globalThis.WaffleSpiceImportUI.open({
              project: {library: [cur]}, def: cur, allowEmbed: false, edit: fn => fn(),
              onSaved: updated => current() && change(() => { simModels.spice = S ? S.readSpiceModel(updated) : clone(updated.spiceModel); })
            });
          }, "lib-mini"),
          ui.button("Remove SPICE", () => change(() => { simModels.spice = null; }), "lib-mini")
        );
        appendModelFooter(spSec, m, "spice", "SPICE node", "SPICE");
      }

      // ---- IBIS section
      const ibSec = section(pane, "IBIS model"), ib = simModels.ibis;
      const ensureIb = () => (simModels.ibis ||= {file: "", component: "", model: "", text: "", pinMap: {}});
      const loadIbis = () => pickLocalFile(".ibs,.ibis,.txt", (fname, text) => change(() => {
        const im = ensureIb(); im.file = fname; im.text = text;
        const p = S?.parseIbisText?.(text);
        if (p?.components?.[0]) { im.component = p.components[0].name; im.pinMap = S.autoMapIbisPins(pins, p, im.component); }
        if (p?.models?.[0]) im.model = p.models[0];
      }));
      if (!ib) {
        ibSec.append(el("p", "Attach an IBIS buffer model to automatically resolve pins during Signal Integrity simulation.", "fe-note"));
        rowBox(ibSec, "se-table-actions").append(ui.button("Attach IBIS model", () => change(() => { ensureIb(); }), "lib-mini"), ui.button("Load IBIS file…", loadIbis, "lib-mini"));
      } else {
        const r1 = rowBox(ibSec);
        field(r1, "IBIS file", ib.file || "", v => change(() => { ib.file = String(v).trim(); }));
        field(r1, "IBIS component", ib.component || "", v => change(() => { ib.component = String(v).trim(); }));
        field(ibSec, "Default IBIS model", ib.model || "", v => change(() => { ib.model = String(v).trim(); }));
        appendModelText(ibSec, {
          rows: 4, value: ib.text, label: "IBIS model text",
          placeholder: "[IBIS Ver] 5.0\n[Component] U1\n[Pin] signal_name model_name\n...",
          onChange: text => change(() => {
            ib.text = text;
            const p = S?.parseIbisText?.(text);
            if (p?.components?.[0] && !ib.component) ib.component = p.components[0].name;
            if (p?.models?.[0] && !ib.model) ib.model = p.models[0];
          })
        });
        const parsedIb = S?.parseIbisText?.(ib.text || "") || {components: [], models: [], selectors: []};
        if (parsedIb.components.length || parsedIb.models.length)
          ibSec.append(el("p", "Parsed IBIS: " + (parsedIb.components.map(c => c.name).join(", ") || "no component") + (parsedIb.models.length ? " · models: " + parsedIb.models.slice(0, 6).join(", ") : ""), "fe-note"));
        rowBox(ibSec, "se-table-actions").append(
          ui.button("Load IBIS file…", loadIbis, "lib-mini"),
          ui.button("Auto-map IBIS pins", () => change(() => { if (S && parsedIb.components.length) ib.pinMap = S.autoMapIbisPins(pins, parsedIb, ib.component); }), "lib-mini"),
          ui.button("Remove IBIS", () => change(() => { simModels.ibis = null; }), "lib-mini")
        );
        appendModelFooter(ibSec, ib, "ibis", "IBIS pin / model", "IBIS");
      }
    }

    // ---------------- pin table
    // Pins the table adds come into view.
    function addPins(add) {
      const from = model.pins.length;
      change(add);
      stage.reveal(A.bounds(model.pins.slice(from).flatMap(p => [[p.x, p.y], pinBase(p)])));
    }
    function pinTable() {
      const s = el("div", null, "ed-pin-table");
      const table = el("table", null, "ui-table ui-sheet-fields"), head = el("tr");
      table.dataset.tight = "";
      table.dataset.checkboxCells = "";
      const cols = [
        ["number", "#"], ["name", "Name"], ["electrical", "Type"], ["orientation", "Side"], ["length", "Length"],
        ...(model.parts > 1 ? [["part", "Gate"]] : []),
        ...(hasModes() ? [["displayMode", "Mode"]] : []),
        ["swapGroup", "Pin swap"], ["partSwapGroup", "Part swap"], ["hidden", "Hidden"], ["", ""]
      ];
      for (const [, t] of cols) head.append(el("th", t));
      const thead = el("thead"); thead.append(head); table.append(thead);
      const tbody = el("tbody");
      const selectCell = (opts, val, label, onChange) => {
        const sel = el("select");
        for (const [v, t] of opts) sel.add(new Option(t, v));
        sel.value = val; sel.setAttribute("aria-label", label);
        sel.onchange = () => change(() => onChange(sel.value));
        return sel;
      };
      model.pins.forEach((p, i) => {
        const tr = el("tr"); if (selection.pins.has(i)) tr.setAttribute("aria-selected", "true");
        for (const [k] of cols) {
          const td = el("td");
          if (!k) {
            const del = () => change(() => { model.pins.splice(i, 1); clearSel(); });
            const b = globalThis.WaffleUIKit ? WaffleUIKit.iconButton("minus", "Delete pin " + p.number, {size: "sm", run: del}) : ui.button("−", del, null, "quiet");
            if (!b.getAttribute("aria-label")) b.setAttribute("aria-label", "Delete pin " + p.number);
            td.append(b);
          }
          else if (k === "electrical") td.append(selectCell(ELEC, String(p.electrical ?? 4), "Type of pin " + p.number, v => L.setPinElectrical(p, +v)));
          else if (k === "orientation") td.append(selectCell([["left", "Left"], ["right", "Right"], ["up", "Top"], ["down", "Bottom"]], p.orientation, "Side of pin " + p.number, v => { p.orientation = v; }));
          else if (k === "displayMode") { const dm = itemDisplayMode(p); td.append(selectCell(modeOptions(), dm == null ? "all" : String(dm), "Display mode of pin " + p.number, v => setItemDisplayMode(p, v === "all" ? null : +v))); }
          else if (k === "hidden") { const c = el("input"); c.type = "checkbox"; c.checked = !!p.hidden; c.onchange = () => change(() => { if (c.checked) p.hidden = true; else delete p.hidden; }); c.setAttribute("aria-label", "Hide pin " + p.number); td.append(c); }
          else {
            const inp = el("input"); inp.value = p[k] ?? "";
            const lbl = {number: "Number", name: "Name", swapGroup: "Pin swap", partSwapGroup: "Part swap"}[k] || k;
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
        addPins(() => applyRows(L.pinsFromTable(text), +(e.target.dataset?.row ?? model.pins.length), false));
      });
      // The pin table first: the whole list's actions on its head, the selected pins' swaps under it.
      const addPin = () => K.keepFocus(pane, () => addPins(() => { const last = model.pins.at(-1); model.pins.push({nativeId: A.id(), nativeIdOwner: source.id, number: nextPinNumber(), name: "", electrical: 4, length: last?.length ?? 2 * G, orientation: last?.orientation || "left", x: last ? last.x : -5.08 - 2 * G, y: last ? r6(last.y + G) : 0, ...(model.parts > 1 ? {part: gate} : {})}); }));
      pane.append(!model.pins.length ? K.section("Pins", {}, K.empty({text: "No pins yet. Without a pin the symbol cannot be wired.", actions: [K.button("Add pin", {size: "sm", run: addPin})]})) : K.section("Pins", {actions: [K.count(model.pins.length), K.button("Copy as TSV", {variant: "quiet", size: "sm", run: () => globalThis.navigator?.clipboard?.writeText(L.tableFromPins(model.pins, model.parts))}),
        K.iconButton("plus", "Add pin", {size: "sm", run: addPin})], foot: selection.pins.size ? swapButtons(selection.pins, "Pin swap selected", "Part swap selected") : []}, s));
      const box = section(pane, "Pin list");
      const ta = el("textarea", null, "ui-field se-paste"); ta.rows = 6; ta.placeholder = "Number, Name, Type, Side — paste CSV or TSV from a datasheet or spreadsheet.\n1\tVDD\tpower\n2\tPA0\tio\n3\tGND\tpower";
      ta.setAttribute("aria-label", "Pin list"); ta.spellcheck = false; box.append(ta);
      const parsed = el("p", null, "fe-note"), say = text => { parsed.textContent = text; parsed.hidden = !text; }; say(""); box.append(parsed);
      ta.oninput = () => { const rows = L.pinsFromTable(ta.value); say(rows.length ? WaffleI18n.plural(rows.length, "pin") + ": " + rows.slice(0, 6).map(r => r.number + " " + r.name).join(", ") + (rows.length > 6 ? "…" : "") : ""); };
      rowBox(box, "se-table-actions").append(
        K.button("Generate symbol", {size: "sm", run: () => { const rows = L.pinsFromTable(ta.value); if (!rows.length) { say("Paste at least one pin."); return; } change(() => generate(rows)); stage.fit(); }}),
        K.button("Update pins by number", {size: "sm", run: () => { addPins(() => applyRows(L.pinsFromTable(ta.value), 0, true)); }}),
        K.button("Symbol wizard…", {size: "sm", run: async () => {
          const current = captureDraft();
          try {
            const W = await globalThis.WaffleLazy.need("WaffleSymbolWizardUI");
            if (!current()) return;
            W.open({...ctx, library: ctx.library || [], text: ta.value, name: meta.name, prefix: meta.prefix, apply: m => {
              if (!current()) return;
              change(() => {
                model.pins = m.pins; model.shapes = m.shapes; model.parts = m.parts;
                model.alternate = false; model.displayModes = ["Normal"]; gate = 1; displayMode = 0; clearSel();
              });
              stage.fit();
            }});
          } catch (e) { if (current()) globalThis.WaffleNavHost.info(e.message); }
        }})
      );
      box.append(el("p", "Generate lays the pins out around a fresh body: power on top, ground at the bottom, inputs left, outputs right, buses together in order. Update keeps positions and changes names and types of matching numbers, adding new pins below.", "fe-note"));
    }
    function applyRows(rows, at, byNumber) {
      const map = byNumber ? new Map(model.pins.map(p => [String(p.number), p])) : null;
      let nextY = byNumber ? Math.max(0, ...model.pins.map(p => p.y)) + G : 0;
      const optProps = r => ({...(r.swapGroup ? {swapGroup: r.swapGroup} : {}), ...(r.partSwapGroup ? {partSwapGroup: r.partSwapGroup} : {}), ...(r.partSwapSeq ? {partSwapSeq: r.partSwapSeq} : {})});
      rows.forEach((r, k) => {
        const p = byNumber ? map.get(String(r.number)) : model.pins[at + k];
        if (p) {
          Object.assign(p, byNumber ? {name: r.name} : {number: r.number, name: r.name}, r.hidden ? {hidden: true} : {}, optProps(r));
          L.setPinElectrical(p, r.electrical);
        } else {
          const last = byNumber ? null : model.pins.at(-1);
          model.pins.push({nativeId: A.id(), nativeIdOwner: source.id, number: r.number, name: r.name, electrical: r.electrical, length: last?.length ?? 2 * G, orientation: last?.orientation || "left", x: last?.x ?? -5.08 - 2 * G, y: r6(byNumber ? nextY : (last?.y ?? -G) + G), ...optProps(r)});
          if (byNumber) nextY += G;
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
      const d = build(), v = L.validateDef(d);
      const spVal = S && simModels.spice ? S.validateModelPinMap(d, "spice") : null;
      const ibVal = S && simModels.ibis ? S.validateModelPinMap(d, "ibis") : null;
      const allErrors = [...v.errors, ...(spVal?.errors || []), ...(ibVal?.errors || [])];
      const allWarnings = [...v.warnings, ...(spVal?.warnings || []), ...(ibVal?.warnings || [])];
      const off = model.pins.filter(p => Math.abs(p.x / G - Math.round(p.x / G)) > 1e-6 || Math.abs(p.y / G - Math.round(p.y / G)) > 1e-6);
      const items = [
        ...allErrors.map(message => ({level: "error", message})),
        ...allWarnings.map(message => ({level: "warning", message})),
        ...(off.length ? [{level: "warning", message: WaffleI18n.plural(off.length, "pin tip is", "pin tips are") + " off the 2.54 mm grid; wires may not connect."}] : [])
      ];
      const {summary, tone} = SH.checkSummary(items);
      const stats = WaffleI18n.plural(model.pins.length, "pin") + (model.parts > 1 ? " · " + model.parts + " gates" : "") + (hasModes() ? " · " + WaffleI18n.plural(model.displayModes.length, "mode") : "");
      SH.renderChecksSection(checks, {items, summary, tone, stats, listLabel: "Symbol checks", ui, el});
    }
    function refresh() {
      frame.setTitle(meta.name);
      hist.refreshSaveButton(saveButton);
      SH.syncPlaceButton(placeButton, meta.state === "obsolete");
      renderGates(); renderSide(); renderChecks(); stage.render();
    }
    function build() {
      const b = built(), d = {...source, name: meta.name, prefix: meta.prefix, value: meta.value, state: meta.state, symbol: b.symbol};
      b.symbol.pins.forEach((p, i) => { const m = model.pins[i]; if (m?.noConnect) p.noConnect = true; if (m?.alternates?.length) p.alternates = m.alternates.slice(); }); // symwiz: keep no-connect and alternate functions
      if (meta.description) d.description = meta.description; else delete d.description;
      if (Object.keys(meta.parameters).length) d.parameters = {...meta.parameters}; else delete d.parameters;
      if (b.schDrawing) d.schDrawing = b.schDrawing; else delete d.schDrawing;
      if (S) { S.setSpiceModel(d, simModels.spice); S.setIbisModel(d, simModels.ibis); }
      else {
        if (simModels.spice) d.spiceModel = clone(simModels.spice); else delete d.spiceModel;
        if (simModels.ibis) d.ibisModel = clone(simModels.ibis); else delete d.ibisModel;
      }
      delete d.sourceSymbolShapes;
      return d;
    }
    function save(place) {
      if (!SH.saveEditor(ctx, build(), place, hint)) return false;
      hist.markSaved(); dlg.close();
    }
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
      commands: () => SH.undoCommands("symbol", "Symbol Editor", undo, redo, doUndo)
    });
    frame.setTitle(meta.name);
    frame.show();
    setTool("select"); refresh(); stage.observe(); canvas.focus();
    return dlg.editor = {
      dialog: dlg, model, meta, simModels, stage, setTool, build, change,
      generate: rows => change(() => generate(rows)),
      setTab: t => { tab = t; renderSide(); },
      setGate: g => { gate = g; refresh(); },
      setDisplayMode: m => { displayMode = Math.max(0, Math.min(m | 0, model.displayModes.length - 1)); clearSel(); refresh(); }
    };
  }
  const STORE_FORWARD = ["parseSpiceText", "parseIbisText", "readSpiceModel", "readIbisModel", "setSpiceModel", "setIbisModel", "syncDefModels", "autoMapSpicePins", "autoMapIbisPins", "validateModelPinMap"];
  return Object.freeze({
    open, footprintChoices,
    arcPoints, roundRectPoints, buildRoundRectShape, ellipsePoints, buildEllipseShape, ellipseParams, bezierPoints, buildBezierShape, buildPolygonShape, generatePinArray,
    displayModesOf, itemDisplayMode, setItemDisplayMode, addDisplayMode, renameDisplayMode, removeDisplayMode, filterGate,
    nextSwapGroupId, assignSwapGroup, clearSwapGroups, swapGroupSummary,
    ...Object.fromEntries(STORE_FORWARD.map(k => [k, (...a) => store()?.[k](...a)]))
  });
})();
