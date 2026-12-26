"use strict";

if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleMeshDistance && typeof require === "function") require("./mesh-distance.js");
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
  const {EPS, dot, cross, norm, sub, boxBoxDistSq, buildBVH, pointInsideBVH, bvhMeshDistance, bvhMeshDistanceAniso, polyDist, gjk} = globalThis.WaffleMeshDistance;
  const SEAT = 0.05, D2R = Math.PI / 180;
  const now = () => globalThis.performance?.now ? performance.now() : Date.now();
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
  //        enclosureBoard, rules (compiled, with m1/m2), project, variant}.
  function check(doc, defs, opts = {}) {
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
    const scopes = (b, k) => ((b.m1[k >> 5] | b.m2[k >> 5]) >> (k & 31) & 1) === 1;
    const horizontalReach = rules ? Math.max(...rules.map(H)) : H(null), verticalReach = rules ? Math.max(...rules.map(V)) : V(null);
    const reach = B.folded ? Math.max(horizontalReach, verticalReach) : horizontalReach;
    const scoped = rules ? list.filter(b => b.scoped) : list;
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
          if (rules && !r) continue;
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
      if (!rules || r) for (const {names, at, p} of F.through(F.plan(doc, defs), B.t).reverse()) {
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
        const encRuleFor = b => rules ? rules.find((x, k) => scopes(b, k) && x.enclosure !== false) : null;
        const boardRule = rules ? rules.find(x => x.enclosure !== false && x.board !== false) : null;
        const checkBoard = opts.enclosureBoard === false ? false
          : opts.enclosureBoard === true ? "full"
          : (rules && !boardRule) ? false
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
    return {findings, stats, folded: B.folded, t: B.t};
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
    const modeOf = r => r.mode === "boxes" ? "boxes" : r.mode === "authored" ? "authored" : "bodies";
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
    bodies, check, enclosureCheck, drc, drcEnclosure, hasEnclosure, resolveEnclosure,
    buildBVH, bvhMeshDistance, pointInsideBVH, hull, pairs
  });
})();
