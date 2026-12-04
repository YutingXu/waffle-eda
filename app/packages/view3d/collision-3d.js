"use strict";

if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// 3D component clearance (the componentClearance rule, Altium's Component Clearance),
// enclosure clearance (flat and folded), and the 3D view's collision highlight.
// Loaded lazily (WaffleLazy "WaffleCollision3D") by DRC, MCAD STEP, and the 3D view;
// needs WaffleSTEP (bodies and placements), WaffleSTEPImport (STEP tessellation) and,
// for rigid-flex, WaffleFlexFold.
//
// Bodies are the ones the 3D view and the STEP export use (WaffleSTEP.model):
//   - embedded STEP models use their real triangulated STEP geometry (WaffleSTEPImport),
//     falling back to their bounding box only when tessellation is unavailable or mode === "boxes";
//   - generated and extruded bodies use their exact prism outline/height (triangulated into
//     a closed mesh whenever tested against STEP geometry, enclosures, or folded boards).
// Folded (rigid-flex), the board regions and components ride the exact WaffleFlexFold
// transforms (default fold progress t = 1 when folded, configurable 0..1).
//
// Broad phase: world AABBs grown by the reach, a uniform spatial hash (xy flat, xyz folded),
// pair keys deduplicated. Narrow phase:
//   - pairs involving STEP geometry (STEP vs STEP, STEP vs prism, STEP/prism vs enclosure,
//     STEP/prism vs folded board, board vs enclosure): per-mesh BVH + exact triangle-triangle
//     intersection (plane separation + Möller-Trumbore edge-triangle) and exact triangle-triangle
//     minimum Euclidean distance (edge-edge + point-triangle) + dual-ray closed-solid containment
//     + penetration depth and exact closest contact points.
//   - parallel-axis prism pairs without STEP geometry (flat boards and parallel folded pieces):
//     exact 2D polygon distance + vertical interval gap (fast path for large boards).
//   - non-parallel convex prism pairs without STEP geometry: GJK distance between convex hulls
//     (exact for convex prisms); non-parallel concave prism pairs use exact BVH mesh distance.
//
//   WaffleCollision3D.bodies(doc, defs, {t, mode, project})           -> {list, model, folded, t, ms}
//   WaffleCollision3D.check(doc, defs, {t, gap, vertical, mode, board, enclosure, enclosureGap, rules, project})
//       -> {findings:[...], stats, folded, t}
//   WaffleCollision3D.enclosureCheck(doc, defs, enc, {t, gap, board, mode, project, variant})
//       -> {findings:[...], stats, gap, folded, t, enclosure}
//   WaffleCollision3D.drc(doc, defs, {rules, flag, notes, stats, project, enclosure})       (rules.js hook)
//   WaffleCollision3D.drcEnclosure(doc, defs, {flag, tallies, notes, stats, project, enclosure}) (rules.js hook)
globalThis.WaffleCollision3D = (() => {
  const EPS = 1e-6, SEAT = 0.05, D2R = Math.PI / 180;
  const now = () => globalThis.performance?.now ? performance.now() : Date.now();
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const addS = (a, b, s) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
  const round4 = v => Math.round(v * 1e4) / 1e4;
  const projectOf = (doc, defs, project) => project || {name: doc.name || "Board", documents: [doc], library: [...(defs?.values?.() || [])]};

  function mul4(a, b) {
    const o = new Array(16);
    for (let c = 0; c < 4; c++) {
      const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3];
      for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b0 + a[4 + r] * b1 + a[8 + r] * b2 + a[12 + r] * b3;
    }
    return o;
  }

  // ---------------------------------------------------------------- exact 3D triangle primitives
  function boxBoxDistSq(a, b) {
    let dx = 0, dy = 0, dz = 0;
    if (a[3] < b[0]) dx = b[0] - a[3]; else if (b[3] < a[0]) dx = a[0] - b[3];
    if (a[4] < b[1]) dy = b[1] - a[4]; else if (b[4] < a[1]) dy = a[1] - b[4];
    if (a[5] < b[2]) dz = b[2] - a[5]; else if (b[5] < a[2]) dz = a[2] - b[5];
    return dx * dx + dy * dy + dz * dz;
  }
  function pointBoxDistSq(px, py, pz, b) {
    let dx = 0, dy = 0, dz = 0;
    if (px < b[0]) dx = b[0] - px; else if (px > b[3]) dx = px - b[3];
    if (py < b[1]) dy = b[1] - py; else if (py > b[4]) dy = py - b[4];
    if (pz < b[2]) dz = b[2] - pz; else if (pz > b[5]) dz = pz - b[5];
    return dx * dx + dy * dy + dz * dz;
  }
  function pointSegClosest(px, py, pz, ax, ay, az, bx, by, bz) {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const lenSq = dx * dx + dy * dy + dz * dz;
    let t = lenSq > 1e-24 ? ((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / lenSq : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    return [ax + t * dx, ay + t * dy, az + t * dz];
  }
  // Exact closest point on triangle (a, b, c) to point p (Ericson, RTCD §5.1.5).
  function pointTriClosest(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const apx = px - ax, apy = py - ay, apz = pz - az;
    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) return [ax, ay, az];

    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) return [bx, by, bz];

    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const den = d1 - d3, v = den > 1e-24 ? d1 / den : 0;
      return [ax + v * abx, ay + v * aby, az + v * abz];
    }

    const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) return [cx, cy, cz];

    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      const den = d2 - d6, w = den > 1e-24 ? d2 / den : 0;
      return [ax + w * acx, ay + w * acy, az + w * acz];
    }

    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
      const den = (d4 - d3) + (d5 - d6), w = den > 1e-24 ? (d4 - d3) / den : 0;
      return [bx + w * (cx - bx), by + w * (cy - by), bz + w * (cz - bz)];
    }

    const sum = va + vb + vc;
    if (sum <= 1e-24) {
      // Degenerate (collinear) triangle: pick closest of its three edges.
      const q1 = pointSegClosest(px, py, pz, ax, ay, az, bx, by, bz);
      const q2 = pointSegClosest(px, py, pz, bx, by, bz, cx, cy, cz);
      const q3 = pointSegClosest(px, py, pz, cx, cy, cz, ax, ay, az);
      const s1 = (px - q1[0]) ** 2 + (py - q1[1]) ** 2 + (pz - q1[2]) ** 2;
      const s2 = (px - q2[0]) ** 2 + (py - q2[1]) ** 2 + (pz - q2[2]) ** 2;
      const s3 = (px - q3[0]) ** 2 + (py - q3[1]) ** 2 + (pz - q3[2]) ** 2;
      return s1 <= s2 && s1 <= s3 ? q1 : s2 <= s3 ? q2 : q3;
    }
    const denom = 1 / sum, v = vb * denom, w = vc * denom;
    return [ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w];
  }

  // Exact closest points between two 3D line segments (p1..q1) and (p2..q2) (Ericson, RTCD §5.1.9).
  function segSegClosest(p1x, p1y, p1z, q1x, q1y, q1z, p2x, p2y, p2z, q2x, q2y, q2z) {
    const d1x = q1x - p1x, d1y = q1y - p1y, d1z = q1z - p1z;
    const d2x = q2x - p2x, d2y = q2y - p2y, d2z = q2z - p2z;
    const rx = p1x - p2x, ry = p1y - p2y, rz = p1z - p2z;
    const a = d1x * d1x + d1y * d1y + d1z * d1z;
    const e = d2x * d2x + d2y * d2y + d2z * d2z;
    const f = d2x * rx + d2y * ry + d2z * rz;
    let s = 0, t = 0;
    if (a <= 1e-24 && e <= 1e-24) {
      return {dSq: rx * rx + ry * ry + rz * rz, pA: [p1x, p1y, p1z], pB: [p2x, p2y, p2z]};
    }
    if (a <= 1e-24) {
      s = 0; t = Math.max(0, Math.min(1, f / e));
    } else {
      const c = d1x * rx + d1y * ry + d1z * rz;
      if (e <= 1e-24) {
        t = 0; s = Math.max(0, Math.min(1, -c / a));
      } else {
        const b = d1x * d2x + d1y * d2y + d1z * d2z;
        const denom = a * e - b * b;
        if (denom > 1e-24) s = Math.max(0, Math.min(1, (b * f - c * e) / denom));
        else s = 0;
        t = (b * s + f) / e;
        if (t < 0) { t = 0; s = Math.max(0, Math.min(1, -c / a)); }
        else if (t > 1) { t = 1; s = Math.max(0, Math.min(1, (b - c) / a)); }
      }
    }
    const c1x = p1x + d1x * s, c1y = p1y + d1y * s, c1z = p1z + d1z * s;
    const c2x = p2x + d2x * t, c2y = p2y + d2y * t, c2z = p2z + d2z * t;
    const ex = c1x - c2x, ey = c1y - c2y, ez = c1z - c2z;
    return {dSq: ex * ex + ey * ey + ez * ez, pA: [c1x, c1y, c1z], pB: [c2x, c2y, c2z]};
  }

  // Möller-Trumbore segment (p..q) vs triangle (a, b, c) intersection. Returns contact point or null.
  function segTriIntersect(px, py, pz, qx, qy, qz, ax, ay, az, bx, by, bz, cx, cy, cz) {
    const dx = qx - px, dy = qy - py, dz = qz - pz;
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const hx = dy * e2z - dz * e2y, hy = dz * e2x - dx * e2z, hz = dx * e2y - dy * e2x;
    const det = e1x * hx + e1y * hy + e1z * hz;
    if (Math.abs(det) < 1e-14) return null;
    const invDet = 1 / det;
    const sx = px - ax, sy = py - ay, sz = pz - az;
    const u = (sx * hx + sy * hy + sz * hz) * invDet;
    if (u < -1e-9 || u > 1 + 1e-9) return null;
    const rx = sy * e1z - sz * e1y, ry = sz * e1x - sx * e1z, rz = sx * e1y - sy * e1x;
    const v = (dx * rx + dy * ry + dz * rz) * invDet;
    if (v < -1e-9 || u + v > 1 + 1e-9) return null;
    const t = (e2x * rx + e2y * ry + e2z * rz) * invDet;
    if (t < -1e-9 || t > 1 + 1e-9) return null;
    const tc = t < 0 ? 0 : t > 1 ? 1 : t;
    return [px + dx * tc, py + dy * tc, pz + dz * tc];
  }

  // Exact triangle-triangle intersection and minimum squared distance in 3D.
  // Returns null if separated by more than sqrt(maxDistSq), else {dSq, pA, pB, hit}.
  function triTriDistance(T1, i1, T2, i2, maxDistSq) {
    const a0x = T1[i1], a0y = T1[i1 + 1], a0z = T1[i1 + 2];
    const a1x = T1[i1 + 3], a1y = T1[i1 + 4], a1z = T1[i1 + 5];
    const a2x = T1[i1 + 6], a2y = T1[i1 + 7], a2z = T1[i1 + 8];
    const b0x = T2[i2], b0y = T2[i2 + 1], b0z = T2[i2 + 2];
    const b1x = T2[i2 + 3], b1y = T2[i2 + 4], b1z = T2[i2 + 5];
    const b2x = T2[i2 + 6], b2y = T2[i2 + 7], b2z = T2[i2 + 8];

    // Plane separation fast-out on both triangle planes.
    let separated = false;
    const e1x = a1x - a0x, e1y = a1y - a0y, e1z = a1z - a0z;
    const e2x = a2x - a0x, e2y = a2y - a0y, e2z = a2z - a0z;
    const n1x = e1y * e2z - e1z * e2y, n1y = e1z * e2x - e1x * e2z, n1z = e1x * e2y - e1y * e2x;
    const l1Sq = n1x * n1x + n1y * n1y + n1z * n1z;
    if (l1Sq > 1e-24) {
      const s0 = (b0x - a0x) * n1x + (b0y - a0y) * n1y + (b0z - a0z) * n1z;
      const s1 = (b1x - a0x) * n1x + (b1y - a0y) * n1y + (b1z - a0z) * n1z;
      const s2 = (b2x - a0x) * n1x + (b2y - a0y) * n1y + (b2z - a0z) * n1z;
      if (s0 > 0 && s1 > 0 && s2 > 0) {
        separated = true;
        const m = Math.min(s0, s1, s2);
        if (m * m > maxDistSq * l1Sq) return null;
      } else if (s0 < 0 && s1 < 0 && s2 < 0) {
        separated = true;
        const m = Math.max(s0, s1, s2);
        if (m * m > maxDistSq * l1Sq) return null;
      }
    }
    const f1x = b1x - b0x, f1y = b1y - b0y, f1z = b1z - b0z;
    const f2x = b2x - b0x, f2y = b2y - b0y, f2z = b2z - b0z;
    const n2x = f1y * f2z - f1z * f2y, n2y = f1z * f2x - f1x * f2z, n2z = f1x * f2y - f1y * f2x;
    const l2Sq = n2x * n2x + n2y * n2y + n2z * n2z;
    if (l2Sq > 1e-24) {
      const s0 = (a0x - b0x) * n2x + (a0y - b0y) * n2y + (a0z - b0z) * n2z;
      const s1 = (a1x - b0x) * n2x + (a1y - b0y) * n2y + (a1z - b0z) * n2z;
      const s2 = (a2x - b0x) * n2x + (a2y - b0y) * n2y + (a2z - b0z) * n2z;
      if (s0 > 0 && s1 > 0 && s2 > 0) {
        separated = true;
        const m = Math.min(s0, s1, s2);
        if (m * m > maxDistSq * l2Sq) return null;
      } else if (s0 < 0 && s1 < 0 && s2 < 0) {
        separated = true;
        const m = Math.max(s0, s1, s2);
        if (m * m > maxDistSq * l2Sq) return null;
      }
    }

    // Non-coplanar intersection: any edge of T1 pierces T2 or any edge of T2 pierces T1.
    if (!separated) {
      let hx = 0, hy = 0, hz = 0, hc = 0;
      const tryHit = h => { if (h) { hx += h[0]; hy += h[1]; hz += h[2]; hc++; } };
      tryHit(segTriIntersect(a0x, a0y, a0z, a1x, a1y, a1z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z));
      tryHit(segTriIntersect(a1x, a1y, a1z, a2x, a2y, a2z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z));
      tryHit(segTriIntersect(a2x, a2y, a2z, a0x, a0y, a0z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z));
      tryHit(segTriIntersect(b0x, b0y, b0z, b1x, b1y, b1z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z));
      tryHit(segTriIntersect(b1x, b1y, b1z, b2x, b2y, b2z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z));
      tryHit(segTriIntersect(b2x, b2y, b2z, b0x, b0y, b0z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z));
      if (hc > 0) {
        const pt = [hx / hc, hy / hc, hz / hc];
        return {dSq: 0, pA: pt, pB: pt, hit: true};
      }
    }

    // Minimum distance over all 9 edge-edge pairs and 6 vertex-triangle pairs.
    let bestSq = maxDistSq, pA = null, pB = null;
    const ax = [a0x, a1x, a2x], ay = [a0y, a1y, a2y], az = [a0z, a1z, a2z];
    const bx = [b0x, b1x, b2x], by = [b0y, b1y, b2y], bz = [b0z, b1z, b2z];
    for (let i = 0; i < 3; i++) {
      const iN = (i + 1) % 3;
      for (let j = 0; j < 3; j++) {
        const jN = (j + 1) % 3;
        const r = segSegClosest(ax[i], ay[i], az[i], ax[iN], ay[iN], az[iN], bx[j], by[j], bz[j], bx[jN], by[jN], bz[jN]);
        if (r.dSq < bestSq) {
          bestSq = r.dSq; pA = r.pA; pB = r.pB;
          if (bestSq <= 1e-20) return {dSq: 0, pA, pB, hit: true};
        }
      }
    }
    for (let i = 0; i < 3; i++) {
      const q = pointTriClosest(ax[i], ay[i], az[i], b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
      const dSq = (ax[i] - q[0]) ** 2 + (ay[i] - q[1]) ** 2 + (az[i] - q[2]) ** 2;
      if (dSq < bestSq) {
        bestSq = dSq; pA = [ax[i], ay[i], az[i]]; pB = q;
        if (bestSq <= 1e-20) return {dSq: 0, pA, pB, hit: true};
      }
    }
    for (let j = 0; j < 3; j++) {
      const q = pointTriClosest(bx[j], by[j], bz[j], a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
      const dSq = (bx[j] - q[0]) ** 2 + (by[j] - q[1]) ** 2 + (bz[j] - q[2]) ** 2;
      if (dSq < bestSq) {
        bestSq = dSq; pA = q; pB = [bx[j], by[j], bz[j]];
        if (bestSq <= 1e-20) return {dSq: 0, pA, pB, hit: true};
      }
    }
    return pA ? {dSq: bestSq, pA, pB, hit: false} : null;
  }

  // ---------------------------------------------------------------- per-mesh BVH
  function buildBVH(tris, samples = null) {
    const N = (tris?.length || 0) / 9;
    if (N <= 0) return {tris: new Float64Array(0), triBox: new Float64Array(0), order: new Int32Array(0), nodes: [], box: [0, 0, 0, 0, 0, 0], count: 0, samples: []};
    const triBox = new Float64Array(N * 6), cent = new Float64Array(N * 3), order = new Int32Array(N);
    for (let t = 0; t < N; t++) {
      const k = t * 9, b = t * 6, c = t * 3;
      const x0 = Math.min(tris[k], tris[k + 3], tris[k + 6]), x1 = Math.max(tris[k], tris[k + 3], tris[k + 6]);
      const y0 = Math.min(tris[k + 1], tris[k + 4], tris[k + 7]), y1 = Math.max(tris[k + 1], tris[k + 4], tris[k + 7]);
      const z0 = Math.min(tris[k + 2], tris[k + 5], tris[k + 8]), z1 = Math.max(tris[k + 2], tris[k + 5], tris[k + 8]);
      triBox[b] = x0; triBox[b + 1] = y0; triBox[b + 2] = z0; triBox[b + 3] = x1; triBox[b + 4] = y1; triBox[b + 5] = z1;
      cent[c] = (x0 + x1) * 0.5; cent[c + 1] = (y0 + y1) * 0.5; cent[c + 2] = (z0 + z1) * 0.5;
      order[t] = t;
    }
    const nodes = [];
    function build(start, end) {
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
      for (let i = start; i < end; i++) {
        const idx = order[i], b = idx * 6, c = idx * 3;
        if (triBox[b] < x0) x0 = triBox[b]; if (triBox[b + 1] < y0) y0 = triBox[b + 1]; if (triBox[b + 2] < z0) z0 = triBox[b + 2];
        if (triBox[b + 3] > x1) x1 = triBox[b + 3]; if (triBox[b + 4] > y1) y1 = triBox[b + 4]; if (triBox[b + 5] > z1) z1 = triBox[b + 5];
        if (cent[c] < cx0) cx0 = cent[c]; if (cent[c + 1] < cy0) cy0 = cent[c + 1]; if (cent[c + 2] < cz0) cz0 = cent[c + 2];
        if (cent[c] > cx1) cx1 = cent[c]; if (cent[c + 1] > cy1) cy1 = cent[c + 1]; if (cent[c + 2] > cz1) cz1 = cent[c + 2];
      }
      const box = [x0, y0, z0, x1, y1, z1], ni = nodes.length;
      const count = end - start;
      if (count <= 4) { nodes.push({b: box, start, count, left: -1, right: -1}); return ni; }
      const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
      const ax = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
      const ext = ax === 0 ? ex : ax === 1 ? ey : ez;
      let mid = (start + end) >> 1;
      if (ext > 1e-12) {
        const split = (ax === 0 ? cx0 + cx1 : ax === 1 ? cy0 + cy1 : cz0 + cz1) * 0.5;
        let i = start, j = end - 1;
        while (i <= j) {
          if (cent[order[i] * 3 + ax] < split) i++;
          else { const tmp = order[i]; order[i] = order[j]; order[j] = tmp; j--; }
        }
        if (i > start && i < end) mid = i;
      }
      nodes.push({b: box, start: 0, count: 0, left: -1, right: -1});
      const left = build(start, mid), right = build(mid, end);
      nodes[ni].left = left; nodes[ni].right = right;
      return ni;
    }
    build(0, N);
    const defaultSamples = samples && samples.length ? samples : [[tris[0], tris[1], tris[2]]];
    return {tris, triBox, order, nodes, box: nodes[0].b, count: N, samples: defaultSamples};
  }

  // Dual-ray (+X and -X) closed-solid containment test accelerated by BVH.
  // Both +X and -X must cross the closed boundary an odd number of times.
  function pointInsideBVH(bvh, p) {
    if (!bvh.count) return false;
    const b0 = bvh.box;
    if (p[0] <= b0[0] || p[0] >= b0[3] || p[1] <= b0[1] || p[1] >= b0[4] || p[2] <= b0[2] || p[2] >= b0[5]) return false;
    const T = bvh.tris, nodes = bvh.nodes, order = bvh.order;
    const px = p[0], y = p[1] + 1.234567e-7, z = p[2] + 2.345678e-7;
    function rayCount(dirPos) {
      let crossings = 0;
      const stack = [0];
      while (stack.length) {
        const nd = nodes[stack.pop()], bb = nd.b;
        if (y < bb[1] || y > bb[4] || z < bb[2] || z > bb[5]) continue;
        if (dirPos ? bb[3] < px : bb[0] > px) continue;
        if (nd.left < 0) {
          for (let i = nd.start, e = nd.start + nd.count; i < e; i++) {
            const t = order[i] * 9;
            const ay = T[t + 1], by = T[t + 4], cy = T[t + 7], az = T[t + 2], bz = T[t + 5], cz = T[t + 8];
            if ((ay > y && by > y && cy > y) || (ay < y && by < y && cy < y) || (az > z && bz > z && cz > z) || (az < z && bz < z && cz < z)) continue;
            const det = (by - ay) * (cz - az) - (cy - ay) * (bz - az);
            if (Math.abs(det) < 1e-14) continue;
            const u = ((y - ay) * (cz - az) - (cy - ay) * (z - az)) / det;
            const v = ((by - ay) * (z - az) - (y - ay) * (bz - az)) / det;
            if (u < 0 || v < 0 || u + v > 1) continue;
            const x = T[t] + u * (T[t + 3] - T[t]) + v * (T[t + 6] - T[t]);
            if (dirPos ? x > px : x < px) crossings++;
          }
        } else {
          stack.push(nd.left, nd.right);
        }
      }
      return crossings;
    }
    return (rayCount(true) & 1) === 1 && (rayCount(false) & 1) === 1;
  }

  // Exact minimum distance from point p to the surface of a BVH mesh.
  function pointBVHDistance(bvh, p, maxDist = Infinity) {
    if (!bvh.count) return {d: Infinity, pt: null};
    const px = p[0], py = p[1], pz = p[2], T = bvh.tris, nodes = bvh.nodes, order = bvh.order;
    let bestSq = Number.isFinite(maxDist) ? maxDist * maxDist : Infinity, bestPt = null;
    const stack = [0];
    while (stack.length) {
      const nd = nodes[stack.pop()];
      if (pointBoxDistSq(px, py, pz, nd.b) >= bestSq) continue;
      if (nd.left < 0) {
        for (let i = nd.start, e = nd.start + nd.count; i < e; i++) {
          const t = order[i] * 9;
          const q = pointTriClosest(px, py, pz, T[t], T[t + 1], T[t + 2], T[t + 3], T[t + 4], T[t + 5], T[t + 6], T[t + 7], T[t + 8]);
          const dSq = (px - q[0]) ** 2 + (py - q[1]) ** 2 + (pz - q[2]) ** 2;
          if (dSq < bestSq) { bestSq = dSq; bestPt = q; }
        }
      } else {
        const dl = pointBoxDistSq(px, py, pz, nodes[nd.left].b);
        const dr = pointBoxDistSq(px, py, pz, nodes[nd.right].b);
        if (dl < dr) { if (dr < bestSq) stack.push(nd.right); if (dl < bestSq) stack.push(nd.left); }
        else { if (dl < bestSq) stack.push(nd.left); if (dr < bestSq) stack.push(nd.right); }
      }
    }
    return {d: Math.sqrt(bestSq), pt: bestPt};
  }

  // Estimate penetration depth and deepest contact point when two meshes overlap.
  function computePenetration(bvhA, bvhB, hits, contained) {
    let maxDepth = 0, bestPt = null;
    const probe = (p, otherBvh) => {
      if (!pointInsideBVH(otherBvh, p)) return;
      const r = pointBVHDistance(otherBvh, p);
      if (r.d > maxDepth) { maxDepth = r.d; bestPt = p; }
    };
    const inBox = (x, y, z, b) => x >= b[0] - EPS && x <= b[3] + EPS && y >= b[1] - EPS && y <= b[4] + EPS && z >= b[2] - EPS && z <= b[5] + EPS;
    const testedA = new Set(), testedB = new Set();
    const probeTri = (T, idx, otherBvh, tested) => {
      if (tested.has(idx)) return;
      tested.add(idx);
      const k = idx * 9, ob = otherBvh.box;
      const cx = (T[k] + T[k + 3] + T[k + 6]) / 3, cy = (T[k + 1] + T[k + 4] + T[k + 7]) / 3, cz = (T[k + 2] + T[k + 5] + T[k + 8]) / 3;
      if (inBox(cx, cy, cz, ob)) probe([cx, cy, cz], otherBvh);
      for (let v = 0; v < 9; v += 3) if (inBox(T[k + v], T[k + v + 1], T[k + v + 2], ob)) probe([T[k + v], T[k + v + 1], T[k + v + 2]], otherBvh);
    };
    for (const h of hits) {
      probeTri(bvhA.tris, h.ta, bvhB, testedA);
      probeTri(bvhB.tris, h.tb, bvhA, testedB);
    }
    // Also probe vertices of A inside B's box and vertices of B inside A's box (handles containment and deep overlap).
    const scanMesh = (src, dst, maxProbes) => {
      const T = src.tris, ob = dst.box, step = Math.max(1, Math.floor(src.count / maxProbes));
      let count = 0;
      for (let t = 0; t < src.count && count < maxProbes; t += step) {
        const k = t * 9;
        const cx = (T[k] + T[k + 3] + T[k + 6]) / 3, cy = (T[k + 1] + T[k + 4] + T[k + 7]) / 3, cz = (T[k + 2] + T[k + 5] + T[k + 8]) / 3;
        if (inBox(cx, cy, cz, ob)) { probe([cx, cy, cz], dst); count++; }
        for (let v = 0; v < 9 && count < maxProbes; v += 3) {
          if (inBox(T[k + v], T[k + v + 1], T[k + v + 2], ob)) { probe([T[k + v], T[k + v + 1], T[k + v + 2]], dst); count++; }
        }
      }
    };
    if (contained === "a-in-b" || maxDepth <= EPS) scanMesh(bvhA, bvhB, 64);
    if (contained === "b-in-a" || maxDepth <= EPS) scanMesh(bvhB, bvhA, 64);
    // Crossed-bars fallback (no triangle vertices/centroids inside the other solid):
    // project the hit-region centre onto each intersecting triangle's face and test containment.
    if (hits.length && maxDepth <= EPS) {
      let hx = 0, hy = 0, hz = 0;
      for (const h of hits) { hx += h.pt[0]; hy += h.pt[1]; hz += h.pt[2]; }
      hx /= hits.length; hy /= hits.length; hz /= hits.length;
      for (let i = 0; i < Math.min(16, hits.length); i++) {
        const h = hits[i], ka = h.ta * 9, kb = h.tb * 9, TA = bvhA.tris, TB = bvhB.tris;
        const qa = pointTriClosest(hx, hy, hz, TA[ka], TA[ka + 1], TA[ka + 2], TA[ka + 3], TA[ka + 4], TA[ka + 5], TA[ka + 6], TA[ka + 7], TA[ka + 8]);
        probe(qa, bvhB);
        const qb = pointTriClosest(hx, hy, hz, TB[kb], TB[kb + 1], TB[kb + 2], TB[kb + 3], TB[kb + 4], TB[kb + 5], TB[kb + 6], TB[kb + 7], TB[kb + 8]);
        probe(qb, bvhA);
      }
    }
    return {penetration: maxDepth, pt: bestPt};
  }

  // Binary min-heap for best-first dual-BVH traversal.
  function heapPush(h, item) {
    h.push(item);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (h[p].dSq <= h[i].dSq) break;
      const t = h[p]; h[p] = h[i]; h[i] = t; i = p;
    }
  }
  function heapPop(h) {
    const top = h[0], last = h.pop();
    if (h.length) {
      h[0] = last;
      let i = 0;
      const n = h.length;
      for (;;) {
        let s = i, l = (i << 1) + 1, r = l + 1;
        if (l < n && h[l].dSq < h[s].dSq) s = l;
        if (r < n && h[r].dSq < h[s].dSq) s = r;
        if (s === i) break;
        const t = h[i]; h[i] = h[s]; h[s] = t; i = s;
      }
    }
    return top;
  }
  const boxArea = b => { const x = b[3] - b[0], y = b[4] - b[1], z = b[5] - b[2]; return x * y + y * z + z * x; };

  // Dual-BVH exact minimum Euclidean distance, intersection, containment, and penetration depth.
  // Returns null when meshes are farther apart than maxDist.
  function bvhMeshDistance(bvhA, bvhB, maxDist, opts = {}) {
    if (!bvhA.count || !bvhB.count) return null;
    const limit = Number.isFinite(maxDist) ? maxDist + EPS : Infinity;
    let bestSq = Number.isFinite(limit) ? limit * limit : Infinity;
    const rootSq = boxBoxDistSq(bvhA.box, bvhB.box);
    if (rootSq > bestSq) return null;

    const nodesA = bvhA.nodes, nodesB = bvhB.nodes, TA = bvhA.tris, TB = bvhB.tris;
    const boxA = bvhA.triBox, boxB = bvhB.triBox, ordA = bvhA.order, ordB = bvhB.order;
    const collectHits = opts.collectHits !== false, maxHits = opts.maxHits || 48;
    const hits = [];
    let bestPA = null, bestPB = null, hit = false, tests = 0;

    const heap = [{a: 0, b: 0, dSq: rootSq}];
    while (heap.length) {
      const cur = heapPop(heap);
      if (cur.dSq > bestSq) break;
      if (hit && (!collectHits || hits.length >= maxHits)) break;
      const nA = nodesA[cur.a], nB = nodesB[cur.b];
      if (nA.left < 0 && nB.left < 0) {
        for (let i = nA.start, eA = nA.start + nA.count; i < eA; i++) {
          const ta = ordA[i], ba = ta * 6;
          const ax0 = boxA[ba], ay0 = boxA[ba + 1], az0 = boxA[ba + 2], ax1 = boxA[ba + 3], ay1 = boxA[ba + 4], az1 = boxA[ba + 5];
          for (let j = nB.start, eB = nB.start + nB.count; j < eB; j++) {
            const tb = ordB[j], bb = tb * 6;
            let dx = 0, dy = 0, dz = 0;
            if (ax1 < boxB[bb]) dx = boxB[bb] - ax1; else if (boxB[bb + 3] < ax0) dx = ax0 - boxB[bb + 3];
            if (ay1 < boxB[bb + 1]) dy = boxB[bb + 1] - ay1; else if (boxB[bb + 4] < ay0) dy = ay0 - boxB[bb + 4];
            if (az1 < boxB[bb + 2]) dz = boxB[bb + 2] - az1; else if (boxB[bb + 5] < az0) dz = az0 - boxB[bb + 5];
            if (dx * dx + dy * dy + dz * dz > bestSq) continue;
            tests++;
            const r = triTriDistance(TA, ta * 9, TB, tb * 9, bestSq);
            if (!r) continue;
            if (r.hit || r.dSq <= 1e-18) {
              hit = true; bestSq = 0; bestPA = r.pA; bestPB = r.pB;
              if (collectHits) {
                hits.push({ta, tb, pt: r.pA});
                if (hits.length >= maxHits) break;
              } else {
                break;
              }
            } else if (r.dSq < bestSq) {
              bestSq = r.dSq; bestPA = r.pA; bestPB = r.pB;
            }
          }
          if (hit && (!collectHits || hits.length >= maxHits)) break;
        }
      } else if (nB.left < 0 || (nA.left >= 0 && boxArea(nA.b) >= boxArea(nB.b))) {
        const dL = boxBoxDistSq(nodesA[nA.left].b, nB.b);
        if (dL <= bestSq) heapPush(heap, {a: nA.left, b: cur.b, dSq: dL});
        const dR = boxBoxDistSq(nodesA[nA.right].b, nB.b);
        if (dR <= bestSq) heapPush(heap, {a: nA.right, b: cur.b, dSq: dR});
      } else {
        const dL = boxBoxDistSq(nA.b, nodesB[nB.left].b);
        if (dL <= bestSq) heapPush(heap, {a: cur.a, b: nB.left, dSq: dL});
        const dR = boxBoxDistSq(nA.b, nodesB[nB.right].b);
        if (dR <= bestSq) heapPush(heap, {a: cur.a, b: nB.right, dSq: dR});
      }
    }

    // Closed-solid containment check when surfaces do not intersect but AABBs overlap.
    let contained = null;
    if (!hit && rootSq <= EPS * EPS && opts.containment !== false) {
      for (const s of bvhA.samples) {
        if (pointInsideBVH(bvhB, s)) { hit = true; contained = "a-in-b"; bestSq = 0; bestPA = s; bestPB = s; break; }
      }
      if (!hit) {
        for (const s of bvhB.samples) {
          if (pointInsideBVH(bvhA, s)) { hit = true; contained = "b-in-a"; bestSq = 0; bestPA = s; bestPB = s; break; }
        }
      }
    }

    if (hit) {
      let contact = bestPA;
      if (hits.length) {
        let cx = 0, cy = 0, cz = 0;
        for (const h of hits) { cx += h.pt[0]; cy += h.pt[1]; cz += h.pt[2]; }
        contact = [cx / hits.length, cy / hits.length, cz / hits.length];
      }
      let penetration = 0;
      if (opts.penetration !== false) {
        const pen = computePenetration(bvhA, bvhB, hits, contained);
        penetration = pen.penetration;
        if (contained && pen.pt) contact = pen.pt;
      }
      return {d: 0, pA: contact, pB: contact, hit: true, penetration, contained, tests};
    }
    if (!bestPA || bestSq > limit * limit) return null;
    return {d: Math.sqrt(bestSq), pA: bestPA, pB: bestPB, hit: false, penetration: 0, contained: null, tests};
  }

  // ---------------------------------------------------------------- polygon triangulation (ear-clipping)
  // Triangulates a simple 2D polygon (convex or concave) into index triples (CCW).
  function signedArea2(P) {
    let a = 0;
    for (let i = 0, j = P.length - 1; i < P.length; j = i++) a += P[j][0] * P[i][1] - P[i][0] * P[j][1];
    return a * 0.5;
  }
  function isConvexPoly(P) {
    const n = P.length;
    if (n < 3) return true;
    let sign = 0;
    for (let i = 0; i < n; i++) {
      const a = P[i], b = P[(i + 1) % n], c = P[(i + 2) % n];
      const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      if (Math.abs(cr) <= 1e-12) continue;
      const s = cr > 0 ? 1 : -1;
      if (sign && s !== sign) return false;
      sign = s;
    }
    return true;
  }
  function pointInTri2(px, py, ax, ay, bx, by, cx, cy) {
    const c1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
    const c2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
    const c3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
    return c1 >= -1e-12 && c2 >= -1e-12 && c3 >= -1e-12;
  }
  function earClip(P) {
    const n = P.length;
    if (n < 3) return [];
    const idx = [];
    for (let i = 0; i < n; i++) idx.push(i);
    const out = [];
    let guard = n * n + 8;
    while (idx.length > 3 && guard-- > 0) {
      let clipped = false;
      for (let i = 0; i < idx.length; i++) {
        const ip = idx[(i + idx.length - 1) % idx.length], ic = idx[i], inx = idx[(i + 1) % idx.length];
        const a = P[ip], b = P[ic], c = P[inx];
        if ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) <= 1e-12) continue;
        let ok = true;
        for (let j = 0; j < idx.length; j++) {
          const k = idx[j];
          if (k === ip || k === ic || k === inx) continue;
          if (pointInTri2(P[k][0], P[k][1], a[0], a[1], b[0], b[1], c[0], c[1])) { ok = false; break; }
        }
        if (ok) { out.push(ip, ic, inx); idx.splice(i, 1); clipped = true; break; }
      }
      if (!clipped) break;
    }
    if (idx.length === 3) out.push(idx[0], idx[1], idx[2]);
    return out;
  }

  // Triangulate a prism body {pts, z0, z1, M} into a closed world-space triangle array + BVH.
  function prismBVH(b, lift = false) {
    let z0 = b.z0, z1 = b.z1;
    if (lift) {
      if (z1 > 0 && z0 < SEAT) z0 = Math.min(z1, SEAT);
      else if (z1 <= 0 && z1 > -SEAT) z1 = Math.max(z0, -SEAT);
      if (!(z1 > z0)) return null;
    }
    const clean = [];
    for (let i = 0; i < b.pts.length; i++) {
      const p = b.pts[i], q = b.pts[(i + 1) % b.pts.length];
      if (Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-9) clean.push(p);
    }
    if (clean.length < 3) return null;
    const pts = signedArea2(clean) < 0 ? clean.slice().reverse() : clean;
    const cap = earClip(pts), n = pts.length;
    const {point} = globalThis.WaffleGeometry.affine3D;
    const bot = pts.map(q => point(b.M, [q[0], q[1], z0]));
    const top = pts.map(q => point(b.M, [q[0], q[1], z1]));
    const numTris = (cap.length / 3) * 2 + n * 2;
    const T = new Float64Array(numTris * 9);
    let o = 0;
    const emit = (u, v, w) => { T[o++] = u[0]; T[o++] = u[1]; T[o++] = u[2]; T[o++] = v[0]; T[o++] = v[1]; T[o++] = v[2]; T[o++] = w[0]; T[o++] = w[1]; T[o++] = w[2]; };
    for (let i = 0; i < cap.length; i += 3) {
      emit(top[cap[i]], top[cap[i + 1]], top[cap[i + 2]]);
      emit(bot[cap[i]], bot[cap[i + 2]], bot[cap[i + 1]]);
    }
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      emit(bot[i], bot[j], top[j]);
      emit(bot[i], top[j], top[i]);
    }
    // Interior sample point (centroid of first cap triangle, mid-height) for containment tests.
    let sample = [(bot[0][0] + top[0][0]) * 0.5, (bot[0][1] + top[0][1]) * 0.5, (bot[0][2] + top[0][2]) * 0.5];
    if (cap.length >= 3) {
      const a = pts[cap[0]], c = pts[cap[1]], d = pts[cap[2]];
      sample = point(b.M, [(a[0] + c[0] + d[0]) / 3, (a[1] + c[1] + d[1]) / 3, (z0 + z1) * 0.5]);
    }
    return buildBVH(T, [sample]);
  }

  // Transform tessellated STEP parts into a world-space triangle array + BVH.
  function stepBVH(b, lift = false) {
    const parts = b.stepResult?.parts;
    if (!parts?.length) return null;
    let totalTris = 0;
    for (const g of parts) totalTris += (g.indices?.length || 0) / 3;
    if (totalTris <= 0) return null;
    const W = b.stepMatrix;
    const lx = lift ? b.M[8] * SEAT : 0, ly = lift ? b.M[9] * SEAT : 0, lz = lift ? b.M[10] * SEAT : 0;
    const T = new Float64Array(totalTris * 9);
    const samples = [];
    const m0 = W[0], m1 = W[1], m2 = W[2], m4 = W[4], m5 = W[5], m6 = W[6], m8 = W[8], m9 = W[9], m10 = W[10];
    const m12 = W[12] + lx, m13 = W[13] + ly, m14 = W[14] + lz;
    let o = 0;
    for (const g of parts) {
      const P = g.positions, I = g.indices;
      if (!I?.length) continue;
      let sx = 0, sy = 0, sz = 0, sc = 0;
      for (let i = 0; i < I.length; i++) {
        const v = I[i] * 3, px = P[v], py = P[v + 1], pz = P[v + 2];
        const wx = m0 * px + m4 * py + m8 * pz + m12;
        const wy = m1 * px + m5 * py + m9 * pz + m13;
        const wz = m2 * px + m6 * py + m10 * pz + m14;
        T[o++] = wx; T[o++] = wy; T[o++] = wz;
        if (sc < 12) { sx += wx; sy += wy; sz += wz; sc++; }
      }
      if (sc > 0) samples.push([sx / sc, sy / sc, sz / sc]);
    }
    return buildBVH(T, samples);
  }

  function bvhOf(b, lift = false) {
    if (lift) {
      if (b.liftedBvh !== undefined) return b.liftedBvh;
      return (b.liftedBvh = b.hasStepMesh ? stepBVH(b, true) : prismBVH(b, true));
    }
    if (b.bvh !== undefined) return b.bvh;
    return (b.bvh = b.hasStepMesh ? stepBVH(b, false) : prismBVH(b, false));
  }

  // ---------------------------------------------------------------- bodies
  // Each body: {id, ref, side, part, M (column-major), pts (local outline, Y up), z0, z1, box (world AABB),
  //             hasStepMesh, stepResult, stepMatrix, geometry ("step"|"prism"|"box")}.
  function bodies(doc, defs, o = {}) {
    const S = globalThis.WaffleSTEP, A = globalThis.WaffleGeometry.affine3D, t0 = now();
    if (!S) throw Error("Component clearance needs the 3D geometry module (step-export.js).");
    const t = o.t > 0 ? Math.min(1, o.t) : 0, folded = t > 0 && !!globalThis.WaffleFlexFold?.hasBends?.(doc);
    const m = S.model(projectOf(doc, defs, o.project), doc, {holes: false, vias: false, copper: false, silk: false, bodyEnvelopes: true, fold: folded ? t : 0, variant: o.variant});
    const list = [], items = new Map((doc.items || []).map(i => [i.id, i]));
    for (const p of m.parts) {
      let pts, z0, z1, stepResult = null, stepMatrix = null, hasStepMesh = false;
      if (p.source === "model") {
        // Real tessellated STEP geometry when available (and not in explicit box mode).
        const tm = typeof o.modelMesh === "function" ? o.modelMesh(p.model.asset || p.model.text, p.model.text)
          : p.model.text ? globalThis.WaffleSTEPImport?.ensure?.(p.model.text)
          : p.model.asset ? globalThis.WaffleSTEPImport?.cachedAsset?.(p.model.asset) : null;
        const tb = tm?.bbox || p.model.data?.bbox;
        if (!tb) continue;
        const [x0, y0, lo, x1, y1, hi] = A.bounds(p.model.placement.matrix, tb);
        pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]; z0 = lo; z1 = hi;
        if (o.mode !== "boxes" && tm?.parts?.length && tm.parts.some(g => g.indices?.length >= 3)) {
          stepResult = tm;
          stepMatrix = mul4(p.matrix, p.model.placement.matrix);
          hasStepMesh = true;
        }
      } else {
        const f = S.flattenLoop(p.body.loops[0], 0.02); pts = [];
        for (let i = 0; i < f.length; i += 2) pts.push([f[i], f[i + 1]]);
        z0 = p.body.z0; z1 = p.body.z1;
      }
      if (o.mode === "boxes") {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const q of pts) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
        pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
      }
      if (pts.length < 3 || !(z1 > z0)) continue;
      const M = Array.from(p.matrix);
      let box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      if (hasStepMesh) {
        let vertCount = 0;
        for (const g of stepResult.parts) vertCount += (g.positions?.length || 0) / 3;
        if (vertCount > 0 && vertCount <= 50000) {
          const W = stepMatrix;
          for (const g of stepResult.parts) {
            const P = g.positions;
            for (let i = 0; i < P.length; i += 3) {
              const px = P[i], py = P[i + 1], pz = P[i + 2];
              const wx = W[0] * px + W[4] * py + W[8] * pz + W[12];
              const wy = W[1] * px + W[5] * py + W[9] * pz + W[13];
              const wz = W[2] * px + W[6] * py + W[10] * pz + W[14];
              if (wx < box[0]) box[0] = wx; if (wy < box[1]) box[1] = wy; if (wz < box[2]) box[2] = wz;
              if (wx > box[3]) box[3] = wx; if (wy > box[4]) box[4] = wy; if (wz > box[5]) box[5] = wz;
            }
          }
        } else {
          box = A.bounds(stepMatrix, stepResult.bbox || p.model.data.bbox);
        }
      } else {
        for (const q of pts) for (const z of [z0, z1]) {
          const w = A.point(M, [q[0], q[1], z]);
          for (let k = 0; k < 3; k++) { box[k] = Math.min(box[k], w[k]); box[k + 3] = Math.max(box[k + 3], w[k]); }
        }
      }
      const it = items.get(p.id);
      const authoredSolid = it?.kind === "part" && p.source === "extruded" && p.body.loops.length === 1 && p.body.loops[0].every(s => !s.c);
      const geometry = hasStepMesh ? "step" : o.mode === "boxes" ? "box" : "prism";
      list.push({
        id: p.id, item: it, ref: p.ref, side: p.side, source: p.source, component: it?.kind === "part",
        authoredSolid, M, pts, z0, z1, box, index: list.length, xy: it ? [it.x, it.y] : [M[12], -M[13]],
        hasStepMesh, stepResult, stepMatrix, geometry, convex: !hasStepMesh && isConvexPoly(pts)
      });
    }
    return {list, model: m, folded, t: folded ? t : 0, ms: now() - t0};
  }

  // ---------------------------------------------------------------- parallel-axis frame
  function frameOf(b) {
    if (b.frame) return b.frame;
    let a = [b.M[8], b.M[9], b.M[10]];
    const s = a[2] < -1e-9 || Math.abs(a[2]) <= 1e-9 && (a[1] < -1e-9 || Math.abs(a[1]) <= 1e-9 && a[0] < 0) ? -1 : 1;
    a = a.map(v => v * s);
    const key = a.map(v => Math.round(v * 1e6)).join(",");
    const ax = Math.abs(a[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1], e1 = norm(cross(ax, a)), e2 = cross(a, e1);
    const flat = key === "0,0,1000000";
    const E1 = flat ? [1, 0, 0] : e1, E2 = flat ? [0, 1, 0] : e2;
    const {point} = globalThis.WaffleGeometry.affine3D;
    const poly = b.pts.map(q => { const w = point(b.M, [q[0], q[1], 0]); return [dot(w, E1), dot(w, E2)]; });
    const o = dot(point(b.M, [0, 0, 0]), a), h = [o + b.z0 * s, o + b.z1 * s].sort((x, y) => x - y);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of poly) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
    return (b.frame = {key, axis: a, E1, E2, poly, h, box2: [x0, y0, x1, y1], flat});
  }

  // ---------------------------------------------------------------- 2D polygon distance
  const {inRing, projectPointOnSegment, strictCrossing} = globalThis.WaffleGeometry;
  function polyDist(A, B) {
    if (inRing(A[0], B)) return {d: 0, at: A[0]};
    if (inRing(B[0], A)) return {d: 0, at: B[0]};
    let best = {d: Infinity, at: A[0]};
    for (let i = 0; i < A.length; i++) {
      const a = A[i], a2 = A[(i + 1) % A.length];
      for (let j = 0; j < B.length; j++) {
        const b = B[j], b2 = B[(j + 1) % B.length];
        if (strictCrossing(a, a2, b, b2)) return {d: 0, at: a};
        const q = projectPointOnSegment(a, b, b2), da = Math.hypot(a[0] - q[0], a[1] - q[1]);
        if (da < best.d) best = {d: da, at: [(a[0] + q[0]) / 2, (a[1] + q[1]) / 2]};
        const p = projectPointOnSegment(b, a, a2), db = Math.hypot(b[0] - p[0], b[1] - p[1]);
        if (db < best.d) best = {d: db, at: [(b[0] + p[0]) / 2, (b[1] + p[1]) / 2]};
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- GJK distance (convex hulls)
  const support = (P, d) => { let bi = 0, bv = -Infinity; for (let i = 0; i < P.length; i += 3) { const v = P[i] * d[0] + P[i + 1] * d[1] + P[i + 2] * d[2]; if (v > bv) { bv = v; bi = i; } } return [P[bi], P[bi + 1], P[bi + 2]]; };
  function segClosest(a, b) {
    const ab = sub(b, a), l = dot(ab, ab), t = l > 0 ? Math.max(0, Math.min(1, -dot(a, ab) / l)) : 0;
    return t <= 0 ? {p: a, s: [a]} : t >= 1 ? {p: b, s: [b]} : {p: addS(a, ab, t), s: [a, b]};
  }
  function triClosest(a, b, c) {
    const ab = sub(b, a), ac = sub(c, a), ap = [-a[0], -a[1], -a[2]];
    const d1 = dot(ab, ap), d2 = dot(ac, ap); if (d1 <= 0 && d2 <= 0) return {p: a, s: [a]};
    const bp = [-b[0], -b[1], -b[2]], d3 = dot(ab, bp), d4 = dot(ac, bp); if (d3 >= 0 && d4 <= d3) return {p: b, s: [b]};
    const vc = d1 * d4 - d3 * d2; if (vc <= 0 && d1 >= 0 && d3 <= 0) return {p: addS(a, ab, d1 / (d1 - d3)), s: [a, b]};
    const cp = [-c[0], -c[1], -c[2]], d5 = dot(ab, cp), d6 = dot(ac, cp); if (d6 >= 0 && d5 <= d6) return {p: c, s: [c]};
    const vb = d5 * d2 - d1 * d6; if (vb <= 0 && d2 >= 0 && d6 <= 0) return {p: addS(a, ac, d2 / (d2 - d6)), s: [a, c]};
    const va = d3 * d6 - d5 * d4; if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return {p: addS(b, sub(c, b), (d4 - d3) / ((d4 - d3) + (d5 - d6))), s: [b, c]};
    const den = 1 / (va + vb + vc); return {p: addS(addS(a, ab, vb * den), ac, vc * den), s: [a, b, c]};
  }
  function tetClosest(a, b, c, d) {
    const side = (p, q, r, s) => { const n = cross(sub(q, p), sub(r, p)); return [dot(n, [-p[0], -p[1], -p[2]]), dot(n, sub(s, p))]; };
    let best = null;
    for (const [p, q, r, s] of [[a, b, c, d], [a, c, d, b], [a, d, b, c], [b, d, c, a]]) {
      const [o, w] = side(p, q, r, s);
      if (o * w < 0 || Math.abs(w) < 1e-18) { const t = triClosest(p, q, r); if (!best || dot(t.p, t.p) < dot(best.p, best.p)) best = t; }
    }
    return best || {p: [0, 0, 0], s: [a, b, c, d]};
  }
  function gjk(A, B) {
    const sup = d => sub(support(A, d), support(B, [-d[0], -d[1], -d[2]]));
    let v = sub([A[0], A[1], A[2]], [B[0], B[1], B[2]]), S = [];
    for (let it = 0; it < 64; it++) {
      const vv = dot(v, v);
      if (vv < 1e-18) return 0;
      const w = sup([-v[0], -v[1], -v[2]]);
      if (vv - dot(v, w) <= 1e-10 * Math.max(1, vv) || S.some(s => Math.abs(s[0] - w[0]) + Math.abs(s[1] - w[1]) + Math.abs(s[2] - w[2]) < 1e-12)) return Math.sqrt(vv);
      S.push(w);
      const r = S.length === 1 ? {p: S[0], s: [S[0]]} : S.length === 2 ? segClosest(S[0], S[1]) : S.length === 3 ? triClosest(S[0], S[1], S[2]) : tetClosest(S[0], S[1], S[2], S[3]);
      v = r.p; S = r.s;
      if (S.length === 4) return 0;
    }
    return Math.sqrt(dot(v, v));
  }
  function hull(b, lift) {
    if (b.hull && !lift) return b.hull;
    let z0 = b.z0, z1 = b.z1;
    if (lift) { if (z1 > 0 && z0 < SEAT) z0 = Math.min(z1, SEAT); else if (z1 <= 0 && z1 > -SEAT) z1 = Math.max(z0, -SEAT); if (!(z1 > z0)) return null; }
    const out = [], {point} = globalThis.WaffleGeometry.affine3D;
    for (const q of b.pts) for (const z of [z0, z1]) out.push(...point(b.M, [q[0], q[1], z]));
    if (!lift) b.hull = out;
    return out;
  }
  const centre = b => [(b.box[0] + b.box[3]) / 2, (b.box[1] + b.box[4]) / 2, (b.box[2] + b.box[5]) / 2];

  // ---------------------------------------------------------------- broad phase
  function pairs(list, reach, use3d, fn, verticalReach = reach) {
    if (list.length < 2) return 0;
    let size = 0;
    for (const b of list) size += Math.max(b.box[3] - b.box[0], b.box[4] - b.box[1]);
    const cell = Math.max(0.5, size / list.length * 2 + reach), grid = new Map(), seen = new Set();
    const k3 = (x, y, z) => (x * 73856093) ^ (y * 19349663) ^ (z * 83492791);
    const range = (lo, hi) => [Math.floor(lo / cell), Math.floor(hi / cell)];
    let tests = 0;
    for (const b of list) {
      const [x0, x1] = range(b.box[0] - reach / 2, b.box[3] + reach / 2), [y0, y1] = range(b.box[1] - reach / 2, b.box[4] + reach / 2);
      const [z0, z1] = use3d ? range(b.box[2] - reach / 2, b.box[5] + reach / 2) : [0, 0];
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
        const key = k3(x, y, z), l = grid.get(key);
        if (!l) { grid.set(key, [b.index]); continue; }
        for (const j of l) {
          const a = list[j], pk = j * 1048576 + b.index;
          if (seen.has(pk)) continue;
          seen.add(pk);
          if (a.box[0] - b.box[3] > reach || b.box[0] - a.box[3] > reach || a.box[1] - b.box[4] > reach || b.box[1] - a.box[4] > reach || a.box[2] - b.box[5] > verticalReach || b.box[2] - a.box[5] > verticalReach) continue;
          tests++; fn(a, b);
        }
        l.push(b.index);
      }
    }
    return tests;
  }

  // ---------------------------------------------------------------- board & enclosure BVHs
  function boardBVH(model) {
    const S = globalThis.WaffleSTEP;
    const mesh = S.mesh({...model, parts: [], layers: []}, {tolerance: 0.05});
    let total = 0;
    for (const p of mesh.parts) if (p.kind === "board" || p.kind === "stiffener") total += p.indices.length / 3;
    const T = new Float64Array(total * 9), samples = [];
    let o = 0;
    for (const p of mesh.parts) {
      if (p.kind !== "board" && p.kind !== "stiffener") continue;
      const P = p.positions, I = p.indices;
      if (!I.length) continue;
      let sx = 0, sy = 0, sz = 0, sc = 0;
      for (let i = 0; i < I.length; i++) {
        const v = I[i] * 3;
        const x = P[v], y = P[v + 1], z = P[v + 2];
        T[o++] = x; T[o++] = y; T[o++] = z;
        if (sc < 12) { sx += x; sy += y; sz += z; sc++; }
      }
      if (sc > 0) samples.push([sx / sc, sy / sc, sz / sc]);
    }
    return buildBVH(T, samples);
  }

  const embeddedEncCache = new Map();
  function enclosureFromStepText(text, meta = {}) {
    const off = Array.isArray(meta.offset) ? meta.offset.map(v => +v || 0) : [0, 0, 0];
    const rz = Number.isFinite(+meta.rz) ? +meta.rz : 0;
    const key = text.length + "|" + off.join(",") + "|" + rz + "|" + text.slice(0, 64) + "|" + text.slice(-64);
    const hit = embeddedEncCache.get(key);
    if (hit && hit.text === text) return hit.enc;
    const SI = globalThis.WaffleSTEPImport;
    if (!SI?.ensure) return null;
    const res = SI.ensure(text);
    if (res.error || !res.parts?.length) return null;
    let total = 0;
    for (const p of res.parts) total += p.indices.length / 3;
    const T = new Float64Array(total * 9), b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const c = Math.cos(rz * D2R), s = Math.sin(rz * D2R), samples = [];
    let o = 0;
    for (const p of res.parts) {
      const P = p.positions, I = p.indices;
      let sx = 0, sy = 0, sz = 0, sc = 0;
      for (let i = 0; i < I.length; i++) {
        const v = I[i] * 3;
        const x = P[v] * c - P[v + 1] * s + off[0], y = P[v] * s + P[v + 1] * c + off[1], z = P[v + 2] + off[2];
        T[o++] = x; T[o++] = y; T[o++] = z;
        if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (z < b[2]) b[2] = z;
        if (x > b[3]) b[3] = x; if (y > b[4]) b[4] = y; if (z > b[5]) b[5] = z;
        if (sc < 12) { sx += x; sy += y; sz += z; sc++; }
      }
      if (sc > 0) samples.push([sx / sc, sy / sc, sz / sc]);
    }
    const enc = {name: String(meta.name || "Enclosure"), tris: T, bbox: b, triangles: total, offset: off, rz, gap: meta.gap, bvh: buildBVH(T, samples)};
    if (embeddedEncCache.size > 16) embeddedEncCache.delete(embeddedEncCache.keys().next().value);
    embeddedEncCache.set(key, {text, enc});
    return enc;
  }

  function enclosureBVH(enc) {
    if (!enc) return null;
    if (enc.bvh && enc.bvh.tris === enc.tris) return enc.bvh;
    if (enc.tris?.length) {
      const samples = [];
      if (enc.parts?.length && enc.matrix) {
        const M = enc.matrix;
        for (const p of enc.parts) {
          if (!p.positions?.length) continue;
          const px = p.positions[0], py = p.positions[1], pz = p.positions[2];
          samples.push([M[0] * px + M[4] * py + M[8] * pz + M[12], M[1] * px + M[5] * py + M[9] * pz + M[13], M[2] * px + M[6] * py + M[10] * pz + M[14]]);
        }
      }
      enc.bvh = buildBVH(enc.tris, samples);
      return enc.bvh;
    }
    return null;
  }

  // Resolve an enclosure from opts.enclosure, WaffleMCADStep.current(doc), or doc.mcad.enclosure.text.
  function resolveEnclosure(doc, opts = {}) {
    if (opts.enclosure === false) return {enc: null, missing: null};
    const supplied = opts.enclosure;
    if (supplied) {
      if (typeof supplied === "string") {
        const enc = enclosureFromStepText(supplied, {name: "Enclosure"});
        return {enc, missing: enc ? null : "Enclosure"};
      }
      if (supplied.tris?.length) {
        enclosureBVH(supplied);
        return {enc: supplied, missing: null};
      }
      if (typeof supplied.text === "string") {
        const enc = enclosureFromStepText(supplied.text, supplied);
        return {enc, missing: enc ? null : (supplied.name || "Enclosure")};
      }
    }
    const live = globalThis.WaffleMCADStep?.current?.(doc);
    if (live?.tris?.length) {
      enclosureBVH(live);
      return {enc: live, missing: null};
    }
    const stored = doc?.mcad?.enclosure;
    if (stored) {
      if (typeof stored.text === "string") {
        const enc = enclosureFromStepText(stored.text, stored);
        return {enc, missing: enc ? null : (stored.name || "Enclosure")};
      }
      return {enc: null, missing: stored.name || "Enclosure"};
    }
    return {enc: null, missing: null};
  }

  function hasEnclosure(doc, opts = {}) {
    if (opts.enclosure === false) return false;
    return !!(opts.enclosure || globalThis.WaffleMCADStep?.current?.(doc) || doc?.mcad?.enclosure);
  }

  // ---------------------------------------------------------------- enclosure clearance
  // Checks component bodies (real STEP meshes or triangulated prisms) and optionally the board
  // against a placed enclosure STEP mesh at fold progress `t` (0 flat .. 1 folded).
  function runEnclosurePass(doc, B, scoped, enc, opts = {}) {
    const encBvh = enclosureBVH(enc);
    if (!encBvh || !encBvh.count) return {findings: [], tests: 0};
    const gapOf = opts.gapOf || (() => Math.max(0, +(opts.gap ?? doc?.mcad?.enclosure?.gap ?? 0)));
    const ruleOf = opts.ruleOf || (() => null);
    const findings = [];
    let tests = 0;

    for (const b of scoped) {
      const r = ruleOf(b);
      if (opts.useRules && !r) continue;
      const gap = Math.max(0, +gapOf(r) || 0);
      if (b.box[3] + gap + EPS < encBvh.box[0] || b.box[0] - gap - EPS > encBvh.box[3] ||
          b.box[4] + gap + EPS < encBvh.box[1] || b.box[1] - gap - EPS > encBvh.box[4] ||
          b.box[5] + gap + EPS < encBvh.box[2] || b.box[2] - gap - EPS > encBvh.box[5]) continue;
      const bvh = bvhOf(b, false);
      if (!bvh || !bvh.count) continue;
      const res = bvhMeshDistance(bvh, encBvh, gap, {collectHits: true, penetration: true});
      if (!res) continue;
      tests += res.tests || 0;
      const hit = res.hit || res.d <= EPS;
      if (hit || res.d < gap - EPS) {
        const at = !B.folded ? [res.pA[0], -res.pA[1]] : b.xy;
        findings.push({
          a: b, b: null, rule: r, enclosure: enc.name || "Enclosure",
          kind: hit ? "enclosure-collision" : "enclosure",
          actual: hit ? 0 : res.d, required: gap, penetration: hit ? round4(res.penetration) : 0,
          at, otherAt: at, at3d: res.pA, otherAt3d: res.pB,
          folded: B.folded, foldProgress: B.t, geometry: b.geometry
        });
      }
    }

    // Board mesh against enclosure (checked at full gap when folded or explicitly requested;
    // when flat and checkBoard === "collision", still flags actual physical penetration).
    const checkBoard = opts.checkBoard ?? (B.folded ? "full" : "collision");
    if (checkBoard && checkBoard !== false) {
      const boardGap = checkBoard === "collision" ? 0 : Math.max(0, +gapOf(opts.boardRule || null) || 0);
      const bBvh = opts.boardBvh || boardBVH(B.model);
      if (bBvh && bBvh.count && boxBoxDistSq(bBvh.box, encBvh.box) <= (boardGap + EPS) ** 2) {
        const res = bvhMeshDistance(bBvh, encBvh, boardGap, {collectHits: true, penetration: true});
        if (res) {
          tests += res.tests || 0;
          const hit = res.hit || res.d <= EPS;
          if (hit || (checkBoard !== "collision" && res.d < boardGap - EPS)) {
            const at = [res.pA[0], -res.pA[1]];
            findings.push({
              a: {id: doc.id, ref: "Board", side: "Board", board: true, xy: at}, b: null,
              rule: opts.boardRule || null, enclosure: enc.name || "Enclosure", board: true,
              kind: hit ? "enclosure-collision" : "enclosure",
              actual: hit ? 0 : res.d, required: boardGap, penetration: hit ? round4(res.penetration) : 0,
              at, otherAt: at, at3d: res.pA, otherAt3d: res.pB,
              folded: B.folded, foldProgress: B.t, geometry: "board"
            });
          }
        }
      }
    }
    return {findings, tests};
  }

  function enclosureCheck(doc, defs, enc, o = {}) {
    const t0 = now();
    const resolved = enc ? resolveEnclosure(doc, {enclosure: enc}) : resolveEnclosure(doc, o);
    const target = resolved.enc;
    const gap = Math.max(0, +(o.gap ?? doc?.mcad?.enclosure?.gap ?? 0));
    const tVal = o.t === "folded" ? 1 : o.t === "flat" ? 0 : (o.t > 0 ? Math.min(1, +o.t) : 0);
    const B = bodies(doc, defs, {t: tVal, mode: o.mode, project: o.project, variant: o.variant, modelMesh: o.modelMesh});
    if (!target) {
      return {findings: [], stats: {bodies: B.list.length, tests: 0, triangles: 0, ms: Math.round((now() - t0) * 10) / 10}, gap, folded: B.folded, t: B.t, enclosure: null};
    }
    const checkBoard = o.board === true ? "full" : o.board === false ? false : (B.folded ? "full" : false);
    const res = runEnclosurePass(doc, B, B.list, target, {gap, checkBoard});
    const findings = res.findings.map(f => ({
      id: f.a.id, ref: f.a.ref, side: f.a.side, board: !!f.board,
      distance: round4(f.actual), required: f.required, penetration: f.penetration,
      kind: f.kind === "enclosure-collision" ? "collision" : "clearance",
      enclosure: f.enclosure, at3d: f.at3d, otherAt3d: f.otherAt3d, xy: f.at,
      folded: f.folded, foldProgress: f.foldProgress, geometry: f.geometry
    }));
    findings.sort((a, b) => a.distance - b.distance || (a.ref < b.ref ? -1 : 1));
    return {
      findings, gap, folded: B.folded, t: B.t, enclosure: target.name,
      stats: {bodies: B.list.length, tests: res.tests, triangles: target.triangles || (target.tris?.length || 0) / 9, ms: Math.round((now() - t0) * 10) / 10}
    };
  }

  // ---------------------------------------------------------------- check
  // opts: {t, gap, vertical, mode, board (bodies vs folded board), enclosure, enclosureGap,
  //        enclosureBoard, rules (compiled, with m1/m2), project, variant}.
  function check(doc, defs, opts = {}) {
    const t0 = now(), B = bodies(doc, defs, opts), list = B.list, findings = [];
    const stats = {bodies: list.length, pairs: 0, exact: 0, mesh: 0, hull: 0, board: 0, enclosure: 0, buildMs: B.ms};
    const rules = opts.rules?.length ? opts.rules : null, unassessed = new Set();
    const H = r => r ? r.gap ?? 0.25 : opts.gap ?? 0, V = r => r ? r.vertical ?? 0.25 : opts.vertical ?? opts.gap ?? 0;
    if (rules) {
      const n = Math.min(rules.length, 30);
      for (const b of list) {
        const o = {id: b.id, item: b.item, kind: b.item?.kind, definition: defs?.get(b.item?.def),
          net: "", component: b.ref, layer: b.side, at: b.xy};
        let m1 = 0, m2 = 0;
        for (let k = 0; k < n; k++) { if (rules[k].m1(o)) m1 |= 1 << k; if ((rules[k].m2 || rules[k].m1)(o)) m2 |= 1 << k; }
        b.m1 = m1; b.m2 = m2;
      }
    }
    const ruleOf = (a, b) => {
      if (!rules) return null;
      const m = (a.m1 & b.m2) | (b.m1 & a.m2);
      if (!m) return undefined;
      return rules[31 - Math.clz32(m & -m)];
    };
    const horizontalReach = rules ? Math.max(...rules.map(H)) : H(null), verticalReach = rules ? Math.max(...rules.map(V)) : V(null);
    const reach = B.folded ? Math.max(horizontalReach, verticalReach) : horizontalReach;
    const scoped = rules ? list.filter(b => b.m1 || b.m2) : list;
    scoped.forEach((b, i) => { b.index = i; });
    const flatXY = b => b.xy;

    stats.pairs = pairs(scoped, reach + EPS, B.folded, (a, b) => {
      if (a.id === b.id) return;
      const r = ruleOf(a, b);
      if (r === undefined || a.id === b.id) return;
      const effMode = r?.mode ?? opts.mode;
      if (effMode === "authored" && (!a.component || !b.component)) return;
      if ((r?.skipMissingBody ?? opts.skipMissingBody) && (a.source === "generated" || b.source === "generated")) return;
      if (effMode === "authored" && (!a.authoredSolid || !b.authoredSolid || B.folded)) {
        if (!a.authoredSolid) unassessed.add(a.id);
        if (!b.authoredSolid) unassessed.add(b.id);
        return;
      }
      const h = H(r), v = V(r), fa = frameOf(a), fb = frameOf(b), parallel = fa.key === fb.key;

      // Exact BVH triangle-mesh narrowphase whenever real STEP geometry is involved
      // (or a non-parallel concave prism is checked) and box mode is not requested.
      const useMesh = effMode !== "boxes" && effMode !== "authored" && (a.hasStepMesh || b.hasStepMesh || (!parallel && (!a.convex || !b.convex)));
      if (useMesh) {
        stats.mesh++;
        const bvhA = bvhOf(a, false), bvhB = bvhOf(b, false);
        if (bvhA?.count && bvhB?.count) {
          const maxR = parallel ? Math.max(h, v) : h;
          const res = bvhMeshDistance(bvhA, bvhB, maxR, {collectHits: true, penetration: true});
          if (!res) return;
          const hit = res.hit || res.d <= EPS;
          if (hit) {
            const at = fa.flat && !B.folded ? [res.pA[0], -res.pA[1]] : flatXY(a);
            const otherAt = fa.flat && !B.folded ? [res.pB[0], -res.pB[1]] : flatXY(b);
            findings.push({
              a, b, rule: r, kind: "collision", actual: 0, required: h, penetration: round4(res.penetration),
              horizontal: 0, vertical: 0, at, otherAt, at3d: res.pA, otherAt3d: res.pB,
              folded: B.folded, foldProgress: B.t, geometry: (a.hasStepMesh || b.hasStepMesh) ? "step" : "prism"
            });
            return;
          }
          if (!parallel) {
            if (res.d >= h - EPS) return;
            findings.push({
              a, b, rule: r, kind: "3d", actual: res.d, required: h, penetration: 0,
              at: flatXY(a), otherAt: flatXY(b), at3d: res.pA, otherAt3d: res.pB,
              folded: B.folded, foldProgress: B.t, geometry: (a.hasStepMesh || b.hasStepMesh) ? "step" : "prism"
            });
            return;
          }
          const dp = sub(res.pA, res.pB);
          const dh = Math.hypot(dot(dp, fa.E1), dot(dp, fa.E2));
          const dv = Math.abs(dot(dp, fa.axis));
          let kind = null, actual = res.d, required = h;
          if (dv <= EPS) {
            if (dh >= h - EPS) return;
            kind = "horizontal"; actual = dh; required = h;
          } else if (dh <= EPS) {
            if (dv >= v - EPS) return;
            kind = "vertical"; actual = dv; required = v;
          } else if (Math.abs(h - v) <= EPS) {
            if (res.d >= h - EPS) return;
            kind = "3d"; actual = res.d; required = h;
          } else {
            if (!(dh < h - EPS && dv < v - EPS)) return;
            kind = dh / h >= dv / v ? "horizontal" : "vertical";
            actual = kind === "vertical" ? dv : dh;
            required = kind === "vertical" ? v : h;
          }
          const at = fa.flat && !B.folded ? [(res.pA[0] + res.pB[0]) / 2, -(res.pA[1] + res.pB[1]) / 2] : flatXY(a);
          findings.push({
            a, b, rule: r, kind, actual, required, horizontal: dh, vertical: dv, penetration: 0,
            at, otherAt: fa.flat && !B.folded ? at : flatXY(b), at3d: res.pA, otherAt3d: res.pB,
            folded: B.folded, foldProgress: B.t, geometry: (a.hasStepMesh || b.hasStepMesh) ? "step" : "prism"
          });
          return;
        }
      }

      if (parallel) {
        stats.exact++;
        const dv = Math.max(0, Math.max(fa.h[0], fb.h[0]) - Math.min(fa.h[1], fb.h[1]));
        if (dv >= v - EPS && dv > EPS) return;
        if (fa.box2[0] - fb.box2[2] >= h || fb.box2[0] - fa.box2[2] >= h || fa.box2[1] - fb.box2[3] >= h || fb.box2[1] - fa.box2[3] >= h) return;
        const g = polyDist(fa.poly, fb.poly), dh = g.d;
        if (dh >= h - EPS && !(dh <= EPS && dv <= EPS)) return;
        const kind = dh <= EPS && dv <= EPS ? "collision" : dv <= EPS ? "horizontal" : dh <= EPS ? "vertical" : "horizontal";
        const at = fa.flat && !B.folded ? [g.at[0], -g.at[1]] : flatXY(a);
        findings.push({a, b, rule: r, kind, actual: kind === "vertical" ? dv : kind === "collision" ? 0 : dh, required: kind === "vertical" ? v : h, horizontal: dh, vertical: dv,
          at, otherAt: fa.flat && !B.folded ? at : flatXY(b), at3d: centre(a), otherAt3d: centre(b), folded: B.folded, foldProgress: B.t});
        return;
      }
      stats.hull++;
      const d = gjk(hull(a), hull(b));
      if (d >= h - EPS && d > EPS) return;
      findings.push({a, b, rule: r, kind: d <= EPS ? "collision" : "3d", actual: d, required: h, at: flatXY(a), otherAt: flatXY(b), at3d: centre(a), otherAt3d: centre(b), folded: B.folded, foldProgress: B.t, approximate: true});
    }, (B.folded ? reach : verticalReach) + EPS);

    // Bodies against the folded board (using BVH + exact triangle-mesh intersection).
    let bBvh = null;
    if (B.folded && opts.board !== false && list.length) {
      bBvh = boardBVH(B.model);
      if (bBvh.count) {
        for (const b of scoped) {
          const r = rules ? rules.find((x, k) => k < 30 && ((b.m1 | b.m2) >> k & 1) && x.board !== false && x.fold !== "flat") : null;
          if (rules && !r) continue;
          if (boxBoxDistSq(b.box, bBvh.box) > EPS * EPS) continue;
          const bodyBvh = bvhOf(b, true);
          if (!bodyBvh?.count) continue;
          const res = bvhMeshDistance(bodyBvh, bBvh, 0, {collectHits: true, penetration: true, containment: false});
          stats.board += res?.tests || 1;
          if (res && (res.hit || res.d <= EPS)) {
            findings.push({
              a: b, b: null, rule: r, kind: "board", actual: 0, required: 0, penetration: round4(res.penetration),
              at: flatXY(b), otherAt: flatXY(b), at3d: res.pA, otherAt3d: res.pB,
              folded: true, foldProgress: B.t, geometry: b.geometry
            });
          }
        }
      }
    }

    // Enclosure checks (flat and folded), when an enclosure is attached, embedded, or supplied.
    const {enc, missing: missingEnclosure} = resolveEnclosure(doc, opts);
    if (enc) {
      const wantEnc = !rules || rules.some(r => r.enclosure !== false && (!B.folded ? r.fold !== "folded" : r.fold !== "flat"));
      if (wantEnc) {
        const encGapFor = r => {
          if (opts.enclosureGap != null) return +opts.enclosureGap;
          if (r?.enclosureGap != null) return +r.enclosureGap;
          if (doc?.mcad?.enclosure?.gap != null) return +doc.mcad.enclosure.gap;
          return r ? H(r) : (opts.gap ?? 0);
        };
        const encRuleFor = b => rules ? rules.find((x, k) => k < 30 && ((b.m1 | b.m2) >> k & 1) && x.enclosure !== false) : null;
        const boardRule = rules ? rules.find(x => x.enclosure !== false && x.board !== false) : null;
        const checkBoard = opts.enclosureBoard === false ? false
          : opts.enclosureBoard === true ? "full"
          : (rules && !boardRule) ? false
          : B.folded ? "full" : "collision";
        const encRes = runEnclosurePass(doc, B, scoped, enc, {
          useRules: !!rules, ruleOf: encRuleFor, gapOf: encGapFor, boardRule, checkBoard, boardBvh: bBvh
        });
        stats.enclosure = encRes.tests;
        findings.push(...encRes.findings);
      }
    }

    stats.ms = Math.round((now() - t0) * 10) / 10;
    if (unassessed.size) stats.unassessedComponents = unassessed.size;
    if (missingEnclosure) stats.missingEnclosure = missingEnclosure;
    return {findings, stats, folded: B.folded, t: B.t};
  }

  // ---------------------------------------------------------------- DRC hooks (rules.js)
  const fmt = v => (Math.round(v * 1000) / 1000) + " mm";
  function emitFindings(res, passT, seen, flag, overrideRule) {
    const st = passT ? " (folded)" : "";
    for (const f of res.findings) {
      const aKey = f.board ? "board" : f.a.id;
      const targetKey = f.enclosure ? "enc:" + f.enclosure : (f.b?.id || "board");
      const key = f.b ? (aKey < targetKey ? aKey + "|" + targetKey : targetKey + "|" + aKey) : aKey + "|" + targetKey;
      const prev = seen.get(key);
      if (prev !== undefined && f.actual >= prev - EPS) continue;
      seen.set(key, f.actual);
      const what = {
        collision: "Bodies collide",
        horizontal: "Horizontal clearance",
        vertical: "Vertical clearance",
        "3d": "3D clearance",
        board: "Body collides with the folded board",
        "enclosure-collision": f.board ? "Board collides with enclosure" : "Body collides with enclosure",
        enclosure: f.board ? "Board enclosure clearance" : "Enclosure clearance"
      }[f.kind] || "3D clearance";
      const rhs = f.enclosure || (f.b ? f.b.ref : "board");
      const title = f.a.ref + " ↔ " + rhs + st;
      const isCollision = f.kind === "collision" || f.kind === "board" || f.kind === "enclosure-collision";
      const penText = isCollision && f.penetration > EPS ? ": penetration " + fmt(f.penetration) : "";
      const geomTag = f.geometry === "step" ? " (STEP)" : f.approximate ? " (convex hulls)" : "";
      const detail = what + (f.kind === "board" ? "" : st) +
        (isCollision ? penText : ": " + fmt(f.actual) + ", minimum " + fmt(f.required)) +
        geomTag +
        (f.kind === "horizontal" && f.vertical > EPS ? "; vertical gap " + fmt(f.vertical) : "");
      flag(overrideRule || f.rule, {
        id: f.a.id, otherId: f.b?.id || f.a.id, title, what, detail,
        actual: f.actual, required: f.required, limit: "min",
        ...(isCollision && f.penetration != null ? {penetration: f.penetration} : null),
        at: f.at, otherAt: f.otherAt, at3d: f.at3d, otherAt3d: f.otherAt3d,
        folded: !!passT, foldProgress: f.foldProgress ?? (passT ? 1 : 0),
        ...(f.enclosure ? {enclosure: f.enclosure} : null),
        ...(f.board ? {board: true} : null),
        ...(f.geometry ? {geometry: f.geometry} : null),
        refs: [f.a.ref, rhs]
      });
    }
  }

  function drc(doc, defs, {rules, flag, notes, stats, project, enclosure, enclosureGap, foldProgress}) {
    if (!rules?.length) return;
    if (!globalThis.WaffleSTEP) { notes?.push?.("Component clearance needs the 3D geometry module (step-export.js)."); return; }
    const hasBends = !!globalThis.WaffleFlexFold?.hasBends?.(doc);
    const foldedT = foldProgress > 0 ? Math.min(1, +foldProgress) : 1;
    const passes = [{t: 0, rules: rules.filter(r => r.fold !== "folded" || !hasBends)}];
    if (hasBends) passes.push({t: foldedT, rules: rules.filter(r => r.fold !== "flat")});
    const seen = new Map();
    let models = 0, missingEnc = null;
    for (const pass of passes) {
      if (!pass.rules.length) continue;
      for (const mode of [...new Set(pass.rules.map(r => r.mode === "boxes" ? "boxes" : "bodies"))]) {
        const rs = pass.rules.filter(r => (r.mode === "boxes" ? "boxes" : "bodies") === mode);
        const res = check(doc, defs, {t: pass.t, rules: rs, mode, project, enclosure, enclosureGap});
        if (stats) {
          stats.candidates += res.stats.pairs + (res.stats.enclosure || 0);
          stats.collision3d = {...(stats.collision3d || {}), [pass.t ? "folded" : "flat"]: res.stats};
        }
        models = Math.max(models, res.stats.bodies);
        if (res.stats.missingEnclosure) missingEnc = res.stats.missingEnclosure;
        if (res.stats.unassessedComponents) notes?.push?.("Component clearance needs exact source geometry for " + res.stats.unassessedComponents + " nearby components. Their envelope contacts are unassessed.");
        emitFindings(res, pass.t, seen, flag);
      }
    }
    if (missingEnc) notes?.push?.("Enclosure \"" + missingEnc + "\" is referenced but not loaded; reload it in the MCAD panel to check enclosure clearance.");
    if (!models && !hasEnclosure(doc, {enclosure})) notes?.push?.("Component clearance: no component bodies to check.");
  }

  // Standalone batch DRC hook when a board has an enclosure attached/embedded even without an
  // explicit componentClearance rule (mirrors WaffleRooms.drc).
  function drcEnclosure(doc, defs, {flag, tallies, notes, stats, project, enclosure, enclosureGap, foldProgress}) {
    if (!hasEnclosure(doc, {enclosure})) return null;
    if (!globalThis.WaffleSTEP) { notes?.push?.("Enclosure clearance needs the 3D geometry module (step-export.js)."); return null; }
    const {enc, missing} = resolveEnclosure(doc, {enclosure});
    if (!enc) {
      if (missing) notes?.push?.("Enclosure \"" + missing + "\" is referenced but not loaded; reload it in the MCAD panel to check enclosure clearance.");
      return null;
    }
    const gap = Math.max(0, +(enclosureGap ?? doc?.mcad?.enclosure?.gap ?? enc.gap ?? 1));
    const hasBends = !!globalThis.WaffleFlexFold?.hasBends?.(doc);
    const foldedT = foldProgress > 0 ? Math.min(1, +foldProgress) : 1;
    const rule = {id: "enclosure-clearance", type: "componentClearance", name: "EnclosureClearance", label: "Enclosure Clearance"};
    const seen = new Map();
    for (const passT of hasBends ? [0, foldedT] : [0]) {
      const B = bodies(doc, defs, {t: passT, project});
      const encRes = runEnclosurePass(doc, B, B.list, enc, {gap, checkBoard: B.folded ? "full" : "collision"});
      if (stats) {
        stats.candidates += encRes.tests;
        stats.collision3d = {...(stats.collision3d || {}), [passT ? "enclosureFolded" : "enclosureFlat"]: {bodies: B.list.length, enclosure: encRes.tests}};
      }
      emitFindings({findings: encRes.findings}, passT, seen, flag, rule);
    }
    return {
      id: rule.id, name: rule.name, type: rule.type, priority: 1,
      count: tallies?.get(rule.id)?.count || 0,
      description: "3D enclosure clearance (" + enc.name + ", min " + fmt(gap) + (hasBends ? ", flat and folded" : "") + ")"
    };
  }

  return Object.freeze({
    bodies, check, enclosureCheck, drc, drcEnclosure, hasEnclosure, resolveEnclosure,
    buildBVH, bvhMeshDistance, pointInsideBVH, pointBVHDistance, triTriDistance,
    gjk, hull, polyDist, pairs
  });
})();
