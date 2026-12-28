"use strict";
// Online DRC re-checks a large edit in parts (app/packages/drc/drc-view.js online().update with timeRemaining):
// one part per idle slice, mode "partial" until every part is done, and the same violations as one
// pass and as a full check of the edited board.
// Node: node tests/checks/drc-online-parts.cjs   JSC: scripts/test-jsc.sh drc-online-parts
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "nav-common", "spatial", "connectivity", "design-query-record", "rules", "impedance", "stackup", "rigid-flex", "flex-drc", "drc", "pcb-edit", "drc-view", "problem-marks", "drc-markers"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("../pcb/dense-board.js");
require("../support/drc-geometry.cjs");
const V = globalThis.WaffleDRCView, R = globalThis.WaffleRules;
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

function board() {
  const {d, defs} = makeWaffleBenchmarkBoard(100);
  let k = 0;
  for (const i of d.items) { if (i.kind === "part") i.pinNets = {"1": "N" + (k % 64), "2": "N" + ((k + 1) % 64)}; else if (i.kind !== "track") i.net = "N" + (k % 64); k++; }
  return {d, defs, rules: R.defaults()};
}
const key = v => JSON.stringify(Object.keys(v).sort().map(k => [k, v[k]]));
const set = list => list.map(key).sort();
const viaEdit = (d, dx) => { const ids = new Set(), items = new Map(); for (const i of d.items) if (i.kind === "via") { i.x += dx; ids.add(i.id); items.set(i.id, i); } return {ids, items}; };

test("a large edit re-checked in parts matches one pass and a full check", () => {
  const {d, defs, rules} = board();
  const one = V.online(), parts = V.online();
  one.update(d, defs, rules, {to: 1}); parts.update(d, defs, rules, {to: 1});
  const {ids, items} = viaEdit(d, .31);
  assert.ok(ids.size > 512 && ids.size < d.items.length * .25, "the edit is large but not a full re-check: " + ids.size);
  const hint = {from: 1, to: 2, ids, items};
  const a = one.update(d, defs, rules, hint);
  assert.equal(a.mode, "incremental");
  let calls = 0, r;
  do { r = parts.update(d, defs, rules, calls ? {from: 2, to: 2, ids: new Set(), items: new Map()} : hint, {timeRemaining: () => 0}); calls++; } while (r.mode === "partial" && calls < 100);
  assert.equal(r.mode, "incremental"); assert.ok(calls > 2, "several parts: " + calls); assert.equal(parts.pending(), 0);
  const full = R.drc(d, defs, rules, {types: one.types(), limit: 5000}).violations;
  assert.ok(full.length > 0, "the board has violations");
  assert.deepEqual(set(a.violations), set(full), "one pass = full check");
  assert.deepEqual(set(r.violations), set(full), "parts = full check");
});

test("an edit while parts are pending is folded in", () => {
  const {d, defs, rules} = board();
  const o = V.online();
  o.update(d, defs, rules, {to: 1});
  const first = viaEdit(d, .31);
  let r = o.update(d, defs, rules, {from: 1, to: 2, ...first}, {timeRemaining: () => 0});
  assert.equal(r.mode, "partial"); assert.ok(o.pending() > 0);
  // A second edit before the rest ran: a few tracks move; the hint names only them.
  const ids = new Set(), items = new Map();
  for (const i of d.items.filter(x => x.kind === "track").slice(0, 40)) { i.points = i.points.map(([x, y]) => [x + .2, y]); ids.add(i.id); items.set(i.id, i); }
  let calls = 0;
  r = o.update(d, defs, rules, {from: 2, to: 3, ids, items}, {timeRemaining: () => 0});
  while (r.mode === "partial" && calls++ < 100) r = o.update(d, defs, rules, {from: 3, to: 3, ids: new Set(), items: new Map()}, {timeRemaining: () => 0});
  assert.equal(r.mode, "incremental");
  assert.deepEqual(set(r.violations), set(R.drc(d, defs, rules, {types: o.types(), limit: 5000}).violations));
  // Without a deadline every part runs in one update.
  const again = viaEdit(d, -.31);
  r = o.update(d, defs, rules, {from: 3, to: 4, ...again});
  assert.equal(r.mode, "incremental"); assert.equal(o.pending(), 0);
  assert.deepEqual(set(r.violations), set(R.drc(d, defs, rules, {types: o.types(), limit: 5000}).violations));
});

test("footprint and outline changes refresh the grid before the next local check", () => {
  const d = {kind:"pcb", id:"dependencies", name:"Dependencies", items:[]}, rules = R.defaults(), engine = V.online();
  d.outline = [[-10, -10], [20, -10], [20, 10], [-10, 10]];
  const pad = {kind:"pad", number:"1", layer:"Top", x:0, y:0, w:.5, h:1, shape:"rect"};
  const defs = new Map([["pkg", {id:"pkg", footprint:{pads:[pad], shapes:[]}}]]);
  const part = {kind:"part", id:"u1", def:"pkg", x:0, y:0, angle:0, layer:"Top", pinNets:{"1":"A"}};
  const track = {kind:"track", id:"t1", net:"B", width:.2, layer:"Top", points:[[6, -.25], [6, .25]]};
  d.items = [part, track];
  const hint = (from, outer, changed = []) => ({from, to:from + 1, outer,
    ids:new Set(changed.map(i => i.id)), items:new Map(changed.map(i => [i.id, i]))});
  const batch = (doc, lib) => set(R.drc(doc, lib, rules, {types:engine.types(), limit:5000}).violations);
  const same = (doc, defs, hint, mode) => {
    const got = engine.update(doc, defs, rules, hint);
    if (mode) assert.equal(got.mode, mode);
    assert.deepEqual(set(got.violations), batch(doc, defs));
    return got.violations;
  };
  same(d, defs, hint(0, 0), "full");
  track.points = [[6.1, -.25], [6.1, .25]];
  same(d, defs, hint(1, 0, [track]), "incremental"); // Builds the pick grid with the small footprint.
  pad.w = 9;
  same(d, defs, hint(2, 1), "full");
  track.points = [[4.625, -.25], [4.625, .25]];
  const near = same(d, defs, hint(3, 1, [track]), "incremental");
  assert.ok(near.some(v => v.type === "clearance" && Math.abs(v.actual - .025) < .001), "the enlarged pad is picked by the next local check");
  pad.w = .5;
  same(d, defs, hint(4, 2), "full"); // Undo advances the outer journal even when no PCB item changed.
  d.outline = [[-10, -10], [5, -10], [5, 10], [-10, 10]];
  same(d, defs, hint(5, 3), "full");
  const replacement = JSON.parse(JSON.stringify(d));
  same(replacement, defs, hint(6, 3), "full"); // Opening a project can preserve every document and item ID.
  pad.w = 9;
  same(replacement, defs, {to:8}, "full"); // Headless calls can lack the journal.
});

test("the first edit after opening is incremental when the first check ran before the journal knew the board", () => {
  const {d, defs, rules} = board(), o = V.online();
  // The first check: no journal versions yet (the undo store records the project at the first edit).
  assert.equal(o.update(d, defs, rules, {from: null, to: 0, ids: null, items: null, outer: 0}).mode, "full");
  const v = d.items.find(i => i.kind === "via"); v.x += .2;
  // The first edit: the journal now has versions, and no item list since the first check (a new root).
  const r = o.update(d, defs, rules, {from: 0, to: 2, ids: null, items: null, outer: "1/0/0/1", library: 1, pours: 0});
  assert.equal(r.mode, "incremental", "the board's content did not change: " + r.why);
  assert.deepEqual(set(r.violations), set(R.drc(d, defs, rules, {types: o.types(), limit: 5000}).violations));
  // A changed outline before the versions are known is still a full check.
  const o2 = V.online();
  o2.update(d, defs, rules, {from: null, to: 0, ids: null, items: null, outer: 0});
  d.outline = d.outline.map(([x, y]) => [x + 1, y]);
  assert.equal(o2.update(d, defs, rules, {from: 0, to: 2, ids: null, items: null, outer: "1/1/0/1", library: 1, pours: 0}).mode, "full");
});

test("a part move stays incremental when a rule's scope reads components", () => {
  // A scope that reads components (InXSignalClass, InComponentClass) made every component move or its
  // Undo a whole-board check (hundreds of ms on imported Altium boards). The rule scope table says which
  // objects such a move puts in or out of a scope: none here, for a rule online DRC runs (Clearance)
  // as for one only batch DRC runs (Matched Lengths).
  const Q = globalThis.WaffleDesignQueryRecord;
  const d = {kind:"pcb", id:"net-wide-scope", name:"Net-wide scope", items:[], outline:[[-10, -10], [20, -10], [20, 10], [-10, 10]]};
  const pad = {kind:"pad", number:"1", layer:"Top", x:0, y:0, w:.5, h:1, shape:"rect"};
  const defs = new Map([["pkg", {id:"pkg", footprint:{pads:[pad], shapes:[]}}]]);
  const part = {kind:"part", id:"u1", def:"pkg", x:0, y:0, angle:0, layer:"Top", pinNets:{"1":"A"}};
  const track = {kind:"track", id:"t1", net:"B", width:.2, layer:"Top", points:[[3, -.25], [3, .25]]};
  d.items = [part, track];
  const withScope = type => {
    const rules = R.migrate(R.defaults());
    for (const r of rules.list) if (r.type === type) r.priority++;
    rules.list.push({id:"scoped", type, name:"Components", comment:"", enabled:true, priority:1, scope:Q.selector("componentclass", "All Components"),
      ...(type === "matchedLengths" ? {tolerance:.5, withinPair:false, pairTolerance:.1} : {scope2:Q.selector("all"), gap:.5})});
    return rules;
  };
  for (const [type, mode] of [["matchedLengths", "incremental"], ["clearance", "incremental"]]) {
    const rules = withScope(type), engine = V.online();
    part.x = 0;
    assert.equal(engine.update(d, defs, rules, {from:0, to:1, outer:0, ids:new Set(), items:new Map()}).mode, "full");
    part.x = 2.6;
    const got = engine.update(d, defs, rules, {from:1, to:2, outer:0, ids:new Set(["u1"]), items:new Map([["u1", part]])});
    assert.equal(got.mode, mode, type + ": " + got.why);
    assert.deepEqual(set(got.violations), set(R.drc(d, defs, rules, {types:engine.types(), limit:5000}).violations));
    assert.ok(got.violations.some(v => v.type === "clearance"), "the moved pad is checked against the track");
  }
});

test("edits and drags on a flex board match a full check", () => {
  const S = WaffleStackup, RF = WaffleRigidFlex;
  const TYPES = Object.keys(R.types).filter(t => R.types[t].category === "Rigid-Flex"), flexOf = list => list.filter(v => TYPES.includes(v.type));
  let seed = 11, stacks = 0, findings = 0;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff, pick = a => a[Math.floor(rnd() * a.length)];
  const defs = new Map([["r", {id: "r", footprint: {pads: [-1, 1].map((x, i) => ({x, y: 0, w: .8, h: .8, number: String(i + 1), shape: "rect", layer: "Top"})), shapes: []}}]]);
  for (let run = 0; run < 6; run++) {
    const d = {kind: "pcb", id: "flex" + run, name: "Flex", items: [], outline: [[0, 0], [60, 0], [60, 20], [0, 20]]}, st = S.preset(4);
    delete st.derived;
    st.substacks = [{id: "flex", name: "Flex", flex: true, layers: S.flexLayers(["Top", "Bottom"], st.layers.filter(S.isCopper))}];
    d.stackup = JSON.parse(JSON.stringify(st));
    if (run % 2) d.stackup.main = {name: "Flex", flex: true};
    else { S.splitRegion(d, {a: [20, -1], b: [20, 21]}); S.assignStack(d, RF.regions(d).find(g => RF.geometry.inside([40, 10], g.points)).id, "flex"); }
    RF.addBend(d, {a: [40, 0], b: [44, 20], angle: 90, radius: 1});
    RF.addStiffener(d, {side: "Bottom", thickness: .2, points: [[50, 0], [60, 0], [60, 20], [50, 20]]});
    // Traces over one another, each a chain of short tracks and lines, with parts, vias, regions and pours among them.
    let n = 0;
    const add = o => d.items.push({id: "i" + n++, ...o});
    for (let c = 0; c < 8; c++) {
      const net = "N" + c % 5, layer = pick(["Top", "Bottom", "Inner 1"]);
      let p = [10 + rnd() * 20, 4 + c % 3 * 5 + rnd() * .2];
      for (let k = 0; k < 6; k++) { const q = [Math.min(59, p[0] + .2 + rnd() * 6), p[1] + (rnd() < .6 ? 0 : rnd() - .5)]; add({kind: rnd() < .7 ? "track" : "graphic", layer, net: rnd() < .9 ? net : "", points: [p, q], width: pick([.15, .2])}); p = q; }
    }
    for (let k = 0; k < 6; k++) {
      const x = 5 + rnd() * 50, y = 2 + rnd() * 16;
      add({kind: "part", def: "r", ref: "R" + k, value: "", x, y, angle: pick([0, 30, 90]), layer: "Top", pinNets: {}});
      add({kind: "via", x: y * 3, y: 20 - y, diameter: .6, drill: .3, net: "N1"});
      add({kind: "graphic", layer: pick(["Top", "Inner 1"]), net: "N2", points: [[x, y], [x + 3, y], [x + 3, y + 1], [x, y + 1]], closed: true, fill: true, width: 0});
    }
    const rules = R.defaults(), engine = V.online(), full = doc => flexOf(R.drc(doc, defs, rules, {types: TYPES, limit: 5000}).violations);
    const moved = i => { const o = JSON.parse(JSON.stringify(i)), dx = (rnd() - .5) * 6, dy = (rnd() - .5) * 2; if (o.points) o.points = rnd() < .6 ? o.points.map(([x, y]) => [x + dx, y + dy]) : [o.points[0], ...o.points.slice(1).map(([x, y]) => [x + dx, y])]; else { o.x += dx; o.y += dy; } if (o.kind === "track" && rnd() < .2) o.net = pick(["", "N0", "N3"]); return o; };
    engine.update(d, defs, rules, {to: 1});
    for (let k = 0; k < 14; k++) {
      const i = pick(d.items), at = d.items.indexOf(i), o = moved(i);
      if (o.points || o.net === i.net) {
        const drag = engine.preview(d, defs, rules, {items: [o]});
        assert.deepEqual(set(flexOf(drag.violations)), set(full({...d, items: d.items.map(x => x === i ? o : x)})), "drag " + run + "/" + k + " " + i.id);
      }
      if (rnd() < .2) d.items.splice(at, 1); else d.items[at] = o;
      const live = d.items.find(x => x.id === i.id), got = engine.update(d, defs, rules, {from: k + 1, to: k + 2, ids: new Set([i.id]), items: new Map(live ? [[i.id, live]] : [])}), want = full(d);
      assert.equal(got.mode, "incremental");
      assert.deepEqual(set(flexOf(got.violations)), set(want), "edit " + run + "/" + k + " " + i.id);
      stacks += want.filter(v => v.check === "stack").length; findings += want.length;
    }
  }
  assert.ok(stacks > 40 && findings > 500, "the boards have flex findings: " + stacks + ", " + findings);
});

// The tracks of a pair no Clearance rule governs are held apart on a board from Altium (rules.js pairClearance). The
// certificate store does not hold them: each edit measures them, and so does a rule edit that gives them a Clearance rule.
test("the space inside an ungoverned pair follows edits", () => {
  const A = globalThis.Waffle, p = A.project("Pair"), d = p.documents.find(x => x.kind === "pcb"), defs = new Map(), o = V.online();
  const T = (id, net, y, x = 0) => ({id, kind: "track", layer: "Top", net, width: .2, points: [[x, y], [x + 10, y]]});
  d.items = [T("p", "D_P", 0), T("n", "D_N", .5), T("s", "S", 5), T("g", "GND", 5.25)];
  let set = R.migrate(R.stored(d, p));
  set.diffPairs = [{name: "D", positive: "D_P", negative: "D_N"}];
  const clearance = set.list.find(r => r.type === "clearance"), S = globalThis.WaffleDesignQueryRecord;
  clearance.scope = S.selector("net", "GND");
  R.store(d, p, set, new Map([[clearance.id, {boards: [d.id], origin: {kind: "import", tool: "Altium", board: d.id, record: 1}}]]));
  let at = 1, rules = R.stored(d, p);
  o.update(d, defs, rules, {project: p, from: null, to: at, ids: null, items: null, outer: "a", pours: 0});
  if (o.wantsStore()) for (const step = o.buildStore(); !step.next().done;);
  const seen = v => v.type === "clearance" || v.what === "Pair gap", check = (r, what) => { const want = R.drc(d, defs, rules, {project: p, checkMode: "online"}).violations.filter(seen);
    assert.deepEqual(set2([...r.violations, ...r.netWide || []].filter(seen)), set2(want), what); return want.map(v => v.what || "").sort().join(); };
  const set2 = list => list.map(v => [v.id, v.otherId, v.what, v.actual, v.required].join()).sort();
  const edit = (id, change) => { change(d.items.find(i => i.id === id)); const item = d.items.find(i => i.id === id);
    const r = o.update(d, defs, rules, {project: p, from: at, to: ++at, ids: new Set([id]), items: new Map(item ? [[id, item]] : []), outer: "a", pours: 0}); assert.equal(r.mode, "incremental"); return check(r, id); };
  assert.equal(edit("s", i => { i.points[1][0] = 9; }), "");
  assert.equal(edit("n", i => { i.points = T("n", "", .25).points; }), ",Pair clearance");
  assert.equal(edit("s", i => { i.points[1][0] = 10; }), ",Pair clearance", "an edit elsewhere keeps it");
  assert.equal(edit("n", i => { i.points = T("n", "", .8).points; }), "");
  assert.equal(edit("p", i => { i.points = T("p", "", .55).points; }), ",Pair clearance");
  assert.equal(edit("p", () => { d.items = d.items.filter(i => i.id !== "p"); }), "");
  assert.equal(edit("p2", () => { d.items.push(T("p2", "D_P", .6)); }), ",Pair clearance");
  set = R.migrate(rules); set.list.find(r => r.type === "clearance").scope = S.selector("all"); rules = set;
  assert.equal(check(o.update(d, defs, rules, {project: p, from: at, to: ++at, ids: new Set(), items: new Map(), outer: "b", pours: 0}), "a rule for every object"), ",,Pair gap", "the pair check has its gap back");
});

// Where a source rule that was not converted can hold the objects of a Clearance rule below it, the least gap of both holds
// (origin.above). Edits, with and without the certificate store, find what the whole check finds.
test("a rule that holds less for some objects follows edits", () => {
  const A = globalThis.Waffle, p = A.project("Above"), d = p.documents.find(x => x.kind === "pcb"), defs = new Map(), S = globalThis.WaffleDesignQueryRecord, all = S.selector("all");
  const T = (id, net, y) => ({id, kind: "track", layer: "Top", net, width: .2, points: [[0, y], [10, y]]});
  d.items = [T("a", "A", 0), T("b", "B", 1), T("c", "C", 5), T("e", "E", 6), T("p", "D_P", 10), T("n", "D_N", 11), T("q", "Q", 15)];
  const set = R.migrate(R.stored(d, p)), clearance = set.list.find(r => r.type === "clearance");
  set.diffPairs = [{name: "D", positive: "D_P", negative: "D_N"}]; clearance.gap = .2;
  // (What the rule itself leaves alone stays so.)
  assert.deepEqual(R.leastClearance([{gap: .2, objects: {"track-via": 0}}, {gap: .1}]), {gap: .1, objects: {"track-via": 0}, ignoreFootprintPadPairs: false});
  assert.deepEqual(R.leastClearance([{gap: 0}, {gap: .1, objects: {"track-via": .15}}]), {gap: 0, objects: null, ignoreFootprintPadPairs: false});
  const held = {gap: .1, objects: {}, ignoreFootprintPadPairs: false}, above = [{...held, scope: S.selector("net", "A"), scope2: all}, {...held, scope: all, scope2: all, pairs: "same"},
    {gap: .01, scope: null, scope2: all}, {gap: "0", scope: all, scope2: all}]; // (the last two are not read)
  R.store(d, p, set, new Map([[clearance.id, {boards: [d.id], origin: {kind: "import", tool: "Altium", board: d.id, record: 1, limits: R.clearanceLimits(clearance), above}}]]));
  for (const stored of [false, true]) {
    let at = 1; const o = V.online(), rules = R.stored(d, p), list = r => r.violations.filter(v => v.type === "clearance").map(v => [v.id, v.otherId, v.required, v.ruleId].join()).sort();
    o.update(d, defs, rules, {project: p, from: null, to: at, ids: null, items: null, outer: "a", pours: 0});
    if (stored) for (const step = o.buildStore(); !step.next().done;);
    const move = (id, y, want) => { const item = d.items.find(i => i.id === id); item.points = T(id, "", y).points;
      const r = o.update(d, defs, rules, {project: p, from: at, to: ++at, ids: new Set([id]), items: new Map([[id, item]]), outer: "a", pours: 0});
      assert.equal(r.mode, "incremental"); assert.deepEqual(list(r), list(R.drc(d, defs, rules, {project: p}))); assert.deepEqual(r.violations.filter(v => v.type === "clearance").map(v => v.required), want, id + " " + y); };
    for (const [id, near, less, far] of [["b", .32, .28, 1], ["n", 10.32, 10.28, 11]]) { move(id, near, []); move(id, less, [.1]); move(id, far, []); }
    move("e", 5.32, [.2]); move("q", 10.32, [.2, .2]); move("q", 15, [.2]); move("e", 6, []);
  }
});

// What the openings leave of a region's coverlay depends on all of them, also those far from the edit and from the mark.
test("an edit that opens or closes coverlay measures all of it again", () => {
  const A = globalThis.Waffle, S = globalThis.WaffleStackup, d = A.sheet("pcb", "FPC"), defs = new Map(), rules = R.defaults(), o = V.online();
  d.outline = [[0, 0], [100, 0], [100, 30], [0, 30]];
  d.stackup = S.normalize({version: 1, main: {name: "FPC", flex: true}, layers: S.flexLayers(["Top", "Bottom"], S.preset(2).layers.filter(S.isCopper))});
  const cover = (id, x0, x1) => ({id, kind: "graphic", layer: "Top mask", closed: true, fill: true, width: 0, points: [[x0, -1], [x1, -1], [x1, 31], [x0, 31]]});
  const bare = {id: "t", kind: "track", layer: "Top", net: "A", width: 10, maskExpansion: 0, points: [[80, -9], [80, 39]]};
  d.items.push(cover("a", 5, 50), {id: "far", kind: "via", x: 3, y: 3, diameter: .6, drill: .3, net: "B"});
  let at = 1; o.update(d, defs, rules, {to: at});
  const left = list => list.filter(v => v.check === "coverlay").map(v => v.measured.actual);
  const edit = (id, change) => { change(); const item = d.items.find(i => i.id === id); const r = o.update(d, defs, rules, {from: at, to: ++at, ids: new Set([id]), items: new Map(item ? [[id, item]] : [])});
    assert.equal(r.mode, "incremental"); assert.deepEqual(left(r.violations), left(R.drc(d, defs, rules, {types: ["flexBuild"]}).violations), id); return left(r.violations); };
  assert.deepEqual(edit("b", () => d.items.push(cover("b", 60, 95))), [20]);
  assert.deepEqual(edit("b", () => d.items.splice(d.items.findIndex(i => i.id === "b"), 1, cover("b", 60, 99))), [16]);
  assert.deepEqual(edit("b", () => d.items.splice(d.items.findIndex(i => i.id === "b"), 1, cover("b", 60, 75))), []);
  assert.deepEqual(edit("c", () => d.items.push(cover("c", 86, 99))), []);
  assert.deepEqual(edit("t", () => d.items.push(bare)), [17], "an exposed track");
  assert.deepEqual(edit("t", () => d.items.splice(d.items.indexOf(bare), 1)), []);
});

test("outerOf and narrowed outer invalidation skip non-DRC metadata while rebuilding on DRC inputs", () => {
  for (const m of ["undo-store", "edit-summary", "note-fields", "stroke-font", "vectorize", "pcb-text", "drc-certs"]) {
    require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  }
  const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, A = globalThis.Waffle;
  assert.equal(J.outerOf(null), null);
  assert.equal(J.outerOf({outer: 9, meanders: 4, sourceFill: 2}), 5);
  assert.equal(J.outerOf({outer: 9, meanders: 4, sourceFill: 2}, {sourceFill: false}), 3);

  const makeSetup = (withSheetLabels = false) => {
    const p = A.project("OuterKeys"), d = p.documents.find(x => x.kind === "pcb");
    const defs = new Map(p.library.map(x => [x.id, x]));
    d.name = "B";
    d.outline = [[0, 0], [50, 0], [50, 30], [0, 30]];
    d.items = [
      {id: "t1", kind: "track", layer: "Top", net: "A", width: .2, points: [[2, 5], [10, 5]]},
      {id: "t2", kind: "track", layer: "Top", net: "B", width: .2, points: [[2, 6], [10, 6]]},
      {id: "v1", kind: "via", layer: "Multi", net: "A", x: 20, y: 10, diameter: .6, drill: .3},
      {id: "v2", kind: "via", layer: "Multi", net: "B", x: 20.9, y: 10, diameter: .6, drill: .3}
    ];
    if (withSheetLabels) {
      d.items.push(
        {id: "lc", kind: "label", layer: "Top", text: "{Sheet.Name}", x: 15, y: 20, size: 1.5, net: ""},
        {id: "tc", kind: "track", layer: "Top", net: "C", width: .2, points: [[17.5, 18], [17.5, 22]]},
        {id: "ls", kind: "label", layer: "Silk", text: "{Sheet.Name}", x: 30, y: 20, size: 1.5, net: ""},
        {id: "ps", kind: "pad", layer: "Top", number: "1", net: "D", x: 32.5, y: 20, w: .6, h: .6, shape: "rect"}
      );
    }
    const rules = R.migrate(R.stored(d, p) || R.defaults());
    R.placeRule(rules.list, R.make("boardOutlineClearance", "Edge", {id: "edge", gap: .5}), 1);
    R.placeRule(rules.list, R.make("holeToHole", "Holes", {id: "holes", gap: .5}), 1);
    R.store(d, p, rules);
    U.reset(); U.mark(p);
    const engine = V.online();
    const run = () => {
      J.record(p);
      const v = J.documentVersions(d, p, true), ch = J.recordedChanges(d, engine.at(), 8192);
      const outer = [v.floor, J.outerOf(v), v.project, v.parameters, v.library, v.others].join("/");
      const curRules = R.stored(d, p);
      const r = engine.update(d, defs, curRules, {
        project: p, journal: J, from: engine.at(), to: ch.seq, ids: ch.ids, items: ch.items,
        outer, library: v.library, pours: v.pours, floor: v.floor
      });
      const fresh = R.drc(d, defs, curRules, {project: p, types: engine.types(d), limit: Infinity, checkMode: "online"}).violations;
      assert.deepEqual(set(r.violations), set(fresh), "matches fresh DRC");
      return r;
    };
    return {p, d, defs, engine, run};
  };

  try {
    // 1. Non-DRC outer edits never trigger a whole-board rebuild.
    {
      const {p, d, engine, run} = makeSetup(false);
      assert.equal(run().mode, "full");
      const nonDrc = [
        ["meander record", () => { d.lengthTuning = {version: 1, groups: [], targets: {}, meanders: [{id: "m1", source: {trackId: "t1"}}]}; }],
        ["tuning targets", () => { d.lengthTuning.targets = {"net:A": 25}; }],
        ["tuning groups", () => { d.lengthTuning.groups = [{name: "G", members: ["A"]}]; }],
        ["board rename (no sheet labels)", () => { d.name = "BoardRenamed"; }],
        ["drcWaivers", () => { d.drcWaivers = [{id: "w1", type: "clearance"}]; }],
        ["grid", () => { d.grid = 0.5; }],
        ["layerSets", () => { d.layerSets = [{name: "TopOnly", shown: ["Top"]}]; }],
        ["thermal", () => { d.thermal = {ambient: 25}; }],
        ["si", () => { d.si = {nets: ["A"]}; }],
        ["notes", () => { d.notes = ["review note"]; }],
        ["views", () => { d.views = [{name: "v"}]; }],
        ["view3d", () => { d.view3d = {yaw: 1}; }],
        ["camera", () => { d.camera = {x: 0, y: 0}; }],
        ["bookmarks", () => { d.bookmarks = []; }],
        ["comments", () => { d.comments = []; }],
        ["reviewComments", () => { d.reviewComments = []; }],
        ["guides", () => { d.guides = []; }],
        ["appliedSourceRuleRecords", () => { d.appliedSourceRuleRecords = [1]; }],
        ["pdn (no pdn currentCapacity rule)", () => { d.pdn = {rails: []}; }]
      ];
      for (const [label, edit] of nonDrc) {
        edit();
        const r = run();
        assert.notEqual(r.mode, "full", label + " must not trigger a full rebuild (got " + r.mode + ": " + r.why + ")");
      }
      // Self-contained rule edits stay in "rules" mode and match fresh DRC.
      for (const [label, edit] of [
        ["boardOutlineClearance rule", r => { r.list.find(x => x.id === "edge").gap = 2.5; }],
        ["routingPriority rule", r => { r.list.push(R.make("routingPriority", "Pri", {id: "pri", value: 5})); }]
      ]) {
        const next = R.migrate(R.stored(d, p));
        edit(next); R.store(d, p, next);
        const r = run();
        assert.equal(r.mode, "rules", label + " stays incremental rules pass (got " + r.mode + ": " + r.why + ")");
      }
    }

    // 2. Board rename with copper and silkscreen {Sheet.Name} labels stays incremental and accurate, with and without certs.
    for (const withStore of [false, true]) {
      const {d, engine, run} = makeSetup(true);
      assert.equal(run().mode, "full");
      if (withStore && engine.wantsStore()) for (const it = engine.buildStore(); !it.next().done;);
      const beforeCount = engine.violations().length;
      d.name = "IIIIIIIIIIII";
      const r1 = run();
      assert.equal(r1.mode, "incremental", "rename with sheet labels stays incremental (store=" + withStore + "): " + r1.why);
      assert.ok(r1.violations.length > beforeCount, "expanded {Sheet.Name} labels create new clearance/silk findings");
      d.name = "B";
      const r2 = run();
      assert.equal(r2.mode, "incremental", "shrink rename stays incremental (store=" + withStore + ")");
      assert.equal(r2.violations.length, beforeCount, "shrunk {Sheet.Name} labels clear findings");
    }

    // 3. Every DRC-affecting outer edit (and unknown keys) STILL rebuilds accurately.
    const drcEdits = [
      ["outline", ({d}) => { d.outline = [[0, 0], [9, 0], [9, 30], [0, 30]]; }],
      ["boardShape", ({d}) => { d.boardShape = {cutouts: [[[5, 4], [7, 4], [7, 7], [5, 7]]]}; }],
      ["stackup", ({d}) => { d.stackup = JSON.parse(JSON.stringify(WaffleStackup.preset(4))); }],
      ["layerNames", ({d}) => { d.layerNames = {Top: "Front"}; }],
      ["thickness", ({d}) => { d.thickness = 2.0; }],
      ["rooms", ({d}) => { d.rooms = [{id: "rm1", name: "R", points: [[0, 0], [10, 0], [10, 10], [0, 10]]}]; }],
      ["netClasses", ({d}) => { d.netClasses = [{name: "PWR", nets: ["A"]}]; }],
      ["componentClasses", ({d}) => { d.componentClasses = [{name: "C1", members: []}]; }],
      ["viaTemplates", ({d}) => { d.viaTemplates = [{name: "v", diameter: .5, drill: .25}]; }],
      ["viaFences", ({d}) => { d.viaFences = [{id: "f1"}]; }],
      ["timing", ({d}) => { d.timing = {speed: 150}; }],
      ["ruleCheckSelection", ({d}) => { d.ruleCheckSelection = {batch: [], online: ["holeToHole"]}; }],
      ["lengthTuning.topologies", ({d}) => { d.lengthTuning = {version: 1, groups: [], targets: {}, topologies: {A: {order: []}}}; }],
      ["lengthTuning.xSignals", ({d}) => { d.lengthTuning = {version: 1, groups: [], targets: {}, xSignals: [{name: "X1", nets: ["A"]}]}; }],
      ["pdn with active PDN currentCapacity rule", ({p, d, run}) => {
        const next = R.migrate(R.stored(d, p));
        R.placeRule(next.list, R.make("currentCapacity", "Cur", {id: "cur", source: "pdn"}), 1);
        R.store(d, p, next); run();
        d.pdn = {rails: [{net: "A", current: 2}]};
      }],
      ["project.rules non-SELF (solderMask)", ({p, d}) => {
        const next = R.migrate(R.stored(d, p));
        next.list.push(R.make("solderMask", "Mask", {id: "sm", expansion: 0.4}));
        R.store(d, p, next);
      }],
      ["project.rules diffPairs", ({p, d}) => {
        const next = R.migrate(R.stored(d, p));
        next.diffPairs = [{name: "DP", positive: "A", negative: "B"}];
        R.store(d, p, next);
      }],
      ["project.parameters", ({p}) => { p.parameters = {Rev: "2"}; }],
      ["project.classes", ({p}) => { p.classes = {net: [{name: "HV", members: ["A"]}]}; }],
      ["project.variants", ({p}) => { p.variants = [{id: "v1", name: "V1"}]; }],
      ["unknown outer key (fail-closed)", ({d}) => { d.unknownFutureRuleInput = 1; }]
    ];
    for (const [label, edit] of drcEdits) {
      const ctx = makeSetup(false);
      assert.equal(ctx.run().mode, "full");
      edit(ctx);
      const r = ctx.run();
      assert.equal(r.mode, "full", label + " must trigger a full rebuild (got " + r.mode + ")");
    }

    // 4. Unbound sheet.name rule scope rebuilds on board rename and matches fresh DRC.
    {
      for (const m of ["design-query-context", "design-query", "query"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
      const ctx = makeSetup(false), {p, d, run} = ctx;
      d.name = "PowerBoard";
      const next = R.migrate(R.stored(d, p));
      R.placeRule(next.list, R.make("width", "PowerWidth", {
        id: "pw", min: 0.5, scope: globalThis.WaffleDesignQueryRecord.create('track where sheet.name = "PowerBoard"')
      }), 1);
      R.store(d, p, next);
      assert.equal(run().mode, "full");
      assert.ok(ctx.engine.violations().some(v => v.ruleId === "pw"), "initial board name matches query scope");
      d.name = "OtherBoard";
      const r = run();
      assert.equal(r.mode, "full", "board rename with sheet.name query scope must rebuild");
      assert.ok(!r.violations.some(v => v.ruleId === "pw"), "renamed board drops sheet.name violation");
    }

    // 5. flexBuild.coverlayExpansion affects silkToMask and triggers a full rebuild.
    {
      require(require("../support/app-source-paths.cjs").appFile("kernel/geometry/mask-openings.js"));
      const S = WaffleStackup, RF = WaffleRigidFlex, p = A.project("FlexCoverlay"), d = p.documents.find(x => x.kind === "pcb"), defs = new Map();
      d.outline = [[0, 0], [60, 0], [60, 20], [0, 20]];
      const st = S.preset(4);
      delete st.derived;
      st.substacks = [{id: "flex", name: "Flex", flex: true, layers: S.flexLayers(["Top", "Bottom"], st.layers.filter(S.isCopper))}];
      d.stackup = JSON.parse(JSON.stringify(st));
      S.splitRegion(d, {a: [20, -1], b: [20, 21]});
      S.assignStack(d, RF.regions(d).find(g => RF.geometry.inside([30, 10], g.points)).id, "flex");
      d.items = [
        {id: "pad1", kind: "pad", layer: "Top", number: "1", net: "A", x: 30, y: 10, w: 1, h: 1, shape: "rect"},
        {id: "silk1", kind: "graphic", layer: "Silk", width: .12, points: [[30.85, 8], [30.85, 12]]}
      ];
      const rules = R.migrate(R.stored(d, p) || R.defaults());
      R.placeRule(rules.list, R.make("flexBuild", "Coverlay", {id: "fb", coverlayExpansion: 0.05}), 1);
      R.placeRule(rules.list, R.make("silkToMask", "SilkMask", {id: "sm", gap: 0.15, exposedCopper: false}), 1);
      R.store(d, p, rules);
      U.reset(); U.mark(p);
      const engine = V.online();
      const step = () => {
        J.record(p);
        const v = J.documentVersions(d, p, true), ch = J.recordedChanges(d, engine.at(), 8192);
        const outer = [v.floor, J.outerOf(v), v.project, v.parameters, v.library, v.others].join("/");
        const cur = R.stored(d, p);
        const r = engine.update(d, defs, cur, {project: p, journal: J, from: engine.at(), to: ch.seq, ids: ch.ids, items: ch.items, outer, library: v.library, pours: v.pours, floor: v.floor});
        assert.deepEqual(set(r.violations), set(R.drc(d, defs, cur, {project: p, types: engine.types(d), limit: Infinity, checkMode: "online"}).violations));
        return r;
      };
      const r0 = step();
      assert.equal(r0.mode, "full");
      assert.equal(r0.violations.filter(v => v.type === "silkToMask").length, 0);
      const next = R.migrate(R.stored(d, p));
      next.list.find(x => x.id === "fb").coverlayExpansion = 0.35;
      R.store(d, p, next);
      const r1 = step();
      assert.equal(r1.mode, "full", "flexBuild.coverlayExpansion edit must trigger full rebuild for silkToMask");
      assert.ok(r1.violations.some(v => v.type === "silkToMask"), "coverlay-opening silkToMask violation detected");
    }

    // 6. Without documentKeyVersions ("*" fallback), ruleBridge still rebuilds if lengthTuning.topologies or pdn changed alongside a SELF rule edit.
    for (const [label, mutate] of [
      ["lengthTuning.topologies + SELF rule", ({d}) => { d.lengthTuning = {version: 1, groups: [], targets: {}, topologies: {A: {order: []}}}; }],
      ["pdn + SELF rule", ({d}) => { d.pdn = {rails: [{net: "A", current: 3}]}; }]
    ]) {
      const ctx = makeSetup(false), {p, d, defs} = ctx;
      const noKeys = {...J, documentKeyVersions: undefined};
      const engine = V.online();
      const step = () => {
        J.record(p);
        const v = J.documentVersions(d, p, true), ch = J.recordedChanges(d, engine.at(), 8192);
        const outer = [v.floor, J.outerOf(v), v.project, v.parameters, v.library, v.others].join("/");
        return engine.update(d, defs, R.stored(d, p), {
          project: p, reader: noKeys, from: engine.at(), to: ch.seq, ids: ch.ids, items: ch.items,
          outer, library: v.library, pours: v.pours, floor: v.floor
        });
      };
      assert.equal(step().mode, "full");
      mutate(ctx);
      const next = R.migrate(R.stored(d, p));
      next.list.find(x => x.id === "edge").gap = 2.5;
      R.store(d, p, next);
      assert.equal(step().mode, "full", label + " without documentKeyVersions must rebuild");
    }

    // 7. rulesChange keeps state.netWide current even if an edit ran with hint.netWide === false.
    {
      require(require("../support/app-source-paths.cjs").appFile("more-rules.js"));
      const ctx = makeSetup(false), {p, d, defs} = ctx;
      const rules = R.migrate(R.stored(d, p));
      R.placeRule(rules.list, R.make("viaCount", "Vias", {id: "vc", max: 5}), 1);
      R.store(d, p, rules);
      U.reset(); U.mark(p);
      const engine = V.online();
      const step = netWide => {
        J.record(p);
        const v = J.documentVersions(d, p, true), ch = J.recordedChanges(d, engine.at(), 8192);
        const outer = [v.floor, J.outerOf(v), v.project, v.parameters, v.library, v.others].join("/");
        return engine.update(d, defs, R.stored(d, p), {
          project: p, journal: J, from: engine.at(), to: ch.seq, ids: ch.ids, items: ch.items,
          outer, library: v.library, pours: v.pours, floor: v.floor, netWide
        });
      };
      assert.equal(step(true).netWide.filter(v => v.type === "viaCount").length, 0);
      const next = R.migrate(R.stored(d, p));
      next.list.find(x => x.id === "vc").max = 0;
      R.store(d, p, next);
      step(false);
      const after = step(true);
      assert.ok(after.netWide.some(v => v.type === "viaCount"), "state.netWide stays current across hint.netWide === false rule edit");
    }

    // 8. Legacy/standalone doc.rules SELF rule edits still take the incremental "rules" path.
    {
      const p = A.project("DocRules"), d = p.documents.find(x => x.kind === "pcb"), defs = new Map();
      d.outline = [[0, 0], [50, 0], [50, 30], [0, 30]];
      d.items = [{id: "t1", kind: "track", layer: "Top", net: "A", width: .2, points: [[2, 5], [10, 5]]}];
      const rules = R.migrate(R.defaults());
      R.placeRule(rules.list, R.make("boardOutlineClearance", "Edge", {id: "edge", gap: .5}), 1);
      d.rules = rules;
      U.reset(); U.mark(p);
      const engine = V.online();
      const step = () => {
        J.record(p);
        const v = J.documentVersions(d, p, true), ch = J.recordedChanges(d, engine.at(), 8192);
        const outer = [v.floor, J.outerOf(v), v.project, v.parameters, v.library, v.others].join("/");
        return engine.update(d, defs, d.rules, {
          project: p, journal: J, from: engine.at(), to: ch.seq, ids: ch.ids, items: ch.items,
          outer, library: v.library, pours: v.pours, floor: v.floor
        });
      };
      assert.equal(step().mode, "full");
      d.rules = {...d.rules, list: d.rules.list.map(r => r.id === "edge" ? {...r, gap: 2.5} : r)};
      assert.equal(step().mode, "rules", "doc.rules SELF rule edit stays incremental");
    }

    // 9. Cross-document edits with hint.geometry still consult geometry.changes(state.revision).
    {
      const ctx = makeSetup(false), {p, d, defs} = ctx, sch = p.documents.find(x => x.kind !== "pcb");
      const engine = V.online();
      const step = geometry => {
        J.record(p);
        const v = J.documentVersions(d, p, true), ch = J.recordedChanges(d, engine.at(), 8192);
        const outer = [v.floor, J.outerOf(v), v.project, v.parameters, v.library, v.others].join("/");
        return engine.update(d, defs, R.stored(d, p), {
          project: p, journal: J, from: engine.at(), to: ch.seq, ids: ch.ids, items: ch.items,
          outer, library: v.library, pours: v.pours, floor: v.floor, geometry
        });
      };
      assert.equal(step(WaffleResolvedGeometry.read({kind: "editor", project: p, root: d})).mode, "full");
      sch.items.push({id: "w1", kind: "wire", points: [[0, 0], [5, 0]]});
      J.record(p);
      // A snapshot view has a distinct binding whose changes(state.revision) is "cold".
      const g1 = WaffleResolvedGeometry.read({kind: "editor", project: p, root: d});
      const r = step(WaffleResolvedGeometry.read({kind: "snapshot", project: p, root: d, revision: g1.revision}));
      assert.equal(r.mode, "full", "cold geometry delta on cross-document edit must not be skipped by metadataOnly");
    }

    // 10. project.rules non-gap edits invalidate WaffleQueryFilter and WaffleChecks.docVersion.
    {
      for (const m of ["drc-findings", "checks", "design-query-parser", "query-filter"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
      const ctx = makeSetup(false), {p, d} = ctx;
      const v0 = WaffleChecks.docVersion(d, p);
      const q0 = WaffleQueryFilter.compile("=track where rule(MinWidth) > 0.25mm", p, d, {domain: "items"});
      assert.equal(q0.matchesItem(d.items[0]), false, "initial MinWidth <= 0.25mm");
      // Edit width.min in place without changing project.rules.list.length.
      p.rules.list.find(r => r.type === "width").min = 0.4;
      J.record(p);
      assert.notEqual(WaffleChecks.docVersion(d, p), v0, "WaffleChecks.docVersion changes on in-place project.rules edit");
      const q1 = WaffleQueryFilter.compile("=track where rule(MinWidth) > 0.25mm", p, d, {domain: "items"});
      assert.equal(q1.matchesItem(d.items[0]), true, "WaffleQueryFilter invalidates cache on in-place project.rules edit");
    }
  } finally { U.reset(); }
});

console.log(passed + " drc-online-parts tests passed");
