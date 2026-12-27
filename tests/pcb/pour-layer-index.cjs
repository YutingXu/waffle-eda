"use strict";
// The by-layer item index of a repour run (polygon-pour.js itemsByLayer): a pour prepared from its
// layer's list gives exactly the task it gives from the whole board, shape for shape. Boards with
// parts on both sides, through and surface pads, drilled pads with a land on one layer, vias, tracks, labels and filled graphics on several
// layers, keep-out layer tracks, a footprint keep-out shape, and cutout polygons on one layer and on
// Multi; pours on four layers. The lists are also short: a layer's list leaves out what is on the
// other layers.
// Run: node tests/pcb/pour-layer-index.cjs
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "net-ties", "parts", "nav-common", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals",
  "rules", "viastack", "polygon-pour"]) require(P.appFile(m + ".js"));
require("../pcb/dense-board.js");
const A = Waffle, PP = WafflePolygonPour, I = PP._internal;
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const rect = (a, b, c, e) => [[a, b], [c, b], [c, e], [a, e]];
function board(seed) {
  const r = rng(seed), {d, defs} = makeWaffleBenchmarkBoard(24), w = d.outline[1][0], h = d.outline[2][1];
  const layers = ["Top", "Inner 1", "Inner 2", "Bottom"];
  let k = 0;
  for (const i of d.items) {
    if (i.kind === "part") { i.pinNets = {"1": "N" + (k % 9), "2": "N" + ((k + 1) % 9)}; if (k % 3 === 0) i.layer = "Bottom"; }
    else if (i.kind !== "track") i.net = "N" + (k % 9);
    else { i.net = "N" + (k % 9); i.layer = layers[Math.floor(r() * layers.length)]; }
    k++;
  }
  const at = () => [2 + r() * (w - 4), 2 + r() * (h - 4)];
  for (let n = 0; n < 12; n++) { const [x, y] = at(); d.items.push({id: "ko" + n, kind: "track", layer: "Keepout", width: .3, points: [[x, y], [x + 2, y + 1]]}); }
  for (let n = 0; n < 12; n++) { const [x, y] = at(); d.items.push({id: "lb" + n, kind: "label", layer: layers[n % 4], x, y, size: 1, text: "T" + n}); }
  for (let n = 0; n < 12; n++) { const [x, y] = at(); d.items.push({id: "gf" + n, kind: "graphic", layer: layers[n % 4], net: "N" + (n % 9), fill: true, width: 0, points: rect(x, y, x + 1.5, y + 1)}); }
  for (let n = 0; n < 8; n++) { const [x, y] = at(); d.items.push({id: "sm" + n, kind: "pad", layer: n % 2 ? "Bottom" : "Top", net: "N" + (n % 9), x, y, w: 1, h: .7, shape: "rect"}); }
  for (let n = 0; n < 8; n++) { const [x, y] = at(); d.items.push({id: "th" + n, kind: "pad", layer: "Multi", net: "N" + (n % 9), x, y, w: 1.4, h: 1.4, drill: .7, shape: "round"}); }
  for (let n = 0; n < 8; n++) { const [x, y] = at(); d.items.push({id: "od" + n, kind: "pad", layer: layers[n % 4], net: "N" + (n % 9), x, y, w: 1.4, h: 1.4, drill: .7, shape: "round"}); }
  // A custom land that reaches well out of its pad's own size.
  for (let n = 0; n < 6; n++) { const [x, y] = at(); d.items.push({id: "cl" + n, kind: "pad", layer: n % 2 ? "Bottom" : "Top", net: "N7", x, y, w: 1, h: 1, shape: "custom", poly: [[-.5, -.5], [9, -.5], [9, .5], [-.5, .5]]}); }
  for (let n = 0; n < 6; n++) { const [x, y] = at(); d.items.push({...PP.make(rect(x, y, x + 3, y + 2), {layer: n % 2 ? "Multi" : layers[n % 4]}), id: "cut" + n, cutout: true}); }
  // A part whose footprint carries a keep-out shape and a silk shape.
  const def = {...defs.values().next().value, id: "ko-part", footprint: {pads: [{number: "1", x: -1, y: 0, w: .8, h: .8, shape: "rect", layer: "Top"}, {number: "2", x: 1, y: 0, w: 1.2, h: 1.2, drill: .6, shape: "round", layer: "Multi"}, {number: "3", x: 0, y: 1, w: .9, h: .9, drill: .5, shape: "round", layer: "Inner 1"}],
    shapes: [{kind: "path", layer: "Keepout", keepout: true, width: .2, points: [[-2, -1.5], [2, -1.5]]}, {kind: "path", style: "silk", width: .15, points: [[-2, 1.5], [2, 1.5]]}]}};
  defs.set(def.id, def);
  for (let n = 0; n < 6; n++) { const [x, y] = at(); d.items.push({id: "kp" + n, kind: "part", def: def.id, ref: "K" + n, x, y, angle: n * 30, layer: n % 2 ? "Bottom" : "Top", pinNets: {"1": "N1", "2": "N2"}}); }
  // Many small pours: their run reads only the rows near each.
  for (let n = 0; n < 40; n++) { const [x, y] = at(); d.items.push({...PP.make(rect(x, y, x + 2, y + 1.5), {layer: layers[n % 4], net: "N" + (n % 9), pourIndex: 10 + n, connectStyle: "relief"}), id: "tiny" + n}); }
  layers.forEach((layer, j) => {
    d.items.push({...PP.make(rect(1, 1, w - 1, h - 1), {layer, net: "N" + j, pourIndex: 2 * j, removeDeadCopper: j === 1, ...(j === 2 ? {connectStyle: "relief"} : {})}), id: "big" + j});
    d.items.push({...PP.make(rect(w / 4, h / 4, w / 2, h / 2), {layer, net: "N" + (j + 4), pourIndex: 2 * j + 1}), id: "small" + j});
  });
  const p = A.project("Layer index"); p.documents = [d]; p.library = [...defs.values()];
  return {project: p, doc: d, defs: new Map(p.library.map(x => [x.id, x]))};
}
const view = job => job.task ? {shapes: job.task.shapes.map(s => [s.cls, s.sign, Array.from(s.ring), s.tags ? Array.from(s.tags) : null]), anchors: job.task.anchors.map(a => Array.from(a)),
  links: job.links, K: job.task.K, hasBoard: job.task.hasBoard, connections: job.stats?.connections?.length ?? null} : null;
let pours = 0, shapes = 0;
for (const seed of [1, 2, 3]) {
  const {project, doc, defs} = board(seed), byLayer = I.itemsByLayer(doc, defs), run = I.runItemsByLayer(doc, defs);
  assert.ok(byLayer && byLayer.size === 4, "one list for each pour layer");
  for (const [layer, list] of byLayer) {
    assert.ok(list.length < doc.items.length * .75, layer + " leaves out the other layers' items (" + list.length + " of " + doc.items.length + ")");
    let at = -1;
    for (const item of list) { const k = doc.items.indexOf(item, at + 1); assert.ok(k > at, "the list keeps board order"); at = k; }
  }
  for (const p of doc.items.filter(i => i.kind === "polygon" && !i.cutout)) {
    const whole = view(I.prepare(doc, defs, p, {project, byLayer: null})), indexed = view(I.prepare(doc, defs, p, {project, byLayer}));
    if (!/^tiny/.test(p.id)) assert.ok(whole && whole.shapes.length > 4, p.id + " has obstacles");
    assert.deepEqual(indexed, whole, "seed " + seed + " pour " + p.id + ": the same task from its layer's items");
    assert.deepEqual(view(I.prepare(doc, defs, p, {project, byLayer: run})), whole, "seed " + seed + " pour " + p.id + ": and from those of them near it");
    pours++; shapes += whole?.shapes.length || 0;
  }
  // A whole repour reads through the index (runContext): equal to a repour told to read every item.
  const indexed = PP.repourAll(doc, defs, {project, reuse: false}), whole = PP.repourAll(doc, defs, {project, reuse: false, byLayer: null});
  assert.deepEqual(indexed.regions, whole.regions, "seed " + seed + ": the same copper");
  assert.deepEqual(indexed.signatures, whole.signatures);
}
console.log("pour-layer-index: " + pours + " pours prepared from their layer's items equal the whole-board read (" + shapes + " shapes)");
