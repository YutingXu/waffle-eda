"use strict";
// Board shape: an exact board outline made of lines and arcs, with cutouts.
//
// doc.outline stays the flattened outer polygon so every existing consumer
// keeps working. doc.boardShape (optional) carries the exact geometry:
//   {version:1, contour:[seg...], cutouts:[[seg...]...], source, sig}
//   seg = {kind:"line", a:[x,y], b:[x,y]}
//       | {kind:"arc", c:[x,y], r, start, end, ccw}
// Coordinates are model millimetres (Y down). Arc angles are degrees measured
// counter-clockwise as seen on screen (Altium's convention), so a point on an
// arc is [cx + r cos a, cy - r sin a]; ccw means the angle increases from start
// to end. start === end is a full circle. `sig` fingerprints the doc.outline
// the shape was flattened to; when another tool rewrites doc.outline the
// stored shape is stale and the renderer falls back to the polygon.
// Shape construction and editing extend this API on demand (board-shape.js).
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("./resolved-geometry-curves.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
globalThis.WaffleBoardShape = (() => {
  const D2R = Math.PI / 180, TOL = 0.005, CHAIN_TOL = WaffleGeometry.tolerance.curveChain;
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const P = p => [r6(p[0]), r6(p[1])];
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const n360 = a => ((a % 360) + 360) % 360;
  const fin = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e8;
  const pt = p => Array.isArray(p) && p.length === 2 && fin(p[0]) && fin(p[1]);

  // ---------------------------------------------------------------------------
  // Segments
  const at = (c, r, a) => [c[0] + r * Math.cos(a * D2R), c[1] - r * Math.sin(a * D2R)];
  const angleOf = (c, p) => Math.atan2(c[1] - p[1], p[0] - c[0]) / D2R;
  function sweep(s) {
    if (s.kind !== "arc") return 0;
    const d = s.ccw ? n360(s.end - s.start) : -n360(s.start - s.end);
    return d === 0 ? (s.ccw ? 360 : -360) : d;
  }
  const line = (a, b) => ({kind: "line", a: P(a), b: P(b)});
  const arc = (c, r, start, end, ccw) => ({kind: "arc", c: P(c), r: r6(r), start: +(+start).toFixed(9), end: +(+end).toFixed(9), ccw: !!ccw});
  function ends(s) { return s.kind === "arc" ? [at(s.c, s.r, s.start), at(s.c, s.r, s.end)] : [s.a, s.b]; }
  const head = s => s.kind === "arc" ? at(s.c, s.r, s.start) : s.a;
  const tail = s => s.kind === "arc" ? at(s.c, s.r, s.end) : s.b;
  const reverse = s => s.kind === "arc" ? {kind: "arc", c: s.c, r: s.r, start: s.end, end: s.start, ccw: !s.ccw} : {kind: "line", a: s.b, b: s.a};
  const segLength = s => s.kind === "arc" ? s.r * Math.abs(sweep(s)) * D2R : dist(s.a, s.b);
  // Is a screen angle inside the arc's sweep (inclusive)?
  function within(s, a) {
    const w = Math.abs(sweep(s));
    return (s.ccw ? n360(a - s.start) : n360(s.start - a)) <= w + 1e-9;
  }
  // Split an arc at the given screen angles that lie strictly inside it.
  function splitArc(s, angles) {
    const w = sweep(s), sign = Math.sign(w), cuts = [];
    for (const a of angles) {
      const t = s.ccw ? n360(a - s.start) : n360(s.start - a);
      if (t > 1e-9 && t < Math.abs(w) - 1e-9) cuts.push(t);
    }
    cuts.sort((x, y) => x - y);
    const out = []; let from = 0;
    for (const t of [...cuts, Math.abs(w)]) { out.push({kind: "arc", c: s.c, r: s.r, start: s.start + sign * from, end: s.start + sign * t, ccw: s.ccw}); from = t; }
    return out;
  }
  function arcPoints(s, tol = TOL) {
    return WaffleGeometryCurves.flatten([WaffleGeometryCurves.arcEdge(s, sweep(s))], tol).map(P);
  }

  // ---------------------------------------------------------------------------
  // One line–line corner at p (edge a→p, then p→b) cut by a fillet of radius
  // `size` or (o.style "chamfer") a chamfer set back `size` along each edge. The
  // set-back t is clamped to o.limit (default: half the shorter edge), which
  // shrinks the radius. T1 and T2 are where the cut leaves and rejoins the edges;
  // cross is the turn's sign, so a concave corner's arc runs the other way.
  // Values are unrounded. null for a degenerate, straight or folded corner.
  function cornerCut(a, p, b, size, o = {}) {
    const e1 = [p[0] - a[0], p[1] - a[1]], e2 = [b[0] - p[0], b[1] - p[1]], cross = e1[0] * e2[1] - e1[1] * e2[0];
    const la = Math.hypot(e1[0], e1[1]), lb = Math.hypot(e2[0], e2[1]);
    if (la < 1e-9 || lb < 1e-9) return null;
    const u = [-e1[0] / la, -e1[1] / la], v = [e2[0] / lb, e2[1] / lb], th = Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1])));
    if (th < 1e-3 || th > Math.PI - 1e-3) return null;
    const chamfer = o.style === "chamfer", lim = o.limit ?? .5 * Math.min(la, lb);
    let t = chamfer ? size : size / Math.tan(th / 2), r = size;
    if (t > lim) { t = lim; r = chamfer ? t : t * Math.tan(th / 2); }
    const T1 = [p[0] + u[0] * t, p[1] + u[1] * t], T2 = [p[0] + v[0] * t, p[1] + v[1] * t];
    if (chamfer) return {style: "chamfer", T1, T2, t, cross};
    const bl = Math.hypot(u[0] + v[0], u[1] + v[1]), k = r / Math.sin(th / 2), C = [p[0] + (u[0] + v[0]) / bl * k, p[1] + (u[1] + v[1]) / bl * k];
    const ang = q => Math.atan2(C[1] - q[1], q[0] - C[0]) * 180 / Math.PI, start = ang(T1), end = ang(T2);
    return {style: "radius", T1, T2, C, r, start, end, ccw: n360(end - start) <= 180, t, cross};
  }

  // ---------------------------------------------------------------------------
  // Contours
  function flattenContour(contour, tol = TOL) {
    const out = [];
    const push = p => { const l = out[out.length - 1]; if (!l || l[0] !== p[0] || l[1] !== p[1]) out.push(p); };
    for (const s of contour) {
      if (s.kind === "arc") { const q = arcPoints(s, tol); for (let i = 0; i < q.length - 1; i++) push(q[i]); }
      else push(P(s.a));
    }
    if (out.length > 1 && out[0][0] === out.at(-1)[0] && out[0][1] === out.at(-1)[1]) out.pop();
    return out;
  }
  function flatten(shape, tol = TOL) {
    return {outline: flattenContour(shape.contour, tol), cutouts: (shape.cutouts || []).map(c => flattenContour(c, tol))};
  }
  // Signed area in model axes (Green's theorem, exact for arcs). Positive is
  // clockwise on screen because the model is Y down.
  function signedArea(contour) {
    let s = 0;
    for (const g of contour) {
      if (g.kind === "arc") {
        const p0 = -g.start * D2R, p1 = p0 - sweep(g) * D2R, [cx, cy] = g.c, r = g.r;
        s += cx * r * (Math.sin(p1) - Math.sin(p0)) - cy * r * (Math.cos(p1) - Math.cos(p0)) + r * r * (p1 - p0);
      } else s += g.a[0] * g.b[1] - g.b[0] * g.a[1];
    }
    return s / 2;
  }
  function polyArea(points) {
    let s = 0;
    for (let i = 0; i < points.length; i++) { const a = points[i], b = points[(i + 1) % points.length]; s += a[0] * b[1] - b[0] * a[1]; }
    return s / 2;
  }
  const contourLength = c => c.reduce((s, g) => s + segLength(g), 0);
  // A simple shape: no contour crosses or touches itself or another. Every pair of
  // segments is tested, or with `fresh` (segments just added) only pairs with one
  // of them, so a problem the shape already had is not blamed on them. Contours are
  // flattened (TOL). The reason, or null.
  function crossingProblem(shape, fresh) {
    const E = [], only = fresh && new Set(fresh), name = ci => ci ? "cutout " + ci : "the outline";
    [shape.contour, ...(shape.cutouts || [])].forEach((c, ci) => {
      const start = E.length;
      for (const g of c) {
        const q = g.kind === "arc" ? arcPoints(g) : [P(g.a), P(g.b)];
        for (let i = 1; i < q.length; i++) if (dist(q[i - 1], q[i]) > 1e-9) E.push({a: q[i - 1], b: q[i], ci, k: E.length - start, g});
      }
      for (let i = start; i < E.length; i++) E[i].n = E.length - start;
    });
    E.forEach((e, id) => { e.id = id; e.box = [Math.min(e.a[0], e.b[0]), Math.min(e.a[1], e.b[1]), Math.max(e.a[0], e.b[0]), Math.max(e.a[1], e.b[1])]; });
    const side = (a, b, c) => { const v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); return Math.abs(v) < 1e-12 ? 0 : Math.sign(v); };
    const near = (p, e) => { const dx = e.b[0] - e.a[0], dy = e.b[1] - e.a[1], t = Math.max(0, Math.min(1, ((p[0] - e.a[0]) * dx + (p[1] - e.a[1]) * dy) / (dx * dx + dy * dy))); return dist(p, [e.a[0] + t * dx, e.a[1] + t * dy]) < 1e-7; };
    const meet = (e, f) => side(e.a, e.b, f.a) * side(e.a, e.b, f.b) < 0 && side(f.a, f.b, e.a) * side(f.a, f.b, e.b) < 0 || near(e.a, f) || near(e.b, f) || near(f.a, e) || near(f.b, e);
    const list = only ? E.filter(e => only.has(e.g)) : E;
    for (const e of list) for (const f of E) {
      if (f.id <= e.id && (!only || only.has(f.g))) continue;
      if (f.ci === e.ci && (Math.abs(f.k - e.k) === 1 || Math.abs(f.k - e.k) === e.n - 1)) continue;
      if (f.box[0] > e.box[2] + 1e-7 || f.box[2] < e.box[0] - 1e-7 || f.box[1] > e.box[3] + 1e-7 || f.box[3] < e.box[1] - 1e-7 || !meet(e, f)) continue;
      const first = name(Math.min(e.ci, f.ci));
      return first[0].toUpperCase() + first.slice(1) + (f.ci === e.ci ? " would cross or touch itself." : " and " + name(Math.max(e.ci, f.ci)) + " would cross or touch.");
    }
    return null;
  }
  // Cutouts (0-based) that are not inside the outline or lie inside another cutout.
  function misplacedCutouts(shape) {
    const cut = shape.cutouts || [], mid = c => { const g = c[0]; return g.kind === "arc" ? at(g.c, g.r, g.start + sweep(g) / 2) : [(g.a[0] + g.b[0]) / 2, (g.a[1] + g.b[1]) / 2]; };
    return cut.map((c, i) => { const p = mid(c); return !crossings(shape.contour, p) || cut.some((o, j) => j !== i && crossings(o, p)) ? i : -1; }).filter(i => i >= 0);
  }
  function contourBounds(contour, b = [Infinity, Infinity, -Infinity, -Infinity]) {
    const add = p => { if (p[0] < b[0]) b[0] = p[0]; if (p[1] < b[1]) b[1] = p[1]; if (p[0] > b[2]) b[2] = p[0]; if (p[1] > b[3]) b[3] = p[1]; };
    for (const g of contour) {
      for (const p of ends(g)) add(p);
      if (g.kind === "arc") for (const a of [0, 90, 180, 270]) if (within(g, a)) add(at(g.c, g.r, a));
    }
    return b;
  }
  // Ray casting toward +X; arcs are split into pieces monotone in Y.
  function crossings(contour, p) {
    let odd = false;
    const [px, py] = p, {crosses} = WaffleGeometry;
    for (const g of contour) {
      if (g.kind !== "arc") {
        if (crosses(px, py, g.a[0], g.a[1], g.b[0], g.b[1])) odd = !odd;
        continue;
      }
      for (const q of splitArc(g, [90, 270])) {
        const a = at(q.c, q.r, q.start), b = at(q.c, q.r, q.end);
        if ((a[1] > py) === (b[1] > py)) continue;
        const dy = py - q.c[1], dx = Math.sqrt(Math.max(0, q.r * q.r - dy * dy));
        const mid = q.start + sweep(q) / 2, x = q.c[0] + (Math.cos(mid * D2R) >= 0 ? dx : -dx);
        if (px < x) odd = !odd;
      }
    }
    return odd;
  }
  const polyContains = (points, p) => WaffleGeometry.inRing(p, points);
  const area = shape => Math.abs(signedArea(shape.contour)) - (shape.cutouts || []).reduce((s, c) => s + Math.abs(signedArea(c)), 0);
  const perimeter = (shape, withCutouts = false) => withCutouts
    ? profileContours(shape).reduce((sum, contour) => sum + contourLength(contour), 0) : contourLength(shape.contour);
  function bounds(shape) { const b = contourBounds(shape.contour); return b[0] === Infinity ? null : b; }
  const contains = (shape, p) => crossings(shape.contour, p) && !(shape.cutouts || []).some(c => crossings(c, p));
  // Outer contour counter-clockwise on screen, cutouts clockwise.
  function orient(contour, ccw) {
    const isCcw = signedArea(contour) < 0;
    return isCcw === ccw ? contour : contour.slice().reverse().map(reverse);
  }
  // Region contours move with a footprint. In Y-up arc angles a clockwise screen
  // rotation subtracts its angle; mirroring the local X also reverses winding.
  function placeContour(contour, place, rotation = 0, mirror = false) {
    const angle = v => (mirror ? 180 - v : v) - rotation;
    return contour.map(g => g.kind === "line" ? {kind:"line", a:place(g.a), b:place(g.b)}
      : {...g, c:place(g.c), start:angle(g.start), end:angle(g.end), ccw:mirror ? !g.ccw : g.ccw});
  }
  function regionOf(item) {
    return item?.regionShape ? fresh({boardShape:item.regionShape, outline:item.points}) : null;
  }
  // The cut-in representing a nested void is useful for containment, while machining
  // and interchange need its separate closed paths. Editing a contour retires its copy.
  function cutoutRegion(shape, index) {
    const c = shape.cutouts?.[index], r = shape.cutoutRegions?.[index];
    return c && r && r.sig === signature(flattenContour(c)) ? r : null;
  }
  // Physical voids with their material islands, in the stored cutout order.
  function* profileCutouts(shape) {
    for (const [index, contour] of (shape.cutouts || []).entries()) {
      const region = cutoutRegion(shape, index);
      yield region?.cutouts ? region : {contour: region?.contour || contour, cutouts: []};
    }
  }
  function profileContours(shape) {
    if (!shape.cutoutRegions) return [shape.contour, ...(shape.cutouts || [])];
    const contours = [shape.contour];
    for (const r of profileCutouts(shape)) contours.push(r.contour, ...r.cutouts);
    return contours;
  }
  // Preserve the saved polygon on older generic imports unless exact output is requested.
  function screenProfile(doc, precise) {
    const shape = fresh(doc);
    return shape && (precise || shape.source !== "import" || doc.sourceArcVersion === 1) ? shape : null;
  }
  function mapCutoutRegions(shape, target, map) {
    if (!shape.cutoutRegions) return target;
    const extra = {};
    for (const index of Object.keys(shape.cutoutRegions)) {
      const r = cutoutRegion(shape,index);
      if (r && target.cutouts[index]) extra[index] = {version:1,contour:map(r.contour),cutouts:r.cutouts.map(map),sig:signature(flattenContour(target.cutouts[index]))};
    }
    if (Object.keys(extra).length) target.cutoutRegions = extra;
    else delete target.cutoutRegions;
    return target;
  }
  function translate(shape, dx, dy) {
    const m = p => P([p[0] + dx, p[1] + dy]);
    const move = c => c.map(g => g.kind === "arc" ? {...g, c: m(g.c)} : {kind: "line", a: m(g.a), b: m(g.b)});
    return mapCutoutRegions(shape,{...shape,contour:move(shape.contour),cutouts:(shape.cutouts||[]).map(move)},move);
  }

  // ---------------------------------------------------------------------------
  // Validation, signature and doc integration
  function validSeg(g) {
    if (!g || typeof g !== "object") return false;
    if (g.kind === "line") return pt(g.a) && pt(g.b);
    return g.kind === "arc" && pt(g.c) && fin(g.r) && g.r > 0 && fin(g.start) && fin(g.end) && typeof g.ccw === "boolean";
  }
  function validate(shape) {
    const bad = m => { throw Error("Invalid board shape: " + m + "."); };
    if (!shape || typeof shape !== "object" || shape.version !== 1) bad("version");
    if (!Array.isArray(shape.contour) || !shape.contour.length || shape.contour.length > 1e6 || !shape.contour.every(validSeg)) bad("contour");
    if (shape.cutouts != null && (!Array.isArray(shape.cutouts) || !shape.cutouts.every(c => Array.isArray(c) && c.length && c.every(validSeg)))) bad("cutouts");
    if (shape.cutoutRegions != null) {
      if (typeof shape.cutoutRegions !== "object" || Array.isArray(shape.cutoutRegions)) bad("cutout regions");
      for (const [k,r] of Object.entries(shape.cutoutRegions)) {
        if (!/^(0|[1-9]\d*)$/.test(k) || !shape.cutouts?.[+k] || !r || r.cutoutRegions != null) bad("cutout region index");
        validate(r);
      }
    }
    if (shape.source != null && typeof shape.source !== "string") bad("source");
    if (shape.sig != null && typeof shape.sig !== "string") bad("signature");
    return shape;
  }
  // The number of points and a hash of them at 0.1 µm. Read at each fresh(), so it makes no list.
  const coordinate = [0];
  function signature(points) {
    let h = WaffleGeometry.fnv1a([]);
    for (const p of points || []) for (let i = 0; i < p.length; i++) {
      coordinate[0] = Math.round(p[i] * 1e4) | 0;
      h = WaffleGeometry.fnv1a(coordinate, h);
    }
    return (points?.length || 0) + ":" + h.toString(16);
  }
  // A stored shape is current when doc.outline is its flattening. Shapes
  // stored by apply() carry the outline's signature. Importers that cannot
  // load this module (the import worker) store the shape without one; it is
  // then checked geometrically: area and extents within the chord tolerance.
  // The answer is kept by what the outline holds, not by its list: Undo writes the earlier points into the same one.
  // (A shape that changes is a new object, from an edit, Undo or a folder's file: what is kept by the shape stands.)
  const freshCache = new WeakMap();
  function fresh(doc) {
    const s = doc?.boardShape;
    if (!s || !Array.isArray(doc.outline) || doc.outline.length < 3) return null;
    let sig = null, ok = false;
    try {
      sig = signature(doc.outline);
      const hit = freshCache.get(s);
      if (hit && hit.sig === sig) return hit.ok ? s : null;
      validate(s);
      if (s.sig != null) ok = s.sig === sig;
      else {
        const slack = TOL * 1.05 + 1e-6, b = contourBounds(s.contour), q = boundsOf(doc.outline);
        ok = b.every((v, i) => Math.abs(v - q[i]) <= slack) && Math.abs(Math.abs(polyArea(doc.outline)) - Math.abs(signedArea(s.contour))) <= contourLength(s.contour) * slack;
      }
    } catch { ok = false; }
    freshCache.set(s, {sig, ok});
    return ok ? s : null;
  }
  // Why the outline of `next` cannot replace that of `before`, or null. A cutout misplaced before is not blamed on it.
  function outlineProblem(before, next) {
    if (!next.contour?.length || !(Math.abs(signedArea(next.contour)) >= 1e-9)) return "The board outline encloses no area.";
    const cross = crossingProblem(next, next.contour);
    if (cross) return cross;
    const pre = new Set(misplacedCutouts(before));
    return misplacedCutouts(next).some(i => !pre.has(i)) ? "A cutout would end up outside the board or inside another cutout." : null;
  }
  // An outline given as points alone (a script, typed coordinates). The board keeps its cutouts, and throws, unchanged,
  // when they do not fit it. The same points keep the exact shape; no points leave no board to cut.
  function setOutline(doc, points) {
    const s = fresh(doc), outline = points.map(p => [...p]);
    if (s && signature(outline) === signature(doc.outline)) return;
    if (!s?.cutouts?.length || !outline.length) { doc.outline = outline; delete doc.boardShape; return; }
    const contour = outline.map((p, i) => line(p, outline[(i + 1) % outline.length])).filter(g => segLength(g) > 1e-9);
    const next = {...s, contour}, problem = outlineProblem(s, next);
    if (problem) throw Error(problem);
    doc.outline = flattenContour(contour);
    doc.boardShape = {...next, sig: signature(doc.outline)};
  }
  const holeCache = new WeakMap();
  // Flattened cutouts for canvas, DRC and pours ([] when none or stale).
  function holes(doc) {
    const s = fresh(doc);
    if (!s || !s.cutouts?.length) return [];
    let h = holeCache.get(s);
    if (!h) { h = s.cutouts.map(c => flattenContour(c)); holeCache.set(s, h); }
    return h;
  }
  // Board cutouts as obstacles: a point inside one, and the pieces of a segment outside all of them.
  // hs: the board's holes(), read once by a caller that asks for many objects.
  function inCutout(doc, p, hs = holes(doc)) { return hs.some(h => polyContains(h, p)); }
  function clipOutsideCutouts(doc, a, b, hs = holes(doc)) {
    if (!hs.length) return [[a, b]];
    const ts = [0, 1], dx = b[0] - a[0], dy = b[1] - a[1], out = [];
    for (const h of hs) for (let i = 0; i < h.length; i++) {
      const p = h[i], q = h[(i + 1) % h.length], ex = q[0] - p[0], ey = q[1] - p[1], den = dx * ey - dy * ex;
      if (Math.abs(den) < 1e-12) continue;
      const t = ((p[0] - a[0]) * ey - (p[1] - a[1]) * ex) / den, u = ((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / den;
      if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t);
    }
    ts.sort((x, y) => x - y);
    const at = t => [a[0] + dx * t, a[1] + dy * t];
    for (let k = 1; k < ts.length; k++) {
      if (ts[k] - ts[k - 1] < 1e-9 || hs.some(h => polyContains(h, at((ts[k] + ts[k - 1]) / 2)))) continue;
      const last = out[out.length - 1], s = at(ts[k - 1]), e = at(ts[k]);
      if (last && dist(last[1], s) < 1e-9) last[1] = e; else out.push([s, e]);
    }
    return out;
  }
  // A polyline's runs outside every cutout (one run, unchanged, when it crosses none).
  function clipPolyline(doc, line, hs = holes(doc)) {
    const runs = [];
    for (let k = 1; k < line.length; k++) for (const [s, e] of clipOutsideCutouts(doc, line[k - 1], line[k], hs)) {
      const run = runs[runs.length - 1];
      if (run && dist(run[run.length - 1], s) < 1e-9) run.push(e); else runs.push([s, e]);
    }
    return runs;
  }
  function boundsOf(points) {
    let b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const p of points) { if (p[0] < b[0]) b[0] = p[0]; if (p[1] < b[1]) b[1] = p[1]; if (p[0] > b[2]) b[2] = p[0]; if (p[1] > b[3]) b[3] = p[1]; }
    return b;
  }

  // ---------------------------------------------------------------------------
  // Board origin (Altium Edit > Origin > Set). doc.origin = [x, y] in model mm.
  // Displayed coordinates are relative to it with Y up, matching Altium and
  // the fabrication outputs; without an origin, display is unchanged.
  const toUser = (doc, p) => doc?.origin ? [r6(p[0] - doc.origin[0]), r6(doc.origin[1] - p[1])] : p;
  const fromUser = (doc, u) => doc?.origin ? [r6(u[0] + doc.origin[0]), r6(doc.origin[1] - u[1])] : u;

  // ---------------------------------------------------------------------------
  // Append one connected contour in Canvas's Y-down coordinate system.
  function traceContour(ctx, contour, closed = false) {
    if (!contour.length) return;
    ctx.moveTo(...head(contour[0]));
    for (const g of contour) {
      if (g.kind === "arc") ctx.arc(g.c[0], g.c[1], g.r, -g.start * D2R, -(g.start + sweep(g)) * D2R, g.ccw);
      else ctx.lineTo(...g.b);
    }
    if (closed) ctx.closePath();
  }

  // ---------------------------------------------------------------------------
  // User interface: board-shape-ui.js (WaffleBoardShapeUI) loads on first use through lazy.js.
  const UI = () => globalThis.WaffleLazy?.pending?.("WaffleBoardShapeUI") ? null : globalThis.WaffleBoardShapeUI;
  function open(ctx, opts = {}) {
    const ui = UI();
    if (ui) return ui.open(ctx, opts);
    if (!globalThis.WaffleLazy) throw Error("The board shape dialog is unavailable in this build.");
    return WaffleLazy.need("WaffleBoardShapeUI").then(U => U.open(ctx, opts), e => { ctx.info?.(e.message); });
  }
  // The inspector section: drawn once the interface has loaded, unless the panel was rebuilt.
  function properties(host, ctx, opt = {}) {
    const ui = UI();
    if (ui) return ui.properties(host, ctx, opt);
    host.replaceChildren();
    globalThis.WaffleLazy?.need("WaffleBoardShapeUI").then(U => { if (host.isConnected !== false) U.properties(host, ctx, opt); }, e => { ctx.info?.(e.message); });
  }

  const registerWithModel = W => {
    W.provideRegionShape?.({regionOf, translate, mapCutoutRegions, signature});
    W.registerValidator?.("boardShape", {
      document(d, {invalid}) {
        if (d.boardShape != null) {
          try { validate(d.boardShape); } catch { throw invalid(); }
        }
      }
    });
  };
  if (globalThis.Waffle) registerWithModel(globalThis.Waffle);
  else (globalThis[Symbol.for("waffle.modelHooks")] ??= []).push(registerWithModel);

  return {
    TOL, CHAIN_TOL, roundPoint:P, roundScalar:r6, validSegment:validSeg, validPoint:pt, boundsOf, mapCutoutRegions,
    line, arc, ends, head, tail, reverse, sweep, segLength, arcPoints, splitArc, within, angleOf, pointAt:at, cornerCut,
    flatten, flattenContour, signedArea, polyArea, contourLength, crossingProblem, misplacedCutouts, outlineProblem, contourBounds, area, perimeter, bounds, contains, crossings, polyContains,
    orient, translate, validate, signature, fresh, setOutline, placeContour, regionOf, cutoutRegion, profileCutouts, profileContours, screenProfile, holes, inCutout, clipOutsideCutouts, clipPolyline,
    toUser, fromUser, traceContour, open, properties
  };
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleBoardShape;
