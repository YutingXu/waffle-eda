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
  // The narrow phase writes closest points into these scratch buffers instead of allocating:
  // PT holds a point, SS and TT hold a pair (first point at 0..2, second at 3..5).
  const PT = new Float64Array(3), SS = new Float64Array(6), TT = new Float64Array(6);
  const put = (o, i, x, y, z) => { o[i] = x; o[i + 1] = y; o[i + 2] = z; };
  const vec = (o, i = 0) => [o[i], o[i + 1], o[i + 2]];

  // Exact closest point on triangle (a, b, c) to point p (Ericson, RTCD §5.1.5), written to PT.
  // Returns the closest feature as a vertex mask: 1 a, 2 b, 4 c (3 is edge ab, 7 the face).
  function pointTriClosest(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const apx = px - ax, apy = py - ay, apz = pz - az;
    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) { put(PT, 0, ax, ay, az); return 1; }

    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { put(PT, 0, bx, by, bz); return 2; }

    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const den = d1 - d3, v = den > 1e-24 ? d1 / den : 0;
      put(PT, 0, ax + v * abx, ay + v * aby, az + v * abz);
      return 3;
    }

    const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) { put(PT, 0, cx, cy, cz); return 4; }

    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      const den = d2 - d6, w = den > 1e-24 ? d2 / den : 0;
      put(PT, 0, ax + w * acx, ay + w * acy, az + w * acz);
      return 5;
    }

    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
      const den = (d4 - d3) + (d5 - d6), w = den > 1e-24 ? (d4 - d3) / den : 0;
      put(PT, 0, bx + w * (cx - bx), by + w * (cy - by), bz + w * (cz - bz));
      return 6;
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
      const [q, k] = s1 <= s2 && s1 <= s3 ? [q1, 3] : s2 <= s3 ? [q2, 6] : [q3, 5];
      put(PT, 0, q[0], q[1], q[2]);
      return k;
    }
    const denom = 1 / sum, v = vb * denom, w = vc * denom;
    put(PT, 0, ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w);
    return 7;
  }

  // Exact closest points between two 3D line segments (p1..q1) and (p2..q2) (Ericson, RTCD §5.1.9),
  // written to SS. Returns the squared distance.
  function segSegClosest(p1x, p1y, p1z, q1x, q1y, q1z, p2x, p2y, p2z, q2x, q2y, q2z) {
    const d1x = q1x - p1x, d1y = q1y - p1y, d1z = q1z - p1z;
    const d2x = q2x - p2x, d2y = q2y - p2y, d2z = q2z - p2z;
    const rx = p1x - p2x, ry = p1y - p2y, rz = p1z - p2z;
    const a = d1x * d1x + d1y * d1y + d1z * d1z;
    const e = d2x * d2x + d2y * d2y + d2z * d2z;
    const f = d2x * rx + d2y * ry + d2z * rz;
    let s = 0, t = 0;
    if (a <= 1e-24 && e <= 1e-24) {
      put(SS, 0, p1x, p1y, p1z); put(SS, 3, p2x, p2y, p2z);
      return rx * rx + ry * ry + rz * rz;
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
    put(SS, 0, c1x, c1y, c1z); put(SS, 3, c2x, c2y, c2z);
    return ex * ex + ey * ey + ez * ez;
  }

  // Möller-Trumbore segment (p..q) vs triangle (a, b, c) intersection: adds the contact point to
  // HIT (sums of x, y, z and the count).
  const HIT = new Float64Array(4);
  function segTriIntersect(px, py, pz, qx, qy, qz, ax, ay, az, bx, by, bz, cx, cy, cz) {
    const dx = qx - px, dy = qy - py, dz = qz - pz;
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const hx = dy * e2z - dz * e2y, hy = dz * e2x - dx * e2z, hz = dx * e2y - dy * e2x;
    const det = e1x * hx + e1y * hy + e1z * hz;
    if (Math.abs(det) < 1e-14) return;
    const invDet = 1 / det;
    const sx = px - ax, sy = py - ay, sz = pz - az;
    const u = (sx * hx + sy * hy + sz * hz) * invDet;
    if (u < -1e-9 || u > 1 + 1e-9) return;
    const rx = sy * e1z - sz * e1y, ry = sz * e1x - sx * e1z, rz = sx * e1y - sy * e1x;
    const v = (dx * rx + dy * ry + dz * rz) * invDet;
    if (v < -1e-9 || u + v > 1 + 1e-9) return;
    const t = (e2x * rx + e2y * ry + e2z * rz) * invDet;
    if (t < -1e-9 || t > 1 + 1e-9) return;
    const tc = t < 0 ? 0 : t > 1 ? 1 : t;
    HIT[0] += px + dx * tc; HIT[1] += py + dy * tc; HIT[2] += pz + dz * tc; HIT[3]++;
  }

  // Exact triangle-triangle intersection and minimum squared distance in 3D, closest points in TT.
  // Returns -1 when separated by more than sqrt(maxDistSq), 0 for contact, else the squared distance.
  function triTri(T1, i1, T2, i2, maxDistSq) {
    const a0x = T1[i1], a0y = T1[i1 + 1], a0z = T1[i1 + 2];
    const a1x = T1[i1 + 3], a1y = T1[i1 + 4], a1z = T1[i1 + 5];
    const a2x = T1[i1 + 6], a2y = T1[i1 + 7], a2z = T1[i1 + 8];
    const b0x = T2[i2], b0y = T2[i2 + 1], b0z = T2[i2 + 2];
    const b1x = T2[i2 + 3], b1y = T2[i2 + 4], b1z = T2[i2 + 5];
    const b2x = T2[i2 + 6], b2y = T2[i2 + 7], b2z = T2[i2 + 8];

    // Plane separation fast-out on both triangle planes.
    let separated = false;
    const planeLimSq = Math.max(maxDistSq, 1e-18);
    const e1x = a1x - a0x, e1y = a1y - a0y, e1z = a1z - a0z;
    const e2x = a2x - a0x, e2y = a2y - a0y, e2z = a2z - a0z;
    const n1x = e1y * e2z - e1z * e2y, n1y = e1z * e2x - e1x * e2z, n1z = e1x * e2y - e1y * e2x;
    const l1Sq = n1x * n1x + n1y * n1y + n1z * n1z;
    if (l1Sq > 1e-24) {
      const s0 = (b0x - a0x) * n1x + (b0y - a0y) * n1y + (b0z - a0z) * n1z;
      const s1 = (b1x - a0x) * n1x + (b1y - a0y) * n1y + (b1z - a0z) * n1z;
      const s2 = (b2x - a0x) * n1x + (b2y - a0y) * n1y + (b2z - a0z) * n1z;
      if (s0 > 0 && s1 > 0 && s2 > 0) {
        const m = Math.min(s0, s1, s2);
        if (m * m > planeLimSq * l1Sq) return -1;
        if (m * m > 1e-18 * l1Sq) separated = true;
      } else if (s0 < 0 && s1 < 0 && s2 < 0) {
        const m = Math.max(s0, s1, s2);
        if (m * m > planeLimSq * l1Sq) return -1;
        if (m * m > 1e-18 * l1Sq) separated = true;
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
        const m = Math.min(s0, s1, s2);
        if (m * m > planeLimSq * l2Sq) return -1;
        if (m * m > 1e-18 * l2Sq) separated = true;
      } else if (s0 < 0 && s1 < 0 && s2 < 0) {
        const m = Math.max(s0, s1, s2);
        if (m * m > planeLimSq * l2Sq) return -1;
        if (m * m > 1e-18 * l2Sq) separated = true;
      }
    }

    // Non-coplanar intersection: any edge of T1 pierces T2 or any edge of T2 pierces T1.
    if (!separated) {
      HIT.fill(0);
      segTriIntersect(a0x, a0y, a0z, a1x, a1y, a1z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
      segTriIntersect(a1x, a1y, a1z, a2x, a2y, a2z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
      segTriIntersect(a2x, a2y, a2z, a0x, a0y, a0z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
      segTriIntersect(b0x, b0y, b0z, b1x, b1y, b1z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
      segTriIntersect(b1x, b1y, b1z, b2x, b2y, b2z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
      segTriIntersect(b2x, b2y, b2z, b0x, b0y, b0z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
      const hc = HIT[3];
      if (hc > 0) {
        put(TT, 0, HIT[0] / hc, HIT[1] / hc, HIT[2] / hc); TT.copyWithin(3, 0, 3);
        return 0;
      }
    }

    // Minimum distance over all 9 edge-edge pairs and 6 vertex-triangle pairs.
    let bestSq = maxDistSq, found = false;
    for (let i = 0; i < 9; i += 3) {
      const iN = (i + 3) % 9, p = i1 + i, q = i1 + iN;
      for (let j = 0; j < 9; j += 3) {
        const jN = (j + 3) % 9, u = i2 + j, w = i2 + jN;
        const dSq = segSegClosest(T1[p], T1[p + 1], T1[p + 2], T1[q], T1[q + 1], T1[q + 2], T2[u], T2[u + 1], T2[u + 2], T2[w], T2[w + 1], T2[w + 2]);
        if (dSq <= 1e-20) { TT.set(SS); return 0; }
        if (dSq < bestSq) { bestSq = dSq; found = true; TT.set(SS); }
      }
    }
    for (let i = 0; i < 9; i += 3) {
      const x = T1[i1 + i], y = T1[i1 + i + 1], z = T1[i1 + i + 2];
      pointTriClosest(x, y, z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
      const dSq = (x - PT[0]) ** 2 + (y - PT[1]) ** 2 + (z - PT[2]) ** 2;
      if (dSq <= 1e-20) { put(TT, 0, x, y, z); TT.set(PT, 3); return 0; }
      if (dSq < bestSq) { bestSq = dSq; found = true; put(TT, 0, x, y, z); TT.set(PT, 3); }
    }
    for (let j = 0; j < 9; j += 3) {
      const x = T2[i2 + j], y = T2[i2 + j + 1], z = T2[i2 + j + 2];
      pointTriClosest(x, y, z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
      const dSq = (x - PT[0]) ** 2 + (y - PT[1]) ** 2 + (z - PT[2]) ** 2;
      if (dSq <= 1e-20) { TT.set(PT); put(TT, 3, x, y, z); return 0; }
      if (dSq < bestSq) { bestSq = dSq; found = true; TT.set(PT); put(TT, 3, x, y, z); }
    }
    return found ? bestSq : -1;
  }
  // The exported form: null when farther than sqrt(maxDistSq), else {dSq, pA, pB, hit}.
  function triTriDistance(T1, i1, T2, i2, maxDistSq) {
    const dSq = triTri(T1, i1, T2, i2, maxDistSq);
    return dSq < 0 ? null : {dSq, pA: vec(TT), pB: vec(TT, 3), hit: dSq === 0};
  }

  // ---------------------------------------------------------------- per-mesh BVH
  function buildBVH(tris) {
    const N = (tris?.length || 0) / 9;
    if (N <= 0) return {tris: new Float64Array(0), triBox: new Float64Array(0), order: new Int32Array(0), nodes: [], box: [0, 0, 0, 0, 0, 0], count: 0};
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
    return {tris, triBox, order, nodes, box: nodes[0].b, count: N};
  }

  // Watertight 3-axis (+X, +Y, +Z) closed-solid containment test accelerated by BVH.
  // Uses top-left half-open edge tie-breaking and distinct irrational ray perturbations
  // with 2-of-3 majority vote (short-circuiting when +X and +Y agree).
  function pointInsideBVH(bvh, p) {
    if (!bvh.count || bvh.open) return false;
    const b0 = bvh.box;
    if (p[0] <= b0[0] || p[0] >= b0[3] || p[1] <= b0[1] || p[1] >= b0[4] || p[2] <= b0[2] || p[2] >= b0[5]) return false;
    const T = bvh.tris, nodes = bvh.nodes, order = bvh.order;
    function rayOdd(a0, c0, c1, c2) {
      const a1 = (a0 + 1) % 3, a2 = (a0 + 2) % 3;
      let crossings = 0;
      const stack = [0];
      while (stack.length) {
        const nd = nodes[stack.pop()], bb = nd.b;
        if (c1 < bb[a1] || c1 > bb[a1 + 3] || c2 < bb[a2] || c2 > bb[a2 + 3] || bb[a0 + 3] < c0) continue;
        if (nd.left < 0) {
          for (let i = nd.start, e = nd.start + nd.count; i < e; i++) {
            const t = order[i] * 9;
            const u0 = T[t + a1], u1 = T[t + 3 + a1], u2 = T[t + 6 + a1];
            const v0 = T[t + a2], v1 = T[t + 3 + a2], v2 = T[t + 6 + a2];
            if ((u0 > c1 && u1 > c1 && u2 > c1) || (u0 < c1 && u1 < c1 && u2 < c1) ||
                (v0 > c2 && v1 > c2 && v2 > c2) || (v0 < c2 && v1 < c2 && v2 < c2)) continue;
            const det = (u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0);
            if (Math.abs(det) < 1e-18) continue;
            const au = u0, av = v0, aw = T[t + a0];
            let bu = u1, bv = v1, bw = T[t + 3 + a0], cu = u2, cv = v2, cw = T[t + 6 + a0], absDet = det;
            if (det < 0) {
              bu = u2; bv = v2; bw = T[t + 6 + a0];
              cu = u1; cv = v1; cw = T[t + 3 + a0];
              absDet = -det;
            }
            const e0 = (bu - au) * (c2 - av) - (bv - av) * (c1 - au);
            if (e0 < 0) continue;
            const e1 = (cu - bu) * (c2 - bv) - (cv - bv) * (c1 - bu);
            if (e1 < 0) continue;
            const e2 = (au - cu) * (c2 - cv) - (av - cv) * (c1 - cu);
            if (e2 < 0) continue;
            // Watertight half-open top-left edge tie-breaking prevents shared-edge double counting.
            if (e0 === 0 && !(bv > av || (bv === av && bu < au))) continue;
            if (e1 === 0 && !(cv > bv || (cv === bv && cu < bu))) continue;
            if (e2 === 0 && !(av > cv || (av === cv && au < cu))) continue;
            const w = (e1 * aw + e2 * bw + e0 * cw) / absDet;
            if (w > c0) crossings++;
          }
        } else {
          stack.push(nd.left, nd.right);
        }
      }
      return (crossings & 1) === 1;
    }
    const r0 = rayOdd(0, p[0], p[1] + 1.41421356e-9, p[2] + 3.14159265e-9);
    const r1 = rayOdd(1, p[1], p[2] + 1.73205081e-9, p[0] + 2.71828183e-9);
    if (r0 === r1) return r0;
    return rayOdd(2, p[2], p[0] + 1.61803399e-9, p[1] + 2.23606798e-9);
  }

  // Collect triangle indices of `bvh` whose triBox overlaps `box` (O(log N + k)).
  function collectOverlappingTris(bvh, box) {
    if (!bvh.count) return [];
    const out = [], nodes = bvh.nodes, order = bvh.order, tb = bvh.triBox;
    const x0 = box[0] - EPS, y0 = box[1] - EPS, z0 = box[2] - EPS;
    const x1 = box[3] + EPS, y1 = box[4] + EPS, z1 = box[5] + EPS;
    const stack = [0];
    while (stack.length) {
      const nd = nodes[stack.pop()], bb = nd.b;
      if (bb[3] < x0 || bb[0] > x1 || bb[4] < y0 || bb[1] > y1 || bb[5] < z0 || bb[2] > z1) continue;
      if (nd.left < 0) {
        for (let i = nd.start, e = nd.start + nd.count; i < e; i++) {
          const t = order[i], b = t * 6;
          if (tb[b + 3] < x0 || tb[b] > x1 || tb[b + 4] < y0 || tb[b + 1] > y1 || tb[b + 5] < z0 || tb[b + 2] > z1) continue;
          out.push(t);
        }
      } else {
        stack.push(nd.left, nd.right);
      }
    }
    return out;
  }

  // Find a verified interior point of `srcBvh` that lies strictly inside `dstBvh`, using only
  // triangles of `srcBvh` overlapping `dstBvh.box` (spatially bucketed to cover multi-solid parts
  // without false positives on concave cavities).
  function findContainedPoint(srcBvh, dstBvh) {
    if (dstBvh.open) return null;
    const tris = collectOverlappingTris(srcBvh, dstBvh.box);
    if (!tris.length) return null;
    const T = srcBvh.tris, db = dstBvh.box;
    let candidates = tris;
    if (tris.length > 128) {
      const ox0 = Math.max(srcBvh.box[0], db[0]), oy0 = Math.max(srcBvh.box[1], db[1]), oz0 = Math.max(srcBvh.box[2], db[2]);
      const ox1 = Math.min(srcBvh.box[3], db[3]), oy1 = Math.min(srcBvh.box[4], db[4]), oz1 = Math.min(srcBvh.box[5], db[5]);
      const sx = ox1 > ox0 ? 6 / (ox1 - ox0) : 0, sy = oy1 > oy0 ? 6 / (oy1 - oy0) : 0, sz = oz1 > oz0 ? 6 / (oz1 - oz0) : 0;
      const buckets = new Map(), chosen = new Set();
      candidates = [];
      const add = t => { if (!chosen.has(t)) { chosen.add(t); candidates.push(t); } };
      for (let i = 0; i < tris.length; i++) {
        const t = tris[i], k = t * 9;
        const cx = (T[k] + T[k + 3] + T[k + 6]) / 3, cy = (T[k + 1] + T[k + 4] + T[k + 7]) / 3, cz = (T[k + 2] + T[k + 5] + T[k + 8]) / 3;
        if (cx <= db[0] || cx >= db[3] || cy <= db[1] || cy >= db[4] || cz <= db[2] || cz >= db[5]) continue;
        const gx = Math.max(0, Math.min(5, ((cx - ox0) * sx) | 0));
        const gy = Math.max(0, Math.min(5, ((cy - oy0) * sy) | 0));
        const gz = Math.max(0, Math.min(5, ((cz - oz0) * sz) | 0));
        const key = (gx * 6 + gy) * 6 + gz;
        if (!buckets.has(key)) { buckets.set(key, t); add(t); }
      }
      const stride = Math.max(1, Math.floor(tris.length / 64));
      for (let i = 0; i < tris.length; i += stride) add(tris[i]);
    }
    for (let i = 0; i < candidates.length; i++) {
      const k = candidates[i] * 9;
      const a0x = T[k], a0y = T[k + 1], a0z = T[k + 2];
      const a1x = T[k + 3], a1y = T[k + 4], a1z = T[k + 5];
      const a2x = T[k + 6], a2y = T[k + 7], a2z = T[k + 8];
      const cx = (a0x + a1x + a2x) / 3, cy = (a0y + a1y + a2y) / 3, cz = (a0z + a1z + a2z) / 3;
      if (srcBvh.open) {
        const pts = [[cx, cy, cz], [a0x, a0y, a0z], [a1x, a1y, a1z], [a2x, a2y, a2z]];
        for (let m = 0; m < 4; m++) {
          const p = pts[m];
          if (p[0] > db[0] && p[0] < db[3] && p[1] > db[1] && p[1] < db[4] && p[2] > db[2] && p[2] < db[5] && pointInsideBVH(dstBvh, p)) return p;
        }
        continue;
      }
      if (cx <= db[0] - 1e-3 || cx >= db[3] + 1e-3 || cy <= db[1] - 1e-3 || cy >= db[4] + 1e-3 || cz <= db[2] - 1e-3 || cz >= db[5] + 1e-3) continue;
      const e1x = a1x - a0x, e1y = a1y - a0y, e1z = a1z - a0z;
      const e2x = a2x - a0x, e2y = a2y - a0y, e2z = a2z - a0z;
      const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      const nl = Math.hypot(nx, ny, nz);
      if (nl <= 1e-16) continue;
      const step = Math.min(1e-4, Math.max(1e-6, Math.sqrt(nl) * 1e-2));
      const dx = (nx / nl) * step, dy = (ny / nl) * step, dz = (nz / nl) * step;
      const pIn = [cx - dx, cy - dy, cz - dz];
      if (pointInsideBVH(srcBvh, pIn)) {
        if (pointInsideBVH(dstBvh, pIn)) return pIn;
        continue;
      }
      const pAlt = [cx + dx, cy + dy, cz + dz];
      if (pointInsideBVH(srcBvh, pAlt) && pointInsideBVH(dstBvh, pAlt)) return pAlt;
    }
    return null;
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
          pointTriClosest(px, py, pz, T[t], T[t + 1], T[t + 2], T[t + 3], T[t + 4], T[t + 5], T[t + 6], T[t + 7], T[t + 8]);
          const dSq = (px - PT[0]) ** 2 + (py - PT[1]) ** 2 + (pz - PT[2]) ** 2;
          if (dSq < bestSq) { bestSq = dSq; bestPt = vec(PT); }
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
  function computePenetration(bvhA, bvhB, hits) {
    let maxDepth = 0, bestPt = null;
    const seenA = new Set(), seenB = new Set();
    const probe = (p, otherBvh, seen) => {
      if (otherBvh.open) return false;
      const pk = Math.round(p[0] * 1e4) + "," + Math.round(p[1] * 1e4) + "," + Math.round(p[2] * 1e4);
      if (seen.has(pk)) return false;
      seen.add(pk);
      if (!pointInsideBVH(otherBvh, p)) return true;
      const r = pointBVHDistance(otherBvh, p);
      if (r.d > maxDepth) { maxDepth = r.d; bestPt = p; }
      return true;
    };
    const inBox = (x, y, z, b) => x >= b[0] - EPS && x <= b[3] + EPS && y >= b[1] - EPS && y <= b[4] + EPS && z >= b[2] - EPS && z <= b[5] + EPS;
    const testedA = new Set(), testedB = new Set();
    const probeTri = (T, idx, otherBvh, tested, seen) => {
      if (otherBvh.open || tested.has(idx)) return 0;
      tested.add(idx);
      const k = idx * 9, ob = otherBvh.box;
      let n = 0;
      const cx = (T[k] + T[k + 3] + T[k + 6]) / 3, cy = (T[k + 1] + T[k + 4] + T[k + 7]) / 3, cz = (T[k + 2] + T[k + 5] + T[k + 8]) / 3;
      if (inBox(cx, cy, cz, ob) && probe([cx, cy, cz], otherBvh, seen)) n++;
      for (let v = 0; v < 9; v += 3) {
        if (inBox(T[k + v], T[k + v + 1], T[k + v + 2], ob) && probe([T[k + v], T[k + v + 1], T[k + v + 2]], otherBvh, seen)) n++;
      }
      return n;
    };
    for (const h of hits) {
      probeTri(bvhA.tris, h.ta, bvhB, testedA, seenA);
      probeTri(bvhB.tris, h.tb, bvhA, testedB, seenB);
    }
    // Unconditionally traverse the BVH overlap region and probe a well-distributed budget
    // of vertices/centroids so deep overlaps on finely tessellated meshes are never underestimated.
    const scanOverlap = (src, dst, tested, seen, budget) => {
      if (dst.open) return;
      const tris = collectOverlappingTris(src, dst.box);
      if (!tris.length) return;
      const T = src.tris;
      const step = tris.length <= budget ? 1 : tris.length / budget;
      let probes = 0;
      for (let fi = 0; fi < tris.length && probes < budget; fi += step) {
        probes += probeTri(T, tris[fi | 0], dst, tested, seen);
      }
    };
    scanOverlap(bvhA, bvhB, testedA, seenA, 256);
    scanOverlap(bvhB, bvhA, testedB, seenB, 256);
    // Crossed-bars fallback (no triangle vertices/centroids inside the other solid):
    // project the hit-region centre onto each intersecting triangle's face and test containment.
    if (hits.length && maxDepth <= EPS) {
      let hx = 0, hy = 0, hz = 0;
      for (const h of hits) { hx += h.pt[0]; hy += h.pt[1]; hz += h.pt[2]; }
      hx /= hits.length; hy /= hits.length; hz /= hits.length;
      for (let i = 0; i < Math.min(16, hits.length); i++) {
        const h = hits[i], ka = h.ta * 9, kb = h.tb * 9, TA = bvhA.tris, TB = bvhB.tris;
        pointTriClosest(hx, hy, hz, TA[ka], TA[ka + 1], TA[ka + 2], TA[ka + 3], TA[ka + 4], TA[ka + 5], TA[ka + 6], TA[ka + 7], TA[ka + 8]);
        probe(vec(PT), bvhB, seenA);
        pointTriClosest(hx, hy, hz, TB[kb], TB[kb + 1], TB[kb + 2], TB[kb + 3], TB[kb + 4], TB[kb + 5], TB[kb + 6], TB[kb + 7], TB[kb + 8]);
        probe(vec(PT), bvhA, seenB);
      }
    }
    return {penetration: maxDepth, pt: bestPt};
  }

  // Binary min-heap of node pairs for the best-first dual-BVH traversal, kept in parallel typed
  // arrays (node of A, node of B, key) and reused across calls; the traversal is not reentrant.
  const heap = {a: new Int32Array(64), b: new Int32Array(64), d: new Float64Array(64), n: 0};
  function heapPush(a, b, d) {
    const H = heap;
    if (H.n === H.d.length) {
      const grow = (T, x) => { const y = new T(x.length * 2); y.set(x); return y; };
      H.a = grow(Int32Array, H.a); H.b = grow(Int32Array, H.b); H.d = grow(Float64Array, H.d);
    }
    let i = H.n++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (H.d[p] <= d) break;
      H.a[i] = H.a[p]; H.b[i] = H.b[p]; H.d[i] = H.d[p]; i = p;
    }
    H.a[i] = a; H.b[i] = b; H.d[i] = d;
  }
  // Removes the top; its entries are returned in TOP.
  const TOP = {a: 0, b: 0, d: 0};
  function heapPop() {
    const H = heap;
    TOP.a = H.a[0]; TOP.b = H.b[0]; TOP.d = H.d[0];
    const n = --H.n;
    if (n) {
      const la = H.a[n], lb = H.b[n], ld = H.d[n];
      let i = 0;
      for (;;) {
        let s = i, sd = ld;
        const l = (i << 1) + 1, r = l + 1;
        if (l < n && H.d[l] < sd) { s = l; sd = H.d[l]; }
        if (r < n && H.d[r] < sd) s = r;
        if (s === i) break;
        H.a[i] = H.a[s]; H.b[i] = H.b[s]; H.d[i] = H.d[s]; i = s;
      }
      H.a[i] = la; H.b[i] = lb; H.d[i] = ld;
    }
  }
  const boxArea = b => { const x = b[3] - b[0], y = b[4] - b[1], z = b[5] - b[2]; return x * y + y * z + z * x; };
  function triBoxDistSq(bA, oA, bB, oB) {
    let dx = 0, dy = 0, dz = 0;
    if (bA[oA + 3] < bB[oB]) dx = bB[oB] - bA[oA + 3]; else if (bB[oB + 3] < bA[oA]) dx = bA[oA] - bB[oB + 3];
    if (bA[oA + 4] < bB[oB + 1]) dy = bB[oB + 1] - bA[oA + 4]; else if (bB[oB + 4] < bA[oA + 1]) dy = bA[oA + 1] - bB[oB + 4];
    if (bA[oA + 5] < bB[oB + 2]) dz = bB[oB + 2] - bA[oA + 5]; else if (bB[oB + 5] < bA[oA + 2]) dz = bA[oA + 2] - bB[oB + 5];
    return dx * dx + dy * dy + dz * dz;
  }

  // Best-first dual-BVH branch and bound shared by both metrics. M gives the node-pair key
  // (box), the triangle-box prefilter key (tri), the current bound (lim) and the exact
  // triangle-pair test (pair, which returns the contact point or null). On contact it adds
  // closed-solid containment and penetration depth. Returns {hit, tests, contact, penetration, contained}.
  function descend(bvhA, bvhB, rootKey, M, opts) {
    const nodesA = bvhA.nodes, nodesB = bvhB.nodes, boxA = bvhA.triBox, boxB = bvhB.triBox, ordA = bvhA.order, ordB = bvhB.order;
    const collectHits = opts.collectHits !== false, maxHits = opts.maxHits || 48;
    const hits = [];
    let hit = false, tests = 0, at = null;
    heap.n = 0;
    heapPush(0, 0, rootKey);
    while (heap.n) {
      heapPop();
      const ca = TOP.a, cb = TOP.b, lim = M.lim();
      if (TOP.d > lim) break;
      if (hit && (!collectHits || hits.length >= maxHits)) break;
      const nA = nodesA[ca], nB = nodesB[cb];
      if (nA.left < 0 && nB.left < 0) {
        for (let i = nA.start, eA = nA.start + nA.count; i < eA; i++) {
          const ta = ordA[i], ba = ta * 6;
          for (let j = nB.start, eB = nB.start + nB.count; j < eB; j++) {
            const tb = ordB[j];
            if (M.tri(boxA, ba, boxB, tb * 6) > M.lim()) continue;
            tests++;
            const p = M.pair(ta, tb);
            if (!p) continue;
            hit = true; at = p;
            if (!collectHits) break;
            hits.push({ta, tb, pt: p});
            if (hits.length >= maxHits) break;
          }
          if (hit && (!collectHits || hits.length >= maxHits)) break;
        }
      } else if (nB.left < 0 || (nA.left >= 0 && boxArea(nA.b) >= boxArea(nB.b))) {
        const dL = M.box(nodesA[nA.left].b, nB.b);
        if (dL <= lim) heapPush(nA.left, cb, dL);
        const dR = M.box(nodesA[nA.right].b, nB.b);
        if (dR <= lim) heapPush(nA.right, cb, dR);
      } else {
        const dL = M.box(nA.b, nodesB[nB.left].b);
        if (dL <= lim) heapPush(ca, nB.left, dL);
        const dR = M.box(nA.b, nodesB[nB.right].b);
        if (dR <= lim) heapPush(ca, nB.right, dR);
      }
    }
    heap.n = 0;

    // Closed-solid containment check when surfaces do not intersect but AABBs overlap.
    let contained = null;
    if (!hit && boxBoxDistSq(bvhA.box, bvhB.box) <= EPS * EPS && opts.containment !== false) {
      const pAB = !bvhB.open ? findContainedPoint(bvhA, bvhB) : null;
      if (pAB) { hit = true; contained = "a-in-b"; at = pAB; }
      else if (!bvhA.open) {
        const pBA = findContainedPoint(bvhB, bvhA);
        if (pBA) { hit = true; contained = "b-in-a"; at = pBA; }
      }
    }
    if (!hit) return {hit, tests};
    let contact = at;
    if (hits.length) {
      let cx = 0, cy = 0, cz = 0;
      for (const h of hits) { cx += h.pt[0]; cy += h.pt[1]; cz += h.pt[2]; }
      contact = [cx / hits.length, cy / hits.length, cz / hits.length];
    }
    let penetration = 0;
    if (opts.penetration !== false) {
      const pen = computePenetration(bvhA, bvhB, hits);
      penetration = pen.penetration;
      if (contained && pen.pt) contact = pen.pt;
    }
    return {hit, tests, contact, penetration, contained};
  }

  // Dual-BVH exact minimum Euclidean distance, intersection, containment, and penetration depth.
  // Returns null when meshes are farther apart than maxDist.
  function bvhMeshDistance(bvhA, bvhB, maxDist, opts = {}) {
    if (!bvhA.count || !bvhB.count) return null;
    const limit = Number.isFinite(maxDist) ? maxDist + EPS : Infinity;
    let bestSq = Number.isFinite(limit) ? limit * limit : Infinity, bestPA = null, bestPB = null;
    const rootSq = boxBoxDistSq(bvhA.box, bvhB.box);
    if (rootSq > Math.max(bestSq, 1e-18)) return null;
    const TA = bvhA.tris, TB = bvhB.tris;
    const r = descend(bvhA, bvhB, rootSq, {
      box: boxBoxDistSq,
      tri: triBoxDistSq,
      lim: () => Math.max(bestSq, 1e-18),
      pair(ta, tb) {
        const dSq = triTri(TA, ta * 9, TB, tb * 9, bestSq);
        if (dSq < 0) return null;
        if (dSq <= 1e-18) { bestSq = 0; return vec(TT); }
        if (dSq < bestSq) { bestSq = dSq; bestPA = vec(TT); bestPB = vec(TT, 3); }
        return null;
      }
    }, opts);
    if (r.hit) return {d: 0, pA: r.contact, pB: r.contact, hit: true, penetration: r.penetration, contained: r.contained, tests: r.tests};
    if (!bestPA || bestSq > limit * limit) return null;
    return {d: Math.sqrt(bestSq), pA: bestPA, pB: bestPB, hit: false, penetration: 0, contained: null, tests: r.tests};
  }

  // Anisotropic dual-BVH search for parallel-axis pairs with asymmetric horizontal (h) and
  // vertical (v) clearance: minimizes max(dh / h, dv / v) over [0, 1] so a non-violating
  // horizontal pair can never shadow a violating vertical or diagonal pair.
  const S1 = new Float64Array(9), S2 = new Float64Array(9), R1 = new Float64Array(6), QA = new Float64Array(6), QB = new Float64Array(6);
  function bvhMeshDistanceAniso(bvhA, bvhB, fa, h, v, opts = {}) {
    if (!bvhA.count || !bvhB.count) return null;
    const flat = fa.flat, E1 = fa.E1, E2 = fa.E2, ax = fa.axis;
    const hasH = h > EPS, hasV = v > EPS;
    const invH = hasH ? 1 / h : 0, invV = hasV ? 1 / v : 0;
    const projGap = (a, b, u) => {
      const ux = Math.abs(u[0]), uy = Math.abs(u[1]), uz = Math.abs(u[2]);
      const ca = ((a[0] + a[3]) * u[0] + (a[1] + a[4]) * u[1] + (a[2] + a[5]) * u[2]) * 0.5;
      const ra = ((a[3] - a[0]) * ux + (a[4] - a[1]) * uy + (a[5] - a[2]) * uz) * 0.5;
      const cb = ((b[0] + b[3]) * u[0] + (b[1] + b[4]) * u[1] + (b[2] + b[5]) * u[2]) * 0.5;
      const rb = ((b[3] - b[0]) * ux + (b[4] - b[1]) * uy + (b[5] - b[2]) * uz) * 0.5;
      return Math.max(0, Math.abs(ca - cb) - (ra + rb));
    };
    const metric = (dh, dv) => {
      const mh = hasH ? dh * invH : (dh > EPS ? Infinity : 0);
      const mv = hasV ? dv * invV : (dv > EPS ? Infinity : 0);
      return mh > mv ? mh : mv;
    };
    const boxAniso = (a, b) => {
      let dh, dv;
      if (flat) {
        let dx = 0, dy = 0, dz = 0;
        if (a[3] < b[0]) dx = b[0] - a[3]; else if (b[3] < a[0]) dx = a[0] - b[3];
        if (a[4] < b[1]) dy = b[1] - a[4]; else if (b[4] < a[1]) dy = a[1] - b[4];
        if (a[5] < b[2]) dz = b[2] - a[5]; else if (b[5] < a[2]) dz = a[2] - b[5];
        dh = Math.hypot(dx, dy); dv = dz;
      } else {
        dh = Math.hypot(projGap(a, b, E1), projGap(a, b, E2));
        dv = projGap(a, b, ax);
      }
      return metric(dh, dv);
    };
    const triBoxAniso = (bA, oA, bB, oB) => {
      if (flat) {
        let dx = 0, dy = 0, dz = 0;
        if (bA[oA + 3] < bB[oB]) dx = bB[oB] - bA[oA + 3]; else if (bB[oB + 3] < bA[oA]) dx = bA[oA] - bB[oB + 3];
        if (bA[oA + 4] < bB[oB + 1]) dy = bB[oB + 1] - bA[oA + 4]; else if (bB[oB + 4] < bA[oA + 1]) dy = bA[oA + 1] - bB[oB + 4];
        if (bA[oA + 5] < bB[oB + 2]) dz = bB[oB + 2] - bA[oA + 5]; else if (bB[oB + 5] < bA[oA + 2]) dz = bA[oA + 2] - bB[oB + 5];
        return metric(Math.hypot(dx, dy), dz);
      }
      for (let k = 0; k < 6; k++) { QA[k] = bA[oA + k]; QB[k] = bB[oB + k]; }
      return boxAniso(QA, QB);
    };

    let bestM = 1 + EPS;
    const rootM = boxAniso(bvhA.box, bvhB.box);
    if (rootM > bestM) return null;

    const TA = bvhA.tris, TB = bvhB.tris;
    let bestPA = null, bestPB = null, bestDH = Infinity, bestDV = Infinity, touched = false;
    const sh = hasH ? invH : 1e6, sv = hasV ? invV : 1e6;
    const toScaled = (src, off, dst, sx, sz) => {
      if (flat) {
        for (let k = 0; k < 9; k += 3) { dst[k] = src[off + k] * sx; dst[k + 1] = src[off + k + 1] * sx; dst[k + 2] = src[off + k + 2] * sz; }
      } else {
        for (let k = 0; k < 9; k += 3) {
          const x = src[off + k], y = src[off + k + 1], z = src[off + k + 2];
          dst[k] = (x * E1[0] + y * E1[1] + z * E1[2]) * sx;
          dst[k + 1] = (x * E2[0] + y * E2[1] + z * E2[2]) * sx;
          dst[k + 2] = (x * ax[0] + y * ax[1] + z * ax[2]) * sz;
        }
      }
    };
    const toWorld = (p, i, sx, sz) => {
      const u = p[i] / sx, w = p[i + 1] / sx, z = p[i + 2] / sz;
      if (flat) return [u, w, z];
      return [
        E1[0] * u + E2[0] * w + ax[0] * z,
        E1[1] * u + E2[1] * w + ax[1] * z,
        E1[2] * u + E2[2] * w + ax[2] * z
      ];
    };
    // Sloped-triangle refinement: 1D golden-section search along p1 → p2 minimizes the
    // unimodal convex max(dh(t)/h, dv(t)/v) between the L2-scaled pair and dominant-axis pair.
    const refine = (ta, tb, dh, dv) => {
      R1.set(TT);
      const sx2 = dh * invH >= dv * invV ? sh * 4 : sh * 0.25;
      const sz2 = dh * invH >= dv * invV ? sv * 0.25 : sv * 4;
      toScaled(TA, ta * 9, S1, sx2, sz2);
      toScaled(TB, tb * 9, S2, sx2, sz2);
      const d2 = triTri(S1, 0, S2, 0, (sx2 * h) ** 2 * bestM * bestM + (sz2 * v) ** 2 * bestM * bestM + 1e-18);
      if (!(d2 > 0)) return;
      const pA1 = toWorld(R1, 0, sh, sv), pB1 = toWorld(R1, 3, sh, sv);
      const pA2 = toWorld(TT, 0, sx2, sz2), pB2 = toWorld(TT, 3, sx2, sz2);
      const evalT = t => {
        const it = 1 - t;
        const qAx = pA1[0] * it + pA2[0] * t, qAy = pA1[1] * it + pA2[1] * t, qAz = pA1[2] * it + pA2[2] * t;
        const qBx = pB1[0] * it + pB2[0] * t, qBy = pB1[1] * it + pB2[1] * t, qBz = pB1[2] * it + pB2[2] * t;
        const dx = qAx - qBx, dy = qAy - qBy, dz = qAz - qBz;
        const qh = flat ? Math.hypot(dx, dy) : Math.hypot(dx * E1[0] + dy * E1[1] + dz * E1[2], dx * E2[0] + dy * E2[1] + dz * E2[2]);
        const qv = flat ? Math.abs(dz) : Math.abs(dx * ax[0] + dy * ax[1] + dz * ax[2]);
        const qm = metric(qh, qv);
        if (qm < bestM) { bestM = qm; bestPA = [qAx, qAy, qAz]; bestPB = [qBx, qBy, qBz]; bestDH = qh; bestDV = qv; }
        return qm;
      };
      evalT(1);
      const dMove = (pA1[0] - pA2[0]) ** 2 + (pA1[1] - pA2[1]) ** 2 + (pA1[2] - pA2[2]) ** 2
        + (pB1[0] - pB2[0]) ** 2 + (pB1[1] - pB2[1]) ** 2 + (pB1[2] - pB2[2]) ** 2;
      if (dMove > 1e-18) {
        let lo = 0, hi = 1;
        const phi = 0.6180339887498949;
        let t1 = hi - phi * (hi - lo), f1 = evalT(t1);
        let t2 = lo + phi * (hi - lo), f2 = evalT(t2);
        for (let iter = 0; iter < 20; iter++) {
          if (f1 < f2) {
            hi = t2; t2 = t1; f2 = f1;
            t1 = hi - phi * (hi - lo); f1 = evalT(t1);
          } else {
            lo = t1; t1 = t2; f1 = f2;
            t2 = lo + phi * (hi - lo); f2 = evalT(t2);
          }
        }
        evalT(0.5 * (lo + hi));
      }
    };

    const r = descend(bvhA, bvhB, rootM, {
      box: boxAniso,
      tri: triBoxAniso,
      lim: () => Math.max(bestM, 1e-9),
      pair(ta, tb) {
        toScaled(TA, ta * 9, S1, sh, sv);
        toScaled(TB, tb * 9, S2, sh, sv);
        const dSq = triTri(S1, 0, S2, 0, touched ? 0 : 2 * bestM * bestM + 1e-18);
        if (dSq < 0) return null;
        if (dSq <= 1e-18) {
          touched = true; bestM = 0; bestDH = 0; bestDV = 0;
          return toWorld(TT, 0, sh, sv);
        }
        const dh = Math.hypot(TT[0] - TT[3], TT[1] - TT[4]) / sh;
        const dv = Math.abs(TT[2] - TT[5]) / sv;
        const m = metric(dh, dv);
        if (m < bestM) {
          bestM = m; bestPA = toWorld(TT, 0, sh, sv); bestPB = toWorld(TT, 3, sh, sv); bestDH = dh; bestDV = dv;
        }
        if (hasH && hasV && dSq < 2 * bestM * bestM) refine(ta, tb, dh, dv);
        return null;
      }
    }, opts);
    if (r.hit) return {d: 0, dh: 0, dv: 0, pA: r.contact, pB: r.contact, hit: true, penetration: r.penetration, contained: r.contained, tests: r.tests};
    if (!bestPA || bestM >= 1 - EPS) return null;
    return {d: Math.hypot(bestDH, bestDV), dh: bestDH, dv: bestDV, pA: bestPA, pB: bestPB, hit: false, penetration: 0, contained: null, tests: r.tests};
  }

  // ---------------------------------------------------------------- polygon helpers & triangulation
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
  let cachedTriangulate = null;
  function triangulateRings(rings) {
    if (!cachedTriangulate) {
      cachedTriangulate = globalThis.WaffleSTEPImport?.core?.()?.triangulate || globalThis.WaffleSTEP?.triangulate || null;
    }
    if (cachedTriangulate) {
      try { return cachedTriangulate(rings); } catch {
        if (rings.length > 1) { try { return cachedTriangulate([rings[0]]); } catch { /* fall through */ } }
      }
    }
    const n = (rings[0]?.length || 0) >> 1, out = [];
    for (let k = 1; k + 1 < n; k++) out.push(0, k, k + 1);
    return out;
  }
  function cleanRing2(raw, ccw) {
    const out = [];
    for (let i = 0; i < raw.length; i++) {
      const p = raw[i], q = raw[(i + 1) % raw.length];
      if (Math.hypot(p[0] - q[0], p[1] - q[1]) > 1e-9) out.push(p);
    }
    if (out.length < 3) return null;
    const area = signedArea2(out);
    if (Math.abs(area) <= 1e-12) return null;
    return (ccw ? area < 0 : area > 0) ? out.slice().reverse() : out;
  }

  // Triangulate a prism body {pts, holes, z0, z1, M} into a closed world-space triangle array + BVH.
  function prismBVH(b, lift = false) {
    let z0 = b.z0, z1 = b.z1;
    if (lift) {
      if (z1 > 0 && z0 < SEAT) z0 = Math.min(z1, SEAT);
      else if (z1 <= 0 && z1 > -SEAT) z1 = Math.max(z0, -SEAT);
      if (!(z1 > z0)) return null;
    }
    const outer = cleanRing2(b.pts, true);
    if (!outer) return null;
    const rings = [outer];
    if (b.holes?.length) {
      for (const h of b.holes) {
        const ch = cleanRing2(h, false);
        if (ch) rings.push(ch);
      }
    }
    const flatRings = rings.map(r => {
      const f = new Float64Array(r.length * 2);
      for (let i = 0; i < r.length; i++) { f[i * 2] = r[i][0]; f[i * 2 + 1] = r[i][1]; }
      return f;
    });
    const cap = triangulateRings(flatRings);
    const {point} = globalThis.WaffleGeometry.affine3D;
    const bot = [], top = [], ringStarts = [];
    let wallCount = 0;
    for (const r of rings) {
      ringStarts.push([bot.length, r.length]);
      wallCount += r.length;
      for (const q of r) {
        bot.push(point(b.M, [q[0], q[1], z0]));
        top.push(point(b.M, [q[0], q[1], z1]));
      }
    }
    const numTris = (cap.length / 3) * 2 + wallCount * 2;
    const T = new Float64Array(numTris * 9);
    let o = 0;
    const emit = (u, v, w) => { T[o++] = u[0]; T[o++] = u[1]; T[o++] = u[2]; T[o++] = v[0]; T[o++] = v[1]; T[o++] = v[2]; T[o++] = w[0]; T[o++] = w[1]; T[o++] = w[2]; };
    for (let i = 0; i < cap.length; i += 3) {
      emit(top[cap[i]], top[cap[i + 1]], top[cap[i + 2]]);
      emit(bot[cap[i]], bot[cap[i + 2]], bot[cap[i + 1]]);
    }
    for (const [s, n] of ringStarts) {
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        emit(bot[s + i], bot[s + j], top[s + j]);
        emit(bot[s + i], top[s + j], top[s + i]);
      }
    }
    return buildBVH(T);
  }

  // Transform tessellated STEP parts into a world-space triangle array + BVH.
  // When `lift` is true (folded-board check), clip/exclude triangles below z_local <= SEAT
  // in the part's local mounting frame instead of shifting the whole STEP mesh upward,
  // so through-hole leads and seating faces never false-positive against their own board.
  function stepBVH(b, lift = false) {
    const parts = b.stepResult?.parts;
    if (!parts?.length) return null;
    let totalTris = 0;
    for (const g of parts) totalTris += (g.indices?.length || 0) / 3;
    if (totalTris <= 0) return null;
    const W = b.stepMatrix;
    const m0 = W[0], m1 = W[1], m2 = W[2], m4 = W[4], m5 = W[5], m6 = W[6], m8 = W[8], m9 = W[9], m10 = W[10];
    const m12 = W[12], m13 = W[13], m14 = W[14];
    if (!lift) {
      const T = new Float64Array(totalTris * 9);
      let o = 0;
      for (const g of parts) {
        const P = g.positions, I = g.indices;
        if (!I?.length) continue;
        for (let i = 0; i < I.length; i++) {
          const v = I[i] * 3, px = P[v], py = P[v + 1], pz = P[v + 2];
          T[o++] = m0 * px + m4 * py + m8 * pz + m12;
          T[o++] = m1 * px + m5 * py + m9 * pz + m13;
          T[o++] = m2 * px + m6 * py + m10 * pz + m14;
        }
      }
      return buildBVH(T);
    }
    const ox = b.M[12], oy = b.M[13], oz = b.M[14];
    const nx = b.M[8], ny = b.M[9], nz = b.M[10];
    const out = [];
    let clipped = false;
    const lerp = (a, bPt, da, db) => {
      const t = da / (da - db);
      return [a[0] + (bPt[0] - a[0]) * t, a[1] + (bPt[1] - a[1]) * t, a[2] + (bPt[2] - a[2]) * t];
    };
    const pushTri = (a, bPt, c) => {
      out.push(a[0], a[1], a[2], bPt[0], bPt[1], bPt[2], c[0], c[1], c[2]);
    };
    for (const g of parts) {
      const P = g.positions, I = g.indices;
      if (!I?.length) continue;
      for (let i = 0; i < I.length; i += 3) {
        const v0 = I[i] * 3, v1 = I[i + 1] * 3, v2 = I[i + 2] * 3;
        const p0 = [m0 * P[v0] + m4 * P[v0 + 1] + m8 * P[v0 + 2] + m12, m1 * P[v0] + m5 * P[v0 + 1] + m9 * P[v0 + 2] + m13, m2 * P[v0] + m6 * P[v0 + 1] + m10 * P[v0 + 2] + m14];
        const p1 = [m0 * P[v1] + m4 * P[v1 + 1] + m8 * P[v1 + 2] + m12, m1 * P[v1] + m5 * P[v1 + 1] + m9 * P[v1 + 2] + m13, m2 * P[v1] + m6 * P[v1 + 1] + m10 * P[v1 + 2] + m14];
        const p2 = [m0 * P[v2] + m4 * P[v2 + 1] + m8 * P[v2 + 2] + m12, m1 * P[v2] + m5 * P[v2 + 1] + m9 * P[v2 + 2] + m13, m2 * P[v2] + m6 * P[v2 + 1] + m10 * P[v2 + 2] + m14];
        const d0 = (p0[0] - ox) * nx + (p0[1] - oy) * ny + (p0[2] - oz) * nz - SEAT;
        const d1 = (p1[0] - ox) * nx + (p1[1] - oy) * ny + (p1[2] - oz) * nz - SEAT;
        const d2 = (p2[0] - ox) * nx + (p2[1] - oy) * ny + (p2[2] - oz) * nz - SEAT;
        const in0 = d0 > 0, in1 = d1 > 0, in2 = d2 > 0;
        const cnt = (in0 ? 1 : 0) + (in1 ? 1 : 0) + (in2 ? 1 : 0);
        if (cnt === 0) { clipped = true; continue; }
        if (cnt === 3) { pushTri(p0, p1, p2); continue; }
        clipped = true;
        // Sutherland-Hodgman clip against z_local >= SEAT preserving triangle winding.
        if (cnt === 1) {
          if (in0) pushTri(p0, lerp(p0, p1, d0, d1), lerp(p0, p2, d0, d2));
          else if (in1) pushTri(p1, lerp(p1, p2, d1, d2), lerp(p1, p0, d1, d0));
          else pushTri(p2, lerp(p2, p0, d2, d0), lerp(p2, p1, d2, d1));
        } else {
          if (!in0) { const q1 = lerp(p1, p0, d1, d0), q2 = lerp(p2, p0, d2, d0); pushTri(p1, p2, q2); pushTri(p1, q2, q1); }
          else if (!in1) { const q2 = lerp(p2, p1, d2, d1), q0 = lerp(p0, p1, d0, d1); pushTri(p2, p0, q0); pushTri(p2, q0, q2); }
          else { const q0 = lerp(p0, p2, d0, d2), q1 = lerp(p1, p2, d1, d2); pushTri(p0, p1, q1); pushTri(p0, q1, q0); }
        }
      }
    }
    if (!out.length) return null;
    const bvh = buildBVH(new Float64Array(out));
    if (clipped) bvh.open = true;
    return bvh;
  }

  // World-space BVHs of STEP meshes, kept per tessellation and exact placement, so the next
  // check (the other fold pass, the next DRC run, the 3D view's highlight) reuses those of parts
  // that did not move. Each new body set drops the ones the last two sets did not use.
  const meshBVHs = new WeakMap(), kept = new Set();
  let generation = 0, meshBuilds = 0;
  function nextGeneration() {
    generation++;
    for (const m of kept) {
      for (const [k, e] of m) if (e.used < generation - 2) m.delete(k);
      if (!m.size) kept.delete(m);
    }
  }
  const exact = v => Object.is(v, -0) ? "-0" : String(v);
  function meshBVH(b, lift) {
    const key = (lift ? [8, 9, 10, 12, 13, 14].map(i => exact(b.M[i])).join(",") + "|" : "") + b.stepMatrix.map(exact).join(",");
    let m = meshBVHs.get(b.stepResult);
    if (!m) meshBVHs.set(b.stepResult, m = new Map());
    let e = m.get(key);
    if (!e) { m.set(key, e = {bvh: stepBVH(b, lift), used: 0}); meshBuilds++; }
    e.used = generation;
    kept.add(m);
    return e.bvh;
  }
  function bvhOf(b, lift = false) {
    if (lift) {
      if (b.liftedBvh !== undefined) return b.liftedBvh;
      return (b.liftedBvh = b.hasStepMesh ? meshBVH(b, true) : prismBVH(b, true));
    }
    if (b.bvh !== undefined) return b.bvh;
    return (b.bvh = b.hasStepMesh ? meshBVH(b, false) : prismBVH(b, false));
  }

  // ---------------------------------------------------------------- bodies
  // Each body: {id, ref, side, part, M (column-major), pts (local outline, Y up), z0, z1, box (world AABB),
  //             hasStepMesh, stepResult, stepMatrix, geometry ("step"|"prism"|"box")}.
  function bodies(doc, defs, o = {}) {
    const S = globalThis.WaffleSTEP, A = globalThis.WaffleGeometry.affine3D, t0 = now();
    if (!S) throw Error("Component clearance needs the 3D geometry module (step-export.js).");
    nextGeneration();
    const t = o.t > 0 ? Math.min(1, o.t) : 0, folded = t > 0 && !!globalThis.WaffleFlexFold?.hasBends?.(doc);
    const m = S.model(projectOf(doc, defs, o.project), doc, {holes: folded, vias: false, copper: false, silk: false, bodyEnvelopes: o.mode === "authored", fold: folded ? t : 0, variant: o.variant});
    const list = [], items = new Map((doc.items || []).map(i => [i.id, i]));
    for (const p of m.parts) {
      let pts, holes = null, z0, z1, stepResult = null, stepMatrix = null, hasStepMesh = false;
      if (p.source === "model") {
        // Real tessellated STEP geometry when available (and not in explicit box mode).
        const tm = typeof o.modelMesh === "function" ? o.modelMesh(p.model.asset || p.model.text, p.model.text)
          : p.model.text ? globalThis.WaffleSTEPImport?.ensure?.(p.model.text)
          : p.model.asset ? globalThis.WaffleSTEPImport?.cachedAsset?.(p.model.asset) : null;
        const tb = tm?.bbox || (p.model.text ? S.extentOf(p.model.text) : null);
        if (!tb) continue;
        const [x0, y0, lo, x1, y1, hi] = A.bounds(p.model.placement.matrix, tb);
        pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]; z0 = lo; z1 = hi;
        if (o.mode !== "boxes" && tm?.parts?.length && tm.parts.some(g => g.indices?.length >= 3)) {
          stepResult = tm;
          stepMatrix = mul4(p.matrix, p.model.placement.matrix);
          hasStepMesh = true;
        }
      } else {
        const flatLoops = p.body.loops.map(lp => {
          const f = S.flattenLoop(lp, 0.02), r = [];
          for (let i = 0; i < f.length; i += 2) r.push([f[i], f[i + 1]]);
          return r;
        }).filter(r => r.length >= 3);
        pts = flatLoops[0] || [];
        holes = flatLoops.length > 1 ? flatLoops.slice(1) : null;
        z0 = p.body.z0; z1 = p.body.z1;
      }
      if (o.mode === "boxes") {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const q of pts) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
        pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        holes = null;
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
          box = A.bounds(stepMatrix, stepResult.bbox);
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
        authoredSolid, M, pts, holes, z0, z1, box, index: list.length, xy: it ? [it.x, it.y] : [M[12], -M[13]],
        hasStepMesh, stepResult, stepMatrix, geometry, convex: !hasStepMesh && !holes?.length && isConvexPoly(pts)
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
  // The point of triangle (a, b, c) closest to the origin and the vertices of its feature.
  function triClosest(a, b, c) {
    const k = pointTriClosest(0, 0, 0, a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    return {p: vec(PT), s: [a, b, c].filter((_, i) => k >> i & 1)};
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
  const DEFAULT_ENCLOSURE_GAP = 1;
  const enclosureGapOf = (explicitGap, doc, enc, fallback = DEFAULT_ENCLOSURE_GAP) =>
    Math.max(0, +(explicitGap ?? doc?.mcad?.enclosure?.gap ?? enc?.gap ?? fallback));

  function boardBVH(model) {
    const S = globalThis.WaffleSTEP;
    const mesh = S.mesh({...model, parts: [], layers: []}, {tolerance: 0.05});
    let total = 0;
    for (const p of mesh.parts) if (p.kind === "board" || p.kind === "stiffener") total += p.indices.length / 3;
    const T = new Float64Array(total * 9);
    let o = 0;
    for (const p of mesh.parts) {
      if (p.kind !== "board" && p.kind !== "stiffener") continue;
      const P = p.positions, I = p.indices;
      if (!I.length) continue;
      for (let i = 0; i < I.length; i++) {
        const v = I[i] * 3;
        T[o++] = P[v]; T[o++] = P[v + 1]; T[o++] = P[v + 2];
      }
    }
    return buildBVH(T);
  }

  const embeddedEncCache = new Map();
  function enclosureFromStepText(text, meta = {}) {
    const off = Array.isArray(meta.offset) ? meta.offset.map(v => +v || 0) : [0, 0, 0];
    const rz = Number.isFinite(+meta.rz) ? +meta.rz : 0;
    const key = text.length + "|" + off.join(",") + "|" + rz + "|" + text.slice(0, 64) + "|" + text.slice(-64);
    const hit = embeddedEncCache.get(key);
    if (hit && hit.text === text) {
      return {...hit.enc, name: String(meta.name || "Enclosure"), gap: meta.gap};
    }
    const SI = globalThis.WaffleSTEPImport;
    if (!SI?.ensure) return null;
    const res = SI.ensure(text);
    if (res.error || !res.parts?.length) return null;
    let total = 0;
    for (const p of res.parts) total += p.indices.length / 3;
    const T = new Float64Array(total * 9), b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const c = Math.cos(rz * D2R), s = Math.sin(rz * D2R);
    let o = 0;
    for (const p of res.parts) {
      const P = p.positions, I = p.indices;
      for (let i = 0; i < I.length; i++) {
        const v = I[i] * 3;
        const x = P[v] * c - P[v + 1] * s + off[0], y = P[v] * s + P[v + 1] * c + off[1], z = P[v + 2] + off[2];
        T[o++] = x; T[o++] = y; T[o++] = z;
        if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (z < b[2]) b[2] = z;
        if (x > b[3]) b[3] = x; if (y > b[4]) b[4] = y; if (z > b[5]) b[5] = z;
      }
    }
    const enc = {name: String(meta.name || "Enclosure"), tris: T, bbox: b, triangles: total, offset: off, rz, gap: meta.gap, bvh: buildBVH(T)};
    if (embeddedEncCache.size > 16) embeddedEncCache.delete(embeddedEncCache.keys().next().value);
    embeddedEncCache.set(key, {text, enc});
    return enc;
  }

  function enclosureBVH(enc) {
    if (!enc) return null;
    if (enc.bvh && enc.bvh.tris === enc.tris) return enc.bvh;
    if (enc.tris?.length) {
      enc.bvh = buildBVH(enc.tris);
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
    const gapOf = opts.gapOf || (() => enclosureGapOf(opts.gap, doc, enc));
    const ruleOf = opts.ruleOf || (() => null);
    const least = opts.least || (v => v), findings = [];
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
      if (hit || res.d < least(gap, EPS) - EPS) {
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
          if (hit || (checkBoard !== "collision" && res.d < least(boardGap, EPS) - EPS)) {
            const at = [res.pA[0], -res.pA[1]];
            findings.push({
              a: {id: null, ref: "Board", side: "Board", board: true, xy: at}, b: null,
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
    const gap = enclosureGapOf(o.gap, doc, target);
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
  //        enclosureBoard, rules (compiled, with m1/m2, in priority order), project, variant}.
  // A pair is judged by the first rule that scopes it and holds in this state of the board, flat or folded, and in
  // that rule's own mode. Each mode has bodies of its own, so there is a run for each.
  const modeOf = r => r.mode === "boxes" || r.mode === "authored" ? r.mode : "bodies";
  function check(doc, defs, opts = {}) {
    if (!opts.rules?.length) return checkMode(doc, defs, opts);
    const bends = !!globalThis.WaffleFlexFold?.hasBends?.(doc), folded = opts.t > 0 && bends;
    const rules = opts.rules.filter(r => folded ? r.fold !== "flat" : r.fold !== "folded" || !bends);
    const runs = [...new Set(rules.map(modeOf))].map(mode => checkMode(doc, defs, {...opts, rules, mode}));
    /** @type {any} */
    const all = runs[0] || {findings: [], unassessed: [], stats: {bodies: 0, pairs: 0, ms: 0}, folded, t: folded ? Math.min(1, opts.t) : 0};
    for (const {findings, unassessed, stats} of runs.slice(1)) {
      all.findings.push(...findings); all.unassessed.push(...unassessed);
      for (const [k, v] of Object.entries(stats)) if (k !== "bodies") all.stats[k] = typeof v === "number" ? (all.stats[k] || 0) + v : v;
    }
    return all;
  }
  function checkMode(doc, defs, opts) {
    const t0 = now(), B = bodies(doc, defs, opts), list = B.list, findings = [], builds = meshBuilds;
    const stats = {bodies: list.length, pairs: 0, exact: 0, mesh: 0, hull: 0, board: 0, enclosure: 0, buildMs: B.ms};
    const {least = v => v} = opts, rules = opts.rules?.length ? opts.rules : null, unassessed = new Set();
    const H = r => r ? r.gap ?? 0.25 : opts.gap ?? 0, V = r => r ? r.vertical ?? 0.25 : opts.vertical ?? opts.gap ?? 0;
    // Rule masks: rule k scopes a body as the first (m1) or second (m2) object when bit k & 31 of
    // word k >> 5 is set. A pair takes the first rule, in priority order, that scopes it.
    const words = rules ? (rules.length + 31) >> 5 : 0;
    if (rules) {
      for (const b of list) {
        const o = {id: b.id, item: b.item, kind: b.item?.kind, definition: defs?.get(b.item?.def),
          net: "", component: b.ref, layer: b.side, at: b.xy};
        const m1 = new Int32Array(words), m2 = new Int32Array(words);
        for (let k = 0; k < rules.length; k++) { if (rules[k].m1(o)) m1[k >> 5] |= 1 << (k & 31); if ((rules[k].m2 || rules[k].m1)(o)) m2[k >> 5] |= 1 << (k & 31); }
        b.m1 = m1; b.m2 = m2; b.scoped = m1.some(Boolean) || m2.some(Boolean);
      }
    }
    const ruleOf = (a, b) => {
      if (!rules) return null;
      for (let w = 0; w < words; w++) {
        const m = (a.m1[w] & b.m2[w]) | (b.m1[w] & a.m2[w]);
        if (m) return rules[w * 32 + 31 - Math.clz32(m & -m)];
      }
      return undefined;
    };
    const mine = r => !r || modeOf(r) === opts.mode; // else its rule judges it in the run of another mode
    const scopes = (b, k) => ((b.m1[k >> 5] | b.m2[k >> 5]) >> (k & 31) & 1) === 1;
    const horizontalReach = rules ? Math.max(...rules.map(H)) : H(null), verticalReach = rules ? Math.max(...rules.map(V)) : V(null);
    const reach = B.folded ? Math.max(horizontalReach, verticalReach) : horizontalReach;
    const scoped = rules ? list.filter(b => b.scoped) : list;
    scoped.forEach((b, i) => { b.index = i; });
    const flatXY = b => b.xy;

    stats.pairs = pairs(scoped, reach + EPS, B.folded, (a, b) => {
      if (a.id === b.id) return;
      const r = ruleOf(a, b);
      if (r === undefined || !mine(r)) return;
      const effMode = r?.mode ?? opts.mode;
      if (effMode === "authored" && (!a.component || !b.component)) return;
      if ((r?.skipMissingBody ?? opts.skipMissingBody) && (a.source === "generated" || b.source === "generated")) return;
      if (effMode === "authored" && (!a.authoredSolid || !b.authoredSolid || B.folded)) {
        if (!a.authoredSolid) unassessed.add(a.id);
        if (!b.authoredSolid) unassessed.add(b.id);
        return;
      }
      const h = H(r), v = V(r), hLeast = least(h, EPS), vLeast = least(v, EPS), fa = frameOf(a), fb = frameOf(b), parallel = fa.key === fb.key;

      // Exact BVH triangle-mesh narrowphase whenever real STEP geometry is involved
      // (or a non-parallel concave prism is checked) and box mode is not requested.
      const useMesh = effMode !== "boxes" && effMode !== "authored" && (a.hasStepMesh || b.hasStepMesh || (!parallel && (!a.convex || !b.convex)));
      if (useMesh) {
        stats.mesh++;
        const bvhA = bvhOf(a, false), bvhB = bvhOf(b, false);
        if (bvhA?.count && bvhB?.count) {
          const aniso = parallel && Math.abs(h - v) > EPS;
          const res = aniso
            ? bvhMeshDistanceAniso(bvhA, bvhB, fa, h, v, {collectHits: true, penetration: true})
            : bvhMeshDistance(bvhA, bvhB, h, {collectHits: true, penetration: true});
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
            if (res.d >= hLeast - EPS) return;
            findings.push({
              a, b, rule: r, kind: "3d", actual: res.d, required: h, penetration: 0,
              at: flatXY(a), otherAt: flatXY(b), at3d: res.pA, otherAt3d: res.pB,
              folded: B.folded, foldProgress: B.t, geometry: (a.hasStepMesh || b.hasStepMesh) ? "step" : "prism"
            });
            return;
          }
          const dp = sub(res.pA, res.pB);
          const dh = res.dh ?? Math.hypot(dot(dp, fa.E1), dot(dp, fa.E2));
          const dv = res.dv ?? Math.abs(dot(dp, fa.axis));
          let kind = null, actual = res.d, required = h;
          if (dv <= EPS) {
            if (dh >= hLeast - EPS) return;
            kind = "horizontal"; actual = dh; required = h;
          } else if (dh <= EPS) {
            if (dv >= vLeast - EPS) return;
            kind = "vertical"; actual = dv; required = v;
          } else if (!aniso) {
            if (res.d >= hLeast - EPS) return;
            kind = "3d"; actual = res.d; required = h;
          } else {
            if (!(dh < hLeast - EPS && dv < vLeast - EPS)) return;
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
        if (dv >= vLeast - EPS && dv > EPS) return;
        if (fa.box2[0] - fb.box2[2] >= h || fb.box2[0] - fa.box2[2] >= h || fa.box2[1] - fb.box2[3] >= h || fb.box2[1] - fa.box2[3] >= h) return;
        const g = polyDist(fa.poly, fb.poly), dh = g.d;
        if (dh >= hLeast - EPS && !(dh <= EPS && dv <= EPS)) return;
        const kind = dh <= EPS && dv <= EPS ? "collision" : dv <= EPS ? "horizontal" : dh <= EPS ? "vertical" : "horizontal";
        const at = fa.flat && !B.folded ? [g.at[0], -g.at[1]] : flatXY(a);
        findings.push({a, b, rule: r, kind, actual: kind === "vertical" ? dv : kind === "collision" ? 0 : dh, required: kind === "vertical" ? v : h, horizontal: dh, vertical: dv,
          at, otherAt: fa.flat && !B.folded ? at : flatXY(b), at3d: centre(a), otherAt3d: centre(b), folded: B.folded, foldProgress: B.t});
        return;
      }
      stats.hull++;
      const d = gjk(hull(a), hull(b));
      if (d >= hLeast - EPS && d > EPS) return;
      findings.push({a, b, rule: r, kind: d <= EPS ? "collision" : "3d", actual: d, required: h, at: flatXY(a), otherAt: flatXY(b), at3d: centre(a), otherAt3d: centre(b), folded: B.folded, foldProgress: B.t, approximate: true});
    }, (B.folded ? reach : verticalReach) + EPS);

    // Bodies against the folded board (using BVH + exact triangle-mesh intersection).
    let bBvh = null;
    if (B.folded && opts.board !== false && list.length) {
      bBvh = boardBVH(B.model);
      if (bBvh.count) {
        for (const b of scoped) {
          const r = rules ? rules.find((x, k) => scopes(b, k) && x.board !== false && x.fold !== "flat") : null;
          if (rules && !r || !mine(r)) continue;
          if (boxBoxDistSq(b.box, bBvh.box) > EPS * EPS) continue;
          const bodyBvh = bvhOf(b, true);
          if (!bodyBvh?.count) continue;
          const res = bvhMeshDistance(bodyBvh, bBvh, 0, {collectHits: true, penetration: true, containment: true});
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

    // The folded board against itself (flex-fold.js), told first.
    if (B.folded && opts.board !== false) {
      const F = globalThis.WaffleFlexFold, r = rules ? rules.find(x => x.board !== false && x.fold !== "flat") : null;
      if ((!rules || r) && mine(r)) for (const {names, at, p} of F.through(F.plan(doc, defs), B.t).reverse()) {
        const [a, b] = names.map((ref, k) => ({id: null, ref, side: "Board", board: true, xy: at[k]}));
        findings.unshift({a, b, rule: r, board: true, kind: "self", actual: 0, required: 0, penetration: 0, at: at[0], otherAt: at[1], at3d: p, otherAt3d: p, folded: true, foldProgress: B.t, geometry: "board"});
      }
    }

    // Enclosure checks (flat and folded), when an enclosure is attached, embedded, or supplied.
    const {enc, missing: missingEnclosure} = resolveEnclosure(doc, opts);
    if (enc) {
      const wantEnc = !rules || rules.some(r => r.enclosure !== false && (!B.folded ? r.fold !== "folded" : r.fold !== "flat"));
      if (wantEnc) {
        const encGapFor = r => enclosureGapOf(opts.enclosureGap ?? r?.enclosureGap, doc, enc, r ? H(r) : (opts.gap ?? DEFAULT_ENCLOSURE_GAP));
        const encRuleFor = b => { const r = rules?.find((x, k) => scopes(b, k) && x.enclosure !== false); return mine(r) ? r : null; };
        const boardRule = rules ? rules.find(x => x.enclosure !== false && x.board !== false) : null;
        const checkBoard = opts.enclosureBoard === false ? false
          : opts.enclosureBoard === true ? "full"
          : (rules && !boardRule) || !mine(boardRule) ? false
          : B.folded ? "full" : "collision";
        const encRes = runEnclosurePass(doc, B, scoped, enc, {
          least, useRules: !!rules, ruleOf: encRuleFor, gapOf: encGapFor, boardRule, checkBoard, boardBvh: bBvh
        });
        stats.enclosure = encRes.tests;
        findings.push(...encRes.findings);
      }
    }

    stats.ms = Math.round((now() - t0) * 10) / 10;
    stats.meshBuilds = meshBuilds - builds;
    if (unassessed.size) stats.unassessedComponents = unassessed.size;
    if (missingEnclosure) stats.missingEnclosure = missingEnclosure;
    const left = [...unassessed].map(id => ({id}));
    return {findings, unassessed: missingEnclosure ? [...left, {id: null, ref: missingEnclosure}] : left, stats, folded: B.folded, t: B.t};
  }
  // What a check's `unassessed` says in the 3D view, "" when it is empty. The enclosure has no id.
  function leftOut(unassessed) {
    const parts = new Set(unassessed.filter(u => u.id != null).map(u => u.id)).size, enc = unassessed.find(u => u.id == null);
    return (parts ? " · " + parts + (parts === 1 ? " part" : " parts") + " not fully checked" : "") + (enc ? " · enclosure " + enc.ref + " not loaded, not checked" : "");
  }

  // ---------------------------------------------------------------- DRC hooks (rules.js)
  const fmt = v => (Math.round(v * 1000) / 1000) + " mm";
  function emitFindings(res, passT, seen, flag, overrideRule) {
    const st = passT ? " (folded)" : "";
    for (const f of res.findings) {
      const aKey = f.board ? "board" : f.a.id;
      const targetKey = f.enclosure ? "enc:" + f.enclosure : f.kind === "self" ? "self:" + f.a.ref + "|" + f.b.ref : (f.b?.id || "board");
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
        self: "The folded board passes through itself",
        "enclosure-collision": f.board ? "Board collides with enclosure" : "Body collides with enclosure",
        enclosure: f.board ? "Board enclosure clearance" : "Enclosure clearance"
      }[f.kind] || "3D clearance";
      const rhs = f.enclosure || (f.b ? f.b.ref : "board");
      const title = f.a.ref + " ↔ " + rhs + st;
      const isCollision = f.kind === "collision" || f.kind === "board" || f.kind === "self" || f.kind === "enclosure-collision";
      const penText = isCollision && f.penetration > EPS ? ": penetration " + fmt(f.penetration) : "";
      const geomTag = f.geometry === "step" ? " (STEP)" : f.approximate ? " (convex hulls)" : "";
      const detail = what + (f.kind === "board" || f.kind === "self" ? "" : st) +
        (isCollision ? penText : ": " + fmt(f.actual) + ", minimum " + fmt(f.required)) +
        geomTag +
        (f.kind === "horizontal" && f.vertical > EPS ? "; vertical gap " + fmt(f.vertical) : "");
      const subject = (f.enclosure || f.board || !f.b || passT) ? {
        ...(f.enclosure ? {enclosure: f.enclosure} : null),
        ...(f.board ? {board: true} : !f.b ? {target: "board"} : null),
        ...(passT ? {folded: true} : null),
        clearanceKey: [
          f.board ? "board" : "",
          f.enclosure ? "enc:" + f.enclosure : f.kind === "self" ? "self:" + f.a.ref + "|" + f.b.ref : (!f.b ? "board" : ""),
          passT ? "folded" : "flat"
        ].filter(Boolean).join("|")
      } : null;
      flag(overrideRule || f.rule, {
        id: f.board ? null : f.a.id,
        otherId: f.board ? null : (f.b?.id || null),
        title, what, detail,
        actual: f.actual, required: f.required, limit: "min",
        ...(isCollision && f.penetration != null ? {penetration: f.penetration} : null),
        at: f.at, otherAt: f.otherAt, at3d: f.at3d, otherAt3d: f.otherAt3d,
        folded: !!passT, foldProgress: f.foldProgress ?? (passT ? 1 : 0),
        ...(f.enclosure ? {enclosure: f.enclosure} : null),
        ...(f.board ? {board: true} : null),
        ...(f.geometry ? {geometry: f.geometry} : null),
        ...(subject ? {subject} : null),
        refs: [f.a.ref, rhs]
      });
    }
  }

  function drc(doc, defs, {rules, least, flag, notes, stats, project, enclosure, enclosureGap, foldProgress}) {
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
      for (const mode of [...new Set(pass.rules.map(modeOf))]) {
        const rs = pass.rules.filter(r => modeOf(r) === mode);
        const res = check(doc, defs, {t: pass.t, rules: rs, least, mode, project, enclosure, enclosureGap});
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
  function drcEnclosure(doc, defs, {least, flag, tallies, notes, stats, project, enclosure, enclosureGap, foldProgress}) {
    if (!hasEnclosure(doc, {enclosure})) return null;
    if (!globalThis.WaffleSTEP) { notes?.push?.("Enclosure clearance needs the 3D geometry module (step-export.js)."); return null; }
    const {enc, missing} = resolveEnclosure(doc, {enclosure});
    if (!enc) {
      if (missing) notes?.push?.("Enclosure \"" + missing + "\" is referenced but not loaded; reload it in the MCAD panel to check enclosure clearance.");
      return null;
    }
    const gap = enclosureGapOf(enclosureGap, doc, enc);
    const hasBends = !!globalThis.WaffleFlexFold?.hasBends?.(doc);
    const foldedT = foldProgress > 0 ? Math.min(1, +foldProgress) : 1;
    const rule = {id: "enclosure-clearance", type: "componentClearance", name: "EnclosureClearance", label: "Enclosure Clearance"};
    const seen = new Map();
    for (const passT of hasBends ? [0, foldedT] : [0]) {
      const B = bodies(doc, defs, {t: passT, project});
      const encRes = runEnclosurePass(doc, B, B.list, enc, {least, gap, checkBoard: B.folded ? "full" : "collision"});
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
    bodies, check, leftOut, enclosureCheck, drc, drcEnclosure, hasEnclosure, resolveEnclosure,
    buildBVH, bvhMeshDistance, pointInsideBVH, pointBVHDistance, triTriDistance,
    gjk, hull, polyDist, pairs
  });
})();
