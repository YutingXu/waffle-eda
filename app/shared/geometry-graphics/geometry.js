"use strict";

globalThis.WaffleGeometry = (() => {
  // The autorouter embeds this factory in its Blob Worker.
  function create() {
    // Even-odd crossings use a strict half-open edge test. Callers choose their
    // own boundary tolerance and how to combine an outline with holes.
    function inRingAt(x, y, ring) {
      let inside = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i], b = ring[j];
        if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
      }
      return inside;
    }
    function inRing(p, ring) {
      return inRingAt(p[0], p[1], ring);
    }
    // Keep packed router contours in place, without creating point arrays.
    function inFlatRing(x, y, ring) {
      let inside = false;
      for (let i = 0, n = ring.length >> 1, j = n - 1; i < n; j = i++) {
        const ax = ring[2 * i], ay = ring[2 * i + 1], bx = ring[2 * j], by = ring[2 * j + 1];
        if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
      }
      return inside;
    }
    function pointSegmentDistanceSquared(px, py, ax, ay, bx, by) {
      const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
      let t = l > 0 ? ((px - ax) * dx + (py - ay) * dy) / l : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const x = ax + dx * t - px, y = ay + dy * t - py;
      return x * x + y * y;
    }
    const orientAt = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    function segmentDistanceSquared(ax, ay, bx, by, cx, cy, dx, dy) {
      const a = orientAt(cx, cy, dx, dy, ax, ay), b = orientAt(cx, cy, dx, dy, bx, by);
      const c = orientAt(ax, ay, bx, by, cx, cy), d = orientAt(ax, ay, bx, by, dx, dy);
      if (((a > 0 && b < 0) || (a < 0 && b > 0)) && ((c > 0 && d < 0) || (c < 0 && d > 0))) return 0;
      const p = pointSegmentDistanceSquared;
      return Math.min(p(ax, ay, cx, cy, dx, dy), p(bx, by, cx, cy, dx, dy), p(cx, cy, ax, ay, bx, by), p(dx, dy, ax, ay, bx, by));
    }
    return {inRing, inRingAt, inFlatRing, orientAt, pointSegmentDistanceSquared, segmentDistanceSquared};
  }
  const orient = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const opposite = (a, b) => (a > 0 && b < 0) || (a < 0 && b > 0);
  // A zero orientation is a touch or overlap, not a crossing.
  function strictCrossing(a, b, c, d) {
    return opposite(orient(c, d, a), orient(c, d, b)) && opposite(orient(a, b, c), orient(a, b, d));
  }
  function fraction(x, y, dx, dy) {
    const length2 = dx * dx + dy * dy;
    return length2 ? Math.max(0, Math.min(1, (x * dx + y * dy) / length2)) : 0;
  }
  function projectPointOnSegment(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], t = fraction(p[0] - a[0], p[1] - a[1], dx, dy);
    return [a[0] + dx * t, a[1] + dy * t];
  }
  // Keep only the closest witness across the caller's segments. Ties retain the
  // first pair in endpoint order p, q, r, s. Only a winning projection needs a point.
  function closestSegments(p, q, r, s, best = null) {
    if (best?.d === 0) return best;
    const o1 = orient(p, q, r), o2 = orient(p, q, s), o3 = orient(r, s, p), o4 = orient(r, s, q);
    if (opposite(o1, o2) && opposite(o3, o4)) {
      const t = o3 / (o3 - o4), at = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
      return {d:0, pa:at, pb:at};
    }
    function consider(point, a, b, reverse) {
      const dx = b[0] - a[0], dy = b[1] - a[1], t = fraction(point[0] - a[0], point[1] - a[1], dx, dy);
      const x = a[0] + dx * t, y = a[1] + dy * t, ex = point[0] - x, ey = point[1] - y;
      if (best && (Math.abs(ex) >= best.d || Math.abs(ey) >= best.d)) return;
      const d = Math.hypot(ex, ey);
      if (!best || d < best.d) best = reverse ? {d, pa:[x,y], pb:point} : {d, pa:point, pb:[x,y]};
    }
    consider(p, r, s, false);
    if (p !== q) consider(q, r, s, false);
    consider(r, p, q, true);
    if (r !== s) consider(s, p, q, true);
    return best;
  }
  // Route gap tests use the residual in segment-local coordinates. Adding a
  // large origin to the projected vector first changes the rounded distance.
  function pointSegmentDistance(p, a, b) {
    const x = p[0] - a[0], y = p[1] - a[1], dx = b[0] - a[0], dy = b[1] - a[1];
    const t = fraction(x, y, dx, dy);
    return Math.hypot(x - t * dx, y - t * dy);
  }
  function segmentDistance(a, b, c, d) {
    const o1 = orient(c, d, a), o2 = orient(c, d, b), o3 = orient(a, b, c), o4 = orient(a, b, d);
    if (opposite(o1, o2) && opposite(o3, o4)) return 0;
    return Math.min(pointSegmentDistance(a, c, d), pointSegmentDistance(b, c, d),
      pointSegmentDistance(c, a, b), pointSegmentDistance(d, a, b));
  }
  // The STEP export worker embeds only the independent placement operations.
  function createAffine3D() {
    const point = (M, p) => [M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12], M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13], M[2] * p[0] + M[6] * p[1] + M[10] * p[2] + M[14]];
    const direction = (M, p) => [M[0] * p[0] + M[4] * p[1] + M[8] * p[2], M[1] * p[0] + M[5] * p[1] + M[9] * p[2], M[2] * p[0] + M[6] * p[1] + M[10] * p[2]];
    // Transform an axis-aligned bound by the same affine placement as the body.
    function bounds(M, b) {
      const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let c = 0; c < 8; c++) {
        const p = point(M, [b[c & 1 ? 3 : 0], b[c & 2 ? 4 : 1], b[c & 4 ? 5 : 2]]);
        for (let k = 0; k < 3; k++) { box[k] = Math.min(box[k], p[k]); box[k + 3] = Math.max(box[k + 3], p[k]); }
      }
      return box;
    }
    return {point, direction, bounds};
  }
  const base = create();
  function simplifyPolyline(pts, eps = 1e-9) {
    if (!Array.isArray(pts)) return [];
    const out = [];
    for (const p of pts) {
      if (out.length && Math.abs(p[0] - out[out.length - 1][0]) < eps && Math.abs(p[1] - out[out.length - 1][1]) < eps) continue;
      while (out.length >= 2) {
        const a = out[out.length - 2], b = out[out.length - 1];
        const ux = b[0] - a[0], uy = b[1] - a[1], vx = p[0] - b[0], vy = p[1] - b[1];
        const c = ux * vy - uy * vx, s = Math.hypot(ux, uy) * Math.hypot(vx, vy);
        if (Math.abs(c) <= eps * s + 1e-14) out.pop(); else break;
      }
      out.push(p);
    }
    if (out.length === 1 && pts.length > 1) out.push(pts[pts.length - 1]);
    return out;
  }
  function polylineLength(pts) {
    let s = 0;
    for (let i = 1; i < (pts?.length || 0); i++) s += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    return s;
  }
  function polylineDistance(A, B) {
    if (!A || !B || A.length < 2 || B.length < 2) return Infinity;
    let best2 = Infinity, best = Infinity;
    for (let i = 1; i < A.length; i++) {
      const a0 = A[i - 1], a1 = A[i];
      const ax0 = a0[0] < a1[0] ? a0[0] : a1[0], ax1 = a0[0] < a1[0] ? a1[0] : a0[0];
      const ay0 = a0[1] < a1[1] ? a0[1] : a1[1], ay1 = a0[1] < a1[1] ? a1[1] : a0[1];
      for (let j = 1; j < B.length; j++) {
        const b0 = B[j - 1], b1 = B[j];
        if (best < Infinity) {
          const bx0 = b0[0] < b1[0] ? b0[0] : b1[0], bx1 = b0[0] < b1[0] ? b1[0] : b0[0];
          if (bx0 > ax1 + best || bx1 < ax0 - best) continue;
          const by0 = b0[1] < b1[1] ? b0[1] : b1[1], by1 = b0[1] < b1[1] ? b1[1] : b0[1];
          if (by0 > ay1 + best || by1 < ay0 - best) continue;
        }
        const d2 = base.segmentDistanceSquared(a0[0], a0[1], a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]);
        if (d2 < best2) {
          best2 = d2;
          if (d2 === 0) return 0;
          best = Math.sqrt(d2);
        }
      }
    }
    return best;
  }
  return {...base, orient, strictCrossing, projectPointOnSegment, pointSegmentDistance, closestSegments, segmentDistance, simplifyPolyline, polylineLength, polylineDistance, create, createAffine3D, affine3D: createAffine3D()};
})();

if (typeof module === "object" && module.exports) module.exports = globalThis.WaffleGeometry;
