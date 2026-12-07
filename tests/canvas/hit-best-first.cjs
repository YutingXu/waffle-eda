"use strict";
// view.hit() on a board judges objects best first and leaves out those that cannot win (canvas.js
// rankHits). Its answer must be the one the full walk gives: view.hits(..., 1)[0], which judges every
// object near the point. Checked on seeded random boards, small and of thousands of objects, at
// random points (on objects and anywhere), at several zooms, on every layer mode, active layer and side.
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/packages/connectivity/connectivity.js");
require("../../app/kernel/model/spatial.js");
require("../../app/packages/pcb-editing/pcb-appearance.js");
require("../../app/shell/canvas-host/canvas.js");
const ctx = new Proxy({}, {get(o, k) { return o[k] ?? (() => ({width: 0})); }, set(o, k, v) { o[k] = v; return true; }});
const canvas = {getContext: () => ctx, getBoundingClientRect: () => ({width: 800, height: 600})};
const view = WaffleCanvas.create(canvas);
let seed = 1;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pick = list => list[Math.floor(rnd() * list.length)];
// Footprints: a row of pads with a courtyard, a quad of pads with silk lines and no courtyard, a
// through-hole pair.
const rowPads = n => Array.from({length: n}, (_, k) => ({number: String(k + 1), x: (k - (n - 1) / 2) * .8, y: 0, w: .5, h: 1.2, shape: "rect", layer: "Top"}));
const defs = new Map([
  ["row", {id: "row", name: "ROW", footprint: {pads: rowPads(8), shapes: [{kind: "line", layer: "Top Courtyard", width: .05, points: [[-4, -1.2], [4, -1.2], [4, 1.2], [-4, 1.2], [-4, -1.2]]}], courtyard: [[-4, -1.2], [4, -1.2], [4, 1.2], [-4, 1.2]]}}],
  ["quad", {id: "quad", name: "QUAD", footprint: {pads: [[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([x, y], k) => ({number: String(k + 1), x, y, w: .6, h: .6, shape: "rect", layer: "Top"})),
    shapes: [{kind: "line", layer: "Silk", width: .15, points: [[-1.8, -1.8], [1.8, -1.8], [1.8, 1.8], [-1.8, 1.8], [-1.8, -1.8]]}]}}],
  ["tht", {id: "tht", name: "THT", footprint: {pads: [[-1.27, 0], [1.27, 0]].map(([x, y], k) => ({number: String(k + 1), x, y, w: 1.6, h: 1.6, shape: "circle", drill: .8, layer: "Multi"})), shapes: []}}],
]);
const layers = ["Top", "Bottom", "Inner 1", "Inner 2"];
function board(count, size) {
  const doc = Waffle.sheet("pcb", "Random " + count);
  doc.stackup = {layers: [{name: "Top"}, {name: "Inner 1"}, {name: "Inner 2"}, {name: "Bottom"}]};
  const at = () => [rnd() * size, rnd() * size];
  for (let k = 0; k < count; k++) {
    const r = rnd(), id = "o" + k, [x, y] = at();
    if (r < .15 && doc.items.at(-1)?.kind === "track") {
      // A segment that goes on from the last one, as a routed track or an outline is drawn: points on the
      // shared corner are inside both strokes.
      const last = doc.items.at(-1), q = last.points.at(-1);
      doc.items.push({...last, id, maskExpansion: undefined, points: [q.slice(), [q[0] + (rnd() - .5) * 4, q[1] + (rnd() - .5) * 4]]});
    } else if (r < .45) {
      const points = [[x, y]];
      for (let n = 0, m = 1 + Math.floor(rnd() * 3); n < m; n++) { const q = points.at(-1); points.push([q[0] + (rnd() - .5) * 6, q[1] + (rnd() - .5) * 6]); }
      const track = {id, kind: "track", net: "N" + (k % 9), layer: pick(layers), width: pick([.1, .15, .25, .5]), points};
      if (rnd() < .1) track.maskExpansion = .05;
      doc.items.push(track);
    } else if (r < .6) doc.items.push({id, kind: "via", net: "N" + (k % 9), x, y, diameter: pick([.4, .6, .8]), drill: .3});
    else if (r < .7) {
      const w = .5 + rnd() * 5, h = .5 + rnd() * 5;
      doc.items.push({id, kind: "polygon", net: "N" + (k % 9), layer: pick(layers), fill: rnd() < .7, width: pick([0, .1, .2]), points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]});
    } else if (r < .85) {
      const points = [[x, y], [x + (rnd() - .5) * 4, y + (rnd() - .5) * 4]];
      doc.items.push({id, kind: "graphic", layer: pick(["Silk", "Bottom silk", "Top mask", "Mechanical 1", ...layers]), width: pick([.05, .1, .2]), points, ...(rnd() < .2 ? {closed: true, points: [...points, [x, y + 1]]} : {})});
    } else doc.items.push({id, kind: "part", def: pick(["row", "quad", "tht"]), ref: "U" + k, x, y, angle: pick([0, 90, 45, 180]), ...(rnd() < .3 ? {layer: "Bottom", mirror: true} : {})});
  }
  return doc;
}
// Inside two strokes, distances are below zero: the wider track that goes on from the first one is nearer
// to a point inside both, though its box is no nearer than the first one's.
{
  const doc = Waffle.sheet("pcb", "Corner");
  doc.items.push({id: "a", kind: "track", net: "A", layer: "Top", width: .5, points: [[0, 0], [10, 0]]},
    {id: "b", kind: "track", net: "A", layer: "Top", width: .6, points: [[10, 0], [10, 10]]});
  for (let k = 0; k < 10; k++) doc.items.push({id: "v" + k, kind: "via", net: "B", x: 40 + k, y: 40, diameter: .6, drill: .3});
  view.fit(doc, defs);
  view.render(doc, defs, {grid: false});
  const opts = {layer: "Top", layerMode: "all", hidden: new Set()};
  assert.equal(view.hits(doc, defs, [9.95, .02], opts, 1)[0]?.id, "b");
  assert.equal(view.hit(doc, defs, [9.95, .02], opts)?.id, "b", "the nearer stroke wins inside both");
}
let checked = 0, hits = 0;
for (const [count, size, points] of [[24, 20, 400], [600, 60, 600], [4000, 160, 900]]) {
  const doc = board(count, size), ids = doc.items;
  view.setFlipped(false);
  view.fit(doc, defs);
  view.render(doc, defs, {grid: false});
  for (const zoom of [1, 4, 16]) {
    view.fit(doc, defs);
    for (let z = 1; z < zoom; z *= 2) view.zoom(2);
    for (let k = 0; k < points; k++) {
      const near = pick(ids), p = rnd() < .6 && near.x != null ? [near.x + (rnd() - .5) * 3, near.y + (rnd() - .5) * 3]
        : rnd() < .7 && near.points ? (q => rnd() < .5 ? q.slice() : [q[0] + (rnd() - .5) * .3, q[1] + (rnd() - .5) * .3])(pick(near.points)) : [rnd() * size, rnd() * size];
      const opts = {layer: pick([...layers, "Silk", "Top mask"]), layerMode: pick(["all", "dim", "single"]), hidden: new Set(rnd() < .2 ? [pick(layers)] : [])};
      if (rnd() < .1) opts.kinds = ["track", "via"];
      const flipped = rnd() < .25;
      view.setFlipped(flipped);
      const best = view.hit(doc, defs, p, opts), full = view.hits(doc, defs, p, opts, 1)[0] ?? null;
      view.setFlipped(false);
      assert.equal(best?.id ?? null, full?.id ?? null, `${count} objects, zoom ${zoom}, ${JSON.stringify({p, ...opts, hidden: [...opts.hidden], flipped})}`);
      checked++; if (best) hits++;
    }
  }
}
assert.ok(hits > checked / 3, "most points hit something: " + hits + " of " + checked);
console.log("hit-best-first: ok (" + checked + " points, " + hits + " hits)");
