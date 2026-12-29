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
  const G = globalThis, Host = G.WaffleKernelHost, TOL = .001, EPS = 1e-8;
  const pcb = () => G.WaffleResolvedLand;
  const curves = () => G.WaffleGeometryCurves;
  const line = (a, b) => ({kind: "line", a, b});
  const arc = (center, radius, start, sweep) => ({kind: "arc", center, radius, start, sweep});
  const ring = points => points.map((p, i) => line(p, points[(i + 1) % points.length]));
  const circle = (at, r) => [arc(at, r, 0, 180), arc(at, r, 180, 180)];
  const round = n => Math.round(n * 1e9) / 1e9 + 0;
  const defsOf = project => new Map((project?.library || []).map(d => [d.id, d]));

  function datum(doc, defs) {
    const S = Host.get("stackup");
    if (!S) throw Error("WaffleStackup is required to resolve board geometry");
    const stored = S.stored(doc), stack = stored || S.derive(doc, defs);
    const valid = doc.stackup == null || !!stored;
    const depths = S.layerDepths(stack), dielectric = depths.filter(p => p.row.type === "Dielectric");
    const origin = dielectric.at(-1)?.end, top = dielectric[0]?.z;
    const resolved = valid && origin > top;
    const topCopper = stack.layers.findIndex(S.isCopper);
    const layers = depths.map(({row, z, end}, i) => {
      const kind = S.isCopper(row) ? "copper" : row.type === "Dielectric" ? "dielectric"
        : row.type === "Solder Mask" ? "mask" : row.type === "Overlay" ? "legend" : "mechanical";
      const side = i > topCopper ? "Bottom" : "Top";
      const name = row.key || (kind === "mask" ? side + " mask" : kind === "legend"
        ? side === "Bottom" ? "Bottom silk" : "Silk" : row.name);
      return {name, kind, z: resolved ? [round(origin - end), round(origin - z)] : null};
    });
    return datumFromLayers(layers, S.thickness(doc, defs, stack));
  }
  function datumFromLayers(layers, nominal) {
    const physical = layers.filter(row => row.z), dielectric = physical.filter(row => row.kind === "dielectric");
    const copper = new Map(layers.filter(row => row.kind === "copper").map(row => [row.name, row.z]));
    const substrate = dielectric.length ? [0, Math.max(...dielectric.map(row => row.z[1]))] : null;
    const top = physical.length ? Math.max(...physical.map(row => row.z[1])) : 0;
    nominal ??= physical.length ? top - Math.min(...physical.map(row => row.z[0])) : 0;
    return {layers, copper, nominal, substrate, top};
  }
  // Where the heights of a flex board differ from place to place, in the frame of datum(): z = 0 is the bottom of the
  // main stack's lowest dielectric, top is the top of the main stack, so a resolved depth d (rigid-flex.js) is at top - d.
  // R is the board's resolved regions (WaffleRigidFlex.regionsResolved). Null on a board without flex. A stack: {id, flex, copper (key -> z), body (its dielectrics' z), foil {Top, Bottom}
  // (the key of the copper on each face of the body), z (body and copper), regions}.
  // at(p) is the stack at a point, the nearest region's off them all, for what lies on the board; hole(p) that of a hole
  // centred there: in no region the stack the board is made with (R.made), which is where the films plot its lands.
  function places(R, {top, copper, substrate}) {
    if (!substrate || !R?.flexBoard) return null;
    const W = G.WaffleGeometry, up = (z0, z1) => [round(top - z1), round(top - z0)], stacks = new Map(), stackOf = new Map();
    // The layers that make the body: the dielectrics, or in a stack without any, such as one copper layer between two
    // coverlays, the films between its copper layers, else those under its copper, else those over it. A stack that
    // lies turned over (rigid-flex.js stackFacts) has the same body, so there those over it come first.
    const baseOf = r => {
      const d = r.layers.filter(l => l.type === "Dielectric"), cu = r.layers.filter(l => r.copper.includes(l.key));
      if (d.length || !cu.length) return d;
      const film = r.layers.filter(l => (l.type === "Coverlay" || l.type === "Adhesive") && l.z1 > l.z0), first = cu[0], last = cu.at(-1);
      const under = l => l.z0 >= last.z1, over = l => l.z1 <= first.z0;
      return [l => l.z0 >= first.z1 && l.z1 <= last.z0, ...(r.turned ? [over, under] : [under, over])].map(at => film.filter(at)).find(list => list.length) || d;
    };
    const stack = (id, flex, cover, keys, body) => {
      const all = [body, ...keys.values()].filter(Boolean), order = [...keys.keys()], first = order[0], last = order.at(-1);
      const foil = {Top: keys.get(first)?.[1] > body[1] ? first : null, Bottom: keys.get(last)?.[0] < body[0] ? last : null};
      return {id, flex, cover, copper: keys, body, foil, z: [Math.min(...all.map(z => z[0])), Math.max(...all.map(z => z[1]))], regions: []};
    };
    for (const r of R.regions) {
      let s = stacks.get(r.stack);
      if (!s) {
        const main = r.stack === "main", d = baseOf(r);
        const keys = main ? copper : new Map(r.layers.filter(l => r.copper.includes(l.key)).map(l => [l.key, up(l.z0, l.z1)]));
        stacks.set(r.stack, s = stack(r.stack, r.flex, r.coverColor, keys, main ? substrate : d.length ? up(d[0].z0, d.at(-1).z1) : up(r.zTop, r.zBottom)));
      }
      s.regions.push(r); stackOf.set(r, s);
    }
    const list = [...stacks.values()];
    // A point off the board belongs to the nearest region.
    const away = (p, r) => r.points.reduce((d, a, i) => Math.min(d, W.pointSegmentDistance(p, a, r.points[(i + 1) % r.points.length])), Infinity);
    const regionAt = p => R.regionAt(p) || R.regions.reduce(([best, d], r) => { const e = away(p, r); return e < d ? [r, e] : [best, d]; }, [R.regions[0], Infinity])[0];
    const at = p => list.length === 1 ? list[0] : stackOf.get(regionAt(p));
    const made = stacks.get(R.made) || stack("main", false, undefined, copper, substrate);
    const hole = p => stackOf.get(R.regionAt(p)) || made;
    const stiffeners = R.stiffeners.map(s => ({side: s.side, points: s.points, box: s.box, z: up(s.z0, s.z1)}));
    // The outer face of the stiffeners over a point, or null.
    function stiffened(side, [x, y]) {
      const faces = stiffeners.filter(s => s.side === side && x >= s.box[0] && x <= s.box[2] && y >= s.box[1] && y <= s.box[3] && W.inRingAt(x, y, s.points)).map(s => s.z);
      return !faces.length ? null : side === "Top" ? Math.max(...faces.map(z => z[1])) : Math.min(...faces.map(z => z[0]));
    }
    let edges = null, asked = null, height = null, flat = false;
    const same = (a, b) => a === b || a && b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
    // An area cut where a layer changes height: [{area, z}] with z = heightOf(stack), null where that stack has no such layer.
    // z is [z0, z1] and may end with what else to tell apart, such as the colour over it. drill: the centre of the hole
    // whose land the area is; in no region the land is whole, in the stack of hole().
    function cut(area, heightOf, drill = null) {
      if (drill && !R.regionAt(drill)) return [{area, z: heightOf(hole(drill)) || null}];
      // A layer's shapes come one after the other with the same heightOf.
      if (heightOf !== asked) {
        height = new Map(list.map(s => [s, heightOf(s) || null])); asked = heightOf;
        flat = list.every(s => same(height.get(s), height.get(list[0])));
      }
      if (flat) return [{area, z: height.get(list[0])}];
      edges ??= G.WaffleSpatial.create(R.regions.flatMap(r => r.points.map((a, i) => ({stack: stackOf.get(r), box: bounds([a, r.points[(i + 1) % r.points.length]])}))), e => e.box);
      const out = new Map(), add = (s, islands) => { if (islands.length) out.set(s, [...(out.get(s) || []), ...islands]); };
      for (const island of area) {
        const near = [...new Set(edges.query(extend(edgeBox(island.outer), TOL)).map(e => e.stack))];
        let rest = [island];
        if (near.some(s => !same(height.get(s), height.get(near[0])))) for (const s of near) {
          const [inside, outside] = split(rest, s.regions.map(r => r.points));
          add(s, inside); rest = outside;
        }
        for (const piece of rest) add(at(curves().project([piece.outer[0]], TOL, {maxSegments: 1})[0]), [piece]);
      }
      return [...out].map(([s, islands]) => ({area: islands, z: height.get(s)}));
    }
    return {split: R.split, list, at, hole, stiffened, cut};
  }
  // The centre of the hole of each land of a geometry view, by the land's feature: a function that answers null for any
  // other feature.
  function drillOf(view) {
    const key = ({owner, member}) => JSON.stringify([owner, member]), centres = new Map();
    for (const {key: k, cutter: c} of view.bores()) {
      const line = c.kind === "slot" && c.centerline[0];
      centres.set(key(k), line ? line.a.map((v, i) => (v + line.b[i]) / 2) : c.at);
    }
    return feature => feature?.key.role === "land" && centres.get(key(feature.key)) || null;
  }
  function layers(doc, project) {
    const defs = defsOf(project), result = datum(doc, defs).layers;
    const seen = new Set(result.map(layer => layer.name));
    function add(name) {
      if (!name || name === "Multi" || WaffleLayers.index(name) >= 0 || seen.has(name)) return;
      const kind = / paste$/.test(name) ? "paste" : / mask$/.test(name) ? "mask" : /silk$/i.test(name) ? "legend"
        : /(^Drill |^Annotation)/.test(name) ? "annotation" : "mechanical";
      result.push({name, kind, z: null});
      seen.add(name);
    }
    for (const name of ["Outline", "Top mask", "Bottom mask", "Top paste", "Bottom paste", "Silk", "Bottom silk"]) add(name);
    for (const item of doc.items || []) itemLayers(doc, defs, item, add);
    return result;
  }
  // The layer names one object draws on, as layers() meets them (add may be given a name more than
  // once, and names layers() leaves out: Multi, copper, the fixed ones).
  function itemLayers(doc, defs, item, add) {
    const PCB = pcb();
    if (item.kind !== "part") { add(WaffleLayers.boardLayer(item)); return; }
    const footprint = PCB.readDefinition(defs, item.def, doc, item)?.footprint;
    for (const pad of footprint?.pads || []) add(WaffleLayers.padLayer(item, pad));
    for (const shape of footprint?.shapes || []) add(WaffleLayers.shapeLayer(item, shape));
    for (const label of PCB.sourceLabels(doc, item) || []) add(label.layer);
  }
  const copperLayers = rows => rows.filter(row => row.kind === "copper").map(row => row.name);
  const overlapsZ = (span, z) => span && z && (z[0] === z[1]
    ? span[0] - EPS <= z[0] && span[1] + EPS >= z[1]
    : span[0] + EPS < z[1] && span[1] - EPS > z[0]);

  function spanOf(item, keys) {
    return WaffleLayers.copperSpan(item, key => keys.indexOf(key), keys.length - 1)?.map(i => keys[i]) ?? null;
  }

  // Source board coordinates. The resolver rebases the owner and transforms the cutter for each panel occurrence.
  // Plot metadata is a separate callback argument and does not enter the public Bore.
  function visitPad(pad, parent, keys, copper, member, defaults, bore, diagnose, substrate) {
    const via = pad.kind === "via", d = pad.drill;
    if (!(d > 0)) return;
    const PCB = pcb(), VS = Host.get("viaStack"), at = PCB.padCenter(pad, parent);
    if (!VS && via) throw Error("WaffleViaStack is required to resolve via bores");
    const plated = via || PCB.padPlated(pad, parent);
    const through = [keys[0], keys.at(-1)];
    const authored = via || plated && WaffleLayers.padLayer(parent, pad) === "Multi" ? spanOf(pad, keys) : through;
    const [from, to] = authored || [pad.fromLayer ?? through[0], pad.toLayer ?? through[1]];
    const A = copper.get(from), B = copper.get(to);
    const full = authored && from === through[0] && to === through[1];
    const z = authored && A && B ? (full && substrate ? [Math.min(B[0], substrate[0]), Math.max(A[1], substrate[1])] : [B[0], A[1]]) : null;
    if (!z) diagnose(member, "unknown-bore-depth");
    const core = via ? [at] : PCB.padDrillCore(pad, parent, at);
    const cutter = core.length > 1 ? {kind: "slot", centerline: [line(...core)], diameter: d}
      : {kind: "round", at, diameter: d};
    const operations = via ? VS.drillSpans(pad, keys) : [];
    const treatment = via ? {ipc4761: VS.IPC[pad.ipc4761]?.id || "none", ipcSides: pad.ipcSides ?? null,
      tented: {top: VS.covered(pad, "top") ?? !!defaults?.tentTop, bottom: VS.covered(pad, "bottom") ?? !!defaults?.tentBottom}} : null;
    bore(member, {operation: "primary", plated, cutter, from, to, z, treatment},
      {at, endpoints: core.length > 1 ? core : undefined, via, laser: !!operations[0]?.laser, pad, parent});
    const backs = operations.filter(op => op.role === "backdrill");
    for (const back of backs) {
      const stop = copper.get(back.stopLayer), backMember = backs.length === 1 ? [...member, "backdrill"] : [...member, "backdrill", back.side];
      const limit = stop && VS.backdrillStop(back, stop);
      const backZ = !z || limit == null ? null : back.side === "top" ? [limit, z[1]] : [z[0], limit];
      const physical = backZ?.[0] < backZ?.[1] ? backZ.map(round) : null;
      if (!physical) diagnose(backMember, "unknown-backdrill-depth");
      bore(backMember, {operation: "backdrill", plated: false, cutter: {kind: "round", at, diameter: back.drill},
        from: back.from, to: back.to, z: physical, primary: member}, {at, via, side: back.side, stop: back.stopLayer, stub: back.stubMax, pad, parent});
    }
  }

  function collect({doc, defs, item, layers: occupied, copper, defaults, bore, diagnose}) {
    if (!item || !["pad", "via", "part"].includes(item.kind)) return;
    copper ??= new Map(occupied.filter(layer => layer.kind === "copper").map(layer => [layer.name, layer.z]));
    const dielectrics = occupied ? occupied.filter(layer => layer.kind === "dielectric" && layer.z) : [];
    const substrate = dielectrics.length ? [Math.min(...dielectrics.map(l => l.z[0])), Math.max(...dielectrics.map(l => l.z[1]))] : null;
    const keys = [...copper.keys()];
    const emit = (pad, parent, member) => visitPad(pad, parent, keys, copper, member, defaults, bore, diagnose, substrate);
    if (item.kind === "pad" || item.kind === "via") emit(item, null, []);
    else if (item.kind === "part") {
      const pads = pcb().readDefinition(defs, item.def, doc, item)?.footprint?.pads;
      pads?.forEach((pad, i) => emit(pad, item, ["pad", String(i)]));
    }
  }

  const bounds = points => points.reduce(([x0, y0, x1, y1], [x, y]) =>
    [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)], [Infinity, Infinity, -Infinity, -Infinity]);
  const merge = ([a,b,c,d], [e,f,g,h]) => [Math.min(a,e), Math.min(b,f), Math.max(c,g), Math.max(d,h)];
  const overlaps = (a, b) => G.WaffleSpatial.overlaps(a, b);
  const strictlyContains = (a, b) => a[0] < b[0] && a[1] < b[1] && a[2] > b[2] && a[3] > b[3];
  const extend = (box, n) => [box[0] - n, box[1] - n, box[2] + n, box[3] + n];
  const noBounds = () => [Infinity, Infinity, -Infinity, -Infinity];
  function edgeBox(edges) {
    const {edgeBounds} = curves(), box = noBounds();
    for (const edge of edges) edgeBounds(edge, box);
    return box;
  }
  const areaBox = area => area.reduce((box, island) => merge(box, edgeBox(island.outer)), noBounds());
  function cutterBounds(bore) {
    const {cutter: c} = bore;
    return extend(c.kind === "round" ? [...c.at, ...c.at] : edgeBox(c.centerline), c.diameter / 2);
  }
  function cutterArea({cutter}) {
    return cutter.kind === "round" ? [{outer: circle(cutter.at, cutter.diameter / 2), holes: []}]
      : curves().strokeOutline({kind: "stroke", centerline: cutter.centerline, width: cutter.diameter}, TOL);
  }
  const filmArea = ({ink}, separate = false) => ink.kind === "region" ? ink.islands : ink.kind === "flash"
    ? curves().placeArea(ink.aperture, curves().flashFrame(ink)) : separate ? curves().strokePieces(ink, TOL) : curves().strokeOutline(ink, TOL);

  const polygons = new WeakMap();
  function polygon(loop) {
    if (!polygons.has(loop)) polygons.set(loop, curves().project(loop, TOL, {closed: true}).slice(0, -1));
    return polygons.get(loop);
  }
  function areaRings(area) {
    const directed = (points, sign) => G.WaffleBoardShape.polyArea(points) * sign > 0 ? points : points.slice().reverse();
    return area.flatMap(i => [directed(polygon(i.outer), 1), ...i.holes.map(h => directed(polygon(h), -1))]);
  }
  function boolean(areas, keep) {
    return G.WafflePolygonOverlay.boolean(areas.map(areaRings), keep, 1e7)
      .map(({outline, holes}) => ({outer: ring(outline), holes: holes.map(ring)}));
  }
  // The corners of a contour: a ring of points, a board-shape contour or edges.
  const pointsOf = c => Array.isArray(c[0]) ? c : c.some(s => s.kind === "arc" && s.center) ? polygon(c) : G.WaffleBoardShape.flattenContour(c, TOL);
  // Does an area, whose contours are given, need resolving because one crosses itself? Some imported outlines do, by
  // micrometres where two edges meet. A crossing finer than 0.1 um that the caller can build all the same stays exact.
  const crossing = new WeakMap();
  function crossed(contours, builds, rings) {
    let depth = 0;
    for (let i = 0; i < contours.length; i++) {
      const c = contours[i];
      if (!crossing.has(c)) crossing.set(c, G.WaffleGeometry.selfCrossing(rings ? rings[i] : pointsOf(c)));
      depth = Math.max(depth, crossing.get(c));
    }
    return depth > 0 && (depth > 1e-4 || !!builds && !builds(contours));
  }
  // An area whose contours cross themselves as all the ground they go round, the largest part first; any other as it is.
  function simple(area, builds) {
    if (!area.some(i => crossed([i.outer, ...i.holes], builds))) return area;
    const size = i => Math.abs(G.WaffleBoardShape.polyArea(polygon(i.outer))), filled = loops => loops.map(l => ({outer: ring(pointsOf(l)), holes: []}));
    return boolean([filled(area.map(i => i.outer)), filled(area.flatMap(i => i.holes))], w => w[0] !== 0 && w[1] === 0).filter(solid).sort((a, b) => size(b) - size(a));
  }
  const enters = (a, b) => G.WaffleGeometry.inRingAt(a[0][0], a[0][1], b);
  const meets = (a, b) => G.WaffleGeometry.polylineDistance(a, b, 3 * TOL) <= 2 * TOL;
  function ringsClear(P, H) {
    if (!H.length) return true;
    if (P.length < 3 || H.some(p => p.length < 3)) return false;
    const rings = H.map(points => ({points, closed: [...points, points[0]], box: bounds(points)}));
    const sides = G.WaffleSpatial.create(P.map((p, i) => [p, P[(i || P.length) - 1]]), bounds), rest = G.WaffleSpatial.create(rings, r => r.box);
    return rings.every(r => {
      const near = extend(r.box, 2 * TOL);
      rest.remove(r);
      return enters(r.points, P) && !sides.query(near).some(side => meets(r.closed, side)) &&
        !rest.query(near).some(({points, closed}) => meets(r.closed, closed) || enters(points, r.points) || enters(r.points, points));
    });
  }
  // Whether the cutouts of a contour lie inside it and apart: none meets the contour or another cutout, or lies inside one.
  function cutoutsClear(contour, cutouts) {
    return !cutouts?.length || ringsClear(pointsOf(contour), cutouts.map(pointsOf));
  }
  // The board's material, or a drawn region's: its outline less its cutouts, as areas [{outer, holes}], the largest
  // first. Cutouts inside the outline and apart keep their exact contours; one that meets the edge (a notch) or another
  // cutout is merged by the boolean (as subtract does). Loops are board-shape contours or point rings.
  function profile(contour, cutouts = [], builds) {
    const B = G.WaffleBoardShape, loop = c => Array.isArray(c[0]) ? ring(c) : c;
    let P, H, kept = cutouts;
    if (cutouts.length) {
      P = pointsOf(contour); H = cutouts.map(pointsOf);
      if (H.some(p => p.length < 3)) {
        kept = cutouts.filter((_, i) => H[i].length >= 3);
        H = H.filter(p => p.length >= 3);
      }
    }
    const clear = !kept.length || ringsClear(P, H);
    if (clear && !crossed([contour, ...kept], builds, P && [P, ...H])) return [{outer: loop(contour), holes: kept.map(loop)}];
    P ??= pointsOf(contour); H ??= [];
    const directed = p => B.polyArea(p) > 0 ? p : p.slice().reverse(), size = a => Math.abs(B.polyArea(a.outline));
    return G.WafflePolygonOverlay.boolean([[directed(P)], H.map(directed)], w => w[0] !== 0 && w[1] === 0, 1e7)
      .sort((a, b) => size(b) - size(a)).map(({outline, holes}) => ({outer: ring(outline), holes: holes.map(ring)}));
  }
  // Not a sliver of the boolean's rounding: over 1e-6 mm2 and wider than half a micrometre.
  function solid({outer, holes}) {
    const rings = [outer, ...holes].map(polygon), size = rings.map(p => Math.abs(G.WaffleBoardShape.polyArea(p)));
    const a = size[0] - size.slice(1).reduce((s, v) => s + v, 0);
    return a > 1e-6 && 2 * a > 5e-4 * rings.reduce((s, p) => s + p.reduce((l, q, i) => l + Math.hypot(q[0] - p[(i || p.length) - 1][0], q[1] - p[(i || p.length) - 1][1]), 0), 0);
  }
  // An area cut by closed point rings: [the part inside them, the part outside]. Contours the cut does not touch stay exact.
  function split(area, rings) {
    const W = G.WaffleGeometry, closed = p => [...p, p[0]], cuts = rings.map(closed), box = bounds(rings.flat()), inside = [], outside = [];
    const within = (p, list) => list.some(r => W.inRingAt(p[0], p[1], r));
    const meets = p => { const c = closed(p); return cuts.some(r => W.polylineDistance(c, r) <= TOL); };
    const clip = rings.map(r => ({outer: ring(r), holes: []}));
    for (const island of area) {
      const P = polygon(island.outer);
      if (!overlaps(bounds(P), box)) { outside.push(island); continue; }
      const cutHoles = [], kept = [];
      for (const h of island.holes) { const p = polygon(h); (meets(p) || rings.some(r => W.inRingAt(r[0][0], r[0][1], p)) ? cutHoles : kept).push(h); }
      if (!cutHoles.length && !rings.some(r => W.inRingAt(r[0][0], r[0][1], P)) && !meets(P)) { (within(P[0], rings) ? inside : outside).push(island); continue; }
      const subject = [{outer: island.outer, holes: cutHoles}];
      const a = boolean([subject, clip], w => w[0] !== 0 && w[1] !== 0).filter(solid), b = boolean([subject, clip], w => w[0] !== 0 && w[1] === 0).filter(solid);
      if (!a.length || !b.length) { (a.length ? inside : outside).push(island); continue; }
      for (const h of kept) {
        const p = polygon(h)[0];
        (within(p, rings) ? a : b).find(i => W.inRingAt(p[0], p[1], polygon(i.outer)))?.holes.push(h);
      }
      inside.push(...a); outside.push(...b);
    }
    return [inside, outside];
  }
  // An area less closed contours that lie apart from each other. One clear of the area's own boundary stays an exact hole.
  function carve(area, contours) {
    const W = G.WaffleGeometry, edges = G.WaffleSpatial.create(area.flatMap(({outer, holes}) => [outer, ...holes].flatMap(l => polygon(l).map((p, i, all) => bounds([p, all[(i + 1) % all.length]])))), b => b);
    const clear = [];
    for (const c of contours) {
      const p = polygon(c);
      if (edges.query(extend(bounds(p), TOL)).length) area = split(area, [p])[1]; else clear.push([c, p[0]]);
    }
    // The contours lie apart, so only a hole the area came with can hold one.
    const out = area.map(i => ({outer: i.outer, holes: [...i.holes]})), own = area.map(i => G.WaffleSpatial.create(i.holes, h => bounds(polygon(h))));
    for (const [c, p] of clear) out.find((i, k) => W.inRingAt(p[0], p[1], polygon(i.outer)) && !own[k].query([...p, ...p]).some(h => W.inRingAt(p[0], p[1], polygon(h))))?.holes.push(c);
    return out;
  }
  function containsCutter(loop, entry) {
    const {box, bore} = entry, {cutter} = bore;
    const [a, b] = loop;
    if (loop.length <= 2 && a?.kind === "arc" && (!b || b.kind === "arc" && b.radius === a.radius &&
      b.center[0] === a.center[0] && b.center[1] === a.center[1]) && Math.abs(a.sweep + (b?.sweep || 0)) === 360 &&
      cutter.kind === "round")
      return Math.hypot(a.center[0] - cutter.at[0], a.center[1] - cutter.at[1]) + cutter.diameter / 2 < a.radius - EPS;
    const points = polygon(loop), safe = extend(box, TOL * 2);
    return strictlyContains(edgeBox(loop), safe) && G.WaffleGeometry.inRingAt(safe[0], safe[1], points) &&
      !points.some((p, i) => overlaps(bounds([p, points[(i + 1) % points.length]]), safe));
  }
  function subtract(area, entries) {
    if (!area.length || !entries.length) return area;
    // A larger concentric backdrill subsumes its primary for this Z band.
    const roundEntries = new Map(), separate = [];
    for (const entry of entries) {
      const {cutter} = entry.bore;
      if (cutter.kind === "round") {
        const at = cutter.at.join(",");
        if (!(roundEntries.get(at)?.bore.cutter.diameter >= cutter.diameter)) roundEntries.set(at, entry);
      } else separate.push(entry);
    }
    entries = [...roundEntries.values(), ...separate];
    const only = area.length === 1 ? area[0] : null;
    if (only && entries.every(entry => containsCutter(only.outer, entry) &&
      !only.holes.some(h => overlaps(edgeBox(h), entry.box))) &&
      (entries.length === 1 || disjoint(entries))) {
      return [{outer: only.outer, holes: [...only.holes, ...entries.flatMap(entry => cutterArea(entry.bore).map(i => i.outer))]}];
    }
    return boolean([area, entries.flatMap(entry => cutterArea(entry.bore))], w => w[0] !== 0 && w[1] === 0);
  }
  function disjoint(entries) {
    const index = G.WaffleSpatial.create([], entry => entry.box);
    for (const [i, entry] of entries.entries()) {
      if (index.query(entry.box).length) return false;
      index.insert(entry, i);
    }
    return true;
  }
  function cutterIndex(bores) {
    const entries = Array.from(bores, bore => ({bore, box: cutterBounds(bore)}));
    return G.WaffleSpatial.create(entries, entry => entry.box);
  }
  function slice(area, index, z) {
    if (!area.length || !z) return [];
    const entries = index.query(areaBox(area)).filter(({bore}) => overlapsZ(bore.z, z));
    const boundaries = new Set(z);
    for (const {bore} of entries) for (const depth of bore.z)
      if (z[0] + EPS < depth && depth < z[1] - EPS) boundaries.add(depth);
    const levels = [...boundaries].sort((a, b) => a - b);
    return levels.slice(1).map((top, i) => {
      const interval = [levels[i], top];
      return {area: subtract(area, entries.filter(({bore}) => overlapsZ(bore.z, interval))), z: interval};
    });
  }
  function clip(area, index, z) {
    if (!area.length || !z) return area;
    return subtract(area, index.query(areaBox(area)).filter(({bore}) => overlapsZ(bore.z, z)));
  }
  function featureArea(feature, bores, stage, {layers: occupied, index} = {}) {
    const area = filmArea(feature);
    if (stage !== "finished") return area;
    const layer = occupied?.find(l => l.name === feature.key.layer);
    return layer?.kind === "copper" ? clip(area, index || cutterIndex(bores), layer.z) : area;
  }
  function compose(features) {
    const parts = [...features].map(feature => {
      const area = filmArea(feature);
      return {area, box: areaBox(area), positive: feature.polarity !== "clear"};
    }).filter(part => part.area.length);
    if (parts.length < 2) return parts[0]?.positive ? parts[0].area : [];
    const index = G.WaffleSpatial.create(parts, part => part.box), seen = new Set(), positions = new Map(parts.map((part, i) => [part, i]));
    return parts.flatMap(seed => {
      if (seen.has(seed)) return [];
      const connected = [seed];
      seen.add(seed);
      for (const part of connected) for (const near of index.query(part.box)) {
        if (seen.has(near)) continue;
        seen.add(near);
        connected.push(near);
      }
      if (connected.length === 1) return seed.positive ? seed.area : [];
      connected.sort((a, b) => positions.get(a) - positions.get(b));
      return boolean(connected.map(part => part.area), w => {
        for (let i = w.length - 1; i >= 0; i--) if (w[i] !== 0) return connected[i].positive;
        return false;
      });
    });
  }
  function layerArea(features, bores, name, stage, box, z, {layers: occupied, index} = {}) {
    let area = compose([...features].filter(f => f.key.layer === name && (!box || !f.bounds || overlaps(f.bounds, box))));
    if (box && area.length) {
      const [a,b,c,d] = box;
      if (!strictlyContains(box, areaBox(area))) area = boolean([area, [{outer: ring([[a,b],[c,b],[c,d],[a,d]]), holes: []}]], w => w[0] !== 0 && w[1] !== 0);
    }
    const layer = occupied?.find(l => l.name === name);
    return stage === "finished" && (layer?.kind === "copper" || layer?.kind === "dielectric")
      ? clip(area, index || cutterIndex(bores), Number.isFinite(z) ? [z, z] : layer.z) : area;
  }

  return Object.freeze({datum, layers, itemLayers, defsOf, copperLayers, collect, spanOf, visitPad, featureArea, layerArea,
    datumFromLayers, cutterArea, cutterBounds, cutterIndex, clip, slice, overlapsZ, cutoutsClear, profile, simple, crossed, places, drillOf, split, carve, filmPieces: feature => filmArea(feature, true)});
})();
