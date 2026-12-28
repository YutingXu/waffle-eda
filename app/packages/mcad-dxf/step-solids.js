"use strict";
// The solids of the STEP export (step-export.js) and their B-rep.
//
// joined(bodies)   The board's bodies as solids. A blind, buried or back-drilled hole cuts the board into one prism for each
//                  range of depths: those that lie on each other are one solid with steps, and a buried hole is a void in it.
// writer(entities) Writes solids as STEP entities. It also runs in the export worker, from its source: it uses nothing outside itself.
//
// Loops are the export's: {a, b} lines and {a, b, c, r, ccw} arcs, Y up, with the material on their left.
if (!(globalThis.WaffleSpatial && globalThis.WaffleGeometry) && typeof require === "function") require("../../kernel/model/spatial.js");
globalThis.WaffleSTEPSolids = (() => {
  const TOL = .001;
  const grouped = (list, of) => { const out = new Map(); for (const v of list) { const k = of(v); if (out.has(k)) out.get(k).push(v); else out.set(k, [v]); } return out; };
  // {loop, key: the same for the same loop from any corner, box, outer, prism, wall}
  function sideOf(loop, prism, outer) {
    const at = loop.map(s => [...s.a, ...s.c ? [...s.c, s.r, +s.ccw] : []].map(v => Math.round(v * 1e6) + 0).join()), first = at.reduce((m, k, i) => k < at[m] ? i : m, 0);
    return {loop, prism, outer, key: at.slice(first).concat(at.slice(0, first)).join(" ")};
  }
  function joined(bodies, flatten) {
    const solids = grouped(bodies, b => b.solid && b.prism ? b.solid + " " + (b.prism.matrix || "") : b);
    return [...solids.values()].flatMap(([{solid, prism, ...body}, ...more]) => !prism ? [body] :
      stacked([prism, ...more.map(b => b.prism)], flatten).map(drawn => ({...body, name: solid || body.name, ...drawn})));
  }
  // Prisms on each other as solids: {loops, z0, z1} for a prism of its own, else {shells: [{walls, faces}], the outer one first}.
  function stacked(prisms, flatten) {
    const bands = [...grouped(prisms, p => p.z0).values()].sort((a, b) => a[0].z0 - b[0].z0);
    if (bands.length === 1) return prisms;
    const {inFlatRing, polylineDistance, keyedUnionFind} = globalThis.WaffleGeometry, rings = new Map();
    const ringOf = e => { if (!rings.has(e)) rings.set(e, flatten(e.loop, TOL)); return rings.get(e); };
    const boxOf = e => e.box ||= flatBox(ringOf(e)), index = list => globalThis.WaffleSpatial.create(list, boxOf), size = e => (boxOf(e)[2] - boxOf(e)[0]) * (boxOf(e)[3] - boxOf(e)[1]);
    const round = ({loop: [a, b, c]}) => !c && a.c && b.c && a.r === b.r && a.c[0] === b.c[0] && a.c[1] === b.c[1] ? a : null;
    const closed = e => { const r = ringOf(e), points = []; for (let i = 0; i < r.length; i += 2) points.push([r[i], r[i + 1]]); return [...points, points[0]]; };
    function touch(e, f) {
      const a = round(e), b = round(f);
      if (!a || !b) return polylineDistance(closed(e), closed(f), 2 * TOL) <= TOL;
      const d = Math.hypot(a.c[0] - b.c[0], a.c[1] - b.c[1]);
      return d <= a.r + b.r + TOL && d >= Math.abs(a.r - b.r) - TOL;
    }
    const around = (sides, [x, y]) => sides.query([x, y, x, y]).filter(e => inFlatRing(x, y, ringOf(e))).sort((a, b) => size(a) - size(b));
    // The level faces between two bands, where one has material and the other none; null where outlines of the two cross.
    function between(lower, upper) {
      const below = new Map(lower.map(e => [e.key, e])), shared = upper.flatMap(e => below.has(e.key) ? [[below.get(e.key), e]] : []);
      const kept = new Set(shared.flat()), free = [lower, upper].map(list => list.filter(e => !kept.has(e))), near = index(free[0]);
      if (free[1].some(e => near.query(boxOf(e)).some(f => touch(e, f)))) return null;
      const faces = [], rims = [], on = [], sides = [index(lower), index(upper)];
      free.forEach((list, k) => list.forEach(e => {
        // The nearest contour round it in the other band says whether that has material here.
        const [ring] = around(sides[1 - k], e.loop[0].a), solid = !!ring?.outer, up = (k === 0) !== solid;
        if (solid) on.push([e, ring]);
        if (e.outer !== solid) faces.push({up, bounds: [{side: e, top: k === 0}], rim: e}); else rims.push({up, side: e, top: k === 0});
      }));
      const homes = index([]), faceOf = new Map(faces.map(f => [f.rim, f]));
      faces.forEach(f => homes.insert(f.rim));
      for (const {up, ...bound} of rims) {
        const home = around(homes, bound.side.loop[0].a).map(e => faceOf.get(e)).find(f => f.up === up && f.rim !== bound.side);
        if (!home) return null;
        home.bounds.push(bound);
      }
      return {shared, faces, on};
    }
    const {root, join: unite} = keyedUnionFind();
    const faces = [], walls = [], caps = (list, top) => { for (const p of new Set(list.map(e => e.prism))) faces.push({up: top, bounds: list.filter(e => e.prism === p).map(side => ({side, top}))}); };
    let last = null;
    for (const band of bands) {
      const sides = band.flatMap(p => p.loops.map((loop, i) => sideOf(loop, p, i === 0))), step = last && last[0].prism.z1 === band[0].z0 ? between(last, sides) : null;
      if (step) {
        for (const [low, high] of step.shared) { high.wall = low.wall; high.wall.z1 = high.prism.z1; unite(low.prism, high.prism); }
        for (const [a, b] of step.on) unite(a.prism, b.prism);
        faces.push(...step.faces);
      } else { if (last) caps(last, true); caps(sides, false); }
      for (const e of sides) if (!e.wall) walls.push(e.wall = {loop: e.loop, z0: e.prism.z0, z1: e.prism.z1, prism: e.prism, size: size(e)});
      last = sides;
    }
    caps(last, true);
    for (const f of faces) for (const {side} of f.bounds) unite(f.bounds[0].side.wall, side.wall);
    const level = grouped(faces, f => root(f.bounds[0].side.wall)), solids = grouped(grouped(walls, root), ([, [w]]) => root(w.prism));
    // Of the shells of a solid the largest is round the others.
    return [...solids.values()].map(shells => ({matrix: prisms[0].matrix, shells: shells.map(([r, walls]) => ({walls, size: Math.max(...walls.map(w => w.size)),
      faces: level.get(r).map(({up, bounds}) => ({up, bounds: bounds.map(({side, top}) => ({wall: side.wall, top}))}))})).sort((a, b) => b.size - a.size)}));
  }
  function flatBox(ring) {
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < ring.length; i += 2) for (const k of [0, 1]) { box[k] = Math.min(box[k], ring[i + k]); box[k + 2] = Math.max(box[k + 2], ring[i + k]); }
    return box;
  }
  // brep(solid, name): the entity id of a solid. A solid is {loops, z0, z1} (a prism), {shells} (joined) or {poly}
  // (a polyhedron), with matrix (column-major 4x4) where it is written placed; faces() counts the faces written.
  // copy(model, by): a STEP model that was read (step-export.js readModel), with new ids: [{pd, rep, origin}], the products it shows.
  // ids: {last(), skipTo(id), write(id, body)}, for entities that bring their own.
  function writer({E, R, list, str, real, unit, pt: ptW, dir: dirW, a2pAt: a2pAtW, xform, xdir, ids}) {
    const Z = [0, 0, 1], NZ = [0, 0, -1], X = [1, 0, 0];
    let faceCount = 0;
    function brep(solid, name) {
      if (solid.poly) return polyBrep(solid.poly, name);
      const M = solid.matrix || null, place = {pt: M ? (x, y, z) => ptW(...xform(M, [x, y, z])) : ptW, dir: M ? v => dirW(xdir(M, v)) : dirW,
        a2pAt: (p, axis, ref) => a2pAtW(p, M ? xdir(M, axis) : axis, M ? xdir(M, ref) : ref)};
      const [outer, ...voids] = (solid.shells || [prismShell(solid)]).map(s => shell(s, place));
      if (!voids.length) return E("MANIFOLD_SOLID_BREP(" + str(name) + "," + R(outer) + ")");
      // The faces of a void already face out of the material, into the void.
      return E("BREP_WITH_VOIDS(" + str(name) + "," + R(outer) + "," + list(voids.map(v => E("ORIENTED_CLOSED_SHELL('',*," + R(v) + ",.T.)"))) + ")");
    }
    function prismShell({loops, z0, z1}) {
      const walls = loops.map(loop => ({loop, z0, z1}));
      return {walls, faces: [true, false].map(top => ({up: top, bounds: walls.map(wall => ({wall, top}))}))};
    }
    // Upright walls (planes and cylinders) and level faces. A wall holds the edges the level faces share with it.
    function shell({walls, faces: level}, place) {
      const a2p = (p, axis, ref) => place.a2pAt(place.pt(...p), axis, ref), faces = [], edges = new Map();
      for (const w of walls) edges.set(w, wall(w, place, a2p, faces));
      for (const {up, bounds} of level) {
        const ids = bounds.map(({wall: w, top}, i) => {
          const e = edges.get(w)[top ? "top" : "bottom"], turned = top ? e.map(id => [id, true]) : e.slice().reverse().map(id => [id, false]);
          return E((i ? "FACE_BOUND" : "FACE_OUTER_BOUND") + "(''," + R(E("EDGE_LOOP(''," + list(turned.map(([id, f]) => oriented(id, f))) + ")")) + ",.T.)");
        });
        const [{wall: w, top}] = bounds;
        faces.push(E("ADVANCED_FACE(''," + list(ids) + "," + R(E("PLANE(''," + R(a2p([0, 0, top ? w.z1 : w.z0], up ? Z : NZ, X)) + ")")) + ",.T.)"));
      }
      faceCount += faces.length;
      return E("CLOSED_SHELL(''," + list(faces) + ")");
    }
    const oriented = (e, f) => E("ORIENTED_EDGE('',*,*," + R(e) + "," + (f ? ".T." : ".F.") + ")");
    function wall({loop, z0, z1}, {pt, dir, a2pAt}, a2p, faces) {
      const vz = E("VECTOR(''," + R(dir(Z)) + "," + real(z1 - z0) + ")");
      const m = loop.length, Pb = [], Pt = [], Vb = [], Vt = [], VE = [], BE = [], TE = [];
      for (const s of loop) {
        const b = pt(s.a[0], s.a[1], z0), t = pt(s.a[0], s.a[1], z1);
        Pb.push(b); Pt.push(t); Vb.push(E("VERTEX_POINT(''," + R(b) + ")")); Vt.push(E("VERTEX_POINT(''," + R(t) + ")"));
      }
      for (let i = 0; i < m; i++) VE.push(E("EDGE_CURVE(''," + R(Vb[i]) + "," + R(Vt[i]) + "," + R(E("LINE(''," + R(Pb[i]) + "," + R(vz) + ")")) + ",.T.)"));
      const circles = new Map(), surfaces = [];
      for (let i = 0; i < m; i++) {
        const s = loop[i], j = (i + 1) % m;
        if (!s.c) {
          const dx = s.b[0] - s.a[0], dy = s.b[1] - s.a[1], l = Math.hypot(dx, dy), u = [dx / l, dy / l, 0];
          const du = dir(u);
          BE.push(E("EDGE_CURVE(''," + R(Vb[i]) + "," + R(Vb[j]) + "," + R(E("LINE(''," + R(Pb[i]) + "," + R(E("VECTOR(''," + R(du) + "," + real(l) + ")")) + ")")) + ",.T.)"));
          TE.push(E("EDGE_CURVE(''," + R(Vt[i]) + "," + R(Vt[j]) + "," + R(E("LINE(''," + R(Pt[i]) + "," + R(E("VECTOR(''," + R(du) + "," + real(l) + ")")) + ")")) + ",.T.)"));
          surfaces.push({id: E("PLANE(''," + R(a2pAt(Pb[i], [u[1], -u[0], 0], u)) + ")"), sense: ".T."});
        } else {
          const k = real(s.c[0]) + "," + real(s.c[1]) + "," + real(s.r);
          let c = circles.get(k);
          if (!c) {
            const ab = a2p([s.c[0], s.c[1], z0], Z, X), at = a2p([s.c[0], s.c[1], z1], Z, X);
            c = {b: E("CIRCLE(''," + R(ab) + "," + real(s.r) + ")"), t: E("CIRCLE(''," + R(at) + "," + real(s.r) + ")"), cyl: E("CYLINDRICAL_SURFACE(''," + R(ab) + "," + real(s.r) + ")")};
            circles.set(k, c);
          }
          const sense = s.ccw ? ".T." : ".F.";
          BE.push(E("EDGE_CURVE(''," + R(Vb[i]) + "," + R(Vb[j]) + "," + R(c.b) + "," + sense + ")"));
          TE.push(E("EDGE_CURVE(''," + R(Vt[i]) + "," + R(Vt[j]) + "," + R(c.t) + "," + sense + ")"));
          surfaces.push({id: c.cyl, sense});
        }
      }
      for (let i = 0; i < m; i++) {
        const j = (i + 1) % m;
        const loopId = E("EDGE_LOOP(''," + list([oriented(BE[i], true), oriented(VE[j], true), oriented(TE[i], false), oriented(VE[i], false)]) + ")");
        faces.push(E("ADVANCED_FACE(''," + list([E("FACE_OUTER_BOUND(''," + R(loopId) + ",.T.)")]) + "," + R(surfaces[i].id) + "," + surfaces[i].sense + ")"));
      }
      return {top: TE, bottom: BE};
    }
    // B-rep of a polyhedron {verts, faces}: planar faces (rings of vertex indices, the outer one first and
    // counter-clockwise seen from outside), straight edges each shared by two faces in opposite directions.
    function polyBrep(poly, name) {
      const V = poly.verts, P = new Map(), VP = new Map(), EC = new Map(), faces = [];
      const vp = i => { let v = VP.get(i); if (!v) { const p = ptW(V[i][0], V[i][1], V[i][2]); P.set(i, p); v = E("VERTEX_POINT(''," + R(p) + ")"); VP.set(i, v); } return v; };
      const edge = (i, j) => {
        const a = Math.min(i, j), b = Math.max(i, j), k = a + "," + b;
        let e = EC.get(k);
        if (!e) {
          const va = vp(a), vb = vp(b), d = [V[b][0] - V[a][0], V[b][1] - V[a][1], V[b][2] - V[a][2]], l = Math.hypot(d[0], d[1], d[2]) || 1;
          e = E("EDGE_CURVE(''," + R(va) + "," + R(vb) + "," + R(E("LINE(''," + R(P.get(a)) + "," + R(E("VECTOR(''," + R(dirW(d.map(x => x / l))) + "," + real(l) + ")")) + ")")) + ",.T.)");
          EC.set(k, e);
        }
        return E("ORIENTED_EDGE('',*,*," + R(e) + "," + (i < j ? ".T." : ".F.") + ")");
      };
      for (const f of poly.faces) {
        const outer = f[0], pts = outer.map(i => V[i]);
        let n = [0, 0, 0];
        for (let k = 0; k < pts.length; k++) { const a = pts[k], b = pts[(k + 1) % pts.length]; n = [n[0] + (a[1] - b[1]) * (a[2] + b[2]), n[1] + (a[2] - b[2]) * (a[0] + b[0]), n[2] + (a[0] - b[0]) * (a[1] + b[1])]; }
        const ln = Math.hypot(n[0], n[1], n[2]) || 1; n = n.map(v => v / ln);
        let u = [pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], pts[1][2] - pts[0][2]];
        const du = u[0] * n[0] + u[1] * n[1] + u[2] * n[2]; u = [u[0] - n[0] * du, u[1] - n[1] * du, u[2] - n[2] * du];
        const lu = Math.hypot(u[0], u[1], u[2]) || 1; u = u.map(v => v / lu);
        const loops = f.map(ring => E("EDGE_LOOP(''," + list(ring.map((i, k) => edge(i, ring[(k + 1) % ring.length]))) + ")"));
        const plane = E("PLANE(''," + R(a2pAtW(P.get(outer[0]), n, u)) + ")");
        faces.push(E("ADVANCED_FACE(''," + list(loops.map((loop, i) => E((i ? "FACE_BOUND" : "FACE_OUTER_BOUND") + "(''," + R(loop) + ",.T.)"))) + "," + R(plane) + ",.T.)"));
      }
      faceCount += faces.length;
      return E("MANIFOLD_SOLID_BREP(" + str(name) + "," + R(E("CLOSED_SHELL(''," + list(faces) + ")")) + ")");
    }
    // by: how much larger the model is shown. Its lengths are then in a unit that much larger, so that every curve and surface scales.
    function copy(data, by = 1) {
      const off = ids.last(), ren = s => s.replace(/('(?:[^']|'')*')|#(\d+)/g, (all, q, d) => q ? q : "#" + (+d + off));
      const origin = data.maxId + off + 1, shown = new Set(data.tops.map(t => t.rep));
      ids.skipTo(origin);
      const units = by === 1 ? null : scaledUnits(data, by, off);
      for (const e of data.list) {
        let body = ren(e.body);
        if (shown.has(e.id)) body = data.parsed.get(e.id).type + "(" + reprArgs(body, "#" + origin) + ")"; // an origin placement among the items
        if (units) body = body.replace(/GLOBAL_UNIT_ASSIGNED_CONTEXT\s*\([^)]*\)/g, all => all.replace(/#(\d+)/g, (ref, d) => units.has(+d) ? R(units.get(+d)) : ref));
        ids.write(e.id + off, body);
      }
      ids.write(origin, "AXIS2_PLACEMENT_3D(''," + R(ptW(0, 0, 0)) + "," + R(dirW(Z)) + "," + R(dirW(X)) + ")");
      return data.tops.map(({product, rep}) => ({pd: product + off, rep: rep + off, origin}));
    }
    // Each length unit of a model, by its new id -> the unit `by` times as large, measured in the SI unit below it.
    function scaledUnits({parsed, list: rows}, by, off) {
      const args = (e, type) => !e ? null : e.type === type ? e.args : e.complex?.find(p => p.type === type)?.args || null, units = new Map();
      for (const {id} of rows) {
        if (!args(parsed.get(id), "LENGTH_UNIT")) continue;
        let base = id, factor = by;
        for (let depth = 0; depth < 4; depth++) {
          const measure = args(parsed.get(args(parsed.get(base), "CONVERSION_BASED_UNIT")?.[1]?.ref), "LENGTH_MEASURE_WITH_UNIT"), v = measure?.[0], value = typeof v === "number" ? v : v?.args?.[0];
          if (!(value > 0) || !parsed.has(measure[1]?.ref)) break;
          factor *= value; base = measure[1].ref;
        }
        const measured = E("LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(" + unit(factor) + ")," + R(base + off) + ")"), size = E("DIMENSIONAL_EXPONENTS(1.,0.,0.,0.,0.,0.,0.)");
        units.set(id + off, E("(CONVERSION_BASED_UNIT('SCALED LENGTH'," + R(measured) + ")LENGTH_UNIT()NAMED_UNIT(" + R(size) + "))"));
      }
      return units;
    }
    // Rewrites the argument list of a representation entity body to include an extra item.
    function reprArgs(body, extra) {
      const p = body.indexOf("(");
      let i = p + 1, depth = 0, k = 0, start = -1, end = -1;
      for (; i < body.length; i++) {
        const ch = body[i];
        if (ch === "'") { i++; while (i < body.length && !(body[i] === "'" && body[i + 1] !== "'")) i += body[i] === "'" ? 2 : 1; continue; }
        if (ch === "(") { depth++; if (depth === 1 && k === 1) start = i; }
        else if (ch === ")") { if (depth === 1 && k === 1) end = i; depth--; if (depth < 0) break; }
        else if (ch === "," && depth === 0) k++;
      }
      if (start < 0 || end < 0) throw Error("Unexpected representation layout in the component model.");
      const inner = body.slice(start + 1, end).trim();
      return body.slice(p + 1, start + 1) + (inner ? inner + "," : "") + extra + body.slice(end, body.lastIndexOf(")"));
    }
    return {brep, copy, faces: () => faceCount};
  }
  return Object.freeze({joined, writer});
})();
