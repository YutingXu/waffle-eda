"use strict";
// Footprint copper that names no net is the copper of the part's pad it reaches (WaffleLandContours.partShapes), for
// the design rules and for a pour alike.
//   * a tab over a pad, a chain of segments from it, a circle: a pour of the pad's net joins them, a pour of another
//     net keeps its clearance, and the poured copper check finds nothing in either;
//   * copper that reaches no pad, another layer's pad or only the drill has no net, and both pours clear it;
//   * a net tie's copper has the tie's first net;
//   * copper poured round a pad's own tab reads stale, and a pour of another net keeps its signature.
const assert = require("node:assert/strict"), {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "pcb-appearance", "pcb-pours", "pcb-text-rich", "pcb-text", "stackup", "net-intent", "signals", "query", "net-ties", "land-contours",
  "rules", "project-rules", "viastack", "board-shape", "polygon-pour", "drc-pours", "undo-store"]) require(appFile(m + ".js"));
const {nativeRoundTrip} = require("../support/native-cad.cjs");
const P = WafflePolygonPour, I = P._internal, only = process.argv[2]; // (a case's name runs that case alone)
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]], GAP = .3;
let passed = 0;
const test = (name, run) => { if (only && !name.includes(only)) return; run(); passed++; console.log("ok - " + name); };

const pad = (number, x, y, more) => ({number, x, y, w: 1, h: 1, shape: "rect", layer: "Top", ...more});
const line = (points, more) => ({kind: "path", layer: "Top", width: .3, points, ...more});
const region = (points, more) => ({kind: "path", layer: "Top", width: 0, fill: true, closed: true, points, ...more});
// [the part's shapes, points of their copper, the net it has (null: none), more of the footprint]
const PARTS = {
  tab: {shapes: [region(rect(0, -.4, 3, .4))], at: [[2.5, 0]], net: "A"},
  chain: {shapes: [line([[0, 0], [0, 3]]), line([[0, 3], [3, 3]]), region(rect(2.8, 2.5, 4, 3.5))], at: [[0, 2], [2, 3], [3.8, 3]], net: "A"},
  circle: {shapes: [{kind: "circle", layer: "Top", x: 1, y: 0, r: .8, width: .3}], at: [[1.8, 0]], net: "A"},
  apart: {shapes: [region(rect(2, -.4, 3, .4))], at: [[2.5, 0]], net: null},
  behind: {shapes: [region(rect(0, -.4, 3, .4), {layer: "Bottom"})], at: [[2.5, 0]], net: null, layer: "Bottom"},
  multi: {shapes: [line([[0, 0], [0, 4]], {layer: "Multi"})], at: [], net: "A"}, // (a pour does not read it)
  drilled: {pads: [pad("1", 0, 0, {layer: "Multi", shape: "round", w: 3, h: 3, drill: 2})], shapes: [region(rect(-.2, -.2, .2, .2))], at: [[0, 0]], net: null},
  tie: {footprint: {netTie: true, netTieGroups: [["1", "2"]]}, pads: [pad("1", 0, 0), pad("2", 4, 0)], shapes: [line([[0, 0], [4, 0]])], at: [[2, 0]], net: "A", nets: {1: "A", 2: "B"}, tie: true},
};
function board(kind, net, angle = 0) {
  const project = Waffle.project("Footprint copper"), doc = project.documents.find(d => d.kind === "pcb"), k = PARTS[kind];
  project.library.push({id: "chip", name: kind, footprint: {name: kind, pads: k.pads || [pad("1", 0, 0)], shapes: k.shapes, ...k.footprint}});
  doc.outline = rect(0, 0, 40, 40);
  doc.items = [Object.assign(P.make(rect(1, 1, 39, 39), {layer: k.layer || "Top", net, clearance: GAP, connectStyle: "direct", removeDeadCopper: false}), {id: "pour"}),
    {id: "part", kind: "part", def: "chip", ref: "E1", value: "", x: 20, y: 20, angle, layer: "Top", pinNets: k.nets || {1: "A"}}];
  WaffleSignals.attach(project);
  const b = {project, doc, defs: new Map(project.library.map(d => [d.id, d])), kind: k};
  b.points = k.at.map(([x, y]) => Waffle.world([x, y], doc.items[1]));
  return b;
}
const fill = b => P.apply(b.doc, b.defs, {project: b.project, reuse: false});
const covered = (b, [x, y]) => b.doc.pcbDrawing.pours.some(r => P.rings(r).filter(q => I.core.pointInRing(x, y, q) === 1).length % 2 === 1);
const gap = (b, [x, y]) => { let d = Infinity; for (const r of b.doc.pcbDrawing.pours) for (const q of P.rings(r)) for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) d = Math.min(d, Waffle.nearSegment([x, y], [q[j], q[j + 1]], [q[i], q[i + 1]])); return d; };
const nets = b => WaffleRules.kit.extract(b.doc, b.defs, {project: b.project, copperOnly: true}).copper.filter(f => f.id === "part" && f.kind !== "pad" && f.kind !== "text").map(f => f.net);

test("a pour of a pad's net joins the pad's own tab, a pour of another net clears it, and the design rules agree", () => {
  for (const kind of Object.keys(PARTS)) for (const angle of [0, 30]) {
    const k = PARTS[kind], what = [kind, angle].join(" ");
    if (!k.at.length) continue;
    for (const net of ["A", "OTHER"]) {
      const b = board(kind, net, angle);
      fill(b);
      if (kind !== "circle") assert.deepEqual([...new Set(nets(b))], [k.net || ""], what + ": the rules' net"); // (a footprint's circle is no feature of the rules)
      for (const at of b.points) {
        const joined = net === k.net;
        assert.equal(covered(b, at), joined, what + ", poured with " + net + ": copper at " + at);
        if (!joined) assert.ok(gap(b, at) >= GAP - 1e-3, what + ": cleared");
      }
      const found = WaffleDRCPours.verify(b.doc, b.defs, WaffleRules.defaults(), {project: b.project}).violations;
      assert.deepEqual(found.map(v => v.title), [], what + ", poured with " + net);
      assert.deepEqual(P.stale(b.doc, b.defs, {project: b.project}), []);
    }
  }
});

test("copper from before reads stale round a pad's own tab only", () => {
  // The signatures of these boards while a pour cleared the tab.
  const before = {A: "5:05b5fab31d25ceb9", OTHER: "5:cdd9a5aa64e1e758"};
  for (const net of ["A", "OTHER"]) {
    const b = board("tab", net);fill(b);
    b.doc.pcbDrawing.pourSignatures = {pour: before[net]};b.doc.items[0].copperBasis.inputs = before[net];
    assert.deepEqual(P.stale(b.doc, b.defs, {project: b.project}), net === "A" ? ["pour"] : [], net);
  }
  // The net of a Multi shape changes no pour's copper: the signature stands as it was before.
  const multi = {Top: "5:ee62370008b3b0a2", Bottom: "5:6ca2c847d074dbc3"};
  for (const layer of ["Top", "Bottom"]) {
    const b = board("multi", "A");b.doc.items[0].layer = layer;fill(b);
    assert.equal(b.doc.pcbDrawing.pourSignatures.pour, multi[layer], "a Multi line on the pad, poured on " + layer);
  }
});

test("a saved board's joined tab is current, and a pad that changes net makes its tab's pour stale", () => {
  const b = board("chain", "A");fill(b);
  const saved = nativeRoundTrip(b.project), doc = saved.documents.find(d => d.kind === "pcb"), again = {...b, project: saved, doc, defs: new Map(saved.library.map(d => [d.id, d]))};
  WaffleSignals.attach(saved);
  assert.deepEqual(P.stale(doc, again.defs, {project: saved}), []);
  for (const at of b.points) assert.ok(covered(again, at), "the pour joins the chain");
  doc.items.find(i => i.id === "part").pinNets = {1: "B"};
  assert.deepEqual(P.stale(doc, again.defs, {project: saved}), ["pour"]);
  fill(again);for (const at of b.points) assert.ok(!covered(again, at) && gap(again, at) >= GAP - 1e-3);
});
console.log(passed + " pour-footprint-copper tests passed");
