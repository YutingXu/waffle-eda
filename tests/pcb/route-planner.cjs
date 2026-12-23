"use strict";
// Routing and power-plane proposals (app/packages/pcb-routing/route-planner.js, app/packages/pcb-pours/plane-planner.js), and the
// placement → routing chain with app/packages/pcb-placement/autoplace.js. Run with Node 18+ (node tests/pcb/route-planner.cjs)
// or JavaScriptCore (scripts/test-jsc.sh route-planner).
const assert = require("node:assert/strict");
const H = require("./autorouter.cjs");
require("../../app/packages/pcb-autorouter/fanout.js");
require("../../app/packages/pcb-stackup/stackup.js");
require("../../app/packages/pcb-editing/pcb-appearance.js");
require("../../app/packages/pcb-pours/pcb-pours.js");
require("../../app/packages/pcb-pours/polygon-pour.js");
require("../../app/packages/dfm-dfa/dfa.js");
require("../../app/packages/pcb-editing/rooms.js");
require("../../app/kernel/model/spatial.js");
require("../../app/packages/pcb-editing/pcb-draw.js"); // keep-outs for auto placement
require("../../app/kernel/model/board-edit.js");
require("../../app/packages/pcb-placement/autoplace.js");
require("../../app/packages/pcb-routing/route-planner.js");
require("../../app/packages/pcb-pours/plane-planner.js");
require("../../app/packages/thermal/ipc2152.js");
require("../../app/packages/calculators/calculators.js"); // plane necks: IPC-2152 track widths (the editor loads them in WafflePlanePlanner.ready)
const A = globalThis.Waffle, AR = globalThis.WaffleAutorouter, C = globalThis.WaffleConnectivity;
const RP = globalThis.WaffleRoutePlanner, PL = globalThis.WafflePlanePlanner, AP = globalThis.WaffleAutoplace;

const tests = [];
const test = (name, fn) => tests.push({name, fn});
const clone = v => JSON.parse(JSON.stringify(v));

test("classifies nets: power, differential pairs, critical (names and classes), the rest", () => {
  const doc = {kind: "pcb", items: [], rules: {format: "atrium-rules", version: 2, list: [], netClasses: {Fast: ["SPI_MOSI"], Power: ["VMOTOR"]},
    diffPairs: [{name: "USB", positive: "USB_P", negative: "USB_N"}]}};
  const g = RP.classify(new Set(["GND", "+3V3", "VMOTOR", "USB_P", "USB_N", "SYS_CLK", "SPI_MOSI", "LED1", "NET_A"]), doc, null, {critical: ["NET_A"]});
  assert.deepEqual(g.power, ["+3V3", "GND", "VMOTOR"]);
  assert.deepEqual(g.diffpair, ["USB_N", "USB_P"]);
  assert.deepEqual(g.critical, ["NET_A", "SPI_MOSI", "SYS_CLK"]);
  assert.deepEqual(g.other, ["LED1"]);
});

test("routes in priority order and reports every connection", () => {
  const {d, defs} = H.routingBoard({seed: 11, ics: 4, passives: 30, headers: 2});
  const before = C.inspect(d, defs).airwires.length;
  const r = RP.run(d, defs, {timeLimitMs: 20000});
  assert.equal(r.connections, before);
  assert.deepEqual(r.groups.slice(0, 1).map(g => g.group), ["power"], "power nets go first");
  const order = r.groups.map(g => g.group).filter(g => g !== "completion" && g !== "joint");
  assert.deepEqual(order, ["power", "diffpair", "critical", "other"].filter(x => order.includes(x)), "groups stay in priority order");
  assert.equal(r.routed + r.unrouted.length, before);
  assert.ok(r.routed / before > 0.9, r.routed + " of " + before + " routed");
  for (const u of r.unrouted) assert.ok(u.reason && u.net, "unrouted connections carry a reason");
  const fresh = new Set(d.items.filter(i => (i.kind === "track" || i.kind === "via") && !i.locked).map(i => i.id));
  assert.deepEqual(H.clearanceViolations(d, defs, fresh), []);
  assert.deepEqual(C.inspect(d, defs).shorts, []);
  const s = RP.summary(r);
  assert.ok(s.untrusted_design_text.unrouted.length === s.unrouted.length);
  assert.ok(s.unrouted.every(u => !("net" in u)), "net names only under untrusted_design_text");
});

test("nets and classes scope the plan; an unknown class is refused", () => {
  const {d, defs} = H.routingBoard({seed: 12, ics: 3, passives: 20, headers: 1});
  const one = C.inspect(d, defs).airwires.find(a => !/GND|VCC|V\d/.test(a.net)).net;
  const r = RP.run(d, defs, {nets: [one], timeLimitMs: 5000});
  assert.ok(r.connections >= 1);
  assert.ok(C.inspect(d, defs).airwires.every(a => a.net !== one));
  d.rules = d.rules || WaffleRules.create();
  d.rules.netClasses = {Sig: [one]};
  assert.throws(() => RP.run(d, defs, {classes: ["Nope"]}), /no net class Nope/);
  assert.match(RP.run(d, defs, {classes: ["Sig"]}).notes.join(" "), /Nothing to route/);
});

test("BGA fanout runs first on multi-layer boards", () => {
  const {d, defs} = H.routingBoard({seed: 9, bga: true, ics: 4, passives: 20, headers: 1});
  const cands = RP.fanoutCandidates(d, defs, C.inspect(d, defs).airwires, 4);
  assert.ok(cands.some(c => c.kind === "bga"));
  const r = RP.run(d, defs, {layers: ["Top", "Inner 1", "Inner 2", "Bottom"], timeLimitMs: 15000});
  assert.ok(r.fanout && r.fanout.vias > 0, "fanout added vias");
});

test("plane plan: two-layer board gets ground on Bottom, flood and supply pours on Top", () => {
  const {d, defs} = H.routingBoard({seed: 7, ics: 4, passives: 30, headers: 2});
  const p = PL.plan(d, defs, {});
  const gnd = p.assignments.filter(a => a.net === "GND");
  assert.ok(gnd.some(a => a.layer === "Bottom" && a.region === "board"), JSON.stringify(p.assignments.map(a => [a.layer, a.net])));
  assert.ok(p.nets.every(n => n.width > 0 && n.current > 0));
  const made = PL.apply(d, defs, p);
  assert.equal(made.polygons.length, p.assignments.filter(a => !a.exists).length);
  assert.ok(made.regions > 0, "the new pours were poured");
  const again = PL.plan(d, defs, {});
  assert.ok(again.assignments.every(a => a.exists), "a second plan finds the pours in place");
});

test("plane plan: four-layer stack puts ground next to Top and the main supply below it", () => {
  const {d, defs} = H.routingBoard({seed: 7, ics: 4, passives: 30, headers: 2});
  d.stackup = WaffleStackup.preset(4);
  const p = PL.plan(d, defs, {});
  const at = Object.fromEntries(p.assignments.filter(a => a.region === "board").map(a => [a.layer, a.net]));
  assert.equal(at["Inner 1"], "GND");
  assert.ok(at["Inner 2"] && at["Inner 2"] !== "GND", "main supply on Inner 2: " + JSON.stringify(at));
  assert.ok(!at.Top && !at.Bottom, "outer layers stay for signals");
  const forced = PL.plan(d, defs, {stackup: {Bottom: "GND"}, currents: {VCC: 5}});
  assert.ok(forced.assignments.some(a => a.layer === "Bottom" && a.net === "GND"));
  assert.throws(() => PL.plan(d, defs, {stackup: {"Inner 7": "GND"}}), /not a copper layer/);
});

test("plane plan: Plane-type layers get plane pours, other layers positive pours", () => {
  const {d, defs} = H.routingBoard({seed: 7, ics: 4, passives: 30, headers: 2});
  d.stackup = WaffleStackup.preset(6);
  const p = PL.plan(d, defs, {stackup: {"Inner 3": "GND"}, outerGround: true});
  const type = Object.fromEntries(p.copper.map(l => [l.key, l.type]));
  assert.ok(p.assignments.some(a => type[a.layer] === "Plane") && p.assignments.some(a => type[a.layer] === "Signal"), JSON.stringify(p.assignments.map(a => [a.layer, a.kind])));
  const [x0, y0] = d.outline.reduce((m, q) => [Math.min(m[0], q[0]), Math.min(m[1], q[1])], [Infinity, Infinity]);
  d.items.push({id: "gnd-via", kind: "via", x: x0 + 3, y: y0 + 3, diameter: .6, drill: .3, layer: "Multi", net: "GND"});
  PL.apply(d, defs, p);
  for (const a of p.assignments) {
    const pour = d.items.find(i => i.kind === "polygon" && i.layer === a.layer && i.net === a.net && i.pourIndex === a.pourIndex);
    assert.equal(a.kind, type[a.layer] === "Plane" ? "plane" : "pour");
    if (a.kind === "plane") assert.deepEqual(pour.powerPlane, {sourceLayer: WafflePolygonPour.planeSource(d, a.layer)}, a.layer + " " + a.net + " is a plane pour");
    else assert.equal(pour.powerPlane, undefined, a.layer + " " + a.net + " stays a positive pour");
  }
  const numbers = new Map(d.items.filter(i => i.powerPlane).map(i => [i.layer, i.powerPlane.sourceLayer]));
  assert.equal(new Set(numbers.values()).size, numbers.size, "one internal plane number per layer: " + JSON.stringify([...numbers]));
  assert.ok(d.items.filter(i => i.powerPlane).every(i => numbers.get(i.layer) === i.powerPlane.sourceLayer), "a layer's plane pours share its number");
  assert.ok(d.pcbDrawing.pours.some(r => r.layer === "Inner 1"), "the plane pours were poured");
  assert.deepEqual(Object.keys(PL.summary(p).assignments[0]).sort(), ["current_a", "exists", "index", "kind", "layer", "pour_index", "region", "track_width_mm", "vertices"], "propose_planes keeps its fields");
});

test("IPC-2152 track width through WaffleCalc; without WaffleCalc or IPC-2152 planning fails", () => {
  const a = PL.trackWidth(1, 10, 0.035, false), b = PL.trackWidth(3, 10, 0.035, false);
  assert.ok(b.width > a.width);
  assert.equal(a.method, "IPC-2152 (Brooks & Adam, WaffleCalc)");
  assert.equal(a.width, WaffleCalc.calculate("track_width", {current: 1, rise: 10, copper: 1, layer: "external"}).values.width);
  for (const [name, message] of [["WaffleCalc", /calculators module \(calculators\.js\), which is not loaded/], ["WaffleIPC2152", /IPC-2152 module \(ipc2152\.js\) is not loaded/]]) {
    const loaded = globalThis[name];
    delete globalThis[name];
    try { assert.throws(() => PL.trackWidth(1, 10, 0.035, false), message, name); } finally { globalThis[name] = loaded; }
  }
});

test("place then route: a 30-part design is placed inside the board and fully routed", () => {
  const lib = H.footprints(), defs = new Map(lib.map(x => [x.id, x]));
  const d = A.sheet("pcb", "Chain");
  d.outline = [[0, 0], [70, 0], [70, 50], [0, 50]];
  let n = 0;
  const part = (def, ref, nets) => d.items.push({id: "q" + (++n), kind: "part", def, ref, value: "", x: 90, y: n * 6, angle: 0, pinNets: nets, layer: "Top"});
  for (let i = 1; i <= 3; i++) {
    const nets = {4: "GND", 8: "VCC"};
    for (const k of [1, 2, 3, 5, 6, 7]) nets[k] = "S" + i + "_" + k;
    part("soic8", "U" + i, nets);
    for (let k = 0; k < 6; k++) part("r0603", "R" + (i * 10 + k), {1: "S" + i + "_" + [1, 2, 3, 5, 6, 7][k], 2: k < 3 ? "S" + (i % 3 + 1) + "_" + [5, 6, 7][k] : "GND"});
    part("r0603", "C" + i, {1: "VCC", 2: "GND"});
  }
  for (let j = 1; j <= 2; j++) part("hdr10", "J" + j, {1: "VCC", 2: "GND", 3: "S" + j + "_1", 4: "S" + (j + 1) + "_2"});
  while (d.items.length < 30) part("r0603", "R" + (90 + d.items.length), {1: "VCC", 2: "GND"});
  const project = {name: "Chain", library: lib, documents: [d]};
  const placed = AP.propose(project, d, defs, {seed: 1});
  const best = placed.alternatives[0];
  assert.equal(best.moves.length, 30);
  assert.equal(best.score.overlaps + best.score.outside + best.score.unplaced, 0);
  AP.applyMoves(d, project, best.moves, defs);
  const r = RP.run(d, defs, {project, timeLimitMs: 30000});
  assert.equal(r.unrouted.length, 0, JSON.stringify(r.unrouted.slice(0, 5)));
  const fresh = new Set(d.items.filter(i => i.kind === "track" || i.kind === "via").map(i => i.id));
  assert.deepEqual(H.clearanceViolations(d, defs, fresh), []);
  assert.deepEqual(C.inspect(d, defs).shorts, []);
  console.log("  chain: " + best.strategy + " airwires " + best.score.wirelength_mm + " mm; routed " + r.routed + "/" + r.connections + " with " + r.tracks + " tracks, " + r.vias + " vias in " + r.ms + " ms");
});

test("headless ops: plan leaves the project; proposal changes the working copy", () => {
  const {d, defs} = H.routingBoard({seed: 13, ics: 3, passives: 16, headers: 1});
  const lib = [...defs.values()], project = {name: "H", library: lib, documents: [d]};
  let work = null, touched = 0;
  const h = {project: () => work || project, mutable: () => (work ||= clone(project)), board: (p, id) => p.documents.find(x => x.kind === "pcb" && (!id || x.id === id)),
    defsOf: p => new Map(p.library.map(x => [x.id, x])), touched: () => touched++};
  const plan = RP.headless({mode: "plan", time_limit_ms: 3000}, h);
  assert.equal(work, null);
  assert.ok(plan.routed > 0);
  const planes = PL.headless({mode: "plan"}, h);
  assert.equal(work, null);
  assert.ok(planes.assignments.length > 0 && planes.untrusted_design_text.assignment_nets.length === planes.assignments.length);
  const made = PL.headless({}, h);
  assert.ok(made.created > 0 && touched === 1);
  assert.ok(work.documents[0].items.some(i => i.kind === "polygon"));
});

test("mergeVias skips illegal merges that violate clearance and updates interior vertices cleanly", () => {
  // Illegal merge: moving track from v2 to v1 would cross an obstacle pad of another net.
  const bBad = {kind: "pcb", outline: [[-2, -4], [12, -4], [12, 4], [-2, 4]], items: [
    {id: "v1", kind: "via", x: 2, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "A"},
    {id: "v2", kind: "via", x: 2.4, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "A"},
    {id: "obs", kind: "pad", x: 1.9, y: 0.8, w: 0.6, h: 0.6, shape: "round", layer: "Top", net: "B"},
    {id: "t1", kind: "track", layer: "Top", width: 0.25, net: "A", points: [[2.4, 0], [2.4, 3]]}
  ]};
  const mBad = RP.mergeVias(bBad, new Set(["obs"]), null, new Map());
  assert.equal(mBad, 0, "skips merge when relocated segment would violate clearance");
  assert.equal(bBad.items.filter(i => i.kind === "via").length, 2);

  // Legal merge with interior vertex at v2: updates interior vertex and simplifies collinear points.
  const bOk = {kind: "pcb", outline: [[-2, -4], [12, -4], [12, 4], [-2, 4]], items: [
    {id: "v1", kind: "via", x: 2, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "A"},
    {id: "v2", kind: "via", x: 2.4, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "A"},
    {id: "t1", kind: "track", layer: "Top", width: 0.25, net: "A", points: [[0, 0], [2.4, 0], [6, 0]]}
  ]};
  const mOk = RP.mergeVias(bOk, new Set(), null, new Map());
  assert.equal(mOk, 1, "merges close same-net vias when clear");
  assert.equal(bOk.items.filter(i => i.kind === "via").length, 1);
  assert.deepEqual(bOk.items.find(i => i.id === "t1").points, [[0, 0], [6, 0]], "interior vertex updated and simplified");
});

test("mergeVias uses exact AtriumRouter.check (rejects keepouts and uses exact rectangular pad geometry)", () => {
  // 1. Keepout in the path of the relocated track must block the merge.
  const bKeep = {kind: "pcb", outline: [[-2, -4], [12, -4], [12, 4], [-2, 4]], items: [
    {id: "v1", kind: "via", x: 2, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "A"},
    {id: "v2", kind: "via", x: 2.4, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "A"},
    {id: "ko", kind: "graphic", layer: "Keepout", fill: true, points: [[1.8, 0.5], [2.25, 0.5], [2.25, 1.2], [1.8, 1.2]]},
    {id: "t1", kind: "track", layer: "Top", width: 0.25, net: "A", points: [[2.4, 0], [2.4, 3]]}
  ]};
  assert.equal(RP.mergeVias(bKeep, new Set(["ko"]), null, new Map()), 0, "keepout blocks illegal via merge");
  assert.equal(bKeep.items.filter(i => i.kind === "via").length, 2);

  // 2. Elongated rectangular pad (w=3.0, h=0.4) at (3.2, 1.5): narrow edge is at x=1.7, y=1.3..1.7.
  // Relocated segment from (2,0) to (2.4,3) passes at x ≈ 2.2 at y=1.5 — INSIDE the rectangle, so rejected.
  const bRectHit = {kind: "pcb", outline: [[-2, -4], [12, -4], [12, 4], [-2, 4]], items: [
    {id: "v1", kind: "via", x: 2, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "A"},
    {id: "v2", kind: "via", x: 2.4, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "A"},
    {id: "rpad", kind: "pad", x: 3.2, y: 1.5, w: 3.0, h: 0.4, shape: "rect", layer: "Top", net: "B"},
    {id: "t1", kind: "track", layer: "Top", width: 0.25, net: "A", points: [[2.4, 0], [2.4, 3]]}
  ]};
  assert.equal(RP.mergeVias(bRectHit, new Set(["rpad"]), null, new Map()), 0, "exact rectangular pad collision blocks merge");

  // 3. Elongated rectangular pad (w=0.4, h=3.0) at (3.4, 1.5): exact x-edge is at 3.2 (clear of x=2..2.4 by >=0.8 mm),
  // whereas an approximate circular pad of radius max(w,h)/2 = 1.5 would falsely reach x=1.9 and reject!
  const bRectClear = {kind: "pcb", outline: [[-2, -4], [12, -4], [12, 4], [-2, 4]], items: [
    {id: "v1", kind: "via", x: 2, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "A"},
    {id: "v2", kind: "via", x: 2.4, y: 0, diameter: 0.6, drill: 0.3, layer: "Multi", net: "A"},
    {id: "rpad", kind: "pad", x: 3.4, y: 1.5, w: 0.4, h: 3.0, shape: "rect", layer: "Top", net: "B"},
    {id: "t1", kind: "track", layer: "Top", width: 0.25, net: "A", points: [[2.4, 0], [2.4, 3]]}
  ]};
  assert.equal(RP.mergeVias(bRectClear, new Set(["rpad"]), null, new Map()), 1, "exact rectangular pad geometry allows clear merge");
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log("ok   " + t.name); }
  catch (e) { failed++; console.log("FAIL " + t.name + ": " + e.message + "\n" + (e.stack || e)); }
}
if (failed) throw Error(failed + " route-planner test(s) failed");
