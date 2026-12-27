"use strict";
// STEP round trip for ECAD-MCAD work (docs/mcad.md): an enclosure STEP as a reference body, 3D
// clearance between the components and the enclosure, a board outline and keep-outs derived from
// an enclosure face or section, and a board outline (with holes and cutouts) read back from a STEP
// that a mechanical engineer edited, as reviewable proposals (WaffleMCAD).
//
// STEP files are untrusted: WaffleSTEPImport's bounded reader and tessellator does the reading
// (its caps apply), and nothing referenced by the file is fetched. Coordinates are the STEP
// export's (step-export.js): mm, Y up (a Waffle point (x, y) is (x, -y)), the board bottom at
// z = 0 and its top at z = thickness. An enclosure can be offset and turned about Z to fit.
//
//   WaffleMCADStep.enclosure(text, {name, offset:[x,y,z], rz})  -> enclosure {name, digest, tris, bbox, levels, triangles, notes}
//   WaffleMCADStep.place(enc, {offset, rz})                       -> the same enclosure placed again
//   WaffleMCADStep.clearance(project, doc, enc, {gap})            -> {findings:[{id, ref, distance, kind, at3d}], stats}
//   WaffleMCADStep.levels(enc)                                    -> horizontal face levels [{z, up, area}]
//   WaffleMCADStep.faceLoops(enc, z, {up}) / section(enc, z)      -> closed loops (Y up)
//   WaffleMCADStep.derive(project, doc, enc, {mode, z, up, inset}) -> design (board outline, keep-outs) for WaffleMCAD
//   WaffleMCADStep.boardFromStep(text)                             -> design (board outline, cutouts, holes) for WaffleMCAD
//   WaffleMCADStep.sceneParts(doc)                                 -> 3D view parts for the placed enclosure (view3d.js)
globalThis.WaffleMCADStep = (() => {
  const G = globalThis, D2R = Math.PI / 180, Q = 1e3;
  const now = () => G.performance?.now ? performance.now() : Date.now();
  const SI = () => G.WaffleSTEPImport || (() => { throw Error("Reading STEP needs the STEP reader (step-import.js)."); })();
  function digest(text) {
    let a = 0x811c9dc5, b = 0x01000193 ^ text.length;
    for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b ^ c, 2246822519) + (b >>> 13); }
    return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
  }

  // ---------------------------------------------------------------- enclosure
  function trianglesOf(res) {
    let n = 0;
    for (const p of res.parts) n += p.indices.length / 3;
    const T = new Float64Array(n * 9);
    let k = 0;
    for (const p of res.parts) {
      const P = p.positions, I = p.indices;
      for (let i = 0; i < I.length; i++) { const v = I[i] * 3; T[k++] = P[v]; T[k++] = P[v + 1]; T[k++] = P[v + 2]; }
    }
    return T;
  }
  function enclosure(text, o = {}) {
    const t0 = now(), res = typeof text === "string" ? SI().tessellate(text) : text;
    if (res.error || !res.parts?.length) throw Error("The enclosure STEP could not be read" + (res.error || res.notes?.[0] ? ": " + (res.error || res.notes[0]) : "."));
    const enc = {name: String(o.name || "Enclosure"), digest: typeof text === "string" ? digest(text) : o.digest || "", bytes: typeof text === "string" ? text.length : 0,
      raw: trianglesOf(res), parts: res.parts, stats: res.stats, notes: res.notes || [], ms: 0};
    place(enc, o);
    enc.ms = Math.round(now() - t0);
    return enc;
  }
  // Rotate about Z (degrees) then translate; rebuilds the triangle list and its bounds.
  function place(enc, o = {}) {
    const off = Array.isArray(o.offset) ? o.offset.map(v => +v || 0) : enc.offset || [0, 0, 0], rz = Number.isFinite(+o.rz) ? +o.rz : enc.rz || 0;
    const c = Math.cos(rz * D2R), s = Math.sin(rz * D2R), R = enc.raw, T = new Float64Array(R.length), b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = 0; i < R.length; i += 3) {
      const x = R[i] * c - R[i + 1] * s + off[0], y = R[i] * s + R[i + 1] * c + off[1], z = R[i + 2] + off[2];
      T[i] = x; T[i + 1] = y; T[i + 2] = z;
      if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (z < b[2]) b[2] = z; if (x > b[3]) b[3] = x; if (y > b[4]) b[4] = y; if (z > b[5]) b[5] = z;
    }
    Object.assign(enc, {offset: off, rz, tris: T, bbox: b, triangles: T.length / 9, bvh: null, matrix: [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, off[0], off[1], off[2], 1]});
    return enc;
  }

  // ---------------------------------------------------------------- clearance
  // Real STEP component meshes (or triangulated prisms when a component has no STEP model) and,
  // when folded (o.t > 0) or o.board === true, the folded board mesh against the enclosure's BVH.
  function clearance(project, doc, enc, o = {}) {
    const C = G.WaffleCollision3D || (() => { throw Error("Enclosure clearance needs the 3D collision module (collision-3d.js)."); })();
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    return C.enclosureCheck(doc, defs, enc, {
      project, gap: o.gap, t: o.t, board: o.board, mode: o.mode, variant: o.variant, modelMesh: o.modelMesh
    });
  }
  // Closed-solid containment test delegated to WaffleCollision3D's watertight 3-axis BVH test.
  function insideMesh(enc, p) {
    const C = G.WaffleCollision3D || (() => { throw Error("Enclosure containment test needs the 3D collision module (collision-3d.js)."); })();
    if (!enc?.tris?.length) return false;
    const bvh = enc.bvh && enc.bvh.tris === enc.tris ? enc.bvh : (enc.bvh = C.buildBVH(enc.tris));
    return C.pointInsideBVH(bvh, p);
  }

  // ---------------------------------------------------------------- faces and sections
  const key2 = (x, y) => Math.round(x * Q) + "," + Math.round(y * Q);
  // Chain directed segments [[ax, ay, bx, by], ...] into closed loops (Y up).
  // Ends meet in one cell of 1 / Q; failing that, within the board shape's own chaining tolerance: the faces
  // either side of a joint can cut it apart by more, and an outline whose edges meet within that tolerance
  // has walls that do too.
  function chain(segs) {
    const from = new Map(), tol = G.WaffleGeometry.tolerance.curveChain, reach = Math.ceil(tol * Q);
    for (const s of segs) { const k = key2(s[0], s[1]); const l = from.get(k); if (l) l.push(s); else from.set(k, [s]); }
    const used = new Set(), loops = [], meet = (x, y, a, b) => Math.hypot(x - a, y - b) <= tol;
    // The unused segment starting at (x, y): in its own cell, else the nearest one within the tolerance.
    const after = (x, y) => {
      const i = Math.round(x * Q), j = Math.round(y * Q), own = (from.get(i + "," + j) || []).find(n => !used.has(n));
      if (own) return own;
      let best = null, d = tol;
      for (let di = -reach; di <= reach; di++) for (let dj = -reach; dj <= reach; dj++)
        for (const n of from.get((i + di) + "," + (j + dj)) || []) { const e = Math.hypot(x - n[0], y - n[1]); if (!used.has(n) && e <= d) { best = n; d = e; } }
      return best;
    };
    for (const s of segs) {
      if (used.has(s)) continue;
      const loop = [[s[0], s[1]]];
      let cur = s, guard = 0;
      used.add(s);
      while (guard++ < segs.length + 2) {
        if (key2(cur[2], cur[3]) === key2(loop[0][0], loop[0][1])) break;
        const next = after(cur[2], cur[3]);
        if (!next && loop.length >= 3 && meet(cur[2], cur[3], loop[0][0], loop[0][1])) break;
        loop.push([cur[2], cur[3]]);
        if (!next) { loop.length = 0; break; }
        used.add(next); cur = next;
      }
      if (loop.length >= 3) loops.push(simplify(loop));
    }
    return loops.filter(l => l.length >= 3);
  }
  // Drop collinear vertices (tessellation splits straight edges).
  function simplify(P) {
    const out = [];
    for (let i = 0; i < P.length; i++) {
      const a = P[(i + P.length - 1) % P.length], b = P[i], c = P[(i + 1) % P.length];
      const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      if (Math.abs(cr) > 1e-6 * Math.max(1, Math.hypot(c[0] - a[0], c[1] - a[1]))) out.push([Math.round(b[0] * 1e4) / 1e4, Math.round(b[1] * 1e4) / 1e4]);
    }
    return out;
  }
  const area = P => { let a = 0; for (let i = 0; i < P.length; i++) { const p = P[i], q = P[(i + 1) % P.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };
  function inside(P, x, y) { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const a = P[i], b = P[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; }
  function normalOf(T, t) {
    const ux = T[t + 3] - T[t], uy = T[t + 4] - T[t + 1], uz = T[t + 5] - T[t + 2], vx = T[t + 6] - T[t], vy = T[t + 7] - T[t + 1], vz = T[t + 8] - T[t + 2];
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx], l = Math.hypot(n[0], n[1], n[2]);
    return l > 1e-12 ? [n[0] / l, n[1] / l, n[2] / l, l / 2] : null;
  }
  // Horizontal face levels: z, facing up or down, and their total area (largest first).
  function levels(enc) {
    const T = enc.tris, by = new Map();
    for (let t = 0; t < T.length; t += 9) {
      const n = normalOf(T, t);
      if (!n || Math.abs(n[2]) < 0.9999) continue;
      const z = Math.round((T[t + 2] + T[t + 5] + T[t + 8]) / 3 * 1e3) / 1e3, up = n[2] > 0, k = z + (up ? "u" : "d");
      const e = by.get(k);
      if (e) e.area += n[3]; else by.set(k, {z, up, area: n[3]});
    }
    return [...by.values()].map(l => ({...l, area: Math.round(l.area * 100) / 100})).sort((a, b) => b.area - a.area);
  }
  function faceLoops(enc, z, o = {}) {
    const T = enc.tris, segs = [], count = new Map(), up = o.up !== false;
    const ek = (ax, ay, bx, by) => { const a = key2(ax, ay), b = key2(bx, by); return a < b ? a + "|" + b : b + "|" + a; };
    const tri = [];
    for (let t = 0; t < T.length; t += 9) {
      const n = normalOf(T, t);
      if (!n || Math.abs(n[2]) < 0.9999 || (n[2] > 0) !== up) continue;
      if (Math.abs(T[t + 2] - z) > 2e-3 || Math.abs(T[t + 5] - z) > 2e-3 || Math.abs(T[t + 8] - z) > 2e-3) continue;
      tri.push(t);
      for (let e = 0; e < 3; e++) { const a = t + e * 3, b = t + ((e + 1) % 3) * 3, k = ek(T[a], T[a + 1], T[b], T[b + 1]); count.set(k, (count.get(k) || 0) + 1); }
    }
    for (const t of tri) for (let e = 0; e < 3; e++) {
      const a = t + e * 3, b = t + ((e + 1) % 3) * 3;
      if (count.get(ek(T[a], T[a + 1], T[b], T[b + 1])) === 1) segs.push(up ? [T[a], T[a + 1], T[b], T[b + 1]] : [T[b], T[b + 1], T[a], T[a + 1]]);
    }
    return chain(segs);
  }
  function section(enc, z) {
    const T = enc.tris, segs = [], zz = z + 1.37e-7;
    for (let t = 0; t < T.length; t += 9) {
      const pts = [];
      for (let e = 0; e < 3; e++) {
        const a = t + e * 3, b = t + ((e + 1) % 3) * 3, da = T[a + 2] - zz, db = T[b + 2] - zz;
        if ((da < 0) !== (db < 0)) { const k = da / (da - db); pts.push([T[a] + k * (T[b] - T[a]), T[a + 1] + k * (T[b + 1] - T[a + 1])]); }
      }
      if (pts.length !== 2) continue;
      const n = normalOf(T, t);
      if (!n) continue;
      // Orient so solid material is on the left (the outward normal points right of the segment).
      const dx = pts[1][0] - pts[0][0], dy = pts[1][1] - pts[0][1];
      if (dy * n[0] - dx * n[1] > 0) segs.push([pts[0][0], pts[0][1], pts[1][0], pts[1][1]]);
      else segs.push([pts[1][0], pts[1][1], pts[0][0], pts[0][1]]);
    }
    return chain(segs);
  }
  // Simple polygon offset (miter, clamped): positive grows a counter-clockwise loop.
  function offsetPoly(P, d) {
    if (!d) return P;
    const s = area(P) > 0 ? 1 : -1, n = P.length, out = [];
    for (let i = 0; i < n; i++) {
      const a = P[(i + n - 1) % n], b = P[i], c = P[(i + 1) % n];
      const n1 = norm2([b[1] - a[1], a[0] - b[0]]), n2 = norm2([c[1] - b[1], b[0] - c[0]]), m = norm2([n1[0] + n2[0], n1[1] + n2[1]]);
      const k = Math.min(4, 1 / Math.max(0.25, m[0] * n1[0] + m[1] * n1[1]));
      out.push([b[0] + m[0] * d * s * k, b[1] + m[1] * d * s * k]);
    }
    return out;
  }
  const norm2 = v => { const l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };
  const down = P => P.map(p => [Math.round(p[0] * 1e4) / 1e4, Math.round(-p[1] * 1e4) / 1e4 || 0]);

  // A design from an enclosure: mode "section" (a cut at z: the loop round the board is the outline,
  // islands inside it are keep-outs) or "face" (the horizontal faces at z: downward faces above the
  // board become keep-outs whose height is their distance above the board top; with outline, the
  // face's boundary round the board becomes the outline). inset: the outline is pulled in by this.
  function derive(project, doc, enc, o = {}) {
    const MC = G.WaffleMCAD, snap = MC.snapshot(project, doc), t = snap.board.thickness;
    const P = snap.board.outline.map(p => [p[0], -p[1]]), c = P.reduce((s, p) => [s[0] + p[0] / P.length, s[1] + p[1] / P.length], [0, 0]);
    const z = Number.isFinite(+o.z) ? +o.z : t + 0.5;
    const loops = o.mode === "face" ? faceLoops(enc, z, {up: o.up}) : section(enc, z);
    const design = {source: "enclosure", kind: "baseline", full: false, parts: [], holes: [], keepouts: [], removed: [], responses: [], notes: [], board: null,
      header: {system: "STEP", creator: enc.name, transaction: (o.mode === "face" ? "Face" : "Section") + " at z = " + z}};
    if (!loops.length) { design.notes.push("Nothing of the enclosure lies at z = " + z + " mm."); return design; }
    // The boundary: the smallest loop that contains the board's centre (an inner wall).
    const around = loops.filter(l => inside(l, c[0], c[1])).sort((a, b) => Math.abs(area(a)) - Math.abs(area(b)));
    const wall = around[0];
    if (o.outline !== false && wall && o.mode !== "face") {
      let w = wall;
      if (area(w) < 0) w = w.slice().reverse();
      design.board = {ident: null, outline: down(offsetPoly(w, -(+o.inset || 0))), cutouts: null};
    } else if (o.outline && wall && o.mode === "face") {
      let w = wall; if (area(w) < 0) w = w.slice().reverse();
      design.board = {ident: null, outline: down(offsetPoly(w, -(+o.inset || 0))), cutouts: null};
    }
    for (const l of loops) {
      if (l === wall) continue;
      if (Math.abs(area(l)) < 0.01) continue;
      const q = l[0];
      if (wall && !inside(wall, q[0], q[1])) continue;
      if (o.mode === "face") {
        const h = Math.round((z - t) * 1e4) / 1e4;
        if (h < 0) continue;
        // Under a face there is room up to it; a face that looks up is the top of what stands on the board.
        design.keepouts.push({ident: null, kind: "component", points: down(l), ...(o.up === false ? {z0: h, z1: null} : {z0: 0, z1: h})});
      } else design.keepouts.push({ident: null, kind: "component", points: down(l), z0: 0, z1: null});
    }
    if (o.mode === "face" && wall && !o.outline) {
      const h = Math.round((z - t) * 1e4) / 1e4;
      if (h >= 0 && !(design.keepouts.length)) design.keepouts.push({ident: null, kind: "keepin", points: down(wall), z0: 0, z1: h});
    }
    return design;
  }

  // ---------------------------------------------------------------- board outline from a STEP
  const STACK = 64; // slabs of one board read each way from the first
  const DEPTH = 2e-3; // level faces closer than this are one
  // The board is a slab: an upward-facing horizontal level over a downward one of about the same area
  // (through holes and cutouts leave both faces alike). Of the three largest slabs, the one with the most holes and
  // cutouts is the board (a display module overhanging the board is a slab without holes); with no slab, the largest
  // upward level. Slabs of one outline, face to face, are one board (Waffle wrote one for each depth of hole until 0.9).
  // Round openings up to 6.5 mm are holes, the others cutouts. One that is not open all the way is `partial` (a hole) or one
  // of board.pockets, and board.edges are the outlines at depths where a hole of that kind notches the edge: they show which
  // blind and buried holes the file has (WaffleMCAD).
  function boardFromStep(text, o = {}) {
    const res = typeof text === "string" ? SI().tessellate(text) : text;
    if (res.error || !res.parts?.length) throw Error("The STEP file could not be read" + (res.error ? ": " + res.error : "."));
    const enc = {name: "board", raw: trianglesOf(res)};
    place(enc, {});
    const all = levels(enc), lv = all.filter(l => l.up);
    if (!lv.length) throw Error("The STEP has no horizontal faces: it does not look like a board.");
    const below = t => all.filter(l => !l.up && l.z < t.z - 1e-3), twin = t => below(t).filter(l => Math.abs(l.area - t.area) <= 0.05 * t.area).sort((a, b) => b.z - a.z)[0];
    const cut = (top, bottom = (twin(top) || below(top)[0])?.z) => ({top, ...slabAt(enc, all, bottom ?? top.z - 1.6, top.z, bottom != null)});
    const slabs = o.z != null ? [lv.find(l => Math.abs(l.z - o.z) < 1e-3) || lv[0]] : lv.filter(twin).slice(0, 3);
    let board = (slabs.length ? slabs : [lv[0]]).map(top => cut(top)).reduce((a, b) => b.voids.length > a.voids.length ? b : a), {top, bottom} = board;
    const box = boxOf(board.loops[0] || []), alike = l => l && boxOf(l).every((v, k) => Math.abs(v - box[k]) <= 0.01), add = next => { const more = next && cut(next); return more && alike(more.loops[0]) ? more : null; };
    for (let n = 0, more; o.z == null && n < STACK && (more = add(lv.find(l => Math.abs(l.z - bottom) < 1e-3 && twin(l)))); n++) bottom = more.bottom;
    for (let n = 0, more; o.z == null && n < STACK && (more = add(lv.find(l => l.z > top.z + 1e-3 && Math.abs((twin(l)?.z ?? Infinity) - top.z) < 1e-3))); n++) top = more.top;
    if (top !== board.top || bottom !== board.bottom) board = cut(top, bottom);
    const outer = board.loops[0], design = {source: "step", kind: "baseline", full: true, ours: !!res.ours, scope: {holes: true, keepouts: false}, compare: {pinHoles: true, vias: true, tolerance: 0.03, precision: 0.001, ignorePlating: true}, parts: [], holes: [], keepouts: [], removed: [], responses: [], notes: [],
      header: {system: "STEP", creator: "", transaction: "Board top at z = " + top.z}, board: null};
    if (!outer) throw Error("The board top face has no closed outline.");
    const cutouts = [], pockets = [];
    for (const [list, partial] of [[board.voids, false], [board.partial, true]]) for (const l of list) {
      const fit = circleFit(l);
      if (fit && fit.d <= (o.maxHole ?? 6.5)) design.holes.push({ident: null, x: Math.round(fit.c[0] * 1e4) / 1e4, y: Math.round(-fit.c[1] * 1e4) / 1e4, d: Math.round(fit.d * 1e3) / 1e3, plated: false, ...(partial && {partial})});
      else (partial ? pockets : cutouts).push(down(l));
    }
    const wound = l => down(area(l) < 0 ? l.slice().reverse() : l);
    design.board = {ident: null, outline: wound(outer), cutouts, thickness: Math.round((top.z - bottom) * 1e4) / 1e4, ...(pockets.length && {pockets}), ...(board.edges.length && {edges: board.edges.map(wound)})};
    return design;
  }
  // A slab from its sections: one in each range of depths between two level faces in it, since a blind or buried hole is open in
  // some of them only. Only the walls within the slab count (closed): a pin through a hole is not a hole.
  // Returns {bottom, loops: the section of the thickest range, the largest loop first, voids: the openings that all ranges have,
  // or a wider one round them, partial: the others, edges: the outlines that take up another area than the first}.
  function slabAt(enc, all, bottom, top, closed) {
    const T = enc.tris, tris = [], depths = [bottom], near = (a, b) => a.every((v, k) => Math.abs(v - b[k]) <= 0.01), grown = b => [b[0] - 0.01, b[1] - 0.01, b[2] + 0.01, b[3] + 0.01];
    if (closed) for (let t = 0; t < T.length; t += 9) if (Math.min(T[t + 2], T[t + 5], T[t + 8]) >= bottom - 1e-3 && Math.max(T[t + 2], T[t + 5], T[t + 8]) <= top + 1e-3) for (let k = 0; k < 9; k++) tris.push(T[t + k]);
    if (closed) for (const z of all.map(l => l.z).sort((a, b) => a - b)) if (z > depths.at(-1) + DEPTH && z < top - DEPTH) depths.push(z);
    const cuts = depths.map((z, i) => ({z, end: depths[i + 1] ?? top})).sort((a, b) => b.end - b.z - (a.end - a.z)).map(({z, end}) => section(closed ? {tris} : enc, (z + end) / 2).sort((a, b) => Math.abs(area(b)) - Math.abs(area(a))));
    const [loops] = cuts, size = Math.abs(area(loops[0] || [])), index = list => G.WaffleSpatial.create(list, l => l.box, 1);
    // A section without the board's outline says nothing of its holes.
    const ranges = cuts.filter(c => c.length && Math.abs(Math.abs(area(c[0])) - size) <= 0.05 * size).map(c => {
      const open = c.filter(l => area(l) * area(c[0]) < 0).map(loop => ({loop, box: boxOf(loop)}));
      return {outer: c[0], voids: voids(c).map(loop => ({loop, box: boxOf(loop)})), open: index(open)};
    });
    const middle = b => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], round = (o, l) => near(o.box, l.box) || grown(o.box).every((v, k) => k < 2 ? v <= l.box[k] : v >= l.box[k]) && inside(o.loop, ...middle(l.box));
    const found = index([]), through = [], partial = [], edges = [];
    for (const {voids} of ranges) for (const l of voids) if (!found.query(l.box).some(o => near(o.box, l.box))) {
      found.insert(l);
      (ranges.every(r => r.open.query(l.box).some(o => round(o, l))) ? through : partial).push(l.loop);
    }
    for (const {outer} of ranges) if (![loops[0], ...edges].some(l => Math.abs(Math.abs(area(l)) - Math.abs(area(outer))) <= 1e-6)) edges.push(outer);
    return {bottom, loops, voids: through, partial, edges};
  }
  // The board's holes and cutouts in a section sorted largest first: loops directly inside the outline (the
  // nearest loop around them) that run against it. A section keeps material on the left, so a loop running with
  // the outline is material (a pin through a hole), and a loop inside one is that part's own (a can's inner wall).
  const boxOf = l => l.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
  function voids(loops) {
    if (!loops.length) return [];
    const sign = Math.sign(area(loops[0])), rank = new Map(loops.map((l, i) => [l, i])), index = G.WaffleSpatial.create(loops, boxOf);
    return loops.filter((l, i) => {
      if (!i || Math.sign(area(l)) === sign) return false;
      const [x, y] = l[0];
      return index.query([x, y, x, y]).filter(o => rank.get(o) < i && inside(o, x, y)).at(-1) === loops[0];
    });
  }
  function circleFit(P) {
    if (P.length < 6) return null;
    const c = P.reduce((s, p) => [s[0] + p[0] / P.length, s[1] + p[1] / P.length], [0, 0]);
    const r = P.map(p => Math.hypot(p[0] - c[0], p[1] - c[1])), m = r.reduce((s, v) => s + v, 0) / r.length;
    return r.every(v => Math.abs(v - m) <= Math.max(0.02, m * 0.02)) ? {c, d: 2 * m} : null;
  }

  // ---------------------------------------------------------------- 3D view
  // A saved enclosure can survive document replacement within its owning project.
  // A standalone attachment without saved metadata belongs only to that document.
  const loaded = new WeakMap();
  const owner = doc => G.WaffleSignals?.projectOf(doc) || doc;
  function attach(doc, enc) {
    const key = owner(doc);
    loaded.get(key)?.delete(doc.id);
    loaded.delete(doc);
    if (!enc) return;
    const saved = !!G.WaffleMCAD.peek(doc)?.enclosure;
    const scope = saved ? key : doc;
    if (!loaded.has(scope)) loaded.set(scope, new Map());
    loaded.get(scope).set(doc.id, {enc, saved});
  }
  function current(doc) {
    if (!doc) return null;
    const entry = loaded.get(doc)?.get(doc.id) || loaded.get(owner(doc))?.get(doc.id);
    if (!entry) return null;
    const {enc, saved} = entry;
    const e = G.WaffleMCAD.peek(doc)?.enclosure;
    if (!e) return saved ? null : enc;
    if (e.digest && e.digest !== enc.digest) return null;
    const offset = Array.isArray(e.offset) ? e.offset.map(v => +v || 0) : [0, 0, 0];
    const rz = Number.isFinite(+e.rz) ? +e.rz : 0;
    if (rz !== enc.rz || enc.offset.some((v, i) => v !== offset[i])) place(enc, {offset, rz});
    return enc;
  }
  // What a check in a worker needs of the loaded enclosure; one kept with the board as STEP text needs nothing.
  function sendable(doc) {
    const enc = doc.mcad?.enclosure?.text ? null : current(doc);
    return enc?.tris?.length ? {name:enc.name, digest:enc.digest || "", offset:enc.offset || [0, 0, 0], rz:enc.rz || 0, tris:enc.tris, bbox:enc.bbox, gap:doc.mcad?.enclosure?.gap} : null;
  }
  function sceneParts(doc) {
    const enc = current(doc);
    if (!enc || enc.hidden) return [];
    const M = new Float32Array(enc.matrix);
    return enc.parts.map((g, i) => ({kind: "enclosure", name: enc.name + " " + (i + 1), color: [0.62, 0.66, 0.72], matrix: M, positions: g.positions, normals: g.normals, indices: g.indices}));
  }
  return Object.freeze({digest, enclosure, place, clearance, insideMesh, levels, faceLoops, section, derive, boardFromStep, sceneParts, attach, current, sendable, offsetPoly});
})();
