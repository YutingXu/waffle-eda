"use strict";
// Incremental DRC extras (app/packages/drc/drc-fixes.js extras()): net antennae
// and missing courtyards re-checked per edit, from the undo journal, for the nets of the changed objects
// (old and new) and the changed components. After random edits (moves, deletes, adds, net changes, pin
// net changes, track reroutes, library edits) the result always equals the full checks() as a set.
// Prints the cost per edit against a full pass on the 25.6k-object perf board.
// Run: scripts/test-jsc.sh drc-extras   (or node tests/checks/drc-extras.cjs)
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "parts", "nav-common", "spatial", "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals", "rules", "drc-fixes", "undo-store", "drc-online"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("../pcb/dense-board.js");
const F = WaffleDRCFixes, U = WaffleUndoStore, now = () => performance.now();
let seed = 11;
const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
const sig = list => list.map(v => JSON.stringify(v)).sort();
function run(doc, defs, project, rounds, label) {
  U.reset(); U.touch(project); U.sync(project);
  // The engine reads the undo journal from where its last update ended.
  const E = F.extras(), journal = {store: U, project};
  E.update(doc, defs, null);
  E.update(doc, defs, journal);
  const inc = [], fullMs = [];
  const NETS = ["A", "B", "C", "", "GND"];
  for (let k = 0; k < rounds; k++) {
    const items = doc.items, i = items[rnd(items.length)], op = rnd(8);
    if (op === 0 && i.points) i.points = i.points.map(p => [p[0] + (rnd(3) - 1) * .3, p[1] + (rnd(3) - 1) * .3]);
    else if (op === 1 && Number.isFinite(i.x)) { i.x += (rnd(3) - 1) * .5; i.y += (rnd(3) - 1) * .5; }
    else if (op === 2) doc.items = items.filter(x => x !== i);
    else if (op === 3) doc.items.push({id: "n" + k, kind: "track", layer: rnd(2) ? "Top" : "Bottom", width: .2, net: NETS[rnd(NETS.length)], points: [[rnd(300) / 10, rnd(200) / 10], [rnd(300) / 10, rnd(200) / 10]]});
    else if (op === 4 && "net" in i) i.net = NETS[rnd(NETS.length)];
    else if (op === 5 && i.kind === "part") i.pinNets = {...(i.pinNets || {}), "1": NETS[rnd(NETS.length)]};
    else if (op === 6) doc.items.push({id: "v" + k, kind: "via", x: rnd(300) / 10, y: rnd(200) / 10, diameter: .6, drill: .3, layer: "Multi", net: NETS[rnd(NETS.length)]});
    else if (op === 7 && i.kind === "part") i.def = i.def === "std-r" ? "std-c" : "std-r";
    U.touch(project); U.sync(project);
    const t = now();
    const got = E.update(doc, defs, journal);
    inc.push(now() - t);
    if (k % 9 === 8 || k === rounds - 1) {
      const t2 = now(), want = F.checks(doc, defs); fullMs.push(now() - t2);
      assert.deepEqual(sig(got), sig(want), label + ": after edit " + (k + 1) + " the incremental extras equal a full pass");
    }
  }
  inc.sort((a, b) => a - b); fullMs.sort((a, b) => a - b);
  return {inc: inc[inc.length >> 1], full: fullMs[fullMs.length >> 1]};
}
{
  const defs = new Map(WaffleParts.catalogue.map(p => [p.id, p]));
  const d = Waffle.sheet("pcb", "Extras");
  d.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  for (let k = 0; k < 60; k++) {
    const net = ["A", "B", "C", "", "GND"][k % 5];
    if (k % 4 === 0) d.items.push({id: "p" + k, kind: "part", def: k % 8 ? "std-r" : "std-c", ref: "R" + k, x: (k * 7) % 28 + 1, y: (k * 3) % 18 + 1, angle: 0, pinNets: {"1": net, "2": "GND"}});
    else if (k % 4 === 1) d.items.push({id: "v" + k, kind: "via", x: (k * 5) % 28 + 1, y: (k * 7) % 18 + 1, diameter: .6, drill: .3, layer: "Multi", net});
    else d.items.push({id: "t" + k, kind: "track", layer: k % 3 ? "Top" : "Bottom", width: .25, net, points: [[(k * 5) % 28 + 1, (k * 7) % 18 + 1], [(k * 7) % 28 + 1, (k * 5) % 18 + 1]]});
  }
  const project = {format: "atrium", name: "X", library: WaffleParts.catalogue, documents: [d]};
  run(d, defs, project, 120, "small board");
  console.log("ok - small board: the incremental extras equal a full pass after 120 random edits");
}
{
  // One large net (re-checked locally around the edit) next to small ones (re-checked whole).
  const defs = new Map(WaffleParts.catalogue.map(p => [p.id, p]));
  const d = Waffle.sheet("pcb", "Big net");
  d.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
  for (let k = 0; k < 420; k++) {
    const x = (k * 13) % 58 + 1, y = (k * 7) % 38 + 1, net = k % 7 ? "" : "A";
    if (k % 9 === 0) d.items.push({id: "v" + k, kind: "via", x, y, diameter: .6, drill: .3, layer: "Multi", net});
    else if (k % 11 === 0) d.items.push({id: "p" + k, kind: "part", def: "std-r", ref: "R" + k, x, y, angle: 0, pinNets: {"1": net, "2": "A"}});
    else d.items.push({id: "t" + k, kind: "track", layer: k % 3 ? "Top" : "Bottom", width: .25, net, points: [[x, y], [x + (k % 5) * .7, y + (k % 3) * .6]]});
  }
  const project = {format: "atrium", name: "Big", library: WaffleParts.catalogue, documents: [d]};
  run(d, defs, project, 200, "large net");
  console.log("ok - a large net: the incremental extras equal a full pass after 200 random edits");
}
{
  // A part on two large nets, with a track of each ending on its pads: moving it away makes both
  // tracks antennae, and moving it back clears them (each net re-checked around the part).
  const defs = new Map(WaffleParts.catalogue.map(p => [p.id, p]));
  const d = Waffle.sheet("pcb", "Two large nets");
  d.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
  for (let k = 0; k < 140; k++) { const x = 1 + (k % 70) * .8, y = k < 70 ? 30 : 35; d.items.push({id: "t" + k, kind: "track", layer: "Top", width: .25, net: k < 70 ? "BIG_A" : "BIG_B", points: [[x, y], [x + .8, y]]}); }
  const part = {id: "r1", kind: "part", def: "std-r", ref: "R1", x: 20, y: 10, angle: 0, pinNets: {"1": "BIG_A", "2": "BIG_B"}};
  d.items.push(part);
  const pins = Waffle.pins(part, defs.get("std-r"), "pcb"), at = n => pins.find(p => String(p.number) === n).at;
  d.items.push({id: "ta", kind: "track", layer: "Top", width: .25, net: "BIG_A", points: [[at("1")[0], at("1")[1] + 6], at("1").slice()]},
    {id: "tb", kind: "track", layer: "Top", width: .25, net: "BIG_B", points: [[at("2")[0], at("2")[1] - 6], at("2").slice()]});
  const project = {format: "atrium", name: "Two", library: WaffleParts.catalogue, documents: [d]};
  U.reset(); U.touch(project); U.sync(project);
  const E = F.extras(), journal = {store: U, project}, ends = (list, id) => list.filter(v => v.type === "netAntennae" && v.id === id).map(v => v.end);
  E.update(d, defs, null); E.update(d, defs, journal);
  assert.deepEqual(sig(E.update(d, defs, journal)), sig(F.checks(d, defs)));
  const step = (dx, label) => { part.x += dx; U.record(project, {doc: d, items: [part]}); const got = E.update(d, defs, journal); assert.equal(E.state().members.get("BIG_A").size > 64, true); assert.deepEqual(sig(got), sig(F.checks(d, defs)), label); return got; };
  const away = step(5, "the part moved away");
  assert.deepEqual([ends(away, "ta"), ends(away, "tb")], [[-1], [-1]], "neither end of either track touches its net");
  const back = step(-5, "the part moved back");
  assert.deepEqual([ends(back, "ta"), ends(back, "tb")], [[0], [0]], "each track touches its pad again");
  console.log("ok - a part on two large nets: its tracks' ends follow it");
}
{
  // A board's objects by box: one that moves is no longer near its old place, and one that leaves is near nothing.
  const boxes = new Map([["a", [0, 0, 1, 1]], ["b", [0, 0, 1, 1]], ["c", null]]), board = WaffleSpatial.boardObjects(null, boxes);
  assert.deepEqual(board.near([0, 0, 1, 1]), ["a", "b"]);
  board.set("a", [50, 50, 51, 51]); board.set("b", undefined); board.set("c", [0, 0, 1, 1]);
  assert.deepEqual([board.near([0, 0, 1, 1]), board.near([50, 50, 51, 51]), board.size(), board.box("b")], [["c"], ["a"], 2, undefined]);
  console.log("ok - a board's objects are found where they are after an edit");
}
{
  // The extras ask for the objects near an edit: the online engine's (its boxes are extents; a poured polygon's is
  // its copper's), or their own. Either way they equal a full pass, and list their findings in the same order.
  const D = WaffleDRCOnline, defs = new Map(WaffleParts.catalogue.map(p => [p.id, p])), d = Waffle.sheet("pcb", "Given objects");
  d.outline = [[0, 0], [80, 0], [80, 60], [0, 60]];
  const net = () => ["", "A", "A", "GND", "S" + rnd(20)][rnd(5)], at = () => [20 + rnd(500) / 10, 20 + rnd(300) / 10];
  const make = id => {
    const [x, y] = at(), kind = rnd(10);
    if (kind < 6) return {id, kind: "track", layer: rnd(2) ? "Top" : "Bottom", width: .25, net: net(), points: [[x, y], rnd(12) ? [x + rnd(30) / 10, y + rnd(20) / 10] : at()]};
    if (kind < 7) return {id, kind: "via", x, y, diameter: .6, drill: .3, layer: "Multi", net: net()};
    if (kind < 9) return {id, kind: "part", def: "std-r", ref: id, x, y, angle: 0, pinNets: {"1": net(), "2": net()}};
    return {id, kind: "polygon", layer: "Top", net: net(), points: [[x, y], [x + 1 + rnd(200) / 5, y], [x + 5, y + 1 + rnd(200) / 5]]};
  };
  for (let k = 0; k < 700; k++) d.items.push(make("i" + k));
  const project = {format: "atrium", name: "Given", library: WaffleParts.catalogue, documents: [d]};
  U.reset(); U.touch(project); U.sync(project);
  const own = F.extras(), given = F.extras(), journal = {store: U, project};
  // (After the first pass each polygon's copper is a corner of its outline. Some vias have no box, by where they are.)
  let shrunk = false;
  const poured = i => i.kind === "polygon" && shrunk ? [...i.points[0], i.points[0][0] + .1, i.points[0][1] + .1] : i.kind === "via" && Math.floor(i.x) % 2 ? null : D.extent(i, d, defs);
  // (The order in which the board's objects are answered is no matter.)
  const objects = () => { const b = WaffleSpatial.boardObjects(WaffleSpatial.boardOrder(d), new Map(d.items.map(i => [i.id, poured(i)]))); return {...b, near: q => b.near(q).reverse()}; };
  const update = E => E.update(d, defs, E === own ? journal : {...journal, board: objects()});
  update(own); update(given); shrunk = true;
  const members = given.state().members;
  for (let k = 0; k < 60; k++) {
    for (let e = rnd(6) ? 1 + rnd(3) : 30; e > 0; e--) {
      const i = d.items[rnd(d.items.length)], op = rnd(6), dx = (rnd(5) - 2) * .4, dy = (rnd(5) - 2) * .4;
      if (op < 3) { if (i.points) i.points = i.points.map(p => [p[0] + dx, p[1] + dy]); else { i.x += dx; i.y += dy; } }
      else if (op === 3) d.items = d.items.filter(x => x !== i);
      else if (op === 4) d.items.push(make("n" + k + "_" + e));
      else if (i.kind === "part") i.pinNets = {...i.pinNets, "1": net()}; else i.net = net();
    }
    U.touch(project); U.sync(project);
    const a = update(own), b = update(given);
    assert.deepEqual(sig(b), sig(F.checks(d, defs)), "after edit " + k + " the extras given the board's objects equal a full pass");
    assert.deepEqual(a, b, "after edit " + k + " the same findings in the same order");
  }
  assert.equal(given.state().members, members, "no whole pass"); assert.equal(given.state().own, null);
  // Objects from the other source: the boxes the extras compared are not these, and the board is checked again.
  assert.deepEqual(sig(given.update(d, defs, journal)), sig(F.checks(d, defs)));
  assert.notEqual(given.state().members, members); assert.ok(given.state().own);
  console.log("ok - given the board's objects, the extras equal a full pass after 60 random edits, in the order of their own");
}
{
  // The order in which the findings around an edit join the list: long tracks first (the coarser grid), then by the
  // cell the edited via's box meets each track in, then as they stand on the board, one edited before last.
  // West of the origin the coarser cells have the larger numbers.
  for (const W of [0, -320]) {
    const d = Waffle.sheet("pcb", "Order"), defs = new Map(), track = (id, x, y, dx, dy) => ({id, kind: "track", layer: "Top", width: .2, net: "A", points: [[W + x, y], [W + x + dx, y + dy]]});
    d.outline = [[W, 0], [W + 300, 0], [W + 300, 100], [W, 100]];
    const via = {id: "via", kind: "via", x: W + 20, y: 20, diameter: 6, drill: 3, layer: "Multi", net: "A"};
    d.items.push(via, track("right", 22.8, 17.2, 3, -3), track("edited", 17.2, 17.2, -3, -3), track("low", 17.2, 22.8, -3, 3), track("first", 17.3, 17.1, -3, -4), track("second", 17.1, 17.3, -4, -3), track("long", 22.8, 22.8, 200, 40));
    for (let k = 0; k < 70; k++) d.items.push({id: "f" + k, kind: "via", x: W + 5 + k * 4, y: 90, diameter: .6, drill: .3, layer: "Multi", net: "A"});
    const project = {format: "atrium", name: "Order", library: [], documents: [d]}, E = F.extras(), journal = {store: U, project};
    U.reset(); U.touch(project); U.sync(project); E.update(d, defs, null); E.update(d, defs, journal);
    const edit = i => { U.record(project, {doc: d, items: [i]}); return E.update(d, defs, journal).map(v => v.id); };
    const moved = d.items.find(i => i.id === "edited"); moved.points[1][0] -= .5; edit(moved);
    via.x += .01;
    assert.deepEqual(edit(via), ["long", "first", "second", "edited", "low", "right"]);
  }
  console.log("ok - the findings around an edit join the list in the order of the places they are found in");
}
{
  // An object the board's objects had no box for has one after an edit: it is found where it is. And on a
  // board opened with two objects under one id the first counts: every update checks the board again.
  const D = WaffleDRCOnline, d = Waffle.sheet("pcb", "Boxes"), defs = new Map(), via = {id: "v", kind: "via", x: 10, y: 10, diameter: .6, drill: .3, layer: "Multi", net: "A"};
  const track = (id, x) => ({id, kind: "track", layer: "Top", width: .2, net: "A", points: [[x, 10], [x, 20]]});
  d.outline = [[0, 0], [300, 0], [300, 100], [0, 100]];
  d.items.push(via, track("t", 40));
  for (let k = 0; k < 70; k++) d.items.push({id: "f" + k, kind: "via", x: 5 + k * 4, y: 90, diameter: .6, drill: .3, layer: "Multi", net: "A"});
  const project = {format: "atrium", name: "Boxes", library: [], documents: [d]};
  let known = false, E = F.extras();
  const update = () => E.update(d, defs, {store: U, project, board: WaffleSpatial.boardObjects(WaffleSpatial.boardOrder(d), new Map(d.items.map(i => [i.id, i === via && !known ? null : D.extent(i, d, defs)])))});
  const edit = (i, change) => { change(i); U.record(project, {doc: d, items: [i]}); const got = sig(update()); assert.deepEqual(got, sig(F.checks(d, defs))); return got.length; };
  U.reset(); U.touch(project); U.sync(project);
  assert.equal(update().length, 1);
  known = true;
  assert.equal(edit(via, i => { i.x = 40; }), 1);
  assert.equal(edit(d.items[1], i => { i.width = .25; }), 1);
  assert.equal(edit(via, i => { i.y = 50; }), 1);
  d.items.push({...track("t", 60), net: "B"}, track("u", 80));
  U.reset(); U.touch(project); U.sync(project); E = F.extras(); update();
  for (let k = 0; k < 3; k++) edit(d.items.at(-1), i => { i.points = [[80 + k, 10], [80 + k, 20]]; });
  for (let k = 0; k < 3; k++) edit(d.items[1], i => { i.points = [[40 + k, 10], [40 + k, 20]]; });
  console.log("ok - an object is found by the box it has now, and a board with an id twice is checked whole");
}
{
  // Copper that stands out of the board's box of its object: a little (a via's, an arc's) widens every query, and the
  // object is not asked of each one; more, and it is. Either way a track that ends on that copper touches it.
  for (const [out, asked] of [[.9, 0], [1.5, 1]]) {
    const D = WaffleDRCOnline, d = Waffle.sheet("pcb", "Standing out"), defs = new Map(), via = {id: "v", kind: "via", x: 10, y: 10, diameter: 2, drill: 1, layer: "Multi", net: "A"};
    d.outline = [[0, 0], [300, 0], [300, 100], [0, 100]];
    d.items.push(via, {id: "t", kind: "track", layer: "Top", width: .2, net: "A", points: [[20, 10], [30, 10]]});
    for (let k = 0; k < 70; k++) d.items.push({id: "f" + k, kind: "via", x: 5 + k * 4, y: 90, diameter: .6, drill: .3, layer: "Multi", net: "A"});
    const project = {format: "atrium", name: "Out", library: [], documents: [d]}, E = F.extras();
    const box = i => { const b = D.extent(i, d, defs); return i === via ? [b[0], b[1], b[2] - out, b[3]] : b; };
    const update = () => E.update(d, defs, {store: U, project, board: WaffleSpatial.boardObjects(WaffleSpatial.boardOrder(d), new Map(d.items.map(i => [i.id, box(i)])))});
    U.reset(); U.touch(project); U.sync(project);
    assert.deepEqual(update().map(v => v.end), [-1]);
    d.items[1].points = [[10.95, 10], [30, 10]]; U.record(project, {doc: d, items: [d.items[1]]});
    assert.deepEqual(update().map(v => v.end), [1], "the end on the via's rim touches it");
    assert.equal(E.state().loose.size, asked);
  }
  console.log("ok - copper that stands out of the board's box of its object is found");
}
{
  // A Repour All edits every pour polygon, and each holds much of the board: the tracks of its net are looked through
  // without asking the board for all it holds, and a track that one polygon holds is not looked at again for the next.
  const d = Waffle.sheet("pcb", "Wide"), defs = new Map(), polygons = 12, vias = 70;
  d.outline = [[0, 0], [100, 0], [100, 60], [0, 60]];
  let reads = 0, widest = 0;
  for (let k = 0; k < polygons; k++) d.items.push({id: "p" + k, kind: "polygon", layer: "Top", net: "A", points: [[1, 1], [99, 1], [99, 59], [1, 59]]});
  for (let k = 0; k < vias; k++) d.items.push({id: "v" + k, kind: "via", x: 5 + k, y: 50, diameter: .6, drill: .3, layer: "Multi", net: "A"});
  const points = [[20, 10], [30, 10]];
  d.items.push(Object.defineProperty({id: "t", kind: "track", layer: "Bottom", width: .2, net: "A"}, "points", {enumerable: true, get: () => { reads++; return points; }}));
  const project = {format: "atrium", name: "Wide", library: [], documents: [d]}, E = F.extras();
  U.reset(); U.touch(project); U.sync(project);
  const update = n => {
    const items = d.items.slice(0, n); for (const i of items) i.name = (i.name || "") + "x";
    U.record(project, {doc: d, items});
    const objects = WaffleSpatial.boardObjects(WaffleSpatial.boardOrder(d), new Map(d.items.map(i => [i.id, WaffleDRCOnline.extent(i, d, defs)])));
    reads = widest = 0;
    const out = E.update(d, defs, {store: U, project, board: {...objects, near: b => { widest = Math.max(widest, b[2] - b[0]); return objects.near(b); }}});
    assert.deepEqual(out.map(v => [v.id, v.end]), [["t", -1]]);
    return reads;
  };
  update(0);
  const one = update(1), all = update(polygons);
  assert.equal(all, one, "the track is read as often for " + polygons + " polygons as for one");
  assert.ok(widest < 1, "the board is asked for no wide box: " + widest);
  console.log("ok - after every polygon is edited, each track is looked at once and the board is asked for small boxes alone");
}
{
  const {d, defs} = makeWaffleBenchmarkBoard(160);
  for (const [n, i] of d.items.entries()) if (i.kind === "track" || i.kind === "via") i.net = "N" + (n % 400);
  const project = {format: "atrium", name: "Dense", library: WaffleParts.catalogue, documents: [d]};
  const r = run(d, defs, project, 18, "perf board");
  console.log("ok - perf board (25.6k objects): extras per edit " + r.inc.toFixed(2) + " ms incremental vs " + r.full.toFixed(1) + " ms full (median)");
}
