"use strict";
if (typeof require === "function") {
  if (!globalThis.WaffleGeometry) require("../../shared/geometry-graphics/geometry.js");
  if (!globalThis.WafflePackedBoard) require("../model/packed-board.js");
  if (!globalThis.WaffleLayers) require("../model/layers.js");
  if (!globalThis.Waffle) require("../model/model.js");
}
// Pad/via land resolution, barrel rules, stroke widths and mask/paste trace openings.
globalThis.WaffleResolvedLand = (() => {
  const {index, padLayer} = globalThis.WaffleLayers, empty = Object.freeze([]), checkedLabels = new WeakSet(), padGeometries = new WeakMap(), OCTAGON_CUT = 1 - Math.SQRT1_2;
  let viaLandOf = null, flattenEdges = null;
  const setViaLandProvider = fn => { viaLandOf = fn || null; }, setFlatten = fn => { flattenEdges = fn || null; };
  const hasPadRows = p => !!(p.padStack && p.stackMode && p.stackMode !== "simple");
  function padPlanes(p, layer, copper, parent) {
    const here = copper.here(p, parent);
    return here ? (layer === "Multi" ? here : here.includes(layer) ? [layer] : empty) : !hasPadRows(p) ? [undefined] : layer === "Multi" ? copper() : [layer];
  }
  const padStackRow = (p, layer, cu) => !hasPadRows(p) ? null : p.padStack[layer] ?? ((Array.isArray(cu) ? cu.indexOf(layer) : index(layer)) > 0 && layer !== "Bottom" ? p.padStack.Mid : null);
  function landOn(p, layer, cu) {
    if (layer == null) return null;
    if (p.kind === "via") { const l = viaLandOf?.(p, layer); return l ? {...l, w: l.diameter, h: l.diameter} : null; }
    const r = padStackRow(p, layer, cu);
    return r && {w: r.w ?? r.diameter ?? p.w ?? p.diameter, h: r.h ?? r.diameter ?? p.h ?? p.diameter, shape: r.shape ?? p.shape,
      roundrectRadiusRatio: r.roundrectRadiusRatio ?? p.roundrectRadiusRatio, x: r.x ?? p.x, y: r.y ?? p.y, angle: r.angle ?? p.angle, poly: r.poly ?? p.poly};
  }
  const effectivePad = (p, layer, cu) => { const l = landOn(p, layer, cu); return l ? {...globalThis.WafflePackedBoard.plain(p), ...l} : p; };
  const insetArea = (pts, by) => {
    const ring = pts.length > 1 && pts[0].every((v, k) => v === pts.at(-1)[k]) ? pts.slice(0, -1) : pts, inner = Waffle.offsetPoly(ring, -by);
    return inner && !inner.some((a, i) => { const j = (i + 1) % ring.length; return (inner[j][0] - a[0]) * (ring[j][0] - ring[i][0]) + (inner[j][1] - a[1]) * (ring[j][1] - ring[i][1]) < 0; }) ? inner : null;
  };
  function traceOpenings(shape, layer) {
    if (!Number.isFinite(shape.maskExpansion) && !Number.isFinite(shape.pasteExpansion)) return empty;
    if ((layer !== "Top" && layer !== "Bottom") || !shape.points?.length || shape.keepout || !shape.fill && !(shape.width > 0)) return empty;
    const out = [], stroke = !shape.fill || shape.strokeOutline ? shape.width || 0 : 0;
    for (const [field, film] of [["maskExpansion", " mask"], ["pasteExpansion", " paste"]]) {
      if (!Number.isFinite(shape[field])) continue;
      const width = stroke + 2 * shape[field], o = {...globalThis.WafflePackedBoard.plain(shape), kind: shape.kind === "path" ? "path" : "graphic", layer: layer + film, width, net: ""};
      if (!shape.fill) { if (width > 0) out.push(o); continue; }
      o.strokeOutline = width > 0;
      if (width < 0) { o.points = shape.regionShape?.cutouts?.length ? null : insetArea(shape.points, -width / 2); o.width = 0; delete o.regionShape; if (!o.points) continue; }
      out.push(o);
    }
    return out;
  }
  const curvedRegion = s => { const r = s.regionShape && globalThis.WaffleBoardShape?.regionOf?.(s); return r && [r.contour, ...r.cutouts].some(c => c.some(g => g.kind === "arc")) ? r : null; };
  // The areas a shape paints, as board-shape contours, where its points alone do not give them: a region with arcs
  // or cutouts. null for any other shape. Pass withCutouts = false for an unfilled outline that does not carve cutouts.
  // A preview that draws before WaffleGeometryMaterial is loaded gets the cutouts as they are stored.
  function regionAreas(shape, withCutouts = true) {
    const region = shape.regionShape && globalThis.WaffleBoardShape?.regionOf?.(shape);
    if (!region) return null;
    const cut = withCutouts && region.cutouts?.length;
    if (!cut && !region.contour.some(g => g.kind === "arc")) return null;
    return cut && globalThis.WaffleGeometryMaterial?.regionAreas(region) || [{outer: region.contour, holes: cut ? region.cutouts : []}];
  }
  const shapeStrokeWidth = s => s.width ? s.width : s.cutout ? 0
    : (s.closed || s.fill) && s.style !== "package" && s.style !== "silk" && !/silk|overlay/i.test(s.layer || "") ? (s.fill ? null : 0)
    : s.width === 0 && (s.fill || curvedRegion(s)) ? null : .11;
  const boardStrokeWidth = i => i.kind === "track" ? (i.width > 0 ? i.width : null)
    : i.fill && !i.width ? null : i.kind === "polygon" || i.closed && !i.width ? 0 : i.width || i.schPaint?.width || .18;
  const padShapes = new Map([["round", "round circle circular oval oblong obround"], ["rect", "rect rectangle square"],
    ["roundrect", "roundrect roundedrect rounded roundedrectangle"], ["octagon", "octagon octagonal"], ["ellipse", "ellipse"], ["custom", "custom"]]
    .flatMap(([v, ks]) => ks.split(" ").map(k => [k, v])));
  const padShape = (raw, w, h, strict = false) => { const k = padShapes.get(String(raw || "round").toLowerCase()); return k === "round" ? (w === h ? "circle" : "obround") : k === "ellipse" && w === h ? "circle" : k ?? (strict ? null : "rect"); };
  function padProfile(shape, w, h, angle, p) {
    const min = Math.min(w, h), poly = shape === "custom" && p?.poly?.length > 2 && p.poly.every(q => Number.isFinite(q?.[0]) && Number.isFinite(q?.[1])) ? p.poly : undefined;
    if (shape === "custom" && !poly) shape = "rect";
    return {shape, w, h, angle: angle || 0, min, r: shape === "roundrect" ? min * Waffle.padCornerRatio(p) : shape === "circle" || shape === "obround" ? min / 2 : 0, t: shape === "octagon" ? min * OCTAGON_CUT : 0, ...(poly ? {poly} : null)};
  }
  const padPolygon = ({shape, w, h, t, poly}) => {
    if (shape === "custom" && poly) return poly;
    const x = w / 2, y = h / 2;
    return shape === "octagon" ? [[-x + t, -y], [x - t, -y], [x, -y + t], [x, y - t], [x - t, y], [-x + t, y], [-x, y - t], [-x, -y + t]] : [[-x, -y], [x, -y], [x, y], [-x, y]];
  };
  function holeTakes(p, land, w = land.w ?? land.diameter, h = land.h ?? land.diameter) {
    if (land.holeOnly === true) return true;
    if (!(land.drill >= Math.min(w, h) - .00001)) return false;
    if ((p.plated === false || p.plated !== true && !p.number && !p.net) && p.plotLand !== true) return true;
    const core = Waffle.drillCore(p, [0, 0], p.angle || 0), a = land.angle || 0, x = (land.x ?? 0) - (p.x ?? 0), y = (land.y ?? 0) - (p.y ?? 0);
    const shape = padShape(land.shape, w, h), hw = w / 2, hh = h / 2, lim = land.drill / 2 + .00001;
    const within = (pts, slack = 0) => lim >= slack && pts.every(pt => { const rp = Waffle.rotate(pt, a); return Waffle.nearSegment([x + rp[0], y + rp[1]], core[0], core.at(-1)) <= lim - slack; });
    if (shape === "custom" && Array.isArray(land.poly) && land.poly.length >= 3 || shape === "rect" || shape === "octagon") return within(padPolygon({shape, w, h, t: Math.min(w, h) * OCTAGON_CUT, poly: land.poly}));
    if (shape === "roundrect") { const r = Math.min(w, h) * Waffle.padCornerRatio(land), dx = Math.max(0, hw - r), dy = Math.max(0, hh - r); return within([[-dx, -dy], [dx, -dy], [dx, dy], [-dx, dy]], r); }
    if (shape === "circle") return within([[0, 0]], hw);
    if (shape === "obround") { const r = Math.min(hw, hh), d = Math.max(0, Math.max(hw, hh) - r); return within(w >= h ? [[-d, 0], [d, 0]] : [[0, -d], [0, d]], r); }
    return within(Array.from({length: 32}, (_, i) => [hw * Math.cos(i * Math.PI / 16), hh * Math.sin(i * Math.PI / 16)]));
  }
  function geometry(p, src) {
    const w = src.w ?? src.diameter, h = src.h ?? src.diameter; if (!(w > 0 && h > 0)) return null;
    const {x, y, shape: raw, roundrectRadiusRatio: ratio, drill, poly} = src, angle = src.angle || 0;
    const slotLength = drill > 0 && src.slotLength > drill ? src.slotLength : 0, slotAngle = slotLength ? src.slotAngle || 0 : 0;
    const plated = src.plated !== false, holeOnly = holeTakes(p, src, w, h), pr = padGeometries.get(p);
    if (pr?.w === w && pr.h === h && pr.raw === raw && pr.ratio === ratio && pr.drill === drill && pr.poly === poly && pr.x === x && pr.y === y && pr.angle === angle && pr.holeOnly === holeOnly && pr.slotLength === slotLength && pr.slotAngle === slotAngle && pr.plated === plated) return pr;
    const res = {...padProfile(padShape(raw, w, h), w, h, angle, src), x, y, raw, ratio, drill, slotLength, slotAngle, plated, holeOnly};
    padGeometries.set(p, res); return res;
  }
  function landGeometry(p, layer, cu) {
    if (p.holeOnly) return null;
    const land = landOn(p, layer, cu); if (!land) return geometry(p, p);
    const {x, y, angle, shape, roundrectRadiusRatio, poly, drill, slotLength, slotAngle, plated} = p;
    return geometry(p, {x, y, angle, shape, roundrectRadiusRatio, poly, drill, slotLength, slotAngle, plated, ...land});
  }
  const padCenter = (p, parent) => parent ? Waffle.world([p.x, p.y], parent) : [p.x, p.y], footprintPlacement = part => Waffle.placement(part, true);
  const padTurn = (p, parent) => (parent?.angle || 0) + (parent?.mirror === true ? -1 : 1) * (p.angle || 0);
  const padDrillCore = (p, parent, at = padCenter(p, parent)) => Waffle.drillCore(p, at, padTurn(p, parent), parent?.mirror === true);
  const padPlacement = (g, parent) => ({at: padCenter(g, parent), angle: padTurn(g, parent), mirror: parent?.mirror === true});
  const localToBoard = ({at, angle, mirror}) => q => Waffle.world(q, {x: at[0], y: at[1], angle, mirror});
  const ellipse = g => ({kind: "ellipseArc", center: [0, 0], cosineAxis: [g.w / 2, 0], sineAxis: [0, -g.h / 2], start: 90, sweep: -360});
  const localOutline = (g, tol = .002) => g.shape === "ellipse" ? (flattenEdges || globalThis.WaffleGeometryCurves?.flatten)([ellipse(g)], tol).slice(0, -1) : padPolygon(g);
  function landCore(g, at, angle = g.angle, mirror = false, tol) {
    const map = localToBoard({at, angle, mirror});
    if (g.shape === "ellipse" || g.shape === "custom") return {core: localOutline(g, tol).map(map), r: 0};
    const a = g.w / 2 - g.r, b = g.h / 2 - g.r;
    return a <= 1e-9 || b <= 1e-9 ? {core: a <= 1e-9 && b <= 1e-9 ? [at] : [map([-a, -b]), map([a, b])], r: g.r} : {core: padPolygon({...g, w: 2 * a, h: 2 * b}).map(map), r: g.r};
  }
  function ellipseDistance(x, y, a, b) {
    if (x === 0 || y === 0) return Math.max(0, Math.abs(x) - a, Math.abs(y) - b);
    if (Math.hypot(x / a, y / b) <= 1) return 0;
    const aa = a * a, bb = b * b, ax = a * x, by = b * y; let lo = 0, hi = Math.hypot(ax, by);
    for (;;) { const t = lo + (hi - lo) / 2; if (!(lo < t && t < hi)) return Math.hypot(x * (t / (t + aa)), y * (t / (t + bb))); if ((ax / (t + aa)) ** 2 + (by / (t + bb)) ** 2 > 1) lo = t; else hi = t; }
  }
  function landDistance(g, pt, at, angle = g.angle, mirror = false) {
    const q = Waffle.rotate([pt[0] - at[0], pt[1] - at[1]], -angle), [x, y] = q, r = g.r;
    if (g.shape === "ellipse") return ellipseDistance(x, y, g.w / 2, g.h / 2);
    if (g.shape !== "custom" && g.shape !== "octagon") return Math.max(0, Math.hypot(Math.max(0, Math.abs(x) - g.w / 2 + r), Math.max(0, Math.abs(y) - g.h / 2 + r)) - r);
    if (mirror) q[0] = -x;
    const poly = padPolygon(g); if (WaffleGeometry.inRingAt(q[0], y, poly)) return 0;
    let d = Infinity; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) d = Math.min(d, Waffle.nearSegment(q, poly[j], poly[i]));
    return d;
  }
  function mayBeBare(p) {
    if (!(p.drill > 0)) return "";
    const via = p.kind === "via", w = p.w ?? p.diameter, h = p.h ?? p.diameter, noWider = (a, b) => p.drill >= Math.min(a, b) - .00001;
    if (p.holeOnly === true || !via && p.layer != null && p.layer !== "Multi" || noWider(w, h)) return "bare";
    const rows = (via ? p.stackMode === "full" || p.stackMode === "tmb" : hasPadRows(p)) ? Object.values(p.padStack || {}).filter(Boolean) : empty;
    if (rows.some(r => noWider(r.w ?? r.diameter ?? w, r.h ?? r.diameter ?? h))) return "bare";
    const past = (a, b, sh = p.shape, x = p.x, y = p.y) => (+p.slotLength || 0) > Math.min(a, b) - .00001 || x !== p.x || y !== p.y || padShape(sh, a, b) === "custom";
    return past(w, h) || rows.some(r => past(r.w ?? r.diameter ?? w, r.h ?? r.diameter ?? h, r.shape, r.x, r.y)) ? "part" : "";
  }
  const padNet = (p, parent) => parent?.pinNets && Object.hasOwn(parent.pinNets, p.number) ? parent.pinNets[p.number] : p.net;
  // Whether a hole of a part is a via, with no lead soldered in it: it is "marked" as one or, as KiCad marks none, it is a
  // plated hole "inLand", inside a surface land of its own pin (pads: all of the footprint). A lead there is read as a via too.
  const holeInLand = (p, s) => p.drill > 0 && !(s.drill > 0) && !/paste|mask/i.test(s.layer || "") && [geometry(s, s)].some(g => g && landDistance(g, [p.x, p.y], [s.x, s.y]) <= 1e-6);
  const partVia = (p, pads) => p.kind === "via" || p.thermalVia === true ? "marked" : p.plated !== false && String(p.number ?? "") !== "" && pads.some(s => s.number === p.number && holeInLand(p, s)) ? "inLand" : "";
  // Whether a surface land of a part only spreads the copper of a via of the part, as below a thermal pad. A land without
  // such a via is soldered on either side of the board: an edge connector has them on both.
  const viaLand = (s, pads, parent) => pads.some(p => holeInLand(p, s) && padNet(p, parent) === padNet(s, parent) && partVia(p, pads));
  const padPlated = (p, parent, layer = padLayer(parent, p)) => !(p.plated === false || layer === "Mechanical" || p.drill > 0 && (p.holeOnly === true || p.drill >= Math.min(p.w || 0, p.h || 0) - 1e-6) && p.plated !== true && !p.number && !padNet(p, parent));
  function wallRing({core, r}, axis, radius) {
    const {inRing, segmentDistance} = WaffleGeometry, a = axis[0], b = axis.at(-1), sides = core.map((q, i) => [core.at(i - 1), q]);
    const out = axis.filter(q => core.length < 3 || !inRing(q, core)), least = of => sides.reduce((d, s) => Math.min(d, of(s)), Infinity);
    return r + (out.length ? -Math.max(...out.map(q => least(([c, d]) => Waffle.nearSegment(q, c, d)))) : least(([c, d]) => segmentDistance(a, b, c, d))) - radius;
  }
  const landless = (p, parent, layer) => { const l = WaffleLayers.onLayer(padLayer(parent, p), layer, p) ? landGeometry(p, layer) : null; return !l || l.holeOnly || wallRing(landCore(l, [l.x ?? p.x, l.y ?? p.y], l.angle, false, .000005), Waffle.drillCore(p, [p.x, p.y], p.angle || 0), p.drill / 2) < -.00001; };
  const bareOn = (p, parent, layer, board) => !!mayBeBare(p) && (p.kind === "via" || padPlated(p, parent)) && WaffleLayers.holeOn(p, parent, layer, board) && landless(p, parent, layer);
  const viaOn = (v, layer, board) => v.drill > 0 ? WaffleLayers.holeOn(v, null, layer, board) : WaffleLayers.onLayer("Multi", layer, v) && landGeometry(v, layer) !== null && WaffleLayers.holeLayers(v, null, board)?.includes(layer) !== false;
  const bareLayers = (p, parent, copper, board) => mayBeBare(p) ? copper().filter(l => bareOn(p, parent, l, board)) : empty;
  const mayBore = (p, parent) => p.kind === "via" ? !!p.backdrill : p.drill > 0 && !padPlated(p, parent);
  function bores(p, parent, copper, here = null) {
    const span = mayBore(p, parent) && WaffleLayers.holeSpan(p, parent); if (!span) return empty;
    const via = p.kind === "via", runs = []; let run = null;
    for (const layer of copper()) {
      const i = index(layer), d = i < span[0] || i > span[1] ? 0 : via ? WaffleLayers.backdrillOn(p, layer)?.drill : here?.includes(layer) === false || landless(p, parent, layer) ? p.drill : 0;
      if (!(d > 0)) run = null; else if (run?.r === d / 2) run.span[1] = i; else runs.push(run = {span: [i, i], r: d / 2});
    }
    return runs;
  }
  const landRadius = g => g.poly ? g.poly.reduce((r, [x, y]) => Math.max(r, Math.hypot(x, y)), 0) : Math.hypot(g.w, g.h) / 2;
  const filmLand = (p, layer, cu) => { const l = landGeometry(p, layer, cu); return l && (!l.holeOnly || p.plotLand === true) ? l : null; };
  const landSpine = (p, part) => { const l = landGeometry(p); if (!l) return null; const {at, angle, mirror} = padPlacement(l, part), {core, r} = landCore({...l, shape: l.w === l.h || l.shape === "custom" ? "circle" : "obround", r: Math.min(l.w, l.h) / 2}, at, angle, mirror); return {axis: [core[0], core.at(-1)], r}; };
  const padHole = (p, parent) => { if (!(p.drill > 0)) return null; const axis = padDrillCore(p, parent); return {from: axis[0], to: axis.at(-1), r: p.drill / 2, span: WaffleLayers.holeSpan(p, parent), bare: hasPadRows(p) || mayBeBare(p)}; };
  const readDefinition = (defs, id, doc, item) => Waffle.placedDefinition(defs, item?.def === id ? item : {def: id, footprintName: item?.footprintName}, doc);
  function sourceLabelRows(doc, item) {
    const table = doc.pcbDrawing?.annotations, local = Array.isArray(item.boardLabels);
    if (!local && (!table || !item.sourceRecord || !/^components(?:6)?\/data#\d+$/.test(item.sourceRecord))) return null;
    const rows = (local ? item.boardLabels : table[item.sourceRecord]) || empty; if (!Array.isArray(rows)) return empty;
    if (!checkedLabels.has(rows)) {
      if (!rows.every(a => a && (a.field === "ref" || a.field === "value") && Array.isArray(a.at) && a.at.length === 2 && a.at.every(Number.isFinite) && Number.isFinite(a.angle) && Number.isFinite(a.size) && a.size > 0 && typeof a.layer === "string")) return empty;
      checkedLabels.add(rows);
    }
    return rows;
  }
  function sourceLabels(doc, item) {
    const rows = sourceLabelRows(doc, item); if (!rows) return null;
    const en = Array.isArray(item.hiddenBoardLabels) && (item.showRef === true || item.showValue === true) && item.hiddenBoardLabels.filter(a => a.field === "ref" ? item.showRef === true : item.showValue === true);
    return en?.length ? [...rows, ...en] : rows;
  }
  return Object.freeze({row: padStackRow, effective: effectivePad, geometry: landGeometry, film: filmLand, taken: holeTakes,
    mayBeBare, wallRing, bare: bareOn, bareLayers, mayBore, bores, viaOn, shape: padShape, profile: padProfile, place: padPlacement,
    ellipse, core: landCore, spine: landSpine, distance: landDistance, radius: landRadius, fromSource: geometry, setViaLandProvider, setFlatten,
    hasPadRows, padPlanes, padPolygon, padCenter, footprintPlacement, padTurn, padDrillCore, padHole, padNet, partVia, viaLand, padPlated,
    readDefinition, sourceLabelRows, sourceLabels, traceOpenings, curvedRegion, regionAreas, shapeStrokeWidth, boardStrokeWidth});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleResolvedLand;
