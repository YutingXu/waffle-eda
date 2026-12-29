"use strict";
if (typeof require === "function") {
  if (!globalThis.WaffleGeometry) require("../../shared/geometry-graphics/geometry.js");
  if (!globalThis.WafflePackedBoard) require("../model/packed-board.js");
  if (!globalThis.WaffleLayers) require("../model/layers.js");
  if (!globalThis.Waffle) require("../model/model.js");
}
// Pad/via land resolution, barrel rules, stroke widths and mask/paste trace openings.
// Pure board geometry shared by kernel, shell and packages; display colours live in pcb-appearance.js.
globalThis.WaffleResolvedLand = (() => {
  const {index, padLayer} = globalThis.WaffleLayers;
  const empty = Object.freeze([]), checkedLabels = new WeakSet();
  let viaLandOf = null, flattenEdges = null;
  function setViaLandProvider(fn) { viaLandOf = fn || null; }
  function setFlatten(fn) { flattenEdges = fn || null; }

  // A row selects geometry fields; the authored pad and its drill remain unchanged.
  const hasPadRows = p => !!(p.padStack && p.stackMode && p.stackMode !== "simple");
  // The layers the lands of a pad are read on, one after the other: [undefined] for one land that all its layers have.
  // `copper` is the board's (WaffleLandContours.copperLookup). In a region of a rigid-flex board a drilled pad, and any via,
  // has lands on the layers it meets there alone.
  function padPlanes(p, layer, copper, parent) {
    const here = copper.here(p, parent);
    if (here) return layer === "Multi" ? here : here.includes(layer) ? [layer] : empty;
    return !hasPadRows(p) ? [undefined] : layer === "Multi" ? copper() : [layer];
  }
  function padStackRow(p, layer, copperLayers) {
    if (!hasPadRows(p)) return null;
    const n = Array.isArray(copperLayers) ? copperLayers.indexOf(layer) : index(layer);
    const inner = n > 0 && layer !== "Bottom";
    return p.padStack[layer] ?? (inner ? p.padStack.Mid : null);
  }
  // The fields a pad or via has on a layer instead of its own, or null.
  function landOn(p, layer, copperLayers) {
    if (layer == null) return null;
    if (p.kind === "via") {
      const land = viaLandOf?.(p, layer);
      return land ? {...land, w: land.diameter, h: land.diameter} : null;
    }
    const row = padStackRow(p, layer, copperLayers);
    if (!row) return null;
    // A row of a footprint's via, which the DRC reads as a pad, has a diameter.
    return {w: row.w ?? row.diameter ?? p.w ?? p.diameter, h: row.h ?? row.diameter ?? p.h ?? p.diameter,
      shape: row.shape ?? p.shape, roundrectRadiusRatio: row.roundrectRadiusRatio ?? p.roundrectRadiusRatio,
      x: row.x ?? p.x, y: row.y ?? p.y, angle: row.angle ?? p.angle, poly: row.poly ?? p.poly};
  }
  function effectivePad(p, layer, copperLayers) {
    const land = landOn(p, layer, copperLayers);
    return land ? {...globalThis.WafflePackedBoard.plain(p), ...land} : p;
  }
  function insetArea(points, by) {
    const closed = points.length > 1 && points[0].every((v, k) => v === points.at(-1)[k]), ring = closed ? points.slice(0, -1) : points;
    const inner = Waffle.offsetPoly(ring, -by);
    // An edge that turned round has gone from the inset.
    const turned = inner?.some((a, i) => {
      const j = (i + 1) % ring.length;
      return (inner[j][0] - a[0]) * (ring[j][0] - ring[i][0]) + (inner[j][1] - a[1]) * (ring[j][1] - ring[i][1]) < 0;
    });
    return inner && !turned ? inner : null;
  }
  // The board stores expansion on the copper. The editor and plotter both
  // derive openings from its current geometry, including after a routing edit.
  function traceOpenings(shape, layer) {
    if (!Number.isFinite(shape.maskExpansion) && !Number.isFinite(shape.pasteExpansion)) return empty;
    if ((layer !== "Top" && layer !== "Bottom") || !shape.points?.length || shape.keepout || !shape.fill && !(shape.width > 0)) return empty;
    const openings = [], stroke = !shape.fill || shape.strokeOutline ? shape.width || 0 : 0;
    for (const [field, film] of [["maskExpansion", " mask"], ["pasteExpansion", " paste"]]) {
      if (!Number.isFinite(shape[field])) continue;
      const width = stroke + 2 * shape[field], opening = {...globalThis.WafflePackedBoard.plain(shape), kind: shape.kind === "path" ? "path" : "graphic", layer: layer + film, width, net: ""};
      if (!shape.fill) { if (width > 0) openings.push(opening); continue; }
      // An area grows by a stroke along its outline, and shrinks to its inset. One too thin for the inset, or with holes, stays covered.
      opening.strokeOutline = width > 0;
      if (width < 0) {
        opening.points = shape.regionShape?.cutouts?.length ? null : insetArea(shape.points, -width / 2); opening.width = 0; delete opening.regionShape;
        if (!opening.points) continue;
      }
      openings.push(opening);
    }
    return openings;
  }
  function curvedRegion(shape) {
    if (!shape.regionShape) return null;
    const region = globalThis.WaffleBoardShape?.regionOf?.(shape);
    return region && [region.contour, ...region.cutouts].some(c => c.some(g => g.kind === "arc")) ? region : null;
  }
  // Closed regions without a pen use a hairline unless filled. Overlay and
  // package artwork retain their default pen, with explicit zero-width fills/curves unstroked.
  function shapeStrokeWidth(shape, exact) {
    if (shape.width) return shape.width;
    if (shape.cutout) return 0;
    const region = (shape.closed || shape.fill) && shape.style !== "package" && shape.style !== "silk" && !/silk|overlay/i.test(shape.layer || "");
    if (region) return shape.fill ? null : 0;
    if (shape.width === 0 && (shape.fill || (exact ?? curvedRegion(shape)))) return null;
    return .11;
  }
  function boardStrokeWidth(item) {
    if (item.kind === "track") return item.width > 0 ? item.width : null;
    if (item.fill && !item.width) return null;
    if (item.kind === "polygon" || item.closed && !item.width) return 0;
    return item.width || item.schPaint?.width || .18;
  }
  const padShapes = new Map(Object.entries({
    round: "round", circle: "round", circular: "round", oval: "round", oblong: "round", obround: "round", ellipse: "ellipse",
    rect: "rect", rectangle: "rect", square: "rect", roundrect: "roundrect", roundedrect: "roundrect", rounded: "roundrect", roundedrectangle: "roundrect",
    octagon: "octagon", octagonal: "octagon", custom: "custom"
  }));
  function padShape(raw, w, h, strict = false) {
    const kind = padShapes.get(String(raw || "round").toLowerCase());
    return kind === "round" ? (w === h ? "circle" : "obround") : kind === "ellipse" && w === h ? "circle" : kind ?? (strict ? null : "rect");
  }
  function padProfile(shape, w, h, angle, p) {
    const min = Math.min(w, h);
    const poly = shape === "custom" && p?.poly?.length > 2 && p.poly.every(q => Number.isFinite(q?.[0]) && Number.isFinite(q?.[1])) ? p.poly : undefined;
    if (shape === "custom" && !poly) shape = "rect";
    return {shape, w, h, angle: angle || 0, min,
      r: shape === "roundrect" ? min * Waffle.padCornerRatio(p) : shape === "circle" || shape === "obround" ? min / 2 : 0,
      t: shape === "octagon" ? min * .25 : 0, ...(poly ? {poly} : null)};
  }
  // A display cue can keep the drill while the physical row suppresses copper.
  // Cache the resolved scalar values so in-place edits and active-layer changes are visible.
  const padGeometries = new WeakMap();
  // Whether the hole leaves nothing of a land no wider than itself: it reaches the middle of both the land's ends. A
  // land that is longer is copper there; an unplated hole's only where its file plots it.
  function holeTakes(p, land, w = land.w ?? land.diameter, h = land.h ?? land.diameter) {
    if (land.holeOnly === true) return true;
    if (!(land.drill >= Math.min(w, h) - .00001)) return false;
    if ((p.plated === false || p.plated !== true && !p.number && !p.net) && p.plotLand !== true) return true;
    const core = Waffle.drillCore(p, [0, 0], p.angle || 0), a = land.angle || 0, x = (land.x ?? 0) - (p.x ?? 0), y = (land.y ?? 0) - (p.y ?? 0);
    const shape = padShape(land.shape, w, h), hw = w / 2, hh = h / 2, lim = land.drill / 2 + .00001;
    const within = (pts, slack = 0) => lim >= slack && pts.every(pt => {
      const rp = Waffle.rotate(pt, a);
      return Waffle.nearSegment([x + rp[0], y + rp[1]], core[0], core.at(-1)) <= lim - slack;
    });
    if (shape === "custom" && Array.isArray(land.poly) && land.poly.length >= 3) return within(land.poly);
    if (shape === "rect") return within([[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]]);
    if (shape === "octagon") {
      const t = Math.min(w, h) * .25;
      return within([[-hw + t, -hh], [hw - t, -hh], [hw, -hh + t], [hw, hh - t], [hw - t, hh], [-hw + t, hh], [-hw, hh - t], [-hw, -hh + t]]);
    }
    if (shape === "roundrect") {
      const r = Math.min(w, h) * Waffle.padCornerRatio(land), dx = Math.max(0, hw - r), dy = Math.max(0, hh - r);
      return within([[-dx, -dy], [dx, -dy], [dx, dy], [-dx, dy]], r);
    }
    if (shape === "circle") return within([[0, 0]], hw);
    if (shape === "obround") {
      const r = Math.min(hw, hh), d = Math.max(0, Math.max(hw, hh) - r);
      return within(w >= h ? [[-d, 0], [d, 0]] : [[0, -d], [0, d]], r);
    }
    // Ellipse: check 32 perimeter points around the boundary.
    const pts = [];
    for (let i = 0; i < 32; i++) { const t = i * Math.PI / 16; pts.push([hw * Math.cos(t), hh * Math.sin(t)]); }
    return within(pts);
  }
  function geometry(p, source) {
    const w = source.w ?? source.diameter, h = source.h ?? source.diameter;
    if (!(w > 0 && h > 0)) return null;
    const {x, y, shape: raw, roundrectRadiusRatio: ratio, drill, poly} = source, angle = source.angle || 0;
    const slotLength = drill > 0 && source.slotLength > drill ? source.slotLength : 0;
    const slotAngle = slotLength ? source.slotAngle || 0 : 0;
    const plated = source.plated !== false;
    const holeOnly = holeTakes(p, source, w, h);
    const prior = padGeometries.get(p);
    if (prior?.w === w && prior.h === h && prior.raw === raw && prior.ratio === ratio && prior.drill === drill && prior.poly === poly &&
        prior.x === x && prior.y === y && prior.angle === angle && prior.holeOnly === holeOnly &&
        prior.slotLength === slotLength && prior.slotAngle === slotAngle && prior.plated === plated) return prior;
    const result = {...padProfile(padShape(raw, w, h), w, h, angle, source), x, y, raw, ratio, drill, slotLength, slotAngle, plated, holeOnly};
    padGeometries.set(p, result);
    return result;
  }
  function landGeometry(p, layer, copperLayers) {
    if (p.holeOnly) return null;
    const land = landOn(p, layer, copperLayers);
    if (!land) return geometry(p, p);
    // What geometry reads of the pad, not a copy of all of it: a pour asks this of every pad and via.
    const {x, y, angle, shape, roundrectRadiusRatio, poly, drill, slotLength, slotAngle, plated} = p;
    return geometry(p, {x, y, angle, shape, roundrectRadiusRatio, poly, drill, slotLength, slotAngle, plated, ...land});
  }
  function padPolygon({shape, w, h, t, poly}) {
    if (shape === "custom" && poly) return poly;
    const x = w / 2, y = h / 2;
    return shape === "octagon" ? [[-x + t, -y], [x - t, -y], [x, -y + t], [x, y - t], [x - t, y], [-x + t, y], [-x, y - t], [-x, -y + t]] :
      [[-x, -y], [x, -y], [x, y], [-x, y]];
  }
  const padCenter = (p, parent) => parent ? Waffle.world([p.x, p.y], parent) : [p.x, p.y];
  const footprintPlacement = part => Waffle.placement(part, true);
  const padTurn = (p, parent) => (parent?.angle || 0) + (parent?.mirror === true ? -1 : 1) * (p.angle || 0);
  const padDrillCore = (p, parent, at = padCenter(p, parent)) => Waffle.drillCore(p, at, padTurn(p, parent), parent?.mirror === true);
  function padPlacement(g, parent) {
    return {at: padCenter(g, parent), angle: padTurn(g, parent), mirror: parent?.mirror === true};
  }
  const localToBoard = ({at, angle, mirror}) => q => Waffle.world(q, {x: at[0], y: at[1], angle, mirror});
  const ellipse = g => ({kind: "ellipseArc", center: [0, 0], cosineAxis: [g.w / 2, 0], sineAxis: [0, -g.h / 2], start: 90, sweep: -360});
  const localOutline = (g, tolerance = .002) => g.shape === "ellipse" ? (flattenEdges || globalThis.WaffleGeometryCurves?.flatten)([ellipse(g)], tolerance).slice(0, -1) : padPolygon(g);
  function landCore(g, at, angle = g.angle, mirror = false, tolerance) {
    const map = localToBoard({at, angle, mirror});
    if (g.shape === "ellipse" || g.shape === "custom") return {core: localOutline(g, tolerance).map(map), r: 0};
    const a = g.w / 2 - g.r, b = g.h / 2 - g.r, r = g.r;
    if (a <= 1e-9 || b <= 1e-9) return {core: a <= 1e-9 && b <= 1e-9 ? [at] : [map([-a, -b]), map([a, b])], r};
    return {core: padPolygon({...g, w: 2 * a, h: 2 * b}).map(map), r};
  }
  function ellipseDistance(x, y, a, b) {
    if (x === 0 || y === 0) return Math.max(0, Math.abs(x) - a, Math.abs(y) - b);
    if (Math.hypot(x / a, y / b) <= 1) return 0;
    const aa = a * a, bb = b * b, ax = a * x, by = b * y;
    let lo = 0, hi = Math.hypot(ax, by);
    for (;;) {
      const t = lo + (hi - lo) / 2;
      if (!(lo < t && t < hi)) return Math.hypot(x * (t / (t + aa)), y * (t / (t + bb)));
      const u = ax / (t + aa), v = by / (t + bb);
      if (u * u + v * v > 1) lo = t;
      else hi = t;
    }
  }
  function landDistance(g, point, at, angle = g.angle, mirror = false) {
    const q = Waffle.rotate([point[0] - at[0], point[1] - at[1]], -angle), [x, y] = q, r = g.r;
    if (g.shape === "ellipse") return ellipseDistance(x, y, g.w / 2, g.h / 2);
    if (g.shape !== "custom" && g.shape !== "octagon")
      return Math.max(0, Math.hypot(Math.max(0, Math.abs(x) - g.w / 2 + r), Math.max(0, Math.abs(y) - g.h / 2 + r)) - r);
    if (mirror) q[0] = -x;
    const poly = padPolygon(g);
    if (WaffleGeometry.inRingAt(q[0], y, poly)) return 0;
    let distance = Infinity;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) distance = Math.min(distance, Waffle.nearSegment(q, poly[j], poly[i]));
    return distance;
  }
  // The barrel rule: the plated wall of a pad's or via's drill is copper of its net on every copper layer where the drill
  // has its wall (WaffleLayers.holeOn). It is bare there where no land covers all of it.
  function mayBeBare(p) {
    if (!(p.drill > 0)) return "";
    const via = p.kind === "via", w = p.w ?? p.diameter, h = p.h ?? p.diameter, noWider = (a, b) => p.drill >= Math.min(a, b) - .00001;
    if (p.holeOnly === true || !via && p.layer != null && p.layer !== "Multi" || noWider(w, h)) return "bare";
    const rows = (via ? p.stackMode === "full" || p.stackMode === "tmb" : hasPadRows(p)) ? Object.values(p.padStack || {}).filter(Boolean) : empty;
    if (rows.some(row => noWider(row.w ?? row.diameter ?? w, row.h ?? row.diameter ?? h))) return "bare";
    const past = (a, b, shape = p.shape, x = p.x, y = p.y) => (+p.slotLength || 0) > Math.min(a, b) - .00001 || x !== p.x || y !== p.y || padShape(shape, a, b) === "custom";
    return past(w, h) || rows.some(row => past(row.w ?? row.diameter ?? w, row.h ?? row.diameter ?? h, row.shape, row.x, row.y)) ? "part" : "";
  }
  const padNet = (p, parent) => parent?.pinNets && Object.hasOwn(parent.pinNets, p.number) ? parent.pinNets[p.number] : p.net;
  function padPlated(p, parent, layer = padLayer(parent, p)) {
    const hole = p.drill > 0 && p.drill >= Math.min(p.w || 0, p.h || 0) - 1e-6;
    return !(p.plated === false || layer === "Mechanical" || hole && p.plated !== true && !p.number && !padNet(p, parent));
  }
  // The least width of a land around the wall of a drill, at any place along a slot: below 0 where the wall is past the land.
  function wallRing({core, r}, axis, radius) {
    const {inRing, segmentDistance} = WaffleGeometry, a = axis[0], b = axis.at(-1), sides = core.map((q, i) => [core.at(i - 1), q]);
    const out = axis.filter(q => core.length < 3 || !inRing(q, core)), least = of => sides.reduce((d, side) => Math.min(d, of(side)), Infinity);
    return r + (out.length ? -Math.max(...out.map(q => least(([c, d]) => Waffle.nearSegment(q, c, d)))) : least(([c, d]) => segmentDistance(a, b, c, d))) - radius;
  }
  function landless(p, parent, layer) {
    const land = WaffleLayers.onLayer(padLayer(parent, p), layer, p) ? landGeometry(p, layer) : null;
    return !land || land.holeOnly || wallRing(landCore(land, [land.x ?? p.x, land.y ?? p.y], land.angle, false, .000005), Waffle.drillCore(p, [p.x, p.y], p.angle || 0), p.drill / 2) < -.00001;
  }
  function bareOn(p, parent, layer, board) {
    return !!mayBeBare(p) && (p.kind === "via" || padPlated(p, parent)) && WaffleLayers.holeOn(p, parent, layer, board) && landless(p, parent, layer);
  }
  // Whether a via joins the copper of its net on a copper layer: the barrel is there, or, where no drill is stated, a land.
  const viaOn = (via, layer, board) => via.drill > 0 ? WaffleLayers.holeOn(via, null, layer, board) :
    WaffleLayers.onLayer("Multi", layer, via) && landGeometry(via, layer) !== null && WaffleLayers.holeLayers(via, null, board)?.includes(layer) !== false;
  const bareLayers = (p, parent, copper, board) => mayBeBare(p) ? copper().filter(layer => bareOn(p, parent, layer, board)) : empty;
  // A bore is a hole with neither barrel nor land round it: where a back-drill took a via's barrel, and where an unplated
  // hole has no land covering it. It drills away the copper of every net that crosses it, the pad's or via's own too.
  const mayBore = (p, parent) => p.kind === "via" ? !!p.backdrill : p.drill > 0 && !padPlated(p, parent);
  // The bores of a pad or via as runs of a board's copper layers (`copper` lists them), each {span: [first, last], r}.
  // here: the layers its board region has (WaffleLayers.holeLayers), or null for all.
  function bores(p, parent, copper, here = null) {
    if (!mayBore(p, parent)) return empty;
    const span = WaffleLayers.holeSpan(p, parent);
    if (!span) return empty;
    const via = p.kind === "via", runs = []; let run = null;
    for (const layer of copper()) {
      const i = index(layer);
      const drill = i < span[0] || i > span[1] ? 0 : via ? WaffleLayers.backdrillOn(p, layer)?.drill : here?.includes(layer) === false || landless(p, parent, layer) ? p.drill : 0;
      if (!(drill > 0)) run = null;
      else if (run?.r === drill / 2) run.span[1] = i;
      else runs.push(run = {span: [i, i], r: drill / 2});
    }
    return runs;
  }
  const landRadius = g => g.poly ? g.poly.reduce((r, [x, y]) => Math.max(r, Math.hypot(x, y)), 0) : Math.hypot(g.w, g.h) / 2;
  function filmLand(p, layer, copperLayers) {
    const land = landGeometry(p, layer, copperLayers);
    return land && (!land.holeOnly || p.plotLand === true) ? land : null;
  }
  function landSpine(p, part) {
    const land = landGeometry(p);
    if (!land) return null;
    const {at, angle, mirror} = padPlacement(land, part), {core, r} = landCore({...land, shape: land.w === land.h || land.shape === "custom" ? "circle" : "obround", r: Math.min(land.w, land.h) / 2}, at, angle, mirror);
    return {axis: [core[0], core.at(-1)], r};
  }
  function padHole(p, parent) {
    if (!(p.drill > 0)) return null;
    const axis = padDrillCore(p, parent);
    return {from: axis[0], to: axis.at(-1), r: p.drill / 2, span: WaffleLayers.holeSpan(p, parent), bare: hasPadRows(p) || mayBeBare(p)};
  }
  // The definition a placed part draws (Waffle.placedDefinition).
  function readDefinition(defs, id, doc, item) {
    return Waffle.placedDefinition(defs, item?.def === id ? item : {def: id, footprintName: item?.footprintName}, doc);
  }
  function sourceLabelRows(doc, item) {
    const table = doc.pcbDrawing?.annotations;
    const local = Array.isArray(item.boardLabels);
    if (!local && (!table || !item.sourceRecord || !/^components(?:6)?\/data#\d+$/.test(item.sourceRecord))) return null;
    const rows = (local ? item.boardLabels : table[item.sourceRecord]) || empty;
    if (!Array.isArray(rows)) return empty;
    if (!checkedLabels.has(rows)) {
      if (!rows.every(a => a && (a.field === "ref" || a.field === "value") && Array.isArray(a.at) && a.at.length === 2 &&
          a.at.every(Number.isFinite) && Number.isFinite(a.angle) && Number.isFinite(a.size) && a.size > 0 && typeof a.layer === "string")) return empty;
      checkedLabels.add(rows);
    }
    return rows;
  }
  function sourceLabels(doc, item) {
    const rows = sourceLabelRows(doc, item);
    if (!rows) return null;
    if (Array.isArray(item.hiddenBoardLabels) && (item.showRef === true || item.showValue === true)) {
      const enabled = item.hiddenBoardLabels.filter(a => a.field === "ref" ? item.showRef === true : item.showValue === true);
      if (enabled.length) return [...rows, ...enabled];
    }
    return rows;
  }

  return Object.freeze({
    row: padStackRow, effective: effectivePad, geometry: landGeometry, film: filmLand, taken: holeTakes,
    mayBeBare, wallRing, bare: bareOn, bareLayers, mayBore, bores, viaOn,
    shape: padShape, profile: padProfile, place: padPlacement, ellipse, core: landCore, spine: landSpine, distance: landDistance, radius: landRadius,
    fromSource: geometry,
    setViaLandProvider, setFlatten,
    hasPadRows, padPlanes, padPolygon, padCenter, footprintPlacement, padTurn, padDrillCore, padHole, padNet, padPlated,
    readDefinition, sourceLabelRows, sourceLabels,
    traceOpenings, curvedRegion, shapeStrokeWidth, boardStrokeWidth
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleResolvedLand;
