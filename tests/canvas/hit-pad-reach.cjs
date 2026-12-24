"use strict";
// A press near a footprint's pads hits the part exactly when its nearest pad (land or hole, on the layer the
// pad is shown on) is within the tolerance: the pads that cannot be nearest are left out by their reach about
// their centres (canvas.js padReach), and that must never leave out the one that is. Checked against every
// pad measured in full, for every pad shape, holes and slots, rows per layer, an outline of its own, on parts
// turned, mirrored and on either side, at several zooms.
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/packages/connectivity/connectivity.js");
require("../../app/kernel/model/spatial.js");
require("../../app/packages/pcb-editing/pcb-appearance.js");
require("../../app/shell/canvas-host/canvas.js");
const ctx = new Proxy({}, {get(o, k) { return o[k] ?? (() => ({width: 0})); }, set(o, k, v) { o[k] = v; return true; }});
const canvas = {getContext: () => ctx, getBoundingClientRect: () => ({width: 800, height: 600})};
const view = WaffleCanvas.create(canvas), A = globalThis.Waffle, PCB = globalThis.WafflePCBAppearance, L = globalThis.WaffleResolvedLand;
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pads = [
  {number: "1", x: -4, y: -2, w: 1.2, h: .5, shape: "rect", angle: 30, layer: "Top"},
  {number: "2", x: -1.5, y: -2, w: .8, h: 1.6, shape: "roundrect", roundrectRadiusRatio: .25, layer: "Top"},
  {number: "3", x: 1, y: -2, w: 1, h: 1, shape: "round", layer: "Top"},
  {number: "4", x: 4, y: -2, w: 2, h: .8, shape: "round", drill: .6, slotLength: 1.4, slotAngle: 20, layer: "Multi"},
  {number: "5", x: -4, y: 1, w: 1.6, h: .9, shape: "ellipse", angle: 45, layer: "Top"},
  {number: "6", x: -1.5, y: 1, w: 1.2, h: 1.2, shape: "octagon", layer: "Top"},
  {number: "7", x: 1, y: 1, w: .8, h: .6, shape: "custom", poly: [[-.5, -.3], [1.6, -.4], [.2, .9]], layer: "Top"},
  {number: "8", x: 4, y: 1, w: .9, h: .9, shape: "round", drill: 1, layer: "Multi"},
  {number: "9", x: -3, y: 4, w: .6, h: .6, shape: "rect", drill: .3, layer: "Multi", stackMode: "full",
    padStack: {Top: {w: 2.2, h: .5, x: -2.4, y: 4.3, shape: "rect", angle: 15}, Bottom: {w: .4, h: 1.8, shape: "roundrect"}, Mid: {w: 1, h: 1}}},
  {number: "10", x: 2, y: 4.5, w: 3, h: .3, shape: "rect", layer: "Top"},
  // A hole with no land, and a slot longer than its land: the hole reaches past the land.
  {number: "", x: 6, y: 4.5, drill: 1.2, layer: "Multi"},
  {number: "12", x: -6, y: -5, w: .5, h: .5, shape: "round", drill: .4, slotLength: 2.4, slotAngle: 60, layer: "Multi"},
];
// The courtyard sits far from the pads: no press near them is inside the body.
const defs = new Map([["mix", {id: "mix", name: "MIX", footprint: {pads, shapes: [], courtyard: [[40, 40], [41, 40], [41, 41]]}}]]);
// Nearest pad as the land and hole are measured in full (canvas.js distanceToPad, every pad).
function nearest(part, p, layer) {
  const q = A.rotate([p[0] - part.x, p[1] - part.y], -(part.angle || 0)); if (part.mirror) q[0] = -q[0];
  let best = Infinity;
  for (const pad of pads) {
    const g = PCB.padGeometry(pad, layer, WaffleLayers.padLayer(part, pad));
    let d = g && !g.holeOnly ? L.distance(g, q, [g.x, g.y]) : Infinity;
    if (pad.drill > 0) {
      const core = pad.slotLength > pad.drill ? A.drillCore(pad, [pad.x, pad.y], pad.angle || 0) : null;
      if (core?.length === 2) d = Math.min(d, Math.max(0, A.nearSegment(q, core[0], core[1]) - pad.drill / 2));
      else if (g?.holeOnly) d = Math.min(d, Math.max(0, Math.hypot(q[0] - pad.x, q[1] - pad.y) - pad.drill / 2));
    }
    best = Math.min(best, d);
  }
  return best;
}
let checked = 0, hit = 0;
for (const pose of [{angle: 0}, {angle: 37}, {angle: 90, mirror: true, layer: "Bottom"}, {angle: 215}, {angle: 0, layer: "Bottom", mirror: true}]) {
  const doc = A.sheet("pcb", "Pads");
  doc.stackup = {layers: [{name: "Top"}, {name: "Inner 1"}, {name: "Bottom"}]};
  const part = {id: "u", kind: "part", def: "mix", x: 10, y: 10, ...pose};
  doc.items.push(part);
  view.fit(doc, defs);
  view.render(doc, defs, {grid: false});
  for (const zoom of [1, 3, 8]) {
    view.fit(doc, defs);
    for (let z = 1; z < zoom; z++) view.zoom(1.6);
    const tol = 5 / view.scale();
    for (const layer of ["Top", "Bottom", "Inner 1"]) {
      // (Text is on the silk layers, hidden: only the pads can be hit.)
      const opts = {layer, layerMode: "all", hidden: new Set(["Silk", "Bottom silk"])};
      for (let k = 0; k < 300; k++) {
        const pad = pads[Math.floor(rnd() * pads.length)], row = pad.padStack?.Top || pad, reach = Math.max(row.w ?? 1, row.h ?? 1, pad.slotLength || 0, pad.drill || 0, ...(pad.poly || []).map(q => 2 * Math.hypot(q[0], q[1]))) / 2 + 2 * tol;
        const local = [(row.x ?? pad.x) + (rnd() - .5) * 2 * reach, (row.y ?? pad.y) + (rnd() - .5) * 2 * reach];
        const p = A.world(local, part), d = nearest(part, p, layer);
        if (Math.abs(d - tol) < 1e-6) continue;
        const got = view.hit(doc, defs, p, opts)?.id === "u";
        assert.equal(got, d <= tol, JSON.stringify({pose, zoom, layer, p, d, tol, pad: pad.number}));
        checked++; if (got) hit++;
      }
    }
  }
}
assert.ok(hit > checked / 4 && hit < checked * 3 / 4, "both hits and misses: " + hit + " of " + checked);
console.log("hit-pad-reach: ok (" + checked + " points, " + hit + " on a pad)");
