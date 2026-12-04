"use strict";
// Tallies kept by the change summary (WaffleEditSummary.tally, app/kernel/transactions/edit-summary.js)
// and the three readers that stopped reading the board after every edit: the routing layers
// (canvas.js), the layer bar's other layers (pcb-layer-bar.js), the component class names
// (component-classes.js) and the dimension sync (pcb-draw.js). Seeded random changes run through the real undo journal, undo and redo
// among them; after every step each kept answer must equal one worked out afresh from the board,
// and a step that cannot change an answer must not make its reader read the board.
// Run: node tests/checks/edit-tally.cjs [--quick]
const assert = require("node:assert/strict");
const B = require("./support/scope-board.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["geometry", "land-contours", "edit-summary", "pcb-pours", "canvas-input", "canvas", "pcb-layer-bar"]) require(appFile(m + ".js"));
const {rng, pick, defs, NETS} = B;
const U = WaffleUndoStore, E = WaffleEditSummary, CC = WaffleComponentClasses, quick = process.argv.includes("--quick");
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const sorted = list => [...list].sort();

// A board with every kind of object, and its changes through the journal, one step at a time.
function setup(seed) {
  const r = rng(seed), S = B.board(r, B.narrow()), {doc, project} = S;
  let uid = 0;
  const id = p => p + "y" + (++uid), kinds = k => doc.items.filter(i => i.kind === k);
  doc.items.push({id: id("g"), kind: "graphic", layer: "Top Silk", width: .15, points: [[1, 1], [4, 1]]});
  // Two schematic sheets whose parts some board parts are linked to: a sheet is a class of its parts.
  const refs = new Map(kinds("part").map(p => [p, p.ref]));
  kinds("part").forEach((p, k) => { if (k % 3 === 0) p.link = "L" + (k % 5); });
  for (const [name, links] of [["Supply sheet", ["L0", "L1", "L2"]], ["Logic sheet", ["L3", "L4", "L8"]]]) {
    const sheet = Waffle.sheet("schematic", name);
    sheet.items.push(...links.map(l => ({id: id("s"), kind: "part", ref: "S" + l, def: kinds("part")[0]?.def, link: l, x: 0, y: 0})));
    project.documents.push(sheet);
  }
  U.reset(); U.touch(project); U.sync(project);
  const history = [], future = [];
  const ops = [...B.operations(S, r),
    ["move via", () => { const v = pick(r, kinds("via")); if (!v) return undefined; v.x = r() * 60; v.y = r() * 40; }],
    ["track to an inner layer", () => { const t = pick(r, kinds("track")); t.layer = pick(r, ["Inner 1", "Inner 2", "Inner 5", "Top", "Bottom"]); }],
    ["via span", () => { const v = pick(r, kinds("via")); if (!v) return undefined; if (r() < .5) { v.fromLayer = "Top"; v.toLayer = pick(r, ["Inner 3", "Inner 4"]); } else { delete v.fromLayer; delete v.toLayer; } }],
    ["add mechanical graphic", () => { doc.items.push({id: id("m"), kind: "graphic", layer: pick(r, ["Mechanical 3", "Mechanical 7", "Top Paste", "Top Silk"]), width: .1, points: [[r() * 50, r() * 30], [r() * 50, r() * 30]]}); }],
    ["remove graphic", () => { const g = pick(r, kinds("graphic")); if (!g) return undefined; doc.items.splice(doc.items.indexOf(g), 1); }],
    ["graphic layer", () => { const g = pick(r, kinds("graphic")); if (!g) return undefined; g.layer = pick(r, ["Mechanical 3", "Bottom Silk", "Keepout", "Top"]); }],
    ["many", () => { for (let k = 0; k < 10; k++) { const t = pick(r, kinds("track")); t.net = pick(r, NETS); t.layer = pick(r, ["Top", "Bottom", "Inner 1"]); } }],
    ["move part", () => { const p = pick(r, kinds("part")); p.x += 1 + r(); p.angle = pick(r, [0, 90, 180, 270]); }],
    ["link a part to another sheet's part, or to none", () => { const p = pick(r, kinds("part")); p.link = pick(r, ["L0", "L3", "L8", "L9", ""]); }],
    ["take a part's designator away, or give it back", () => { const p = pick(r, kinds("part")); p.ref = p.ref ? "" : refs.get(p) || "Q" + (++uid); }],
    ["part parameter class", () => { const p = pick(r, kinds("part")); p.parameters = {...p.parameters, "Component Class": pick(r, ["Analog", "Power", "Analog, Fast"])}; }],
    ["outline", () => { doc.outline = [[0, 0], [60 + r(), 0], [60, 40], [0, 40]]; }],
    ["refill", () => { doc.pcbDrawing = {...doc.pcbDrawing, pours: [{polygon: "p", net: "GND", layer: "Top", bounds: [0, 0, 1, 1], count: Math.floor(r() * 9), data: "x"}]}; }],
    ["library footprint layer", () => { const def = project.library.find(d => d.footprint?.pads?.length); if (!def) return undefined; def.footprint.pads[0].layer = pick(r, ["Top", "Bottom", "Multi", "Inner 6", "Top Paste"]); }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  // What a step changed, read from the board before and after: "outside" (anything but this board's
  // items and its copper), else "parts" (a part among the items), else "refill" (the copper alone), else "items".
  const outside = () => JSON.stringify({...project, documents: project.documents.map(d => ({...d, items: d === doc ? null : d.items, pcbDrawing: null}))});
  const itemsOf = () => new Map(doc.items.map(i => [i, JSON.stringify(i)]));
  function step() {
    const [name, apply] = pick(r, ops), before = U.mark(project), was = [outside(), itemsOf(), JSON.stringify(doc.pcbDrawing ?? null)], result = apply();
    if (result !== "jump") U.checkpoint(history, future, before, name);
    U.record(project);
    const now = [outside(), itemsOf(), JSON.stringify(doc.pcbDrawing ?? null)], changed = [];
    for (const [i, text] of now[1]) if (was[1].get(i) !== text) changed.push(i);
    for (const i of was[1].keys()) if (!now[1].has(i)) changed.push(i);
    // "same": the bytes did not change. The journal may still have recorded something (a container
    // replaced by an equal one), so nothing is claimed about such a step.
    const kind = now[0] !== was[0] ? "outside" : changed.some(i => i.kind === "part") ? "parts" : changed.length ? "items" : now[2] !== was[2] ? "refill" : "same";
    // classes: a part came or went, or the fields a part's automatic classes are read from changed.
    const brings = t => { const p = t && JSON.parse(t); return p?.kind === "part" ? JSON.stringify([p.link, p.def, p.parameters, !!p.ref]) : ""; };
    const classes = changed.some(i => brings(was[1].get(i)) !== brings(now[1].get(i)));
    return {name, kind, classes};
  }
  return {S, doc, project, r, step, env: {defs, project}};
}
const fresh = (doc, keys) => { const m = new Map(), add = k => m.set(k, (m.get(k) || 0) + 1); for (const i of doc.items) keys(i, doc, defs, add); return m; };
const plain = m => sorted([...m].map(([k, n]) => k + "=" + n));

test("a tally kept from edit to edit equals one counted afresh, for a reader at every step and one behind", () => {
  const keys = (i, d, f, add) => { add("kind:" + i.kind); add("layer:" + (i.layer || "")); if (i.kind === "part") add("def:" + i.def); else add("net:" + (i.net || "")); };
  let rebuilt = 0, kept = 0, moved = 0;
  for (let seed = 1; seed <= (quick ? 3 : 10); seed++) {
    const T = setup(seed), {doc, env} = T;
    // These keys read the object alone: nothing outside the items changes them.
    const every = E.tally({keys, outside: () => false}), behind = E.tally({keys, outside: () => false}), cautious = E.tally({keys});
    let version = every.read(doc, env).version, names = sorted(fresh(doc, keys).keys()).join();
    behind.read(doc, env); cautious.read(doc, env);
    for (let k = 1; k <= (quick ? 120 : 300); k++) {
      const {name} = T.step(), want = fresh(doc, keys), label = "seed " + seed + " step " + k + " (" + name + ")";
      const before = E.stats().tallies, state = every.read(doc, env);
      assert.deepEqual(plain(state.counts), plain(want), label);
      assert.ok(state.kept, label + ": kept");
      assert.equal(E.stats().tallies, before, label + ": the board was not read again");
      // The version moves exactly when a key enters or leaves.
      const now = sorted(want.keys()).join();
      assert.equal(state.version !== version, now !== names, label + ": version");
      if (now !== names) moved++;
      version = state.version; names = now; kept++;
      if (k % 3 === 0) assert.deepEqual(plain(behind.read(doc, env).counts), plain(want), label + ": a reader three steps behind");
      // By default any change outside the items makes the tally count again.
      const c0 = E.stats().tallies, careful = cautious.read(doc, env);
      assert.deepEqual(plain(careful.counts), plain(want), label + ": the cautious tally");
      rebuilt += E.stats().tallies - c0;
    }
    // An edit that is not recorded yet: the journal cannot say, so the board is read, and read again.
    doc.items[0].layer = "Bottom"; U.touch(T.project);
    const loose = every.read(doc, env);
    assert.equal(loose.kept, false); assert.deepEqual(plain(loose.counts), plain(fresh(doc, keys)));
    U.sync(T.project);
    assert.ok(every.read(doc, env).kept);
  }
  // A list of thousands, where objects come and go: the tally still follows without counting again.
  {
    const project = Waffle.project("Large"), doc = project.documents.find(d => d.kind === "pcb") || project.documents[0];
    doc.kind = "pcb"; doc.items = Array.from({length: 3000}, (_, k) => ({id: "v" + k, kind: "via", x: k % 60, y: Math.floor(k / 60), net: "N" + k % 9, layer: "Multi"}));
    U.reset(); U.touch(project); U.sync(project);
    const env = {defs, project}, T = E.tally({keys, outside: () => false}), record = () => { U.touch(project); U.sync(project); };
    T.read(doc, env);
    const counted = E.stats().tallies, extra = [];
    for (let k = 0; k < 40; k++) {
      if (k % 4 === 0) { const t = {id: "t" + k, kind: "track", net: "T" + k, layer: k % 8 ? "Top" : "Inner " + k, width: .2, points: [[0, 0], [1, 1]]}; extra.push(t); doc.items.splice(k % 8 ? doc.items.length : 100 + k, 0, t); }
      else if (k % 4 === 1) doc.items[k * 50].net = "M" + k;
      else if (k % 4 === 2) doc.items.splice(doc.items.indexOf(extra[extra.length - 1]), 1);
      else doc.items = doc.items.filter(i => i.id !== "v" + k);
      record();
      const state = T.read(doc, env);
      assert.deepEqual(plain(state.counts), plain(fresh(doc, keys)), "large list, step " + k);
      assert.ok(state.kept);
    }
    assert.equal(E.stats().tallies, counted, "3,000 objects were never counted again");
  }
  assert.ok(kept > 300 && moved > 20 && rebuilt > 10, JSON.stringify({kept, moved, rebuilt}));
  console.log("  " + kept + " steps, the key set changed in " + moved + "; the cautious tally counted again " + rebuilt + " times");
});

test("routing layers, other layers and class names are kept from edit to edit and equal a fresh reading", () => {
  const C = WaffleCanvas, LB = WafflePCBLayerBar, rooms = WaffleRooms.list;
  let roomReads = 0;
  // (component-classes.js reads the rooms once each time it works the classes out.)
  WaffleRooms = {...WaffleRooms, list: doc => { roomReads++; return rooms(doc); }};
  const told = {items: 0, parts: 0, outside: 0, refill: 0, same: 0, moved: 0, sameList: 0};
  for (let seed = 21; seed <= (quick ? 23 : 28); seed++) {
    const T = setup(seed), {doc, project} = T;
    let rev = 0;
    const host = {doc: () => doc, defs: () => defs, revision: () => rev, project: () => project};
    const others = () => { const names = new Set(["Silk", "Multi", "Mechanical", "Keepout"]), other = l => l && WafflePCBAppearance.index(l) < 0;
      for (const i of doc.items) { if (other(i.layer)) names.add(i.layer); if (i.kind === "part") { const fp = defs.get(i.def)?.footprint; for (const x of [...fp?.shapes || [], ...fp?.pads || []]) if (other(x.layer)) names.add(x.layer); } }
      return sorted(names); };
    let lastLayers = C.routingLayers(doc, defs, {project});
    LB.otherLayers(host); CC.names(doc, project);
    for (let k = 1; k <= (quick ? 100 : 250); k++) {
      const {name, kind, classes} = T.step(), label = "seed " + seed + " step " + k + " (" + name + ")";
      rev++; told[kind]++;
      const tallies = E.stats().tallies, reads = roomReads;
      const layers = C.routingLayers(doc, defs, {project}), other = LB.otherLayers(host), names = CC.names(doc, project);
      const counted = E.stats().tallies - tallies, worked = roomReads - reads;
      assert.deepEqual(layers, C.routingLayers(doc, defs), label + ": routing layers");
      assert.deepEqual(sorted(other), others(), label + ": other layers");
      assert.deepEqual(names, [...CC.map(doc, project).keys()], label + ": class names");
      // Items changed, with or without a refill: nobody reads the board. Parts changed: only the classes do.
      if (kind === "items" || kind === "refill") assert.deepEqual([counted, worked], [0, 0], label + ": no reader read the board");
      if (kind === "parts") assert.equal(counted, 0, label + ": the layer tallies followed the parts");
      // A part that brings the same classes as before (it moved, it turned) leaves the names alone.
      if (kind === "parts" && !classes) { assert.equal(worked, 0, label + ": the classes were not worked out again"); told.moved++; }
      // The same list while the board uses the same layers: a reader compares it by identity.
      if (kind !== "outside" && layers.join() === lastLayers.join()) { assert.equal(layers, lastLayers, label + ": the same list of layers"); told.sameList++; }
      lastLayers = layers;
    }
  }
  // Named cases, with the answer written out.
  {
    const T = setup(40), {doc, project} = T, record = () => { U.touch(project); U.sync(project); };
    const via = doc.items.find(i => i.kind === "via"), part = doc.items.find(i => i.kind === "part");
    const layers = () => C.routingLayers(doc, defs, {project}), names = () => CC.names(doc, project);
    for (const i of doc.items) if (i.layer === "Inner 4" || i.toLayer === "Inner 4" || i.fromLayer === "Inner 4") i.layer = "Top";
    delete via.fromLayer; delete via.toLayer; record();
    assert.ok(!layers().includes("Inner 4"));
    via.fromLayer = "Top"; via.toLayer = "Inner 4"; record();
    assert.ok(layers().includes("Inner 4"), "a via's span counts as layers in use");
    delete via.fromLayer; delete via.toLayer; record();
    assert.ok(!layers().includes("Inner 4"), "and no longer once the last object on a layer has left it");
    // A class that appears through a field of the board, with no item changed.
    const before = names();
    assert.ok(!before.includes("Hand made"));
    doc.componentClasses = {...doc.componentClasses, "Hand made": [part.ref]}; record();
    assert.ok(names().includes("Hand made"), "a new user class is seen");
    doc.componentClasses["Hand made too"] = [part.ref]; record();
    assert.ok(names().includes("Hand made too"), "also when the field is changed in place");
    // The list handed out is the caller's own.
    const mine = names(); mine.length = 0; mine.push("scribble");
    via.x += 1; record();
    assert.ok(names().includes("Hand made") && !names().includes("scribble"));
  }
  WaffleRooms = {...WaffleRooms, list: rooms};
  assert.ok(told.items > 60 && told.parts > 40 && told.outside > 20 && told.refill > 2 && told.moved > 20 && told.sameList > 100, JSON.stringify(told));
  console.log("  steps by kind: " + JSON.stringify(told));
});

test("a board without an associative dimension is not read to sync them; one with them syncs as before", () => {
  for (const m of ["lazy", "pcb-text-rich", "pcb-text", "board-shape-editing", "polygon-pour", "keymap", "router", "autorouter", "pcb-edit", "zip", "kicad-export", "fab-outputs", "pcb-draw"]) require(appFile(m + ".js"));
  const D = WafflePCBDraw, T = setup(51), {doc, project} = T, env = {project};
  // How often syncDimensions goes through the item list.
  const reads = fn => { let n = 0; const items = doc.items; Object.defineProperty(items, "filter", {configurable: true, value(...a) { n++; return Array.prototype.filter.apply(this, a); }}); try { fn(); } finally { delete items.filter; } return n; };
  const record = () => { U.touch(project); U.sync(project); };
  assert.equal(D.syncDimensions(doc, env), 0);
  for (let k = 0; k < 60; k++) { T.step(); assert.equal(reads(() => assert.equal(D.syncDimensions(doc, env), 0)), 0, "step " + k + ": the board was not read"); }
  // A dimension between two vias: from then on it is synced, exactly as without the summary.
  const [a, b] = doc.items.filter(i => i.kind === "via");
  const dim = D.dimensionItem("linear", [[a.x, a.y], [b.x, b.y]], {offset: -3, refs: [{id: a.id}, {id: b.id}]});
  dim.id = "dim-1"; doc.items.push(dim); record();
  const plainly = () => { const copy = JSON.parse(JSON.stringify(doc)); return [D.syncDimensions(copy), JSON.stringify(copy.items)]; };
  for (let k = 0; k < 6; k++) {
    a.x += 1.5; b.y -= .5; record();
    const want = plainly();
    let got;
    assert.equal(reads(() => { got = D.syncDimensions(doc, env); }), 1, "the board is read while it has a dimension");
    assert.deepEqual([got, JSON.stringify(doc.items)], want, "move " + k);
    record();
  }
  doc.items.splice(doc.items.indexOf(dim), 1); record();
  assert.equal(reads(() => assert.equal(D.syncDimensions(doc, env), 0)), 0, "and not once it is gone");
});

test("a board's stored rules are compiled once between two edits", () => {
  const R = WaffleRules, T = setup(61), {doc, project} = T, o = {defs, project};
  const record = () => { U.touch(project); U.sync(project); }, via = doc.items.find(i => i.kind === "via");
  const first = R.compiled(doc, o);
  assert.equal(R.compiled(doc, o), first, "the same compile until the journal moves");
  assert.equal(R.query(doc, "clearance", {net: "N1"}, o)?.id, WaffleRules.query(doc, "clearance", {net: "N1"}, {...o, compiled: R.compiled(doc, {...o, rules: R.stored(doc, project)})})?.id, "and it answers as a fresh one does");
  via.x += 1; record();
  const second = R.compiled(doc, o);
  assert.notEqual(second, first, "an edit of the board: compiled again");
  assert.equal(R.compiled(doc, o), second);
  doc.rules = {...doc.rules, list: doc.rules.list.slice()}; record();
  assert.notEqual(R.compiled(doc, o), second, "a change of the rules: compiled again");
  // Not kept: a rule set the caller passes, an edit the journal has not recorded, a drag in progress.
  assert.notEqual(R.compiled(doc, {...o, rules: doc.rules}), R.compiled(doc, {...o, rules: doc.rules}));
  via.x += 1; U.touch(project);
  assert.notEqual(R.compiled(doc, o), R.compiled(doc, o), "unrecorded");
  U.sync(project);
  const settled = R.compiled(doc, o);
  globalThis.WaffleNavHost = {drag: () => ({kind: "move"})};
  try { assert.notEqual(R.compiled(doc, o), settled, "while a drag moves objects"); } finally { delete globalThis.WaffleNavHost; }
  assert.equal(R.compiled(doc, o), settled);
});

test("a collapsed overview is kept for as long as what it shows of the board stands", () => {
  const T = setup(71), {doc, project} = T, record = () => { U.touch(project); U.sync(project); };
  const via = doc.items.find(i => i.kind === "via"), part = doc.items.find(i => i.kind === "part");
  // What the editor passes: the counts and class names the overview shows (editor.js overviewFacts).
  const facts = () => { const c = U.documentItems(doc, project).counts; return [c.get("part") || 0, c.get("track") || 0, CC.names(doc, project).join("\n")]; };
  let stamp = U.trackOverview(doc, project, null, facts(), true);
  assert.equal(stamp.keep, false, "nothing to keep at first");
  const next = (reuse = true) => stamp = U.trackOverview(doc, project, stamp, facts(), reuse);
  assert.equal(next().keep, true, "no edit");
  via.x += 1; record(); assert.equal(next().keep, true, "a via moved");
  part.x += 1; part.angle = 90; record(); assert.equal(next().keep, true, "a part moved and turned");
  doc.items.push({id: "ov-via", kind: "via", x: 1, y: 1, net: "", layer: "Multi", diameter: .6, drill: .3}); record(); assert.equal(next().keep, true, "a via added");
  doc.items = doc.items.filter(i => i.id !== "ov-via"); record(); assert.equal(next().keep, true, "and removed, the list replaced");
  doc.items.push({id: "ov-track", kind: "track", points: [[0, 0], [1, 1]], width: .2, layer: "Top", net: ""}); record(); assert.equal(next().keep, false, "a track added: the count shown moves");
  assert.equal(next().keep, true);
  part.parameters = {...part.parameters, "Component Class": "Overview only"}; record(); assert.equal(next().keep, false, "a class name appears");
  assert.equal(next().keep, true);
  doc.outline = [[0, 0], [61, 0], [61, 41], [0, 41]]; record(); assert.equal(next().keep, false, "the outline");
  assert.equal(next().keep, true);
  assert.equal(next(false).keep, false, "a caller that does not ask to keep it");
});

console.log(passed + " tests passed");
