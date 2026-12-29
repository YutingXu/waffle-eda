"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleBoardShape && typeof require === "function") require("../../kernel/geometry/board-shape-core.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// The geometry of a panel's layout (panel.js layout): the routed profile, the tabs with their mouse bites, what stands on
// the rails and the copper between it. Millimetres, Y down, panel frame from (0, 0) to (W, H).
globalThis.WafflePanelGeometry = (() => {
  const A = () => globalThis.Waffle;
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0;

  // ------------------------------------------------------------------ rectangles to profile
  // Boundary of a union of axis-aligned rectangles, on the compressed grid of their edges.
  // Outer loops run counter-clockwise on screen (Y down), holes clockwise (WaffleBoardShape convention).
  function trace(rects) {
    const K = v => r6(v);
    const xs = [...new Set(rects.flatMap(r => [K(r[0]), K(r[2])]))].sort((a, b) => a - b);
    const ys = [...new Set(rects.flatMap(r => [K(r[1]), K(r[3])]))].sort((a, b) => a - b);
    const nx = xs.length - 1, ny = ys.length - 1;
    if (nx < 1 || ny < 1) return {outer: [], holes: []};
    const xi = new Map(xs.map((v, i) => [v, i])), yi = new Map(ys.map((v, i) => [v, i]));
    const fill = new Uint8Array(nx * ny);
    for (const r of rects) {
      const i0 = xi.get(K(r[0])), i1 = xi.get(K(r[2])), j0 = yi.get(K(r[1])), j1 = yi.get(K(r[3]));
      for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) fill[j * nx + i] = 1;
    }
    const on = (i, j) => i >= 0 && j >= 0 && i < nx && j < ny && fill[j * nx + i] === 1;
    const out = new Map(), key = (i, j) => i + "," + j;
    const add = (a, b) => { const k = key(a[0], a[1]); if (!out.has(k)) out.set(k, []); out.get(k).push(b); };
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      if (!on(i, j)) continue;
      if (!on(i, j - 1)) add([i + 1, j], [i, j]);
      if (!on(i - 1, j)) add([i, j], [i, j + 1]);
      if (!on(i, j + 1)) add([i, j + 1], [i + 1, j + 1]);
      if (!on(i + 1, j)) add([i + 1, j + 1], [i + 1, j]);
    }
    const loops = [];
    for (;;) {
      const first = out.keys().next();
      if (first.done) break;
      const start = first.value.split(",").map(Number);
      const loop = [start];
      let cur = start, dir = null;
      for (let guard = 0; guard < 4 * nx * ny + 8; guard++) {
        const curKey = key(cur[0], cur[1]), list = out.get(curKey);
        if (!list?.length) break;
        let pick = 0;
        if (list.length > 1 && dir) {
          // Pinch point: take the left turn (keeps loops apart where rectangles touch at a corner).
          const turn = n => { const d = [n[0] - cur[0], n[1] - cur[1]]; return dir[0] * d[1] - dir[1] * d[0]; };
          pick = list.reduce((best, n, i) => turn(n) < turn(list[best]) ? i : best, 0);
        }
        const next = list.splice(pick, 1)[0];
        if (!list.length) out.delete(curKey);
        dir = [next[0] - cur[0], next[1] - cur[1]];
        cur = next;
        if (cur[0] === start[0] && cur[1] === start[1]) break;
        loop.push(cur);
      }
      // Drop collinear vertices.
      const pts = loop.map(([i, j]) => [xs[i], ys[j]]);
      const clean = pts.filter((p, n) => {
        const a = pts[(n - 1 + pts.length) % pts.length], b = pts[(n + 1) % pts.length];
        return Math.abs((p[0] - a[0]) * (b[1] - p[1]) - (p[1] - a[1]) * (b[0] - p[0])) > 1e-12;
      });
      if (clean.length >= 3) loops.push(clean);
    }
    const {polyArea} = WaffleBoardShape;
    const outer = loops.filter(l => polyArea(l) < 0).sort((a, b) => polyArea(a) - polyArea(b));
    const holes = loops.filter(l => polyArea(l) > 0);
    return {outer, holes};
  }

  // ------------------------------------------------------------------ real outlines
  const TAB_GRIP = .05; // tabs overlap the board by this much, so the union is never tangent
  // Distance from the line `from` (x for vertical edges, y for horizontal ones) into the
  // polygon along `dir` (+1/-1) at position `along`, or null when the ray misses within `limit`.
  function rayDepth(poly, horiz, from, dir, along, limit = Infinity) {
    let best = null;
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length];
      const pa = horiz ? p[0] : p[1], qa = horiz ? q[0] : q[1], pn = horiz ? p[1] : p[0], qn = horiz ? q[1] : q[0];
      if ((pa - along) * (qa - along) > 0 || pa === qa) { if (pa === qa && pa === along) { for (const n of [pn, qn]) { const t = (n - from) * dir; if (t >= -1e-9 && (best == null || t < best)) best = Math.max(0, t); } } continue; }
      const n = pn + (qn - pn) * (along - pa) / (qa - pa), t = (n - from) * dir;
      if (t >= -1e-9 && (best == null || t < best)) best = Math.max(0, t);
    }
    return best != null && best <= limit ? best : null;
  }
  function depthInto(poly, horiz, from, dir, a, b, limit) {
    let worst = 0;
    for (let k = 0; k <= 6; k++) { const d = rayDepth(poly, horiz, from, dir, a + (b - a) * (.02 + .96 * k / 6), limit); if (d == null) return null; worst = Math.max(worst, d); }
    return worst;
  }
  // How long a tab's sides run against the board: the outline steeper than 2:1 (seen from the edge) inside a tab that
  // reaches `depth` in. The mouse bites follow the edge, so along such a side the board stays joined without holes.
  function sideJoint(poly, horiz, from, dir, a, b, depth) {
    let sum = 0;
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length], [u, v] = horiz ? [0, 1] : [1, 0];
      const d0 = (p[v] - from) * dir, rise = (q[v] - from) * dir - d0, run = q[u] - p[u];
      if (!(Math.abs(rise) > 2 * Math.abs(run))) continue;
      let t0 = 0, t1 = 1;
      for (const [at, by, lo, hi] of [[d0, rise, 0, depth + TAB_GRIP], [p[u], run, a - 1e-6, b + 1e-6]]) {
        if (!by) { if (at < lo || at > hi) t1 = -1; continue; }
        const x = (lo - at) / by, y = (hi - at) / by;
        t0 = Math.max(t0, Math.min(x, y)); t1 = Math.min(t1, Math.max(x, y));
      }
      if (t1 > t0) sum += Math.abs(rise) * (t1 - t0);
    }
    return sum;
  }
  function segX(a, b, c, d) {
    const r = [b[0] - a[0], b[1] - a[1]], s = [d[0] - c[0], d[1] - c[1]], den = r[0] * s[1] - r[1] * s[0];
    if (Math.abs(den) < 1e-15) return null;
    const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / den, u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
    return t > 1e-12 && t < 1 - 1e-12 && u > 1e-12 && u < 1 - 1e-12 ? {t, u, p: [a[0] + t * r[0], a[1] + t * r[1]]} : null;
  }
  // Boundary of (union of axis-aligned rectangles) ∪ (disjoint board polygons): every edge piece of one that lies outside
  // the other, chained into loops. Outer loops counter-clockwise on screen, holes clockwise, so material is on the left of
  // every piece. Edges that lie on each other are cut at each other's ends: a piece both have is boundary once when both
  // have material on the same side, and none when it is between them. open: some pieces do not close, which is a fault.
  function ringBox(ring) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < ring.length; i++) {
      const x = ring[i][0], y = ring[i][1];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    return [x0, y0, x1, y1];
  }
  // Zero-allocation spatial lookup over bounding boxes using WaffleGeometry.boxGrid.
  // Chooses cell pitch adaptively from the 75th-percentile box span so large boards (e.g. 100mm+) stay indexed.
  function boxIndex(items, boxOf, minPitch) {
    const {boxGrid, safeCell} = WaffleGeometry, boxes = new Array(items.length), spans = [];
    for (let i = 0; i < items.length; i++) {
      const b = boxOf(items[i]);
      boxes[i] = b;
      const s = Math.max(b[2] - b[0], b[3] - b[1]);
      if (Number.isFinite(s) && s > 0) spans.push(s);
    }
    let pitch = minPitch;
    if (spans.length) {
      spans.sort((a, b) => a - b);
      const p75 = spans[Math.min(spans.length - 1, Math.floor(spans.length * 0.75))];
      if (p75 > 0) pitch = Math.max(minPitch, p75 / 4);
    }
    const grid = boxGrid(pitch), wide = [];
    for (let i = 0; i < items.length; i++) {
      const b = boxes[i];
      const c0 = Math.floor(b[0] / pitch), c1 = Math.floor(b[2] / pitch), r0 = Math.floor(b[1] / pitch), r1 = Math.floor(b[3] / pitch);
      if (!safeCell(c0) || !safeCell(c1) || !safeCell(r0) || !safeCell(r1) || (c1 - c0 + 1) * (r1 - r0 + 1) > 64) wide.push(i);
      else grid.insert(i, b[0], b[1], b[2], b[3]);
    }
    return {
      any(x0, y0, x1, y1, test) {
        for (let k = 0; k < wide.length; k++) if (test(wide[k])) return true;
        return !!grid.query(x0, y0, x1, y1, test);
      },
      each(x0, y0, x1, y1, visit) {
        for (let k = 0; k < wide.length; k++) visit(wide[k]);
        grid.query(x0, y0, x1, y1, visit);
      }
    };
  }
  function ringContains(p, entry) {
    const [x, y] = p, b = entry.box;
    if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) return false;
    const ring = entry.ring, n = ring.length;
    if (n < 64 || !(b[3] > b[1])) return WaffleGeometry.inRingAt(x, y, ring);
    if (!entry.rows) {
      const ny = Math.min(256, Math.max(1, Math.ceil(Math.sqrt(n)))), rowH = (b[3] - b[1]) / ny;
      if (!(rowH > 0) || !Number.isFinite(rowH)) return WaffleGeometry.inRingAt(x, y, ring);
      const rows = Array.from({length: ny}, () => []);
      const rowOf = v => Math.max(0, Math.min(ny - 1, Math.floor((v - b[1]) / rowH)));
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const ay = ring[i][1], by = ring[j][1];
        const r0 = rowOf(ay < by ? ay : by), r1 = rowOf(ay > by ? ay : by);
        for (let r = r0; r <= r1; r++) rows[r].push(i);
      }
      entry.rows = rows; entry.rowOf = rowOf;
    }
    let odd = false;
    const row = entry.rows[entry.rowOf(y)], crosses = WaffleGeometry.crosses;
    for (let k = 0; k < row.length; k++) {
      const i = row[k], j = i ? i - 1 : n - 1, a = ring[i], c = ring[j];
      if (crosses(x, y, a[0], a[1], c[0], c[1])) odd = !odd;
    }
    return odd;
  }
  const TOUCH = 2e-6; // two points on the 1e-6 grid of the panel are the same line within this
  function routed(rects, polys) {
    const U = trace(rects), {polyArea} = WaffleBoardShape, key = p => p[0] + "," + p[1];
    const inRect = (p, r) => p[0] > r[0] - 1e-9 && p[0] < r[2] + 1e-9 && p[1] > r[1] - 1e-9 && p[1] < r[3] + 1e-9;
    const ulp = p => Math.max(1e-9, (Math.abs(p[0]) + Math.abs(p[1])) * 1e-12);
    const rectIdx = rects.length > 16 ? boxIndex(rects, r => r, 8) : null;
    const inRects = rectIdx
      ? p => { const s = 1e-9 + ulp(p); return rectIdx.any(p[0] - s, p[1] - s, p[0] + s, p[1] + s, i => inRect(p, rects[i])); }
      : p => rects.some(r => inRect(p, r));
    const rings = polys.map(q => { const ring = q.map(p => p.map(r6)); return polyArea(ring) > 0 ? ring.reverse() : ring; });
    const ringEntries = rings.map(ring => ({ring, box: ringBox(ring), rows: null, rowOf: null}));
    const ringIdx = ringEntries.length > 8 ? boxIndex(ringEntries, e => e.box, 12) : null;
    const inPolys = ringIdx
      ? p => { const s = ulp(p); return ringIdx.any(p[0] - s, p[1] - s, p[0] + s, p[1] + s, i => ringContains(p, ringEntries[i])); }
      : p => ringEntries.some(e => ringContains(p, e));
    const edgesOf = loops => loops.flatMap(l => l.map((a, i) => ({a, b: l[(i + 1) % l.length], cuts: []}))), R = edgesOf([...U.outer, ...U.holes]), Q = edgesOf(rings);
    const box = e => [Math.min(e.a[0], e.b[0]) - TOUCH, Math.min(e.a[1], e.b[1]) - TOUCH, Math.max(e.a[0], e.b[0]) + TOUCH, Math.max(e.a[1], e.b[1]) + TOUCH];
    const qTree = Q.length > 24 && globalThis.WaffleSpatial?.create ? globalThis.WaffleSpatial.create(Q, box) : null;
    // An end of one edge on the other cuts it there. True where they touch.
    const touch = (p, e) => {
      const dx = e.b[0] - e.a[0], dy = e.b[1] - e.a[1], len = Math.hypot(dx, dy), u = p[0] - e.a[0], v = p[1] - e.a[1], t = (u * dx + v * dy) / len;
      if (!(Math.abs(u * dy - v * dx) <= TOUCH * len && t >= -TOUCH && t <= len + TOUCH)) return false;
      if (t > 0 && t < len) e.cuts.push([t / len, p]);
      return true;
    };
    for (const e of R) { const be = box(e); for (const f of qTree ? qTree.query(be) : Q) {
      const bf = box(f);
      if (bf[0] > be[2] || bf[2] < be[0] || bf[1] > be[3] || bf[3] < be[1]) continue;
      if ([touch(f.a, e), touch(f.b, e), touch(e.a, f), touch(e.b, f)].includes(true)) continue;
      const x = segX(e.a, e.b, f.a, f.b);
      if (x) { const p = x.p.map(r6); e.cuts.push([x.t, p]); f.cuts.push([x.u, p]); }
    } }
    const cutUp = edges => edges.flatMap(e => { const pts = [e.a, ...e.cuts.sort((x, y) => x[0] - y[0]).map(c => c[1]), e.b]; return pts.slice(1).map((b, i) => [pts[i], b]); }).filter(([a, b]) => key(a) !== key(b));
    const mid = ([a, b]) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], name = ([a, b]) => key(a) + ";" + key(b);
    const ofR = cutUp(R), ofQ = cutUp(Q), inR = new Set(ofR.map(name)), inQ = new Set(ofQ.map(name)), back = ([a, b]) => name([b, a]);
    const pieces = [...ofR.filter(s => !inQ.has(back(s)) && (inQ.has(name(s)) || !inPolys(mid(s)))),
      ...ofQ.filter(s => !inR.has(back(s)) && !inR.has(name(s)) && !inRects(mid(s)))];
    const from = new Map();
    for (const s of pieces) { const k = key(s[0]); if (from.has(k)) from.get(k).push(s); else from.set(k, [s]); }
    const outer = [], holes = [];
    let open = false;
    for (const first of pieces) {
      if (!from.get(key(first[0])).includes(first)) continue;
      const loop = [], end = key(first[0]);
      for (let s = first; s;) {
        const list = from.get(key(s[0]));
        list.splice(list.indexOf(s), 1);
        loop.push(s[0]);
        if (key(s[1]) === end) break;
        // Where boards or tabs touch at a corner, the sharpest left turn keeps their loops apart.
        const d = [s[1][0] - s[0][0], s[1][1] - s[0][1]], turn = ([a, b]) => { const x = b[0] - a[0], y = b[1] - a[1]; return Math.atan2(d[0] * y - d[1] * x, d[0] * x + d[1] * y); };
        const next = from.get(key(s[1])) || [];
        s = next.reduce((best, n) => best && turn(best) <= turn(n) ? best : n, null);
        if (!s) open = true;
      }
      const clean = loop.filter((p, n) => { const a = loop[(n - 1 + loop.length) % loop.length], b = loop[(n + 1) % loop.length]; return Math.abs((p[0] - a[0]) * (b[1] - p[1]) - (p[1] - a[1]) * (b[0] - p[0])) > 1e-12; });
      if (clean.length >= 3) (polyArea(clean) > 0 ? holes : outer).push(clean);
    }
    outer.sort((a, b) => polyArea(a) - polyArea(b));
    return {outer, holes, open};
  }

  // ------------------------------------------------------------------ tabs and mouse bites
  const SIDE_JOINT = 1; // mm a tab may run along a step of the outline: about the pitch of the mouse bites
  // Tabs on every routed side of every board, each reaching from the real board edge to the board or rail it faces.
  // An automatic tab that would stand on a step of the outline goes to the nearest place along the edge that is clear of
  // the other tabs; without one it is left out and told in `skipped`. A tab placed by hand stays and is told in `warnings`.
  // gap: mm to a neighbouring board; railGap(side, horiz): mm to the rail; routed(inst, side): the side is not scored.
  function placeTabs(P, instances, rails, {gap: [gx, gy], railGap, routed}) {
    const tabs = [], bites = [], skipped = [], warnings = [], tw = P.tabs.width, n = P.tabs.perEdge, manual = P.tabs.manual || {};
    const targets = [...instances.map(i => ({rect: i.box, inst: i})), ...rails.map(r => ({rect: r.rect, rail: r.side}))];
    const targetIdx = targets.length > 24 ? boxIndex(targets, tg => tg.rect, 12) : null;
    for (const inst of instances) for (const side of ["left", "right", "top", "bottom"]) {
      if (!routed(inst, side)) continue;
      const [x0, y0, x1, y1] = inst.box, horiz = side === "top" || side === "bottom", start = horiz ? x0 : y0;
      const len = horiz ? x1 - x0 : y1 - y0, key = inst.row + "," + inst.col + ":" + side, set = manual[key];
      const gap = horiz ? gy : gx, rgap = railGap(side, horiz);
      if (!(gap > 0) && !(rgap > 0)) continue;
      const skip = reason => skipped.push({index: inst.index, side, reason});
      if (!set && !n) continue;
      if (!set && tw * n > len * .9) { skip(["edge too short for its tabs (" + n + " × ", tw, ")"]); continue; }
      const fracs = set ? set.map(f => len > tw ? Math.min(1 - tw / 2 / len, Math.max(tw / 2 / len, f)) : .5) : Array.from({length: n}, (_, t) => (t + 1) / (n + 1));
      const edge = side === "left" ? x0 : side === "right" ? x1 : side === "top" ? y0 : y1, sign = side === "left" || side === "top" ? -1 : 1;
      const maxD = Math.max(gap > 0 ? gap : 0, rgap > 0 ? rgap : 0) + 2e-6;
      const nLo = Math.min(edge, edge + sign * maxD) - 2e-6, nHi = Math.max(edge, edge + sign * maxD) + 2e-6;
      const useIdx = targetIdx && Number.isFinite(maxD);
      // The tab centred at c: its two ends and how far each reaches in, or why it cannot be there. null: nothing to hold to.
      const fit = c => {
        const a = c - tw / 2, b = c + tw / 2;
        let best = null;
        const consider = i => {
          const tg = targets[i];
          if (tg.inst === inst) return;
          const r = tg.rect, lo = horiz ? r[0] : r[1], hi = horiz ? r[2] : r[3];
          if (lo > a + 1e-6 || hi < b - 1e-6) return;
          const near = sign > 0 ? (horiz ? r[1] : r[0]) : (horiz ? r[3] : r[2]), dist = (near - edge) * sign;
          if (dist > 1e-6 && dist <= (tg.inst ? gap : rgap) + 1e-6 && (!best || dist < best.dist || dist === best.dist && i < best.i)) best = {tg, dist, near, i};
        };
        if (useIdx) targetIdx.each(horiz ? a - 2e-6 : nLo, horiz ? nLo : a - 2e-6, horiz ? b + 2e-6 : nHi, horiz ? nHi : b + 2e-6, consider);
        else for (let i = 0; i < targets.length; i++) consider(i);
        // A tab between two boards is made once, from the board on its left or above.
        if (!best || best.tg.inst && sign < 0) return null;
        // Tabs reach the real board edge (chamfers, arcs, notches): measure inward from the bounding box.
        const ends = [{of: inst, from: edge, dir: -sign}, ...(best.tg.inst ? [{of: best.tg.inst, from: best.near, dir: sign}] : [])];
        let joint = 0;
        for (const e of ends) {
          e.depth = depthInto(e.of.poly, horiz, e.from, e.dir, a, b, (horiz ? e.of.box[3] - e.of.box[1] : e.of.box[2] - e.of.box[0]) / 2);
          if (e.depth == null) return {reason: "the board outline does not meet a tab there"};
          joint = Math.max(joint, sideJoint(e.of.poly, horiz, e.from, e.dir, a, b, e.depth));
        }
        return {c, a, b, ends, to: best, step: joint > SIDE_JOINT};
      };
      const own = [], places = fracs.map(f => start + len * f), clear = Math.max(tw + 1, len / (n + 1) / 2);
      places.forEach((c0, t) => {
        let at = fit(c0);
        if (at?.step && !set) {
          const free = c => c >= start + tw / 2 && c <= start + len - tw / 2 && places.every((p, k) => k === t || Math.abs(p - c) >= clear);
          for (let d = .5; d < len && at.step; d += .5) for (const c of [c0 - d, c0 + d]) {
            const f = at.step && free(c) && fit(c);
            if (f && !f.reason && !f.step) at = f;
          }
          if (at.step) at = {reason: "the outline steps where the tab would be, and no straight stretch is free for it"};
          else places[t] = at.c;
        }
        if (!at) return;
        if (at.reason) { skip(at.reason); return; }
        const {c, a, b, ends, to} = at;
        if (at.step) warnings.push("The tab placed by hand on the " + side + " edge of board " + inst.index + " stands on a step of the outline and joins the board along it, where there are no mouse bites. Move it to a straight stretch.");
        const e0 = edge - sign * (ends[0].depth + TAB_GRIP), e1 = ends[1] ? to.near + sign * (ends[1].depth + TAB_GRIP) : to.near;
        const lo = Math.min(e0, e1), hi = Math.max(e0, e1);
        own.push({rect: (horiz ? [a, lo, b, hi] : [lo, a, hi, b]).map(r6), side, instance: inst.index, to: to.tg.inst ? to.tg.inst.index : "rail " + to.tg.rail, key, t, frac: r6((c - start) / len), manual: !!set, len: r6(len)});
        if (!(P.tabs.hole > 0)) return;
        const d = P.tabs.hole, count = Math.max(1, Math.floor((tw - d) / P.tabs.pitch + 1e-9) + 1), span = (count - 1) * P.tabs.pitch;
        for (const {of, from, dir} of ends) for (let h = 0; h < count; h++) {
          const along = c - span / 2 + h * P.tabs.pitch, hit = rayDepth(of.poly, horiz, from, dir, along) ?? 0;
          const line = from + dir * (hit + P.tabs.offset);
          bites.push({at: (horiz ? [along, line] : [line, along]).map(r6), d, instance: of.index});
        }
      });
      // t numbers the tabs of an edge as a set of tabs placed by hand does: in order along it, without those left out.
      if (!set) [...own].sort((p, q) => p.frac - q.frac).forEach((tab, t) => { tab.t = t; });
      tabs.push(...own);
    }
    return {tabs, bites, skipped, warnings};
  }

  // ------------------------------------------------------------------ rails
  const pen = t => Math.max(.12, t.size / 7);
  // The box the plotted strokes of a rail text cover, or null when it draws nothing.
  function textBox(t) {
    const points = globalThis.WafflePCBText?.strokeText(t.value, t.at, t.angle, t.size).strokes.flat(), w = pen(t) / 2;
    if (points && !points.length) return null;
    // Without the stroke font: a character is at most 1.2 times as wide as it is high.
    const len = t.value.length * t.size * 1.2, [x, y] = t.at;
    const box = points ? A().bounds(points) : t.angle === 0 ? [x, y - t.size, x + len, y] : [x - t.size, y - len, x, y];
    return [box[0] - w, box[1] - w, box[2] + w, box[3] + w];
  }
  // Fiducials, tooling holes and the text `value` on the rails: the top and bottom ones, or the side ones without those.
  // What would lie off the rail or against its neighbour is left out: errors for the holes and the fiducials a line needs,
  // warnings for the rest.
  function railFeatures(P, rails, W, H, value) {
    const fiducials = [], tooling = [], texts = [], errors = [], warnings = [], out = {fiducials, tooling, texts, errors, warnings};
    const flat = rails.filter(r => r.side === "top" || r.side === "bottom"), horiz = flat.length > 0, use = horiz ? flat : rails, along = horiz ? W : H;
    if (!use.length) return out;
    const rw = P.rails.width, ti = P.tooling.inset, fi = ti + Math.max(P.tooling.diameter, P.fiducials.opening) / 2 + 3, web = .3;
    const point = (r, s) => horiz ? [s, (r.rect[1] + r.rect[3]) / 2] : [(r.rect[0] + r.rect[2]) / 2, s];
    // reach: across the hole or the mask opening. edge: what must be left of the rail around it.
    const round = (s, d, reach, edge) => ({s, d, r: reach / 2, edge});
    const fits = spots => spots.every(({s, r, edge}, i) => Math.min(rw / 2, s, along - s) >= r + edge - 1e-9 && spots.every((q, j) => j <= i || Math.abs(q.s - s) >= q.r + r + web - 1e-9));
    let on = [];
    if (P.tooling.enabled) {
      const pair = [ti, along - ti].map(s => round(s, P.tooling.diameter, P.tooling.diameter, web));
      if (!fits(pair)) errors.push("The tooling holes do not fit on the rails: they would reach the edge of the rail or each other. Change their diameter or the rail width, or turn them off.");
      else { on = pair; for (const r of use) for (const {s, d} of pair) tooling.push({at: point(r, s).map(r6), d}); }
    }
    if (P.fiducials.enabled) {
      const mark = s => round(s, P.fiducials.diameter, P.fiducials.opening, 0), pair = [fi, along - fi].map(mark), third = mark(fi + 10);
      if (!fits([...on, ...pair])) errors.push("The fiducials do not fit on the rails: their mask openings would lie off the rail or against each other or a tooling hole. Make them smaller, make the panel longer or the rails wider, or turn them off.");
      else {
        // Asymmetric: two on the first rail, one on the second (or a third, offset, on a single rail).
        const spots = [pair, [pair[0]]];
        if (use.length === 1) {
          if (fits([...on, ...pair, third])) pair.push(third);
          else warnings.push("The third fiducial, which tells the two ends of a panel with one rail apart, does not fit on the rail and was left out.");
        }
        on = [...on, ...pair];
        use.forEach((r, n) => { for (const {s, d} of spots[n]) fiducials.push({at: point(r, s).map(r6), d, opening: P.fiducials.opening}); });
      }
    }
    const size = Math.min(P.text.size, rw * .6);
    if (!P.text.enabled || !(size > 0)) return out;
    // After the first fiducial, or past the next thing on the rail when the text would run into it.
    const box = textBox({value, size, angle: 0, at: [0, 0]}), first = P.fiducials.enabled ? fi + P.fiducials.opening / 2 + 2 : ti + P.tooling.diameter / 2 + 2;
    if (!box) return out;
    const start = [first, ...on.map(o => o.s + o.r + 2)].filter(s => s >= first).sort((a, b) => a - b)
      .find(s => s + box[2] <= along && on.every(o => o.s + o.r <= s + box[0] || o.s - o.r >= s + box[2]));
    if (start == null) { warnings.push("The rail text does not fit between the fiducials and tooling holes and was left out. Make it smaller or shorter, or the panel longer."); return out; }
    // The baseline is below the centre line by half the cap height (glyph cap height is 6/6 of size). On a side rail it reads upwards.
    const at = point(use[0], horiz ? start : start + box[2]);
    texts.push({value, size, angle: horiz ? 0 : -90, at: horiz ? [at[0], at[1] + size / 2] : [at[0] + size / 2, at[1]]});
    return out;
  }

  // ------------------------------------------------------------------ routing-bit fillets
  // Inside corners of the routed profile (material corners over 180°: outer-loop concave vertices
  // and routed-channel corners) cannot be cut sharp by a bit of radius r; fillet them so the Gerber
  // profile is the path the router really leaves. {points (polyline, for doc.outline), segs (exact)}.
  // runs: arcs of the boards' own outlines in this loop (arcRuns).
  const n360 = a => ((a % 360) + 360) % 360;
  function fillet(loop, r, runs = new Map()) {
    const n = loop.length, kept = new Map(), inside = new Set();
    // The corner math is the board shape's (WaffleBoardShape.cornerCut); only inside corners are cut.
    const cut = loop.map((p, i) => {
      const c = r > 0 && WaffleBoardShape.cornerCut(loop[(i - 1 + n) % n], p, loop[(i + 1) % n], r);
      return !c || c.cross <= 1e-12 || c.r < 1e-3 ? null : {T1: c.T1.map(r6), T2: c.T2.map(r6), C: c.C.map(r6), r: r6(c.r), start: r6(c.start), end: r6(c.end), ccw: c.ccw};
    });
    const turn = i => { const a = loop[(i - 1 + n) % n], p = loop[i], b = loop[(i + 1) % n], u = [p[0] - a[0], p[1] - a[1]], v = [b[0] - p[0], b[1] - p[1]];
      return Math.abs(Math.atan2(u[0] * v[1] - u[1] * v[0], u[0] * v[0] + u[1] * v[1])) * 180 / Math.PI; };
    // An inside arc the bit can follow, joined without a corner of its own, stays the arc it is.
    for (const [i, run] of runs) {
      const at = Array.from({length: run.n + 1}, (_, k) => (i + k) % n), ends = [at[0], at.at(-1)];
      if (at.some(k => cut[k]) && (run.arc.r < r || ends.some(k => cut[k] && turn(k) > 15))) continue;
      for (const k of at) cut[k] = null;
      for (const k of at.slice(1, -1)) inside.add(k);
      kept.set(i, run);
    }
    const points = [], segs = [], entry = i => cut[i] ? cut[i].T1 : loop[i], exit = i => cut[i] ? cut[i].T2 : loop[i];
    for (let i = 0; i < n; i++) {
      const c = cut[i];
      if (c) {
        const sw = c.ccw ? n360(c.end - c.start) : -n360(c.start - c.end), k = Math.max(2, Math.ceil(Math.abs(sw) / 15));
        for (let j = 0; j <= k; j++) { const a = (c.start + sw * j / k) * Math.PI / 180; points.push([r6(c.C[0] + c.r * Math.cos(a)), r6(c.C[1] - c.r * Math.sin(a))]); }
        segs.push({kind: "arc", c: c.C, r: c.r, start: c.start, end: c.end, ccw: c.ccw});
      } else points.push(loop[i]);
      if (inside.has(i)) continue;
      if (kept.has(i)) { segs.push(kept.get(i).arc); continue; }
      const a = exit(i), b = entry((i + 1) % n);
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 1e-9) segs.push({kind: "line", a, b});
    }
    return {points: points.filter((p, i, l) => !i || p[0] !== l[i - 1][0] || p[1] !== l[i - 1][1]), segs};
  }
  // The arcs of the boards' outlines in the routed loops. Flattening drew each as a run of short lines (arcs: {points, arc}
  // in the panel frame); a run that no tab, rail or neighbour has touched is that arc. One Map per loop: index of the
  // run's first point to {n (lines), arc}.
  function arcRuns(loops, arcs) {
    const key = p => r6(p[0]) + "," + r6(p[1]), at = new Map(), runs = loops.map(() => new Map());
    if (arcs.length) loops.forEach((loop, l) => loop.forEach((p, i) => at.set(key(p), [l, i])));
    for (const {points, arc} of arcs) {
      const [l, i] = at.get(key(points[0])) || [], loop = loops[l], n = points.length - 1, size = loop?.length;
      if (!loop || size <= n) continue;
      const along = dir => points.every((p, k) => key(loop[(i + dir * k + size) % size]) === key(p));
      if (along(1)) runs[l].set(i, {n, arc});
      else if (along(-1)) runs[l].set((i - n + size) % size, {n, arc: WaffleBoardShape.reverse(arc)});
    }
    return runs;
  }
  // The profile a panel is routed to: {outer, holes, open, segs} with the inside corners cut to the bit's radius and the boards'
  // arcs exact in segs (null: the loops are all there is).
  function routedProfile(rects, polys, arcs, radius) {
    const {outer, holes, open} = routed(rects, polys), loops = [...outer, ...holes], runs = arcRuns(loops, arcs), k = outer.length;
    if (!(radius > 0) && !runs.some(m => m.size)) return {outer, holes, open, segs: null};
    const cut = loops.map((l, i) => fillet(l, radius, runs[i])), points = cut.map(x => x.points), segs = cut.map(x => x.segs);
    return {outer: points.slice(0, k), holes: points.slice(k), open, segs: {outer: segs.slice(0, k), holes: segs.slice(k)}};
  }

  // ------------------------------------------------------------------ copper thieving on the rails
  // Dots (staggered grid) or 45° hatch inside each rail inset by the clearance, kept clear of the
  // fiducial openings, tooling holes, rail text and V-score lines. Plotted on every copper layer.
  function thief(P, rails, fiducials, tooling, texts, vlines) {
    const T = P.thieving, out = {dots: [], hatch: [], size: T?.size || 0, pattern: T?.pattern || "dots"};
    if (!T?.enabled || !rails.length) return out;
    const c = T.clearance, circles = [], boxes = [];
    for (const f of fiducials) circles.push([f.at, f.opening / 2 + c]);
    for (const t of tooling) circles.push([t.at, t.d / 2 + c]);
    for (const t of texts) {
      const box = textBox(t);
      if (box) boxes.push([box[0] - c, box[1] - c, box[2] + c, box[3] + c]);
    }
    for (const l of vlines) boxes.push(l.axis === "x" ? [l.at - c - .5, -1e9, l.at + c + .5, 1e9] : [-1e9, l.at - c - .5, 1e9, l.at + c + .5]);
    const s = T.size, half = s / 2, free = (p, rad) => circles.every(([q, R]) => Math.hypot(p[0] - q[0], p[1] - q[1]) > R + rad) &&
      boxes.every(b => p[0] + rad < b[0] || p[0] - rad > b[2] || p[1] + rad < b[1] || p[1] - rad > b[3]);
    const seen = new Set();
    for (const r of rails) {
      const box = [r.rect[0] + c, r.rect[1] + c, r.rect[2] - c, r.rect[3] - c];
      if (box[2] - box[0] < s || box[3] - box[1] < s) continue;
      if (T.pattern === "dots") {
        const rows = Math.floor((box[3] - box[1] - s) / (T.pitch * .866) + 1e-9) + 1;
        for (let j = 0; j < rows; j++) {
          const y = box[1] + half + j * T.pitch * .866, off = j % 2 ? T.pitch / 2 : 0;
          for (let x = box[0] + half + off; x <= box[2] - half + 1e-9; x += T.pitch) {
            const p = [r6(x), r6(y)], k = p.join();
            if (seen.has(k) || !free(p, half)) continue;
            // Rails overlap at the frame corners: one dot per spot.
            seen.add(k); out.dots.push(p);
          }
        }
      } else {
        // 45° lines x - y = k, clipped to the box, then split around the keep-outs (sampled at s/2).
        const k0 = box[0] - box[3], k1 = box[2] - box[1];
        for (let k = Math.ceil(k0 / T.pitch) * T.pitch; k <= k1; k += T.pitch) {
          const xa = Math.max(box[0] + half, box[1] + half + k), xb = Math.min(box[2] - half, box[3] - half + k);
          if (xb - xa < s) continue;
          const steps = Math.max(1, Math.ceil((xb - xa) / (s / 2)));
          let run = null;
          for (let q = 0; q <= steps; q++) {
            const x = xa + (xb - xa) * q / steps, p = [x, x - k], ok = free(p, half);
            if (ok) { if (!run) run = [p, p]; else run[1] = p; }
            if ((!ok || q === steps) && run) { if (Math.hypot(run[1][0] - run[0][0], run[1][1] - run[0][1]) >= s) out.hatch.push(run.map(v => v.map(r6))); run = null; }
          }
        }
      }
    }
    return out;
  }

  return Object.freeze({trace, routed, fillet, routedProfile, placeTabs, railFeatures, pen, thief});
})();
