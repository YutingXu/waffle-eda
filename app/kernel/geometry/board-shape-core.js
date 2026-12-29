"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("./resolved-geometry-curves.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Exact board outline (lines and arcs, with cutouts) and board origin conversion.
globalThis.WaffleBoardShape = (() => {
  const D2R = Math.PI / 180, TOL = 0.005, CHAIN_TOL = WaffleGeometry.tolerance.curveChain, coordinate = [0], freshCache = new WeakMap(), holeCache = new WeakMap();
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0, P = p => [r6(p[0]), r6(p[1])], dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const n360 = a => ((a % 360) + 360) % 360, fin = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e8;
  const pt = p => Array.isArray(p) && p.length === 2 && fin(p[0]) && fin(p[1]);
  const at = (c, r, a) => [c[0] + r * Math.cos(a * D2R), c[1] - r * Math.sin(a * D2R)], angleOf = (c, p) => Math.atan2(c[1] - p[1], p[0] - c[0]) / D2R;
  const sweep = s => { if (s.kind !== "arc") return 0; const d = s.ccw ? n360(s.end - s.start) : -n360(s.start - s.end); return d === 0 ? (s.ccw ? 360 : -360) : d; };
  const line = (a, b) => ({kind: "line", a: P(a), b: P(b)}), arc = (c, r, start, end, ccw) => ({kind: "arc", c: P(c), r: r6(r), start: +(+start).toFixed(9), end: +(+end).toFixed(9), ccw: !!ccw});
  const ends = s => s.kind === "arc" ? [at(s.c, s.r, s.start), at(s.c, s.r, s.end)] : [s.a, s.b];
  const head = s => s.kind === "arc" ? at(s.c, s.r, s.start) : s.a, tail = s => s.kind === "arc" ? at(s.c, s.r, s.end) : s.b;
  const reverse = s => s.kind === "arc" ? {kind: "arc", c: s.c, r: s.r, start: s.end, end: s.start, ccw: !s.ccw} : {kind: "line", a: s.b, b: s.a};
  const segLength = s => s.kind === "arc" ? s.r * Math.abs(sweep(s)) * D2R : dist(s.a, s.b);
  const within = (s, a) => (s.ccw ? n360(a - s.start) : n360(s.start - a)) <= Math.abs(sweep(s)) + 1e-9;
  const arcPoints = (s, tol = TOL) => WaffleGeometryCurves.flatten([WaffleGeometryCurves.arcEdge(s, sweep(s))], tol).map(P);
  const polyContains = (pts, p) => WaffleGeometry.inRing(p, pts), contourLength = c => c.reduce((s, g) => s + segLength(g), 0);
  const flatten = (s, tol = TOL) => ({outline: flattenContour(s.contour, tol), cutouts: (s.cutouts || []).map(c => flattenContour(c, tol))});
  const area = s => Math.abs(signedArea(s.contour)) - (s.cutouts || []).reduce((sum, c) => sum + Math.abs(signedArea(c)), 0);
  const perimeter = (s, withCutouts = false) => withCutouts ? profileContours(s).reduce((sum, c) => sum + contourLength(c), 0) : contourLength(s.contour);
  const bounds = s => { const b = contourBounds(s.contour); return b[0] === Infinity ? null : b; };
  const contains = (s, p) => crossings(s.contour, p) && !(s.cutouts || []).some(c => crossings(c, p));
  const orient = (c, ccw) => (signedArea(c) < 0) === ccw ? c : c.slice().reverse().map(reverse);
  const regionOf = item => item?.regionShape ? fresh({boardShape: item.regionShape, outline: item.points}) : null;
  const cutoutRegion = (s, i) => { const c = s.cutouts?.[i], r = s.cutoutRegions?.[i]; return c && r && r.sig === signature(flattenContour(c)) ? r : null; };
  const screenProfile = (doc, precise) => { const s = fresh(doc); return s && (precise || s.source !== "import" || doc.sourceArcVersion === 1) ? s : null; };
  const inCutout = (doc, p, hs = holes(doc)) => hs.some(h => polyContains(h, p));
  const toUser = (doc, p) => doc?.origin ? [r6(p[0] - doc.origin[0]), r6(doc.origin[1] - p[1])] : p;
  const fromUser = (doc, u) => doc?.origin ? [r6(u[0] + doc.origin[0]), r6(doc.origin[1] - u[1])] : u;
  const validSeg = g => !!g && typeof g === "object" && (g.kind === "line" ? pt(g.a) && pt(g.b)
    : g.kind === "arc" && pt(g.c) && fin(g.r) && g.r > 0 && fin(g.start) && fin(g.end) && typeof g.ccw === "boolean");
  const addPoint = (b, p) => { if (p[0] < b[0]) b[0] = p[0]; if (p[1] < b[1]) b[1] = p[1]; if (p[0] > b[2]) b[2] = p[0]; if (p[1] > b[3]) b[3] = p[1]; };
  const boundsOf = pts => { const b = [Infinity, Infinity, -Infinity, -Infinity]; for (const p of pts) addPoint(b, p); return b; };
  const polyArea = pts => { let s = 0; for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; };
  const placeContour = (contour, place, rotation = 0, mirror = false) => {
    const ang = v => (mirror ? 180 - v : v) - rotation;
    return contour.map(g => g.kind === "line" ? {kind: "line", a: place(g.a), b: place(g.b)} : {...g, c: place(g.c), start: ang(g.start), end: ang(g.end), ccw: mirror ? !g.ccw : g.ccw});
  };
  function* profileCutouts(s) { for (const [i, contour] of (s.cutouts || []).entries()) { const r = cutoutRegion(s, i); yield r?.cutouts ? r : {contour: r?.contour || contour, cutouts: []}; } }
  const profileContours = s => s.cutoutRegions ? [s.contour, ...[...profileCutouts(s)].flatMap(r => [r.contour, ...r.cutouts])] : [s.contour, ...(s.cutouts || [])];
  function splitArc(s, angles) {
    const w = sweep(s), sign = Math.sign(w), aw = Math.abs(w), cuts = [];
    for (const a of angles) { const t = s.ccw ? n360(a - s.start) : n360(s.start - a); if (t > 1e-9 && t < aw - 1e-9) cuts.push(t); }
    cuts.sort((x, y) => x - y); const out = []; let from = 0;
    for (const t of [...cuts, aw]) { out.push({kind: "arc", c: s.c, r: s.r, start: s.start + sign * from, end: s.start + sign * t, ccw: s.ccw}); from = t; }
    return out;
  }
  function cornerCut(a, p, b, size, o = {}) {
    const e1 = [p[0] - a[0], p[1] - a[1]], e2 = [b[0] - p[0], b[1] - p[1]], cross = e1[0] * e2[1] - e1[1] * e2[0];
    const la = Math.hypot(e1[0], e1[1]), lb = Math.hypot(e2[0], e2[1]); if (la < 1e-9 || lb < 1e-9) return null;
    const u = [-e1[0] / la, -e1[1] / la], v = [e2[0] / lb, e2[1] / lb], th = Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1])));
    if (th < 1e-3 || th > Math.PI - 1e-3) return null;
    const chamfer = o.style === "chamfer", lim = o.limit ?? .5 * Math.min(la, lb);
    let t = chamfer ? size : size / Math.tan(th / 2), r = size; if (t > lim) { t = lim; r = chamfer ? t : t * Math.tan(th / 2); }
    const T1 = [p[0] + u[0] * t, p[1] + u[1] * t], T2 = [p[0] + v[0] * t, p[1] + v[1] * t];
    if (chamfer) return {style: "chamfer", T1, T2, t, cross};
    const bl = Math.hypot(u[0] + v[0], u[1] + v[1]), k = r / Math.sin(th / 2), C = [p[0] + (u[0] + v[0]) / bl * k, p[1] + (u[1] + v[1]) / bl * k];
    const start = angleOf(C, T1), end = angleOf(C, T2);
    return {style: "radius", T1, T2, C, r, start, end, ccw: n360(end - start) <= 180, t, cross};
  }
  function flattenContour(contour, tol = TOL) {
    const out = [], push = p => { const l = out.at(-1); if (!l || l[0] !== p[0] || l[1] !== p[1]) out.push(p); };
    for (const s of contour) { if (s.kind === "arc") { const q = arcPoints(s, tol); for (let i = 0; i < q.length - 1; i++) push(q[i]); } else push(P(s.a)); }
    if (out.length > 1 && out[0][0] === out.at(-1)[0] && out[0][1] === out.at(-1)[1]) out.pop();
    return out;
  }
  function signedArea(contour) {
    let s = 0;
    for (const g of contour) {
      if (g.kind === "arc") { const p0 = -g.start * D2R, p1 = p0 - sweep(g) * D2R, [cx, cy] = g.c, r = g.r; s += cx * r * (Math.sin(p1) - Math.sin(p0)) - cy * r * (Math.cos(p1) - Math.cos(p0)) + r * r * (p1 - p0); }
      else s += g.a[0] * g.b[1] - g.b[0] * g.a[1];
    }
    return s / 2;
  }
  function crossingProblem(shape, fresh) {
    const E = [], only = fresh && new Set(fresh), name = ci => ci ? "cutout " + ci : "the outline";
    [shape.contour, ...(shape.cutouts || [])].forEach((c, ci) => {
      const start = E.length;
      for (const g of c) { const q = g.kind === "arc" ? arcPoints(g) : [P(g.a), P(g.b)]; for (let i = 1; i < q.length; i++) if (dist(q[i - 1], q[i]) > 1e-9) E.push({a: q[i - 1], b: q[i], ci, k: E.length - start, g}); }
      for (let i = start; i < E.length; i++) E[i].n = E.length - start;
    });
    E.forEach((e, id) => { e.id = id; e.box = [Math.min(e.a[0], e.b[0]), Math.min(e.a[1], e.b[1]), Math.max(e.a[0], e.b[0]), Math.max(e.a[1], e.b[1])]; });
    const side = (a, b, c) => { const v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); return Math.abs(v) < 1e-12 ? 0 : Math.sign(v); };
    const near = (p, e) => { const dx = e.b[0] - e.a[0], dy = e.b[1] - e.a[1], t = Math.max(0, Math.min(1, ((p[0] - e.a[0]) * dx + (p[1] - e.a[1]) * dy) / (dx * dx + dy * dy))); return dist(p, [e.a[0] + t * dx, e.a[1] + t * dy]) < 1e-7; };
    const meet = (e, f) => side(e.a, e.b, f.a) * side(e.a, e.b, f.b) < 0 && side(f.a, f.b, e.a) * side(f.a, f.b, e.b) < 0 || near(e.a, f) || near(e.b, f) || near(f.a, e) || near(f.b, e);
    for (const e of only ? E.filter(x => only.has(x.g)) : E) for (const f of E) {
      if (f.id <= e.id && (!only || only.has(f.g)) || f.ci === e.ci && (Math.abs(f.k - e.k) === 1 || Math.abs(f.k - e.k) === e.n - 1)) continue;
      if (f.box[0] > e.box[2] + 1e-7 || f.box[2] < e.box[0] - 1e-7 || f.box[1] > e.box[3] + 1e-7 || f.box[3] < e.box[1] - 1e-7 || !meet(e, f)) continue;
      const first = name(Math.min(e.ci, f.ci));
      return first[0].toUpperCase() + first.slice(1) + (f.ci === e.ci ? " would cross or touch itself." : " and " + name(Math.max(e.ci, f.ci)) + " would cross or touch.");
    }
    return null;
  }
  function misplacedCutouts(shape) {
    const cut = shape.cutouts || [], mid = c => { const g = c[0]; return g.kind === "arc" ? at(g.c, g.r, g.start + sweep(g) / 2) : [(g.a[0] + g.b[0]) / 2, (g.a[1] + g.b[1]) / 2]; };
    return cut.map((c, i) => { const p = mid(c); return !crossings(shape.contour, p) || cut.some((o, j) => j !== i && crossings(o, p)) ? i : -1; }).filter(i => i >= 0);
  }
  function contourBounds(contour, b = [Infinity, Infinity, -Infinity, -Infinity]) {
    for (const g of contour) { for (const p of ends(g)) addPoint(b, p); if (g.kind === "arc") for (const a of [0, 90, 180, 270]) if (within(g, a)) addPoint(b, at(g.c, g.r, a)); }
    return b;
  }
  // The height of an arc at a screen angle, exact at the quarter turns, where sin() leaves a rounding error.
  function heightAt(g, a) {
    const q = n360(a) / 90, n = Math.round(q);
    return Math.abs(q - n) > 1e-11 ? g.c[1] - g.r * Math.sin(a * D2R) : g.c[1] - g.r * [0, 1, 0, -1, 0][n];
  }
  // Ray casting toward +X; arcs are split into pieces monotone in Y. Two pieces that meet take the same height there,
  // so a ray at that very height crosses the contour once, not twice or never.
  function crossings(contour, p) {
    const [px, py] = p;
    let odd = false, g = null, y0 = 0, y1 = 0, first = 0;
    function meet(next) {
      const end = Math.abs(next - y1) <= CHAIN_TOL ? next : y1;
      if (y0 > py === end > py) return;
      let x;
      if (g.kind === "arc") {
        const dy = py - g.c[1], dx = Math.sqrt(Math.max(0, g.r * g.r - dy * dy));
        x = g.c[0] + (Math.cos((g.start + sweep(g) / 2) * D2R) >= 0 ? dx : -dx);
      } else x = g.a[0] + (y0 === y1 ? 1 : Math.max(0, Math.min(1, (py - y0) / (y1 - y0)))) * (g.b[0] - g.a[0]);
      if (px < x) odd = !odd;
    }
    for (const s of contour) for (const piece of s.kind === "arc" ? splitArc(s, [90, 270]) : [s]) {
      const arc = piece.kind === "arc", start = arc ? heightAt(piece, piece.start) : piece.a[1];
      if (g) meet(start); else first = start;
      g = piece; y0 = start; y1 = arc ? heightAt(piece, piece.end) : piece.b[1];
    }
    if (g) meet(first);
    return odd;
  }
  function mapCutoutRegions(s, target, map) {
    if (!s.cutoutRegions) return target;
    const extra = {};
    for (const i of Object.keys(s.cutoutRegions)) { const r = cutoutRegion(s, i); if (r && target.cutouts[i]) extra[i] = {version: 1, contour: map(r.contour), cutouts: r.cutouts.map(map), sig: signature(flattenContour(target.cutouts[i]))}; }
    if (Object.keys(extra).length) target.cutoutRegions = extra; else delete target.cutoutRegions;
    return target;
  }
  function translate(s, dx, dy) {
    const m = p => P([p[0] + dx, p[1] + dy]), move = c => c.map(g => g.kind === "arc" ? {...g, c: m(g.c)} : {kind: "line", a: m(g.a), b: m(g.b)});
    return mapCutoutRegions(s, {...s, contour: move(s.contour), cutouts: (s.cutouts || []).map(move)}, move);
  }
  function validate(s) {
    const bad = m => { throw Error("Invalid board shape: " + m + "."); };
    if (!s || typeof s !== "object" || s.version !== 1) bad("version");
    if (!Array.isArray(s.contour) || !s.contour.length || s.contour.length > 1e6 || !s.contour.every(validSeg)) bad("contour");
    if (s.cutouts != null && (!Array.isArray(s.cutouts) || !s.cutouts.every(c => Array.isArray(c) && c.length && c.every(validSeg)))) bad("cutouts");
    if (s.cutoutRegions != null) {
      if (typeof s.cutoutRegions !== "object" || Array.isArray(s.cutoutRegions)) bad("cutout regions");
      for (const [k, r] of Object.entries(s.cutoutRegions)) { if (!/^(0|[1-9]\d*)$/.test(k) || !s.cutouts?.[+k] || !r || r.cutoutRegions != null) bad("cutout region index"); validate(r); }
    }
    if (s.source != null && typeof s.source !== "string") bad("source");
    if (s.sig != null && typeof s.sig !== "string") bad("signature");
    return s;
  }
  function signature(points) {
    let h = WaffleGeometry.fnv1a([]);
    for (const p of points || []) for (let i = 0; i < p.length; i++) { coordinate[0] = Math.round(p[i] * 1e4) | 0; h = WaffleGeometry.fnv1a(coordinate, h); }
    return (points?.length || 0) + ":" + h.toString(16);
  }
  function fresh(doc) {
    const s = doc?.boardShape; if (!s || !Array.isArray(doc.outline) || doc.outline.length < 3) return null;
    const sig = signature(doc.outline), hit = freshCache.get(s); if (hit && hit.sig === sig) return hit.ok ? s : null;
    let ok = true;
    try { validate(s); } catch { ok = false; } // silent: probe: invalid boardShape falls back to outline polygon
    if (ok) {
      if (s.sig != null) ok = s.sig === sig;
      else { const slack = TOL * 1.05 + 1e-6, b = contourBounds(s.contour), q = boundsOf(doc.outline); ok = b.every((v, i) => Math.abs(v - q[i]) <= slack) && Math.abs(Math.abs(polyArea(doc.outline)) - Math.abs(signedArea(s.contour))) <= contourLength(s.contour) * slack; }
    }
    freshCache.set(s, {sig, ok}); return ok ? s : null;
  }
  function outlineProblem(before, next) {
    if (!next.contour?.length || !(Math.abs(signedArea(next.contour)) >= 1e-9)) return "The board outline encloses no area.";
    const cross = crossingProblem(next, next.contour); if (cross) return cross;
    const pre = new Set(misplacedCutouts(before));
    return misplacedCutouts(next).some(i => !pre.has(i)) ? "A cutout would end up outside the board or inside another cutout." : null;
  }
  function setOutline(doc, points) {
    const s = fresh(doc), outline = points.map(p => [...p]); if (s && signature(outline) === signature(doc.outline)) return;
    if (!s?.cutouts?.length || !outline.length) { doc.outline = outline; delete doc.boardShape; return; }
    const contour = outline.map((p, i) => line(p, outline[(i + 1) % outline.length])).filter(g => segLength(g) > 1e-9);
    const next = {...s, contour}, problem = outlineProblem(s, next); if (problem) throw Error(problem);
    doc.outline = flattenContour(contour); doc.boardShape = {...next, sig: signature(doc.outline)};
  }
  function holes(doc) { const s = fresh(doc); if (!s?.cutouts?.length) return []; let h = holeCache.get(s); if (!h) holeCache.set(s, h = s.cutouts.map(c => flattenContour(c))); return h; }
  function clipOutsideCutouts(doc, a, b, hs = holes(doc)) {
    if (!hs.length) return [[a, b]];
    const ts = [0, 1], dx = b[0] - a[0], dy = b[1] - a[1], out = [], atT = t => [a[0] + dx * t, a[1] + dy * t];
    for (const h of hs) for (let i = 0; i < h.length; i++) {
      const p = h[i], q = h[(i + 1) % h.length], ex = q[0] - p[0], ey = q[1] - p[1], den = dx * ey - dy * ex; if (Math.abs(den) < 1e-12) continue;
      const t = ((p[0] - a[0]) * ey - (p[1] - a[1]) * ex) / den, u = ((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / den; if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t);
    }
    ts.sort((x, y) => x - y);
    for (let k = 1; k < ts.length; k++) {
      if (ts[k] - ts[k - 1] < 1e-9 || hs.some(h => polyContains(h, atT((ts[k] + ts[k - 1]) / 2)))) continue;
      const last = out.at(-1), s = atT(ts[k - 1]), e = atT(ts[k]); if (last && dist(last[1], s) < 1e-9) last[1] = e; else out.push([s, e]);
    }
    return out;
  }
  function clipPolyline(doc, pts, hs = holes(doc)) {
    const runs = [];
    for (let k = 1; k < pts.length; k++) for (const [s, e] of clipOutsideCutouts(doc, pts[k - 1], pts[k], hs)) { const run = runs.at(-1); if (run && dist(run.at(-1), s) < 1e-9) run.push(e); else runs.push([s, e]); }
    return runs;
  }
  function traceContour(ctx, contour, closed = false) {
    if (!contour.length) return;
    ctx.moveTo(...head(contour[0]));
    for (const g of contour) { if (g.kind === "arc") ctx.arc(g.c[0], g.c[1], g.r, -g.start * D2R, -(g.start + sweep(g)) * D2R, g.ccw); else ctx.lineTo(...g.b); }
    if (closed) ctx.closePath();
  }
  WaffleKernelHost.when("model", W => {
    W.provideRegionShape?.({regionOf, translate, mapCutoutRegions, signature});
    W.registerValidator?.("boardShape", {document(d, {invalid}) { if (d.boardShape != null) try { validate(d.boardShape); } catch { throw invalid(); } }});
  }, "validator:boardShape");
  return {TOL, CHAIN_TOL, roundPoint: P, roundScalar: r6, validSegment: validSeg, validPoint: pt, boundsOf, mapCutoutRegions,
    line, arc, ends, head, tail, reverse, sweep, segLength, arcPoints, splitArc, within, angleOf, pointAt: at, cornerCut,
    flatten, flattenContour, signedArea, polyArea, contourLength, crossingProblem, misplacedCutouts, outlineProblem, contourBounds, area, perimeter, bounds, contains, crossings, polyContains,
    orient, translate, validate, signature, fresh, setOutline, placeContour, regionOf, cutoutRegion, profileCutouts, profileContours, screenProfile, holes, inCutout, clipOutsideCutouts, clipPolyline,
    toUser, fromUser, traceContour};
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleBoardShape;
