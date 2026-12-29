"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");

if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");

// Flex and rigid-flex boards: board regions, bend lines, stiffeners, the Board
// Planning view, the rigid-flex design rule checks and fabrication layers. The
// stack model (substacks, coverlay, stiffener and adhesive layers) lives in
// stackup.js; everything drawn on the board is stored with it:
//   doc.stackup.regions    = [{id, name, stack, points:[[x,y]...]}]
//   doc.stackup.bends      = [{id, name, a:[x,y], b:[x,y], angle, radius, width, dynamic, order}]
//   doc.stackup.stiffeners = [{id, name, side:"Top"|"Bottom", material, thickness, points}]
// `stack` is a substack id ("main" is the master stack). A board without
// stored regions is one region, the board outline, on the master stack; an
// all-flex board is that one region with doc.stackup.main.flex set. Stored
// regions follow the outline: their shared edges are the split lines, and
// regions() cuts the present outline along them.
// Bend angle is in degrees: positive folds the side of the line away from the
// fixed (largest rigid) region toward the top side, negative toward the bottom
// (flex-fold.js). radius is the inside radius, from the board surface to the
// bend centre. width is the bend zone across the line (0 = the arc length of
// the neutral axis, half the thickness further out). order (optional, 1..99)
// is the fold sequence: lower orders fold first; bends without one fold with
// the first group.
// A stiffener is either a Stiffener layer of a substack, which covers its
// whole region, or a shape of its own in stackup.stiffeners.
globalThis.WaffleRigidFlex = (() => {
  const EPS = 1e-9, DEG = Math.PI / 180;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]), mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const S = () => globalThis.WaffleStackup;
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);

  // ---------------------------------------------------------------- geometry
  function area(poly) {let s = 0; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) s += poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1]; return s / 2;}
  function box(poly) {
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (const p of poly) {if (p[0] < a) a = p[0]; if (p[0] > c) c = p[0]; if (p[1] < b) b = p[1]; if (p[1] > d) d = p[1];}
    return [a, b, c, d];
  }
  // The edges of poly, each (j, i) from vertex j to the next one i, whose box meets b, in order. A long outline
  // asked again and again finds them in a WaffleGeometry.boxGrid, kept only for the call of indexed(): outlines are edited in place.
  let grids = null;
  function indexed(run) {
    const outer = grids;
    grids ||= new Map();
    try {return run();} finally {grids = outer;}
  }
  function gridOf(poly) {
    if (!grids || poly.length < 48) return null;
    let g = grids.get(poly);
    if (!g) grids.set(poly, g = {asked:0, box:null, grid:null});
    if (!g.grid && ++g.asked > 8) {
      const n = poly.length, b = g.box = box(poly);
      let reach = 0;
      for (let i = 0, j = n - 1; i < n; j = i++) reach += Math.max(Math.abs(poly[i][0] - poly[j][0]), Math.abs(poly[i][1] - poly[j][1]));
      g.grid = globalThis.WaffleGeometry.boxGrid(Math.max(b[2] - b[0], b[3] - b[1], reach / Math.sqrt(n)) / Math.sqrt(n));
      for (let i = 0, j = n - 1; i < n; j = i++) g.grid.insert(i, Math.min(poly[i][0], poly[j][0]), Math.min(poly[i][1], poly[j][1]), Math.max(poly[i][0], poly[j][0]), Math.max(poly[i][1], poly[j][1]));
    }
    return g.grid && g;
  }
  function near(poly, b, m, visit) {
    const x0 = b[0] - m, y0 = b[1] - m, x1 = b[2] + m, y1 = b[3] + m, g = gridOf(poly), ids = [];
    if (g) {g.grid.query(x0, y0, x1, y1, i => {ids.push(i);}); ids.sort((p, q) => p - q);}
    for (let k = 0, n = g ? ids.length : poly.length; k < n; k++) {
      const i = g ? ids[k] : k, j = (i || poly.length) - 1, p = poly[j], q = poly[i];
      if (!(p[0] < x0 && q[0] < x0 || p[0] > x1 && q[0] > x1 || p[1] < y0 && q[1] < y0 || p[1] > y1 && q[1] > y1) && visit(j, i) === true) return true;
    }
    return false;
  }
  const {inRing, crosses, selfCrossing} = globalThis.WaffleGeometry;
  // inRing, asking only the edges level with the point.
  function inside(p, poly) {
    const g = grids && gridOf(poly);
    if (!g) return inRing(p, poly);
    if (!inBox(p, g.box)) return false;
    let odd = false;
    g.grid.query(p[0], p[1], g.box[2], p[1], i => {const a = poly[i], b = poly[(i || poly.length) - 1]; if (crosses(p[0], p[1], a[0], a[1], b[0], b[1])) odd = !odd;});
    return odd;
  }
  // The points of a list within 1e-5 mm of p, as indices in order.
  function pointsAt(list) {
    const b = box(list), grid = globalThis.WaffleGeometry.boxGrid(Math.max(b[2] - b[0], b[3] - b[1], 1e-3) / Math.sqrt(list.length || 1));
    list.forEach((p, i) => grid.insert(i, p[0], p[1], p[0], p[1]));
    return p => {const ids = []; grid.query(p[0] - 1e-5, p[1] - 1e-5, p[0] + 1e-5, p[1] + 1e-5, i => {if (dist(list[i], p) < 1e-5) ids.push(i);}); return ids.sort((q, r) => q - r);};
  }
  const inBox = (p, b, m = 0) => p[0] >= b[0] - m && p[0] <= b[2] + m && p[1] >= b[1] - m && p[1] <= b[3] + m;
  const boxesMeet = (a, b, m = 0) => a[0] <= b[2] + m && b[0] <= a[2] + m && a[1] <= b[3] + m && b[1] <= a[3] + m;
  // Parameters (t on ab, u on cd) of a proper or touching intersection.
  function cross(a, b, c, d) {
    const rx = b[0] - a[0], ry = b[1] - a[1], sx = d[0] - c[0], sy = d[1] - c[1], den = rx * sy - ry * sx;
    if (Math.abs(den) < 1e-15) return null;
    const qx = c[0] - a[0], qy = c[1] - a[1], t = (qx * sy - qy * sx) / den, u = (qx * ry - qy * rx) / den;
    if (!(t >= -EPS && t <= 1 + EPS && u >= -EPS && u <= 1 + EPS)) return null;
    // An edge along ab, such as one ab has cut already, meets it at no one point: rounding would pick any.
    const off = EPS * EPS * (rx * rx + ry * ry), m = qx * ry - qy * rx, n = (d[0] - a[0]) * ry - (d[1] - a[1]) * rx;
    return m * m <= off && n * n <= off ? null : {t, u};
  }
  const segDist = (p, a, b) => globalThis.Waffle.nearSegment(p, a, b);
  const segSegDist = globalThis.WaffleGeometry.segmentDistance;
  // Convex polygons overlap (separating axis theorem).
  function convexOverlap(P, Q) {
    for (const poly of [P, Q]) for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const nx = poly[i][1] - poly[j][1], ny = poly[j][0] - poly[i][0];
      let a = Infinity, b = -Infinity, c = Infinity, d = -Infinity;
      for (const p of P) {const v = p[0] * nx + p[1] * ny; a = Math.min(a, v); b = Math.max(b, v);}
      for (const p of Q) {const v = p[0] * nx + p[1] * ny; c = Math.min(c, v); d = Math.max(d, v);}
      if (b < c - EPS || d < a - EPS) return false;
    }
    return true;
  }
  // Distance from p to the boundary of poly.
  function edgeDist(p, poly) {
    let d = Infinity;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) d = Math.min(d, segDist(p, poly[j], poly[i]));
    return d;
  }
  const TOUCH = 1e-6; // mm: closer than this to a boundary counts as on it
  const onEdge = (p, poly, touch = TOUCH) => near(poly, [p[0], p[1], p[0], p[1]], touch, (j, i) => segDist(p, poly[j], poly[i]) <= touch);
  const strictlyInside = (p, poly, touch) => inside(p, poly) && !onEdge(p, poly, touch);
  // Parameters along ab where it crosses the edges of poly, with 0 and 1.
  function cuts(a, b, poly, ts = [0, 1]) {
    if (grids && gridOf(poly)) {cutsNear(a, b, poly, ts); return ts;}
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {const c = cross(a, b, poly[j], poly[i]); if (c) ts.push(Math.min(1, Math.max(0, c.t)));}
    return ts;
  }
  const cutsNear = (a, b, poly, ts) => near(poly, box([a, b]), 1e-5, (j, i) => {const c = cross(a, b, poly[j], poly[i]); if (c) ts.push(Math.min(1, Math.max(0, c.t)));});
  // First point of segment ab strictly inside poly (a stretch of positive
  // length, not a touch or a run along the boundary), or null.
  function segInside(a, b, poly, touch) {
    const ts = cuts(a, b, poly).sort((x, y) => x - y);
    for (let k = 1; k < ts.length; k++) {
      if (ts[k] - ts[k - 1] <= 1e-12) continue;
      // With a larger touch, a corner of poly may come that near to the middle of a stretch that runs deep beside it.
      for (const f of touch ? [.5, .25, .75] : [.5]) {
        const t = ts[k - 1] + (ts[k] - ts[k - 1]) * f, m = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        if (strictlyInside(m, poly, touch)) return m;
      }
    }
    return null;
  }
  // Does a disc (centre c, radius rad) reach strictly into poly?
  const circleIn = (c, rad, poly) => strictlyInside(c, poly) || (rad > TOUCH && edgeDist(c, poly) < rad - TOUCH);
  // Do two simple polygons share positive area? Shared edges and touching
  // corners do not count.
  function areaOverlap(P, Q) {
    for (const [A, B] of [[P, Q], [Q, P]]) if (near(A, box(B), 0, (j, i) => !!segInside(A[j], A[i], B))) return true;
    // Coincident boundaries (P == Q, or P inside Q sharing every edge): probe
    // just inside each edge of P.
    return !!nearEdge(P, m => inside(m, P) && inside(m, Q));
  }
  // The first point just inside the middle of an edge of P, by depth, that ok accepts, or null.
  function nearEdge(P, ok, depth = 10 * TOUCH) {
    const sgn = Math.sign(area(P)) || 1;
    for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
      const a = P[j], b = P[i], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (!(len > TOUCH)) continue;
      const k = depth / len * sgn, m = [(a[0] + b[0]) / 2 - (b[1] - a[1]) * k, (a[1] + b[1]) / 2 + (b[0] - a[0]) * k];
      if (ok(m)) return m;
    }
    return null;
  }
  // Does poured copper (a stored region) hold any of poly, whose box is b? Copper no deeper in it than GRAIN is not in it: a pour
  // is cut on a grid (10 nm, coarser on a large board), so it can pass an edge it ends at, also the board's, by about a step.
  const GRAIN = 1e-4; // mm
  const copperIn = (region, poly, b, at = nearEdge(poly, m => strictlyInside(m, poly, GRAIN), 2 * GRAIN)) =>
    !!at && globalThis.WafflePCBPours.holdsAny(region, b, at, (p, q) => segInside(p, q, poly, GRAIN));

  // Split a simple polygon along segment ab. Every stretch of ab inside the
  // polygon cuts it; returns the pieces (one piece when ab misses it).
  // A piece worth keeping: not a sliver (mean width above 1 um and area above
  // 1e-7 of the polygon it came from).
  function perimeter(poly) {let s = 0; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) s += Math.hypot(poly[i][0] - poly[j][0], poly[i][1] - poly[j][1]); return s;}
  function solid(piece, whole) {
    const A = Math.abs(area(piece));
    return A > 1e-9 && A > 1e-7 * Math.abs(area(whole)) && 2 * A / perimeter(piece) > 1e-3;
  }
  // The cut is the segment ab, or a polyline: splitPolygon(poly, [p0, p1, ...]).
  function splitPolygon(poly, a, b) {
    return splitAlong(poly, b ? [a, b] : a).map(P => P === poly ? poly.map(p => [p[0], p[1]]) : P);
  }
  // The same, giving poly itself back when nothing cuts it.
  function splitAlong(poly, path) {
    const pieces = [poly], out = [];
    let guard = 0;
    while (pieces.length && guard++ < 64) {
      const P = pieces.pop(), hits = [];
      for (let s = 1; s < path.length; s++) {
        const p = path[s - 1], q = path[s];
        near(P, box([p, q]), 1e-5, (j, i) => {
          const c = cross(p, q, P[j], P[i]);
          if (c) hits.push({t:s - 1 + c.t, edge:j, u:c.u, at:[p[0] + (q[0] - p[0]) * c.t, p[1] + (q[1] - p[1]) * c.t]});
        });
      }
      hits.sort((x, y) => x.t - y.t || x.edge - y.edge);
      const uniq = hits.filter((h, k) => !k || dist(h.at, hits[k - 1].at) > 1e-7);
      let done = false;
      for (let k = 0; k + 1 < uniq.length && !done; k++) {
        const p = uniq[k], q = uniq[k + 1], bent = path.filter((v, i) => i > p.t + 1e-9 && i < q.t - 1e-9);
        if (!inside(mid(p.at, bent[0] || q.at), P) || p.edge === q.edge && !bent.length) continue;
        const swap = p.edge > q.edge || p.edge === q.edge && p.u > q.u, [x, y] = swap ? [q, p] : [p, q], n = P.length;
        const there = swap ? [...bent].reverse() : bent, back = [...there].reverse();
        const A = [x.at, ...P.slice(x.edge + 1, y.edge + 1), y.at, ...back];
        const B = [y.at, ...P.slice(y.edge + 1, n), ...P.slice(0, x.edge + 1), x.at, ...there];
        const clean = Q => Q.filter((v, i) => dist(v, Q[(i + 1) % Q.length]) > 1e-9);
        const qa = clean(A), qb = clean(B);
        // A true cut shares the area out; one along an edge the piece already has does not.
        const exact = Math.abs(Math.abs(area(qa)) + Math.abs(area(qb)) - Math.abs(area(P))) <= 1e-6 * Math.abs(area(P));
        if (exact && qa.length >= 3 && qb.length >= 3 && solid(qa, P) && solid(qb, P)) {pieces.push(qa, qb); done = true;}
      }
      if (!done) out.push(P);
    }
    return out.concat(pieces);
  }
  // Where a ray from p along the unit vector d first meets poly's boundary, as a distance, or null.
  function ray(p, d, poly) {
    const b = box(poly), far = Math.hypot(b[2] - b[0], b[3] - b[1]) + dist(p, [b[0], b[1]]) + 1, q = [p[0] + d[0] * far, p[1] + d[1] * far];
    let best = null;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {const c = cross(p, q, poly[j], poly[i]); if (c && c.t * far > TOUCH && (best == null || c.t * far < best)) best = c.t * far;}
    return best;
  }
  const unit = (a, b) => {const l = dist(a, b) || 1; return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];};
  // The stretch edges pq and rs share when they lie on one line, or null.
  function sharedEdge(p, q, r, s) {
    if (dist(p, q) < TOUCH) return null;
    const d = unit(p, q), along = v => (v[0] - p[0]) * d[0] + (v[1] - p[1]) * d[1], off = v => Math.abs((v[1] - p[1]) * d[0] - (v[0] - p[0]) * d[1]);
    if (off(r) > 1e-5 || off(s) > 1e-5) return null;
    const a = Math.max(0, Math.min(along(r), along(s))), b = Math.min(dist(p, q), Math.max(along(r), along(s)));
    return b - a > 1e-4 ? [[p[0] + d[0] * a, p[1] + d[1] * a], [p[0] + d[0] * b, p[1] + d[1] * b]] : null;
  }
  // The edges two polygons share, each run in P's direction with P on its left (in P's own winding).
  function sharedEdges(P, Q) {
    const out = [];
    near(P, box(Q), 1e-5, (j, i) => {near(Q, box([P[j], P[i]]), 1e-5, (l, k) => {const e = sharedEdge(P[j], P[i], Q[l], Q[k]); if (e) out.push(e);});});
    return out;
  }

  // ---------------------------------------------------------------- regions
  function outline(doc) {
    if (Array.isArray(doc?.outline) && doc.outline.length >= 3 && Math.abs(area(doc.outline)) > EPS) return doc.outline;
    return null;
  }
  function holes(doc) {try {return globalThis.WaffleBoardShape?.holes?.(doc) || [];} catch {return [];}}
  // Stored regions, bends or stiffeners as the schema reads them: an object this version cannot read is left out, not a crash in every check.
  const readable = (doc, key) => doc?.stackup?.[key] ? S().flexRows(key, doc.stackup[key]).filter(Boolean) : [];
  // The board's regions on its present outline, or the whole board on the master stack.
  const regions = doc => tiling(doc).list;
  // The same with the regions as stored, and how well the list covers the board, which following the outline has to work out anyway.
  const tiling = (doc, stored = readable(doc, "regions")) => indexed(() => {
    const o = outline(doc);
    if (!stored.length) {const list = o ? [{id:"board", name:"Board", stack:"main", points:o.map(p => [p[0], p[1]]), implicit:true}] : []; return {stored, list, cover:coverage(list, o)};}
    const cover = coverage(stored, o), [one] = stored;
    // One region is the whole board: any other outline is a new one, whatever its area. A flat panel's regions are made with its outline.
    const kept = !o || doc.panelView || (stored.length > 1 ? cover.ok : one.points.length === o.length && one.points.every((p, i) => p[0] === o[i][0] && p[1] === o[i][1]));
    const list = kept ? stored : followOutline(stored, o);
    return {stored, list, cover:list === stored ? cover : coverage(list, o)};
  });
  // How well regions tile the outline: the total area matches, no two overlap and none leaves it.
  // Cutouts count as covered, since regions are split from the outline.
  function coverage(regs, o) {
    const boardArea = o ? Math.abs(area(o)) : 0, regionArea = regs.reduce((s, r) => s + Math.abs(area(r.points)), 0);
    let overlaps = 0, out = 0;
    if (o && regs.length > 1) {
      const boxes = regs.map(r => box(r.points));
      for (let i = 0; i < regs.length; i++) for (let j = i + 1; j < regs.length; j++) if (boxesMeet(boxes[i], boxes[j]) && areaOverlap(regs[i].points, regs[j].points)) overlaps++;
      const off = (a, b) => {
        const ts = cuts(a, b, o).sort((x, y) => x - y);
        return ts.some((t, k) => k && t - ts[k - 1] > 1e-12 && (m => !inside(m, o) && !onEdge(m, o))([a[0] + (b[0] - a[0]) * (t + ts[k - 1]) / 2, a[1] + (b[1] - a[1]) * (t + ts[k - 1]) / 2]));
      };
      for (const {points:P} of regs) if (P.some((p, i) => off(P[(i || P.length) - 1], p))) out++;
    }
    return {boardArea, regionArea, overlaps, outside:out, ok:!overlaps && !out && (!o || Math.abs(regionArea - boardArea) <= 1e-6 * Math.max(1, regionArea))};
  }
  // The rows that name a substack the board does not have.
  const unplaced = (rows, ids) => rows.filter(r => r?.stack && !ids.has(r.stack));
  // Why a board's stack and regions do not fit together, as a sentence, or "". Edits keep them fitting; a merge of two
  // edited stacks may not (merge3.js, format-2-git.js).
  function misfit(doc) {
    let stack;
    try {stack = S().normalize(doc.stackup);} catch (error) {return error.message;} // silent: probe (the message is the answer)
    const ids = new Set(S().substacks(stack).map(s => s.id)), regs = [doc.stackup.regions ?? []].flat();
    const [lost] = unplaced([...regs, ...doc.stackup.impedanceProfiles || []], ids);
    if (lost) return (lost.name || lost.id) + " uses a substack the board does not have.";
    if (regs.filter(r => r?.fixed).length > 1) return "More than one region is set to stay flat.";
    const {ok, overlaps} = tiling(doc).cover;
    return ok ? "" : overlaps ? "Board regions overlap." : "Board regions do not cover the board outline.";
  }
  // The edges regions share, {a, b, left, right} with left and right the places of the regions in the list, and the
  // lines they form; joined: the regions these lines connect to the first. Null for regions that overlap.
  function seamLines(regs) {
    const seams = [], joined = new Set([0]);
    for (let i = 0; i < regs.length; i++) for (let j = i + 1; j < regs.length; j++) {
      if (areaOverlap(regs[i].points, regs[j].points)) return null;
      const P = regs[i].points, left = area(P) > 0 ? i : j;
      for (const [a, b] of sharedEdges(P, regs[j].points)) seams.push({a, b, left, right:i + j - left});
    }
    // A region that touches no other leaves a gap the split lines cannot explain.
    for (let n = 0; n !== joined.size;) {n = joined.size; for (const {left, right} of seams) if (joined.has(left) || joined.has(right)) joined.add(left).add(right);}
    // Seams that run on through a point form one line; at a T the stem ends on the line it meets.
    const lines = [], used = new Set(), flip = s => ({...s, a:s.b, b:s.a, left:s.right, right:s.left}), ends = pointsAt(seams.flatMap(s => [s.a, s.b]));
    const next = (line, i) => {
      let best = null, turn = -1.1;
      for (const n of ends(line.b)) {
        const k = n >> 1, e = n & 1 ? flip(seams[k]) : seams[k];
        if (used.has(k)) continue;
        const d = unit(line.a, line.b), v = unit(e.a, e.b), c = d[0] * v[0] + d[1] * v[1];
        // A bend in a split line keeps its two regions; only a straight run changes them.
        if (c > turn && (c > 1 - 1e-6 || e.left === line.left && e.right === line.right)) {best = {e, k}; turn = c;}
      }
      if (best) {used.add(best.k); i.push(best.e);}
      return best?.e;
    };
    seams.map((s, k) => k).sort((p, q) => dist(seams[q].a, seams[q].b) - dist(seams[p].a, seams[p].b)).forEach(k => {
      if (used.has(k)) return;
      used.add(k);
      const fore = [seams[k]], aft = [flip(seams[k])];
      while (next(fore.at(-1), fore));
      while (next(aft.at(-1), aft));
      lines.push([...aft.slice(1).reverse().map(flip), ...fore]);
    });
    return {seams, lines, joined, flip};
  }
  // How much of piece P's edge each region has beside it, by the split lines in cut. The lines themselves decide, by their
  // length and the size of the region: a split line can leave a sliver at a slot. Where a line was run on or moved
  // (run), it counts only for a piece nothing else borders. left and right are one region or several.
  function bordering(P, cut, size) {
    const votes = new Map(), up = area(P) > 0;
    for (const s of cut) near(P, box([s.a, s.b]), 1e-5, (j, i) => {
      const e = sharedEdge(P[j], P[i], s.a, s.b);
      if (!e) return;
      const along = (P[i][0] - P[j][0]) * (s.b[0] - s.a[0]) + (P[i][1] - P[j][1]) * (s.b[1] - s.a[1]) > 0;
      for (const r of [along === up ? s.left : s.right].flat()) votes.set(r, (votes.get(r) || 0) + dist(...e) * size[r] * (s.run ? 1e-6 : 1));
    });
    return votes;
  }
  // Regions cut from an earlier outline, cut again from this one. The edges
  // regions share are the split lines: each is run on to the new board edge
  // where it ended on the old one, and every piece takes the region it had on
  // that side. Regions that were no clean tiling are returned as they are.
  function followOutline(regs, o) {
    if (regs.length === 1) return [{...regs[0], points:o.map(p => [p[0], p[1]])}];
    const found = seamLines(regs);
    if (!found || found.joined.size < regs.length) return regs;
    const {seams, lines, flip} = found;
    // Did p lie on the old board edge: does an edge no two regions share start or pass there?
    const atEdge = p => regs.some(({points:P}) => near(P, [p[0], p[1], p[0], p[1]], 1e-5, (j, i) => {
      const v = P[j], w = P[i];
      return segDist(p, v, w) < 1e-5 && [v, w].some(q => {
        const l = dist(p, q), d = unit(p, q), e = Math.min(l / 2, 1e-3), m = [p[0] + d[0] * e, p[1] + d[1] * e];
        return l > 1e-5 && !seams.some(s => segDist(m, s.a, s.b) < 1e-6);
      });
    }));
    // An end on the old board edge runs on to the new one (of lines that end in one point, the first);
    // an end on another line only just crosses it.
    const run = [], reach = (end, from, p) => {
      const on = inside(p, o) && !run.some(q => dist(p, q) < 1e-5) && atEdge(p);
      if (on) run.push(p);
      const d = unit(from, p), e = (on ? ray(p, d, o) || 0 : 0) + 1e-3;
      return {...end, a:p, b:[p[0] + d[0] * e, p[1] + d[1] * e], run:true};
    };
    const paths = lines.map(line => {
      const first = line[0], last = line.at(-1);
      return [flip(reach(flip(first), first.b, first.a)), ...line, reach(last, last.a, last.b)];
    });
    let pieces = [o];
    // A line that ends on another cuts only once that one has been cut, so go round again while pieces appear.
    for (let n = 0; n !== pieces.length;) {n = pieces.length; for (const path of paths) pieces = pieces.flatMap(P => splitAlong(P, [path[0].a, ...path.map(s => s.b)]));}
    const cut = paths.flat(), ids = [], out = [], size = regs.map(r => Math.sqrt(Math.abs(area(r.points))));
    for (const P of pieces.sort((p, q) => Math.abs(area(q)) - Math.abs(area(p)))) {
      const votes = bordering(P, cut, size);
      // No split line reaches this piece: the region most of it lay in.
      if (!votes.size) regs.forEach((r, i) => votes.set(i, P.filter(p => inside(p, r.points) || onEdge(p, r.points)).length + Math.abs(area(r.points)) * 1e-9));
      const r = regs[[...votes].sort((p, q) => q[1] - p[1])[0][0]], again = ids.some(v => v.id === r.id), id = again ? pieceId(ids.concat(regs), r.id) : r.id;
      ids.push({id});
      out.push({...r, id, ...(again ? {name:(r.name || r.id) + " " + ids.length, fixed:false} : null), points:P === o ? o.map(p => [p[0], p[1]]) : P});
    }
    return regs.flatMap(r => out.filter(p => p.id === r.id)).concat(out.filter(p => !regs.some(r => r.id === p.id)));
  }
  // The stored stack of a doc, created from the derived default when needed,
  // so region and bend edits have somewhere to live.
  function storedStack(doc, defs) {
    S().guard(doc);
    if (!S().stored(doc)) {const s = S().get(doc, defs); delete s.derived; doc.stackup = JSON.parse(JSON.stringify(s));}
    return doc.stackup;
  }
  // New objects get an id no other has had, so what refers to one (a saved view, a product that installs this
  // board) never finds another in its place. A piece the outline cut off is worked out again on every read, so
  // its id comes from its region's.
  const newId = () => globalThis.Waffle.id();
  function pieceId(list, base) {
    let n = 2;
    while (list.some(r => r.id === base + "-" + n)) n++;
    return base + "-" + n;
  }
  // Split the region(s) the line crosses. line: {a, b} or a polyline
  // [[x,y],[x,y],...], for a curved split its points along the arc. The line
  // is extended by opts.extend (default 0.5 mm) at both ends so a click on the
  // board edge still crosses it. Mutates doc.stackup; call it in
  // an undoable edit. Returns {ok, created:[ids], split:[ids], problem}.
  function splitRegion(doc, line, opts = {}) {
    const path = (Array.isArray(line) ? line : [line?.a, line?.b]).filter((p, i, all) => p && (!i || !all[i - 1] || dist(p, all[i - 1]) > 1e-6));
    if (path.length < 2) return {ok:false, problem:"Draw a split line with two different points."};
    for (let i = 1; i < path.length; i++) for (let j = i + 2; j < path.length; j++) if (cross(path[i - 1], path[i], path[j - 1], path[j])) return {ok:false, problem:"The split line crosses itself."};
    if (!outline(doc)) return {ok:false, problem:"Define the board shape before splitting it into regions."};
    const past = (from, p) => {const d = unit(from, p), e = opts.extend ?? 0.5; return [p[0] + d[0] * e, p[1] + d[1] * e];};
    const cut = [past(path[1], path[0]), ...path.slice(1, -1), past(path.at(-2), path.at(-1))];
    const current = regions(doc), next = [], created = [], split = [];
    const names = new Set(current.map(r => r.name));
    // "Board 2", "Board 3": the first number no region has.
    const named = base => {let n = 2; while (names.has(base + " " + n)) n++; names.add(base + " " + n); return base + " " + n;};
    for (const r of current) {
      if (opts.region && r.id !== opts.region) {next.push(r); continue;}
      const pieces = indexed(() => splitPolygon(r.points, cut));
      if (pieces.length < 2) {next.push(r); continue;}
      pieces.sort((p, q) => Math.abs(area(q)) - Math.abs(area(p)));
      split.push(r.id);
      pieces.forEach((pts, i) => {
        if (!i) {next.push({...r, points:pts}); return;}
        const id = newId();
        created.push(id);
        next.push({...r, id, name:named(r.name || "Region"), fixed:false, points:pts});
      });
    }
    if (!split.length) return {ok:false, problem:"The line does not cross a board region."};
    setRegions(doc, next, opts.defs);
    return {ok:true, created, split};
  }
  // doc.stackup[key] with each row as read and changed by change(row), which drops one by returning null.
  // A row this version cannot read keeps its place.
  function rewrite(st, key, change) {
    const read = S().flexRows(key, st[key]);
    return read.map((r, i) => r ? change(r) : st[key][i]).filter(r => r != null);
  }
  // Store regions as given, and the bend lines as they run on the present outline (they were
  // drawn on the one the stored regions had). Mutates doc.stackup.
  function setRegions(doc, list, defs) {
    const st = storedStack(doc, defs);
    if (st.bends?.length) {const now = new Map(regionsResolved(doc, defs).bends.map(b => [b.id, b])); st.bends = rewrite(st, "bends", b => ({...b, a:now.get(b.id).a, b:now.get(b.id).b}));}
    st.regions = S().keepUnread("regions", st.regions, S().flexRows("regions", list.map(({implicit, ...r}) => r)).filter(Boolean));
    S().touch(doc);
  }
  // The outline of polygons that touch along edges as one, or null when they make no single one without a hole.
  function union(polys) {
    // Every edge of every polygon in one winding, cut at the others' corners: an edge two of them share appears
    // once each way and drops out; what is left is the outline of the whole.
    const rings = polys.map(P => area(P) > 0 ? P : [...P].reverse()), edges = [];
    for (const P of rings) for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
      const a = P[j], b = P[i], on = [];
      for (const Q of rings) near(Q, box([a, b]), 1e-5, (l, k) => {const c = Q[k]; if (dist(c, a) > 1e-5 && dist(c, b) > 1e-5 && segDist(c, a, b) < 1e-5) on.push(c);});
      on.sort((p, q) => dist(p, a) - dist(q, a));
      const run = [a, ...on.filter((c, k) => !k || dist(c, on[k - 1]) > 1e-5), b];
      for (let k = 1; k < run.length; k++) edges.push({a:run[k - 1], b:run[k]});
    }
    const starts = pointsAt(edges.map(e => e.a)), left = edges.filter(e => !starts(e.b).some(k => dist(e.a, edges[k].b) < 1e-5)), points = [], used = new Set();
    const from = left.length ? pointsAt(left.map(e => e.a)) : null;
    for (let k = left.length ? 0 : undefined; k !== undefined; k = from(left[k].b).find(n => !used.has(n))) {used.add(k); points.push(left[k].a);}
    // Left-over edges are a second ring; a corner passed twice joins two of them by a point only.
    if (used.size < left.length || !points.length || points.some(p => from(p).length > 1)) return null;
    return points.filter((p, i) => segDist(p, points[(i || points.length) - 1], points[(i + 1) % points.length]) > 1e-6);
  }
  // Join neighbouring regions into the first of them, which keeps its name and
  // substack. Returns {ok, region, problem}.
  const mergeRegions = (doc, ids, defs) => indexed(() => {
    const all = regions(doc), list = ids.map(id => all.find(r => r.id === id));
    const missing = list.findIndex(r => !r);
    if (missing >= 0) return {ok:false, problem:"Unknown board region " + ids[missing] + "."};
    if (new Set(ids).size < 2) return {ok:false, problem:"Choose two or more regions to merge."};
    const joined = union(list.map(r => r.points));
    if (!joined) return {ok:false, problem:"These regions do not share an edge, or together they surround another region. Merge regions that touch."};
    const gone = new Set(ids.slice(1));
    setRegions(doc, all.filter(r => !gone.has(r.id)).map(r => r === list[0] ? {...r, points:joined, fixed:list.some(x => x.fixed)} : r), defs);
    return {ok:true, region:ids[0]};
  });
  function assignStack(doc, regionId, stackId, defs) {
    const st = storedStack(doc, defs), list = S().substacks(st);
    if (!list.some(s => s.id === stackId)) throw Error("Unknown substack " + stackId + ".");
    setRegions(doc, regions(doc), defs);
    const r = st.regions.find(x => x.id === regionId);
    if (!r) throw Error("Unknown board region " + regionId + ".");
    r.stack = stackId;
    S().touch(doc);
    return r;
  }
  // The region that stays flat while the others fold around it (flex-fold.js); none: the largest rigid one.
  function fixRegion(doc, regionId, on, defs) {
    const all = regionsResolved(doc, defs).regions, g = all.find(r => r.id === regionId);
    if (!g) throw Error("Unknown board region " + regionId + ".");
    if (on && g.flex && all.some(r => !r.flex)) throw refusal(g.name + " is flexible. Choose a rigid region to stay flat.");
    setRegions(doc, regions(doc).map(r => ({...r, fixed:r.id === regionId ? !!on : !!r.fixed && !on})), defs);
  }
  // The split lines of the resolved regions R: {id, name, points, regions: the places of those beside it, seams}.
  const splitCache = new WeakMap();
  function splitLines({regions:regs}) {
    let out = splitCache.get(regs);
    if (out) return out;
    const ids = new Map();
    out = regs.length < 2 ? [] : indexed(() => seamLines(regs)?.lines || []).map(seams => {
      const path = [seams[0].a, ...seams.map(s => s.b)], beside = [...new Set(seams.flatMap(s => [s.left, s.right]))].sort((p, q) => p - q), names = beside.map(i => regs[i].name);
      const key = "split:" + beside.map(i => regs[i].id).join(":"), n = (ids.get(key) || 0) + 1;
      ids.set(key, n);
      return {id:n > 1 ? key + ":" + n : key, name:"Split line between " + names.slice(0, -1).join(", ") + " and " + names.at(-1), regions:beside, seams,
        points:path.filter((p, i) => !i || i === path.length - 1 || segDist(p, path[i - 1], path[i + 1]) > 1e-6)};
    });
    splitCache.set(regs, out);
    return out;
  }
  function splitLine(doc, id, defs) {
    const all = regionsResolved(doc, defs).regions, line = splitLines({regions:all}).find(s => s.id === id);
    if (!line) throw Error("Unknown split line " + id + ".");
    return {all, line, list:line.regions.map(i => all[i])};
  }
  // Moves or reshapes a split line, given the points it runs through, in its own order. Its ends run on, or back, to the edge of the regions
  // beside it; lines that end on it follow; each region keeps its side. Bend lines across a region still reach its edges.
  const moveSplit = (doc, id, points, defs) => indexed(() => {
    const {all, line, list} = splitLine(doc, id, defs), whole = union(list.map(r => r.points));
    if (!whole) throw refusal("This split line cannot move, because the regions beside it surround another one.");
    for (let i = 1; i < points.length; i++) for (let j = i + 2; j < points.length; j++) if (cross(points[i - 1], points[i], points[j - 1], points[j])) throw refusal("The split line would cross itself.");
    const nowhere = () => refusal("The split line would not cross the board between these regions.");
    const along = (p, d, step) => [p[0] + d[0] * step, p[1] + d[1] * step], past = 1e-3; // mm: a cut crosses the edge it ends on
    const end = (from, p) => {
      const d = unit(from, p);
      if (onEdge(p, whole)) return along(p, d, past);
      const within = inside(p, whole), at = within ? p : from, step = !within && !inside(from, whole) ? null : ray(at, d, whole);
      if (step == null) throw nowhere();
      return along(at, d, step + past);
    };
    const two = points.length === 2 ? mid(...points) : null, path = [end(two || points[1], points[0]), ...points.slice(1, -1), end(two || points.at(-2), points.at(-1))];
    const cut = path.slice(1).map((b, i) => ({a:path[i], b, left:[...new Set(line.seams.map(s => s.left))], right:[...new Set(line.seams.map(s => s.right))], run:true}));
    // The other lines between these regions, each run on to where this one now is when it ended on it.
    const closed = [...path, ...path.slice(1, -1).reverse()], onOld = p => line.seams.some(s => segDist(p, s.a, s.b) < 1e-5), paths = [path], beside = new Set(line.regions);
    const reach = (from, p) => {const d = unit(from, p), step = onOld(p) ? ray(from, d, closed) : null; return step == null ? along(p, d, past) : along(from, d, step + past);};
    for (const other of splitLines({regions:all})) if (other !== line) {
      const run = other.seams.filter(s => beside.has(s.left) && beside.has(s.right));
      if (!run.length) continue;
      const pts = [run[0].a, ...run.map(s => s.b)];
      pts.splice(0, 1, reach(pts[1], pts[0])); pts.splice(-1, 1, reach(pts.at(-2), pts.at(-1)));
      paths.push(pts); run.forEach((s, i) => cut.push({...s, a:pts[i], b:pts[i + 1]}));
    }
    let pieces = [whole];
    for (let n = 0; n !== pieces.length;) {n = pieces.length; for (const p of paths) pieces = pieces.flatMap(P => splitAlong(P, p));}
    const size = all.map(r => Math.sqrt(r.area)), next = new Map();
    for (const P of pieces) {const [best] = [...bordering(P, cut, size)].sort((p, q) => q[1] - p[1]); if (best) next.set(all[best[0]].id, P);}
    const lost = list.filter(r => !next.has(r.id));
    if (lost.length) throw lost.length < list.length ? refusal("The split line would leave no room for " + lost.map(r => r.name).join(" and ") + ".") : nowhere();
    if (pieces.length > list.length) throw refusal("The split line would cut a region into separate pieces.");
    reshape(doc, regions(doc).map(r => next.has(r.id) ? {...r, points:next.get(r.id)} : r), defs);
  });
  // Stores regions whose split lines moved, and runs each bend line that crossed its region from edge to edge on to the new edges.
  function reshape(doc, list, defs) {
    const was = regions(doc), at = (regs, p) => regs.find(r => inside(p, r.points)) || null;
    setRegions(doc, list, defs);
    const st = doc.stackup;
    if (st.bends?.length) st.bends = rewrite(st, "bends", b => {
      const m = mid(b.a, b.b), old = at(was, m), now = at(list, m);
      return old && old.id === now?.id ? reachEdges(b, [old], () => now) : b;
    });
    S().touch(doc);
  }
  // Without a split line the regions beside it are one, with the name and substack of the larger. Returns {into, gone}, resolved.
  function removeSplit(doc, id, defs) {
    const {line, list} = splitLine(doc, id, defs);
    if (line.regions.length > 2) throw refusal("Other split lines meet this one. Delete those first, or delete a region.");
    const [into, gone] = list.sort((p, q) => q.area - p.area), done = mergeRegions(doc, [into.id, gone.id], defs);
    if (!done.ok) throw refusal(done.problem);
    return {into, gone};
  }
  // A region that goes leaves its area to the neighbour it shares the longest edge with. Returns {into, gone}, resolved.
  function removeRegion(doc, id, defs) {
    const all = regionsResolved(doc, defs).regions, gone = all.find(r => r.id === id);
    if (!gone) throw Error("Unknown board region " + id + ".");
    if (all.length < 2) throw refusal("The board keeps at least one region.");
    const beside = all.filter(r => r !== gone).map(r => ({r, length:sharedEdges(gone.points, r.points).reduce((s, e) => s + dist(...e), 0)})).filter(n => n.length).sort((p, q) => q.length - p.length);
    const into = beside.find(n => mergeRegions(doc, [n.r.id, id], defs).ok)?.r;
    if (!into) throw refusal(gone.name + " cannot go, because no neighbour can take its area. Delete or move a split line first.");
    return {into, gone};
  }
  // Changes a region's name, substack (stack) or whether it stays flat (fixed).
  function editRegion(doc, id, fields, defs) {
    if (own(fields, "stack")) assignStack(doc, id, fields.stack, defs);
    if (own(fields, "fixed")) fixRegion(doc, id, fields.fixed, defs);
    if (own(fields, "name")) setRegions(doc, regions(doc).map(r => r.id === id ? {...r, name:fields.name} : r), defs);
  }
  // A refusal the user is told about; the editor does not count it as a failure (quiet).
  const refusal = text => Waffle.units.refusal(text, {quiet:true}), THICK = [1e-3, 10]; // mm, as stackup.js cleanStiffener
  // What a bend's numbers may be, as stackup.js cleanBend reads them.
  const RANGE = {angle:"the angle must be from -180° to 180°", radius:["the inside radius must be more than 0 and at most ", 1000], width:["the zone width must be from ", 0, " to ", 1000], order:"the fold order must be a whole number from 1 to 99"};
  // Why a bend line or stiffener of this shape does not belong on the board, or "".
  const misplaced = ({a, b, points}, o) => indexed(() => points && selfCrossing(points) ? "its outline crosses itself" : o && !(points ? areaOverlap(points, o) : segInside(a, b, o)) ? "it lies off the board" : "");
  // One object of doc.stackup[list], added or changed, checked by the stack's own schema (stackup.js).
  function put(doc, list, name, fields, defs) {
    const st = storedStack(doc, defs), next = {...doc, stackup:{...st}};
    // A bend line follows the outline by the regions it was drawn on, so they are stored with it as they are now.
    if (list === "bends") {const t = tiling(doc); if (t.list !== t.stored && t.stored.every(r => t.list.some(g => g.id === r.id))) setRegions(next, t.list, defs);}
    const rows = readable(next, list), old = rows.find(r => r.id === fields.id);
    let n = rows.length + 1;
    while (rows.some(r => r.name === name + " " + n)) n++;
    const raw = {name:name + " " + n, ...old, ...fields, id:fields.id || newId()}, clean = S().cleanFlex(list, raw);
    if (list === "stiffeners" && !(raw.thickness >= THICK[0] && raw.thickness <= THICK[1])) throw refusal([raw.name + ": the thickness must be from ", THICK[0], " to ", THICK[1], "."]);
    if (!clean || clean.points && !(Math.abs(area(clean.points)) > EPS)) throw refusal(raw.name + " needs " + (list === "bends" ? "two different end points." : "a side and an outline that encloses an area."));
    // The schema replaces a number out of its range when it reads a file; an edit is refused instead.
    const off = Object.keys(fields).find(k => typeof fields[k] === "number" && !(Math.abs(clean[k] - fields[k]) < 1e-4));
    if (off) throw refusal([raw.name + ": ", RANGE[off] || off + " " + fields[off] + " is out of range", "."]);
    if (!old && !outline(doc)) throw refusal("Define the board shape before adding a " + (list === "bends" ? "bend line" : "stiffener") + ".");
    const why = (fields.a || fields.b || fields.points) && misplaced(clean, outline(doc));
    if (why) throw refusal(raw.name + ": " + why + ".");
    Object.assign(st, next.stackup, {[list]:rewrite(next.stackup, list, r => r.id === clean.id ? clean : r).concat(old ? [] : clean)});
    S().touch(doc);
    return clean;
  }
  function drop(doc, list, id) {
    if (!doc.stackup?.[list]?.length) return false;
    S().guard(doc);
    if (!readable(doc, list).some(r => r.id === id)) return false;
    doc.stackup[list] = rewrite(doc.stackup, list, r => r.id === id ? null : r);
    S().touch(doc);
    return true;
  }
  // "Bend 1" for a bend of that name, "Bend B1" for one named B1.
  const bendLabel = name => (/^bend/i.test(name) ? "" : "Bend ") + name;
  // The ratios of the board's Bend Radius rule, for minBendRadius; undefined where no rule applies.
  const bendRatios = (doc, project) => globalThis.WaffleRules?.resolver(doc, {project})("bendRadius", {net:"", span:[0, 127]}) || undefined;
  const fresh = (doc, list, noun, row) => {if (row.id != null && readable(doc, list).some(r => r.id === row.id)) throw Error(noun + " " + row.id + " exists already."); return row;};
  // A new bend without a radius takes the minimum of the board's Bend Radius rule in the region it lies in, at least 1 mm.
  function addBend(doc, bend, defs, project) {
    fresh(doc, "bends", "Bend line", bend);
    const reg = +bend.radius > 0 || !bend.a || !bend.b ? null : regionAt(doc, mid(bend.a, bend.b), defs), need = reg?.flex ? minBendRadius(reg.thickness, reg.copper.length, !!bend.dynamic, bendRatios(doc, project)).radius : 0;
    return put(doc, "bends", "Bend", {angle:90, ...bend, radius:+bend.radius > 0 ? +bend.radius : Math.max(1, Math.ceil(need * 10 - 1e-6) / 10)}, defs);
  }
  const editRow = list => (doc, id, fields, defs) => {
    if (!readable(doc, list).some(r => r.id === id)) throw Error("Unknown " + (list === "bends" ? "bend line " : "stiffener ") + id + ".");
    return put(doc, list, list === "bends" ? "Bend" : "Stiffener", {...fields, id}, defs);
  };
  const editBend = editRow("bends"), editStiffener = editRow("stiffeners");
  const removeBend = (doc, id) => drop(doc, "bends", id), removeStiffener = (doc, id) => drop(doc, "stiffeners", id);
  const addStiffener = (doc, s, defs) => put(doc, "stiffeners", "Stiffener", fresh(doc, "stiffeners", "Stiffener", s), defs);

  // ---------------------------------------------------------------- resolved data (2D checks, STEP export)
  const isCopper = l => l.type === "Signal" || l.type === "Plane";
  // A substack takes its height from its first copper layer that the main stack also has. On a board that lies turned over
  // in a panel (panel.js placedStack) that layer is the last, unless the panel gives the depth of the first.
  function stackFacts(sub, masterZ) {
    let z = 0;
    const layers = sub.layers.map(l => {const o = {name:l.name, type:l.type, material:l.material || "", key:l.key, dk:l.dk, z0:z, z1:z + l.thickness, thickness:l.thickness}; z += l.thickness; return o;});
    const cu = layers.filter(isCopper), anchor = cu[sub.turned ? "findLast" : "find"](l => masterZ.has(l.key));
    const off = sub.depth != null ? sub.depth - cu[0].z0 : anchor ? masterZ.get(anchor.key) - anchor.z0 : 0;
    for (const l of layers) {l.z0 += off; l.z1 += off;}
    const first = layers.indexOf(cu[0]), last = layers.indexOf(cu.at(-1));
    const body = layers.filter(l => l.type !== "Stiffener" && l.thickness > 0);
    const stiffeners = layers.filter(l => l.type === "Stiffener").map(l => ({side:layers.indexOf(l) < first ? "Top" : "Bottom", material:l.material, thickness:l.thickness, z0:l.z0, z1:l.z1}));
    const zTop = body.length ? body[0].z0 : 0, zBottom = body.length ? body.at(-1).z1 : 0;
    const coverlay = {Top:layers.slice(0, first).some(l => l.type === "Coverlay"), Bottom:layers.slice(last + 1).some(l => l.type === "Coverlay")};
    // The colour of its coverlay material, or of plain polyimide coverlay.
    const film = sub.layers.find(l => l.type === "Coverlay"), M = globalThis.WaffleStackupMaterials, coverColor = film ? (M.find(film.material, "mask")?.color || M.find("coverlay-pi", "mask").color) : null;
    return {layers, copper:cu.map(l => l.key), zTop, zBottom, thickness:zBottom - zTop, stiffeners, coverlay, coverColor, turned:!!sub.turned};
  }
  const cache = new WeakMap();
  // Cheap content checksum of the outline: in-place vertex moves change it.
  function outlineSig(o) {
    if (!Array.isArray(o)) return "none";
    let h = o.length, k = 1;
    for (const p of o) {h = (h + (+p?.[0] || 0) * (k += 0.618034) + (+p?.[1] || 0) * (k += 0.414214)) % 1e15;}
    return o.length + ":" + h;
  }
  // Regions with their substack z-ranges and bend lines with their axes, for
  // the 2D checks, Board Planning and 3D/STEP export. z is measured down from
  // the top of the master stack (mm); shared copper layers line up. coverlayGrowth(project): how far a coverlay opens
  // around a land.
  function regionsResolved(doc, defs) {
    // The stack's revision (stackup.js): in-place stack edits call WaffleStackup.touch.
    const st = doc?.stackup, sig = (st == null ? "null" : S().revision ? "rev:" + S().revision(doc) : JSON.stringify(st)) + "|" + outlineSig(doc?.outline);
    const hit = cache.get(doc);
    if (hit && hit.sig === sig && hit.outline === doc.outline && hit.shape === doc.boardShape) return hit.value;
    const stack = S().get(doc, defs), subs = S().substacks(stack), masterZ = new Map();
    let z = 0;
    for (const l of stack.layers) {if (isCopper(l)) masterZ.set(l.key, z); z += l.thickness;}
    const facts = new Map(subs.map(s => [s.id, {...stackFacts(s, masterZ), id:s.id, name:s.name, flex:!!s.flex}]));
    // The rows as the stack was read; a stack that can't be read still shows the ones that can.
    const lost = st != null && !!stack.derived, rows = key => lost ? readable(doc, key) : stack[key] || [];
    const main = facts.get("main"), o = outline(doc), {stored:kept, list, cover} = tiling(doc, rows("regions"));
    const regs = list.map(r => {
      const f = facts.get(r.stack) || main;
      return {id:r.id, name:r.name || r.id, stack:f.id, stackName:f.name, flex:f.flex, fixed:false, implicit:list.length === 1 && f === main, points:r.points, box:box(r.points), area:Math.abs(area(r.points)),
        zTop:f.zTop, zBottom:f.zBottom, thickness:f.thickness, copper:f.copper, copperIndex:new Set(f.copper.map(k => S().copperIndex(k))),
        lacks:main.copper.filter(k => !f.copper.includes(k)).map(k => S().copperIndex(k)), mask:{Top:masked(f, "Top"), Bottom:masked(f, "Bottom")}, layers:f.layers, stiffeners:f.stiffeners, coverlay:f.coverlay, coverColor:f.coverColor, turned:f.turned};
    });
    // The region chosen to stay flat; the choice rests while that region is flexible and others are rigid (fixRegion).
    const flat = regs.find((r, i) => list[i].fixed && (!r.flex || regs.every(g => g.flex)));
    if (flat) flat.fixed = true;
    // Of the regions that hold a point, their edges included, the one with the most copper layers has it, as in Altium
    // Designer; of equals, the one whose stack comes first. The order the regions are stored in says nothing.
    const place = r => subs.findIndex(s => s.id === r.stack), ranked = [...regs].sort((a, b) => b.copper.length - a.copper.length || place(a) - place(b) || (a.id < b.id ? -1 : 1));
    // Every pass over a board asks this of the same holes: the answers are kept, by x and then y.
    const places = new Map();
    let asked = 0;
    const regionAt = p => {
      let region = places.get(p[0])?.get(p[1]);
      if (region === undefined) {
        region = ranked.find(r => inBox(p, r.box, TOUCH) && (inside(p, r.points) || onEdge(p, r.points))) || null;
        if (++asked > 5e4) {places.clear(); asked = 1;}
        if (!places.has(p[0])) places.set(p[0], new Map());
        places.get(p[0]).set(p[1], region);
      }
      return region;
    };
    const foldAt = p => ranked.find(r => inBox(p, r.box) && inside(p, r.points)) || null; // a bend line along a split line folds the region on one side of it
    const bends = rows("bends"), shapes = rows("stiffeners"), bl = bends.map(raw => {
      const b = kept.length && list !== kept ? reachEdges(raw, kept, foldAt) : raw;
      const dx = b.b[0] - b.a[0], dy = b.b[1] - b.a[1], len = Math.hypot(dx, dy) || 1, d = [dx / len, dy / len], n = [-d[1], d[0]];
      const mid = [(b.a[0] + b.b[0]) / 2, (b.a[1] + b.b[1]) / 2], reg = foldAt(mid);
      const turn = Math.abs(b.angle || 0) * DEG, half = (reg?.thickness || 0) / 2, arc = turn ? turn * ((b.radius || 0) + half) : 0, width = b.width > 0 ? b.width : arc, hw = width / 2;
      const zone = [[b.a[0] + n[0] * hw, b.a[1] + n[1] * hw], [b.b[0] + n[0] * hw, b.b[1] + n[1] * hw], [b.b[0] - n[0] * hw, b.b[1] - n[1] * hw], [b.a[0] - n[0] * hw, b.a[1] - n[1] * hw]];
      const order = typeof b.order !== "boolean" && Number.isInteger(+b.order) && +b.order >= 1 && +b.order <= 99 ? +b.order : null;
      return {id:b.id, name:b.name || b.id, a:b.a, b:b.b, angle:b.angle || 0, radius:b.radius || 0, width, autoWidth:!(b.width > 0), arcLength:arc,
        // The inside radius the board takes when the whole zone bends evenly (flex-fold.js).
        zoneRadius:turn ? Math.max(0, width / turn - half) : Infinity, dynamic:!!b.dynamic, order,
        region:reg?.id || null, flex:!!reg?.flex, thickness:reg?.thickness || 0, copperCount:reg?.copper.length || 0,
        neutralZ:reg ? (reg.zTop + reg.zBottom) / 2 : 0, axis:{origin:b.a, direction:d, normal:n, length:len}, zone};
    });
    const stiffeners = regs.flatMap(r => r.stiffeners.map(s => ({...s, id:r.id, name:r.name, region:r.id, points:r.points, box:r.box})));
    for (const s of shapes) {
      // A shape of its own sits on the face of the region under most of it.
      const b = box(s.points), g = regionAt([(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]) || regionAt(s.points[0]) || {zTop:main.zTop, zBottom:main.zBottom, id:null}, top = s.side === "Top";
      stiffeners.push({side:s.side, material:s.material, thickness:s.thickness, z0:top ? g.zTop - s.thickness : g.zBottom, z1:top ? g.zTop : g.zBottom + s.thickness,
        id:s.id, name:s.name, region:null, points:s.points, box:b});
    }
    const split = regs.length > 1 || subs.length > 1, flex = regs.some(r => r.flex), used = new Set(regs.map(r => r.stack));
    // The stack the board is made with (builtStack): the main one, unless no region uses it and one of those in use has
    // the copper of all the others.
    const whole = !used.has("main") && subs.map(s => facts.get(s.id)).find(f => used.has(f.id) && [...used].every(id => facts.get(id).copper.every(k => f.copper.includes(k))));
    // unreadable: why the saved stack is not the one resolved here (stackup.js), or "".
    // skipped: the stored regions, bends and stiffeners without a usable shape, which nothing here covers.
    const skipped = [["regions", "board region", kept], ["bends", "bend line", bends], ["stiffeners", "stiffener", shapes]].map(([key, noun, read]) => {
      const n = Array.isArray(st?.[key]) ? st[key].filter(r => r != null).length - read.length : 0;
      return n && n + " " + noun + (n === 1 ? "" : "s");
    }).filter(Boolean).join(", ");
    // ranked: the regions in the order they are asked for a place.
    const value = {regions:regs, ranked, bends:bl, stiffeners, regionAt, coverlayGrowth:project => coverlayGrowth(doc, project), stacks:subs.map(s => s.id), unreadable:lost ? S().unreadable(doc) : "", skipped,
      // unplaced: the regions resolved with the main stack because theirs is not on the board.
      unplaced:lost ? [] : unplaced([st?.regions ?? []].flat(), facts).map(r => r.name || r.id),
      // saved(ids): those the stack stores. The whole board as one region and a piece cut by a new outline have none.
      saved:ids => ids.filter(id => [kept, bends, shapes].some(l => l.some(r => r.id === id))),
      coverage:{outlineArea:o ? cover.boardArea - holes(doc).reduce((s, h) => s + Math.abs(area(h)), 0) : 0, ...cover, gone:kept.filter(r => !list.some(g => g.id === r.id)).map(r => r.name || r.id)},
      // split: the stack at a place has to be looked up. mixed: the board is made with more than one stack.
      // flexBoard: the flex rules, notes and fabrication layers apply.
      flex, split, made:whole ? whole.id : "main", mixed:used.size > 1, flexBoard:split || flex || bl.length > 0 || stiffeners.length > 0};
    cache.set(doc, {sig, outline:doc?.outline, shape:doc?.boardShape, value});
    return value;
  }
  // The stack a board is made with (regionsResolved made), for whoever plots, counts or orders it: `stack`, or one of its
  // substacks. That one is then the main stack (main.id is its substack), with the copper keys it shares, and the
  // others in use are its substacks. A one-layer flex is such a board: a substack on one copper layer of a main stack
  // that is nowhere on the board.
  function builtStack(doc, defs, stack = S().get(doc, defs)) {
    if (!stack?.substacks?.length) return stack;
    const {regions, made} = regionsResolved(doc, defs), ids = new Set(regions.map(g => g.stack)), used = S().substacks(stack).filter(s => ids.has(s.id));
    const whole = made !== "main" && used.find(s => s.id === made);
    if (!whole) return stack;
    const keys = new Set(whole.layers.filter(isCopper).map(l => l.key));
    return {...stack, main:{name:whole.name, flex:!!whole.flex, id:whole.id}, layers:whole.layers, substacks:used.filter(s => s !== whole),
      drillPairs:(stack.drillPairs || []).filter(p => keys.has(p.from) && keys.has(p.to)), backdrillPairs:(stack.backdrillPairs || []).filter(p => keys.has(p.toLayer))};
  }
  // A bend line that crossed its region from edge to edge still does after the outline moved: an end that no
  // longer lies on an edge runs on to the next one, or back to where the line now leaves the region.
  function reachEdges(b, kept, foldAt) {
    const m = mid(b.a, b.b), was = kept.find(r => inside(m, r.points)), now = foldAt(m);
    if (!was || !now) return b;
    const end = (from, p) => {
      const within = inside(p, now.points);
      if (onEdge(p, now.points) || strictlyInside(p, was.points) || !within && !onEdge(p, was.points)) return p;
      const d = unit(from, p), start = within ? p : m, step = ray(start, d, now.points);
      return step == null ? p : [start[0] + d[0] * step, start[1] + d[1] * step];
    };
    return {...b, a:end(b.b, b.a), b:end(b.a, b.b)};
  }
  // Vias are kept out of flex regions where the board has rigid ones to put them in; an all-flex board
  // only keeps them away from its bends.
  const bansVias = (R, rule) => !rule.allowInFlex && R.regions.some(g => !g.flex);
  // Flex materials on a board nobody marked as flex: [layer names], empty when it is marked or has none.
  function unmarkedFlex(doc, defs) {
    const R = regionsResolved(doc, defs);
    if (R.flexBoard) return [];
    return S().flexMaterials({layers:R.regions[0]?.layers ?? S().get(doc, defs).layers});
  }
  function regionAt(doc, p, defs) {return regionsResolved(doc, defs).regionAt(p);}
  // Substacks a path runs through: [{stack, region, regionName, at, length}],
  // in path order of first entry, or null on a board without regions. Only
  // stretches of positive length count; at is a point inside the stretch.
  function stacksAlong(doc, points, defs) {
    const pieces = piecesAlong(doc, points, defs);
    if (!pieces) return null;
    const out = new Map();
    for (const p of pieces) {
      const e = out.get(p.stack), len = Math.hypot(p.b[0] - p.a[0], p.b[1] - p.a[1]);
      if (e) e.length += len; else out.set(p.stack, {stack:p.stack, region:p.region, regionName:p.regionName, at:[(p.a[0] + p.b[0]) / 2, (p.a[1] + p.b[1]) / 2], length:len});
    }
    return out.size ? [...out.values()] : null;
  }
  // The path cut at region edges: [{a, b, stack, region, regionName}] in path
  // order (adjacent pieces in one region merged per segment), or null on a
  // board without regions. Stretches outside every region are left out.
  function piecesAlong(doc, points, defs) {
    const R = regionsResolved(doc, defs);
    if (!R.split || !Array.isArray(points) || !points.length) return null;
    const out = [];
    if (points.length === 1) {const g = R.regionAt(points[0]); if (g) out.push({a:points[0], b:points[0], stack:g.stack, region:g.id, regionName:g.name});}
    for (let n = 1; n < points.length; n++) {
      const a = points[n - 1], b = points[n], sb = box([a, b]), ts = [0, 1], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
      for (const g of R.regions) if (boxesMeet(sb, g.box)) cuts(a, b, g.points, ts);
      ts.sort((x, y) => x - y);
      const at = t => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      let last = null;
      for (let k = 1; k < ts.length; k++) {
        if (ts[k] - ts[k - 1] <= 1e-12 && L > 0) continue;
        const g = R.regionAt(at((ts[k] + ts[k - 1]) / 2));
        if (!g) {last = null; continue;}
        if (last && last.region === g.id) {last.b = at(ts[k]); continue;}
        out.push(last = {a:at(ts[k - 1]), b:at(ts[k]), stack:g.stack, region:g.id, regionName:g.name});
      }
    }
    return out.length ? out : null;
  }

  // IPC-2223 bend ratio (minimum bend radius / finished flex thickness).
  // Static: 6x (1 layer), 10x (2 layers), 15x (3+), the safe (high) end of the
  // ranges fabricators publish from IPC-2223: 3-6x, 7-10x and 10-15x. Dynamic: 100x (1 layer), 150x
  // (2 layers), 200x (3+, and a warning: dynamic multilayer flex is not
  // recommended). The dynamic values are the IPC-2223 (Rev. C/D) guideline
  // ratios as summarised by fabricators and design guides, e.g. iConnect007
  // "Designer's Notebook: Flexible and Rigid-Flex Circuit Design Principles,
  // Part 5" (100x finished thickness in the dynamic area), multi-circuit-
  // boards.eu flex/rigid-flex design aid (1L 100:1, 2L 150:1, ML not
  // recommended) and ALLPCB's dynamic bend-radius note (ML up to 200:1). The
  // primary IPC text was not available; the rule's ratio fields override them.
  const RATIOS = Object.freeze({static1:6, static2:10, staticMulti:15, dynamic1:100, dynamic2:150, dynamicMulti:200});
  function minBendRadius(thickness, copperCount, dynamic, ratios = RATIOS) {
    const k = (dynamic ? "dynamic" : "static") + (copperCount <= 1 ? "1" : copperCount === 2 ? "2" : "Multi");
    const ratio = ratios[k] ?? RATIOS[k];
    return {ratio, radius:ratio * thickness};
  }

  // ---------------------------------------------------------------- design rule checks
  // The checks cut copper by board region and by bend zone; none of them goes by a midpoint or a bounding box.
  // A shape is an extracted feature's core (a point, a segment or a polygon) grown by a radius.
  const sides = P => P.length < 3 ? [[P[0], P[P.length - 1]]] : P.map((p, i) => [P[(i || P.length) - 1], p]);
  // Distance between two cores, 0 where they overlap.
  function gap(P, Q) {
    if (Q.length > 2 && inside(P[0], Q) || P.length > 2 && inside(Q[0], P)) return 0;
    let d = Infinity;
    const qs = sides(Q);
    for (const [a, b] of sides(P)) for (const [c, e] of qs) if (!(d = Math.min(d, segSegDist(a, b, c, e)))) return 0;
    return d;
  }
  // Does a shape reach into P (a polygon or a segment), more than touching it or following its edge?
  function meets(core, rad, P) {
    if (rad > TOUCH) return P.length > 2 && inside(core[0], P) || core.length > 2 && inside(P[0], core) ||
      near(P, box(core), rad, (j, i) => sides(core).some(([a, b]) => segSegDist(a, b, P[j], P[i]) < rad - TOUCH));
    if (P.length < 3) return core.length > 2 && !!segInside(P[0], P[1], core);
    return core.length === 1 ? strictlyInside(core[0], P) : core.length === 2 ? !!segInside(core[0], core[1], P) : areaOverlap(core, P);
  }
  const pieces = f => f.pieces || [f];
  // Every stroke of copper as {of (its first feature), points, width, box}: tracks, and lines and arcs drawn on the
  // board or in a footprint.
  function copperPaths(geo) {
    const out = [];
    let last = null;
    for (const f of geo.copper) {
      if (f.kind !== "track" && f.kind !== "arc" || f.core.length !== 2) continue;
      if (last?.of.obj !== f.obj) {out.push(last = {of:f, points:[f.core[0], f.core[1]], width:2 * f.radius, box:f.box}); continue;}
      last.points.push(f.core[1]);
      const a = last.box, b = f.box;
      last.box = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
    }
    return out;
  }
  // The stretch of segment pq in a bend zone, as parameters along pq, or null (Liang-Barsky in the bend's frame).
  function zoneSpan(p, q, b) {
    const {direction:d, normal:n, length} = b.axis, hw = b.width / 2, x = p[0] - b.a[0], y = p[1] - b.a[1], ex = q[0] - p[0], ey = q[1] - p[1];
    const clip = (at, by, min, max, span) => {
      if (Math.abs(by) < EPS) return at < min || at > max ? null : span;
      const s = (min - at) / by, t = (max - at) / by, lo = Math.max(span[0], Math.min(s, t)), hi = Math.min(span[1], Math.max(s, t));
      return hi > lo ? [lo, hi] : null;
    };
    const across = clip(x * n[0] + y * n[1], ex * n[0] + ey * n[1], -hw, hw, [0, 1]);
    return across && clip(x * d[0] + y * d[1], ex * d[0] + ey * d[1], 0, length, across);
  }
  // Pads as one body: the pads themselves and the straight outline around them.
  function bodyOf(pads) {
    const all = pads.flatMap(pieces), hull = globalThis.WaffleGeometry.convexHull(all.flatMap(q => q.core)), rad = Math.min(...all.map(q => q.radius));
    const padGap = P => Math.max(0, all.reduce((d, q) => Math.min(d, gap(q.core, P) - q.radius), Infinity));
    return {padGap, gap:P => Math.max(0, Math.min(padGap(P), gap(hull, P) - rad)), meets:P => meets(hull, rad, P) || all.some(q => meets(q.core, q.radius, P))};
  }
  // The stretches of a stiffener's outline with bare flex beyond them: where it ends at the board's edge, at a
  // cutout, at a rigid region or at another stiffener of its side, the board does not bend there.
  function freeEdges(R, s, cutouts) {
    const out = [], turn = Math.sign(area(s.points)) || 1;
    for (const [a, b] of sides(s.points)) {
      const len = dist(a, b), sb = box([a, b]), ts = [0, 1];
      if (len < TOUCH) continue;
      for (const g of R.regions) if (boxesMeet(sb, g.box)) cuts(a, b, g.points, ts);
      for (const h of cutouts) cuts(a, b, h, ts);
      ts.sort((x, y) => x - y);
      const at = t => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], away = [turn * (b[1] - a[1]) / len * 1e-3, -turn * (b[0] - a[0]) / len * 1e-3];
      for (let k = 1; k < ts.length; k++) {
        if ((ts[k] - ts[k - 1]) * len < TOUCH) continue;
        const m = at((ts[k] + ts[k - 1]) / 2), q = [m[0] + away[0], m[1] + away[1]];
        if (R.regionAt(q)?.flex && !cutouts.some(h => inside(q, h)) && !R.stiffeners.some(o => o !== s && o.side === s.side && inside(q, o.points))) out.push([at(ts[k - 1]), at(ts[k])]);
      }
    }
    return out;
  }
  // Where a path runs through a bend zone more than tolerance degrees from perpendicular to the bend line, at its
  // worst: {off, crosses: the bend line itself, at}, or null.
  function misdirected(points, b, tolerance) {
    let worst = null;
    for (let n = 1; n < points.length; n++) {
      const p = points[n - 1], q = points[n], len = dist(p, q);
      if (!(len > EPS)) continue;
      const off = Math.asin(Math.min(1, Math.abs((q[0] - p[0]) * b.axis.direction[0] + (q[1] - p[1]) * b.axis.direction[1]) / len)) / DEG;
      if (off <= tolerance + 1e-6 || worst && off <= worst.off) continue;
      const span = zoneSpan(p, q, b);
      if (!span || (span[1] - span[0]) * len < 1e-3) continue;
      const c = cross(p, q, b.a, b.b), m = c ? c.t : (span[0] + span[1]) / 2;
      worst = {off, crosses:!!c, at:[p[0] + (q[0] - p[0]) * m, p[1] + (q[1] - p[1]) * m]};
    }
    return worst;
  }
  // The spot of segment ab nearest to a polygon: where it first enters, else the closest point.
  function nearestSpot(a, b, P) {
    if (inside(a, P)) return a;
    let best = null;
    for (const [c, d] of sides(P)) best = globalThis.WaffleGeometry.closestSegments(a, b, c, d, best);
    return best.pa;
  }
  // A finding names what it is about, for waivers (drc-findings.js): `check` is the question asked, `also` the objects
  // beside `id` its answer depends on, `place` tells apart the findings one check can make on them, and `measured` is the
  // value behind a finding that is told in words.
  const elsewhere = ([, ...more]) => more.length ? "; also in " + more.map(g => g.name).join(", ") : "";
  // Called by WaffleRules.drc with api = {model (the resolved regions), geo, paths (copperPaths), active(type), first(type, o), flag(rule, v), notes}.
  const CONNECTOR = /^(J|P|CN|CON|X|FPC)\d/i;
  const check = (doc, defs, api) => indexed(() => checkBoard(doc, defs, api));
  function checkBoard(doc, defs, api) {
    const R = api.model ?? regionsResolved(doc, defs);
    if (!R.flexBoard) return;
    const {geo, paths, active, first, least = v => v, flag, notes} = api, regs = R.regions, flexRegs = regs.filter(r => r.flex);
    const key = i => i === 0 ? "Top" : i === 127 ? "Bottom" : "Inner " + i;
    const {layerLabel, kit: {subjectNets}} = globalThis.WaffleRules, label = i => layerLabel(key(i));
    if (!R.coverage.ok) notes.push(coverageProblem(R));
    if (R.coverage.gone.length) notes.push("Outside the board outline and not checked: board region" + (R.coverage.gone.length === 1 ? " " : "s ") + R.coverage.gone.join(", ") + ".");
    if (R.skipped) notes.push("Saved without a usable shape and not checked: " + R.skipped + ".");
    for (const s of R.stiffeners) {const why = s.region == null && misplaced(s, outline(doc)); if (why) notes.push("Stiffener " + s.name + ": " + why + ".");}
    const masterCu = S().copperLayers(doc, defs), masterTop = S().copperIndex(masterCu[0]), masterBottom = S().copperIndex(masterCu.at(-1));
    // The pour polygons with an outline (a shelved one is no copper); every other copper object is in geo.copper.
    const polygons = () => doc.items.filter(p => p.kind === "polygon" && !p.cutout && !p.shelved && Array.isArray(p.points) && p.points.length >= 3 && Math.abs(area(p.points)) > EPS);
    // Region layer availability.
    if (active("flexLayers")) {
      const missing = regs.filter(r => r.copperIndex.size < masterCu.length);
      if (missing.length) {
        const gone = new Set(masterCu.map(k => S().copperIndex(k)).filter(i => missing.some(g => !g.copperIndex.has(i))));
        // All copper that is on one layer: tracks, lines, arcs, fills, regions, text and surface pads. A stroke
        // counts by its centre line, so one that ends at a region's edge or runs along it is fine.
        let last = null;
        const absent = f => {if (f) flag(f.r, {...f.v, also:R.saved(f.in.map(g => g.id)), place:f.place + f.in.map(g => g.id).sort().join(","), detail:f.v.detail + elsewhere(f.in)});};
        for (const f of geo.copper) {
          const li = f.span[0];
          if (li !== f.span[1] || !gone.has(li) || f.kind === "via" || f.kind === "pad" && f.drill > 0) continue;
          const stroke = f.kind === "track" || f.kind === "arc" || f.kind === "text";
          for (const g of missing) {
            if (g.copperIndex.has(li) || last?.obj === f.obj && last.in.includes(g) || !boxesMeet(f.box, g.box)) continue;
            const hit = pieces(f).find(q => meets(q.core, stroke && q.core.length < 3 ? 0 : q.radius, g.points));
            if (!hit) continue;
            if (last?.obj === f.obj) {last.in.push(g); continue;}
            const r = first("flexLayers", f);
            if (!r) break;
            absent(last);
            last = {obj:f.obj, r, in:[g], place:li + "|" + Waffle.inFootprint(f) + "|", v:{id:f.id, check:"copper", title:f.label + " in " + g.name, detail:"Layer " + label(li) + " does not exist in region " + g.name + " (" + g.stackName + ")", at:f.kind === "pad" ? f.at : hit.core.length === 2 && segInside(...hit.core, g.points) || hit.core[0], subject:subjectNets(f)}};
          }
        }
        absent(last);
        // A pour ends where its layer ends, whatever its outline: its copper is what is in a region. One that was
        // never poured, or whose copper cannot be read, has the outline alone.
        const poured = WaffleCopper.evaluated(doc), copper = WaffleCopper.regions(doc);
        const pourIn = (poly, pb, g) => {
          if (poured.has(poly.id)) try {return copper.some(c => c.polygon === poly.id && copperIn(c, g.points, g.box));} catch {/* silent: probe (the outline answers below) */}
          return boxesMeet(pb, g.box) && areaOverlap(poly.points, g.points);
        };
        for (const poly of polygons()) {
          const li = S().copperIndex(poly.layer);
          if (!gone.has(li)) continue;
          const pb = box(poly.points);
          for (const g of missing) {
            if (g.copperIndex.has(li) || !pourIn(poly, pb, g)) continue;
            const r = first("flexLayers", {net:poly.net || "", layer:poly.layer, span:[li, li]});
            if (r) flag(r, {id:poly.id, check:"pour", also:R.saved([g.id]), place:g.id + "|" + li, title:"Polygon " + (poly.name || poly.id) + " in " + g.name, detail:"Pour layer " + label(li) + " does not exist in region " + g.name, at:poly.points[0]});
          }
        }
      }
    }
    // Vias and plated holes in flex or near bends. A hole without plating has no barrel to crack: fabricators ask
    // for none of their own and use such holes to relieve tears.
    if (active("flexVias")) for (const h of geo.holes) {
      if (h.what === "Pad" && !h.plated) continue;
      const r = first("flexVias", h);
      if (!r) continue;
      let maxBdDia = 0;
      if (h.item?.backdrill) {
        const a = h.item.fromLayer ? S().copperIndex(h.item.fromLayer) : masterTop;
        const b = h.item.toLayer ? S().copperIndex(h.item.toLayer) : masterBottom;
        const lo = Math.min(a, b), hi = Math.max(a, b);
        const inCu = masterCu.map(k => S().copperIndex(k)).filter(i => i >= lo && i <= hi);
        for (const bd of globalThis.Waffle.backdrillsOf(h.item)) {
          const stop = S().copperIndex(bd.toLayer);
          if (stop < lo || stop > hi) continue;
          if (inCu.some(i => bd.side === "bottom" ? i > stop : i < stop)) {
            const d = bd.diameter > 0 ? bd.diameter : (h.item.drill || 0) + 0.2;
            if (d > maxBdDia) maxBdDia = d;
          }
        }
      }
      const holeR = Math.max(h.radius || 0, maxBdDia / 2);
      // The land (hole plus annular ring) or back-drill bore reaching into flex counts, not only the centre.
      const rad = Math.max(holeR, (h.radius || 0) + (h.ring > 0 ? h.ring : 0)), at = R.regionAt(h.at), g = at?.flex ? at : flexRegs.find(f => boxesMeet(h.box, f.box, rad) && meets(h.core, rad, f.points));
      if (g?.flex && bansVias(R, r)) {flag(r, {id:h.id, check:"inside", also:R.saved([g.id]), place:g.id + "|" + Waffle.inFootprint(h), title:h.what + " hole " + h.label, detail:"Plated hole " + (inside(h.at, g.points) ? "inside" : "overlapping") + " flex region " + g.name, at:h.at, subject:subjectNets(h)}); continue;}
      for (const b of R.bends) {
        const d = gap(h.core, b.zone) - holeR;
        if (d < least(r.bendKeepout, EPS) - EPS) flag(r, {id:h.id, check:"bend", also:[b.id], place:Waffle.inFootprint(h), title:h.what + " hole " + h.label + " near " + b.name, what:"Distance to bend zone", actual:Math.max(0, d), required:r.bendKeepout, limit:"min", at:h.at, subject:subjectNets(h)});
      }
    }
    // The pads of each component, and each loose pad.
    const flip = side => side === "Top" ? "Bottom" : "Top", parts = new Map();
    if (active("stiffener") || active("bendKeepout") && R.bends.length) for (const p of geo.pads) {
      const owner = p.parent?.id || p.id, b = p.box, e = parts.get(owner);
      if (!e) {parts.set(owner, {id:owner, part:p.parent || null, box:b, pads:[p], label:p.parent ? "Component " + p.parent.ref : p.label}); continue;}
      e.box = [Math.min(e.box[0], b[0]), Math.min(e.box[1], b[1]), Math.max(e.box[2], b[2]), Math.max(e.box[3], b[3])];
      e.pads.push(p);
    }
    const center = b => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
    const zones = R.bends.map(b => box(b.zone));
    // Components and pads in bend zones.
    if (active("bendKeepout") && R.bends.length) {
      for (const e of parts.values()) {
        const r = first("bendKeepout", {net:"", component:e.part?.ref, span:[0, 127]});
        if (!r) continue;
        const pad = r.padKeepout ?? r.keepout, k = e.part ? r.keepout : pad;
        for (let i = 0; i < zones.length; i++) {
          if (!boxesMeet(e.box, zones[i], Math.max(k, pad))) continue;
          const b = R.bends[i], body = e.body ??= bodyOf(e.pads), whole = body.meets(b.zone) || body.gap(b.zone) < least(k, EPS) - EPS;
          if (whole || body.padGap(b.zone) < least(pad, EPS) - EPS) flag(r, {id:e.id, check:whole ? "part" : "pad", also:[b.id], title:e.label + " in bend zone " + b.name,
            measured:{actual:!whole ? body.padGap(b.zone) : body.meets(b.zone) ? 0 : body.gap(b.zone), required:whole ? k : pad, limit:"min"}, detail:[(e.part && whole ? "Component" : "Pad") + " within ", whole ? k : pad, " of the ", Waffle.units.length(b.width, 2, "0"), " bend zone"], at:center(e.box)});
        }
      }
    }
    // Copper crossing or following a bend at an angle, and sharp corners in flex.
    if (active("bendCrossing")) for (const t of paths) {
      if (t.points.length < 3 && !zones.some(z => boxesMeet(t.box, z))) continue;
      const {id, label} = t.of, r = first("bendCrossing", t.of);
      if (!r) continue;
      for (const [k, b] of R.bends.entries()) {
        if (!boxesMeet(t.box, zones[k])) continue;
        const worst = misdirected(t.points, b, r.tolerance);
        if (worst) flag(r, {id, check:"angle", also:[b.id], place:Waffle.inFootprint(t.of), measured:{actual:worst.off, required:r.tolerance, limit:"max", unit:"°"}, title:label + (worst.crosses ? " across " : " along ") + b.name, detail:(worst.crosses ? "Crosses the bend line " : "Runs in the bend zone ") + worst.off.toFixed(1) + "° from perpendicular (limit " + r.tolerance + "°)", at:worst.at});
      }
      // The sharpest corner of the track in each flex region.
      const sharpest = new Map();
      if (r.cornerAngle > 0 && flexRegs.length) for (let n = 1; n + 1 < t.points.length; n++) {
        const a = t.points[n - 1], m = t.points[n], c = t.points[n + 1];
        const u = [m[0] - a[0], m[1] - a[1]], v = [c[0] - m[0], c[1] - m[1]], lu = Math.hypot(...u), lv = Math.hypot(...v);
        if (!(lu > EPS && lv > EPS)) continue;
        const turn = Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (lu * lv)))) / DEG;
        if (turn < r.cornerAngle - 1e-6) continue;
        const g = R.regionAt(m);
        if (g?.flex && !(sharpest.get(g)?.turn >= turn - 1e-6)) sharpest.set(g, {turn, at:m});
      }
      for (const [g, {turn, at}] of sharpest) flag(r, {id, check:"corner", also:R.saved([g.id]), place:g.id + "|" + Waffle.inFootprint(t.of), measured:{actual:turn, required:r.cornerAngle, limit:"max", unit:"°"}, title:label + " corner in " + g.name, detail:"Warning: " + turn.toFixed(0) + "° corner in a flex region; prefer curved (arc) routing", at, severity:"warning", warning:true});
    }
    // Minimum bend radius (IPC-2223), in every flex region the bend zone reaches.
    if (active("bendRadius")) for (const b of R.bends) {
      const r = first("bendRadius", {net:"", span:[0, 127]});
      if (!r) break;
      const zb = zones[R.bends.indexOf(b)], reg = regs.find(x => x.id === b.region), bent = flexRegs.filter(g => g === reg || boxesMeet(zb, g.box) && areaOverlap(b.zone, g.points));
      const say = (g, check, v) => flag(r, {id:b.id, check, also:R.saved([g.id]), place:g.id, title:bendLabel(b.name), ...v});
      if (reg && !reg.flex) {say(reg, "rigid", {detail:"Bend line in rigid region " + reg.name + " (" + reg.stackName + ")", at:mid(b.a, b.b)}); continue;}
      const rigidHit = regs.filter(g => !g.flex && boxesMeet(box([b.a, b.b]), g.box) && segInside(b.a, b.b, g.points));
      for (const g of rigidHit) say(g, "rigid", {detail:"Bend line runs into rigid region " + g.name + " (" + g.stackName + ")", at:segInside(b.a, b.b, g.points)});
      if (!bent.length && !rigidHit.length) notes.push("Bend line " + b.name + " is outside every board region.");
      for (const g of bent) {
        const at = g === reg ? mid(b.a, b.b) : nearestSpot(b.a, b.b, g.points);
        const n = g.copper.length, need = minBendRadius(g.thickness, n, b.dynamic, r), turn = Math.abs(b.angle) * DEG;
        // A bend zone narrower than the radius needs bends the board tighter than the radius entered.
        const held = turn ? Math.max(0, b.width / turn - g.thickness / 2) : Infinity, tight = g === reg && held + 1e-6 < b.radius, actual = g === reg ? Math.min(b.radius, held) : b.radius;
        if (actual + 1e-6 < least(need.radius, 1e-6)) say(g, "radius", {title:[bendLabel(b.name), tight ? [" (", Waffle.units.length(b.width, 2, "0"), " zone)"] : "", " in " + g.name + " (" + (b.dynamic ? "dynamic" : "static") + ", " + n + " layer" + (n === 1 ? "" : "s") + ", " + need.ratio + "x ", Waffle.units.length(g.thickness, 3, "0"), ")"], what:"Inside bend radius", actual, required:need.radius, limit:"min", at});
        if (b.dynamic && n > 2) say(g, "dynamic", {title:bendLabel(b.name) + " in " + g.name, detail:"Warning: dynamic flexing of " + n + " copper layers is not recommended (IPC-2223)", at, measured:{actual:n, required:2, limit:"max", unit:"layers"}, severity:"warning", warning:true});
      }
    }
    // Solid copper in flex.
    if (active("flexCopper") && flexRegs.length) {
      const solid = "solid copper in a flex region; ", advice = "use a hatched pour for flexibility";
      const report = (r, id, check, where, name, why, at) => flag(r, {id, check, also:R.saved(where.map(g => g.id)), place:where.map(g => g.id).sort().join(","), title:name + " in " + where[0].name, detail:"Warning: " + why + advice + elsewhere(where), at, severity:"warning", warning:true});
      // A hatched pour that was poured solid (too many hatch openings) is
      // solid copper: check the poured regions, not only the setting.
      const fellBack = new Set(WaffleCopper.regions(doc).filter(p => p?.hatchSkipped && p.polygon != null).map(p => p.polygon));
      for (const poly of polygons()) {
        if (poly.fillMode === "hatched" && !fellBack.has(poly.id)) continue;
        const li = S().copperIndex(poly.layer), r = first("flexCopper", {net:poly.net || "", layer:poly.layer, span:[li, li]});
        if (!r || !r.requireHatch) continue;
        const pb = box(poly.points), where = flexRegs.filter(g => g.copperIndex.has(li) && boxesMeet(pb, g.box) && areaOverlap(poly.points, g.points));
        if (where.length) report(r, poly.id, poly.fillMode === "hatched" ? "filled" : "solid", where, "Polygon " + (poly.name || poly.id), poly.fillMode === "hatched" ? "hatched pour was poured solid (too many hatch openings); " : solid, poly.points[0]);
      }
      // Regions and fills drawn on the board. A teardrop belongs to its pad, and a footprint's copper is its pads'.
      let done = null;
      for (const f of geo.copper) {
        if (f.obj === done || f.kind !== "region" && f.kind !== "fill" || f.parent || f.teardrop) continue;
        const where = flexRegs.filter(g => boxesMeet(f.box, g.box) && g.copper.some(k => (i => i >= f.span[0] && i <= f.span[1])(S().copperIndex(k))) && pieces(f).some(q => meets(q.core, q.radius, g.points)));
        const r = where.length && first("flexCopper", f);
        if (!r?.requireHatch) continue;
        report(r, f.id, "solid", where, f.label, solid, f.at ?? f.core[0]);
        done = f.obj;
      }
      for (const g of flexRegs) {
        const r = first("flexCopper", {net:"", span:[0, 127]});
        if (!r?.requireHatch) break;
        for (const l of g.layers) if (l.type === "Plane") flag(r, {id:R.saved([g.id])[0], check:"plane", place:l.key, title:"Region " + g.name, detail:"Warning: plane layer " + l.name + " is solid copper in flex region " + g.name + "; make it a hatched signal layer", at:g.points[0], severity:"warning", warning:true});
      }
    }
    // Stiffeners and components. A surface pad needs its own side free and its stiffener behind it. A through-hole
    // part is soldered from the far side, so its stiffener lies under the part and must leave the far side free.
    if (active("stiffener")) {
      const cutouts = R.stiffeners.length ? holes(doc) : [], edges = new Map(), edgesOf = s => edges.get(s) || edges.set(s, freeEdges(R, s, cutouts)).get(s);
      for (const e of parts.values()) {
        const near = R.stiffeners.filter(s => boxesMeet(e.box, s.box));
        if (!near.length && !(e.part && flexRegs.some(g => boxesMeet(e.box, g.box)))) continue;
        const r = first("stiffener", {net:"", component:e.part?.ref, span:[0, 127]});
        if (!r) continue;
        const own = e.part?.layer === "Bottom" ? "Bottom" : "Top", sideOf = p => p.span[0] === 127 ? "Bottom" : p.span[1] === 0 ? "Top" : own;
        const smd = e.pads.filter(p => !(p.drill > 0)), through = !smd.length && e.pads.some(p => p.plated);
        // The side the part sits on: its surface pads', or the part's own.
        const side = smd.length && smd.every(p => sideOf(p) === sideOf(smd[0])) ? sideOf(smd[0]) : own, back = smd.length ? flip(side) : e.part ? side : null;
        const c = center(e.box), body = e.body ??= bodyOf(e.pads);
        const say = (check, o, v) => flag(r, {id:e.id, check, also:R.saved([o.id]), place:o.id, at:c, ...v});
        let reported = false, backed = false;
        for (const s of near) {
          const on = " " + s.side.toLowerCase() + " stiffener " + s.name, facing = smd.filter(p => sideOf(p) === s.side);
          if (facing.length ? bodyOf(facing).meets(s.points) : through && s.side !== back && back && body.meets(s.points)) {
            say("side", s, {title:e.label + " on " + s.name, detail:facing.length ? (e.part ? "Component" : "Pad") + " on the same side as the" + on : "The" + on + " covers the solder side of a through-hole part; put it on the component side"});
            reported = true; continue;
          }
          if (back && s.side !== back || !body.meets(s.points)) continue;
          backed = true;
          const over = edgesOf(s).some(q => body.meets(q));
          if (over && e.part) {say("edge", s, {title:e.label + " at " + s.name, detail:"Warning: component straddles the stiffener edge; solder joints see the bend stress", severity:"warning", warning:true}); reported = true; continue;}
          const beyond = r.padMargin > 0 ? over ? 0 : edgesOf(s).reduce((d, q) => Math.min(d, body.padGap(q)), Infinity) : Infinity;
          if (beyond < least(r.padMargin, EPS) - EPS) {say("margin", s, {title:e.label + " at " + s.name, what:"Stiffener beyond the pads", actual:beyond, required:r.padMargin, limit:"min"}); reported = true;}
        }
        if (reported || backed || !e.part) continue;
        const across = [true, false].map(flex => regs.find(g => g.flex === flex && boxesMeet(e.box, g.box) && body.meets(g.points)));
        if (across[0] && across[1]) {say("border", across[0], {also:R.saved(across.map(g => g.id)), title:e.label + " across " + across[1].name + " and " + across[0].name,
          detail:"Warning: component lies across the border of a rigid and a flex region; its solder joints see the bend stress. Move it onto one of them", severity:"warning", warning:true}); continue;}
        if (!r.requireBacking) continue;
        // (A pad or via with lands of its own on several layers is one.)
        const connector = CONNECTOR.test(e.part.ref || ""), count = new Set(e.pads.map(p => p.obj)).size, g = (connector || count >= r.minPads) && flexRegs.find(g => boxesMeet(e.box, g.box) && body.meets(g.points));
        if (g) say("backing", g, {title:e.label + " in " + g.name, detail:"Warning: " + (connector ? "connector" : count + "-pad component") + " in flex without a " + back.toLowerCase() + " stiffener " + (through ? "under" : "behind") + " it", severity:"warning", warning:true});
      }
    }
  }

  // ---------------------------------------------------------------- fabrication layers
  const flat = pts => pts.flatMap(p => [p[0], p[1]]);
  // Coverlay pad openings grow by the Flex Construction rule's expansion.
  const coverlayGrowth = (doc, project) => globalThis.WaffleRules?.query?.(doc, "flexBuild", {}, {project})?.coverlayExpansion ?? 0.1;
  // The openings in one side's coverlay: every pad and every via that is not covered, grown by the rule, and the
  // artwork on that side's solder mask layer (a filled shape makes a custom or ganged opening, a line is cut in
  // pieces along its length). Artwork in a footprint always opens the coverlay. Artwork drawn on the board does
  // where no region gets a solder mask on that side (`masked`), so the layer has only the coverlay to describe; beside
  // a solder mask it describes that mask, which is often opened over the whole flex to keep it off.
  // [{poly, at, id, label, net, region, drawn}]: region is the one with coverlay under its centre, or else one it reaches
  // into. An opening cuts every coverlay it covers. `options.skipped(id)` hears of the text that is not cut into a
  // coverlay, and `options.kept(id)` of the board's artwork over a coverlay it does not open.
  function coverlayOpenings(doc, defs, side, options = {}) {
    const R = regionsResolved(doc, defs), regs = R.regions.filter(g => g.coverlay[side]), out = [];
    if (!regs.length) return out;
    const grow = options.expansion ?? coverlayGrowth(doc, options.project), L = WaffleResolvedLand, PCB = WafflePCBAppearance, M = WaffleMaskOpenings, film = side + " mask";
    const rules = M.rulesFor(doc, options.project), solder = R.regions.some(g => masked(g, side));
    const add = (poly, at, id, label, drawn = false, cuts = true, net = "") => {
      const b = box(poly), near = regs.filter(g => boxesMeet(b, g.box)), region = near.find(g => inside(at, g.points)) || near.find(g => areaOverlap(poly, g.points));
      if (region) if (cuts) out.push({poly, at, id, label, net, region, drawn}); else options.kept(id);
    };
    const addLand = (land, parent, id, label, net, drawn, cuts) => {
      if (!land || !(land.w > 0 && land.h > 0)) return;
      const {at, angle, mirror} = L.place(land, parent), frame = {x:at[0], y:at[1], angle, mirror};
      add(WaffleLandContours.outline(land).map(q => Waffle.world(q, frame)), at, id, label, drawn, cuts, net);
    };
    const C = WaffleGeometryCurves, addInk = (s, frame, id, label, cuts) => C.artworkInk(s, s.width > 0 ? s.width : frame ? 0.15 : 0.18, ink => {
      // A full turn is cut as two halves: neither has a hole.
      const pieces = ink.kind === "region" ? ink.islands : C.strokePieces({...ink, centerline:ink.centerline.flatMap(e => Math.abs(e.sweep) >= 360 ? [{...e, sweep:180}, {...e, start:e.start + 180, sweep:180}] : [e])}, 0.005);
      for (const {outer} of C.placeArea(pieces, frame)) {
        const poly = C.project(outer, 0.005, {closed:true}).slice(0, -1), b = box(poly);
        if (poly.length >= 3) add(poly, [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], id, label, true, cuts);
      }
    });
    const addShape = (s, layer, part, id, label) => {
      if (s.keepout || s.cutout) return;
      const frame = part && C.artworkFrame(part);
      for (const o of PCB.traceOpenings(s, layer)) if (o.layer === film) addInk(o, frame, id, label);
      const cuts = !!part || !solder;
      if (layer !== film || C.artworkPolarity(s) === "clear" || !cuts && !options.kept) return;
      if (s.text == null) addInk(s, frame, id, label, cuts); else if (cuts) options.skipped?.(id);
    };
    const addPad = (p, parent) => {
      const layer = WaffleLayers.padLayer(parent, p), id = parent?.id || p.id, via = p.kind === "via", label = (via ? "Via " : "Pad ") + (parent ? (parent.ref || parent.id) + "-" : "") + (p.number || p.id), net = PCB.padNet(p, parent);
      if (layer === film && !p.drill) {if (parent || !solder || options.kept) addLand(L.geometry(p), parent, id, label, net, true, !!parent || !solder); return;}
      if (!via && !M.padFaces(layer, p.drill, WaffleLayers.index(layer) >= 0).includes(side)) return;
      for (const {mask, land} of M.maskSeeds(p, parent, [side], rules)) if ((land.min || p.drill > 0) && !M.decide(mask, M.DEFAULTS).covered) addLand(WaffleLandContours.expand(land, grow), parent, id, label, net);
    };
    for (const i of doc.items) {
      if (i.kind === "pad" || i.kind === "via") addPad(i, null);
      else if (i.kind === "part") {
        const fp = Waffle.placedFootprint(defs, i, doc);
        for (const p of fp?.pads || []) addPad(p, i);
        for (const s of fp?.shapes || []) addShape(s, WaffleLayers.shapeLayer(i, s), i, i.id, "Opening in " + (i.ref || i.id));
      } else if (i.kind === "graphic" || i.kind === "track" || i.kind === "label") addShape(i, i.layer, null, i.id, "Opening " + (i.name || i.id));
    }
    return out;
  }
  // A region's coverlay with its openings cut out: [{outline, holes}]. Openings may overlap (a ganged opening over its
  // pads) or cross the region edge, so they are cut together, all wound one way: a mirrored part's pad would otherwise
  // cancel an opening over it.
  const wind = ring => area(ring) > 0 ? ring : ring.slice().reverse();
  const cutCoverlay = (g, openings) => WafflePolygonPour.boolean([[g.points], openings.filter(o => boxesMeet(box(o.poly), g.box)).map(o => wind(o.poly))], w => w[0] !== 0 && w[1] === 0, 1e6);
  // The part of a region's coverlay its openings leave, when that is less than BARE of it, or else null.
  const BARE = 0.25;
  function bareCoverlay(g, openings, pieces = null) {
    const whole = Math.abs(area(g.points));
    if (!(whole > 0) || openings.reduce((sum, o) => boxesMeet(box(o.poly), g.box) ? sum + Math.abs(area(o.poly)) : sum, 0) < whole * (1 - BARE)) return null;
    const left = (pieces || cutCoverlay(g, openings)).reduce((sum, p) => sum + Math.abs(area(p.outline)) - p.holes.reduce((h, q) => h + Math.abs(area(q)), 0), 0) / whole;
    return left < BARE ? left : null;
  }
  const REGION_DRAWING = "Rigid-flex regions";
  // The mechanical layer the fabrication outputs and the Altium export draw the regions and bend lines on: 15, or the next one that is
  // not taken(n). A format with fewer layers gives its highest, and the drawing then takes a free one below 15.
  function drawingNumber(taken, highest = Infinity) {
    let n = 15;
    while (taken(n)) n++;
    if (n > highest) for (let k = 14; k > 1; k--) if (!taken(k)) return k;
    return n;
  }
  // File name and X2 function of a coverlay or stiffener film ("Top coverlay" … "Bottom stiffener") or of
  // the region drawing, which is written as mechanical layer `number` (drawingNumber).
  function filmLayer(key, number = 15) {
    if (key === REGION_DRAWING) return {key, ext:"GM" + number, title:"Mechanical " + number + " (board regions and bend lines)", group:"Rigid-flex", fileFunction:"OtherDrawing,BoardRegions", polarity:"Positive"};
    const [side, kind] = key.split(" "), title = kind === "coverlay" ? "Coverlay" : "Stiffener";
    return {key, ext:(kind === "coverlay" ? "GC" : "GST") + side[0], title:side + " " + title, group:"Rigid-flex", fileFunction:"Other," + title + (side === "Top" ? "Top" : "Bot"), polarity:"Positive"};
  }
  // Whether a region's stack names a solder mask on a side, and whether that face gets one: a rigid stack that
  // names neither mask nor coverlay takes the usual mask.
  function namesMask(g, side) {
    const cu = g.layers.map(isCopper);
    return (side === "Top" ? g.layers.slice(0, cu.indexOf(true)) : g.layers.slice(cu.lastIndexOf(true) + 1)).some(l => l.type === "Solder Mask");
  }
  const masked = (g, side) => namesMask(g, side) || !g.flex && !g.coverlay[side];
  const flipped = (side, mirror) => mirror ? side === "Top" ? "Bottom" : "Top" : side;
  // The side a bend folds the board to: positive angles fold toward the top (flex-fold.js).
  const foldSide = (b, mirror) => flipped(b.angle < 0 ? "Bottom" : "Top", mirror).toLowerCase();
  const number3 = v => (+v).toFixed(3).replace(/\.?0+$/, "");
  const stiffenerText = (s, mirror) => flipped(s.side, mirror).toLowerCase() + " side, " + (s.material || "material not set") + ", " + number3(s.thickness) + " mm";
  // The angle of text along a direction, read from the bottom or the right: -90 to below 90.
  function upright(dx, dy) {
    const angle = Math.atan2(dy, dx) / DEG;
    return angle < -90 - EPS ? angle + 180 : angle >= 90 - EPS ? angle - 180 : angle;
  }
  // The labels on the region drawing, each clear of the others and of the bend lines: [{text, at, angle,
  // size}], with `at` the middle of the text in the stroke font, whose characters are as wide as high.
  // A label takes the longest of its texts that has room; the notes (fabNotes) give the rest.
  // Stiffeners are S1, S2, … in both. In a panel, `mirror` tells that the board lies bottom side up and `place` maps
  // its points; labels stay readable from the bottom or the right. `board` goes before the region names. `avoid`: boxes to keep clear of.
  function drawingLabels(R, {mirror = false, place = null, board = "", avoid = []} = {}) {
    const out = [], taken = [...avoid], clear = b => !taken.some(t => b[0] < t[2] && t[0] < b[2] && b[1] < t[3] && t[1] < b[3]);
    const along = (a, b, half) => {
      const n = Math.max(1, Math.ceil(dist(a, b) / half));
      return Array.from({length:n + 1}, (_, k) => {const x = a[0] + (b[0] - a[0]) * k / n, y = a[1] + (b[1] - a[1]) * k / n; return [x - half, y - half, x + half, y + half];});
    };
    const put = (text, at, angle, size, boxes) => {out.push({text, at, angle, size}); taken.push(...boxes);};
    for (const b of R.bends) taken.push(...along(b.a, b.b, 0.4), ...along(b.zone[0], b.zone[1], 0.1), ...along(b.zone[3], b.zone[2], 0.1));
    for (const b of R.bends) {
      const [dx, dy] = b.axis.direction, n = b.axis.normal, m = mid(b.a, b.b);
      const text = [b.name + ": " + Math.abs(b.angle) + " deg to the " + foldSide(b, mirror) + ", R" + number3(b.radius), b.name + " to the " + foldSide(b, mirror), b.name].find((t, i) => i === 2 || Array.from(t).length * 0.8 <= b.axis.length);
      const size = Math.min(0.8, Math.max(0.5, b.axis.length / Array.from(text).length));
      const angle = upright(dx, dy), half = Array.from(text).length * size / 2;
      const spots = [1, -1].map(sign => {
        const off = sign * (b.width / 2 + 0.9), c = [m[0] + n[0] * off, m[1] + n[1] * off];
        return {at:c, boxes:along([c[0] - dx * half, c[1] - dy * half], [c[0] + dx * half, c[1] + dy * half], size / 2)};
      });
      const spot = spots.find(s => s.boxes.every(clear)) || spots[0];
      put(text, spot.at, angle, size, spot.boxes);
    }
    // The free place nearest the middle of a shape, level or upright.
    const fit = (texts, shape, size) => {
      const b = box(shape), c = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], STEPS = 8;
      for (const text of texts) for (const angle of [0, -90]) {
        const long = Array.from(text).length * size / 2 + size / 2, w = angle ? size * 0.7 : long, h = angle ? long : size * 0.7, room = [(b[2] - b[0]) / 2 - w, (b[3] - b[1]) / 2 - h];
        if (room[0] < 0 || room[1] < 0) continue;
        const spots = [];
        for (let i = -STEPS; i <= STEPS; i++) for (let j = -STEPS; j <= STEPS; j++) spots.push([room[0] * i / STEPS, room[1] * j / STEPS]);
        spots.sort((p, q) => Math.hypot(...p) - Math.hypot(...q));
        for (const [x, y] of spots) {
          const m = [c[0] + x, c[1] + y], f = [m[0] - w, m[1] - h, m[0] + w, m[1] + h];
          if (clear(f) && [m, [f[0], f[1]], [f[2], f[1]], [f[2], f[3]], [f[0], f[3]]].every(p => inside(p, shape))) return put(text, m, angle, size, [f]);
        }
      }
      const text = texts.at(-1), half = Array.from(text).length * size / 2;
      put(text, c, 0, size, [[c[0] - half, c[1] - size / 2, c[0] + half, c[1] + size / 2]]);
    };
    R.stiffeners.forEach((s, i) => fit(["S" + (i + 1) + " " + flipped(s.side, mirror).toLowerCase() + " " + number3(s.thickness) + " mm", "S" + (i + 1)], s.points, 0.8));
    for (const s of R.stiffeners) if (s.region == null) s.points.forEach((p, i) => taken.push(...along(p, s.points[(i + 1) % s.points.length], 0.1)));
    for (const g of R.regions) fit([[board, g.name, "·", g.stackName], [board, g.name], [board || g.name]].map(t => t.filter(Boolean).join(" ")), g.points, 1);
    if (place) for (const l of out) {
      const a = place(l.at), b = place([l.at[0] + Math.cos(l.angle * DEG), l.at[1] + Math.sin(l.angle * DEG)]);
      l.at = a; l.angle = upright(b[0] - a[0], b[1] - a[1]);
    }
    return out;
  }
  // What is wrong with the regions as a cover of the board, "" when every part of it has one region.
  function coverageProblem(R) {
    const c = R.coverage;
    return c.ok ? "" : ["Board regions cover ", Waffle.units.area(c.regionArea), " of a ", Waffle.units.area(c.boardArea), " outline" + (c.overlaps ? ", " + c.overlaps + " overlapping pair" + (c.overlaps === 1 ? "" : "s") : "") + (c.outside ? ", " + c.outside + " outside the outline" : "") + "; split the outline so every area has one region."];
  }
  // Gerber layers for coverlay, stiffeners and the region drawing. Returns
  // null for a board without flex data. Features use the fab-outputs feature
  // records ({t:"pour"|"region"|"stroke", ...}). exposed: for each side, what is open where the region has no
  // solder mask (regions without a coverlay, marked bare, and the openings of the others), as mask film features. Regions
  // can overlap: fab-outputs.js exposedAt asks which one holds a point. coverOpenings:
  // the same, for the sides no region has a solder mask on. resolved: regionsResolved.
  function fabLayers(doc, defs, opts = {}) {
    const R = regionsResolved(doc, defs), out = [], warnings = [], coverOpenings = {}, exposed = {}, text = new Set(), kept = new Set(), thin = [];
    for (const side of ["Top", "Bottom"]) {
      const regs = R.regions.filter(g => g.coverlay[side]), bare = R.flexBoard && !R.regions.some(g => masked(g, side));
      if (!regs.length && R.regions.every(g => masked(g, side))) continue;
      const openings = coverlayOpenings(doc, defs, side, {project:opts.project, skipped:id => text.add(id), kept:id => kept.add(id)});
      const open = [...R.regions.filter(g => !g.coverlay[side] && !masked(g, side)).map(g => ({t:"region", points:g.points, bare:true})), ...openings.filter(o => !masked(o.region, side)).map(o => ({t:"region", points:o.poly}))];
      if (open.length) exposed[side] = open;
      if (bare) coverOpenings[side] = open;
      if (!regs.length) continue;
      const features = regs.flatMap(g => {
        const pieces = cutCoverlay(g, openings), left = bareCoverlay(g, openings, pieces);
        if (left != null) thin.push(g.name + " " + side.toLowerCase() + " " + Math.round(left * 100) + "%");
        return pieces;
      }).map(p => ({t:"pour", fn:null, rings:[p.outline, ...p.holes].map(flat)}));
      out.push({...filmLayer(side + " coverlay"), features, openings});
    }
    if (thin.length) warnings.push("Openings remove most of the coverlay. What is left: " + thin.join(", ") + ". Make the shapes on the solder mask layer or the pads there smaller, or take the coverlay out of the region's stack.");
    if (kept.size) warnings.push("The coverlay stays closed under " + kept.size + " shape" + (kept.size === 1 ? "" : "s") + " drawn on a solder mask layer: beside a solder mask, that layer opens the mask only. To open the coverlay, use a pad, or a footprint with a shape on its solder mask layer.");
    if (text.size) warnings.push("Text on a solder mask layer is not cut into the coverlay (" + text.size + " object" + (text.size === 1 ? "" : "s") + ").");
    for (const side of ["Top", "Bottom"]) {
      const list = R.stiffeners.filter(s => s.side === side);
      if (list.length) out.push({...filmLayer(side + " stiffener"), features:list.map(s => ({t:"region", fn:null, points:s.points, stiffener:{name:s.name, material:s.material, thickness:s.thickness}}))});
    }
    if (R.skipped) warnings.push("Saved without a usable shape and not plotted: " + R.skipped + ".");
    if (!R.flexBoard) return out.length || warnings.length ? {layers:out, regionAt:R.regionAt, notes:[], warnings, coverOpenings, exposed, resolved:R} : null;
    const uncovered = coverageProblem(R), gone = R.coverage.gone;
    if (uncovered) warnings.push(Waffle.units.sentence(uncovered));
    if (gone.length) warnings.push("Outside the board outline and not plotted: board region" + (gone.length === 1 ? " " : "s ") + gone.join(", ") + ".");
    const lines = [];
    for (const g of R.regions) lines.push({t:"stroke", points:[...g.points, g.points[0]], width:0.1, fn:null});
    for (const s of R.stiffeners) if (s.region == null) lines.push({t:"stroke", points:[...s.points, s.points[0]], width:0.1, fn:null});
    for (const b of R.bends) {
      const len = b.axis.length, dash = 1, gap = 0.6;
      for (let s = 0; s < len; s += dash + gap) {
        const e = Math.min(len, s + dash), d = b.axis.direction;
        lines.push({t:"stroke", points:[[b.a[0] + d[0] * s, b.a[1] + d[1] * s], [b.a[0] + d[0] * e, b.a[1] + d[1] * e]], width:0.15, fn:null});
      }
      for (const edge of [[b.zone[0], b.zone[1]], [b.zone[3], b.zone[2]]]) lines.push({t:"stroke", points:edge, width:0.05, fn:null});
    }
    out.push({...filmLayer(REGION_DRAWING, opts.drawing), features:lines, labels:drawingLabels(R)});
    return {layers:out, regionAt:R.regionAt, notes:fabNotes(doc, defs, R, opts.project, opts), warnings, coverOpenings, exposed, resolved:R};
  }
  // Rigid-flex fabrication notes (Readme, order notes and the region drawing): the build-up of each
  // substack in use, bend lines with radius, side, fold order and the minimum of the Bend Radius rule,
  // coverlay and stiffeners, and the construction rules the design was checked against.
  // options: drawing, the mechanical number of the region drawing; board, what a panel calls this
  // board in the heading; mirror, for a board that lies bottom side up in the panel.
  function fabNotes(doc, defs, R = regionsResolved(doc, defs), project = null, {drawing = 15, board = "", mirror = false} = {}) {
    if (!R.flexBoard) return [];
    const f = number3, lines = [(R.regions.every(g => g.flex) ? "FLEX" : "RIGID-FLEX") + " FABRICATION NOTES" + (board && " - " + board)], used = new Set(R.regions.map(g => g.stack)), ratios = bendRatios(doc, project);
    const sides = test => ["Top", "Bottom"].filter(s => R.regions.some(g => test(g, flipped(s, mirror)))), named = list => list.join(" and ").toLowerCase();
    const files = (list, ext) => list.map(s => ext + s[0]).join("/");
    // The file of each copper layer; on a board that lies bottom side up, the panel's layer it is plotted on.
    const keys = builtStack(doc, defs).layers.filter(isCopper).map(l => l.key);
    const file = l => isCopper(l) ? " (" + globalThis.WaffleLayers.copperExtension(keys[mirror ? keys.length - 1 - keys.indexOf(l.key) : keys.indexOf(l.key)]) + ")" : "";
    let n = 1;
    if (mirror) lines.push(n++ + ". This board lies bottom side up in the panel. The sides below are the sides of the panel.");
    for (const id of R.stacks) {
      if (!used.has(id)) continue;
      const g = R.regions.find(x => x.stack === id), names = R.regions.filter(x => x.stack === id).map(x => x.name).join(", ");
      lines.push(n++ + ". " + (g.flex ? "Flex" : "Rigid") + " build-up \"" + g.stackName + "\" (" + names + "): " + g.copper.length + " copper layer" + (g.copper.length === 1 ? "" : "s") + ", " + f(g.thickness) + " mm finished" + (g.stiffeners.length || R.stiffeners.some(s => s.region == null) ? " without stiffeners" : "") + ".");
      lines.push("   Top side first" + (mirror ? ", with the board's own layer names" : "") + ": " + (mirror ? g.layers.slice().reverse() : g.layers).filter(l => l.thickness > 0).map(l => l.name + file(l) + (l.material ? " " + l.material : "") + " " + f(l.thickness * 1000) + " um").join(" / "));
    }
    for (const b of R.bends) {
      const reg = R.regions.find(g => g.id === b.region), need = reg?.flex ? minBendRadius(reg.thickness, reg.copper.length, b.dynamic, ratios) : null;
      lines.push(n++ + ". " + bendLabel(b.name) + ": " + Math.abs(b.angle) + " deg toward the " + foldSide(b, mirror) + " side, inside radius " + f(b.radius) + " mm, " + (b.dynamic ? "dynamic" : "static") + (b.order ? ", fold order " + b.order : "") +
        (need ? " (minimum " + f(need.radius) + " mm = " + need.ratio + "x " + f(reg.thickness) + " mm)" : "") + "; bend zone " + f(b.width) + " mm.");
    }
    const cov = sides((g, s) => g.coverlay[s]), bare = ["Top", "Bottom"].filter(s => !R.regions.some(g => masked(g, flipped(s, mirror))));
    if (cov.length) lines.push(n++ + ". Coverlay on " + named(cov) + " of the flex regions, per " + files(cov, "GC") + ". What is drawn there is coverlay and what is blank is an opening, the reverse of a solder mask file. Openings are the pads grown " + f(coverlayGrowth(doc, project)) + " mm.");
    const covered = bare.filter(s => cov.includes(s)), open = bare.filter(s => !cov.includes(s));
    if (covered.length) lines.push(n++ + ". No solder mask on " + named(covered) + "; a " + covered.map(s => s === "Top" ? "GTS" : "GBS").join(" or ") + " file, where one is supplied, repeats the coverlay openings.");
    if (open.length) lines.push(n++ + ". No coverlay or solder mask on " + named(open) + ".");
    const st = R.stiffeners.map((s, i) => "S" + (i + 1) + " " + s.name + " on the " + stiffenerText(s, mirror)), stSides = ["Top", "Bottom"].filter(s => R.stiffeners.some(x => flipped(x.side, mirror) === s));
    if (st.length) lines.push(n++ + ". Stiffeners: " + st.join("; ") + ". Outlines per " + files(stSides, "GST") + ", bonded with pressure-sensitive or thermoset adhesive.");
    const drawn = ["region outlines", ...(st.length ? ["stiffeners"] : []), ...(R.bends.length ? ["bend lines"] : [])];
    lines.push(n++ + ". Mechanical " + drawing + " (GM" + drawing + ") shows the " + drawn.join(", ").replace(/, ([^,]*)$/, " and $1") + "." + (R.bends.length ? " Do not plate or drill in bend zones." : ""));
    lines.push(n++ + ". Copper in flex regions: rolled annealed copper preferred; planes hatched; tracks staggered across layers.");
    return lines;
  }

  // ---------------------------------------------------------------- Board Planning view
  let planning = false;
  const setPlanning = on => {planning = !!on; return planning;};
  const isPlanning = () => planning;
  // Cold tints for rigid stacks and warm ones for flex stacks; the stacks of a kind take its tints in turn.
  const TINTS = {rigid:["rgba(86,156,214,.30)", "rgba(78,201,176,.30)", "rgba(181,206,168,.32)"], flex:["rgba(206,145,120,.34)", "rgba(220,220,170,.30)", "rgba(197,134,192,.32)"]};
  const trace = (ctx, points, closed) => {ctx.beginPath(); points.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])); if (closed) ctx.closePath();};
  // Split lines, stiffener outlines and bend lines, in world coordinates; those in chosen (a set of ids) are drawn heavier.
  function drawLines(ctx, R, px, chosen) {
    const line = (points, closed, id, ink, dash, width) => {trace(ctx, points, closed); ctx.setLineDash(dash.map(v => v * px)); ctx.lineWidth = (chosen?.has(id) ? 3 : width) * px; ctx.strokeStyle = ink; ctx.stroke();};
    for (const l of splitLines(R)) line(l.points, false, l.id, "#9cdcfe", [], 1.2);
    for (const s of R.stiffeners) if (s.region == null) line(s.points, true, s.id, "#d4d4d4", [2, 2], 1.2);
    for (const b of R.bends) line([b.a, b.b], false, b.id, "#f2cc60", [6, 4], 1.6);
    ctx.setLineDash([]);
  }
  const drawable = (doc, defs) => {try {return regionsResolved(doc, defs);} catch {return null;}};
  // The same over the normal 2D view of a board that has any.
  const outlined = doc => {const st = doc.stackup; return !!st && (st.regions?.length > 1 || st.bends?.length > 0 || st.stiffeners?.length > 0);};
  function drawOutlines(ctx, doc, scale, defs) {
    const R = drawable(doc, defs);
    if (!R) return;
    ctx.save(); drawLines(ctx, R, 1 / scale); ctx.restore();
  }
  // Draws regions as tinted areas and bends as dashed lines with labels.
  // ctx is in world transform; view = {scale, dpr, worldToScreen, selected}: selected has the ids of the selected objects.
  function drawPlanning(ctx, doc, view, defs, unit) {
    const R = drawable(doc, defs);
    if (!R) return;
    const tints = new Map(), used = {rigid:0, flex:0}, chosen = new Set([view.selected ?? []].flat());
    for (const id of R.stacks) {
      const g = R.regions.find(r => r.stack === id), kind = g?.flex ? "flex" : "rigid";
      if (g) tints.set(id, TINTS[kind][used[kind]++ % TINTS[kind].length]);
    }
    const px = 1 / view.scale;
    ctx.save();
    for (const g of [...R.regions].sort((p, q) => +chosen.has(p.id) - +chosen.has(q.id))) {
      trace(ctx, g.points, true); ctx.setLineDash([]);
      ctx.fillStyle = tints.get(g.stack); ctx.fill();
      ctx.lineWidth = (chosen.has(g.id) ? 3 : 1.2) * px; ctx.strokeStyle = g.flex ? "#e8c46a" : "#9cdcfe"; ctx.stroke();
    }
    for (const b of R.bends) {trace(ctx, b.zone, true); ctx.fillStyle = "rgba(232,196,106,.12)"; ctx.fill();}
    drawLines(ctx, R, px, chosen);
    ctx.restore();
    // Labels in screen space, the selected objects' first. One that would cover another moves aside or is left out, as is
    // one much wider than its region: they come as the view zooms in.
    ctx.save(); ctx.setTransform(view.dpr || 1, 0, 0, view.dpr || 1, 0, 0);
    ctx.font = "500 11px system-ui, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    const tags = [], first = rows => [...rows].sort((p, q) => +chosen.has(q.id) - +chosen.has(p.id) || (q.area || 0) - (p.area || 0));
    const tag = (id, texts, places, room, ink) => {
      for (const text of texts) {
        const w = ctx.measureText(text).width + 10;
        if (w > room && !chosen.has(id)) continue;
        for (const at of places) {
          const [x, y] = view.worldToScreen(at);
          if (tags.some(t => Math.abs(t.x - x) < (t.w + w) / 2 + 2 && Math.abs(t.y - y) < 20)) continue;
          tags.push({x, y, w}); ctx.fillStyle = "rgba(30,30,30,.82)"; ctx.fillRect(x - w / 2, y - 9, w, 18); ctx.fillStyle = ink; ctx.fillText(text, x, y);
          return;
        }
      }
    };
    const middle = b => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], wide = b => Math.max(b[2] - b[0], b[3] - b[1]) * view.scale;
    for (const g of first(R.regions)) {
      const c = middle(g.box), at = inside(c, g.points) ? c : g.points.map((p, i) => mid(p, g.points[(i + 2) % g.points.length])).find(p => strictlyInside(p, g.points)) || c;
      tag(g.id, [g.name + " · " + g.stackName + (g.flex && !/flex/i.test(g.stackName) ? " (flex)" : ""), g.name], [at], wide(g.box) + 40, g.flex ? "#f2cc60" : "#d4d4d4");
    }
    // Bend labels sit near an end of the line, clear of the region label at the centre.
    for (const b of first(R.bends)) {
      const L = b.axis.length, d = b.axis.direction, n = b.axis.normal, off = b.width / 2 + 16 / view.scale, near = Math.min(L * 0.15, 40 / view.scale);
      const places = [near, L - near, L / 2].flatMap(t => [off, -off].map(o => [b.a[0] + d[0] * t + n[0] * o, b.a[1] + d[1] * t + n[1] * o]));
      tag(b.id, [b.name + " · " + b.angle + "° · R " + Waffle.units.format(b.radius, unit), b.name], places, L * view.scale + 160, "#f2cc60");
    }
    for (const s of first(R.stiffeners)) if (s.region == null) {
      const [x, y] = middle(s.box), h = 14 / view.scale;
      tag(s.id, [s.name + " · " + s.side + " · " + Waffle.units.format(s.thickness, unit), s.name + " · " + s.side, s.side], [[x, s.box[3] - h], [x, s.box[1] + h], [x, y], [x, s.box[3] + h], [x, s.box[1] - h]], wide(s.box) + 160, "#d4d4d4");
    }
    ctx.restore();
  }

  return Object.freeze({regions, misfit, bendLabel, nearestSpot, misdirected, setRegions, splitRegion, mergeRegions, splitPolygon, assignStack, fixRegion, addBend, editBend, removeBend, addStiffener, editStiffener, removeStiffener,
    splitLines, moveSplit, removeSplit, removeRegion, editRegion, regionsResolved, builtStack, regionAt, stacksAlong, piecesAlong, minBendRadius, bendRatios, bansVias, unmarkedFlex, sharedEdges, RATIOS, check, REGION_DRAWING, drawingNumber, filmLayer, fabLayers, coverlayOpenings, bareCoverlay, drawingLabels, fabNotes, setPlanning, planning:isPlanning, drawPlanning, outlined, drawOutlines,
    cutouts:holes, copperPaths, indexed,
    geometry:Object.freeze({area, inside:inRing, box, segDist, segSegDist, convexOverlap, areaOverlap, segInside, cuts, gap, boxesMeet, meets, circleIn}), has:own});
})();
WaffleLayers.regionsFrom(board => WaffleRigidFlex.regionsResolved(board));
