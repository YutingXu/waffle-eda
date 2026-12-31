"use strict";
// Physical curve projection in board XY, shared by resolved geometry, profiles and workers.
globalThis.WaffleGeometryCurves = (function createGeometryCurves() {
  const D = Math.PI / 180, MAX_POINTS = 20001, authoredEnds = new WeakMap(), CHAIN_TOL = 0.01;
  const point = p => p?.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
  const same = (a, b) => a[0] === b[0] && a[1] === b[1], gap = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const joint = (a, b) => gap(a, b) <= 16 * Number.EPSILON * Math.max(1, Math.abs(a[0]), Math.abs(a[1]), Math.abs(b[0]), Math.abs(b[1]));
  const line = (a, b) => ({kind: "line", a, b}), arc = (center, radius, start, sweep) => ({kind: /** @type {const} */ ("arc"), center, radius, start, sweep});
  const circlePoint = ([x, y], r, a) => [x + r * Math.cos(a * D), y - r * Math.sin(a * D)], angle = (a, b) => Math.atan2(a[1] - b[1], b[0] - a[0]) / D;
  const arcEdge = (g, sweep = globalThis.Waffle.arcSweep(g)) => arc(g.c, g.r, g.start, sweep);
  const phase = (start, sweep, a) => ((a - start) * Math.sign(sweep) % 360 + 360) % 360;
  const artworkArc = s => { const e = arcEdge(s); authoredEnds.set(e, s.end); return e; }, arcEndAngle = e => authoredEnds.get(e) ?? e.start + e.sweep;
  const pathEdges = item => { const c = globalThis.Waffle.pathArc(item); return c ? [arcEdge(c)] : lineEdges(item.points); };
  const pathPoints = (item, tol) => { const c = !item.fill && globalThis.Waffle.pathArc(item); return c ? flatten([arcEdge(c)], tol) : item.points; };
  /** @param {readonly import("./resolved-geometry").XY[]} points */
  const lineEdges = (points = []) => points.length === 1 ? [line(points[0], points[0])] : points.slice(1).map((p, i) => line(points[i], p));
  const artworkFrame = part => { const {at, mirror} = globalThis.Waffle.placement(part); return {at, turn: part.angle || 0, mirror}; };
  const flashFrame = ({at: [x, y], clockwiseDegrees: angle, mirrorLocalX: mirror}) => artworkFrame({x, y, angle, mirror});
  const artworkPolarity = s => s.polarity === "clear" ? "clear" : "add", disk = (center, r) => ({outer: [arc(center, r, 0, 360)], holes: []});
  const checkTolerance = tol => { if (!(Number.isFinite(tol) && tol > 0)) throw new RangeError("Invalid curve tolerance."); };
  const placeArea = (area, frame) => { const lp = es => es.map(e => placeEdge(e, frame)); return area.map(({outer, holes}) => ({outer: lp(outer), holes: holes.map(lp)})); };
  function placeEdge(edge, transform) {
    if (!transform) return edge;
    const {at, turn, mirror} = transform;
    if (edge.kind === "line") return line(at(edge.a), at(edge.b));
    if (edge.kind === "arc") {
      const ang = a => (mirror ? 180 - a : a) - turn, p = arc(at(edge.center), edge.radius, ang(edge.start), mirror ? -edge.sweep : edge.sweep);
      const end = authoredEnds.get(edge); if (end !== undefined) authoredEnds.set(p, ang(end)); return p;
    }
    const vec = p => globalThis.Waffle.rotate(mirror ? [-p[0], p[1]] : p, turn);
    return {...edge, center: at(edge.center), cosineAxis: vec(edge.cosineAxis), sineAxis: vec(edge.sineAxis)};
  }
  function edgeBounds(edge, box) {
    const inc = (x, y) => { box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y); };
    if (edge.kind === "line") { inc(...edge.a); inc(...edge.b); return; }
    const [x, y] = edge.center, {start, sweep} = edge;
    const [cx, cy] = edge.kind === "arc" ? [edge.radius, 0] : edge.cosineAxis, [sx, sy] = edge.kind === "arc" ? [0, -edge.radius] : edge.sineAxis;
    const xM = Math.atan2(sx, cx) / D, yM = Math.atan2(sy, cy) / D;
    for (const a of [start, start + sweep, ...[xM, xM + 180, yM, yM + 180].filter(v => phase(start, sweep, v) <= Math.abs(sweep))]) {
      const c = Math.cos(a * D), s = Math.sin(a * D); inc(x + cx * c + sx * s, y + cy * c + sy * s);
    }
  }
  function* arcRuns(edge, tolerance, box, source = edge) {
    const {center: [x, y], radius, sweep} = edge, start = edge.start % 360, span = Math.abs(sweep), cuts = [0, 1];
    const add = a => { const t = phase(start, sweep, a) / span; if (t > 0 && t < 1) cuts.push(t); };
    for (const px of [box[0], box[2]]) if (Math.abs(px - x) <= radius) { const a = Math.acos((px - x) / radius) / D; add(a); add(-a); }
    for (const py of [box[1], box[3]]) if (Math.abs(py - y) <= radius) { const a = Math.asin((y - py) / radius) / D; add(a); add(180 - a); }
    cuts.sort((a, b) => a - b); let count = 0, runStart = null;
    for (let j = 1; j < cuts.length; j++) {
      const lo = cuts[j - 1], hi = cuts[j]; if (lo === hi) continue;
      const [px, py] = circlePoint(edge.center, radius, start + sweep * (lo + hi) / 2);
      const inside = px >= box[0] && py >= box[1] && px <= box[2] && py <= box[3];
      if (inside && runStart == null) runStart = lo;
      if (runStart != null && (!inside || hi === 1)) {
        const run = project([source], tolerance, {interval: [runStart, inside ? hi : lo]});
        if ((count += run.length) > MAX_POINTS) throw new RangeError("Curve point budget exceeded.");
        yield run; runStart = null;
      }
    }
  }
  function artworkInk(shape, width, emit, preparePolygon) {
    const reg = outer => ({kind: "region", islands: [{outer, holes: []}]}), stk = centerline => ({kind: "stroke", centerline, width});
    if (shape.kind === "circle") {
      if (Number.isFinite(shape.r) && shape.r > 0) { const lp = [arc([shape.x, shape.y], shape.r + (shape.fill ? Math.max(0, shape.width || 0) / 2 : 0), 0, 360)]; emit(shape.fill ? reg(lp) : stk(lp), shape.fill ? "disk" : "ring", true); }
      return true;
    }
    const authored = shape.points; if (!authored?.length) return false;
    const exact = shape.fill && authored.length >= 3 && shape.regionShape && globalThis.WaffleBoardShape.regionOf(shape);
    if (exact) {
      const es = lp => lp.map(e => e.kind === "arc" ? artworkArc(e) : e), cut = exact.cutouts.length > 0;
      if (cut && !globalThis.WaffleGeometryMaterial && typeof require === "function") require("./geometry-material.js");
      const areas = cut ? globalThis.WaffleGeometryMaterial.regionAreas(exact) : [{outer: exact.contour, holes: []}];
      if (areas.length) {
        const islands = areas.map(({outer, holes}) => ({outer: es(outer), holes: holes.map(es)}));
        emit({kind: "region", islands}, "region", true);
        if (shape.strokeOutline && shape.width > 0) for (const {outer} of islands) emit(stk(outer), "outline", true);
        return true;
      }
      return "empty";
    }
    const path = !shape.fill && globalThis.Waffle.pathArc(shape);
    if (path) { emit(stk([artworkArc(path)]), "arc", true); return true; }
    const src = preparePolygon ? preparePolygon(shape) : shape, pts = src === shape ? authored : src?.points; if (!pts?.length) return true;
    const filled = src.fill && pts.length >= 3, edges = lineEdges(pts);
    if ((filled || src.closed) && pts.length > 2 && !same(pts[0], pts.at(-1))) edges.push(line(pts.at(-1), pts[0]));
    if (filled) emit(reg(edges), "region", false);
    if (!filled || src.strokeOutline && src.width > 0) emit(stk(edges), filled ? "outline" : "stroke", false);
    return true;
  }
  function createRoundProjection() {
    const circles = new Map(), step = (r, tol, t) => 2 * Math.acos(t ? r / (r + tol) : Math.max(-1, 1 - tol / r));
    const verts = (out, x, y, r, s, sp, ph, a, b) => { for (let j = a; j < b; j++) { const ang = s + (j + ph) * sp; out.push(x + r * Math.cos(ang), y + r * Math.sin(ang)); } };
    function envelope(out, x, y, r, start, sweep, limStep, tangent, full, limit) {
      if (full) sweep = 2 * Math.PI;
      const n = Math.min(limit, Math.max(full ? 8 : 1, Math.ceil(sweep / limStep))), sp = sweep / n, rad = tangent ? r / Math.cos(sp / 2) : r, ph = tangent ? .5 : 0;
      if (full && start === 0) {
        const key = n + "|" + rad + "|" + tangent; let tpl = circles.get(key);
        if (!tpl) { verts(tpl = [], 0, 0, rad, start, sp, ph, 0, n); if (circles.size > 2048) circles.clear(); circles.set(key, tpl); }
        for (let j = 0; j < tpl.length; j += 2) out.push(x + tpl[j], y + tpl[j + 1]);
      } else verts(out, x, y, rad, start, sp, ph, full || tangent ? 0 : 1, n);
      return rad;
    }
    return {step, envelope};
  }
  const round = createRoundProjection();
  function project(edges, toleranceMm, {minSegments = 1, maxSegments = Infinity, minStep = 0, maxStep = 90, legacyRadians = false, legacyDegrees = false, interval = null, closed = false} = {}) {
    checkTolerance(toleranceMm); const out = []; let curvePoints = 0;
    const append = (p, curved = false) => { if (!point(p)) throw new RangeError("Invalid curve point."); if (out.length && same(out.at(-1), p)) return; if (curved) { if (curvePoints === MAX_POINTS) throw new RangeError("Curve point budget exceeded."); curvePoints++; } out.push([p[0], p[1]]); };
    const startAt = (p, curved = false) => { if (!out.length) append(p, curved); else if (!point(p)) throw new RangeError("Discontinuous edge chain."); else if (!joint(out.at(-1), p)) { if (gap(out.at(-1), p) <= CHAIN_TOL) append(p, curved); else throw new RangeError("Discontinuous edge chain."); } };
    for (const edge of edges) {
      if (edge.kind === "line") { startAt(edge.a); append(edge.b); continue; }
      const {center, start, sweep} = edge, u = edge.kind === "arc" && !(legacyRadians && edge.cosineAxis) ? [edge.radius, 0] : edge.cosineAxis, v = edge.kind === "arc" && !(legacyRadians && edge.sineAxis) ? [0, -edge.radius] : edge.sineAxis;
      if (!point(center) || !point(u) || !point(v) || !Number.isFinite(start) || !Number.isFinite(sweep) || (edge.kind === "arc" && !(edge.radius > 0))) throw new RangeError("Invalid curved edge.");
      const r = edge.kind === "arc" ? edge.radius : Math.hypot(...u, ...v); if (!Number.isFinite(r)) throw new RangeError("Invalid curved edge extent.");
      const unit = legacyRadians ? D : 1, step = legacyRadians ? round.step(r, toleranceMm) : 4 * Math.asin(Math.sqrt(Math.min(1, toleranceMm / r / 2))) / D;
      const n = sweep === 0 ? 0 : Math.min(maxSegments, Math.max(minSegments, Math.ceil(Math.abs(sweep) / Math.max(minStep * unit, Math.min(maxStep * unit, step)))));
      const first = interval ? Math.floor(interval[0] * n) : 0, last = interval ? Math.ceil(interval[1] * n) : n;
      if (!Number.isFinite(n) || last - first + Math.max(1, curvePoints) > MAX_POINTS) throw new RangeError("Curve point budget exceeded.");
      const at = off => { const t = legacyRadians ? start + off : legacyDegrees ? (start + off) * Math.PI / 180 : (start % 360 + off) * D, c = Math.cos(t), s = Math.sin(t); return [center[0] + u[0] * c + v[0] * s, legacyRadians ? center[1] + v[1] * s + u[1] * c : center[1] + u[1] * c + v[1] * s]; };
      const a = at(0); startAt(first ? at(sweep * (first / n)) : a, true);
      for (let i = first + 1; i <= last; i++) append(!legacyDegrees && i === n && sweep % (360 * unit) === 0 ? a : at(legacyRadians || legacyDegrees ? sweep * i / n : sweep * (i / n)), true);
    }
    if (!legacyDegrees && out.length > 2) { if (joint(out[0], out.at(-1))) out[out.length - 1] = out[0]; else if (closed && !interval && !legacyRadians && gap(out[0], out.at(-1)) <= CHAIN_TOL) append(out[0]); }
    return out;
  }
  /** @type {import("./resolved-geometry").ResolvedBoardGeometry["flatten"]} */
  const flatten = (edges, toleranceMm) => project(edges, toleranceMm);
  function lineStroke({a, b}, r) {
    if (same(a, b)) return disk(a, r); const s = angle(a, b) - 90;
    return {outer: [line(circlePoint(a, r, s), circlePoint(b, r, s)), arc(b, r, s, 180), line(circlePoint(b, r, s + 180), circlePoint(a, r, s + 180)), arc(a, r, s + 180, 180)], holes: []};
  }
  function arcStrip(center, radius, start, sweep, r) {
    const end = start + sweep, a = circlePoint(center, radius, start), b = circlePoint(center, radius, end), outer = [arc(center, radius + r, start, sweep)];
    if (r < radius) outer.push(arc(b, r, end, 180), arc(center, radius - r, end, -sweep), arc(a, r, start + 180, 180));
    else {
      const t = sweep * D / 2, hc = radius * Math.sin(t), join = circlePoint(center, radius * Math.cos(t) - Math.sqrt((r - hc) * (r + hc)), start + sweep / 2);
      const n = angle(b, join), m = angle(a, join); outer.push(arc(b, r, end, (n - end + 720) % 360), arc(a, r, m, (start - m + 720) % 360));
    }
    return {outer, holes: []};
  }
  function strokePieces(stroke, toleranceMm) {
    checkTolerance(toleranceMm); const r = stroke.width / 2; if (!Number.isFinite(r) || r <= 0) return [];
    return stroke.centerline.flatMap(edge => {
      if (edge.kind === "line") return [lineStroke(edge, r)];
      if (edge.kind === "ellipseArc") return lineEdges(flatten([edge], toleranceMm / 2)).map(s => lineStroke(s, r));
      const {center, radius, sweep} = edge, span = Math.abs(sweep), start = (edge.start + Math.min(sweep, 0)) % 360;
      if (span >= 360) return [{outer: [arc(center, radius + r, start, 360)], holes: radius > r ? [[arc(center, radius - r, start, -360)]] : []}];
      if (span === 0) return [disk(circlePoint(center, radius, start), r)];
      return span <= 180 || r < radius * Math.sin(span * D / 2) ? [arcStrip(center, radius, start, span, r)] : [arcStrip(center, radius, start, 180, r), arcStrip(center, radius, start + 180, span - 180, r)];
    });
  }
  /** @type {import("./resolved-geometry").ResolvedBoardGeometry["strokeOutline"]} */
  function strokeOutline(stroke, toleranceMm) {
    if (stroke.centerline.length > MAX_POINTS) throw new RangeError("Stroke point budget exceeded.");
    const pieces = strokePieces(stroke, toleranceMm); if (pieces.length < 2) return pieces;
    if (!globalThis.WafflePolygonOverlay && typeof require === "function") require("../../shared/geometry-graphics/polygon-overlay.js");
    let count = 0;
    const rings = pieces.flatMap(({outer, holes}) => [outer, ...holes]).map(lp => {
      const pts = project(lp, toleranceMm / 4, {closed: true});
      if ((count += pts.length) > MAX_POINTS) throw new RangeError("Stroke point budget exceeded.");
      return pts.slice(0, -1);
    });
    const lpOf = pts => pts.map((a, i) => line(a, pts[(i + 1) % pts.length]));
    return WafflePolygonOverlay.boolean([rings], ([w]) => w !== 0, Math.max(1e6, 8 / toleranceMm), 4 / toleranceMm).map(({outline, holes}) => ({outer: lpOf(outline), holes: holes.map(lpOf)}));
  }
  globalThis.WaffleResolvedLand?.setFlatten?.(flatten);
  return Object.freeze({flatten, project, strokeOutline, strokePieces, arcEdge, arcEndAngle, pathEdges, pathPoints, lineEdges,
    artworkInk, artworkFrame, artworkPolarity, placeEdge, flashFrame, placeArea, edgeBounds, arcRuns,
    roundProjection: Object.freeze(round), roundProjectionSource: () => "(" + createRoundProjection.toString() + ")()", source: () => "(" + createGeometryCurves.toString() + ")()"});
})();
