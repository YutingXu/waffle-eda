"use strict";
if (!globalThis.WafflePartBody && typeof require === "function") require("./part-body.js");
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
//   WaffleMCADStep.clearance(project, doc, enc, {gap})            -> {findings:[{id, ref, distance, kind, at3d}], incomplete:[{id, ref, reason}], ruled:[{id, ref, gap}], stats}
//   WaffleMCADStep.levels(enc)                                    -> horizontal face levels [{z, up, area}]
//   WaffleMCADStep.faceLoops(enc, z, {up}) / section(enc, z)      -> closed loops (Y up)
//   WaffleMCADStep.derive(project, doc, enc, {mode, z, up, inset}) -> design (board outline, keep-outs) for WaffleMCAD
//   WaffleMCADStep.boardFromStep(text)                             -> design (board outline, cutouts, holes) for WaffleMCAD
//   WaffleMCADStep.sceneParts(doc)                                 -> 3D view parts for the placed enclosure (view3d.js)
globalThis.WaffleMCADStep = (() => {
  const G = globalThis, D2R = Math.PI / 180, Q = 1e3;
  const now = () => G.performance?.now ? performance.now() : Date.now();
  const SI = () => G.WaffleSTEPImport || (() => { throw Error("Reading STEP needs the STEP reader."); })();
  function digest(text) {
    let a = 0x811c9dc5, b = 0x01000193 ^ text.length;
    for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b ^ c, 2246822519) + (b >>> 13); }
    return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
  }

  // ---------------------------------------------------------------- enclosure
  function trianglesOf(parts) {
    let n = 0;
    for (const p of parts) n += p.indices.length / 3;
    const T = new Float64Array(n * 9);
    let k = 0;
    for (const p of parts) {
      const P = p.positions, I = p.indices;
      for (let i = 0; i < I.length; i++) { const v = I[i] * 3; T[k++] = P[v]; T[k++] = P[v + 1]; T[k++] = P[v + 2]; }
    }
    return T;
  }
  function enclosure(text, o = {}) {
    const t0 = now(), res = typeof text === "string" ? SI().tessellate(text) : text;
    if (res.error || !res.parts?.length) throw Error("The enclosure STEP could not be read" + (res.error || res.notes?.[0] ? ": " + (res.error || res.notes[0]) : "."));
    const enc = {name: String(o.name || "Enclosure"), digest: typeof text === "string" ? digest(text) : o.digest || "", bytes: typeof text === "string" ? text.length : 0,
      ...(typeof text === "string" && {text}),
      raw: trianglesOf(res.parts), parts: res.parts, stats: res.stats, notes: res.notes || [], ms: 0};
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

  // Where to place an enclosure at first. One drawn round a board that another tool wrote from the board's own origin
  // (WaffleMCAD's atOrigin) goes there, when more of the board then lies in it.
  function originOffset(project, doc, enc) {
    const o = doc.origin;
    if (!Array.isArray(o) || !o.every(Number.isFinite)) return [0, 0, 0];
    const [x0, y0, x1, y1] = boxOf(G.WaffleMCAD.snapshot(project, doc).board.outline.map(p => [p[0], -p[1]])), b = enc.bbox;
    const over = (x, y) => Math.max(0, Math.min(x1, b[3] + x) - Math.max(x0, b[0] + x)) * Math.max(0, Math.min(y1, b[4] + y) - Math.max(y0, b[1] + y));
    return over(o[0], -o[1]) > over(0, 0) ? [o[0], -o[1], 0] : [0, 0, 0];
  }

  // ---------------------------------------------------------------- clearance
  // Every component body and the board against the enclosure, as the DRC checks them: flat, and folded when the board
  // bends (o.t: one fold state only). -> {findings, incomplete: [{id, ref, reason}], ruled (held to
  // another gap by a rule, or exempt: gap null), gap, stats, ...}
  function clearance(project, doc, enc, o = {}) {
    const C = G.WaffleCollision3D || (() => { throw Error("Enclosure clearance needs the 3D collision module."); })();
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    return C.enclosureCheck(doc, defs, enc, {
      project, gap: o.gap, t: o.t, board: o.board, mode: o.mode, variant: o.variant, modelMesh: o.modelMesh
    });
  }
  // Closed-solid containment test delegated to WaffleCollision3D's watertight 3-axis BVH test.
  function insideMesh(enc, p) {
    const C = G.WaffleCollision3D || (() => { throw Error("Enclosure containment test needs the 3D collision module."); })();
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
  const ringCache = new WeakMap();
  function inside(P, x, y) {
    if (P.length > 32) {
      let t = ringCache.get(P);
      if (!t) {
        const flat = new Float64Array(P.length * 2);
        for (let i = 0; i < P.length; i++) { flat[2 * i] = P[i][0]; flat[2 * i + 1] = P[i][1]; }
        ringCache.set(P, t = G.WafflePartBody.ringTester(flat));
      }
      return t.has(x, y);
    }
    let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const a = P[i], b = P[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c;
  }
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
    // Cut just above z, by more than single precision holds a height to: a face at z lies under the cut.
    const T = enc.tris, segs = [], zz = z + 1e-4;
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

  // ---- areas of loops that keep their material on the left (Y up)
  const areasOf = (groups, keep) => G.WafflePolygonPour.boolean(groups, keep, 1e7).map(({outline, holes}) => ({outline: simplify(outline), holes: holes.map(simplify).filter(h => Math.abs(area(h)) > 0.01)}))
    .filter(a => Math.abs(area(a.outline)) > 0.01);
  const turned = (l, sign) => area(l) * sign > 0 ? l : l.slice().reverse(), rings = a => [turned(a.outline, 1), ...a.holes.map(h => turned(h, -1))];
  const sizeOf = list => list.reduce((sum, a) => sum + Math.abs(area(a.outline)) - a.holes.reduce((s, h) => s + Math.abs(area(h)), 0), 0);
  // The share of the area P that lies in a.
  const share = (a, P) => sizeOf(areasOf([rings(a), [turned(P, 1)]], w => w[0] > 0 && w[1] > 0)) / Math.abs(area(P));
  // An area with openings as polygons without: a keep-out has one contour. Each cut through an opening leaves one less.
  function pieces(a) {
    if (!a.holes.length) return [a.outline];
    const [x0, y0, x1, y1] = boxOf(a.outline), hole = boxOf(a.holes[0]), x = (hole[0] + hole[2]) / 2;
    return [[x0 - 1, x], [x, x1 + 1]].flatMap(([l, r]) => areasOf([rings(a), [[[l, y0 - 1], [r, y0 - 1], [r, y1 + 1], [l, y1 + 1]]]], w => w[0] > 0 && w[1] > 0)).flatMap(pieces);
  }
  const sizes = list => { const U = G.Waffle.units; return [list.slice(0, 5).map((l, i) => { const b = boxOf(l); return [i ? ", " : "", U.length(b[2] - b[0], 2, "#"), " × ", U.length(b[3] - b[1], 2)]; }), list.length > 5 ? " and " + (list.length - 5) + " more" : ""]; };
  // Where a component stands on top of the board, in the frame of the STEP export.
  function seatOf(project, doc) {
    const {copper, substrate} = G.WaffleGeometryMaterial.datum(doc, new Map((project.library || []).map(d => [d.id, d])));
    return copper.values().next().value?.[1] ?? substrate?.[1] ?? 0;
  }

  // A design from an enclosure: mode "section" (a cut at z: the wall round the board is the outline, what stands inside
  // it are keep-outs) or "face" (the horizontal faces at z over the board: what is taller than the room under a
  // downward face is kept out of its area, and one over the whole board is a keep-in; with outline, the face's boundary
  // round the board becomes the outline). inset: the outline is pulled in by this. What cannot be derived is noted.
  function derive(project, doc, enc, o = {}) {
    const snap = G.WaffleMCAD.snapshot(project, doc), face = o.mode === "face", seat = seatOf(project, doc);
    const P = snap.board.outline.map(p => [p[0], -p[1]]), z = Number.isFinite(+o.z) ? +o.z : Math.round((seat + 0.5) * 1e4) / 1e4;
    const loops = face ? faceLoops(enc, z, {up: o.up}) : section(enc, z);
    const design = {source: "enclosure", kind: "baseline", full: false, parts: [], holes: [], keepouts: [], removed: [], responses: [], notes: [], board: null,
      header: {system: "STEP", creator: enc.name, transaction: (face ? "Face" : "Section") + " at z = " + z}};
    if (!loops.length) { design.notes.push(["Nothing of the enclosure lies at z = ", z, "."]); return design; }
    // Solids that touch or overlap are one area, so a wall made of several parts is a wall.
    const solid = areasOf([loops], w => w[0] > 0), keep = (points, z0, z1, kind = "component") => design.keepouts.push({ident: null, kind, points: down(points), z0, z1});
    // The boundary is the smallest one that has the whole board in it, else the one that has most of it: of a cut an
    // opening, never what stands on the board. An opening of one solid counts though another divides it.
    const openings = solid.flatMap(a => a.holes), held = l => share({outline: l, holes: []}, P);
    const bounds = (face ? solid.map(a => a.outline) : [...openings, ...loops.filter(l => area(l) < 0)]).map(l => ({l, held: held(l), size: Math.abs(area(l))})).sort((a, b) => a.size - b.size);
    const best = bounds.find(b => b.held > 0.9999) || bounds.reduce((a, b) => b.held > (a?.held ?? 0.5) ? b : a, null), wall = best?.l;
    if (wall && (face ? o.outline : o.outline !== false)) {
      design.board = {ident: null, outline: down(offsetPoly(turned(wall, 1), -(+o.inset || 0))), cutouts: null};
      if (best.held <= 0.9999) design.notes.push(["The outline derived at z = ", z, " does not hold the whole board: " + percent(1 - best.held) + " of it lies outside."]);
    }
    if (face) { limits(design, enc, {z, up: o.up !== false, h: Math.round((z - seat) * 1e4) / 1e4, loops, solid, P, keep}); return design; }
    if (wall) {
      const standing = openings.includes(wall) ? solid.filter(a => inside(wall, ...a.outline[0])) : areasOf([loops, [turned(wall, 1)]], w => w[0] > 0 && w[1] > 0);
      for (const a of standing) keep(a.outline, 0, null);
      return design;
    }
    design.notes.push(["No closed wall runs round the board at z = ", z, ", so no outline is derived."]);
    for (const a of solid) {
      const part = share(a, P);
      if (part > 0.9999) design.notes.push(["The enclosure is solid over the whole board at z = ", z, "."]);
      else if (part > 0 && held(a.outline) > 0.9999) design.notes.push(["The enclosure covers " + percent(part) + " of the board at z = ", z, ", round openings that hold too little of it to be its outline: no keep-out is derived there."]);
      else if (part > 0) keep(a.outline, 0, null);
    }
    return design;
  }
  const percent = v => v < 0.01 ? "less than 1 %" : Math.round(v * 100) + " %";
  // The height limits under (or, of an upward face, the space taken below) the faces at z, h above the parts' seat. Below
  // an upward face space is taken only where the enclosure is solid down to the board: a lid or a bridge has room under it.
  function limits(design, enc, {z, up, h, loops, solid, P, keep}) {
    if (h < 0 || up && !h) { design.notes.push(["The face at z = ", z, " lies below the top of the board: no height limit is derived from it."]); return; }
    // Where the enclosure goes on past the face the limit holds too, but is not the whole of it. Where it does not, a hole in the face is open.
    const all = [loops, section(enc, up ? z : z - 2e-3), solid.map(a => turned(a.outline, 1)), up ? section(enc, z - h + Math.min(h / 2, 0.2)) : []], past = areasOf(all, w => w[1] > 0 && w[2] > 0).filter(a => share(a, P) > 0);
    const limited = w => w[0] > 0 || w[1] > 0 && w[2] > 0, free = up ? areasOf(all, w => limited(w) && !(w[3] > 0)).filter(a => share(a, P) > 1e-4) : [];
    for (const a of areasOf(all, w => limited(w) && (!up || w[3] > 0))) {
      const part = share(a, P);
      if (!(part > 0)) continue;
      if (a.holes.length > 50) { design.notes.push(["The face at z = ", z, " has " + a.holes.length + " openings; the limit is derived as if they were closed."]); a.holes = []; }
      if (!up && !a.holes.length && part > 0.9999) keep(a.outline, 0, h, "keepin");
      else for (const l of pieces(a)) if (share({outline: l, holes: []}, P) > 0) keep(l, up ? 0 : h, up ? h : null);
    }
    if (past.length) design.notes.push(["Inside the face at z = ", z, " the enclosure reaches " + (up ? "higher" : "lower") + " (", sizes(past.map(a => a.outline)), "): derive the faces there too."]);
    if (free.length) design.notes.push(["Under the face at z = ", z, " there is room above the board (", sizes(free.map(a => a.outline)), "), so nothing is kept out there: derive the face on its underside for the height limit."]);
    else if (!design.keepouts.length) design.notes.push(["The face at z = ", z, " does not lie over the board."]);
  }

  // ---------------------------------------------------------------- board outline from a STEP
  const STACK = 64; // slabs of one board read each way from the first
  const DEPTH = 2e-3; // level faces closer than this are one
  // The board is a slab: an upward-facing horizontal level over a downward one of about the same area
  // (through holes and cutouts leave both faces alike). Of the three largest slabs, the one with the most holes and
  // cutouts is the board (a display module overhanging the board is a slab without holes); with no slab, the largest
  // upward level. Slabs of one outline, face to face, are one board (Waffle 0.8.9 and earlier wrote one for each depth of hole).
  // Round openings up to 6.5 mm are holes, the others cutouts. One that is not open all the way is `partial` (a hole) or one
  // of board.pockets, and board.edges are the outlines at depths where a hole of that kind notches the edge: they show which
  // blind and buried holes the file has (WaffleMCAD).
  function boardFromStep(text, o = {}) {
    const res = typeof text === "string" ? SI().tessellate(text) : text;
    if (res.error || !res.parts?.length) throw Error("The STEP file could not be read" + (res.error ? ": " + res.error : "."));
    // A file of Waffle says which solids are the board: a component is not another board, nor is its foot in a hole a part of one.
    const own = res.parts.filter(p => p.board), enc = {name: "board", raw: trianglesOf(own.length ? own : res.parts)};
    place(enc, {});
    const all = levels(enc), lv = all.filter(l => l.up);
    if (!lv.length) throw Error("The STEP has no horizontal faces: it does not look like a board.");
    const below = t => all.filter(l => !l.up && l.z < t.z - 1e-3), twin = t => below(t).filter(l => Math.abs(l.area - t.area) <= 0.05 * t.area).sort((a, b) => b.z - a.z)[0];
    const cut = (top, bottom = (twin(top) || below(top)[0])?.z) => ({top, ...slabAt(enc, all, bottom ?? top.z - 1.6, top.z, bottom != null)});
    const slabs = o.z != null ? [lv.find(l => Math.abs(l.z - o.z) < 1e-3) || lv[0]] : lv.filter(twin).slice(0, 3);
    let board = (slabs.length ? slabs : [lv[0]]).map(top => cut(top)).reduce((a, b) => b.voids.length > a.voids.length ? b : a), {top, bottom} = board;
    const box = boxOf(board.loops[0] || []), alike = l => l && boxOf(l).every((v, k) => Math.abs(v - box[k]) <= 0.01), stack = new Set([top]);
    const add = next => { const more = next && cut(next); if (!more || !alike(more.loops[0])) return null; stack.add(next); return more; };
    for (let n = 0, more; o.z == null && n < STACK && (more = add(lv.find(l => Math.abs(l.z - bottom) < 1e-3 && twin(l)))); n++) bottom = more.bottom;
    for (let n = 0, more; o.z == null && n < STACK && (more = add(lv.find(l => l.z > top.z + 1e-3 && Math.abs((twin(l)?.z ?? Infinity) - top.z) < 1e-3))); n++) top = more.top;
    if (top !== board.top || bottom !== board.bottom) board = cut(top, bottom);
    const {loops} = board, outer = loops[0], thickness = Math.round((top.z - bottom) * 1e4) / 1e4;
    if (outer && thickness > Math.min(box[2] - box[0], box[3] - box[1])) throw G.Waffle.units.refusal(["The board in the STEP stands on edge (", sizes([outer]), " seen from above, ", thickness, " high). Turn it flat, with Z up, and save it again."]);
    const design = {source: "step", kind: "baseline", full: true, ours: !!res.ours, scope: {holes: true, keepouts: false}, compare: {pinHoles: true, vias: true, tolerance: 0.03, precision: 0.001, ignorePlating: true}, parts: [], holes: [], keepouts: [], removed: [], responses: [], notes: [],
      header: {system: "STEP", creator: "", transaction: "Board top at z = " + top.z}, board: null};
    if (!outer) throw Error("The board top face has no closed outline.");
    const cutouts = [], pockets = [];
    for (const [list, partial] of [[board.voids, false], [board.partial, true]]) for (const l of list) {
      const fit = circleFit(l);
      if (fit && fit.d <= (o.maxHole ?? 6.5)) design.holes.push({ident: null, x: Math.round(fit.c[0] * 1e4) / 1e4, y: Math.round(-fit.c[1] * 1e4) / 1e4, d: Math.round(fit.d * 1e3) / 1e3, plated: false, ...(partial && {partial})});
      else (partial ? pockets : cutouts).push(down(l));
    }
    const wound = l => down(area(l) < 0 ? l.slice().reverse() : l);
    design.board = {ident: null, outline: wound(outer), cutouts, thickness, ...(pockets.length && {pockets}), ...(board.edges.length && {edges: board.edges.map(wound)})};
    if (o.z == null) {
      const others = otherBoards(outer, [...loops.slice(1).filter(l => area(l) * area(outer) > 0), ...lv.filter(l => !stack.has(l) && l.area >= 0.1 * Math.abs(area(outer)) && twin(l) && l.z - twin(l).z <= 5).slice(0, 8).flatMap(l => cut(l).loops)]);
      if (others.length) design.notes.push(["The file has " + (others.length === 1 ? "another flat body that can be a board or a part of one" : others.length + " more flat bodies that can be boards or parts of one") + " (", sizes(others), "); only the one of ", sizes([outer]), " is read."]);
    }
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
    const [loops] = cuts;
    if (!loops.length) return {bottom, loops, voids: [], partial: [], edges: []};
    const size = Math.abs(area(loops[0])), index = list => G.WaffleSpatial.create(list, l => l.box, 1);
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
  // Of the flat bodies beside a board, those that can be boards too: most of its size, or a tenth of it and beside its
  // outline. A smaller one over the board is a component.
  function otherBoards(outer, loops) {
    const size = Math.abs(area(outer));
    return loops.filter(l => { const b = boxOf(l), a = Math.abs(area(l)); return a >= 0.6 * size || a >= 0.1 * size && !inside(outer, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2); });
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
    if (!(m > 0)) return null;
    const tol = Math.max(0.02, m * 0.02), midTol = Math.min(tol, m * 0.05);
    if (!r.every(v => Math.abs(v - m) <= tol)) return null;
    for (let i = 0; i < P.length; i++) {
      const a = P[i], b = P[(i + 1) % P.length];
      if (Math.abs(Math.hypot((a[0] + b[0]) / 2 - c[0], (a[1] + b[1]) / 2 - c[1]) - m) > midTol) return null;
    }
    return {c, d: 2 * m};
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
    return enc?.tris?.length ? {name:enc.name, digest:enc.digest || "", offset:enc.offset || [0, 0, 0], rz:enc.rz || 0, tris:enc.tris, bbox:enc.bbox, notes:enc.notes, stats:enc.stats, gap:doc.mcad?.enclosure?.gap} : null;
  }
  function sceneParts(doc) {
    const enc = current(doc);
    if (!enc || enc.hidden) return [];
    const M = new Float32Array(enc.matrix);
    return enc.parts.map((g, i) => ({kind: "enclosure", name: enc.name + " " + (i + 1), color: [0.62, 0.66, 0.72], matrix: M, positions: g.positions, normals: g.normals, indices: g.indices}));
  }
  return Object.freeze({digest, enclosure, place, clearance, insideMesh, levels, faceLoops, section, derive, boardFromStep, sceneParts, attach, current, originOffset, sendable, offsetPoly});
})();
