"use strict";
// One extraction of a board's copper for the design rule worker's consumers (WaffleRules.kit.featureTable): the
// certificate store and the pour clearance session read the same features, made once per item and kept while
// the item is the same object, as a board mirror's rows are (an edit replaces the row). Each consumer's findings
// with the shared, frozen features equal its findings with its own extraction, after the build and after each
// edit (moves, a net change, a delete and a re-add, a part rotation), and both consumers read one entry per item.
// The board's copper layers, which give a stacked via or pad its lands, are the engine's one list: on a board that
// stores no layer stack the worker's findings equal a whole check's when a layer is used by another object only.
// Run: node tests/checks/drc-feature-table.cjs
const assert = require("node:assert/strict");
const {resolve} = require("node:path");
const root = resolve(__dirname, "../..");
const {appFile} = require(resolve(root, "tests/support/app-source-paths.cjs"));
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "nav-common", "spatial", "connectivity", "rules", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours",
  "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "pcb-draw", "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "net-ties", "drc-certs", "drc-pours"])
  require(appFile(m + ".js"));
require(resolve(root, "tests/pcb/dense-board.js"));
const P = WafflePolygonPour, R = WaffleRules, C = WaffleDRCCerts, DP = WaffleDRCPours;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const p = Waffle.project("Feature table"), doc = p.documents.find(d => d.kind === "pcb");
const defs = new Map(p.library.map(d => [d.id, d]));
doc.outline = rect(0, 0, 40, 30);
const NETS = ["GND", "SIG", "A", "B", "C"];
const {d: bench, defs: benchDefs} = makeWaffleBenchmarkBoard(14);
for (const [id, def] of benchDefs) if (!defs.has(id)) {defs.set(id, def); p.library.push(def);}
let k = 0;
for (const i of bench.items) {
  if (i.kind === "part") i.pinNets = {"1": NETS[k % 5], "2": NETS[(k + 1) % 5]}; else i.net = NETS[k % 5];
  if (i.x != null) i.x += 2;
  if (i.y != null) i.y += 2;
  if (i.points) i.points = i.points.map(q => [q[0] + 2, q[1] + 2]);
  k++; doc.items.push(i);
}
doc.items.push({id: "txt", kind: "label", layer: "Top", text: "COPPER", x: 30, y: 26, size: 1.2, net: ""});
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "top", net: "GND", layer: "Top", clearance: .2}));
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "bottom", net: "GND", layer: "Bottom", clearance: .2}));
// Poured with a 0.2 mm clearance, checked against 0.45 mm: the pours have findings of their own.
R.store(doc, p, R.create());
P.apply(doc, defs, {project: p, reuse: false});
const book = R.migrate(R.create());
book.list.find(r => r.type === "clearance").gap = .45;

// The table, with every feature it gives frozen (a consumer that wrote to one would throw), and each entry
// it gave, by item id and consumer.
const table = R.kit.featureTable(), given = {certs: new Map(), pours: new Map()};
const freeze = f => { for (const v of Object.values(f)) if (Array.isArray(v) && v !== f.item) Object.freeze(v); return Object.freeze(f); };
const frozen = new WeakSet();
const shared = who => ({
  key: table.key, prune: table.prune, size: table.size,
  of(d, ds, item, project) {
    const e = table.of(d, ds, item, project);
    if (!frozen.has(e)) { frozen.add(e); e.copper.forEach(freeze); e.holes.forEach(freeze); }
    given[who].set(item.id, e);
    return e;
  }
});
table.key("board");
const key = v => JSON.stringify(Object.keys(v).sort().map(n => [n, v[n]]));
const sorted = list => list.map(key).sort().join("\n");
const own = C.create(doc, defs, book, {project: p}), mine = C.create(doc, defs, book, {project: p, features: shared("certs")});
const session = DP.session();
let seq = 0;
const pours = changes => {
  const it = session.steps(doc, defs, book, {project: p, key: "board", seq: ++seq, changes, features: shared("pours")});
  let step = it.next(); while (!step.done) step = it.next();
  return step.value;
};
const compare = what => {
  assert.equal(sorted(mine.violations()), sorted(own.violations()), what + ": the store's findings with the shared features");
  assert.equal(sorted(lastPours.violations), sorted(DP.verify(doc, defs, book, {project: p}).violations), what + ": the pour session's findings with the shared features");
};
let lastPours = pours(null);
lastPours = pours({ids: new Set(), items: new Map()});
compare("build");
assert.ok(own.violations().length > 0 && lastPours.violations.length > 0, "the board has findings of both: " + own.violations().length + ", " + lastPours.violations.length);
for (const [id, e] of given.pours) if (given.certs.has(id)) assert.equal(e, given.certs.get(id), "one entry per item for both consumers: " + id);
assert.ok(given.pours.size > 0 && given.certs.size > 0);
// Edits as a board mirror makes them: a new row for each edited item.
let seed = 5;
const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345 >>> 0) % 2147483648) / 2147483648;
const edit = (id, fn) => {
  const at = doc.items.findIndex(i => i.id === id), row = at >= 0 ? structuredClone(doc.items[at]) : null;
  if (row) { fn(row); doc.items[at] = row; }
  const changes = {ids: new Set([id]), items: new Map(row ? [[id, row]] : [])};
  own.update(changes.ids, changes.items); mine.update(changes.ids, changes.items);
  lastPours = pours(changes);
};
const movable = () => doc.items.filter(i => ["track", "via", "part"].includes(i.kind));
for (let n = 0; n < 30; n++) {
  const it = movable()[Math.floor(rnd() * movable().length)], dx = (rnd() - .5) * .6, dy = (rnd() - .5) * .6;
  if (n % 7 === 3 && it.kind === "track") edit(it.id, row => {row.net = NETS[(NETS.indexOf(row.net) + 1) % 5];});
  else if (n % 7 === 5 && it.kind === "part") edit(it.id, row => {row.angle = ((row.angle || 0) + 90) % 360;});
  else edit(it.id, row => {if (row.points) row.points = row.points.map(q => [q[0] + dx, q[1] + dy]); else {row.x += dx; row.y += dy;}});
  compare("edit " + (n + 1));
}
const gone = movable()[3], at = doc.items.indexOf(gone);
doc.items.splice(at, 1);
own.update(new Set([gone.id]), new Map()); mine.update(new Set([gone.id]), new Map());
lastPours = pours({ids: new Set([gone.id]), items: new Map()});
compare("delete");
const back = structuredClone(gone);
doc.items.push(back);
own.update(new Set([gone.id]), new Map([[gone.id, back]])); mine.update(new Set([gone.id]), new Map([[gone.id, back]]));
lastPours = pours({ids: new Set([gone.id]), items: new Map([[gone.id, back]])});
compare("re-add");
console.log("ok - the certificate store and the pour clearance session share one extraction: " + own.violations().length + " clearance and " +
  lastPours.violations.length + " pour findings equal their own extractions' over 32 edits, " + table.size() + " items");

// In the worker the table is empty while nothing holds features (after a board's first check: the pour checker's
// first run keeps no index and the certificate store is not built), and has every item's from the next one on.
(async () => {
  for (const m of ["checks", "drc", "drc-online", "drc-fixes"]) require(appFile(m + ".js"));
  let held;
  globalThis.WaffleRules = {...R, kit: {...R.kit, featureTable: () => held = R.kit.featureTable()}};
  require(appFile("drc-worker.js"));
  const reader = WaffleDRCOnline.snapshots(), ran = [];
  const run = async (operation, extra) => {
    reader.record(doc, null, null, "");
    const version = reader.documentVersions(doc);
    const r = await WaffleDRCWorker.check(p, doc, defs, {operation, checkPours: true, preferences: {}, version, outer: "", ...extra}, {reader});
    ran.push(held.size());
    return r;
  };
  const first = await run("online");
  assert.ok(first.violations.length && first.pours, "a whole check with the pours");
  back.x += .1; if (back.points) back.points = back.points.map(q => [q[0] + .1, q[1]]);
  await run("online");
  await run("certificates");
  await run("online");
  assert.equal(ran[0], 0, "no features kept after the first check");
  assert.ok(ran.slice(1).every(n => n === doc.items.length), "every item's kept from the second on: " + ran);
  console.log("ok - the worker keeps the features only while the pour checker's index or the certificate store holds them");

  // A board that stores no layer stack (as an Eagle import): its copper layers are those its objects and pours use,
  // and a stacked via or pad has a land on each, one that only another object uses included. The worker's findings
  // with the store and the pour checker's index held equal a whole check's after an object comes close on such a
  // layer, and after a layer is first used, by a track or by a pour.
  const LANDS = {
    "shaped via": {kind: "via", diameter: .6, shape: "square"},
    "full-stack via": {kind: "via", diameter: .6, stackMode: "full", padStack: Object.fromEntries(["Top", "Inner 1", "Inner 2", "Bottom"].map(l => [l, {diameter: .6}]))},
    "backdrilled via": {kind: "via", diameter: .6, backdrill: [{side: "bottom", toLayer: "Inner 3"}]},
    "stacked pad": {kind: "pad", number: "1", w: .6, h: .6, shape: "round", plated: true, stackMode: "full", padStack: {Top: {w: .6, h: .6}, "Inner 1": {w: .6, h: .6}, Bottom: {w: .6, h: .6}}}
  };
  for (const [name, land] of Object.entries(LANDS)) {
    const project = Waffle.project("No stack"), board = project.documents.find(d => d.kind === "pcb"), none = new Map();
    const track = (id, layer, net, points) => ({id, kind: "track", layer, net, width: .2, points});
    board.outline = rect(0, 0, 30, 20);
    board.items.push({id: "v", layer: "Multi", net: "A", x: 10, y: 10, drill: .3, ...land}, {id: "g", kind: "via", layer: "Multi", net: "GND", x: 4, y: 16, diameter: .6, drill: .3},
      track("x", "Top", "D", [[2, 2], [4, 2]]), track("t", "Inner 1", "B", [[11, 5], [11, 15]]), track("far", "Inner 2", "C", [[20, 5], [20, 15]]),
      P.make(rect(1, 1, 29, 19), {id: "ptop", net: "GND", layer: "Top", clearance: .3}));
    const set = R.create(); set.list.find(r => r.type === "clearance").gap = .3; R.store(board, project, set);
    assert.equal(board.stackup, undefined);
    P.apply(board, none, {project, reuse: false});
    const journal = WaffleDRCOnline.snapshots();
    const ask = operation => {
      journal.record(board, null, null, "");
      return WaffleDRCWorker.check(project, board, none, {operation, checkPours: true, preferences: {}, version: journal.documentVersions(board), outer: ""}, {reader: journal});
    };
    const put = (id, change) => { const at = board.items.findIndex(i => i.id === id); board.items[at] = {...board.items[at], ...change}; };
    const names = list => list.map(v => [v.id, v.otherId, v.what, v.actual?.toFixed(3)].join(" ")).sort();
    const step = async (what, expected) => {
      const r = await ask("online"), have = names(r.violations.filter(v => v.type === "clearance")), pours = names(r.pours);
      assert.deepEqual(have, names(R.drc(board, none, R.stored(board, project), {project, types: ["clearance"]}).violations), name + ", " + what + ": clearance");
      assert.deepEqual(pours, names(DP.verify(board, none, null, {project}).violations), name + ", " + what + ": pour clearance");
      if (expected) assert.ok([...have, ...pours].some(v => v.startsWith(expected)), name + ", " + what + ": " + expected + " in " + JSON.stringify([have, pours]));
      await ask("certificates");
    };
    await step("opened");
    put("x", {width: .21}); await step("an edit, with the store and the index built");
    put("t", {points: [[10.44, 5], [10.44, 15]]}); await step("a track closer on Inner 1", "v t");
    board.items.push(track("new", "Inner 3", "E", [[9.5, 5], [9.5, 15]])); await step("the first track on Inner 3", "v new");
    board.items = board.items.filter(i => i.layer !== "Inner 1" && i.layer !== "Inner 2" && i.layer !== "Inner 3"); await step("no inner copper");
    board.items.push(P.make(rect(1, 1, 29, 19), {id: "pin", net: "GND", layer: "Inner 1", clearance: .2}));
    P.apply(board, none, {project, reuse: false}); await step("the first pour on Inner 1", "pin v");
    put("x", {width: .23}); await step("an edit after it", "pin v");
  }
  console.log("ok - without a stored layer stack, stacked vias and pads keep their lands on layers only other objects use, and on one first used after the store is built");
})().catch(error => {console.error(error); process.exitCode = 1;});
