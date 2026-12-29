"use strict";
// A refill re-runs only the checks that read poured copper (app/packages/drc/drc-view.js online): with a Polygon Connect rule in the rule set, a pour-only change used to
// make online DRC re-run every check on the board (its copper dependency is the whole pours list). Now
// only the types run again that rules.js says read where it lies (rulesReadingPours: Polygon Connect, Return Path,
// Creepage Distance and others), and the result equals a full check. A check that reads the board's copper says so.
// A check near an edit reads the poured copper of the whole board, also of a pour far from the edit.
// A pour's delete or shelve is such an edit, though its copper goes with it.
// Run: scripts/test-jsc.sh drc-pour-scope   (or node tests/checks/drc-pour-scope.cjs)
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "parts", "nav-common", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes", "net-intent", "net-intent-index", "signals",
  "rules", "viastack", "polygon-pour", "connectivity", "drc", "drc-findings", "checks", "drc-view", "undo-store", "via-fence", "si", "return-path", "impedance-checks", "ipc2152", "rigid-flex",
  "z-clearance", "creepage", "more-rules", "same-net-clearance", "dfa", "via-stubs", "board-edit", "edit-selection"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("../support/drc-geometry.cjs");
const V = WaffleDRCView, PP = WafflePolygonPour, R = WaffleRules;
const defs = new Map(WaffleParts.catalogue.map(p => [p.id, p]));
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const doc = Waffle.sheet("pcb", "Scope");
doc.outline = rect(0, 0, 30, 20);
doc.items = [
  {...PP.make(rect(1, 1, 29, 19), {net: "GND", layer: "Top", pourIndex: 0}), id: "poly"},
  {id: "r1", kind: "part", def: "std-r", ref: "R1", x: 10, y: 10, angle: 0, pinNets: {"1": "GND", "2": "SIG"}},
  {id: "t1", kind: "track", layer: "Top", width: .25, net: "SIG", points: [[11, 10], [20, 10]]},
  {id: "t2", kind: "track", layer: "Top", width: .25, net: "OTHER", points: [[11, 10.3], [20, 10.3]]}]; // a clearance violation to keep
const rules = R.migrate({format: "atrium-rules", version: 1, units: "mm", defaults: {clearance: .2, trackWidth: .15, viaDrill: .3}, nets: {}});
assert.ok(rules.list.some(r => r.type === "polygonConnect"), "the migrated rule set has a Polygon Connect rule");
const pour = () => { doc.pcbDrawing = {...(doc.pcbDrawing || {}), pours: PP.repourAll(doc, defs, {rules, reuse: false}).regions}; };
pour();
const E = V.online();
const calls = [], drc0 = R.drc;
R.drc = (d, f, r, o) => { calls.push(o?.types ? o.types.slice().sort().join(",") : "all"); return drc0(d, f, r, o); };
try {
  let r = E.update(doc, defs, rules, {from: null, to: 1, ids: null, items: null, outer: "o", pours: 1});
  assert.equal(r.mode, "full");
  const types = E.types();
  // A refill: only pcbDrawing.pours changes (the journal's pours count moves; no item changed).
  doc.items[0].reliefAirGap = .3; pour();
  calls.length = 0;
  r = E.update(doc, defs, rules, {from: 1, to: 2, ids: new Set(), items: new Map(), outer: "o", pours: 2});
  assert.equal(r.mode, "copper", "a refill re-runs the copper checks only");
  // The types that read where poured copper lies on the whole board, then Polygon Connect for the polygon whose regions
  // were replaced (once the copper is verified: until then the pass reads only its state). The layers that have copper
  // are the same, so the types that read only those have nothing new to read, and the board has no regions for the one that
  // reads each pour's copper alone.
  const copper = [...R.rulesReadingPours(rules.list, types)].filter(([t, reads]) => t !== "polygonConnect" && ["board", "features"].includes(reads)).map(([t]) => t).sort(), ran = calls.flatMap(c => c.split(","));
  assert.deepEqual(ran.filter(t => t !== "polygonConnect").sort(), copper, "no Clearance, Width or other check runs");
  assert.ok(ran.length <= copper.length + 1, "each once: " + ran);
  const full = drc0(doc, defs, rules, {types, limit: 5000}).violations, key = v => JSON.stringify([v.type, v.ruleId, v.id, v.otherId, v.title]);
  assert.deepEqual(r.violations.map(key).sort(), full.map(key).sort(), "the result equals a full check");
  assert.ok(r.violations.some(v => v.type === "clearance"), "other checks' results are kept");
  // Nothing changed: no check runs.
  calls.length = 0;
  r = E.update(doc, defs, rules, {from: 2, to: 3, ids: new Set(), items: new Map(), outer: "o", pours: 2});
  assert.equal(r.mode, "none"); assert.deepEqual(calls, []);
  console.log("ok - a refill re-runs only the checks that read poured copper, and equals a full check");
} finally { R.drc = drc0; }

// Each check of the online engine alone, on a board that tells when its poured copper is read.
{
  const pours = doc.pcbDrawing.pours, board = {...doc, stackup: WaffleStackup.get(doc, defs), items: [...doc.items, {id: "v1", kind: "via", net: "SIG", x: 11, y: 10, diameter: .6, drill: .3, layer: "Multi"},
    {id: "t3", kind: "track", layer: "Bottom", width: .25, net: "SIG", points: [[11, 10], [3, 10]]}, {id: "v2", kind: "via", net: "GND", x: 15, y: 15, diameter: .6, drill: .3, layer: "Multi"}]};
  let read = false;
  Object.defineProperty(board, "pcbDrawing", {enumerable: true, value: Object.defineProperty({}, "pours", {enumerable: true, get() { read = true; return pours; }})});
  const scope = {languageVersion: 1, source: "object"}, readers = [];
  for (const [type, t] of Object.entries(R.types)) {
    const rule = {id: type, type, name: type, enabled: true, priority: 1, scope, ...(t.two && {scope2: scope}),
      ...Object.fromEntries((t.fields || []).filter(f => (f.default ?? f.def) !== undefined).map(f => [f.key, f.default ?? f.def])), ...(type === "zClearance" && {pours: true})};
    read = false;
    R.drc(board, defs, {...R.create(), list: [rule]}, {types: [type]});
    if (read) readers.push(type);
    assert.ok(!read || R.rulesReadingPours([rule]).has(type), type + " reads poured copper: rules.js has to say so (poured)");
  }
  assert.ok(readers.length >= 8, "read by " + readers);
  // A new type cannot be forgotten: each says it, and one that does not counts as reading the copper.
  assert.deepEqual(Object.keys(R.types).filter(type => R.types[type].poured !== false && typeof R.types[type].poured !== "function"), []);
  const {poured} = R.types.holeSize;
  delete R.types.holeSize.poured;
  try { assert.deepEqual([...R.rulesReadingPours([{type: "holeSize"}])], [["holeSize", "features"]]); } finally { R.types.holeSize.poured = poured; }
  assert.equal(R.rulesReadingPours([{type: "holeSize"}]).size, 0);
  assert.deepEqual([...R.rulesReadingPours([{type: "zClearance"}, {type: "width"}, {type: "width", impedanceProfile: "p"}, {type: "creepage", enabled: false}])], [["width", "features"]]);
  console.log("ok - the checks that read poured copper are those rules.js names: " + readers.join(", "));
}

// A caller that shows how far the check is hears the name of each rule type once, in order (rules.js begin).
{
  const told = [];
  R.checkBoard(doc, defs, rules, {tell: step => told.push(step)});
  assert.ok(told.every((step, k) => !k || step.index > told[k - 1].index));
  const names = new Set([...Object.values(R.types).map(t => t.title), "Poured copper"]);
  assert.ok(told.length > 5 && told.every(step => names.has(step.label)), "each step has its name: " + told.map(step => step.label));
  console.log("ok - the check tells which rule type it is at");
}

// The check after an edit runs on the objects near it. What it reads of the copper (the layers that are planes, the
// return copper of a via or a track) is the board's: it equals a full check with a pour far from the edit.
{
  const U = WaffleUndoStore, J = WaffleJournal, any = {languageVersion: 1, source: "object"}, base = {enabled: true, priority: 1, scope: any, scope2: any};
  const online = (what, type, layer, items, rule, moved, expected) => {
    const board = Waffle.sheet("pcb", "Far"), project = Waffle.project("Far"), lib = new Map();
    project.documents = [board]; project.library = [];
    board.outline = rect(0, 0, 200, 100);
    board.items = [...items, {...PP.make(rect(150, 10, 190, 90), {net: "GND", layer, pourIndex: 0, removeDeadCopper: false}), id: "far"}];
    PP.apply(board, lib, {project});
    R.store(board, project, {...R.create(), list: [{...base, id: type, name: type, type, ...rule}]});
    U.reset(); J.touch(project); J.sync(project);
    const E = V.online(), rules = R.stored(board, project);
    const hint = from => {
      const v = J.documentVersions(board, project, true), ch = J.changed(board, from, 8192);
      return {from, to: ch.seq, ids: from == null ? null : ch.ids, items: from == null ? null : ch.items, outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"),
        library: v.library, pours: v.pours, floor: v.floor, project, journal: J};
    };
    const found = r => r.violations.filter(v => v.type === type).map(v => JSON.stringify([v.id, v.title, v.detail])).sort();
    E.update(board, lib, rules, hint(null));
    moved(board.items[0]); J.touch(project); J.sync(project);
    const near = E.update(board, lib, rules, hint(E.at())), full = V.online().update(board, lib, rules, hint(null));
    assert.equal(near.mode, "incremental", what);
    assert.deepEqual(found(near), found(full), what + ": the check near the edit equals a full check");
    assert.equal(found(full).length, expected, what);
    // Made a cutout, the pour takes its copper off the layer with the edit: no plane is left, far from it too.
    const pour = board.items.at(-1);
    pour.cutout = true;
    WaffleBoardEdit.settle(board, project, lib, {touched: [{doc: board, items: [pour]}]});
    J.touch(project, [{doc: board, items: [pour]}]); J.sync(project);
    const without = found(E.update(board, lib, rules, hint(E.at())));
    assert.deepEqual(without, found(V.online().update(board, lib, rules, hint(null))), what + ": the only pour of a layer far from it goes");
    assert.equal(without.length, 1, what);
    U.reset();
  };
  // A 1 mm track carries 2.68 A over a plane and 2.00 A without one.
  online("Current Capacity", "currentCapacity", "Bottom", [{id: "t", kind: "track", net: "A", layer: "Top", width: 1, points: [[5, 5], [5, 20]]}],
    {method: "ipc2152", checkVias: true, checkPads: true, plating: 25, current: 2.34, maxRise: 10, source: "rule"}, t => { t.points = [[5, 5], [5, 21]]; }, 0);
  const via = [{id: "v", kind: "via", net: "A", x: 10, y: 20, diameter: .6, drill: .3, layer: "Multi"},
    {id: "t", kind: "track", net: "A", layer: "Top", width: .2, points: [[5, 20], [10, 20]]}, {id: "u", kind: "track", net: "A", layer: "Bottom", width: .2, points: [[10, 20], [10, 30]]}];
  online("Return Path Via", "returnPathVia", "Inner 1", via, {distance: 2}, v => { v.y = 20.01; }, 0);
  console.log("ok - a check near an edit reads the copper of a pour far from it");
}

// Flex Copper Hatching reads of the copper only which pours were filled solid for want of hatch openings: it runs once on
// the whole board after a refill that changes that, and not after another refill.
{
  const RF = WaffleRigidFlex, S = WaffleStackup, board = Waffle.sheet("pcb", "Flex"), lib = new Map();
  const {derived, ...stack} = S.preset(4), copper = stack.layers.filter(S.isCopper);
  board.outline = rect(0, 0, 60, 20);
  board.stackup = {...stack, substacks: [{id: "flex", name: "Flex", flex: true, layers: S.flexLayers(["Top", "Bottom"], copper)}]};
  S.assignStack(board, RF.regions(board).find(g => RF.geometry.inside([30, 10], g.points)).id, "flex");
  board.items = [{id: "hatched", kind: "polygon", layer: "Top", net: "GND", points: rect(22, 1, 38, 4), closed: true, fillMode: "hatched"}];
  const filled = (right, solid) => { board.pcbDrawing = {pours: [WafflePCBPours.region([rect(22, 1, right, 4)], "Top", "GND", {polygon: "hatched", ...(solid && {hatchSkipped: true})})]}; };
  const E = V.online(), rules = R.create(), ran = [];
  let seq = 0;
  const refill = (right, solid) => {
    filled(right, solid); seq++; ran.length = 0;
    return E.update(board, lib, rules, {from: seq > 1 ? seq - 1 : null, to: seq, ids: seq > 1 ? new Set() : null, items: seq > 1 ? new Map() : null, outer: "o", pours: seq})
      .violations.filter(v => v.type === "flexCopper").map(v => v.id);
  };
  R.drc = (d, f, r, o) => { ran.push(...(o?.types ?? [])); return drc0(d, f, r, o); };
  try {
    assert.deepEqual(refill(38, false), []);
    assert.deepEqual([refill(37, true), ran.filter(t => t === "flexCopper").length], [["hatched"], 1], "filled solid");
    assert.deepEqual([refill(36, true), ran.filter(t => t === "flexCopper").length], [["hatched"], 0], "other copper, solid as before");
    assert.deepEqual([refill(36, false), ran.filter(t => t === "flexCopper").length], [[], 1], "hatched again");
  } finally { R.drc = drc0; }
  console.log("ok - a pour that a refill fills solid is checked for flex hatching once");
}

// Deleting or shelving a pour takes its copper off the board with the edit (board-edit.js settle). To the journal that
// is a change of the copper and not of the board's settings, so the online check, Undo's too, stays near the edit.
{
  const U = WaffleUndoStore, J = WaffleJournal, project = Waffle.project("Gone"), board = Waffle.sheet("pcb", "Gone"), lib = new Map();
  project.documents = [board]; project.library = [];
  board.outline = rect(0, 0, 70, 40);
  const gnd = (id, pourIndex, points) => ({...PP.make(points, {net: "GND", layer: "Top", pourIndex, removeDeadCopper: false}), id});
  board.items = [gnd("a", 0, rect(2, 2, 12, 12)), gnd("b", 1, rect(30, 2, 60, 12)),
    ...[20, 20.25].map((y, k) => ({id: "t" + k, kind: "track", layer: "Top", net: "N" + k, width: .2, points: [[5, y], [50, y]]}))];
  PP.apply(board, lib, {project});
  U.reset(); J.touch(project); J.sync(project);
  const E = V.online(), rules = R.defaults(), hint = from => {
    const v = J.documentVersions(board, project, true), ch = J.changed(board, from, 8192);
    return {from, to: ch.seq, ids: from == null ? null : ch.ids, items: from == null ? null : ch.items, outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"),
      library: v.library, pours: v.pours, floor: v.floor, project, journal: J};
  };
  const found = r => r.violations.map(v => JSON.stringify([v.type, v.id, v.otherId, v.title])).sort();
  const check = what => {
    const near = E.update(board, lib, rules, hint(E.at())), full = found(V.online().update(board, lib, rules, hint(null)));
    assert.equal(near.mode, "incremental", what);
    assert.deepEqual(found(near), full, what + ": equals a full check");
    assert.ok(full.length, what);
  };
  E.update(board, lib, rules, hint(null));
  for (const [what, change] of [
    ["delete", item => WaffleEditSelection.remove(project, board, lib, [item]).touched],
    ["shelve", item => { item.shelved = true; return [{doc: board, items: [item]}]; }]]) {
    const history = [], future = [], before = U.mark(project), touched = change(board.items[0]);
    WaffleBoardEdit.settle(board, project, lib, {touched});
    assert.deepEqual(board.pcbDrawing.pours.map(g => g.polygon), ["b"], what);
    U.checkpoint(history, future, before, what);
    J.touch(project, touched); J.sync(project);
    check(what);
    U.jump(history, future, U.mark(J.root()), -1);
    assert.deepEqual(board.pcbDrawing.pours.map(g => g.polygon), ["a", "b"], "Undo " + what);
    check("Undo " + what);
  }
  U.reset();
  console.log("ok - deleting or shelving a pour, and its Undo, check the board near the edit");
}
