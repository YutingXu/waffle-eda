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
const F = WaffleDRCFixes, U = WaffleUndoStore, J = WaffleJournal, now = () => performance.now();
let seed = 11;
const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
const sig = list => list.map(v => JSON.stringify(v)).sort();
function run(doc, defs, project, rounds, label) {
  U.reset(); J.touch(project); J.sync(project);
  // The engine reads the undo journal from where its last update ended.
  const E = F.extras(), journal = {store: J, project};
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
    J.touch(project); J.sync(project);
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
  U.reset(); J.touch(project); J.sync(project);
  const E = F.extras(), journal = {store: J, project}, ends = (list, id) => list.filter(v => v.type === "netAntennae" && v.id === id).map(v => v.end);
  E.update(d, defs, null); E.update(d, defs, journal);
  assert.deepEqual(sig(E.update(d, defs, journal)), sig(F.checks(d, defs)));
  const step = (dx, label) => { part.x += dx; J.record(project, {doc: d, items: [part]}); const got = E.update(d, defs, journal); assert.equal(E.state().members.get("BIG_A").size > 64, true); assert.deepEqual(sig(got), sig(F.checks(d, defs)), label); return got; };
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
  // Their order follows the journal: an object added at the end takes the next rank and one that leaves gives its own
  // up, without reading the board again (the same ranks, kept). It is read again where the journal's word is not enough:
  // two objects under one id, before the edit or after it.
  const doc = {items: ["a", "b", "c"].map(id => ({id}))}, order = WaffleSpatial.boardOrder(doc), ranks = order.ranks();
  const list = () => [...order.ranks()].sort((p, q) => p[1] - q[1]).map(([id]) => id);
  const follow = (items, changed, append) => { doc.items = items; order.follow(new Map(changed.map(id => { const live = items.find(i => i.id === id); return [id, {now: live || null, live}]; })), {append}); };
  const [a, b, c] = doc.items, d = {id: "d"}, twin = {id: "a", twin: true};
  follow([a, b, c, d], ["d"], [d]); assert.deepEqual(list(), ["a", "b", "c", "d"]);
  follow([a, c, d], ["b"], []); assert.deepEqual(list(), ["a", "c", "d"]);
  assert.equal(order.ranks(), ranks, "the board is not read again");
  assert.deepEqual(order.pick(new Set(["d", "a", "b"])), [a, d]);
  follow([a, c, d, twin], ["a"], []); assert.notEqual(order.ranks(), ranks, "a second object under one id");
  assert.deepEqual(order.pick(new Set(["a", "d"])), [a, d, twin], "both objects under the id");
  follow([a, c, d], ["a"], []); assert.deepEqual(list(), ["a", "c", "d"], "one of them left");
  console.log("ok - the board's order follows the journal, and is read again where two objects share an id");
  // An engine that could not read the objects' extents (no resolved geometry is loaded here) has none to give.
  const p = Waffle.project("No extents"), pcb = p.documents.find(x => x.kind === "pcb"), E = WaffleDRCOnline.create({});
  E.update(pcb, new Map(), WaffleRules.defaults(), {project: p, to: 7});
  assert.deepEqual([E.at(), E.extents(), E.board(pcb, 7)], [7, null, null]);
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
  U.reset(); J.touch(project); J.sync(project);
  const own = F.extras(), given = F.extras(), journal = {store: J, project};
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
    J.touch(project); J.sync(project);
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
    const project = {format: "atrium", name: "Order", library: [], documents: [d]}, E = F.extras(), journal = {store: J, project};
    U.reset(); J.touch(project); J.sync(project); E.update(d, defs, null); E.update(d, defs, journal);
    const edit = i => { J.record(project, {doc: d, items: [i]}); return E.update(d, defs, journal).map(v => v.id); };
    const moved = d.items.find(i => i.id === "edited"); moved.points[1][0] -= .5; edit(moved);
    via.x += .01;
    assert.deepEqual(edit(via), ["long", "first", "second", "edited", "low", "right"]);
  }
  // About the origin as anywhere: the cells (-2, 1), (0, 1) and (1, -2) in the order of x.
  {
    const d = Waffle.sheet("pcb", "Origin"), defs = new Map(), track = (id, x, y) => ({id, kind: "track", layer: "Top", width: .2, net: "A", points: [[x, y], [x * 3, y * 3]]});
    d.outline = [[-300, -300], [300, -300], [300, 300], [-300, 300]];
    const via = {id: "via", kind: "via", x: 0, y: 0, diameter: 6, drill: 5, layer: "Multi", net: "A"};
    d.items.push(via, track("right", 2.6, -2.6), {...track("middle", 0, 3.05), points: [[1, 3.05], [1, 9]]}, track("left", -2.6, 2.6));
    for (let k = 0; k < 70; k++) d.items.push({id: "f" + k, kind: "via", x: 5 + k * 4, y: 90, diameter: .6, drill: .3, layer: "Multi", net: "A"});
    const project = {format: "atrium", name: "Origin", library: [], documents: [d]}, E = F.extras(), journal = {store: J, project};
    U.reset(); J.touch(project); J.sync(project); E.update(d, defs, null); E.update(d, defs, journal);
    via.x += .01; J.record(project, {doc: d, items: [via]});
    assert.deepEqual(E.update(d, defs, journal).filter(v => v.end === -1 || v.id === "middle").map(v => v.id), ["left", "middle", "right"]);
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
  const update = () => E.update(d, defs, {store: J, project, board: WaffleSpatial.boardObjects(WaffleSpatial.boardOrder(d), new Map(d.items.map(i => [i.id, i === via && !known ? null : D.extent(i, d, defs)])))});
  const edit = (i, change) => { change(i); J.record(project, {doc: d, items: [i]}); const got = sig(update()); assert.deepEqual(got, sig(F.checks(d, defs))); return got.length; };
  U.reset(); J.touch(project); J.sync(project);
  assert.equal(update().length, 1);
  known = true;
  assert.equal(edit(via, i => { i.x = 40; }), 1);
  assert.equal(edit(d.items[1], i => { i.width = .25; }), 1);
  assert.equal(edit(via, i => { i.y = 50; }), 1);
  d.items.push({...track("t", 60), net: "B"}, track("u", 80));
  U.reset(); J.touch(project); J.sync(project); E = F.extras(); update();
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
    const update = () => E.update(d, defs, {store: J, project, board: WaffleSpatial.boardObjects(WaffleSpatial.boardOrder(d), new Map(d.items.map(i => [i.id, box(i)])))});
    U.reset(); J.touch(project); J.sync(project);
    assert.deepEqual(update().map(v => v.end), [-1]);
    d.items[1].points = [[10.95, 10], [30, 10]]; J.record(project, {doc: d, items: [d.items[1]]});
    assert.deepEqual(update().map(v => v.end), [1], "the end on the via's rim touches it");
    assert.equal(E.state().loose.size, asked);
  }
  console.log("ok - copper that stands out of the board's box of its object is found");
}
{
  // A board of many poured polygons: a query looks at the objects near it, not at every polygon or every object of the
  // net. For an edit of a via, of a part wider than a pour's tile, and of every polygon (a Repour All).
  const d = Waffle.sheet("pcb", "Tiles"), defs = new Map(), T = 20, tile = 10, net = k => k % 3 ? "S" + k % 7 : "GND";
  defs.set("row", {id: "row", name: "row", pins: [], footprint: {pads: Array.from({length: 60}, (_, k) => ({number: String(k + 1), x: k * .4 - 12, y: 0, w: .2, h: .2, shape: "rect", layer: "Top"})), shapes: []}});
  d.outline = [[0, 0], [T * tile, 0], [T * tile, T * tile], [0, T * tile]];
  for (let k = 0; k < 10000; k++) {
    const x = 1 + k % 100 * 2, y = 1 + Math.floor(k / 100) * 2;
    d.items.push(k % 2 ? {id: "v" + k, kind: "via", x, y, diameter: .5, drill: .2, layer: "Multi", net: net(k)} : {id: "t" + k, kind: "track", layer: "Top", width: .15, net: net(k), points: [[x, y], [x + .6, y]]});
  }
  d.items.push({id: "part", kind: "part", def: "row", ref: "J1", x: 100, y: 100, angle: 0, layer: "Top", pinNets: Object.fromEntries(Array.from({length: 60}, (_, k) => [k + 1, net(k)]))});
  for (let k = 0; k < T * T; k++) { const x = k % T * tile, y = Math.floor(k / T) * tile; d.items.push({id: "p" + k, kind: "polygon", layer: k % 2 ? "Top" : "Bottom", net: "GND", points: [[x + .2, y + .2], [x + 9.8, y + .2], [x + 9.8, y + 9.8], [x + .2, y + 9.8]]}); }
  const project = {format: "atrium", name: "Tiles", library: [], documents: [d]}, E = F.extras();
  U.reset(); J.touch(project); J.sync(project);
  let looked = 0, asked = 0;
  const update = items => {
    J.record(project, {doc: d, items});
    const order = WaffleSpatial.boardOrder(d), objects = WaffleSpatial.boardObjects({...order, get: id => { looked++; return order.get(id); }}, new Map(d.items.map(i => [i.id, WaffleDRCOnline.extent(i, d, defs)])));
    looked = asked = 0;
    const out = E.update(d, defs, {store: J, project, board: {...objects, near: b => { asked++; const l = objects.near(b); looked += l.length; return l; }}});
    return {out, looked, asked};
  };
  update([]);
  const move = (id, n) => { const i = d.items.find(i => i.id === id); i.x += n; return update([i]); }, polygons = d.items.filter(i => i.kind === "polygon");
  const via = move("v5001", .01), part = move("part", .01);
  for (const i of polygons) i.name = "x";
  const all = update(polygons);
  assert.deepEqual(sig(all.out), sig(F.checks(d, defs)));
  // (A tile holds 25 objects of the board and a query about one end meets two or three, each looked at once or twice.)
  assert.ok(via.asked && via.looked <= 10 * via.asked, "a via: " + via.looked + " objects looked at by " + via.asked + " queries");
  assert.ok(part.asked && part.looked <= 25 * part.asked, "a part: " + part.looked + " by " + part.asked);
  assert.deepEqual([all.asked, all.looked], [0, 0], "every polygon: an end lies in poured copper, never in the outline, so their edit asks nothing");
  console.log("ok - on a board of 400 polygons a query looks at what is near it: " + [via, part].map(r => (r.looked / r.asked).toFixed(1)).join(", ") + " objects for a via and a part");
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
  U.reset(); J.touch(project); J.sync(project);
  const update = n => {
    const items = d.items.slice(0, n); for (const i of items) i.name = (i.name || "") + "x";
    J.record(project, {doc: d, items});
    const objects = WaffleSpatial.boardObjects(WaffleSpatial.boardOrder(d), new Map(d.items.map(i => [i.id, WaffleDRCOnline.extent(i, d, defs)])));
    reads = widest = 0;
    const out = E.update(d, defs, {store: J, project, board: {...objects, near: b => { widest = Math.max(widest, b[2] - b[0]); return objects.near(b); }}});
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
  // Review 3 #1: deferred owedLocal net reassignment must not clear another net's live netAntennae violation,
  // and degenerate (<2-point) tracks during copper:false must clear stale findings immediately.
  const defs = new Map();
  const d = Waffle.sheet("pcb", "DeferredLocalNetSwap");
  d.outline = [[0, 0], [100, 0], [100, 100], [0, 100]];
  // Two large nets (> SMALL=64 members) so edits land in owedLocal, not owedWhole.
  for (let k = 0; k < 70; k++) {
    d.items.push({id: "va" + k, kind: "via", x: 5 + (k % 20) * 2, y: 10 + Math.floor(k / 20) * 2, diameter: .6, drill: .3, layer: "Multi", net: "NET_A"});
    d.items.push({id: "vb" + k, kind: "via", x: 5 + (k % 20) * 2, y: 50 + Math.floor(k / 20) * 2, diameter: .6, drill: .3, layer: "Multi", net: "NET_B"});
  }
  const moved = {id: "t-swap", kind: "track", layer: "Top", width: .2, net: "NET_A", points: [[80, 10], [85, 10]]};
  const degen = {id: "t-degen", kind: "track", layer: "Top", width: .2, net: "NET_A", points: [[80, 20], [85, 20]]};
  d.items.push(moved, degen);
  const project = {format: "atrium", name: "DeferredSwap", library: [], documents: [d]}, E = F.extras();
  U.reset(); J.touch(project); J.sync(project);
  let out = E.update(d, defs, {store: J, project});
  assert.ok(out.some(v => v.id === "t-swap") && out.some(v => v.id === "t-degen"), "initial antennae present");
  // Touch NET_B first during copper:false so NET_B iterates before NET_A in owedLocal.
  d.items.find(i => i.id === "vb0").x += .1;
  J.record(project, {doc: d, items: [d.items.find(i => i.id === "vb0")]});
  E.update(d, defs, {store: J, project, copper: false});
  // Edit t-swap on NET_A (adds t-swap to owedLocal["NET_A"].tracks) and make t-degen degenerate (<2 pts).
  moved.points = [[80, 11], [85, 11]];
  degen.points = [[80, 20]];
  J.record(project, {doc: d, items: [moved, degen]});
  out = E.update(d, defs, {store: J, project, copper: false});
  assert.equal(out.filter(v => v.id === "t-degen").length, 0, "degenerate <2-point track clears stale finding immediately during copper:false");
  // Reassign t-swap from NET_A to NET_B while still copper:false (owedLocal["NET_A"].tracks still contains t-swap).
  moved.net = "NET_B";
  J.record(project, {doc: d, items: [moved]});
  E.update(d, defs, {store: J, project, copper: false});
  // Settle copper: NET_B runs recheck first, then NET_A runs recheck and must NOT delete NET_B's finding on t-swap.
  out = E.update(d, defs, {store: J, project});
  assert.equal(out.filter(v => v.id === "t-swap").length, 1, "reassigned track keeps its real netAntennae violation on NET_B");
  assert.deepEqual(sig(out), sig(F.checks(d, defs)), "settled extras match full pass after deferred net reassignment and degenerate track");
  console.log("ok - deferred owedLocal net reassignment preserves live netAntennae and degenerate track clears immediately");
}
{
  // Auditor 4 #6: full(..., true) during copper:false filters keptAntennae by isTrack(seen.get(v.id)),
  // and no-engine online(..., null, {copper: false}) filters kept netAntennae to live valid tracks.
  const defs = new Map();
  const d = Waffle.sheet("pcb", "KeptAntennaeFilter");
  d.outline = [[0, 0], [40, 0], [40, 40], [0, 40]];
  const tAlive = {id: "t-alive", kind: "track", layer: "Top", width: .2, net: "A", points: [[5, 5], [10, 5]]};
  const tDegen = {id: "t-degen", kind: "track", layer: "Top", width: .2, net: "A", points: [[5, 10], [10, 10]]};
  const tGone = {id: "t-gone", kind: "track", layer: "Top", width: .2, net: "A", points: [[5, 15], [10, 15]]};
  d.items.push(tAlive, tDegen, tGone);
  const project = {format: "atrium", name: "KeptFilter", library: [], documents: [d]}, E = F.extras();
  U.reset(); J.touch(project); J.sync(project);
  const initial = E.update(d, defs, {store: J, project});
  assert.deepEqual(initial.map(v => v.id).sort(), ["t-alive", "t-degen", "t-gone"], "all three stubs present initially");

  // Mutate t-degen to <2 points, remove t-gone, AND trigger full(..., true) via an outside (outline) edit with copper:false.
  tDegen.points = [[5, 10]];
  d.items = d.items.filter(i => i.id !== "t-gone");
  d.outline = [[0, 0], [45, 0], [45, 40], [0, 40]];
  J.touch(project); J.sync(project);
  const fullLater = E.update(d, defs, {store: J, project, copper: false});
  assert.deepEqual(fullLater.filter(v => v.type === "netAntennae").map(v => v.id), ["t-alive"],
    "full(..., true) filters keptAntennae by isTrack(seen.get(v.id))");

  // No-engine online(..., null, {copper: false}) must also drop deleted and degenerate <2-point tracks from kept netAntennae.
  const noEngine = F.online(d, defs, initial, null, {copper: false});
  assert.deepEqual(noEngine.filter(v => v.type === "netAntennae").map(v => v.id), ["t-alive"],
    "no-engine online() filters kept netAntennae to live valid tracks");
  console.log("ok - full(..., true) and no-engine online() filter kept netAntennae to live valid tracks");
}
{
  const {d, defs} = makeWaffleBenchmarkBoard(160);
  for (const [n, i] of d.items.entries()) if (i.kind === "track" || i.kind === "via") i.net = "N" + (n % 400);
  const project = {format: "atrium", name: "Dense", library: WaffleParts.catalogue, documents: [d]};
  const r = run(d, defs, project, 18, "perf board");
  console.log("ok - perf board (25.6k objects): extras per edit " + r.inc.toFixed(2) + " ms incremental vs " + r.full.toFixed(1) + " ms full (median)");
}
