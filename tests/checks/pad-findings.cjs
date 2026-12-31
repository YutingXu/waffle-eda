"use strict";
// Findings at different pads of one part are different problems: each has a key of its own that stays as the part moves,
// so a waiver covers one of them. A waiver saved before, under the one key they shared, still covers them all.
// Run: node tests/checks/pad-findings.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "design-query-record", "project-rules", "stackup", "pcb-appearance", "rules", "viastack", "creepage", "same-net-clearance", "z-clearance", "more-rules", "dfm", "drc-findings", "dfm-findings", "checks", "waivers", "board-edit", "pcb-text"]) require(appFile(m + ".js"));
require("../support/drc-geometry.cjs");
const A = Waffle, R = WaffleRules, W = WaffleWaivers, F = WaffleFindings;
const pad = (number, x, y, more) => ({kind: "pad", number, layer: "Top", x, y, w: .5, h: .5, shape: "rect", ...more});
const hole = (number, x, y) => pad(number, x, y, {layer: "Multi", w: 1, h: 1, shape: "round", drill: .6, plated: true});
// Pads 1 to 3 beside one track, holes 4 to 6 in a row, 4 and 5 beside one via, and overlay lines over pads 1 and 2.
const footprint = {pads: [pad("1", 0, 0), pad("2", 1, 0), pad("3", 2, 0), hole("4", 0, 3), hole("5", 1.6, 3), hole("6", 3.2, 3)], shapes: [
  {kind: "line", layer: "Silk", width: .12, points: [[-.4, .1], [.4, .1]]}, {kind: "line", layer: "Silk", width: .12, points: [[.6, .1], [1.4, .1]]}]};
function project(turn = 0, dx = 0) {
  const p = A.project("Pads"), b = A.sheet("pcb", "Board"), U = {kind: "part", id: "u", ref: "U1", def: "f", layer: "Top", x: 10 + dx, y: 10, angle: turn, pinNets: {1: "A", 2: "B", 3: "C", 4: "D", 5: "E", 6: "F"}};
  const at = q => A.world(q, U);
  b.items = [U, {kind: "track", id: "t", layer: "Top", net: "GND", width: .2, points: [at([-1, -.4]), at([3, -.4])]},
    {kind: "via", id: "v", layer: "Multi", net: "GND", x: at([.8, 3])[0], y: at([.8, 3])[1], diameter: .4, drill: .2}];
  b.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
  p.library = [{id: "f", name: "F", prefix: "U", symbol: {shapes: [], pins: []}, footprint}];
  p.documents = [b];
  return p;
}
const board = p => p.documents[0], defs = p => new Map(p.library.map(f => [f.id, f]));
function drc(p) {
  const all = WaffleDesignQueryRecord.selector("all"), rule = (type, more) => ({id: type, type, name: type, enabled: true, priority: 1, scope: all, scope2: all, ...more});
  board(p).rules = p.rules = {format: "atrium-rules", version: 3, units: "mm", list: [rule("clearance", {gap: .4}), rule("holeSize", {min: .8, max: 5}), rule("holeToHole", {gap: 1.2}), rule("silkToMask", {gap: .2})]};
  return R.drc(board(p), defs(p), R.stored(board(p), p), {project: p, limit: 1e5, checkMode: "all"}).violations;
}
const rows = p => drc(p).map(v => WaffleDRCFindings.fromDRC(v, board(p)));
const dfmRows = p => WaffleDFM.run(board(p), defs(p), {minHole: .8, holeToHolePad: 1.2, viaToTrack: .5, pthToTrack: .5, maskWeb: .6, silkToPad: .2, preset: "fab"}, {project: p}).issues.map(i => WaffleDFMFindings.fromDFM(i, board(p), "fab"));
const keysOf = list => list.map(v => v.key).sort();
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

test("findings at different pads have different keys", () => {
  for (const [list, checks] of [[rows(project()), ["layout.clearance", "layout.holeSize", "layout.holeToHole", "layout.silkToMask"]],
    [dfmRows(project()), ["layout.fab.minHole", "layout.fab.holeToHole", "layout.fab.drillCopper", "layout.fab.silkPad", "layout.fab.maskWeb"]]]) {
    for (const check of checks) {
      const padsOf = new Map();
      for (const v of list) if (v.check === check) padsOf.set(v.key, (padsOf.get(v.key) || new Set()).add([...new Set(v.text.match(/U1-\d/g))].sort().join()));
      assert.ok(padsOf.size > 1, check + " is reported at several pads: " + list.map(v => v.check + " " + v.text).join("; "));
      for (const pads of padsOf.values()) assert.equal(pads.size, 1, check + " has one key for " + [...pads].join(" and "));
    }
  }
});
test("the keys stay as the part and its neighbours move and turn", () => {
  const pick = p => keysOf([...rows(p), ...dfmRows(p)].filter(v => v.objects.some(o => o.id === "u")));
  assert.deepEqual(pick(project(90, 12.345)), pick(project()));
});
test("a waiver covers the pad it was made for, and one saved before still covers them all", () => {
  const p = project(), list = rows(p).filter(v => v.check === "layout.clearance" && v.objects.some(o => o.id === "t"));
  assert.equal(list.length, 3, "pads 1, 2 and 3 are near the track");
  const w = W.waive(p, list[1], {});
  assert.deepEqual(W.match(p, rows(p)).waived.map(x => x.violation.text), [list[1].text]);
  const old = F.keyOf("layout.clearance", list[1].ruleName, ["u", "t"]);
  assert.ok(list.every(v => v.keys.includes(old)));
  w.key = old;
  assert.deepEqual(W.match(p, rows(p)).waived.map(x => x.violation.text), list.map(v => v.text));
  assert.deepEqual([...W.match(p, rows(p)).states.values()], ["holds"]);
});
test("objects of their own keep the key they had", () => {
  const v = {type: "clearance", ruleId: "r", ruleName: "Clearance", ...A.about({id: "t"}, {id: "v"}), actual: .1, required: .2};
  assert.deepEqual([v.within, WaffleDRCFindings.fromDRC(v, "b").key, WaffleDRCFindings.fromDRC(v, "b").keys], [undefined, F.keyOf("layout.clearance", "Clearance", ["t", "v"]), undefined]);
});
test("two pads of one part are told apart whichever comes first", () => {
  const parent = {id: "u"}, a = {id: "u", parent, item: pad("1", 0, 0)}, b = {id: "u", parent, item: pad("2", 1, 0)};
  assert.equal(A.about(a, b).within, A.about(b, a).within);
  assert.notEqual(A.about(a, b).within, A.about(a, a).within);
  const far = {id: "z", parent: {id: "z"}, item: pad("9", 0, 0)};
  assert.equal(A.about(a, far).within, A.about(far, a).within);
});
const rule = (type, more) => ({id: type, type, name: type, enabled: true, priority: 1, scope: WaffleDesignQueryRecord.selector("all"), scope2: WaffleDesignQueryRecord.selector("all"), ...more});
// A part with these pads and shapes at one place, a track under it, and what the rules and the fab's limits then find.
function small(pads, {shapes = [], list = [], limits, y = -.5, dx = 0, turn = 0, part} = {}) {
  const p = project(turn, dx), b = board(p), [U, track] = b.items;
  Object.assign(U, part); p.library[0].footprint = {pads, shapes}; b.items = [U, track];
  track.points = [[-1, y], [8, y]].map(q => A.world(q, U));
  b.rules = p.rules = {format: "atrium-rules", version: 3, units: "mm", list};
  const find = () => [...R.drc(b, defs(p), R.stored(b, p), {project: p, limit: 1e5, checkMode: "all"}).violations.map(v => WaffleDRCFindings.fromDRC(v, b)),
    ...limits ? WaffleDFM.run(b, defs(p), {preset: "fab", ...limits}, {project: p}).issues.map(i => WaffleDFMFindings.fromDFM(i, b, "fab")) : []];
  return {p, b, find, of: check => find().filter(v => v.check === check)};
}
test("a part taken to the other side keeps its waiver", () => {
  const {p, b, of} = small([pad("1", 0, 0), pad("2", 1.5, 0), pad("3", 3, 0)], {list: [rule("clearance", {gap: .4})]});
  const was = of("layout.clearance"), waived = was.find(v => /U1-2/.test(v.text));
  W.waive(p, waived, {});
  WaffleBoardEdit.flip(b, p, b.items.map(i => i.id));
  assert.equal(b.items[0].layer, "Bottom");
  assert.deepEqual(keysOf(of("layout.clearance")), keysOf(was));
  assert.deepEqual(W.match(p, of("layout.clearance")).waived.map(x => x.violation.key), [waived.key]);
});
test("a part's own text on copper keeps its key as the part moves", () => {
  const at = dx => keysOf(small([pad("1", 0, 0)], {dx, y: -1.6, list: [rule("clearance", {gap: .4})],
    part: {boardLabels: [{field: "ref", text: "REF", at: [0, -1.6], angle: 0, size: 1, layer: "Top", justify: "center"}]}}).of("layout.clearance"));
  assert.ok(at(0).length); assert.deepEqual(at(2.5), at(0));
});
test("the land and the hole of one pad, and pads of one number, have a waiver each", () => {
  const land = small([hole("1", 0, 0), hole("2", 3, 0)], {y: -.85, list: [rule("clearance", {gap: .4, objects: {"track-hole": .62}})]}), list = land.of("layout.clearance");
  assert.equal(new Set(list.map(v => v.key)).size, 4);
  for (const v of list) W.waive(land.p, v, {});
  assert.equal(W.match(land.p, land.of("layout.clearance")).active.length, 0);
  const silk = {shapes: [{kind: "line", layer: "Silk", width: .12, points: [[-1, 0], [4, 0]]}], limits: {silkToPad: .2}}, twins = [pad("S", 0, 0), pad("S", 3, 0)];
  const keys = turn => keysOf(small(twins, {...silk, turn}).of("layout.fab.silkPad"));
  assert.equal(new Set(keys(0)).size, 2); assert.deepEqual(keys(180), keys(0));
});
test("the fab's checks report every pair at a pad", () => {
  const {of} = small([hole("1", 0, 0), hole("2", 1.3, 0), hole("3", 0, 1.3)], {limits: {holeToHolePad: 1}});
  assert.deepEqual(of("layout.fab.holeToHole").map(v => v.text.match(/U1-\d/g).join()).sort(), ["U1-1,U1-2", "U1-1,U1-3"]);
});
test("a rule's finding and the fab's are one row at the same pads, and two at different ones", () => {
  const hv = WaffleDesignQueryRecord.selector("net", "A"), holes = [hole("1", 0, 0), hole("2", 1.4, 0), hole("3", 10, 0), hole("4", 10.9, 0)];
  const {p, find} = small(holes, {list: [rule("holeToHole", {gap: .9, scope: hv, scope2: hv})], limits: {holeToHolePad: .35}, part: {pinNets: {1: "A", 2: "A"}}});
  const rows = () => F.merge(find()).filter(v => v.check === "layout.holeToHole"), pads = list => list.map(v => v.text.match(/U1-\d/g).slice(0, 2).join()).sort();
  assert.deepEqual(pads(rows()), ["U1-1,U1-2", "U1-3,U1-4"]);
  W.waive(p, rows().find(v => /U1-1/.test(v.text)), {});
  assert.deepEqual(pads(W.match(p, rows()).active), ["U1-3,U1-4"]);
  const both = small(holes, {list: [rule("holeToHole", {gap: .9})], limits: {holeToHolePad: .85}}), merged = F.merge(both.find()).filter(v => v.check === "layout.holeToHole");
  assert.deepEqual([pads(merged), merged.map(v => v.members.length)], [["U1-1,U1-2", "U1-3,U1-4"], [2, 2]]);
  const ink = small([pad("1", 0, 0), pad("2", 1, 0)], {shapes: footprint.shapes, list: [rule("silkToMask", {gap: .1})], limits: {silkToPad: .15}});
  assert.deepEqual(F.merge(ink.find()).filter(v => v.check === "layout.silkToMask").map(v => v.members.length), [2, 2]);
});
// A check that names one neighbour of several (the first too close, the nearest of equals) names the one 0.8.9 named: its waiver is saved under that id.
test("waivers of the fab's checks saved by 0.8.9 still match, whichever track is first in the file", () => {
  const track = (id, ...points) => ({kind: "track", id, layer: "Top", net: id, width: .2, points}), land = (id, x, y) => ({...pad("1", x, y), id, net: "N", w: 1, h: 1, maskExpansion: 0});
  const tracks = [track("near", [8, 10.8], [12, 10.8]), track("far", [8, 9.5216], [12, 9.5216]), track("above", [28, 30.75], [32, 30.75]), track("below", [28, 29.65], [32, 29.65]),
    track("beside", [48, 50.82], [52, 50.82]), track("long", [49, 47.788], [300, 298.788])];
  for (const items of [tracks, tracks.slice().reverse()]) {
    const p = A.project("Waivers"), b = A.sheet("pcb", "Board");
    b.id = "board"; b.outline = [[0, 0], [310, 0], [310, 310], [0, 310]]; p.documents = [b];
    b.items = [land("p1", 10.2, 10.2), {kind: "via", id: "hole", layer: "Multi", net: "N", x: 30.2, y: 30.2, diameter: .4, drill: .3}, land("p2", 50.2, 50.2), ...items];
    // (as 0.8.9 wrote them for this board)
    b.drcWaivers = [
      {id: "w1", key: "layout.fab.drillCopper:2ff2bcce86a56ed4", check: "layout.fab.drillCopper", holds: "until-changed", objects: ["below", "hole"], geometry: {below: "8155010532b03699", hole: "0f53665507977b3d"}},
      {id: "w2", key: "layout.fab.maskTrace:cef0b2718335b31d", check: "layout.fab.maskTrace", holds: "while-not-worse", objects: ["far", "p1"], geometry: {far: "bd13b8930686c4ef", p1: "065d7a5037324cc8"}, measure: {actual: .07839999999999989, required: .2, limit: "min", unit: "mm"}},
      {id: "w3", key: "layout.fab.maskTrace:b50f6e2f3ce168c1", check: "layout.fab.maskTrace", holds: "while-not-worse", objects: ["long", "p2"], geometry: {long: "91738147eb050585", p2: "b21f965855daac48"}, measure: {actual: .0499066376115504, required: .2, limit: "min", unit: "mm"}}];
    const found = WaffleDFM.run(b, defs(p), {preset: "fab", maskToTrace: .2, viaToTrack: .5}, {project: p, checks: ["maskTrace", "drillCopper"]}).issues.map(i => WaffleDFMFindings.fromDFM(i, b, "fab")), m = W.match(p, found);
    assert.deepEqual([m.active.map(v => v.text), m.waived.length], [[], 3]);
  }
});
console.log(passed + " pad finding tests passed");
