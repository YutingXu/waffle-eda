"use strict";

if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WafflePartBody && typeof require === "function") require("../mcad-dxf/part-body.js");
if (!globalThis.WaffleMeshDistance && typeof require === "function") require("./mesh-distance.js");
// 3D component clearance (the componentClearance rule, Altium's Component Clearance), enclosure clearance, component keep-outs
// and keep-ins, and the 3D view's collision highlight. Loaded lazily (WaffleLazy "WaffleCollision3D") by DRC, the MCAD panel
// and the 3D view; needs WaffleSTEP (bodies and placements), WaffleSTEPImport (STEP tessellation) and, for a board that
// bends, WaffleFlexFold.
//
// Bodies are the ones the 3D view and the STEP export use (WaffleSTEP.model): a STEP model as its triangles, an extruded or
// generated body as its prism. A board that bends is checked flat and folded, where board and parts stand as WaffleFlexFold
// puts them.
//
// Narrow phase, by what the two are (mesh-distance.js has the mathematics):
//   - prisms with a common axis: polygon distance across it and the interval gap along it;
//   - other convex prisms: GJK;
//   - everything else (STEP models, concave prisms, the enclosure, the folded board): triangle trees.
// A board that only touches its enclosure does not collide with it (CONTACT).
//
// What could not be looked at is returned beside the findings (unassessed, incomplete, skip): no findings is then no pass.
globalThis.WaffleCollision3D = (() => {
  const {EPS, dot, cross, norm, sub, boxBoxDistSq, buildBVH, inset, pointInsideBVH, bvhMeshDistance, bvhMeshDistanceAniso, polyDist, gjk} = globalThis.WaffleMeshDistance;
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
  // by: how far its faces are drawn in, so that what only touches it does not reach it.
  function prismBVH(b, lift = false, by = 0) {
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
    return buildBVH(by ? inset(T, by) : T);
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

  // World-space BVHs of STEP meshes, by tessellation and exact placement, so the next check (the other fold pass, the next
  // DRC run, an edit's check, the 3D view's highlight) reuses those of parts that did not move. The ones used last are kept,
  // up to TREE_BYTES of them: letGo, at the end of a check, drops the others.
  const TREE_BYTES = 64 * 1048576, trees = new Map(), meshIds = new WeakMap();
  let treeBytes = 0, meshes = 0, meshBuilds = 0;
  const bytesOf = tree => tree ? tree.tris.byteLength + tree.triBox.byteLength + tree.order.byteLength + tree.nodes.length * 160 : 0;
  /** Drops the trees used longest ago until no more than `limit` bytes are held. -> the bytes held. */
  function letGo(limit = TREE_BYTES) {
    for (const [key, e] of trees) {
      if (treeBytes <= limit) break;
      trees.delete(key); treeBytes -= e.bytes;
    }
    return treeBytes;
  }
  const exact = v => Object.is(v, -0) ? "-0" : String(v);
  function meshKey(b, lift) {
    if (!meshIds.has(b.stepResult)) meshIds.set(b.stepResult, ++meshes);
    return meshIds.get(b.stepResult) + "|" + (lift ? [8, 9, 10, 12, 13, 14].map(i => exact(b.M[i])).join(",") + "|" : "") + b.stepMatrix.map(exact).join(",");
  }
  function meshBVH(b, lift) {
    const key = kept(b, lift ? "liftedKey" : "key", () => meshKey(b, lift));
    let e = trees.get(key);
    if (e) trees.delete(key);
    else { const bvh = stepBVH(b, lift); e = {bvh, bytes: bytesOf(bvh)}; treeBytes += e.bytes; meshBuilds++; }
    trees.set(key, e);
    return e.bvh;
  }
  // What is worked out from a body once. It hangs on the body itself, so that a copy placed elsewhere starts clean.
  const derived = new WeakMap();
  function kept(b, key, make) {
    let d = derived.get(b);
    if (!d) derived.set(b, d = {});
    return key in d ? d[key] : d[key] = make(b);
  }
  // A body's triangle tree; lifted, without what sits on the board (its seat and its leads).
  function bvhOf(b, lift = false) {
    return b.hasStepMesh ? meshBVH(b, lift) : kept(b, lift ? "lifted" : "bvh", () => prismBVH(b, lift));
  }

  // ---------------------------------------------------------------- bodies
  const {partlyRead, UNREAD, PARTLY, LATER, NO_BODY} = globalThis.WafflePartBody;

  // What a check reads of a STEP model without a modelMesh of its caller: the shape learnt of it, or that of its text.
  function shapeOf(asset, text) {
    const learnt = globalThis.WafflePartModels?.shape(text ? {stepText: text} : asset);
    if (learnt) return learnt;
    try { text ||= asset.stepText || asset.zlib && globalThis.WaffleZip.stepText(asset); } catch { return null; } // silent: probe. The part is told as not read.
    return text ? globalThis.WaffleSTEPImport.ensure(text) : null;
  }
  // The solid of a placed STEP model: its box in the part's frame and its triangles, or null when it has none.
  function modelSolid(p, o) {
    const {asset, text, placement} = p.model, read = (o.modelMesh || shapeOf)(asset || text, text);
    if (read === LATER) return LATER;
    if (!read?.bbox) return null;
    const [x0, y0, z0, x1, y1, z1] = globalThis.WaffleGeometry.affine3D.bounds(placement.matrix, read.bbox);
    const mesh = read?.parts?.some(g => g.indices?.length >= 3) || false;
    return {pts: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], holes: null, z0, z1, partly: !mesh || partlyRead(read),
      hasStepMesh: mesh, stepResult: mesh ? read : null, stepMatrix: mesh ? mul4(p.matrix, placement.matrix) : null};
  }
  // The solid of an extruded or generated body.
  function prismSolid(p) {
    const rings = p.body.loops.map(lp => {
      const f = globalThis.WaffleSTEP.flattenLoop(lp, 0.02), r = [];
      for (let i = 0; i < f.length; i += 2) r.push([f[i], f[i + 1]]);
      return r;
    }).filter(r => r.length >= 3);
    return {pts: rings[0] || [], holes: rings.length > 1 ? rings.slice(1) : null, z0: p.body.z0, z1: p.body.z1, hasStepMesh: false, stepResult: null, stepMatrix: null};
  }
  // The bounds of a body's solid in the world.
  function worldBox(M, {pts, z0, z1, hasStepMesh, stepResult, stepMatrix: W}) {
    const A = globalThis.WaffleGeometry.affine3D, box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const take = (x, y, z) => {
      if (x < box[0]) box[0] = x; if (y < box[1]) box[1] = y; if (z < box[2]) box[2] = z;
      if (x > box[3]) box[3] = x; if (y > box[4]) box[4] = y; if (z > box[5]) box[5] = z;
    };
    if (!hasStepMesh) {
      for (const q of pts) for (const z of [z0, z1]) take(...A.point(M, [q[0], q[1], z]));
      return box;
    }
    const count = stepResult.parts.reduce((n, g) => n + (g.positions?.length || 0) / 3, 0);
    if (!count || count > 50000) return A.bounds(W, stepResult.bbox);
    for (const {positions: P} of stepResult.parts) for (let i = 0; i < P.length; i += 3) {
      const x = P[i], y = P[i + 1], z = P[i + 2];
      take(W[0] * x + W[4] * y + W[8] * z + W[12], W[1] * x + W[5] * y + W[9] * z + W[13], W[2] * x + W[6] * y + W[10] * z + W[14]);
    }
    return box;
  }
  // The bodies of a board's parts: {list, gaps, model, folded, t, ms}. Each of list is {id, ref, side, source, M (column-major),
  // pts (local outline, Y up), holes, z0, z1, box (world AABB), hasStepMesh, stepResult, stepMatrix, geometry ("step"|"prism"|"box")}.
  // gaps: [{id, ref, reason}], the parts whose own body is missing or incomplete. A stored outline or a generated body stands
  // in for a missing one. empty: nothing stands there (WafflePartBody.isEmpty). bare: that, or the footprint is
  // unplated holes and draws no body, so that the one estimated for it is none.
  // o.holes: whether the model's board keeps its drilled holes (default: when it is folded). o.items: the parts to make (default:
  // all), and with them o.own: whether the board's own bodies are made too. o.modelMesh may answer LATER for a file that is
  // still being read: the part has a gap then, and nothing stands in for it.
  function bodies(doc, defs, o = {}) {
    const S = globalThis.WaffleSTEP, t0 = now();
    if (!S) throw Error("Component clearance needs the 3D geometry module (step-export.js).");
    const t = o.t > 0 ? Math.min(1, o.t) : 0, folded = t > 0 && hasBends(doc);
    const m = S.model(projectOf(doc, defs, o.project), doc, {holes: o.holes ?? folded, vias: false, copper: false, silk: false, instead: true, deferBodyModels: true, deferNativeModels: true, fold: folded ? t : 0, variant: o.variant, items: o.items, include: o.include});
    const list = [], gaps = new Map(), items = new Map((o.items || doc.items || []).map(i => [i.id, i]));
    const gap = (p, reason) => { if (!gaps.has(p.id)) gaps.set(p.id, {id: p.id, ref: p.ref, side: p.side, ...at(p, items.get(p.id)), reason}); };
    const at = (p, item) => ({item, xy: item ? [item.x, item.y] : [p.matrix?.[12] || 0, -(p.matrix?.[13] || 0)]});
    const bare = item => { const pads = globalThis.Waffle.placedFootprint(defs, item, doc)?.pads; return !!pads?.length && pads.every(q => q.drill > 0 && q.plated === false); };
    const add = (p, solid) => {
      if (solid.pts.length < 3 || !(solid.z1 > solid.z0)) return;
      const it = items.get(p.id), M = Array.from(p.matrix);
      const b = {
        id: p.id, ref: p.ref, side: p.side, source: p.source, component: it?.kind === "part", M, ...solid,
        ...at(p, it), box: worldBox(M, solid), geometry: solid.hasStepMesh ? "step" : "prism", empty: p.empty, bare: p.empty || p.source === "generated" && p.outlineFrom !== "outline" && bare(it),
        convex: !solid.hasStepMesh && !solid.holes?.length && isConvexPoly(solid.pts)
      };
      list.push(o.mode === "boxes" ? boxed(b) : b);
    };
    const made = p => !o.items || o.own || p.id !== doc.id, parts = m.parts.filter(made);
    for (const p of m.missing) if (made(p)) gap(p, p.reason);
    const solids = new Map(parts.filter(p => p.source === "model").map(p => [p, modelSolid(p, o)]));
    for (const [p, solid] of solids) if (solid === LATER) gap(p, LATER); else if (!solid || solid.partly) gap(p, solid ? PARTLY : UNREAD);
    for (const p of S.standIn(parts, p => solids.get(p) === null)) if (solids.get(p) !== LATER) add(p, solids.get(p) || prismSolid(p));
    return {list, gaps: [...gaps.values()], model: m, folded, t: folded ? t : 0, ms: now() - t0};
  }
  // The body as its bounding box in the part's frame, for a rule that compares boxes.
  const boxed = body => kept(body, "boxed", () => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of body.pts) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
    const solid = {pts: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], holes: null, z0: body.z0, z1: body.z1, hasStepMesh: false, stepResult: null, stepMatrix: null};
    return {...body, ...solid, box: worldBox(body.M, solid), geometry: "box", convex: true};
  });

  // ---------------------------------------------------------------- parallel-axis frame
  const frameOf = b => kept(b, "frame", frame);
  function frame(b) {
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
    return {key, axis: a, E1, E2, poly, h, box2: [x0, y0, x1, y1], flat};
  }

  const hull = b => kept(b, "hull", () => {
    const {point} = globalThis.WaffleGeometry.affine3D;
    return b.pts.flatMap(q => [b.z0, b.z1].flatMap(z => point(b.M, [q[0], q[1], z])));
  });
  const centre = b => [(b.box[0] + b.box[3]) / 2, (b.box[1] + b.box[4]) / 2, (b.box[2] + b.box[5]) / 2];

  // ---------------------------------------------------------------- broad phase
  // Visits every two of the list ({box}) that lie within reach of each other once, the earlier one first. Boxes that share
  // several cells meet in the one with the lower corner of what they share, so no pair has to be remembered.
  function pairs(list, reach, use3d, fn, verticalReach = reach) {
    if (list.length < 2) return 0;
    let size = 0;
    for (const {box: b} of list) size += Math.max(b[3] - b[0], b[4] - b[1]);
    const cell = Math.max(0.5, size / list.length * 2 + reach), half = reach / 2, axes = use3d ? [0, 1, 2] : [0, 1];
    const cells = list.map(({box: b}) => [0, 1, 2, 3, 4, 5].map(k => k % 3 < axes.length ? Math.floor((b[k] + (k < 3 ? -half : half)) / cell) : 0));
    const least = [0, 1, 2].map(k => cells.reduce((v, c) => Math.min(v, c[k]), Infinity)), span = [0, 1].map(k => cells.reduce((v, c) => Math.max(v, c[k + 3]), -Infinity) - least[k] + 1);
    const grid = new Map();
    let tests = 0;
    for (let i = 0; i < list.length; i++) {
      const b = list[i].box, c = cells[i];
      for (let x = c[0]; x <= c[3]; x++) for (let y = c[1]; y <= c[4]; y++) for (let z = c[2]; z <= c[5]; z++) {
        const key = x - least[0] + span[0] * (y - least[1] + span[1] * (z - least[2])), near = grid.get(key);
        if (!near) { grid.set(key, [i]); continue; }
        for (const j of near) {
          const d = cells[j], a = list[j].box;
          if (x !== Math.max(c[0], d[0]) || y !== Math.max(c[1], d[1]) || z !== Math.max(c[2], d[2])) continue;
          if (a[0] - b[3] > reach || b[0] - a[3] > reach || a[1] - b[4] > reach || b[1] - a[4] > reach || a[2] - b[5] > verticalReach || b[2] - a[5] > verticalReach) continue;
          tests++; fn(list[j], list[i]);
        }
        near.push(i);
      }
    }
    return tests;
  }

  // ---------------------------------------------------------------- board & enclosure BVHs
  const DEFAULT_ENCLOSURE_GAP = 1;
  const enclosureGapOf = (explicitGap, doc, enc) =>
    Math.max(0, +(explicitGap ?? enc?.gap ?? doc?.mcad?.enclosure?.gap ?? DEFAULT_ENCLOSURE_GAP));

  // The triangle tree of a model's board and stiffeners. matrix: where the board stands. inset: how far it is drawn in, so that
  // what it only rests on or touches does not reach it. tolerance: how far its chords may lie off a curved edge.
  function boardBVH(model, {matrix = null, inset: by = 0, tolerance = 0.05} = {}) {
    const mesh = globalThis.WaffleSTEP.mesh({...model, parts: [], layers: []}, {tolerance});
    const parts = mesh.parts.filter(p => p.kind === "board" || p.kind === "stiffener"), {point} = globalThis.WaffleGeometry.affine3D;
    const T = new Float64Array(parts.reduce((n, p) => n + p.indices.length * 3, 0));
    let o = 0;
    for (const {positions: P, indices: I} of parts) for (const i of I) {
      const v = [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
      T.set(matrix ? point(matrix, v) : v, o); o += 3;
    }
    return buildBVH(by ? inset(T, by) : T);
  }

  const embeddedEncCache = new Map();
  function enclosureFromStepText(text, meta = {}) {
    const off = Array.isArray(meta.offset) ? meta.offset.map(v => +v || 0) : [0, 0, 0];
    const rz = Number.isFinite(+meta.rz) ? +meta.rz : 0;
    const key = text.length + "|" + globalThis.WaffleGeometry.textDigest(text) + "|" + off.join(",") + "|" + rz;
    const hit = embeddedEncCache.get(key);
    if (hit && hit.text === text) {
      embeddedEncCache.delete(key); embeddedEncCache.set(key, hit);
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
    const enc = {name: String(meta.name || "Enclosure"), tris: T, bbox: b, triangles: total, offset: off, rz, gap: meta.gap, stats: res.stats, notes: res.notes, bvh: buildBVH(T)};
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
  // The enclosure as an entry of what is not checked, or null: {id: null, ref: its name, reason}.
  const unreadEnclosure = ({enc, missing}) => missing || partlyRead(enc) ? {id: null, ref: missing || enc.name || "Enclosure", reason: missing ? NOT_LOADED : PARTLY} : null;
  const NOT_LOADED = "enclosure not loaded";
  const hasBends = doc => !!globalThis.WaffleFlexFold?.hasBends?.(doc);

  // ---------------------------------------------------------------- rules
  // The compiled Component Clearance rules, in priority order, as they apply in one fold state. Rule k names a body as its
  // first (m1) or second (m2) object when bit k & 31 of word k >> 5 of the body's mask is set. `rules` null: the check's own
  // values hold for every pair. An empty list holds no pair apart.
  function ruleset(rules, defs, folded, bends) {
    const words = rules ? (rules.length + 31) >> 5 : 0, live = new Int32Array(words);
    const now = (rules || []).filter((r, k) => (folded ? r.fold !== "flat" : r.fold !== "folded" || !bends) && (live[k >> 5] |= 1 << (k & 31), true));
    const mark = b => {
      if (!rules) return;
      const o = {id: b.id, item: b.item, kind: b.item?.kind, definition: defs?.get(b.item?.def), net: "", component: b.ref, layer: b.side, at: b.xy};
      b.m1 = new Int32Array(words); b.m2 = new Int32Array(words);
      rules.forEach((r, k) => { if (r.m1(o)) b.m1[k >> 5] |= 1 << (k & 31); if ((r.m2 || r.m1)(o)) b.m2[k >> 5] |= 1 << (k & 31); });
    };
    // The first rule that names both bodies: undefined when none does, null without rules.
    const pair = (a, b) => {
      if (!rules) return null;
      for (let w = 0; w < words; w++) {
        const m = (a.m1[w] & b.m2[w] | b.m1[w] & a.m2[w]) & live[w];
        if (m) return rules[w * 32 + 31 - Math.clz32(m & -m)];
      }
    };
    return {now: rules && now, mark, pair, named: b => !rules || live.some((l, w) => l & (b.m1[w] | b.m2[w])),
      // The first rule of this fold state that names the body and passes the test.
      first: (b, test) => rules?.find((r, k) => (b.m1[k >> 5] | b.m2[k >> 5]) & live[k >> 5] & 1 << (k & 31) && test(r)) || null,
      // The first of any fold state that names the body with both its scopes: one for U1 against all speaks for U1 alone.
      own: (b, test) => rules?.find((r, k) => b.m1[k >> 5] & b.m2[k >> 5] & 1 << (k & 31) && test(r)) || null};
  }

  // ---------------------------------------------------------------- one pair
  // How bodies a and b break a clearance of h across their common axis and v along it, or h in any direction when they have
  // none in common: {kind, actual, required, ..., points: where on a and on b}, or null.
  function judge(a, b, h, v, least, stats) {
    const hLeast = least(h, EPS) - EPS, vLeast = least(v, EPS) - EPS, fa = frameOf(a), fb = frameOf(b), parallel = fa.key === fb.key;
    const along = parallel ? Math.max(0, fa.h[0] - fb.h[1], fb.h[0] - fa.h[1]) : 0;
    const across = parallel ? Math.max(fa.box2[0] - fb.box2[2], fb.box2[0] - fa.box2[2], fa.box2[1] - fb.box2[3], fb.box2[1] - fa.box2[3]) : 0;
    if (parallel ? along > EPS && along >= vLeast || across > EPS && across >= h : boxBoxDistSq(a.box, b.box) > (h + EPS) ** 2) return null;
    // Between bodies on one axis the clearances are separate: they break it when both gaps are too small.
    const separate = (dh, dv, more) => {
      if (dv > EPS && dv >= vLeast || dh > EPS && dh >= hLeast) return null;
      const upright = dh <= EPS || dv > EPS && more.mesh && dh / h < dv / v;
      return {...more, kind: upright ? "vertical" : "horizontal", actual: upright ? dv : dh, required: upright ? v : h, horizontal: dh, vertical: dv};
    };
    if (a.hasStepMesh || b.hasStepMesh || a.holes?.length || b.holes?.length || !parallel && !(a.convex && b.convex)) {
      const A = bvhOf(a), B = bvhOf(b), geometry = a.hasStepMesh || b.hasStepMesh ? "step" : "prism", o = {collectHits: true, penetration: true};
      if (A?.count && B?.count) {
        stats.mesh++;
        const r = parallel ? bvhMeshDistanceAniso(A, B, fa, h, v, o) : bvhMeshDistance(A, B, h, o);
        if (!r) return null;
        const found = {geometry, mesh: true, points: [r.pA, r.pB], penetration: 0};
        if (r.hit || r.d <= EPS) return {...found, kind: "collision", actual: 0, required: h, horizontal: 0, vertical: 0, penetration: round4(r.penetration)};
        if (parallel) return separate(r.dh, r.dv, {...found, midway: true});
        return r.d >= hLeast ? null : {...found, kind: "3d", actual: r.d, required: h};
      }
    }
    if (parallel) {
      stats.exact++;
      if (across >= h) return null;
      const g = polyDist(fa.poly, fb.poly), points = [g.at, g.at];
      if (g.d <= EPS && along <= EPS) return {kind: "collision", actual: 0, required: h, horizontal: 0, vertical: 0, points};
      return separate(g.d, along, {points});
    }
    stats.hull++;
    const d = gjk(hull(a), hull(b));
    return d >= hLeast && d > EPS ? null : {kind: d <= EPS ? "collision" : "3d", actual: d, required: h, approximate: true};
  }

  // ---------------------------------------------------------------- the passes of a check
  // Each pass is an iterator, with a step for each pair it measures. run.due: the ids of the parts to judge, against all the
  // bodies that B has, and the board's when it is to be judged itself. Without it everything is.
  const isDue = ({due}, id) => !due || due.has(id);
  // Every two bodies near each other, by the first rule that names both, in that rule's mode.
  function* pairPass(run) {
    const {opts, B, R, least, stats, findings, unassessed} = run;
    const rules = R.now, H = r => r ? r.gap ?? 0.25 : opts.gap ?? 0, V = r => r ? r.vertical ?? 0.25 : opts.vertical ?? opts.gap ?? 0;
    if (rules && !rules.length) return;
    const across = rules ? Math.max(...rules.map(H)) : H(null), along = rules ? Math.max(...rules.map(V)) : V(null);
    const reach = (B.folded ? Math.max(across, along) : across) + EPS;
    const boxes = r => (r ? r.mode : opts.mode) === "boxes", list = B.list.filter(R.named);
    const stand = rules ? rules.some(boxes) : boxes(null), near = [];
    pairs(stand ? list.map(b => ({box: boxed(b).box, body: b})) : list, reach, B.folded, (x, y) => {
      const a = x.body || x, b = y.body || y;
      if (isDue(run, a.id) || isDue(run, b.id)) near.push([a, b]);
    }, B.folded ? reach : along + EPS);
    stats.pairs = near.length;
    const measure = (a, b) => {
      if (a.id === b.id) return;
      const r = R.pair(a, b);
      if (r === undefined) return;
      if ((r?.mode ?? opts.mode) === "authored") {
        // The body an imported Altium rule measures is the part's own. Without one there is only an estimate.
        if (!a.component || !b.component) return;
        const own = b => b.source === "extruded" || b.hasStepMesh;
        if (!(r?.skipMissingBody ?? opts.skipMissingBody)) for (const [c, other] of [[a, b], [b, a]]) if (!own(c) && !c.empty) unassessed(c, NO_BODY, other);
        if (!own(a) || !own(b)) return;
      }
      if ((r?.skipMissingBody ?? opts.skipMissingBody) && (a.source === "generated" || b.source === "generated")) return;
      const f = boxes(r) ? judge(boxed(a), boxed(b), H(r), V(r), least, stats) : judge(a, b, H(r), V(r), least, stats);
      if (!f) return;
      const {points: [p, q] = [], midway, mesh, ...found} = f, flat = !B.folded && frameOf(a).flat, middle = midway && [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
      const on = (at, body) => flat && at ? [at[0], -at[1]] : body.xy;
      findings.push({a, b, rule: r, penetration: 0, ...found, at: on(middle || p, a), otherAt: on(middle || q, b),
        at3d: mesh ? p : centre(a), otherAt3d: mesh ? q : centre(b), folded: B.folded, foldProgress: B.t});
    };
    // In the order of the list, so that of two bodies of a part that are as near the same one is told on every run.
    const nth = new Map(list.map((b, k) => [b, k]));
    near.sort(([a, b], [c, d]) => nth.get(a) - nth.get(c) || nth.get(b) - nth.get(d));
    for (const [a, b] of near) { measure(a, b); yield; }
  }
  // The folded board: against itself (flex-fold.js), told first, and the bodies against it.
  function* boardPass(run) {
    const {doc, defs, B, R, stats, findings} = run, board = r => r.board !== false, F = globalThis.WaffleFlexFold, own = R.now ? R.now.find(board) : null, bvh = run.board ??= boardBVH(B.model);
    const common = {actual: 0, required: 0, folded: true, foldProgress: B.t};
    if (bvh.count) for (const b of B.list) if (isDue(run, b.id)) {
      yield;
      const r = R.first(b, board);
      if (R.now && !r || boxBoxDistSq(b.box, bvh.box) > EPS * EPS) continue;
      const body = bvhOf(b, true);
      if (!body?.count) continue;
      const res = bvhMeshDistance(body, bvh, 0, {collectHits: true, penetration: true, containment: true});
      stats.board += res?.tests || 1;
      if (res && (res.hit || res.d <= EPS)) findings.push({...common, a: b, b: null, rule: r, kind: "board", penetration: round4(res.penetration),
        at: b.xy, otherAt: b.xy, at3d: res.pA, otherAt3d: res.pB, geometry: b.geometry});
    }
    if (isDue(run, doc.id) && (!R.now || own)) for (const {names, at, p} of F.through(F.plan(doc, defs), B.t).reverse()) {
      const [a, b] = names.map((ref, k) => ({id: null, ref, side: "Board", board: true, xy: at[k]}));
      findings.unshift({...common, a, b, rule: own, board: true, kind: "self", penetration: 0, at: at[0], otherAt: at[1], at3d: p, otherAt3d: p, geometry: "board"});
    }
  }
  // Every body and the board against the enclosure, at the enclosure's own gap. A Component Clearance rule that says something
  // of enclosures sets another gap for the bodies it names, or exempts them; one that names everything speaks for the board too.
  // run.ruled tells of both. Flat, a board rests in its enclosure: it is told only where it goes into it by more than CONTACT.
  // opts.enclosureBoard: true holds the flat board to the gap as well, false leaves the board out.
  // CONTACT covers what the chords of two curves that touch overlap by: 0.02 mm of a STEP file's (step-import.js) and CHORD.
  const CONTACT = 0.03, CHORD = 0.005;
  function* enclosurePass(run, enc) {
    const {doc, opts, B, R, least, stats, findings, ruled} = run, tree = enclosureBVH(enc), own = enclosureGapOf(opts.enclosureGap, doc, enc);
    if (!tree?.count) return;
    const test = (b, bvh, contact) => {
      const r = R.own(b, r => r.enclosure != null || r.enclosureGap != null);
      const told = gap => { ruled.set(b.id, {id: b.id, ref: b.ref, ...(b.board && {board: true}), gap}); };
      if (r?.enclosure === false) { told(null); return; }
      const gap = contact ? 0 : opts.enclosureGap == null && r?.enclosureGap != null ? Math.max(0, +r.enclosureGap || 0) : own;
      if (!contact && gap !== own) told(gap);
      if (boxBoxDistSq(b.box, tree.box) > (gap + EPS) ** 2) return;
      const mesh = bvh || bvhOf(b);
      const res = mesh?.count ? bvhMeshDistance(mesh, tree, gap, {collectHits: true, penetration: true}) : null;
      if (!res) return;
      stats.enclosure += res.tests || 0;
      const hit = contact ? res.hit : res.hit || res.d <= EPS;
      if (!hit && (contact || res.d >= least(gap, EPS) - EPS)) return;
      const at = b.board || !B.folded ? [res.pA[0], -res.pA[1]] : b.xy;
      findings.push({a: b, b: null, rule: r, enclosure: enc.name || "Enclosure", board: b.board, kind: hit ? "enclosure-collision" : "enclosure",
        actual: hit ? 0 : res.d, required: gap, penetration: hit ? round4(res.penetration) : 0,
        at, otherAt: at, at3d: res.pA, otherAt3d: res.pB, folded: B.folded, foldProgress: B.t, geometry: b.geometry});
    };
    for (const b of B.list) if (!b.bare && isDue(run, b.id)) { yield; test(b); }
    if (opts.enclosureBoard === false || !isDue(run, doc.id)) return;
    const contact = !B.folded && opts.enclosureBoard !== true, bvh = boardBVH(B.model, contact ? {inset: CONTACT, tolerance: CHORD} : {});
    const board = {id: null, ref: "Board", side: "Board", board: true, box: bvh.box, geometry: "board"};
    R.mark(board);
    if (bvh.count) test(board, bvh, contact);
  }

  // ---------------------------------------------------------------- check
  // One fold state. opts: {t, rules (compiled, with m1/m2; those of another fold state are left out here), project, variant,
  // least, enclosure (false: none), enclosureGap, enclosureBoard}; without rules {gap, vertical, mode, skipMissingBody} hold for
  // every pair, and board: false leaves the folded board out.
  // -> {findings, unassessed: [{id, ref, reason}], ruled: [{id, ref, board, gap}], stats, folded, t}
  // unassessed: the parts not checked in full, and the enclosure (id null) when it is not loaded or only partly read.
  // ruled: what a rule holds to another enclosure gap, or exempts (gap null).
  function check(doc, defs, opts = {}) {
    const t0 = now(), builds = meshBuilds, found = resolveEnclosure(doc, opts), {enc} = found, missed = new Map();
    // What stands in an enclosure may go through the board's holes.
    const B = bodies(doc, defs, {...opts, mode: undefined, holes: opts.holes ?? (enc ? true : undefined)}), R = rulesAt(doc, defs, opts, B);
    const run = judging(doc, defs, opts, B, R, (p, reason) => { if (!missed.has(p.id)) missed.set(p.id, {id: p.id, ref: p.ref, reason}); });
    const {stats, findings} = run, unread = unreadEnclosure(found);
    for (const b of [...B.list, ...B.gaps]) R.mark(b);
    for (const g of B.gaps) if (enc || R.named(g)) run.unassessed(g, g.reason);
    for (const _ of passes(run, enc)) ;
    letGo();
    stats.ms = Math.round((now() - t0) * 10) / 10;
    stats.meshBuilds = meshBuilds - builds;
    return {findings, unassessed: [...missed.values(), ...(unread ? [unread] : [])], ruled: [...run.ruled.values()], stats, folded: B.folded, t: B.t};
  }
  const rulesAt = (doc, defs, opts, B) => ruleset(opts.rules?.length || opts.gap == null ? opts.rules || null : null, defs, B.folded, hasBends(doc));
  const judging = (doc, defs, opts, B, R, unassessed) => ({doc, defs, opts, B, R, least: opts.least || (v => v), findings: [], ruled: new Map(), unassessed,
    stats: {bodies: B.list.length, pairs: 0, exact: 0, mesh: 0, hull: 0, board: 0, enclosure: 0, buildMs: B.ms}});
  function* passes(run, enc) {
    if (!run.opts.enclosureOnly) {
      yield* pairPass(run);
      if (run.B.folded && run.opts.board !== false) yield* boardPass(run);
    }
    if (enc) yield* enclosurePass(run, enc);
  }
  // The finding of each pair that is worst in this fold state. `seen` holds those of the states before: what folding makes no
  // closer is told once, as it is flat.
  function worst(findings, seen) {
    const best = new Map();
    for (const f of findings) {
      const ends = [f.a.board ? "board:" + f.a.ref : f.a.id, f.enclosure ? "enc:" + f.enclosure : !f.b ? "board" : f.b.board ? "board:" + f.b.ref : f.b.id];
      const key = ends.sort().join("|"), p = best.get(key);
      if (!p || f.actual < p.actual - EPS || f.actual <= p.actual + EPS && f.penetration > p.penetration + EPS) best.set(key, f);
    }
    return [...best].filter(([key, f]) => {
      const flat = seen.get(key), closer = flat === undefined || f.actual < flat - EPS;
      if (closer) seen.set(key, f.actual);
      return closer;
    }).map(([, f]) => f);
  }
  // A board is checked flat and, when it has bends, folded.
  const states = (doc, progress) => hasBends(doc) ? [0, progress > 0 ? Math.min(1, +progress) : 1] : [0];

  // What a check's `unassessed` says in the 3D view, "" when it is empty.
  function leftOut(unassessed) {
    const parts = unassessed.filter(u => u.id != null).length, enc = unassessed.find(u => u.id == null);
    return (parts ? " · " + parts + (parts === 1 ? " part" : " parts") + " not fully checked" : "") + (enc ? " · enclosure " + enc.ref + (enc.reason === NOT_LOADED ? " not loaded, not checked" : " only partly read") : "");
  }
  // The enclosure alone, as the DRC checks it, for the MCAD panel and mcad_status: {findings, incomplete (check's unassessed),
  // ruled, gap, folded, t, enclosure, stats}. o: {gap, t (one fold state only), board (enclosureBoard), project, variant, modelMesh}.
  function enclosureCheck(doc, defs, enc, o = {}) {
    const t0 = now(), {enc: target} = resolveEnclosure(doc, enc ? {enclosure: enc} : o), C = globalThis.WaffleRules?.compiled(doc, {defs, project: o.project}), seen = new Map(), incomplete = new Map(), ruled = new Map(), findings = [];
    const stats = {bodies: 0, tests: 0, triangles: target ? target.tris.length / 9 : 0, ms: 0}, gap = enclosureGapOf(o.gap, doc, target);
    let folded = false, t = 0;
    for (const at of o.t == null ? states(doc) : [o.t === "folded" ? 1 : +o.t || 0]) {
      const r = check(doc, defs, {t: at, rules: C?.byType.componentClearance || [], least: C?.least, enclosureOnly: true, enclosure: target ? {...target, gap} : enc || o.enclosure,
        enclosureBoard: o.board, project: o.project, variant: o.variant, modelMesh: o.modelMesh});
      stats.bodies = r.stats.bodies; stats.tests += r.stats.enclosure; folded = r.folded; t = r.t;
      for (const u of r.unassessed) incomplete.set(u.id, u);
      for (const x of r.ruled) ruled.set(x.id, x);
      for (const f of worst(r.findings, seen)) findings.push({
        id: f.a.id, ref: f.a.ref, side: f.a.side, board: !!f.board, distance: round4(f.actual), required: f.required, penetration: f.penetration,
        kind: f.kind === "enclosure-collision" ? "collision" : "clearance", enclosure: f.enclosure, at3d: f.at3d, otherAt3d: f.otherAt3d, xy: f.at,
        folded: f.folded, foldProgress: f.foldProgress, geometry: f.geometry
      });
    }
    findings.sort((a, b) => a.distance - b.distance || (a.ref < b.ref ? -1 : 1));
    stats.ms = Math.round((now() - t0) * 10) / 10;
    return {findings, incomplete: [...incomplete.values()], ruled: [...ruled.values()], gap, folded, t, enclosure: target?.name ?? null, stats};
  }

  // ---------------------------------------------------------------- component keep-outs and keep-ins
  // The areas a mechanical exchange bounds component bodies with (mcad.js: mcadKind, mcadZ: heights above the face, without an
  // upper one to any height). An area holds on the face of its layer, or on both.
  const bounding = i => (i.mcadKind === "component" || i.mcadKind === "keepin") && i.points?.length >= 3 && !!globalThis.WafflePCBDraw?.isKeepout(i);
  const hasAreas = doc => (doc?.items || []).some(bounding);
  // What no body on a face may enter: [{side, area, what, unsure, rings, z0, z1}], rings Y up, heights above the face. A keep-in
  // forbids what lies outside all of the face's keep-ins, and what rises above it where no higher one goes on.
  function forbidden(doc) {
    const D = globalThis.WafflePCBDraw, turn = P => signedArea2(P) < 0 ? P.slice().reverse() : P, out = [], TALL = 1000;
    const areas = doc.items.filter(bounding).map(item => {
      const z = item.mcadZ || [], [low, high] = [Number.isFinite(z[0]) ? Math.max(0, z[0]) : 0, Number.isFinite(z[1]) ? z[1] : TALL];
      return {item, layers: D.keepoutLayers(item), ring: turn(item.points.map(p => [p[0], -p[1]])), low, high};
    });
    const outside = (rings, less) => globalThis.WafflePolygonPour.boolean([rings, less], w => w[0] !== 0 && w[1] === 0, 1e7).map(({outline, holes}) => [outline, ...holes]);
    for (const side of ["Top", "Bottom"]) {
      const here = areas.filter(a => a.layers === "all" || a.layers.includes(side)), ins = here.filter(a => a.item.mcadKind === "keepin");
      const add = (a, what, rings, z0, z1 = TALL, unsure = null) => out.push({side, area: a.item, what, rings, z0, z1, unsure});
      for (const a of here) if (a.item.mcadKind === "component") {
        // 0 to a height bars every part (mcad.js). Waffle 0.8.9 and earlier also kept the height that an IDF file allows as
        // that, so without mcadVolume: true what rises above it is wrong either way, and what stays below it cannot be told.
        const limit = a.low === 0 && a.high < TALL && a.item.mcadVolume !== true;
        add(a, ["is in a component keep-out", ...(limit ? [" and rises above its ", a.high] : a.low ? [" that starts ", a.low, " above the board"] : a.high < TALL ? [" up to ", a.high, " above the board"] : [])], [a.ring], limit ? a.high : a.low, limit ? TALL : a.high);
        if (limit) add(a, "", [a.ring], 0, a.high, ["a component keep-out up to ", a.high, " that may allow lower parts"]);
      }
      if (!ins.length) continue;
      const all = ins.flatMap(a => a.ring).concat((doc.items || []).filter(i => i.kind === "part").map(i => [i.x, -i.y])), [xs, ys] = [0, 1].map(k => all.map(p => p[k]));
      const [x0, y0, x1, y1] = [min(xs) - TALL, min(ys) - TALL, max(xs) + TALL, max(ys) + TALL];
      for (const rings of outside([[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]], ins.map(a => a.ring))) add(ins[0], "is not wholly inside the component keep-in", rings, 0);
      for (const a of ins) if (a.high < TALL) {
        const higher = ins.filter(b => b.high > a.high).map(b => b.ring);
        for (const rings of higher.length ? outside([a.ring], higher) : [[a.ring]]) add(a, ["rises above the ", a.high, " of the component keep-in"], rings, a.high);
      }
    }
    return out;
  }
  const min = v => v.reduce((a, b) => Math.min(a, b), Infinity), max = v => v.reduce((a, b) => Math.max(a, b), -Infinity);
  // Every fitted part's body, on the flat board, against those areas. Returns the summary row, or null without areas.
  function areaDrc(doc, defs, {flag, skip, tallies, project}) {
    if (!hasAreas(doc)) return null;
    const row = {id: "component-area", type: "componentArea", name: "ComponentKeepout", label: "Component Keep-out"}, spaces = forbidden(doc), trees = new Map(), told = new Set(), unsure = new Map();
    const B = bodies(doc, defs, {project}), heights = globalThis.WafflePartBody.heights(project, doc, defs), estimated = new Map();
    const doubt = (b, reason) => { const key = Waffle.units.sentence(reason); if (!unsure.has(key)) unsure.set(key, {reason, parts: new Map()}); unsure.get(key).parts.set(b.id, b); };
    // An estimated height proves nothing: only a keep-out of any height speaks for such a body, and the others are left open.
    const guess = b => { if (!estimated.has(b.id)) estimated.set(b.id, b.source === "generated" && heights(b.item).height == null); return estimated.get(b.id); };
    const ringBox = ring => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of ring) { if (p[0] < x0) x0 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[0] > x1) x1 = p[0]; if (p[1] > y1) y1 = p[1]; }
      return [x0, y0, x1, y1];
    };
    const bySide = {Top: [], Bottom: []};
    spaces.forEach((s, idx) => { s.idx = idx; s.box2 = ringBox(s.rings[0]); bySide[s.side]?.push(s); });
    const spaceGrid = {
      Top: bySide.Top.length > 4 && globalThis.WaffleSpatial ? globalThis.WaffleSpatial.create(bySide.Top, s => s.box2) : null,
      Bottom: bySide.Bottom.length > 4 && globalThis.WaffleSpatial ? globalThis.WaffleSpatial.create(bySide.Bottom, s => s.box2) : null
    };
    const enters = (b, space, z0, z1) => {
      const up = b.side === "Bottom" ? -1 : 1, key = space.idx + "," + b.M[14] + "," + z0 + "," + z1;
      if (!trees.has(key)) {
        const M = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, b.M[14], 1];
        trees.set(key, prismBVH({pts: space.rings[0], holes: space.rings.slice(1), z0: up > 0 ? z0 : -z1, z1: up > 0 ? z1 : -z0, M}, false, CONTACT));
      }
      const tree = trees.get(key);
      return !!tree && boxBoxDistSq(b.box, tree.box) <= 0 && bvhMeshDistance(bvhOf(b), tree, 0)?.hit;
    };
    for (const g of B.gaps) if (bySide[g.side]?.length) doubt(g, g.reason);
    const pad = CONTACT * 4;
    for (const b of B.list) {
      if (b.empty) continue;
      const grid = spaceGrid[b.side], candidates = grid ? grid.query([b.box[0] - pad, b.box[1] - pad, b.box[3] + pad, b.box[4] + pad]) : (bySide[b.side] || []);
      for (const s of candidates) {
        if (told.has(b.id + "|" + s.area.id)) continue;
        const anyHeight = s.z0 === 0 && s.z1 >= 1000;
        if (guess(b) && !anyHeight) { if (enters(b, s, 0, 1000)) doubt(b, NO_BODY + " or height"); continue; }
        if (!enters(b, s, s.z0, s.z1)) continue;
        if (s.unsure) { doubt(b, s.unsure); continue; }
        told.add(b.id + "|" + s.area.id);
        flag(row, {id: b.id, otherId: s.area.id, title: [b.ref + " ", s.what], what: row.label, detail: ["The 3D body of " + b.ref + " ", s.what], at: b.xy, refs: [b.ref]});
      }
    }
    for (const {reason, parts} of unsure.values()) skip("Component keep-outs are not checked in full", [...parts.values()], reason);
    letGo();
    return {id: row.id, name: row.name, type: row.type, priority: 1, count: tallies.get(row.id)?.count || 0, description: "Component bodies keep to the component keep-outs and keep-ins"};
  }

  // ---------------------------------------------------------------- DRC (rules.js)
  const WHAT = {
    collision: "Bodies collide", horizontal: "Horizontal clearance", vertical: "Vertical clearance", "3d": "3D clearance",
    board: "Body collides with the folded board", self: "The folded board passes through itself",
    "enclosure-collision": "Body collides with enclosure", enclosure: "Enclosure clearance"
  };
  const BOARD = {"enclosure-collision": "Board collides with enclosure", enclosure: "Board enclosure clearance"};
  function violation(f, folded) {
    const rhs = f.enclosure || (f.b ? f.b.ref : "board"), state = folded ? " (folded)" : "", self = f.kind === "self" ? "self:" + f.a.ref + "|" + f.b.ref : "";
    const collision = ["collision", "board", "self", "enclosure-collision"].includes(f.kind);
    const measured = !collision ? [": ", f.actual, ", minimum ", f.required] : f.penetration > EPS ? [": penetration at least ", f.penetration] : "";
    const detail = [(f.board && BOARD[f.kind] || WHAT[f.kind]) + (f.kind === "board" || self ? "" : state), measured,
      f.geometry === "step" ? " (STEP)" : f.approximate ? " (convex hulls)" : "", f.kind === "horizontal" && f.vertical > EPS ? ["; vertical gap ", f.vertical] : ""];
    const subject = f.enclosure || f.board || !f.b || folded ? {
      ...(f.enclosure && {enclosure: f.enclosure}), ...(f.board ? {board: true} : !f.b ? {target: "board"} : null), ...(folded && {folded: true}),
      clearanceKey: [f.board && "board", f.enclosure ? "enc:" + f.enclosure : self || (!f.b ? "board" : ""), folded ? "folded" : "flat"].filter(Boolean).join("|")
    } : null;
    return {
      id: f.board ? null : f.a.id, otherId: f.board ? null : f.b?.id || null, title: f.a.ref + " ↔ " + rhs + state, what: f.board && BOARD[f.kind] || WHAT[f.kind], detail,
      actual: f.actual, required: f.required, limit: "min", ...(collision && {penetration: f.penetration}),
      at: f.at, otherAt: f.otherAt, at3d: f.at3d, otherAt3d: f.otherAt3d, folded, foldProgress: f.foldProgress,
      ...(f.enclosure && {enclosure: f.enclosure}), ...(f.board && {board: true}), ...(f.geometry && {geometry: f.geometry}), ...(subject && {subject}), refs: [f.a.ref, rhs]
    };
  }
  // What the Component Clearance rules and the enclosure say of a board, in every fold state, kept part by part, so that an
  // edit's parts can be judged again against the others: ledger() is one that nothing is known of yet.
  //   due      the parts still to be judged (the board's id: the board itself), all of them when `states` is null
  //   states   per fold state {bodies: part -> its bodies, gaps: part -> why it has not all of them, board: the folded board's tree}
  //   rows     {ends: the one or two parts it is about, t, rule: its id or null, found: the violation}
  //   without  part -> the parts near it that it could not be judged against, for want of a body of its own
  const ledger = () => ({due: new Set(), states: null, rows: [], without: new Map()});
  function strike(L, ids) {
    L.rows = L.rows.filter(r => !r.ends.some(id => ids.has(id)));
    for (const S of L.states) for (const id of ids) { S.bodies.delete(id); S.gaps.delete(id); }
    for (const id of ids) L.without.delete(id);
    for (const [id, others] of L.without) { for (const o of ids) others.delete(o); if (!others.size) L.without.delete(id); }
  }
  // Judges what is due, `size` parts at a time (default: all at once) and then twice as many, up to 8 times that, each pair of
  // parts once. Yields between pairs. What was finished stands when the caller leaves it there, and the rest stays due.
  // o: {rules, least, project, enc, enclosureGap, foldProgress, modelMesh, size, stats, include (the parts that are fitted, as
  // WaffleSTEP.model takes it), order (WaffleSpatial.boardOrder of this board)}
  function* settle(L, doc, defs, o) {
    const at = states(doc, o.foldProgress), order = o.order || globalThis.WaffleSpatial.boardOrder(doc), include = o.include || globalThis.WaffleVariants?.includer(projectOf(doc, defs, o.project), undefined, defs);
    if (L.states?.map(S => S.t).join() !== at.join()) Object.assign(L, ledger(), {states: at.map(t => ({t, bodies: new Map(), gaps: new Map(), board: null})),
      due: new Set([doc.id, ...doc.items.filter(i => i.kind === "part").map(i => i.id)])});
    const gone = new Set([...L.due].filter(id => id !== doc.id && !order.has(id)));
    if (gone.size) { strike(L, gone); for (const id of gone) L.due.delete(id); }
    const rank = id => id === doc.id ? -1 : order.ranks().get(id), inOrder = (a, b) => rank(a) - rank(b);
    for (let size = o.size || Infinity; L.due.size; size = Math.min(size * 2, (o.size || Infinity) * 8)) {
      yield;
      const due = new Set([...L.due].sort(inOrder).slice(0, size)), items = [...due].filter(id => id !== doc.id).map(id => order.get(id)), seen = new Map(), rows = [], without = [], made = [];
      for (const S of L.states) {
        const B = bodies(doc, defs, {t: S.t, project: o.project, modelMesh: o.modelMesh, items, own: due.has(doc.id), include, holes: due.has(doc.id) && !!(S.t || o.enc)}), fresh = B.list, gaps = B.gaps;
        yield;
        const R = rulesAt(doc, defs, o, B);
        for (const b of [...fresh, ...gaps]) R.mark(b);
        const others = [...S.bodies].filter(([id]) => !L.due.has(id)).flatMap(([, list]) => list);
        B.list = [...others, ...fresh].sort((a, b) => inOrder(a.id, b.id));
        const run = Object.assign(judging(doc, defs, o, B, R, (p, reason, other) => { without.push([p, other.id]); }), {due, board: due.has(doc.id) ? null : S.board});
        for (const _ of passes(run, o.enc)) yield;
        made.push({S, fresh, gaps: gaps.filter(g => o.enc || R.named(g)), board: run.board});
        for (const f of worst(run.findings, seen)) rows.push({ends: [f.a.id ?? doc.id, f.b ? f.b.id ?? doc.id : null], t: S.t, rule: f.rule?.id ?? null, found: violation(f, !!S.t)});
        const k = S.t ? "folded" : "flat", before = o.stats?.[k];
        if (o.stats) o.stats[k] = before ? Object.fromEntries(Object.entries(run.stats).map(([key, n]) => [key, key === "bodies" ? n : before[key] + n])) : run.stats;
      }
      strike(L, due);
      for (const {S, fresh, gaps, board} of made) {
        for (const b of fresh) (S.bodies.get(b.id) || S.bodies.set(b.id, []).get(b.id)).push(b);
        for (const g of gaps) S.gaps.set(g.id, g);
        S.board = board;
      }
      for (const [p, other] of without) (L.without.get(p.id) || L.without.set(p.id, new Set()).get(p.id)).add(other);
      L.rows.push(...rows);
      for (const id of due) L.due.delete(id);
      letGo();
    }
    // As one list whatever came first: by fold state, then as the board has the parts.
    const place = ({t, ends: [a, b], found}) => [t, rank(a), b == null ? -2 : rank(b), found.subject?.clearanceKey || ""];
    L.rows = L.rows.map(r => [place(r), r]).sort(([p], [q]) => p[0] - q[0] || p[1] - q[1] || p[2] - q[2] || (p[3] < q[3] ? -1 : 1)).map(([, r]) => r);
    L.missed = missedOf(L, doc, inOrder);
  }
  // The parts not checked in full: [{id, ref, reason}].
  function missedOf(L, doc, inOrder) {
    const missed = new Map();
    for (const {gaps} of L.states) for (const g of gaps.values()) missed.set(g.id, {id: g.id, ref: g.ref, reason: g.reason});
    for (const id of L.without.keys()) if (!missed.has(id)) missed.set(id, {id, ref: L.states[0].bodies.get(id)?.[0].ref, reason: NO_BODY});
    return [...missed.values()].sort((a, b) => inOrder(a.id, b.id));
  }
  // The Component Clearance rules and the enclosure, in every fold state. An enclosure is checked with or without a rule:
  // returns the summary row of its own check, or null without one. skip(text, parts, reason) tells of what is not checked.
  // kept: a ledger of this board that a caller has settled. What it has still due is not told here.
  function drc(doc, defs, {rules, least, flag, skip, tallies, notes, stats, project, enclosure, enclosureGap, foldProgress, kept: held = null}) {
    if (!rules.length && !hasEnclosure(doc, {enclosure})) return null;
    if (!globalThis.WaffleSTEP) { skip("Component clearance needs the 3D geometry module (step-export.js)"); return null; }
    const found = resolveEnclosure(doc, {enclosure}), {enc} = found, unread = unreadEnclosure(found), row = {id: "enclosure-clearance", type: "componentClearance", name: "EnclosureClearance", label: "Enclosure Clearance"};
    if (unread) skip(enc ? "The STEP file of enclosure \"" + unread.ref + "\" was only partly read, so clearance to its missing faces is not checked" :
      "Enclosure \"" + unread.ref + "\" is referenced but not loaded; reload it in the MCAD panel to check enclosure clearance");
    if (!rules.length && !enc) return null;
    const L = held || ledger(), byId = new Map(rules.map(r => [r.id, r]));
    if (!held) for (const _ of settle(L, doc, defs, {rules, least, project, enc, enclosureGap, foldProgress, stats: stats.collision3d = {}})) ;
    for (const s of Object.values(stats.collision3d || {})) stats.candidates += s.pairs + s.enclosure;
    for (const {rule, found: v} of L.rows) flag(byId.get(rule) || row, v);
    for (const reason of new Set(L.missed.map(u => u.reason)))
      skip("Component clearance is not checked in full", L.missed.filter(u => u.reason === reason), reason);
    if (!enc && !L.states.some(S => S.bodies.size)) notes.push("Component clearance: no component bodies to check.");
    return enc && {id: row.id, name: row.name, type: row.type, priority: 1, count: tallies.get(row.id)?.count || 0,
      description: Waffle.units.sentence(["3D enclosure clearance (" + enc.name + ", min ", enclosureGapOf(enclosureGap, doc, enc), (L.states.length > 1 ? ", flat and folded" : "") + ")"])};
  }

  return Object.freeze({
    bodies, check, leftOut, enclosureCheck, ledger, settle, letGo, drc, areaDrc, hasAreas, hasEnclosure, resolveEnclosure,
    buildBVH, bvhMeshDistance, pointInsideBVH, bvhOf, boardBVH, pairs, mul4, unreadEnclosure, CONTACT, CHORD
  });
})();
