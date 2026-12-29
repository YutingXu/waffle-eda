"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleResolvedLand && typeof require === "function") require("./resolved-land.js");
if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("./resolved-geometry-curves.js");
if (!globalThis.WaffleNetTies && typeof require === "function") require("../model/net-ties.js");
// Exact physical aperture, process offsets, footprint copper joins, acute angles and VIP checks.
globalThis.WaffleLandContours = (() => {
  const Host = globalThis.WaffleKernelHost, L = WaffleResolvedLand, CONTACT = 1e-5, FILLED_VIA_TYPES = Object.freeze(new Set(["V", "VI", "VII"]));
  const line = (a, b) => ({kind: "line", a, b}), arc = (center, radius, start, sweep) => ({kind: "arc", center, radius, start, sweep});
  const landCore = ({land, at, angle, mirror}) => L.core(land, at, angle, mirror), contactBox = ({at: [x, y], radius: r}) => [x - r, y - r, x + r, y + r];
  const isFilledVia = v => FILLED_VIA_TYPES.has(v?.ipc4761), padContains = (p, q, grow = 0) => L.distance(p.land, q, p.at, p.angle, p.mirror) <= grow;
  const nearSq = (px, py, q, eps2) => (px - q[0]) ** 2 + (py - q[1]) ** 2 <= eps2;
  const padNet = (part, pad) => Object.hasOwn(part.pinNets || {}, pad.number) ? part.pinNets[pad.number] : pad.net;
  const shapeLayer = (s, frame) => WaffleLayers.shapeLayer(frame || {layer: "Top"}, s);
  const isCopper = (s, frame) => !(s.keepout || s.cutout || s.kind === "text" || s.kind === "label") && (shapeLayer(s, frame) === "Multi" || WaffleLayers.index(shapeLayer(s, frame)) >= 0);
  const takesNet = (s, frame) => !s.net && isCopper(s, frame);
  const within = (p, ink) => !!ink.rings && WaffleGeometry.inRing(p, ink.rings[0]) && !ink.rings.some((h, k) => k && WaffleGeometry.inRing(p, h));
  const inBore = ({bore}, ink) => !!bore && ink.edges.every(e => e.every(p => Waffle.nearSegment(p, bore.core[0], bore.core.at(-1)) + ink.radius < bore.radius));
  let footprintJoins = new WeakMap(), joinsVersion;
  function aperture(g) {
    if (!g || !(g.w > 0 && g.h > 0)) return [];
    const x = g.w / 2, y = g.h / 2, r = g.r; let outer;
    if (g.shape === "circle") outer = [arc([0, 0], x, 90, -360)];
    else if (g.shape === "ellipse") outer = [L.ellipse(g)];
    else if (r > 0) {
      const a = x - r, b = y - r, cs = [[a, -b], [a, b], [-a, b], [-a, -b]]; outer = [];
      for (let i = 0; i < 4; i++) {
        const c = cs[i], nx = cs[(i + 1) % 4]; outer.push(arc(c, r, 90 - 90 * i, -90));
        if (c[0] !== nx[0] || c[1] !== nx[1]) { const d = i < 2 ? r : -r, dx = i % 2 ? 0 : d, dy = i % 2 ? d : 0; outer.push(line([c[0] + dx, c[1] + dy], [nx[0] + dx, nx[1] + dy])); }
      }
    } else { const poly = L.padPolygon(g); outer = poly.map((pt, i) => line(pt, poly[(i + 1) % poly.length])); }
    return [{outer, holes: []}];
  }
  const outline = (g, tol = .002) => { const a = aperture(g); if (!a.length) return []; const es = a[0].outer;
    return es.every(e => e.kind === "line") ? es.map(e => e.a) : globalThis.WaffleGeometryCurves.flatten(es, tol).slice(0, -1); };
  function expandPad(g, e) {
    if (!e) return g.w > 0 && g.h > 0 ? g : null;
    const w = g.w + 2 * e, h = g.h + 2 * e, min = Math.min(w, h); if (!(min > 1e-6)) return null;
    if (g.shape === "custom") { const poly = Waffle.offsetPoly(g.poly, e); return poly ? {...g, poly, w, h, min} : null; }
    const clamp = v => Math.max(0, Math.min(min / 2, v)), shape = g.shape === "circle" || g.shape === "obround" ? L.shape("round", w, h) : g.shape;
    return {...g, shape, w, h, min, r: shape === "circle" || shape === "obround" ? min / 2 : shape === "roundrect" ? clamp(g.r + e) : 0, t: shape === "octagon" ? clamp(g.t + e * (2 - Math.SQRT2)) : 0};
  }
  function placedCopper(p, part, copper) {
    const layer = WaffleLayers.padLayer(part, p), via = p.kind === "via", all = layer === "Multi";
    if (!all && WaffleLayers.index(layer) < 0 || via && !WaffleLayers.copperSpan(p)) return [];
    const keys = via && !copper.here(p, part) ? (all && (p.fromLayer != null || p.toLayer != null || p.backdrill || p.stackMode && p.stackMode !== "simple") ? copper() : [layer]) : L.padPlanes(p, layer, copper, part), out = [];
    for (const key of keys) { const land = L.geometry(p, key === "Multi" ? undefined : key, all ? keys : undefined);
      if (land && !land.holeOnly) out.push({...L.place(land, part), land, layer: key ?? layer, radius: L.radius(land)}); }
    return out;
  }
  function taper({axis: [a, b], r}, points) {
    const off = p => WaffleGeometry.pointSegmentDistance(p, a, b); if (!(off(points[0]) < r)) return null;
    const n = points.findIndex(p => off(p) >= r); if (n < 1) return null;
    const p = points[n - 1], q = points[n], len = Math.hypot(q[0] - p[0], q[1] - p[1]), u = [(q[0] - p[0]) / len, (q[1] - p[1]) / len];
    const at = s => [p[0] + u[0] * s, p[1] + u[1] * s], along = e => (e[0] - p[0]) * u[0] + (e[1] - p[1]) * u[1], beside = e => (e[0] - p[0]) * u[1] - (e[1] - p[1]) * u[0];
    if (a[0] === b[0] && a[1] === b[1]) return {c: at(along(a)), u, r: r - Math.abs(beside(a)), room: len - along(a), edge: r - Math.abs(beside(a))};
    const da = beside(a), db = beside(b), spots = [along(a), along(b)]; if (da * db < 0) spots.push(along(a) + (along(b) - along(a)) * da / (da - db));
    let near = 0, far = len, s = -Infinity, best = Infinity;
    for (const k of spots) { const d = off(at(k)); if (d < best - 1e-9 || d < best + 1e-9 && k > s) { s = k; best = Math.min(best, d); } }
    while (far - near > 1e-6) { const m = (near + far) / 2; if (off(at(m)) < r) near = m; else far = m; }
    s = Math.max(s, far - 2 * r); return {c: at(s), u, r: r - off(at(s)), room: len - s, edge: far - s};
  }
  function ellipseSegment({land, at, angle, mirror}, a, b) {
    const A = Waffle, rx = land.w / 2, ry = land.h / 2, local = ([x, y]) => { const [u, v] = A.rotate([x - at[0], y - at[1]], -angle); return [mirror ? -u : u, v]; };
    const first = local(a), last = local(b);
    /** @type {(point: Point) => [number, number]} */
    const scaled = ([x, y]) => [x / rx, y / ry], closest = WaffleGeometry.projectPointOnSegment([0, 0], scaled(first), scaled(last));
    if (Math.hypot(...closest) <= 1) return {d: 0, at: A.world([closest[0] * rx, closest[1] * ry], {x: at[0], y: at[1], angle, mirror})};
    const dx = last[0] - first[0], dy = last[1] - first[1], len = Math.hypot(dx, dy);
    if (len) {
      const nx = -dy / len, ny = dx / len, side = nx * first[0] + ny * first[1], sup = Math.hypot(nx * rx, ny * ry);
      if (Math.abs(side) > sup) { const k = Math.sign(side) / sup, t = ((k * nx * rx * rx - first[0]) * dx + (k * ny * ry * ry - first[1]) * dy) / (len * len);
        if (t >= 0 && t <= 1) return {d: Math.abs(side) - sup, at: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]}; }
    }
    const da = L.distance(land, a, at, angle, mirror), db = L.distance(land, b, at, angle, mirror);
    return da <= db ? {d: da, at: a} : {d: db, at: b};
  }
  function segmentDistance(placed, a, b) {
    const G = WaffleGeometry; if (placed.land.shape === "ellipse") return ellipseSegment(placed, a, b);
    const {core, r} = landCore(placed);
    if (core.length <= 2) { const c = G.closestSegments(a, b, core[0], core.at(-1)); return {d: Math.max(0, c.d - r), at: c.pa}; }
    if (G.inRing(a, core)) return {d: 0, at: a}; if (G.inRing(b, core)) return {d: 0, at: b};
    let best = {d: Infinity, at: null}; for (let i = 0, j = core.length - 1; i < core.length; j = i++) { const {d, pa} = G.closestSegments(a, b, core[j], core[i]);
      if (d <= r) return {d: 0, at: pa}; if (d - r < best.d) best = {d: d - r, at: pa}; } return best;
  }
  function strokeContact(placed, a, b, radius) {
    const {d, at} = segmentDistance(placed, a, b); if (d <= radius) return at;
    let scale = Math.max(placed.land.w, placed.land.h, radius); for (const [x, y] of [placed.at, a, b]) scale = Math.max(scale, Math.abs(x), Math.abs(y));
    return d - radius <= 8 * Number.EPSILON * scale ? at : null;
  }
  function copperLookup(doc, defs) {
    let keys, regions;
    const copper = () => keys ??= Host.get("stackup")?.copperLayers?.(doc, defs) || doc.stackup?.layers?.map(l => l.key).filter(k => WaffleLayers.index(k) >= 0) || ["Top", "Bottom"];
    copper.here = (p, part) => WaffleLayers.holeLayers(p, part, doc, regions === undefined ? regions = WaffleLayers.regionsOf(doc) : regions); return copper;
  }
  function inked(layer, rings, filled, radius, bore = null) {
    const at = WaffleLayers.index(layer), box = [Infinity, Infinity, -Infinity, -Infinity], edges = [];
    for (const ring of rings) {
      for (const [x, y] of ring) { box[0] = Math.min(box[0], x - radius); box[1] = Math.min(box[1], y - radius); box[2] = Math.max(box[2], x + radius); box[3] = Math.max(box[3], y + radius); }
      if (ring.length === 1) edges.push([ring[0], ring[0]]);
      for (let i = filled ? 0 : 1; ring.length > 1 && i < ring.length; i++) edges.push([ring[(i || ring.length) - 1], ring[i]]);
    }
    return {span: at < 0 ? [0, 127] : [at, at], rings: filled ? rings : null, edges, radius, box, bore};
  }
  function touches(a, b) {
    const clear = (p, q) => p[0] > q[2] + CONTACT || q[0] > p[2] + CONTACT || p[1] > q[3] + CONTACT || q[1] > p[3] + CONTACT;
    if (a.span[0] > b.span[1] || b.span[0] > a.span[1] || clear(a.box, b.box) || inBore(a, b) || inBore(b, a)) return false;
    if (within(a.edges[0][0], b) || within(b.edges[0][0], a)) return true;
    const reach = a.radius + b.radius + CONTACT;
    return a.edges.some(([p, q]) => !clear([Math.min(p[0], q[0]) - a.radius, Math.min(p[1], q[1]) - a.radius, Math.max(p[0], q[0]) + a.radius, Math.max(p[1], q[1]) + a.radius], b.box) &&
      b.edges.some(([u, v]) => WaffleGeometry.closestSegments(p, q, u, v).d <= reach));
  }
  function shapeInk(s, frame) {
    const C = WaffleGeometryCurves, out = [], layer = shapeLayer(s, frame);
    C.artworkInk(s, s.width || 0, (ink, kind) => {
      if (ink.kind === "stroke") { if (!s.fill && ink.width > 0) out.push(inked(layer, [C.project(ink.centerline, .001, {closed: !!s.closed || kind === "ring"})], false, ink.width / 2));
        return; }
      const r = kind !== "disk" && s.strokeOutline && s.width > 0 ? s.width / 2 : 0;
      for (const {outer, holes} of ink.islands) out.push(inked(layer, [outer, ...holes].map(l => C.project(l, .001, {closed: true}).slice(0, -1)), true, r));
    });
    return out;
  }
  function joinedShapes(fp, frame, copper, on) {
    const at = on && WaffleLayers.index(on), there = ink => !on || ink.span[0] <= at && at <= ink.span[1], takes = on ? s => isCopper(s, frame) : s => takesNet(s, frame);
    const inks = [], {find: root, union} = WaffleGeometry.unionFind(fp.shapes.length), pads = new Map();
    fp.shapes.forEach((s, j) => { if (takes(s)) for (const ink of shapeInk(s, frame)) if (there(ink)) inks.push({ink, shape: j}); });
    (fp.pads || []).forEach((p, pad) => {
      const q = {...p, kind: p.kind === "via" ? "via" : "pad", w: p.w || p.diameter, h: p.h || p.diameter}, bore = q.drill > 0 ? {core: L.padDrillCore(q, frame), radius: q.drill / 2} : null;
      for (const placed of placedCopper(q, frame, copper)) { const {core, r} = landCore(placed), ink = inked(placed.layer, [core], core.length > 2, r, bore);
        if (there(ink)) inks.push({ink, shape: -1, pad}); }
    });
    inks.sort((a, b) => a.ink.box[0] - b.ink.box[0]); const met = inks.map(() => new Set());
    for (let i = 0; i < inks.length; i++) for (let k = i + 1; k < inks.length && inks[k].ink.box[0] <= inks[i].ink.box[2] + CONTACT; k++) {
      const a = inks[i], b = inks[k]; if (a.shape < 0 && b.shape < 0 || a.shape >= 0 && b.shape >= 0 && root(a.shape) === root(b.shape) || !touches(a.ink, b.ink)) continue;
      if (a.shape >= 0 && b.shape >= 0) union(a.shape, b.shape); else (a.shape < 0 ? met[k] : met[i]).add(a.shape < 0 ? a.pad : b.pad);
    }
    inks.forEach(({shape}, i) => { if (shape < 0) return; const g = pads.get(root(shape)) || pads.set(root(shape), {shapes: new Set(), pads: new Set()}).get(root(shape)); g.shapes.add(shape); for (const p of met[i]) g.pads.add(p); });
    return [...pads.values()].filter(g => g.pads.size).map(g => ({shapes: [...g.shapes], pads: [...g.pads].sort((a, b) => a - b)}));
  }
  function joinsOf(fp, part, doc, defs, on = "") {
    const store = globalThis.WaffleJournal, version = store?.libraryVersion?.(), layer = part.layer || "Top", copper = copperLookup(doc, defs);
    if (version !== joinsVersion) { joinsVersion = version; footprintJoins = new WeakMap(); }
    const unrec = store?.unrecorded?.(); let sides = unrec ? null : footprintJoins.get(fp);
    if (sides && (sides.pads !== fp.pads || sides.shapes !== fp.shapes)) sides = null;
    if (!sides) { sides = {pads: fp.pads, shapes: fp.shapes, takes: fp.shapes.some(s => takesNet(s)), on: new Map()}; if (!unrec) footprintJoins.set(fp, sides); }
    if (!on && !sides.takes) return null;
    const side = layer + "/" + on; let hit = sides.on.get(side);
    if (!hit || hit.layers && hit.layers !== copper().join()) {
      let asked = false;
      const joins = joinedShapes(fp, {x: 0, y: 0, angle: 0, layer}, Object.assign(() => { asked = true; return copper(); }, {here: () => null}), on);
      sides.on.set(side, hit = {joins, layers: asked ? copper().join() : null});
    }
    return hit.joins;
  }
  function partShapes(part, defs, doc) {
    const fp = Waffle.placedFootprint(defs, part, doc), shapes = fp?.shapes || [], joins = shapes.length ? joinsOf(fp, part, doc, defs) : null;
    if (!joins) return shapes;
    const tie = WaffleNetTies.bridgeNet(part, defs), tieDef = WaffleNetTies.isTiePart(part, defs) ? Waffle.placedDefinition(defs, part, doc) : null;
    const tieByPin = tieDef && new Map(WaffleNetTies.groups(tieDef, "pcb").flatMap((pins, gi) => pins.map(p => [String(p), gi]))), nets = new Map(), groups = new Map();
    for (const g of joins) {
      let net = null; const gSet = tieByPin ? new Set() : null;
      for (const k of g.pads) { const pad = fp.pads[k]; if (!net) net = padNet(part, pad) || null; if (gSet && tieByPin.has(String(pad.number))) gSet.add(tieByPin.get(String(pad.number))); }
      if (net) for (const j of g.shapes) nets.set(j, net);
      if (gSet?.size) { const ls = [...gSet]; for (const j of g.shapes) groups.set(j, ls); }
    }
    return tie || nets.size || groups.size ? shapes.map((s, j) => nets.has(j) || groups.has(j) ? {...s, ...(nets.has(j) ? {net: nets.get(j)} : {}), ...(groups.has(j) ? {tieGroups: groups.get(j)} : {})} : tie && takesNet(s, part) ? {...s, net: tie} : s) : shapes;
  }
  function joinedToNet(part, defs, doc) {
    let fp = null; const layers = new Map();
    return (s, j, layer) => { fp ||= Waffle.placedFootprint(defs, part, doc); if (s.layer !== "Multi" && fp.shapes[j].net) return true;
      if (!layers.has(layer)) layers.set(layer, joinsOf(fp, part, doc, defs, layer));
      return layers.get(layer).some(g => g.shapes.includes(j) && g.pads.some(k => padNet(part, fp.pads[k]) === s.net)); };
  }
  const angleAt = (p, a, b) => { const ux = a[0] - p[0], uy = a[1] - p[1], vx = b[0] - p[0], vy = b[1] - p[1], lu2 = ux * ux + uy * uy, lv2 = vx * vx + vy * vy;
    if (!(lu2 > 1e-12 && lv2 > 1e-12)) return 180; const c = (ux * vx + uy * vy) / Math.sqrt(lu2 * lv2);
    return Math.acos(c < -1 ? -1 : c > 1 ? 1 : c) * (180 / Math.PI); };
  function pointOnArc(p, arc, sweep, eps, interiorOnly) {
    const dx = p[0] - arc.c[0], dy = p[1] - arc.c[1]; if (Math.abs(Math.sqrt(dx * dx + dy * dy) - arc.r) > eps) return false;
    if (Math.abs(Math.abs(sweep) - 360) < 1e-4) return true;
    const prog = ((Math.atan2(-dy, dx) * (180 / Math.PI) - arc.start) * Math.sign(sweep) % 360 + 360) % 360, tolAng = (eps / Math.max(arc.r, 1e-6)) * (180 / Math.PI), span = Math.abs(sweep);
    return interiorOnly ? prog > tolAng && prog < span - tolAng : prog <= span + tolAng || prog >= 360 - tolAng;
  }
  function segCross(a0, a1, b0, b1, eps) {
    const dx1 = a1[0] - a0[0], dy1 = a1[1] - a0[1], dx2 = b1[0] - b0[0], dy2 = b1[1] - b0[1], den = dx1 * dy2 - dy1 * dx2; if (Math.abs(den) <= 1e-12) return null;
    const rx = b0[0] - a0[0], ry = b0[1] - a0[1], t = (rx * dy2 - ry * dx2) / den, u = (rx * dy1 - ry * dx1) / den; if (t <= 0 || t >= 1 || u <= 0 || u >= 1) return null;
    const px = a0[0] + t * dx1, py = a0[1] + t * dy1, eps2 = eps * eps;
    return nearSq(px, py, a0, eps2) || nearSq(px, py, a1, eps2) || nearSq(px, py, b0, eps2) || nearSq(px, py, b1, eps2) ? null : [px, py];
  }
  function lineCircleCross(a, b, arc, sweep, eps) {
    const dx = b[0] - a[0], dy = b[1] - a[1], A2 = dx * dx + dy * dy; if (!(A2 > 1e-12)) return null;
    const x0 = a[0] - arc.c[0], y0 = a[1] - arc.c[1], B = x0 * dx + y0 * dy, disc = B * B - A2 * (x0 * x0 + y0 * y0 - arc.r * arc.r); if (!(disc > 0)) return null;
    const sd = Math.sqrt(disc), eps2 = eps * eps, hits = [];
    for (const sgn of [-1, 1]) { const t = (-B + sgn * sd) / A2; if (t <= 0 || t >= 1) continue;
      const px = a[0] + t * dx, py = a[1] + t * dy;
      if (!nearSq(px, py, a, eps2) && !nearSq(px, py, b, eps2) && pointOnArc([px, py], arc, sweep, eps, true)) hits.push([px, py]); }
    return hits.length ? hits : null;
  }
  function circleCircleCross(aA, sA, aB, sB, eps) {
    const dx = aB.c[0] - aA.c[0], dy = aB.c[1] - aA.c[1], d = Math.sqrt(dx * dx + dy * dy); if (!(d > 1e-9 && d < aA.r + aB.r && d > Math.abs(aA.r - aB.r))) return null;
    const a = (aA.r * aA.r - aB.r * aB.r + d * d) / (2 * d), h2 = aA.r * aA.r - a * a; if (!(h2 > 0)) return null;
    const h = Math.sqrt(h2), xm = aA.c[0] + a * dx / d, ym = aA.c[1] + a * dy / d, rx = -dy * (h / d), ry = dx * (h / d), hits = [];
    for (const s of [1, -1]) { const p = [xm + s * rx, ym + s * ry]; if (pointOnArc(p, aA, sA, eps, true) && pointOnArc(p, aB, sB, eps, true)) hits.push(p); }
    return hits.length ? hits : null;
  }
  function buildTrackMeta(tr, inList, allSegs, idx, A) {
    const item = tr.item || tr, arc = !item.fill && item.arc && A?.pathArc?.(item) || null, layer = tr.layer || "Top", net = tr.net || "", raw = tr.points;
    if (arc) {
      const sweep = A.arcSweep(arc), proj = raw.length > 4 ? raw : A.arcProjection(arc, 4), pad = arc.r * (1 - Math.cos(2 * Math.PI / 180)) + 1e-3;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const p of proj) { if (p[0] < x0) x0 = p[0];
        if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
      const binSegs = proj.slice(1).map((b, i) => { const a = proj[i]; return [Math.min(a[0], b[0]) - pad, Math.min(a[1], b[1]) - pad, Math.max(a[0], b[0]) + pad, Math.max(a[1], b[1]) + pad]; });
      const box = [x0 - pad, y0 - pad, x1 + pad, y1 + pad], m = {idx, inList, tr, item, arc, sweep, layer, net, closed: false, pts: [raw[0], raw.at(-1)], binSegs, segCount: 1, box};
      allSegs.push({m, k: 0, box, stamp: 0, arcMask: 0}); return m;
    }
    const closed = !!item.closed, pts = closed && raw.length > 2 && nearSq(raw[0][0], raw[0][1], raw.at(-1), 1e-18) ? raw.slice(0, -1) : raw;
    const n = pts.length, isClosed = closed && n >= 3, segCount = isClosed ? n : n - 1, segs = new Array(segCount);
    const m = {idx, inList, tr, item, arc: null, sweep: 0, layer, net, closed: isClosed, pts, segs, segCount};
    for (let k = 1; k <= segCount; k++) {
      const a = pts[k - 1], b = pts[k === n ? 0 : k], seg = {m, k, a, b, box: [a[0] < b[0] ? a[0] : b[0], a[1] < b[1] ? a[1] : b[1], a[0] > b[0] ? a[0] : b[0], a[1] > b[1] ? a[1] : b[1]], stamp: 0};
      segs[k - 1] = seg; allSegs.push(seg);
    }
    return m;
  }
  function makeSegGrid(allSegs, nextStampRef) {
    let bins = null, bigSegs = null;
    const cellBox = q => [Math.floor(q[0] * .5), Math.floor(q[1] * .5), Math.floor(q[2] * .5), Math.floor(q[3] * .5)];
    const validCells = (x0, y0, x1, y1) => x0 >= -1048576 && x1 < 1048576 && y0 >= -1048576 && y1 < 1048576;
    const hits = (b, q0, q1, q2, q3) => b[0] <= q2 && b[2] >= q0 && b[1] <= q3 && b[3] >= q1;
    if (allSegs.length > 16) {
      bins = new Map(); bigSegs = [];
      const insertBox = (q, seg) => {
        const [x0, y0, x1, y1] = cellBox(q); if (!validCells(x0, y0, x1, y1) || (x1 - x0 + 1) * (y1 - y0 + 1) > 64) return false;
        for (let x = x0; x <= x1; x++) for (let y = y0, row = (x + 1048576) * 2097152 + 1048576; y <= y1; y++) { const b = bins.get(row + y);
          if (!b) bins.set(row + y, [seg]); else if (b.at(-1) !== seg) b.push(seg); }
        return true;
      };
      for (const seg of allSegs) {
        if (seg.k !== 0) { if (!insertBox(seg.box, seg)) bigSegs.push(seg); }
        else {
          let cells = 0, ok = true; for (const q of seg.m.binSegs) { const [x0, y0, x1, y1] = cellBox(q);
            if (!validCells(x0, y0, x1, y1) || (cells += (x1 - x0 + 1) * (y1 - y0 + 1)) > 64) { ok = false;
              break; } }
          if (!ok) bigSegs.push(seg); else for (const q of seg.m.binSegs) insertBox(q, seg);
        }
      }
    }
    return (q, outArr) => {
      outArr.length = 0; const [q0, q1, q2, q3] = q, [x0, y0, x1, y1] = cellBox(q);
      if (!bins || (x1 - x0 + 1) * (y1 - y0 + 1) > allSegs.length) { for (const s of allSegs) if (hits(s.box, q0, q1, q2, q3)) outArr.push(s); return; }
      const stamp = ++nextStampRef.n; for (const s of bigSegs) if (hits(s.box, q0, q1, q2, q3)) { s.stamp = stamp; outArr.push(s); }
      if (x1 < -1048576 || x0 >= 1048576 || y1 < -1048576 || y0 >= 1048576) return;
      const cx0 = Math.max(-1048576, x0), cx1 = Math.min(1048575, x1), cy0 = Math.max(-1048576, y0), cy1 = Math.min(1048575, y1), multi = cx0 !== cx1 || cy0 !== cy1;
      for (let x = cx0; x <= cx1; x++) for (let y = cy0, row = (x + 1048576) * 2097152 + 1048576; y <= cy1; y++) {
        const bucket = bins.get(row + y); if (!bucket) continue;
        for (const s of bucket) { if (multi) { if (s.stamp === stamp) continue; s.stamp = stamp; } if (hits(s.box, q0, q1, q2, q3)) outArr.push(s); }
      }
    };
  }
  function makeJunctionChecker(g, segsAt, opts, eps, eps2, segDist2, scratch, out) {
    const {boxes, dirty, limit, limitOf, inBox} = opts, {juncCand, touching, arms, qBox} = scratch, done = new Set();
    const isAdj = (m, k0, k1, px, py) => { const d = Math.abs(k0 - k1); return (d === 1 || m.closed && d === m.segCount - 1) && nearSq(px, py, m.pts[d === 1 ? Math.min(k0, k1) : 0], eps2); };
    return (p, refM, otherM) => {
      const [px, py] = p;
      if (boxes && !(dirty && (dirty.has(refM.tr.id) || otherM && dirty.has(otherM.tr.id))) && !boxes.some(b => inBox(p, b))) return;
      const key = Math.round(px * 1000) + "," + Math.round(py * 1000); if (done.has(key)) return;
      done.add(key); qBox[0] = px - eps; qBox[1] = py - eps; qBox[2] = px + eps; qBox[3] = py + eps;
      segsAt(qBox, juncCand); touching.length = 0;
      for (const seg of juncCand) {
        const m = seg.m;
        if (seg.k === 0) {
          if (Math.abs(Math.abs(m.sweep) - 360) < 1e-4) { if (pointOnArc(p, m.arc, m.sweep, eps, false)) { seg.arcMask = 4; touching.push(seg); } }
          else { const atS = nearSq(px, py, m.pts[0], eps2), atE = nearSq(px, py, m.pts[1], eps2);
            if (atS || atE) { seg.arcMask = (atS ? 1 : 0) | (atE ? 2 : 0); touching.push(seg); } else if (pointOnArc(p, m.arc, m.sweep, eps, true)) { seg.arcMask = 4;
              touching.push(seg); } }
        } else if (segDist2(px, py, seg.a[0], seg.a[1], seg.b[0], seg.b[1]) <= eps2) touching.push(seg);
      }
      if (touching.length < 2 || touching.length === 2 && touching[0].m === touching[1].m && (touching[0].m.arc || isAdj(touching[0].m, touching[0].k, touching[1].k, px, py))) return;
      arms.length = 0;
      for (const seg of touching) {
        const m = seg.m;
        if (seg.k === 0) {
          const dir = m.arc.ccw ? -1 : 1, tang = (q, d) => Math.atan2(q[1] - m.arc.c[1], q[0] - m.arc.c[0]) + d * Math.PI / 2;
          if (seg.arcMask === 4) arms.push({d: tang(p, 1), m, seg: 0}, {d: tang(p, -1), m, seg: 0});
          else { if (seg.arcMask & 1) arms.push({d: tang(m.pts[0], dir), m, seg: 0}); if (seg.arcMask & 2) arms.push({d: tang(m.pts[1], -dir), m, seg: 0}); }
        } else {
          const {a, b, k} = seg, d0x = a[0] - px, d0y = a[1] - py, d1x = b[0] - px, d1y = b[1] - py;
          if (d0x * d0x + d0y * d0y > eps2) arms.push({d: Math.atan2(d0y, d0x), m, seg: k});
          if (d1x * d1x + d1y * d1y > eps2) arms.push({d: Math.atan2(d1y, d1x), m, seg: k});
        }
      }
      if (arms.length < 2) return;
      arms.sort((a, b) => a.d - b.d); const byPair = new Map();
      for (let i = 0; i < arms.length; i++) {
        const a = arms[i], b = arms[i + 1 === arms.length ? 0 : i + 1], gap = (b.d - a.d) * (180 / Math.PI) + (i === arms.length - 1 ? 360 : 0);
        if (a.m === b.m && (a.m.arc || a.seg === b.seg || isAdj(a.m, a.seg, b.seg, px, py))) continue;
        const lim = limitOf ? limitOf(a.m.tr, b.m.tr) : limit; if (!(lim > 1) || gap < 1 || !(gap + 1e-6 < lim)) continue;
        const pk = a.m === b.m ? a.m.idx + ":" + (a.seg < b.seg ? a.seg + "," + b.seg : b.seg + "," + a.seg) : (a.m.idx < b.m.idx ? a.m.idx + "," + b.m.idx : b.m.idx + "," + a.m.idx);
        const prev = byPair.get(pk); if (!prev || gap < prev.angle) byPair.set(pk, {tracks: [a.m.tr, b.m.tr], angle: gap, limit: lim});
      }
      for (const h of byPair.values()) { const id0 = h.tracks[0].id, id1 = h.tracks[1].id;
        out.push({kind: "junction", tracks: h.tracks, objects: id0 === id1 ? [id0] : id0 < id1 ? [id0, id1] : [id1, id0], at: [px, py], net: g.net, layer: g.layer, angle: h.angle, limit: h.limit}); }
    };
  }
  function* acuteAnglesGen(tracks, opts = {}) {
    const A = globalThis.Waffle, G = globalThis.WaffleGeometry, {due} = opts, limit = opts.limit ?? 90, limitOf = opts.limitOf || null;
    const inBox = opts.inBox || ((p, b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3]), targetSet = opts.near ? new Set() : null, groups = new Map();
    const notKeepout = (tr, layer) => { const item = tr.item || tr; return !((item.keepout || item.layer && item.layer !== layer) && WaffleLayers.isKeepout(item)); };
    for (const tr of tracks || []) {
      const layer = Array.isArray(tr?.points) && tr.points.length > 1 ? (tr.layer || "Top") : "";
      if (!layer || WaffleLayers.index(layer) < 0 || !notKeepout(tr, layer) || targetSet?.has(tr)) continue;
      targetSet?.add(tr); const net = tr.net || "", gk = layer + "\u0001" + net;
      let g = groups.get(gk); if (!g) groups.set(gk, g = {layer, net, targets: [], near: null}); g.targets.push(tr);
    }
    if (!groups.size) return [];
    if (opts.near) for (const tr of opts.near) { const layer = Array.isArray(tr?.points) && tr.points.length > 1 ? (tr.layer || "Top") : "", g = layer && WaffleLayers.index(layer) >= 0 ? groups.get(layer + "\u0001" + (tr.net || "")) : null;
      if (g && !targetSet.has(tr) && notKeepout(tr, layer)) (g.near ||= []).push(tr); }
    let nextIdx = 0; const nextStampRef = {n: 0}, out = [], eps = G.tolerance.chord, eps2 = eps * eps;
    const scratch = {juncCand: [], crossCand: [], touching: [], arms: [], qBox: [0, 0, 0, 0]}, jOpts = {boxes: opts.boxes, dirty: opts.dirty, limit, limitOf, inBox};
    for (const g of groups.values()) {
      if (due?.()) yield;
      if (g.targets.length === 1 && !g.near) { const tr = g.targets[0], it = tr.item || tr; if (tr.points.length === 2 && !it.closed && !(!it.fill && it.arc && A?.pathArc?.(it))) continue; }
      const allSegs = [], targets = g.targets.map(tr => buildTrackMeta(tr, true, allSegs, nextIdx++, A));
      if (g.near) for (const tr of g.near) buildTrackMeta(tr, false, allSegs, nextIdx++, A);
      for (const m of targets) {
        if (due?.()) yield; if (m.arc) continue;
        const lim = limitOf ? limitOf(m.tr, null) : limit; if (!(lim > 1)) continue;
        const P = m.pts, n = P.length, from = m.closed ? 0 : 1, to = m.closed ? n : n - 1, checkDot = lim <= 90.0001;
        for (let k = from; k < to; k++) {
          const p = P[k], a = P[k === 0 ? n - 1 : k - 1], b = P[k + 1 === n ? 0 : k + 1], ux = a[0] - p[0], uy = a[1] - p[1], vx = b[0] - p[0], vy = b[1] - p[1], dot = ux * vx + uy * vy;
          if (checkDot && dot <= 0) continue;
          const lu2 = ux * ux + uy * uy, lv2 = vx * vx + vy * vy; if (!(lu2 > 1e-12 && lv2 > 1e-12)) continue;
          const cos = dot / Math.sqrt(lu2 * lv2), ang = Math.acos(cos < -1 ? -1 : cos > 1 ? 1 : cos) * (180 / Math.PI);
          if (ang + 1e-6 < lim && ang >= 1) out.push({kind: "corner", track: m.tr, objects: [m.tr.id], index: k, at: [p[0], p[1]], net: g.net, layer: g.layer, angle: ang, limit: lim});
        }
      }
      if (allSegs.length < 2) continue;
      const segsAt = makeSegGrid(allSegs, nextStampRef), checkJunction = makeJunctionChecker(g, segsAt, jOpts, eps, eps2, G.pointSegmentDistanceSquared, scratch, out);
      for (const m of targets) { if (due?.()) yield; for (const p of m.pts) checkJunction(p, m, null); }
      for (const m of targets) {
        if (due?.()) yield;
        for (let si = 0, cnt = m.arc ? 1 : m.segs.length; si < cnt; si++) {
          const s1 = m.arc ? null : m.segs[si]; segsAt(s1 ? s1.box : m.box, scratch.crossCand);
          for (const s2r of scratch.crossCand) {
            const o = s2r.m, s2 = s2r.k ? s2r : null; if (o.inList && (o.idx < m.idx || o === m && (!s1 || !s2 || s2.k <= s1.k))) continue;
            if (s1 && s2) { if (m !== o || s2.k - s1.k > 1 && !(m.closed && s2.k - s1.k === m.segCount - 1)) { const p = segCross(s1.a, s1.b, s2.a, s2.b, eps); if (p) checkJunction(p, m, o); } }
            else if (m.arc && s2 || s1 && o.arc) { const am = m.arc ? m : o, seg = s1 || s2, hits = lineCircleCross(seg.a, seg.b, am.arc, am.sweep, eps);
              if (hits) for (const h of hits) checkJunction(h, m, o); }
            else if (m.arc && o.arc && m !== o) { const hits = circleCircleCross(m.arc, m.sweep, o.arc, o.sweep, eps); if (hits) for (const h of hits) checkJunction(h, m, o); }
          }
        }
      }
    }
    return out;
  }
  const acuteAngles = (tracks, opts = {}) => acuteAnglesGen(tracks, opts).next().value;
  function viasUnderSmd(vias, queryPads, opts = {}, onHit) {
    const hits = onHit ? null : [], {inBounds = null, skipVia = null, requirePart = false, contains = padContains} = opts;
    for (const v of vias || []) {
      const item = v.item || v; if (item.kind !== "via" || !Number.isFinite(item.x) || !Number.isFinite(item.y)) continue;
      const at = v.at || [item.x, item.y]; if (inBounds && !inBounds(at)) continue;
      const filled = isFilledVia(item); if (skipVia?.(item, filled)) continue;
      const span = v.span || WaffleLayers.copperSpan(item) || [0, 127]; let stop = false;
      queryPads(v, p => {
        const drill = p.drill ?? p.land?.drill ?? p.pad?.drill ?? 0, pIdx = p.span ? (p.span[0] === p.span[1] ? p.span[0] : -1) : WaffleLayers.index(p.layer);
        if (stop || drill > 0 || requirePart && !p.part || pIdx < 0 || pIdx < span[0] || pIdx > span[1] || !contains(p, at)) return;
        const entry = {via: v, pad: p, filled}; if (onHit) { if (onHit(entry) === false) stop = true; } else hits.push(entry);
      });
    }
    return hits;
  }
  return Object.freeze({aperture, outline, film: L.film, expand: expandPad, offsetPoly: (pts, by) => Waffle.offsetPoly(pts, by), placedCopper, taper, partShapes, joinedToNet, contactBox, copperLookup, segmentDistance, strokeContact, isFilledVia, padContains, angleAt, acuteAnglesGen, acuteAngles, viasUnderSmd});
})();
