"use strict";

if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Exact distances between triangle meshes, convex hulls and polygons, for the 3D checks (collision-3d.js). It knows
// nothing of boards or parts.
//
// A mesh is a Float64Array of nine numbers per triangle, held in a bounding volume tree (buildBVH). A tree marked
// `open` is a clipped surface: it has no inside. Of two meshes:
//   bvhMeshDistance(a, b, maxDist, opts)          the least distance, or null when they are farther apart
//   bvhMeshDistanceAniso(a, b, frame, h, v, opts)  the least of max(across / h, along / v), for bodies on one axis
//   bvhDepthAlong(a, b, n)                         how far b has to move along n to leave a
// The first two answer {d, pA, pB, hit, penetration, contained, tests}: `hit` when the surfaces meet or one mesh lies in the
// other (the penetration is a lower bound: it is measured at points of the meshes, not solved for).
globalThis.WaffleMeshDistance = (() => {
  const EPS = 1e-6;
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const addS = (a, b, s) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];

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

  // The closed mesh T drawn in by `by` along its faces: what only touches T does not touch the result.
  function inset(T, by) {
    const at = new Map(), out = Float64Array.from(T), key = i => Math.round(T[i] * 1e4) + "," + Math.round(T[i + 1] * 1e4) + "," + Math.round(T[i + 2] * 1e4);
    for (let i = 0; i < T.length; i += 9) {
      const p = [T[i], T[i + 1], T[i + 2]], n = cross(sub([T[i + 3], T[i + 4], T[i + 5]], p), sub([T[i + 6], T[i + 7], T[i + 8]], p)), l = Math.hypot(...n);
      if (!(l > 1e-12)) continue;
      const unit = n.map(v => v / l);
      for (let k = i; k < i + 9; k += 3) {
        const id = key(k), faces = at.get(id);
        if (!faces) at.set(id, [unit]); else if (!faces.some(f => dot(f, unit) > 1 - 1e-9)) faces.push(unit);
      }
    }
    // The move that takes a corner in by that much from every face it is on, one face after another until all hold.
    const moves = new Map([...at].map(([id, faces]) => {
      let d = [0, 0, 0];
      for (let turn = 0, off = 1; turn < 64 && off > 1e-6; turn++) {
        off = 0;
        for (const n of faces) { const e = dot(d, n) + by; if (Math.abs(e) > off) off = Math.abs(e); d = addS(d, n, -e); }
      }
      return [id, d];
    }));
    for (let i = 0; i < T.length; i += 3) moves.get(key(i))?.forEach((v, k) => { out[i + k] += v; });
    return out;
  }

  // Watertight 3-axis (+X, +Y, +Z) closed-solid containment test accelerated by BVH: a ray to the point counts the
  // faces it goes in by and those it leaves by. Where they do not cancel, the point is in a solid, or in several that
  // overlap; in the cavity of one they do. Uses top-left half-open edge tie-breaking and distinct irrational ray
  // perturbations with 2-of-3 majority vote (short-circuiting when +X and +Y agree).
  function pointInsideBVH(bvh, p) {
    if (!bvh.count || bvh.open) return false;
    const b0 = bvh.box;
    if (p[0] <= b0[0] || p[0] >= b0[3] || p[1] <= b0[1] || p[1] >= b0[4] || p[2] <= b0[2] || p[2] >= b0[5]) return false;
    const T = bvh.tris, nodes = bvh.nodes, order = bvh.order;
    function rayInside(a0, c0, c1, c2) {
      const a1 = (a0 + 1) % 3, a2 = (a0 + 2) % 3;
      let winding = 0;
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
            if (w > c0) winding += det < 0 ? -1 : 1;
          }
        } else {
          stack.push(nd.left, nd.right);
        }
      }
      return winding !== 0;
    }
    const r0 = rayInside(0, p[0], p[1] + 1.41421356e-9, p[2] + 3.14159265e-9);
    const r1 = rayInside(1, p[1], p[2] + 1.73205081e-9, p[0] + 2.71828183e-9);
    if (r0 === r1) return r0;
    return rayInside(2, p[2], p[0] + 1.61803399e-9, p[1] + 2.23606798e-9);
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

  // Whether the line through p along n meets a box.
  function crossesBox(b, p, n) {
    let lo = -Infinity, hi = Infinity;
    for (let k = 0; k < 3; k++) {
      const u = b[k] - EPS - p[k], w = b[k + 3] + EPS - p[k];
      if (Math.abs(n[k]) > 1e-12) { lo = Math.max(lo, Math.min(u / n[k], w / n[k])); hi = Math.min(hi, Math.max(u / n[k], w / n[k])); }
      else if (u > 0 || w < 0) return false;
    }
    return lo <= hi;
  }
  // Where the line through p along n is in a closed mesh: [[from, to]] in order, measured from p. Empty when it does not come
  // out as often as it goes in: the mesh is open, or the line runs along an edge.
  function spansOf(bvh, p, n) {
    const T = bvh.tris, cuts = [], stack = [0], spans = [];
    while (stack.length) {
      const nd = bvh.nodes[stack.pop()];
      if (!crossesBox(nd.b, p, n)) continue;
      if (nd.left >= 0) { stack.push(nd.left, nd.right); continue; }
      for (let i = nd.start; i < nd.start + nd.count; i++) {
        const t = bvh.order[i] * 9, a = vec(T, t), e1 = sub(vec(T, t + 3), a), e2 = sub(vec(T, t + 6), a), h = cross(n, e2), det = dot(e1, h);
        if (Math.abs(det) < 1e-14) continue;
        const s = sub(p, a), q = cross(s, e1), u = dot(s, h) / det, v = dot(n, q) / det;
        if (u >= 0 && v >= 0 && u + v <= 1) cuts.push([dot(e2, q) / det, Math.sign(det)]);
      }
    }
    let depth = 0, from = 0;
    for (const [t, step] of cuts.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
      if (!depth) from = t;
      depth += step;
      if (!depth) { if (spans.length && from - spans.at(-1)[1] <= EPS) spans.at(-1)[1] = t; else spans.push([from, t]); }
    }
    return depth ? [] : spans;
  }
  // How far b, which lies on a in the direction n, has to move that way to leave what it is in: 0 when no line along n is in both.
  // Measured on lines through the faces of both, near their corners and in the middle, so it is a lower bound.
  function bvhDepthAlong(a, b, n) {
    const NEAR = [[0.3581, 0.3319, 0.31], [0.9817, 0.0102, 0.0081], [0.0081, 0.9817, 0.0102], [0.0102, 0.0081, 0.9817]], BUDGET = 1024;
    let most = 0;
    for (const [mesh, other] of [[a, b], [b, a]]) {
      const T = mesh.tris, lines = [];
      for (let t = 0; t < T.length; t += 9) {
        const [p, q, r] = [vec(T, t), vec(T, t + 3), vec(T, t + 6)], up = cross(sub(q, p), sub(r, p));
        // A face along n has no lines in it.
        if (Math.abs(dot(up, n)) > 1e-3 * Math.hypot(...up)) lines.push([p, q, r]);
      }
      const near = lines.flatMap(([p, q, r]) => NEAR.map(([u, v, w]) => [0, 1, 2].map(k => p[k] * u + q[k] * v + r[k] * w))).filter(p => crossesBox(other.box, p, n));
      for (let i = 0, step = Math.max(1, near.length / (4 * BUDGET)); i < near.length; i += step) {
        const p = near[i | 0], over = spansOf(b, p, n);
        if (over.length) for (const [a0, a1] of spansOf(a, p, n)) for (const [b0, b1] of over)
          // What of a hangs over b is left the other way.
          if (Math.min(a1, b1) - Math.max(a0, b0) > EPS) most = Math.max(most, a0 > b0 && a1 > b1 ? b1 - a0 : a1 - b0);
      }
    }
    return most;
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

  // ---------------------------------------------------------------- 2D polygon distance
  const {inRing, projectPointOnSegment, strictCrossing} = globalThis.WaffleGeometry;
  function box2DistSq(a, b) {
    let dx = 0, dy = 0;
    if (a[2] < b[0]) dx = b[0] - a[2]; else if (b[2] < a[0]) dx = a[0] - b[2];
    if (a[3] < b[1]) dy = b[1] - a[3]; else if (b[3] < a[1]) dy = a[1] - b[3];
    return dx * dx + dy * dy;
  }
  function eBox2DistSq(bA, oA, bB, oB) {
    let dx = 0, dy = 0;
    if (bA[oA + 2] < bB[oB]) dx = bB[oB] - bA[oA + 2]; else if (bB[oB + 2] < bA[oA]) dx = bA[oA] - bB[oB + 2];
    if (bA[oA + 3] < bB[oB + 1]) dy = bB[oB + 1] - bA[oA + 3]; else if (bB[oB + 3] < bA[oA + 1]) dy = bA[oA + 1] - bB[oB + 3];
    return dx * dx + dy * dy;
  }
  function buildPolyBVH(P) {
    const N = P.length, eBox = new Float64Array(N * 4), cent = new Float64Array(N * 2), order = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      const a = P[i], b = P[i + 1 < N ? i + 1 : 0], o = i * 4, c = i * 2;
      const x0 = a[0] < b[0] ? a[0] : b[0], x1 = a[0] > b[0] ? a[0] : b[0];
      const y0 = a[1] < b[1] ? a[1] : b[1], y1 = a[1] > b[1] ? a[1] : b[1];
      eBox[o] = x0; eBox[o + 1] = y0; eBox[o + 2] = x1; eBox[o + 3] = y1;
      cent[c] = (x0 + x1) * 0.5; cent[c + 1] = (y0 + y1) * 0.5;
      order[i] = i;
    }
    const nodes = [];
    function build(start, end) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      let cx0 = Infinity, cy0 = Infinity, cx1 = -Infinity, cy1 = -Infinity;
      for (let i = start; i < end; i++) {
        const idx = order[i], o = idx * 4, c = idx * 2;
        if (eBox[o] < x0) x0 = eBox[o]; if (eBox[o + 1] < y0) y0 = eBox[o + 1];
        if (eBox[o + 2] > x1) x1 = eBox[o + 2]; if (eBox[o + 3] > y1) y1 = eBox[o + 3];
        if (cent[c] < cx0) cx0 = cent[c]; if (cent[c + 1] < cy0) cy0 = cent[c + 1];
        if (cent[c] > cx1) cx1 = cent[c]; if (cent[c + 1] > cy1) cy1 = cent[c + 1];
      }
      const box = [x0, y0, x1, y1], ni = nodes.length, count = end - start;
      if (count <= 4) { nodes.push({b: box, start, count, left: -1, right: -1}); return ni; }
      const ex = cx1 - cx0, ey = cy1 - cy0, ax = ex >= ey ? 0 : 1, ext = ax === 0 ? ex : ey;
      let mid = (start + end) >> 1;
      if (ext > 1e-12) {
        const split = (ax === 0 ? cx0 + cx1 : cy0 + cy1) * 0.5;
        let i = start, j = end - 1;
        while (i <= j) {
          if (cent[order[i] * 2 + ax] < split) i++;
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
    return {eBox, order, nodes};
  }
  const box2Span = b => (b[2] - b[0]) + (b[3] - b[1]);
  function polyDist(A, B) {
    if (inRing(A[0], B)) return {d: 0, at: A[0]};
    if (inRing(B[0], A)) return {d: 0, at: B[0]};
    const nA = A.length, nB = B.length;
    if (nA * nB <= 256) {
      let best = {d: Infinity, at: A[0]};
      for (let i = 0; i < nA; i++) {
        const a = A[i], a2 = A[(i + 1) % nA];
        for (let j = 0; j < nB; j++) {
          const b = B[j], b2 = B[(j + 1) % nB];
          if (strictCrossing(a, a2, b, b2)) return {d: 0, at: a};
          const q = projectPointOnSegment(a, b, b2), da = Math.hypot(a[0] - q[0], a[1] - q[1]);
          if (da < best.d) best = {d: da, at: [(a[0] + q[0]) / 2, (a[1] + q[1]) / 2]};
          const p = projectPointOnSegment(b, a, a2), db = Math.hypot(b[0] - p[0], b[1] - p[1]);
          if (db < best.d) best = {d: db, at: [(b[0] + p[0]) / 2, (b[1] + p[1]) / 2]};
        }
      }
      return best;
    }
    // Dual-BVH best-first branch-and-bound: O((N + M) log(N + M)) instead of O(N * M).
    const bvhA = buildPolyBVH(A), bvhB = buildPolyBVH(B);
    const nodesA = bvhA.nodes, nodesB = bvhB.nodes, eBoxA = bvhA.eBox, eBoxB = bvhB.eBox, ordA = bvhA.order, ordB = bvhB.order;
    let bestSq = Infinity, bestAt = A[0];
    heap.n = 0;
    heapPush(0, 0, box2DistSq(nodesA[0].b, nodesB[0].b));
    while (heap.n) {
      heapPop();
      if (TOP.d > bestSq || bestSq === 0) break;
      const ndA = nodesA[TOP.a], ndB = nodesB[TOP.b];
      if (ndA.left < 0 && ndB.left < 0) {
        for (let i = ndA.start, eA = ndA.start + ndA.count; i < eA; i++) {
          const ia = ordA[i], oa = ia * 4, a = A[ia], a2 = A[ia + 1 < nA ? ia + 1 : 0];
          for (let j = ndB.start, eB = ndB.start + ndB.count; j < eB; j++) {
            const ib = ordB[j];
            if (eBox2DistSq(eBoxA, oa, eBoxB, ib * 4) > bestSq) continue;
            const b = B[ib], b2 = B[ib + 1 < nB ? ib + 1 : 0];
            if (strictCrossing(a, a2, b, b2)) { heap.n = 0; return {d: 0, at: a}; }
            const q = projectPointOnSegment(a, b, b2), dax = a[0] - q[0], day = a[1] - q[1], daSq = dax * dax + day * day;
            if (daSq < bestSq) { bestSq = daSq; bestAt = [(a[0] + q[0]) / 2, (a[1] + q[1]) / 2]; }
            const p = projectPointOnSegment(b, a, a2), dbx = b[0] - p[0], dby = b[1] - p[1], dbSq = dbx * dbx + dby * dby;
            if (dbSq < bestSq) { bestSq = dbSq; bestAt = [(b[0] + p[0]) / 2, (b[1] + p[1]) / 2]; }
          }
        }
      } else if (ndB.left < 0 || (ndA.left >= 0 && box2Span(ndA.b) >= box2Span(ndB.b))) {
        const dL = box2DistSq(nodesA[ndA.left].b, ndB.b);
        if (dL <= bestSq) heapPush(ndA.left, TOP.b, dL);
        const dR = box2DistSq(nodesA[ndA.right].b, ndB.b);
        if (dR <= bestSq) heapPush(ndA.right, TOP.b, dR);
      } else {
        const dL = box2DistSq(ndA.b, nodesB[ndB.left].b);
        if (dL <= bestSq) heapPush(TOP.a, ndB.left, dL);
        const dR = box2DistSq(ndA.b, nodesB[ndB.right].b);
        if (dR <= bestSq) heapPush(TOP.a, ndB.right, dR);
      }
    }
    heap.n = 0;
    return {d: Math.sqrt(bestSq), at: bestAt};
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

  return Object.freeze({
    EPS, dot, cross, norm, sub, boxBoxDistSq, buildBVH, inset, pointInsideBVH, bvhMeshDistance, bvhMeshDistanceAniso, bvhDepthAlong, triTriDistance, polyDist, gjk
  });
})();
