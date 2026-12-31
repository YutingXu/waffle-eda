"use strict";
if (typeof require === "function") {
  if (!globalThis.WaffleKernelHost) require("../trace/kernel-host.js");
  if (!globalThis.WaffleResolvedLand) require("./resolved-land.js");
  if (!globalThis.WaffleGeometryCurves) require("./resolved-geometry-curves.js");
  if (!globalThis.WaffleBoardShape) require("./board-shape-core.js");
  if (!globalThis.WaffleSpatial) require("../model/spatial.js");
  if (!globalThis.WafflePolygonOverlay) require("../../shared/geometry-graphics/polygon-overlay.js");
}

globalThis.WaffleGeometryMaterial = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, TOL = .001, EPS = 1e-8, polygons = new WeakMap(), crossing = new WeakMap();
  const pcb = () => G.WaffleResolvedLand, curves = () => G.WaffleGeometryCurves;
  const line = (a, b) => ({kind: "line", a, b}), arc = (center, radius, start, sweep) => ({kind: "arc", center, radius, start, sweep});
  const ring = pts => pts.map((p, i) => line(p, pts[(i + 1) % pts.length])), circle = (at, r) => [arc(at, r, 0, 180), arc(at, r, 180, 180)];
  const round = n => Math.round(n * 1e9) / 1e9 + 0, defsOf = p => new Map((p?.library || []).map(d => [d.id, d]));
  const directed = (pts, sign = 1) => G.WaffleBoardShape.polyArea(pts) * sign > 0 ? pts : pts.slice().reverse();
  const toAreas = out => out.map(({outline, holes}) => ({outer: ring(outline), holes: holes.map(ring)}));
  const noBounds = () => [Infinity, Infinity, -Infinity, -Infinity];
  const bounds = pts => pts.reduce(([x0, y0, x1, y1], [x, y]) => [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)], noBounds());
  const merge = ([a, b, c, d], [e, f, g, h]) => [Math.min(a, e), Math.min(b, f), Math.max(c, g), Math.max(d, h)];
  const overlaps = (a, b) => G.WaffleSpatial.overlaps(a, b), extend = (b, n) => [b[0] - n, b[1] - n, b[2] + n, b[3] + n];
  const strictlyContains = (a, b) => a[0] < b[0] && a[1] < b[1] && a[2] > b[2] && a[3] > b[3];
  const edgeBox = edges => { const {edgeBounds} = curves(), b = noBounds(); for (const e of edges) edgeBounds(e, b); return b; };
  const areaBox = area => area.reduce((b, i) => merge(b, edgeBox(i.outer)), noBounds());
  const cutterBounds = ({cutter: c}) => extend(c.kind === "round" ? [...c.at, ...c.at] : edgeBox(c.centerline), c.diameter / 2);
  const cutterArea = ({cutter: c}) => c.kind === "round" ? [{outer: circle(c.at, c.diameter / 2), holes: []}] : curves().strokeOutline({kind: "stroke", centerline: c.centerline, width: c.diameter}, TOL);
  const filmArea = ({ink}, sep = false) => ink.kind === "region" ? ink.islands : ink.kind === "flash" ? curves().placeArea(ink.aperture, curves().flashFrame(ink)) : sep ? curves().strokePieces(ink, TOL) : curves().strokeOutline(ink, TOL);
  const polygon = loop => { if (!polygons.has(loop)) polygons.set(loop, curves().project(loop, TOL, {closed: true}).slice(0, -1)); return polygons.get(loop); };
  const areaRings = area => area.flatMap(i => [directed(polygon(i.outer), 1), ...i.holes.map(h => directed(polygon(h), -1))]);
  const overlay = (groups, keep) => toAreas(G.WafflePolygonOverlay.boolean(groups, keep, 1e7));
  const boolean = (areas, keep) => overlay(areas.map(areaRings), keep);
  const pointsOf = c => Array.isArray(c[0]) ? c : c.some(s => s.kind === "arc" && s.center) ? polygon(c) : G.WaffleBoardShape.flattenContour(c, TOL);
  const copperLayers = rows => rows.filter(r => r.kind === "copper").map(r => r.name);
  const overlapsZ = (span, z) => span && z && (z[0] === z[1] ? span[0] - EPS <= z[0] && span[1] + EPS >= z[1] : span[0] + EPS < z[1] && span[1] - EPS > z[0]);
  const spanOf = (item, keys) => WaffleLayers.copperSpan(item, k => keys.indexOf(k), keys.length - 1)?.map(i => keys[i]) ?? null;
  const enters = (a, b) => G.WaffleGeometry.inRingAt(a[0][0], a[0][1], b), meets = (a, b) => G.WaffleGeometry.polylineDistance(a, b, 3 * TOL) <= 2 * TOL;
  const cutoutsClear = (contour, cutouts) => !cutouts?.length || ringsClear(pointsOf(contour), cutouts.map(pointsOf));
  const cutterIndex = bores => G.WaffleSpatial.create(Array.from(bores, bore => ({bore, box: cutterBounds(bore)})), e => e.box);
  const clip = (area, index, z) => !area.length || !z ? area : subtract(area, index.query(areaBox(area)).filter(({bore}) => overlapsZ(bore.z, z)));
  function datum(doc, defs) {
    const S = Host.get("stackup"); if (!S) throw Error("The layer stack is required to resolve board geometry");
    const stored = S.stored(doc), stack = stored || S.derive(doc, defs), depths = S.layerDepths(stack);
    const diel = depths.filter(p => p.row.type === "Dielectric"), origin = diel.at(-1)?.end, top = diel[0]?.z;
    const resolved = (doc.stackup == null || !!stored) && origin > top, topCu = stack.layers.findIndex(S.isCopper);
    const layers = depths.map(({row, z, end}, i) => {
      const kind = S.isCopper(row) ? "copper" : row.type === "Dielectric" ? "dielectric" : row.type === "Solder Mask" ? "mask" : row.type === "Overlay" ? "legend" : "mechanical", side = i > topCu ? "Bottom" : "Top";
      return {name: row.key || (kind === "mask" ? side + " mask" : kind === "legend" ? (side === "Bottom" ? "Bottom silk" : "Silk") : row.name), kind, z: resolved ? [round(origin - end), round(origin - z)] : null};
    });
    return datumFromLayers(layers, S.thickness(doc, defs, stack));
  }
  function datumFromLayers(layers, nominal) {
    const phys = layers.filter(r => r.z), diel = phys.filter(r => r.kind === "dielectric"), copper = new Map(layers.filter(r => r.kind === "copper").map(r => [r.name, r.z]));
    const substrate = diel.length ? [0, Math.max(...diel.map(r => r.z[1]))] : null, top = phys.length ? Math.max(...phys.map(r => r.z[1])) : 0;
    return {layers, copper, nominal: nominal ?? (phys.length ? top - Math.min(...phys.map(r => r.z[0])) : 0), substrate, top};
  }
  // The frame of a file for mechanical CAD in words, the same in the file, its export report and docs/mcad.md. STEP counts Z as
  // datum() does, IDX and IDF from the outside of the board: step is how much higher a point is there.
  function frame({top, nominal}, file) {
    const step = Math.round((nominal - top) * 1e4) / 1e4 + 0, surface = "the outside of the board's bottom, solder mask included", under = "the bottom of the board's lowest dielectric";
    const other = step ? " (" + Math.abs(step) + " mm " + (step > 0 ? "above " : "below ") : " (level with ";
    return "Units: mm. X points right and Y up, seen from the top. Angles turn counterclockwise. Bottom components are mirrored. " + (file === "idf" ? "Mounting heights count from the board side a component is on."
      : file === "step" ? "Z = 0 is " + under + other + surface + ", where IDX has Z = 0)." : "Z = 0 is " + surface + ". A STEP file from Waffle has Z = 0 at " + under + other + "it).");
  }
  function places(R, {top, copper, substrate}) {
    if (!substrate || !R?.flexBoard) return null;
    const W = G.WaffleGeometry, up = (z0, z1) => [round(top - z1), round(top - z0)], stacks = new Map(), stackOf = new Map();
    const baseOf = r => {
      const d = r.layers.filter(l => l.type === "Dielectric"), cu = r.layers.filter(l => r.copper.includes(l.key)); if (d.length || !cu.length) return d;
      const film = r.layers.filter(l => (l.type === "Coverlay" || l.type === "Adhesive") && l.z1 > l.z0), f = cu[0], l = cu.at(-1), under = x => x.z0 >= l.z1, over = x => x.z1 <= f.z0;
      return [x => x.z0 >= f.z1 && x.z1 <= l.z0, ...(r.turned ? [over, under] : [under, over])].map(fn => film.filter(fn)).find(xs => xs.length) || d;
    };
    const makeStack = (id, flex, cover, keys, body) => {
      const all = [body, ...keys.values()].filter(Boolean), order = [...keys.keys()], f = order[0], l = order.at(-1);
      return {id, flex, cover, copper: keys, body, foil: {Top: keys.get(f)?.[1] > body[1] ? f : null, Bottom: keys.get(l)?.[0] < body[0] ? l : null}, z: [Math.min(...all.map(z => z[0])), Math.max(...all.map(z => z[1]))], regions: []};
    };
    for (const r of R.regions) {
      let s = stacks.get(r.stack);
      if (!s) {
        const main = r.stack === "main", d = baseOf(r), keys = main ? copper : new Map(r.layers.filter(l => r.copper.includes(l.key)).map(l => [l.key, up(l.z0, l.z1)]));
        stacks.set(r.stack, s = makeStack(r.stack, r.flex, r.coverColor, keys, main ? substrate : d.length ? up(d[0].z0, d.at(-1).z1) : up(r.zTop, r.zBottom)));
      }
      s.regions.push(r); stackOf.set(r, s);
    }
    const list = [...stacks.values()], away = (p, r) => r.points.reduce((d, a, i) => Math.min(d, W.pointSegmentDistance(p, a, r.points[(i + 1) % r.points.length])), Infinity);
    const regionAt = p => R.regionAt(p) || R.regions.reduce(([best, d], r) => { const e = away(p, r); return e < d ? [r, e] : [best, d]; }, [R.regions[0], Infinity])[0];
    const at = p => list.length === 1 ? list[0] : stackOf.get(regionAt(p)), made = stacks.get(R.made) || makeStack("main", false, undefined, copper, substrate);
    const hole = p => stackOf.get(R.regionAt(p)) || made, stiffeners = R.stiffeners.map(s => ({side: s.side, points: s.points, box: s.box, z: up(s.z0, s.z1)}));
    const stiffened = (side, [x, y]) => {
      const fs = stiffeners.filter(s => s.side === side && x >= s.box[0] && x <= s.box[2] && y >= s.box[1] && y <= s.box[3] && W.inRingAt(x, y, s.points)).map(s => s.z);
      return !fs.length ? null : side === "Top" ? Math.max(...fs.map(z => z[1])) : Math.min(...fs.map(z => z[0]));
    };
    let edges = null, asked = null, height = null, flat = false;
    const same = (a, b) => a === b || a && b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
    function cut(area, heightOf, drill = null) {
      if (drill && !R.regionAt(drill)) return [{area, z: heightOf(hole(drill)) || null}];
      if (heightOf !== asked) { height = new Map(list.map(s => [s, heightOf(s) || null])); asked = heightOf; flat = list.every(s => same(height.get(s), height.get(list[0]))); }
      if (flat) return [{area, z: height.get(list[0])}];
      edges ??= G.WaffleSpatial.create(R.regions.flatMap(r => r.points.map((a, i) => ({stack: stackOf.get(r), box: bounds([a, r.points[(i + 1) % r.points.length]])}))), e => e.box);
      const out = new Map(), add = (s, is) => {
        if (!is.length) return;
        let bucket = out.get(s);
        if (!bucket) out.set(s, bucket = []);
        for (let i = 0; i < is.length; i++) bucket.push(is[i]);
      };
      for (const island of area) {
        const near = [...new Set(edges.query(extend(edgeBox(island.outer), TOL)).map(e => e.stack))]; let rest = [island];
        if (near.some(s => !same(height.get(s), height.get(near[0])))) for (const s of near) { const [inA, outA] = split(rest, s.regions.map(r => r.points)); add(s, inA); rest = outA; }
        for (const piece of rest) add(at(curves().project([piece.outer[0]], TOL, {maxSegments: 1})[0]), [piece]);
      }
      return [...out].map(([s, islands]) => ({area: islands, z: height.get(s)}));
    }
    return {split: R.split, list, at, hole, stiffened, cut};
  }
  function drillOf(view) {
    const key = ({owner, member}) => JSON.stringify([owner, member]), cs = new Map();
    for (const {key: k, cutter: c} of view.bores()) { const l = c.kind === "slot" && c.centerline[0]; cs.set(key(k), l ? l.a.map((v, i) => (v + l.b[i]) / 2) : c.at); }
    return f => f?.key.role === "land" && cs.get(key(f.key)) || null;
  }
  function layers(doc, project) {
    const defs = defsOf(project), res = datum(doc, defs).layers, seen = new Set(res.map(l => l.name));
    const add = n => { if (!n || n === "Multi" || WaffleLayers.index(n) >= 0 || seen.has(n)) return; res.push({name: n, kind: / paste$/.test(n) ? "paste" : / mask$/.test(n) ? "mask" : /silk$/i.test(n) ? "legend" : /(^Drill |^Annotation)/.test(n) ? "annotation" : "mechanical", z: null}); seen.add(n); };
    for (const n of ["Outline", "Top mask", "Bottom mask", "Top paste", "Bottom paste", "Silk", "Bottom silk"]) add(n);
    for (const item of doc.items || []) itemLayers(doc, defs, item, add); return res;
  }
  function itemLayers(doc, defs, item, add) {
    const PCB = pcb(); if (item.kind !== "part") { add(WaffleLayers.boardLayer(item)); return; }
    const fp = PCB.readDefinition(defs, item.def, doc, item)?.footprint;
    for (const p of fp?.pads || []) add(WaffleLayers.padLayer(item, p)); for (const s of fp?.shapes || []) add(WaffleLayers.shapeLayer(item, s)); for (const l of PCB.sourceLabels(doc, item) || []) add(l.layer);
  }
  function visitPad(pad, parent, keys, copper, member, defaults, bore, diagnose, substrate) {
    const via = pad.kind === "via", d = pad.drill; if (!(d > 0)) return;
    const PCB = pcb(), VS = Host.get("viaStack"), at = PCB.padCenter(pad, parent); if (!VS && via) throw Error("The via structures are required to resolve via bores");
    const plated = via || PCB.padPlated(pad, parent), through = [keys[0], keys.at(-1)];
    const authored = via || plated && WaffleLayers.padLayer(parent, pad) === "Multi" ? spanOf(pad, keys) : through;
    const [from, to] = authored || [pad.fromLayer ?? through[0], pad.toLayer ?? through[1]], A = copper.get(from), B = copper.get(to);
    const z = authored && A && B ? (from === through[0] && to === through[1] && substrate ? [Math.min(B[0], substrate[0]), Math.max(A[1], substrate[1])] : [B[0], A[1]]) : null;
    if (!z) diagnose(member, "unknown-bore-depth");
    const core = via ? [at] : PCB.padDrillCore(pad, parent, at), cutter = core.length > 1 ? {kind: "slot", centerline: [line(...core)], diameter: d} : {kind: "round", at, diameter: d};
    const ops = via ? VS.drillSpans(pad, keys) : [], treatment = via ? {ipc4761: VS.IPC[pad.ipc4761]?.id || "none", ipcSides: pad.ipcSides ?? null,
      tented: {top: VS.covered(pad, "top") ?? !!defaults?.tentTop, bottom: VS.covered(pad, "bottom") ?? !!defaults?.tentBottom}} : null;
    bore(member, {operation: "primary", plated, cutter, from, to, z, treatment}, {at, endpoints: core.length > 1 ? core : undefined, via, laser: !!ops[0]?.laser, pad, parent});
    const backs = ops.filter(op => op.role === "backdrill");
    for (const back of backs) {
      const stop = copper.get(back.stopLayer), bm = backs.length === 1 ? [...member, "backdrill"] : [...member, "backdrill", back.side];
      const lim = stop && VS.backdrillStop(back, stop), bz = !z || lim == null ? null : back.side === "top" ? [lim, z[1]] : [z[0], lim], phys = bz?.[0] < bz?.[1] ? bz.map(round) : null;
      if (!phys) diagnose(bm, "unknown-backdrill-depth");
      bore(bm, {operation: "backdrill", plated: false, cutter: {kind: "round", at, diameter: back.drill}, from: back.from, to: back.to, z: phys, primary: member}, {at, via, side: back.side, stop: back.stopLayer, stub: back.stubMax, pad, parent});
    }
  }
  function collect({doc, defs, item, layers: occ, copper, defaults, bore, diagnose}) {
    if (!item || !["pad", "via", "part"].includes(item.kind)) return;
    copper ??= new Map(occ.filter(l => l.kind === "copper").map(l => [l.name, l.z]));
    const diel = occ ? occ.filter(l => l.kind === "dielectric" && l.z) : [], sub = diel.length ? [Math.min(...diel.map(l => l.z[0])), Math.max(...diel.map(l => l.z[1]))] : null;
    const keys = [...copper.keys()], emit = (p, parent, m) => visitPad(p, parent, keys, copper, m, defaults, bore, diagnose, sub);
    if (item.kind !== "part") emit(item, null, []); else pcb().readDefinition(defs, item.def, doc, item)?.footprint?.pads?.forEach((p, i) => emit(p, item, ["pad", String(i)]));
  }
  function crossed(contours, builds, rings) {
    let depth = 0;
    for (let i = 0; i < contours.length; i++) { const c = contours[i]; if (!crossing.has(c)) crossing.set(c, G.WaffleGeometry.selfCrossing(rings ? rings[i] : pointsOf(c))); depth = Math.max(depth, crossing.get(c)); }
    return depth > 0 && (depth > 1e-4 || !!builds && !builds(contours));
  }
  function simple(area, builds) {
    if (!area.some(i => crossed([i.outer, ...i.holes], builds))) return area;
    const sz = i => Math.abs(G.WaffleBoardShape.polyArea(polygon(i.outer))), fill = ls => ls.map(l => ({outer: ring(pointsOf(l)), holes: []}));
    return boolean([fill(area.map(i => i.outer)), fill(area.flatMap(i => i.holes))], w => w[0] !== 0 && w[1] === 0).filter(solid).sort((a, b) => sz(b) - sz(a));
  }
  function ringsClear(P, H) {
    if (!H.length) return true; if (P.length < 3 || H.some(p => p.length < 3)) return false;
    const rings = H.map(points => ({points, closed: [...points, points[0]], box: bounds(points)}));
    const sides = G.WaffleSpatial.create(P.map((p, i) => [p, P[(i || P.length) - 1]]), bounds), rest = G.WaffleSpatial.create(rings, r => r.box);
    return rings.every(r => { const near = extend(r.box, 2 * TOL); rest.remove(r); return enters(r.points, P) && !sides.query(near).some(s => meets(r.closed, s)) && !rest.query(near).some(({points, closed}) => meets(r.closed, closed) || enters(points, r.points) || enters(r.points, points)); });
  }
  function profile(contour, cutouts = [], builds) {
    const B = G.WaffleBoardShape, loop = c => Array.isArray(c[0]) ? ring(c) : c;
    let P, H, kept = cutouts;
    if (cutouts.length) {
      P = pointsOf(contour); H = cutouts.map(pointsOf);
      if (H.some(p => p.length < 3)) { kept = cutouts.filter((_, i) => H[i].length >= 3); H = H.filter(p => p.length >= 3); }
    }
    const clear = !kept.length || ringsClear(P, H), plain = !crossed([contour, ...kept], builds, P && [P, ...H]);
    if (clear && plain) return [{outer: loop(contour), holes: kept.map(loop)}];
    const edges = c => loop(c).map(s => s.kind === "arc" && !s.center ? curves().arcEdge(s) : s), loops = [contour, ...kept].map(edges);
    const [outer, ...others] = loops.map(l => ({outer: l, holes: []})), size = a => Math.abs(B.polyArea(polygon(a.outer)));
    return (plain ? carve([outer], loops.slice(1)) : withArcs(boolean([[outer], others], w => w[0] !== 0 && w[1] === 0), loops)).sort((a, b) => size(b) - size(a));
  }
  // The areas a drawn region paints, as board-shape contours. Kept by its shape: one that changes is a new object.
  const painted = new WeakMap();
  function regionAreas(region) {
    if (!painted.has(region)) {
      const contour = loop => loop.flatMap(s => !s.center ? [s] : Math.abs(s.sweep) > 1e-9 ? [{kind: "arc", c: s.center, r: s.radius, start: s.start, end: s.start + s.sweep, ccw: s.sweep > 0}] : []);
      painted.set(region, profile(region.contour, region.cutouts).map(({outer, holes}) => ({outer: contour(outer), holes: holes.map(contour)})));
    }
    return painted.get(region);
  }
  function solid({outer, holes}) {
    const rs = [outer, ...holes].map(polygon), sz = rs.map(p => Math.abs(G.WaffleBoardShape.polyArea(p))), a = sz[0] - sz.slice(1).reduce((s, v) => s + v, 0);
    return a > 1e-6 && 2 * a > 5e-4 * rs.reduce((s, p) => s + p.reduce((l, q, i) => l + Math.hypot(q[0] - p[(i || p.length) - 1][0], q[1] - p[(i || p.length) - 1][1]), 0), 0);
  }
  function split(area, rings) {
    const W = G.WaffleGeometry, cl = p => [...p, p[0]], inside = [], outside = [];
    const cutItems = rings.map(r => { const c = cl(r), b = bounds(r); return {r, closed: c, box: b, ext: extend(b, TOL)}; });
    const box = cutItems.reduce((u, c) => merge(u, c.box), noBounds()), extBox = extend(box, TOL);
    const cutIndex = cutItems.length > 16 ? G.WaffleSpatial.create(cutItems, c => c.ext) : null;
    const cutsNear = b => cutIndex ? cutIndex.query(b) : cutItems;
    const within = p => {
      const [px, py] = p, list = cutsNear([px, py, px, py]);
      for (let i = 0; i < list.length; i++) {
        const c = list[i], b = c.box;
        if (px >= b[0] && px <= b[2] && py >= b[1] && py <= b[3] && W.inRingAt(px, py, c.r)) return true;
      }
      return false;
    };
    const hit = (p, pb) => {
      const list = cutsNear(pb);
      let c = null;
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!overlaps(pb, item.ext)) continue;
        if (W.polylineDistance(c ??= cl(p), item.closed, 2 * TOL) <= TOL) return true;
      }
      return false;
    };
    const enclosesCut = (p, pb) => {
      const list = cutsNear(pb);
      for (let i = 0; i < list.length; i++) {
        const pt = list[i].r[0];
        if (pt[0] >= pb[0] && pt[0] <= pb[2] && pt[1] >= pb[1] && pt[1] <= pb[3] && W.inRingAt(pt[0], pt[1], p)) return true;
      }
      return false;
    };
    const homeLocator = list => {
      const entries = list.map(i => { const pts = polygon(i.outer); return {island: i, pts, box: bounds(pts)}; });
      const idx = entries.length > 16 ? G.WaffleSpatial.create(entries, e => e.box) : null;
      return p => {
        const [px, py] = p, cand = idx ? idx.query([px, py, px, py]) : entries;
        for (let i = 0; i < cand.length; i++) {
          const e = cand[i], b = e.box;
          if (px >= b[0] && px <= b[2] && py >= b[1] && py <= b[3] && W.inRingAt(px, py, e.pts)) return e.island;
        }
        return null;
      };
    };
    const clipA = rings.map(r => ({outer: ring(r), holes: []}));
    for (const island of area) {
      const P = polygon(island.outer), pBox = bounds(P);
      if (!overlaps(pBox, box)) { outside.push(island); continue; }
      const cutH = [], kept = [];
      for (const h of island.holes) {
        const p = polygon(h), hBox = bounds(p);
        (overlaps(hBox, extBox) && (hit(p, hBox) || enclosesCut(p, hBox)) ? cutH : kept).push(h);
      }
      if (!cutH.length && !enclosesCut(P, pBox) && !hit(P, pBox)) { (within(P[0]) ? inside : outside).push(island); continue; }
      const sub = [{outer: island.outer, holes: cutH}], a = boolean([sub, clipA], w => w[0] !== 0 && w[1] !== 0).filter(solid), b = boolean([sub, clipA], w => w[0] !== 0 && w[1] === 0).filter(solid);
      if (!a.length || !b.length) { (a.length ? inside : outside).push(island); continue; }
      if (kept.length) {
        const findIn = homeLocator(a), findOut = homeLocator(b);
        for (const h of kept) {
          const p = polygon(h)[0];
          (within(p) ? findIn(p) : findOut(p))?.holes.push(h);
        }
      }
      inside.push(...a); outside.push(...b);
    }
    return [inside, outside];
  }
  const sameCircle = (a, b) => a.kind === "arc" && b.kind === "arc" && a.radius === b.radius && a.center[0] === b.center[0] && a.center[1] === b.center[1];
  const closedRing = p => [...p, p[0]];
  function rimOf(loop) {
    const [a, b] = loop, disk = loop.length <= 2 && a?.kind === "arc" && Math.abs(a.sweep + (b?.sweep || 0)) === 360 && (!b || sameCircle(a, b));
    if (disk) return {loop, at: a.center, r: a.radius, box: extend([...a.center, ...a.center], a.radius)};
    const points = polygon(loop);
    return {loop, points, box: bounds(points)};
  }
  const covers = ({at, r, points}, p) => r ? Math.hypot(p[0] - at[0], p[1] - at[1]) < r : G.WaffleGeometry.inRingAt(p[0], p[1], points);
  const spotOf = rim => rim.r ? rim.at : rim.points[0];
  const spacing = (p, rim) => rim.r ? Math.abs(Math.hypot(p[0] - rim.at[0], p[1] - rim.at[1]) - rim.r) : G.WaffleGeometry.pointSegmentDistance(p, ...rim.side);
  const CLEAR = 2 * TOL, CLEARED = 4 * CLEAR;
  function cleared(cut, sides) {
    const near = cut.r ? sides.map(s => spacing(cut.at, s)).filter(d => d >= cut.r - CLEAR && d <= cut.r + TOL) : [];
    const r = near.length ? Math.min(...near) - CLEAR : 0;
    return r > TOL ? rimOf(circle(cut.at, r)) : cut;
  }
  function reaches(cut, rim) {
    const W = G.WaffleGeometry;
    if (cut.r && (rim.r || rim.side)) return spacing(cut.at, rim) <= cut.r + TOL;
    const line = rim.side || closedRing(rim.points || polygon(rim.loop));
    return covers(cut, line[0]) || W.polylineDistance(closedRing(cut.points || polygon(cut.loop)), line, 2 * TOL) <= TOL;
  }
  function carve(area, contours) {
    if (!area.length || !contours.length) return area;
    const rawCuts = contours.map(rimOf);
    if (area.length === 1 && !area[0].holes.length && rawCuts.length === 1 && rawCuts[0].r) {
      const o = rimOf(area[0].outer), c = rawCuts[0];
      if (o.r) {
        const d = Math.hypot(o.at[0] - c.at[0], o.at[1] - c.at[1]);
        if (d + o.r <= c.r + TOL) return [];
        if (d + c.r < o.r - CLEAR) return [{outer: area[0].outer, holes: [c.loop]}];
        if (d > o.r + c.r + TOL) return area;
      }
    }
    const index = (list, n = 0) => {
      const boxOf = r => n ? extend(r.box, n) : r.box;
      if (list.length > 24) return G.WaffleSpatial.create(list, boxOf);
      let tree = null, nextOrder = list.length;
      const items = list.map(item => ({item, box: boxOf(item)}));
      return {
        query(b) { if (tree) return tree.query(b); const out = []; for (let i = 0; i < items.length; i++) if (overlaps(items[i].box, b)) out.push(items[i].item); return out; },
        insert(item) { if (tree) return tree.insert(item, nextOrder++); items.push({item, box: boxOf(item)}); nextOrder++; if (items.length > 24) tree = G.WaffleSpatial.create(items.map(e => e.item), boxOf); }
      };
    }, sides = [];
    const bored = index(rawCuts.filter(c => c.r), TOL), gone = o => o.r && bored.query(o.box).some(c => Math.hypot(o.at[0] - c.at[0], o.at[1] - c.at[1]) + o.r <= c.r + TOL);
    const rims = area.map(({outer, holes}) => [outer, ...holes].map(rimOf)).filter(([outer]) => !gone(outer));
    for (const island of rims) for (const rim of island) {
      rim.island = island;
      if (rim.r) sides.push({...rim, rim});
      else rim.points.forEach((p, i, all) => { const side = [p, all[(i + 1) % all.length]]; sides.push({side, rim, box: bounds(side)}); });
    }
    const edges = index(sides, TOL), cuts = rawCuts.map(c => cleared(c, edges.query(c.box))), near = index(cuts, TOL);
    const met = new Map(), meet = (a, b) => { if (met.has(a)) met.get(a).add(b); else met.set(a, new Set([b])); };
    for (const cut of cuts) for (const {rim, ...side} of edges.query(cut.box)) if (!met.get(cut)?.has(rim) && reaches(cut, side)) { meet(cut, rim); meet(rim, cut); }
    const free = rims.flat().filter(r => !met.has(r)), voids = free.filter(r => r !== r.island[0]), seen = new Set(), homes = index([]), out = [];
    const home = rim => { const h = {...rim, own: index([]), area: {outer: rim.loop, holes: []}}; out.push(h.area); homes.insert(h); };
    free.filter(r => r === r.island[0]).forEach(home);
    for (const cut of cuts) {
      if (seen.has(cut)) continue;
      const group = [cut]; seen.add(cut);
      for (const a of group) for (const b of a.island ? met.get(a) : [...met.get(a) || [], ...near.query(a.box)])
        if (!seen.has(b) && (b.island || a.island || reaches(a, b) || reaches(b, a))) { seen.add(b); group.push(b); }
      if (group.length === 1) { voids.push(cut); continue; }
      const edge = group.filter(r => r.island), loops = group.map(r => r.loop), cutter = group.filter(r => !r.island).map(r => ({outer: r.loop, holes: []}));
      const own = edge.map(r => { const [outer] = areaRings([{outer: r.loop, holes: []}]); return r === r.island[0] ? outer : outer.slice().reverse(); });
      const resolve = keep => withArcs(overlay([own, areaRings(cutter)], keep), loops);
      const inGroup = edge.length ? new Set(group) : null;
      if (inGroup && edge.every(r => inGroup.has(r.island[0]))) for (const {outer, holes} of resolve(w => w[0] > 0 && w[1] === 0)) { home(rimOf(outer)); voids.push(...holes.map(rimOf)); }
      else voids.push(...resolve(w => w[0] < 0 || w[1] !== 0).map(({outer, holes}) => ({...rimOf(outer), islands: holes})));
    }
    const size = ({box}) => (box[2] - box[0]) * (box[3] - box[1]), order = new Map(voids.map((v, i) => [v.loop, i]));
    for (const hole of [...voids].sort((a, b) => size(b) - size(a))) {
      const p = spotOf(hole), at = [...p, ...p], into = homes.query(at).find(h => covers(h, p) && !h.own.query(at).some(o => covers(o, p)));
      if (!into) continue;
      into.area.holes.push(hole.loop); into.own.insert(hole);
      hole.islands?.forEach(loop => home(rimOf(loop)));
    }
    for (const {holes} of out) holes.sort((a, b) => order.get(a) - order.get(b));
    return out;
  }
  function withArcs(area, loops) {
    area = area.filter(solid);
    if (!area.length) return [];
    const slack = 2e-6, {pointSegmentDistance, selfCrossing} = G.WaffleGeometry, arcs = [];
    for (const loop of loops) for (const a of loop) if (a.kind === "arc") {
      const r0 = Math.max(0, a.radius - TOL - slack), r1 = a.radius + slack;
      arcs.push({arc: a, cx: a.center[0], cy: a.center[1], r0: r0 * r0, r1: r1 * r1, chords: null});
    }
    if (!arcs.length) return area;
    const arcTree = arcs.length > 16 && G.WaffleSpatial?.create
      ? G.WaffleSpatial.create(arcs, e => { const r = e.arc.radius + slack; return [e.cx - r, e.cy - r, e.cx + r, e.cy + r]; })
      : null;
    const angle = (c, p) => Math.atan2(c[1] - p[1], p[0] - c[0]) * 180 / Math.PI, gap = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
    const arcChords = entry => {
      if (entry.chords) return entry.chords;
      const pts = curves().project([entry.arc], TOL), list = [];
      for (let i = 1; i < pts.length; i++) list.push([pts[i - 1], pts[i],
        Math.min(pts[i - 1][0], pts[i][0]) - slack, Math.min(pts[i - 1][1], pts[i][1]) - slack,
        Math.max(pts[i - 1][0], pts[i][0]) + slack, Math.max(pts[i - 1][1], pts[i][1]) + slack]);
      const span = Math.abs(entry.arc.sweep), r = entry.arc.radius;
      const expected = span > 0 ? Math.max(1, Math.ceil(span / Math.min(90, 4 * Math.asin(Math.sqrt(Math.min(1, TOL / (2 * r)))) * 180 / Math.PI))) : 0;
      if (list.length > 8 && list.length === expected && span <= 360 + 1e-9 && r > 2 * (TOL + slack)) {
        entry.step = span / list.length;
        entry.span = span;
        entry.sign = entry.arc.sweep >= 0 ? 1 : -1;
        entry.tolAng = (slack / Math.max(r - TOL - slack, 1e-6)) * (180 / Math.PI) + 1e-4;
      }
      return (entry.chords = list);
    };
    const chordHit = (c, a, b, x0, y0, x1, y1) => c[2] <= x1 && c[4] >= x0 && c[3] <= y1 && c[5] >= y0 &&
      pointSegmentDistance(a, c[0], c[1]) <= slack && pointSegmentDistance(b, c[0], c[1]) <= slack;
    const arcOf = ({a, b}) => {
      const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]), x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
      const candidates = arcTree ? arcTree.query([x0 - slack, y0 - slack, x1 + slack, y1 + slack]) : arcs;
      for (let i = 0; i < candidates.length; i++) {
        const e = candidates[i], da = (a[0] - e.cx) ** 2 + (a[1] - e.cy) ** 2;
        if (da < e.r0 || da > e.r1) continue;
        const db = (b[0] - e.cx) ** 2 + (b[1] - e.cy) ** 2;
        if (db < e.r0 || db > e.r1) continue;
        const list = arcChords(e);
        if (e.step) {
          const raw = (((angle(e.arc.center, a) - e.arc.start) * e.sign) % 360 + 360) % 360, tol = e.tolAng;
          const prog = raw >= 360 - tol ? raw - 360 : raw, n = list.length;
          if (prog > e.span + tol) continue;
          const lo = Math.max(0, Math.floor((prog - tol) / e.step)), hi = Math.min(n - 1, Math.floor((prog + tol) / e.step));
          for (let k = lo; k <= hi; k++) if (chordHit(list[k], a, b, x0, y0, x1, y1)) return e.arc;
          if (e.span >= 360 - tol) {
            if (lo === 0 && chordHit(list[n - 1], a, b, x0, y0, x1, y1)) return e.arc;
            if (hi === n - 1 && chordHit(list[0], a, b, x0, y0, x1, y1)) return e.arc;
          }
          continue;
        }
        for (let k = 0; k < list.length; k++) if (chordHit(list[k], a, b, x0, y0, x1, y1)) return e.arc;
      }
      return undefined;
    };
    const turn = (c, p, q) => { const d = angle(c, q) - angle(c, p); return d - 360 * Math.round(d / 360); };
    const onto = ({center: c, radius}, p) => c.map((v, k) => v + (p[k] - v) * radius / gap(p, c));
    function corner(A, B, p) {
      const d = gap(A.center, B.center), t = (d * d + A.radius ** 2 - B.radius ** 2) / (2 * d), h = Math.sqrt(A.radius ** 2 - t * t), [ux, uy] = [0, 1].map(k => (B.center[k] - A.center[k]) / d);
      return [h, -h].map(h => [A.center[0] + t * ux - h * uy, A.center[1] + t * uy + h * ux]).filter(q => gap(q, p) <= 100 * TOL).sort((q, r) => gap(q, p) - gap(r, p))[0];
    }
    function restored(edges) {
      const own = edges.map(arcOf), same = (a, b) => a === b || !!a && !!b && sameCircle(a, b), first = own.findIndex((arc, i) => !same(arc, own.at(i - 1)));
      if (first < 0) return own[0] ? circle(own[0].center, own[0].radius) : edges;
      const runs = [];
      for (let k = 0; k < edges.length; k++) {
        const i = (first + k) % edges.length, last = runs.at(-1);
        if (own[i] && last && same(own[i], last.arc)) last.points.push(edges[i].b); else runs.push({arc: own[i], points: [edges[i].a, edges[i].b]});
      }
      const joint = (own, other, p) => own && other ? corner(own, other, p) || onto(own, p) : own || other ? onto(own || other, p) : p;
      return runs.map(({arc: own, points}, i) => {
        const p = points[0], q = points.at(-1), a = joint(own, runs.at(i - 1).arc, p), b = joint(own, runs[(i + 1) % runs.length].arc, q);
        if (!own) return line(a, b);
        const c = own.center;
        return arc(c, own.radius, angle(c, a), points.slice(1).reduce((sum, v, k) => sum + turn(c, points[k], v), turn(c, a, p) + turn(c, q, b)));
      });
    }
    const {polyArea, pointAt} = G.WaffleBoardShape, end = (e, last) => e.kind === "line" ? last ? e.b : e.a : pointAt(e.center, e.radius, e.start + (last ? e.sweep : 0));
    function sound(edges) {
      const loop = restored(edges);
      if (loop === edges || loop.length === 2 && sameCircle(...loop)) return loop;
      if (loop.some((e, i) => gap(end(loop.at(i - 1), true), end(e)) > slack)) return edges;
      const way = Math.sign(polyArea(polygon(edges)));
      return [TOL / 10, TOL / 2].every(tol => {
        const points = curves().project(loop, tol, {closed: true}).slice(0, -1);
        return polyArea(points) * way > 0 && !(selfCrossing(points) > 1e-7);
      }) ? loop : edges;
    }
    return area.map(({outer, holes}) => ({outer: sound(outer), holes: holes.filter(h => solid({outer: h, holes: []})).map(sound)}));
  }
  function subtract(area, entries) {
    if (!area.length || !entries.length) return area;
    const rm = new Map(), sep = [];
    for (const e of entries) { const c = e.bore.cutter; if (c.kind === "round") { const k = c.at.join(","); if (!(rm.get(k)?.bore.cutter.diameter >= c.diameter)) rm.set(k, e); } else sep.push(e); }
    return carve(area, [...rm.values(), ...sep].flatMap(e => cutterArea(e.bore).map(i => i.outer)));
  }
  function slice(area, index, z) {
    if (!area.length || !z) return [];
    const entries = index.query(areaBox(area)).filter(({bore}) => overlapsZ(bore.z, z)), bs = new Set(z);
    for (const {bore} of entries) for (const d of bore.z) if (z[0] + EPS < d && d < z[1] - EPS) bs.add(d);
    const lv = [...bs].sort((a, b) => a - b);
    return lv.slice(1).map((top, i) => { const iv = [lv[i], top]; return {area: subtract(area, entries.filter(({bore}) => overlapsZ(bore.z, iv))), z: iv}; });
  }
  function featureArea(feature, bores, stage, {layers: occ, index} = {}) {
    const area = filmArea(feature), l = stage === "finished" && occ?.find(x => x.name === feature.key.layer); return l?.kind === "copper" ? clip(area, index || cutterIndex(bores), l.z) : area;
  }
  function compose(features) {
    const parts = [...features].map(f => { const area = filmArea(f); return {area, box: areaBox(area), positive: f.polarity !== "clear"}; }).filter(p => p.area.length);
    if (parts.length < 2) return parts[0]?.positive ? parts[0].area : [];
    const index = G.WaffleSpatial.create(parts, p => p.box), seen = new Set(), pos = new Map(parts.map((p, i) => [p, i]));
    return parts.flatMap(seed => {
      if (seen.has(seed)) return [];
      const conn = [seed]; seen.add(seed); for (const p of conn) for (const near of index.query(p.box)) if (!seen.has(near)) { seen.add(near); conn.push(near); }
      if (conn.length === 1) return seed.positive ? seed.area : [];
      conn.sort((a, b) => pos.get(a) - pos.get(b));
      return boolean(conn.map(p => p.area), w => { for (let i = w.length - 1; i >= 0; i--) if (w[i] !== 0) return conn[i].positive; return false; });
    });
  }
  function layerArea(features, bores, name, stage, box, z, {layers: occ, index} = {}) {
    let area = compose([...features].filter(f => f.key.layer === name && (!box || !f.bounds || overlaps(f.bounds, box))));
    if (box && area.length && !strictlyContains(box, areaBox(area))) { const [a, b, c, d] = box; area = boolean([area, [{outer: ring([[a, b], [c, b], [c, d], [a, d]]), holes: []}]], w => w[0] !== 0 && w[1] !== 0); }
    const l = occ?.find(x => x.name === name); return stage === "finished" && (l?.kind === "copper" || l?.kind === "dielectric") ? clip(area, index || cutterIndex(bores), Number.isFinite(z) ? [z, z] : l.z) : area;
  }
  return Object.freeze({datum, frame, layers, itemLayers, defsOf, copperLayers, collect, spanOf, visitPad, featureArea, layerArea, datumFromLayers, cutterArea, cutterBounds, cutterIndex, clip, slice, overlapsZ, cutoutsClear, profile, regionAreas, simple, crossed, places, drillOf, split, carve, pointsOf, CLEARED, filmPieces: f => filmArea(f, true)});
})();
