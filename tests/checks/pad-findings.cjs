"use strict";
// Findings at different pads of one part are different problems: each has a key of its own that stays as the part moves,
// so a waiver covers one of them. A waiver saved before, under the one key they shared, still covers them all.
// Run: node tests/checks/pad-findings.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "design-query-record", "project-rules", "stackup", "pcb-appearance", "rules", "viastack", "creepage", "same-net-clearance", "z-clearance", "more-rules", "dfm", "drc-findings", "checks", "waivers"]) require(appFile(m + ".js"));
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
const dfmRows = p => WaffleDFM.run(board(p), defs(p), {minHole: .8, holeToHolePad: 1.2, viaToTrack: .5, pthToTrack: .5, maskWeb: .6, silkToPad: .2, preset: "fab"}, {project: p}).issues.map(i => WaffleChecks.fromDFM(i, board(p), "fab"));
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
console.log(passed + " pad finding tests passed");
