"use strict";
// The canvas's connection lines read the stored pours' contacts with the board's project, as a batch
// check does (rules.js: WaffleConnectivity.inspect(doc, defs, undefined, {project})): a pour poured with
// the project's rules joins the copper it touches. Read without the project, the same pour reads as
// stale and joins nothing, and the lines would not be the airwires the check reports. Both paths of the
// canvas are compared after each edit and refill: the pass run at once, and the one the editor stages
// after an edit (connectivity-live.js deferAirwires).
// Run: node tests/canvas/canvas-airwires-pour-project.cjs
const assert = require("node:assert/strict");
const P = require("../support/app-source-paths.cjs");
for (const m of ["model", "net-ties", "parts", "nav-common", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals",
  "rules", "viastack", "polygon-pour", "connectivity", "connectivity-live", "canvas"]) require(P.appFile(m + ".js"));
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const A = Waffle, R = WaffleRules, PP = WafflePolygonPour, C = WaffleConnectivity;

// Two GND vias far apart under a GND pour, and a SIG track between two SIG vias, on a project whose
// clearance rule (0.4 mm) is not the default one.
const via = (id, net, x, y) => ({id, kind: "via", net, x, y, diameter: .6, drill: .3, layer: "Multi"});
const d = A.sheet("pcb", "Linked pour");
d.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
d.items.push(via("g1", "GND", 3, 3), via("g2", "GND", 25, 15), via("g3", "GND", 27, 4), via("s1", "SIG", 10, 10), via("s2", "SIG", 20, 10),
  {id: "t", kind: "track", net: "SIG", layer: "Top", width: .2, points: [[10, 10], [20, 10]]},
  {...PP.make([[1, 1], [29, 1], [29, 19], [1, 19]], {layer: "Top", net: "GND", pourIndex: 0}), id: "poly"});
const p = A.project("Linked pour"); p.documents = [d]; p.library = [];
const rules = R.kit.migrate(R.defaults()), clearance = rules.list.find(r => r.type === "clearance");
p.rules = {...rules, list: rules.list.map(r => r === clearance ? {...r, gap: .4} : r)};
const defs = new Map();
PP.apply(d, defs, {project: p});
assert.ok(d.pcbDrawing.pours.some(r => r.links?.length > 1), "the pour links copper (a linked pour)");
assert.equal(PP.inspectCopper(d, defs, {project: p}).state, "current", "poured with the project's rules");
assert.equal(PP.inspectCopper(d, defs).state, "current", "detached read of an unchanged board keeps its pour connections");
{
  const wide = {...p, rules: {...p.rules, list: p.rules.list.map(r => r.type === "clearance" ? {...r, gap: .8} : r)}};
  assert.equal(PP.inspectCopper(d, defs, {project: wide}).state, "stale", "a rule change in the project marks the pour stale when project is passed");
}

const ctx = new Proxy({}, {get: (t, k) => t[k] ?? (() => {})});
const view = WaffleCanvas.create({isConnected: true, getContext: () => ctx, getBoundingClientRect: () => ({width: 400, height: 300})}), I = view.internals();
view.onRepaint(() => {});
view.fit(d, defs);
// The batch answer: the airwires a batch check reads, and its Un-Routed findings.
const batch = () => C.inspect(d, defs, undefined, {project: p}).airwires;
const unrouted = () => R.drc(d, defs, p.rules, {project: p, types: ["unrouted"]}).violations.length;
const wires = list => list.map(w => [w.net, ...w.from, ...w.to].join()).sort();
// mode: "now" (the pass run at once), "staged" (the editor's path: an edit's pass staged, its first
// slice run in the edit's frame), "sliced" (the staged pass on a clock that ends every slice after one
// step, and another reader of the same board's graph between two slices, so the pass starts again on a
// graph of its own).
function compare(label, mode) {
  const queue = [], now = performance.now;
  if (mode !== "now") globalThis.WaffleNavHost = {stageEdit: (phase, key, fn) => { const job = {fn, live: true, current: () => job.live, cancel() { job.live = false; }}; queue.push(job); return job; }};
  let t = 0;
  if (mode === "sliced") performance.now = () => t += 5;
  try {
    view.invalidate(d);
    view.render(d, defs, {project: p, showUnrouted: true, grid: false});
    let shown = I.airwireConnectivity(d, defs), slices = 0;
    while (!shown && queue.length) {
      const job = queue.shift();
      if (job.live) job.fn(() => job.live, {timeRemaining: () => 4});
      if (mode === "sliced" && ++slices === 1) WaffleConnectivityLive.inspect(d, defs, undefined, {project: p});
      shown = I.airwireConnectivity(d, defs);
    }
    if (mode === "sliced") assert.ok(slices > 1, label + ": the pass ran in slices");
    assert.ok(shown, label + ": the canvas has its airwires");
    performance.now = now;
    const want = batch();
    assert.deepEqual(wires(shown.airwires), wires(want), label + " (" + mode + "): the canvas's airwires are the batch check's");
    assert.equal(shown.airwires.length, unrouted(), label + ": one Un-Routed finding per airwire");
    return want.length;
  } finally { performance.now = now; delete globalThis.WaffleNavHost; }
}
const both = label => { const n = compare(label, "now"); assert.equal(compare(label, "staged"), n); assert.equal(compare(label, "sliced"), n); return n; };
const refill = () => PP.apply(d, defs, {project: p, only: PP.inspectCopper(d, defs, {project: p}).stale});
const g2 = d.items.find(i => i.id === "g2"), g3 = d.items.find(i => i.id === "g3");

assert.equal(both("as poured"), 0, "the pour joins the GND vias");
g2.x = 24; refill();
assert.equal(both("a GND via moved inside the pour"), 0);
g3.x = 40; refill();
assert.equal(both("a GND via moved off the pour"), 1, "the via off the pour is one airwire");
g3.x = 27; refill();
assert.equal(both("moved back"), 0);
// A deferred pass that runs nothing in the edit's frame (no first slice) reads the same.
{
  const queue = [];
  let got = null;
  const stage = (kind, key, fn) => { const job = {fn, live: true, current: () => job.live, cancel() { job.live = false; }}; queue.push(job); return job; };
  WaffleConnectivityLive.deferAirwires(d, defs, undefined, stage, "key", () => true, result => { got = result; }, undefined, {project: p});
  while (!got && queue.length) { const job = queue.shift(); if (job.live) job.fn(() => job.live, {timeRemaining: () => 4}); }
  assert.deepEqual(wires(got.airwires), wires(batch()), "a deferred pass without a first slice reads the pours with the project");
}
console.log("ok - the canvas's airwires on a board with a linked pour are the batch check's, at once, staged and in slices");
