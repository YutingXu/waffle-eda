"use strict";
// The physical reference: which copper and holes a board's authored items make, how far apart they are and what the
// written films join. The items are the recipe's own, not the ones Waffle loaded, and pads, holes, layer names,
// distances and islands are worked out here. Three things are the app's:
//   the Gerber and Excellon reader and its raster (app/packages/fab-outputs/gerber-parse.js, through
//   tests/formats/gerber-compare.cjs), which tests/formats/gerber-parse-ext.cjs holds against files written by hand;
//   the decoder of stored copper (WafflePCBPours.contours, given to storedAreas);
//   the strokes of a text on copper, which are read from its film: what they keep clear of is judged, not their shape.
//
// Shapes are the reader's: {k: "circle", x, y, r}, {k: "capsule", x1, y1, x2, y2, r}, {k: "poly", rings: [[[x, y], ...]]}
// (even-odd), in board millimetres with Y down. A thing is one electrical object:
//   {id, what, net, layers: {Top: [shape], ...}, barrel: the same for a plated hole's wall on layers where no land covers it,
//    hole: {shape, plated, layers}, at}
const Gerber = require("../../../formats/gerber-compare.cjs");
const {segSeg, pointSeg} = require("../../../support/segment-distance.cjs");

// ---------------------------------------------------------------- layer names
// Display names and the keys they stand for (docs: the layer's name in the Layers panel, and the key a file holds).
const DISPLAY = {Top: "Top Layer", Bottom: "Bottom Layer", Multi: "Multi-Layer", Keepout: "Keep-Out Layer", Silk: "Top Overlay",
  "Bottom silk": "Bottom Overlay", "Top paste": "Top Paste", "Bottom paste": "Bottom Paste", "Top mask": "Top Solder", "Bottom mask": "Bottom Solder"};
const displayOf = key => DISPLAY[key] ?? (/^Inner \d+$/.test(key) ? key.replace("Inner", "Mid-Layer") : key);
const KEYS = new Map(Object.entries(DISPLAY).map(([k, name]) => [name, k]));
const keyOf = name => KEYS.get(name) ?? (/^Mid-Layer \d+$/.test(name) ? name.replace("Mid-Layer", "Inner") : name);
const copperOf = inner => ["Top", ...Array.from({length: inner}, (_, i) => "Inner " + (i + 1)), "Bottom"];

// ---------------------------------------------------------------- shapes
const turn = ([x, y], deg) => { const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a); return [x * c - y * s, x * s + y * c]; };
function padShape(p, x, y, angle) {
  if (p.shape === "round") return {k: "circle", x, y, r: p.w / 2};
  return {k: "poly", rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => { const q = turn([a * p.w / 2, b * p.h / 2], angle); return [x + q[0], y + q[1]]; })]};
}
function holeShape(p, x, y, angle) {
  const half = ((p.slotLength || p.drill) - p.drill) / 2, d = turn([half, 0], angle + (p.slotAngle || 0));
  return half > 0 ? {k: "capsule", x1: x - d[0], y1: y - d[1], x2: x + d[0], y2: y + d[1], r: p.drill / 2} : {k: "circle", x, y, r: p.drill / 2};
}
// Points round a hole's shape.
const rim = h => Array.from({length: 180}, (_, k) => { const t = k * Math.PI / 90, d = [Math.cos(t), Math.sin(t)], u = h.k === "capsule" ? [h.x2 - h.x1, h.y2 - h.y1] : [0, 0], e = d[0] * u[0] + d[1] * u[1] < 0 ? [h.x1, h.y1] : h.k === "capsule" ? [h.x2, h.y2] : [h.x, h.y]; return [e[0] + h.r * d[0], e[1] + h.r * d[1]]; });
const strokes = (points, width) => points.slice(1).map((q, i) => ({k: "capsule", x1: points[i][0], y1: points[i][1], x2: q[0], y2: q[1], r: width / 2}));
const flat = ring => { const out = []; for (let i = 0; i < ring.length; i += 2) out.push([ring[i], ring[i + 1]]); return out; };

const inRings = (x, y, rings) => {
  let odd = false;
  for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++)
    if ((r[i][1] > y) !== (r[j][1] > y) && x < (r[j][0] - r[i][0]) * (y - r[i][1]) / (r[j][1] - r[i][1]) + r[i][0]) odd = !odd;
  return odd;
};
// A shape as its edges [a, b] and the radius they are drawn with; a polygon also covers what its rings enclose.
const edges = new WeakMap();
function edgesOf(s) {
  if (!edges.has(s)) edges.set(s, s.k === "circle" ? [[[s.x, s.y], [s.x, s.y]]] : s.k === "capsule" ? [[[s.x1, s.y1], [s.x2, s.y2]]]
    : s.rings.flatMap(r => r.map((a, i) => [a, r[(i + 1) % r.length]])));
  return edges.get(s);
}
const boxes = new WeakMap();
function boxOf(s) {
  if (!boxes.has(s)) {
    const b = [Infinity, Infinity, -Infinity, -Infinity], r = s.r || 0;
    for (const e of edgesOf(s)) for (const [x, y] of e) { b[0] = Math.min(b[0], x - r); b[1] = Math.min(b[1], y - r); b[2] = Math.max(b[2], x + r); b[3] = Math.max(b[3], y + r); }
    boxes.set(s, b);
  }
  return boxes.get(s);
}
const boxGap = (a, b) => Math.max(a[0] - b[2], b[0] - a[2], a[1] - b[3], b[1] - a[3]);
// Edge to edge distance of two shapes, 0 where they touch or overlap; `far` when it is at least that.
function gap(a, b, far = Infinity) {
  if (boxGap(boxOf(a), boxOf(b)) >= far) return far;
  const A = edgesOf(a), B = edgesOf(b), r = (a.r || 0) + (b.r || 0);
  if (a.k === "poly" && inRings(...B[0][0], a.rings) || b.k === "poly" && inRings(...A[0][0], b.rings)) return 0;
  let best = far + r;
  for (const [p, q] of A) for (const [u, v] of B) {
    if (Math.max(Math.min(p[0], q[0]) - Math.max(u[0], v[0]), Math.min(u[0], v[0]) - Math.max(p[0], q[0]),
      Math.min(p[1], q[1]) - Math.max(u[1], v[1]), Math.min(u[1], v[1]) - Math.max(p[1], q[1])) < best) best = Math.min(best, segSeg(p, q, u, v));
  }
  return Math.max(0, best - r);
}
const gapOf = (list, other, far) => { let best = far; for (const a of list) for (const b of other) best = Math.min(best, gap(a, b, best)); return best; };
const pointGap = (x, y, s) => s.k === "poly" && inRings(x, y, s.rings) ? 0
  : Math.max(0, edgesOf(s).reduce((m, [p, q]) => Math.min(m, pointSeg([x, y], p, q)), Infinity) - (s.r || 0));
// How far inside a polygon a point is, 0 outside it.
const depth = (x, y, s) => inRings(x, y, s.rings) ? edgesOf(s).reduce((m, [p, q]) => Math.min(m, pointSeg([x, y], p, q)), Infinity) : 0;

// A point of a polygon a little inside its outline.
function insideOf(s) {
  for (const ring of s.rings) for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length], dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy);
    if (len > .3) for (const side of [.1, -.1, .02, -.02]) { const q = [(a[0] + b[0]) / 2 - dy / len * side, (a[1] + b[1]) / 2 + dx / len * side]; if (inRings(...q, s.rings)) return q; }
  }
  return s.rings[0][0];
}

// ---------------------------------------------------------------- things
// Everything of the board that is copper or a hole, from its items and its parts' footprints; poured copper is `areas`.
// split: the board's rigid part, with every layer, and its flex part, with the inner ones (boards.cjs). A drill makes a hole
// in the part its centre is in, and on the line between them in the one with more layers: no land or wall is outside its layers.
function things(items, library, inner, split = null) {
  const out = [], copper = copperOf(inner), defs = new Map(library.map(d => [d.id, d]));
  const span = (from, to) => copper.slice(copper.indexOf(keyOf(from)), copper.indexOf(keyOf(to)) + 1);
  const box = split && [Math.min(...split.flex.map(q => q[0])), Math.min(...split.flex.map(q => q[1])), Math.max(...split.flex.map(q => q[0])), Math.max(...split.flex.map(q => q[1]))];
  const drilled = (x, y) => split && x > box[0] && x < box[2] && y > box[1] && y < box[3] ? copper.slice(1, -1) : copper;
  // A land no wider than the hole is drilled away: a film may draw it (`drawn`), and the wall of a plated hole is the
  // copper there (`barrel`), as on a layer with no land at all, and beside a land that leaves a part of the hole out.
  const covers = (land, hole) => land.length && rim(hole).every(q => land.some(s => pointGap(...q, s) <= 1e-9));
  function pad(p, id, what, net, layer, x, y, angle) {
    const key = keyOf(layer), layers = {}, drawn = {}, bare = p.plated === false && p.drill >= Math.min(p.w, p.h), there = p.drill > 0 ? drilled(x, y) : copper;
    for (const l of key === "Multi" ? there : there.filter(c => c === key)) {
      const land = {...p, ...p.padStack?.[l]}, size = Math.min(land.w, land.h);
      if (size > 0) (size > p.drill || !p.drill ? layers : drawn)[l] = [padShape(land, x, y, angle)];
    }
    const hole = p.drill > 0 ? {shape: holeShape(p, x, y, angle), plated: p.plated !== false, layers: there} : null;
    const barrel = hole?.plated ? Object.fromEntries(there.filter(l => !covers(layers[l] || [], hole.shape)).map(l => [l, [hole.shape]])) : {};
    out.push({id, what: bare ? "unplated hole" : what, net: net || "", layers, drawn, barrel, hole, at: [x, y]});
  }
  function via(v, id, what, net, x, y) {
    const all = span(v.fromLayer || "Top", v.toLayer || "Bottom"), on = all.filter(l => drilled(x, y).includes(l)), layers = {}, drawn = {}, shape = {k: "circle", x, y, r: v.drill / 2};
    for (const l of on) { const size = v.padStack?.[l]?.diameter ?? v.diameter; if (size > 0) (size > v.drill ? layers : drawn)[l] = [{k: "circle", x, y, r: size / 2}]; }
    out.push({id, what: (all.length < copper.length ? "blind " : "") + what, net: net || "", layers, drawn, barrel: Object.fromEntries(on.filter(l => !layers[l]).map(l => [l, [shape]])), hole: {shape, plated: true, layers: on}, at: [x, y]});
  }
  for (const i of items) {
    if (i.kind === "track") out.push({id: i.id, what: "track", net: i.net || "", layers: {[keyOf(i.layer)]: strokes(i.points, i.width)}, at: i.points[0]});
    else if (i.kind === "via") via(i, i.id, "via", i.net, i.x, i.y);
    else if (i.kind === "pad") pad(i, i.id, !(i.drill > 0) ? "pad" : keyOf(i.layer) === "Multi" ? i.slotLength ? "slot" : "through pad" : "drilled pad on one layer", i.net, i.layer, i.x, i.y, i.angle || 0);
    else if (i.kind === "graphic" && copper.includes(keyOf(i.layer)) && i.fill) { const s = {k: "poly", rings: [i.points]}; out.push({id: i.id, what: "copper drawing", net: i.net || "", layers: {[i.layer]: [s]}, at: insideOf(s)}); }
    else if (i.kind === "part") {
      // A part on the bottom keeps its footprint as drawn: only pads and shapes that name no layer take the part's.
      const def = defs.get(i.def), side = keyOf(i.layer || "Top");
      const place = (x, y) => { const q = turn([x, y], i.angle || 0); return [i.x + q[0], i.y + q[1]]; };
      for (const p of def.footprint.pads) if (p.kind === "via") via(p, i.id, "part's via", p.net, ...place(p.x, p.y)); else pad(p, i.id, p.drill > 0 ? "part's through pad" : "part's pad", i.pinNets?.[p.number], p.layer || (p.drill > 0 ? "Multi" : side), ...place(p.x, p.y), (i.angle || 0) + (p.angle || 0));
      for (const s of def.footprint.shapes || []) if (copper.includes(keyOf(s.layer || ""))) {
        const points = s.points.map(q => place(...q));
        out.push({id: i.id, what: "footprint copper", net: null, layers: {[keyOf(s.layer)]: strokes(points, s.width)}, at: points[0]});
      }
    }
  }
  // On an internal plane a hole passes through an opening in the copper, or joins it: it has no land there.
  for (const i of items) if (i.powerPlane && !i.shelved) for (const t of out) if (t.hole?.plated && t.layers[i.layer]) { t.barrel = {...t.barrel, [i.layer]: [t.hole.shape]}; delete t.layers[i.layer]; }
  // Copper of a footprint belongs to the net of the part's pad it touches, and to none when it touches none.
  for (const t of out) if (t.net === null) t.net = out.find(o => o.id === t.id && o !== t && o.net && Object.keys(t.layers).some(l => o.layers[l] && gapOf(t.layers[l], o.layers[l], 1) === 0))?.net || "";
  return out;
}

// The copper a board stores for its pours, one thing for each separate piece.
function storedAreas(doc, contours) {
  return (doc.pcbDrawing?.pours || []).map((r, n) => {
    const shape = {k: "poly", rings: contours(r).map(ring => flat(ring))};
    return {id: r.polygon ?? null, n, net: r.net || "", layers: {[keyOf(r.layer)]: [shape]}, at: insideOf(shape)};
  });
}

// ---------------------------------------------------------------- films
// The written files as the board they make: images per copper layer on one grid, and drill hits with the layers they pass.
function films(files, outline, inner, pixel) {
  const xs = outline.map(p => p[0]), ys = outline.map(p => p[1]), ox = Math.min(...xs), oy = Math.max(...ys);
  const grid = Gerber.gridFor([[-1, -1, Math.max(...xs) - ox + 1, oy - Math.min(...ys) + 1]], pixel, 0), copper = copperOf(inner), images = {}, others = {}, drills = [], strokes = {};
  for (const f of files) {
    if (f.kind === "gerber") {
      const parsed = Gerber.parseGerber(f.content), copperFile = /%TF\.FileFunction,Copper,L(\d+)/.exec(f.content), layer = copperFile ? copper[copperFile[1] - 1] : (/%TF\.FileFunction,([^*]*)\*/.exec(f.content) || [, f.name])[1];
      (copperFile ? images : others)[layer] = Gerber.rasterize(parsed.shapes, grid);
      strokes[layer] = parsed.shapes.filter(s => s.k === "capsule").map(s => ({k: "capsule", x1: s.x1 + ox, y1: oy - s.y1, x2: s.x2 + ox, y2: oy - s.y2, r: s.r}));
    } else if (f.kind === "drill") {
      const parsed = Gerber.parseExcellon(f.content), pair = /;LAYER_PAIR=(.+?) - (.+)/.exec(f.content), on = pair ? copper.slice(copper.indexOf(pair[1].trim()), copper.indexOf(pair[2].trim()) + 1) : copper;
      const plated = !/NonPlated|TYPE=NON/i.test(f.content);
      for (const h of parsed.hits) drills.push({shape: {k: "circle", x: h.x + ox, y: oy - h.y, r: h.d / 2}, plated, layers: on});
      for (const s of parsed.slots) drills.push({shape: {k: "capsule", x1: s.a[0] + ox, y1: oy - s.a[1], x2: s.b[0] + ox, y2: oy - s.b[1], r: s.d / 2}, plated, layers: on});
    }
  }
  for (const l of copper) images[l] ??= new Uint8Array(grid.w * grid.h);
  // Board coordinates to the image and back.
  const at = (x, y) => { const i = Math.floor((x - ox - grid.x0) / grid.s), j = Math.floor((oy - y - grid.y0) / grid.s); return i < 0 || j < 0 || i >= grid.w || j >= grid.h ? -1 : j * grid.w + i; };
  const point = k => [ox + grid.x0 + (k % grid.w + .5) * grid.s, oy - grid.y0 - (Math.floor(k / grid.w) + .5) * grid.s];
  // Paints board shapes into an image, grown by `grow` (a polygon by its edges drawn that wide); shrunk when it is negative.
  function paint(image, shapes, grow = 0, value = 1) {
    const put = ([x, y]) => [x - ox, oy - y], list = [];
    for (const s of shapes) {
      if (s.k === "circle") { const [x, y] = put([s.x, s.y]); if (s.r + grow > 0) list.push({k: "circle", x, y, r: s.r + grow, dark: value}); }
      else if (s.k === "capsule") { const a = put([s.x1, s.y1]), b = put([s.x2, s.y2]); if (s.r + grow > 0) list.push({k: "capsule", x1: a[0], y1: a[1], x2: b[0], y2: b[1], r: s.r + grow, dark: value}); }
      else {
        // A polygon is painted on its own part of the image, then its edges, then laid over the whole.
        const box = boxOf(s), pad = Math.abs(grow) + 2 * grid.s, [ax, ay] = put([box[0], box[3]]), [bx, by] = put([box[2], box[1]]);
        const i0 = Math.max(0, Math.floor((ax - pad - grid.x0) / grid.s)), j0 = Math.max(0, Math.floor((ay - pad - grid.y0) / grid.s));
        const own = {s: grid.s, w: Math.min(grid.w, Math.ceil((bx + pad - grid.x0) / grid.s)) - i0, h: Math.min(grid.h, Math.ceil((by + pad - grid.y0) / grid.s)) - j0, x0: grid.x0 + i0 * grid.s, y0: grid.y0 + j0 * grid.s};
        if (!(own.w > 0 && own.h > 0)) continue;
        const area = Gerber.rasterize(s.rings.map((r, i) => ({k: "poly", rings: [r.map(put)], dark: i === 0})), own);
        if (grow) Gerber.rasterize(edgesOf(s).map(([p, q]) => { const a = put(p), b = put(q); return {k: "capsule", x1: a[0], y1: a[1], x2: b[0], y2: b[1], r: Math.abs(grow), dark: grow > 0}; }), own, area);
        for (let j = 0, k = 0; j < own.h; j++) for (let i = 0; i < own.w; i++, k++) if (area[k]) image[(j + j0) * grid.w + i + i0] = value;
      }
    }
    if (list.length) Gerber.rasterize(list, grid, image);
    return image;
  }
  return {grid, images, others, drills, strokes, copper, at, point, paint, blank: () => new Uint8Array(grid.w * grid.h)};
}

// The connected pieces of an image (4-neighbours): labels per pixel from `first`, and the count.
function pieces(image, w, h, labels, first) {
  const parent = [0], find = a => { while (parent[a] !== a) a = parent[a] = parent[parent[a]]; return a; };
  for (let j = 0, k = 0; j < h; j++) for (let i = 0; i < w; i++, k++) {
    if (!image[k]) { labels[k] = 0; continue; }
    const left = i && image[k - 1] ? find(labels[k - 1]) : 0, up = j && image[k - w] ? find(labels[k - w]) : 0;
    if (left && up) { labels[k] = Math.min(left, up); parent[Math.max(left, up)] = labels[k]; }
    else if (left || up) labels[k] = left || up;
    else { parent.push(parent.length); labels[k] = parent.length - 1; }
  }
  const names = new Map(); let n = first;
  for (let k = 0; k < labels.length; k++) if (labels[k]) { const r = find(labels[k]); let v = names.get(r); if (!v) names.set(r, v = n++); labels[k] = v; }
  return n;
}
// What the films join: the copper pieces of every layer, joined where a plated hole's wall meets them.
// islandAt(layer, x, y) gives a piece's group, or 0 off copper.
function islands(film) {
  const {grid, copper} = film, labels = {}; let n = 1;
  for (const l of copper) { labels[l] = new Int32Array(grid.w * grid.h); n = pieces(film.images[l], grid.w, grid.h, labels[l], n); }
  const parent = Array.from({length: n}, (_, i) => i), find = a => { while (parent[a] !== a) a = parent[a] = parent[parent[a]]; return a; };
  // The labels of the copper at the wall of a hole, layer by layer.
  function* around(h) {
    const s = h.shape, ends = s.k === "circle" ? [[s.x, s.y]] : [[s.x1, s.y1], [s.x2, s.y2]];
    for (const l of h.layers) for (const [x, y] of ends) for (let a = 0; a < 16; a++) {
      const k = film.at(x + s.r * Math.cos(a * Math.PI / 8), y + s.r * Math.sin(a * Math.PI / 8)), v = k < 0 ? 0 : labels[l][k];
      if (v) yield v;
    }
  }
  for (const h of film.drills) if (h.plated) { let first = 0; for (const v of around(h)) if (first) parent[find(v)] = find(first); else first = v; }
  return {islandOf: h => { for (const v of around(h)) return find(v); return 0; }, islandAt: (l, x, y) => { const k = film.at(x, y); return k < 0 || !labels[l]?.[k] ? 0 : find(labels[l][k]); }};
}

module.exports = {displayOf, keyOf, copperOf, things, storedAreas, insideOf, films, islands, pieces, gapOf, pointGap, depth, inRings, boxOf, edgesOf};
