"use strict";
// The design rule worker's copper features (WaffleRules.kit.featureTable): the certificate store and the pour
// clearance session ask for an item's features when they read them and hold none between checks (but the store's of
// items with copper text), only the item's row, as a board mirror's rows are (an edit replaces the row). A pass over a large board goes through its
// features while the table holds the last ones read, and reads few items again. Each consumer's findings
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
  "polygon-pour", "stroke-font", "vectorize", "note-fields", "pcb-text-rich", "pcb-text", "pcb-draw", "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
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
// (an unplated hole of the pour's own net is checked against it)
doc.items.push({id: "npth", kind: "pad", layer: "Multi", net: "GND", number: "1", x: 34, y: 20, w: 1, h: 1, shape: "round", drill: 1, plated: false});
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "bottom", net: "GND", layer: "Bottom", clearance: .2}));
// Poured with a 0.2 mm clearance, checked against 0.45 mm: the pours have findings of their own.
R.store(doc, p, R.create());
P.apply(doc, defs, {project: p, reuse: false});
const book = R.migrate(R.create());
book.list.find(r => r.type === "clearance").gap = .45;

// The table, with every feature it gives frozen (a consumer that wrote to one would throw), and each entry
// it gave, by item id and consumer.
const refs = [];
const table = R.kit.featureTable(), given = {certs: new Map(), pours: new Map()};
const freeze = f => { for (const v of Object.values(f)) if (Array.isArray(v) && v !== f.item) Object.freeze(v); return Object.freeze(f); };
const frozen = new WeakSet();
const shared = who => ({
  size: table.size,
  of(d, ds, item, project) {
    const e = table.of(d, ds, item, project);
    if (!frozen.has(e)) { frozen.add(e); for (const f of [...e.copper, ...e.holes]) refs.push(new WeakRef(f)); e.copper.forEach(freeze); e.holes.forEach(freeze); }
    given[who].set(item.id, e);
    return e;
  }
});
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
// A rule edit after them: the edited objects' pairs are asked again too, and a pair of objects added since the build.
{
  const added = ["A", "B"].map((net, n) => ({id: "added" + net, kind: "track", layer: "Top", net, width: .2, points: [[35, 27 + n * .6], [37, 27 + n * .6]]}));
  doc.items.push(...added);
  for (const store of [own, mine]) store.update(new Set(added.map(i => i.id)), new Map(added.map(i => [i.id, i])));
  const next = structuredClone(book), rule = next.list.find(r => r.type === "clearance");
  rule.gap = .55; next.list.unshift({...structuredClone(rule), id: "ofA", name: "A", scope: WaffleDesignQueryRecord.selector("net", "A"), gap: .3}); next.list.forEach((r, n) => { r.priority = n + 1; });
  assert.ok(!mine.setRules(next).rebuild);
  assert.equal(sorted(mine.violations()), sorted(C.create(doc, defs, next, {project: p}).violations()), "a rule edit after the edits");
  assert.ok(!mine.setRules(book).rebuild);
  doc.items.splice(-2);
  for (const store of [own, mine]) store.update(new Set(added.map(i => i.id)), new Map());
  compare("the rule put back");
}
console.log("ok - the certificate store and the pour clearance session share one extraction: " + own.violations().length + " clearance and " +
  lastPours.violations.length + " pour findings equal their own extractions' over 32 edits, " + table.size() + " items");

// The table holds the last items read, never the whole of a large board: an item read again within that many is the
// same entry, one read before them is made again and equal, and a new row of an item is another entry.
{
  const big = Waffle.sheet("pcb", "Large"), none = new Map(), large = R.kit.featureTable();
  // Tracks of ten nets in a dense field, their board order far from their places.
  const N = 30000, W = 200, places = Array.from({length: N}, (_, n) => n);
  for (let n = N - 1, r = 1; n > 0; n--) { r = (Math.imul(r, 1103515245) + 12345 >>> 0) % 2147483648; const m = Math.floor(r / 2147483648 * (n + 1)); [places[n], places[m]] = [places[m], places[n]]; }
  for (let n = 0; n < N; n++) {
    const at = places[n], x = at % W, y = Math.floor(at / W) * .6;
    big.items.push({id: "t" + n, kind: "track", layer: "Top", net: "N" + at % 10, width: .2, points: [[x, y], [x + .85, y]]});
  }
  const first = large.of(big, none, big.items[0]);
  assert.equal(large.of(big, none, big.items[0]), first, "an item read again");
  assert.notEqual(large.of(big, none, {...big.items[0]}), first, "an edited item's new row");
  large.layers({layers: [0, 127]});
  const layered = large.of(big, none, big.items[0]);
  assert.notEqual(layered, first, "another list of copper layers");
  large.layers({layers: [0, 127]});
  assert.equal(large.of(big, none, big.items[0]), layered, "the same list again");
  let most = 0;
  for (const item of big.items) { large.of(big, none, item); most = Math.max(most, large.size()); }
  assert.ok(most <= 8192, "the most items held in a pass over " + N + ": " + most);
  assert.notEqual(large.of(big, none, big.items[0]), first, "an item read before them is made again");
  assert.deepEqual(large.of(big, none, big.items[0]).copper, first.copper);
  // The store's build makes each feature once, though the board's order is far from its places: it holds them until
  // it is built.
  let asked = 0, scans = 0;
  const made = new Set(), counted = {...large, of(...a) {
    const e = large.of(...a); asked++;
    if (!made.has(e)) { made.add(e); if (e.copper.length) e.copper.some = function (fn) { scans++; return Array.prototype.some.call(this, fn); }; }
    return e;
  }};
  const rules = R.migrate(R.create());
  large.release();
  const store = C.create(big, none, rules, {features: counted});
  assert.ok(store.pairs() > N / 2 && made.size === N, "entries made while the certificates of " + N + " items are built: " + made.size);
  large.release(); assert.equal(large.size(), 0);
  // ... and gives the whole board's results, each of which reads two, before it lets them go.
  asked = 0;
  assert.ok(store.violations().length > N / 2); assert.equal(asked, 0, "features asked for by the results of a store just built");
  // A rule edit reads both features of every pair, place by place: each item's are made about once.
  made.clear(); large.release();
  const wider = structuredClone(rules); wider.list.find(r => r.type === "clearance").gap += .01;
  const asks = store.setRules(wider);
  assert.equal(asks.arithmetic + asks.narrow, store.pairs(), "each pair is asked once");
  assert.ok(asked >= 2 * store.pairs() && made.size < 1.2 * N, "entries made by a rule edit with the certificates of " + N + " items: " + made.size);
  // The pour session's first run keeps nothing and reads its own features; the run that builds the index asks for each
  // item's once and holds them while it runs. A run after a Repour All, which moves every pour's edge, asks once for
  // each object near it and holds those while it runs.
  for (const [k, item] of big.items.entries()) if (k % 2) item.layer = "Bottom";
  big.outline = rect(-1, -1, W + 1, N / W * .6 + 1);
  for (let k = 0; k < 100; k++) big.items.push({id: "v" + k, kind: "via", layer: "Multi", net: "V", x: k + .92, y: 5.3, diameter: .3, drill: .2});
  const pour = clearance => {
    big.items = big.items.filter(i => i.kind !== "polygon");
    for (const [id, layer, x] of [["left", "Top", 0], ["right", "Top", 100], ["all", "Bottom", 0]])
      big.items.push(P.make(rect(x - .5, -.5, layer === "Top" ? x + 100 : W, 20), {id, net: "N0", layer, clearance}));
    P.apply(big, none, {reuse: false});
  };
  pour(.25);
  const wide = big.pcbDrawing.pours;
  pour(.2);
  const tight = big.pcbDrawing.pours, session = DP.session();
  const run = seq => {
    asked = scans = 0; made.clear(); large.release();
    const it = session.steps(big, none, rules, {key: "board", seq, changes: {ids: new Set(), items: new Map()}, features: counted});
    let s = it.next(); while (!s.done) s = it.next();
    assert.equal(sorted(s.value.violations), sorted(DP.verify(big, none, rules).violations), "run " + seq);
    return s.value;
  };
  big.pcbDrawing.pours = wide;
  assert.equal(run(1).mode, "full"); assert.equal(asked, 0);
  assert.equal(run(2).mode, "full"); assert.equal(asked, big.items.length, "features asked for by the run that builds the index");
  big.pcbDrawing.pours = tight;
  const after = run(3);
  assert.equal(after.mode, "incremental");
  assert.ok(after.objects > 6000 && tight.length > 2);
  assert.equal(asked, after.objects, "features asked for after a Repour All");
  // (Copper that changed on one layer asks for no track of the other.)
  big.pcbDrawing.pours = [...tight.filter(r => r.layer === "Top"), ...wide.filter(r => r.layer === "Bottom")];
  const bottom = run(4);
  assert.equal(bottom.mode, "incremental");
  assert.ok(asked > 0 && asked < after.objects * .7, "features asked for after a refill of one layer: " + asked + " of " + after.objects);
  assert.ok(scans <= made.size, "an entry's copper is put in order once: " + scans + " of " + made.size);
}
// Two items of one id (an import's): the session's keys would collide, and its run is the plain check.
{
  const twin = Waffle.sheet("pcb", "Repeated id"), none = new Map(), rules = R.migrate(R.create()), it = DP.session();
  const track = (id, x) => ({id, kind: "track", layer: "Top", net: "A", width: .2, points: [[x, 5], [x, 10]]});
  rules.list.find(r => r.type === "clearance").gap = .45;
  twin.outline = rect(0, 0, 30, 20);
  twin.items.push({id: "v", kind: "via", layer: "Multi", net: "GND", x: 10, y: 3, diameter: .6, drill: .3}, track("same", 5), track("other", 15), track("same", 25), P.make(rect(1, 1, 29, 19), {id: "pour", net: "GND", layer: "Top", clearance: .2}));
  P.apply(twin, none, {reuse: false});
  // The id repeats at the first run, at the one after it, and only from the run that would build the index.
  for (const [seq, ids] of [[1, "same"], [2, "same"], [3, "third"], [4, "same"]]) {
    twin.items[3] = track(ids, 25);
    const run = it.steps(twin, none, rules, {key: "board", seq, changes: {ids: new Set(), items: new Map()}, features: R.kit.featureTable()});
    let s = run.next(); while (!s.done) s = run.next();
    assert.equal(sorted(s.value.violations), sorted(DP.verify(twin, none, rules).violations), "pour findings of a board with a repeated id, run " + seq);
    assert.equal(s.value.violations.filter(v => v.otherId === "same" || v.otherId === ids).length, 2, "one of each item");
  }
}
console.log("ok - a pass over a large board makes its features as it reads them and holds the last 8,192 items' at most");

// Between checks only the store holds features, those of the item with copper text as it is now: once the table lets
// go, every other one the store and the pour session were given is collected.
require("node:v8").setFlagsFromString("--expose-gc");
const collect = require("node:vm").runInNewContext("gc");
require("../support/async-suite.cjs")(async () => {
  given.certs.clear(); given.pours.clear(); table.release();
  await new Promise(done => setImmediate(done));
  collect();
  assert.ok(refs.length > doc.items.length && mine.pairs() > 0 && session.size().items > 0, "the store and the session stay");
  assert.deepEqual(refs.map(r => r.deref()).filter(Boolean).map(f => f.id), R.kit.extract(doc, defs, {project: p}).copper.filter(f => f.id === "txt").map(f => f.id), "features held between checks, of " + refs.length + " given");
  console.log("ok - the certificate store and the pour clearance session hold no feature between checks but the copper text's");
  for (const m of ["drc-findings", "checks", "drc", "drc-online", "drc-fixes"]) require(appFile(m + ".js"));
  const Fixes = WaffleDRCFixes;
  let held, pourSession, extras;
  globalThis.WaffleDRCPours = {...DP, session: () => pourSession = DP.session()};
  globalThis.WaffleDRCFixes = {...WaffleDRCFixes, extras: () => extras = Fixes.extras()};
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
  assert.deepEqual(ran, [0, 0, 0, 0], "the items whose features are held after each request");
  console.log("ok - the worker lets the features go at the end of each request");
  assert.ok(pourSession.size().findings > 0); assert.equal(pourSession.size().items, 0, "the worker's pour session holds objects");
  assert.ok(extras.state().members.size > 0); assert.equal(extras.state().own, null, "the worker's extras hold objects of their own");
  console.log("ok - the worker's pour session and extras ask the online engine where the objects are");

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
  // The same boards, a pour refilled right after the list of layers changes (or in the same edit): the last object of an
  // inner layer leaves, or the first one comes. The refilled copper is too close to the via or pad.
  for (const [name, land] of Object.entries(LANDS)) for (const removed of [true, false]) for (const at of ["after it", "with it"]) {
    const project = Waffle.project("Layers change"), board = project.documents.find(d => d.kind === "pcb"), none = new Map(), what = name + ", an inner layer " + (removed ? "left" : "first used") + ", a refill " + at;
    const track = (id, layer, x) => ({id, kind: "track", layer, net: id, width: .2, points: [[x, 5], [x, 15]]}), inner = track("t", "Inner 1", 20);
    board.outline = rect(0, 0, 30, 20);
    board.items.push({id: "v", layer: "Multi", net: "A", x: 10, y: 10, drill: .3, ...land}, {id: "g", kind: "via", layer: "Multi", net: "GND", x: 4, y: 16, diameter: .6, drill: .3}, track("x", "Top", 25),
      ...["Top", "Bottom"].map(layer => P.make(rect(1, 1, 29, 19), {id: "p" + layer, net: "GND", layer, clearance: .4})), ...(removed ? [inner] : []));
    const set = R.create(); set.list.find(r => r.type === "clearance").gap = .3; R.store(board, project, set);
    const poured = clearance => {
      const items = board.items; board.items = items.map(i => i.kind === "polygon" ? {...i, clearance} : i);
      P.apply(board, none, {project, reuse: false}); board.items = items;
      return board.pcbDrawing.pours;
    };
    const tight = poured(.2), wide = poured(.4), journal = WaffleDRCOnline.snapshots();
    const ask = async operation => {
      journal.record(board, null, null, "");
      const r = await WaffleDRCWorker.check(project, board, none, {operation, checkPours: true, preferences: {}, version: journal.documentVersions(board), outer: ""}, {reader: journal});
      if (operation === "online") assert.deepEqual(r.pours.map(key).sort(), DP.verify(board, none, null, {project}).violations.map(key).sort(), what);
      return r;
    };
    const widen = width => { const k = board.items.findIndex(i => i.id === "x"); board.items[k] = {...board.items[k], width}; };
    assert.equal(board.pcbDrawing.pours, wide);
    await ask("online"); widen(.21); await ask("online"); widen(.22); await ask("online");
    board.items = removed ? board.items.filter(i => i !== inner) : [...board.items, inner];
    if (at === "after it") await ask("online");
    board.pcbDrawing = {...board.pcbDrawing, pours: tight};
    assert.ok((await ask("online")).pours.some(v => v.id === "pTop" && v.otherId === "v"), what + ": the via's or pad's finding");
  }
  console.log("ok - a pour refilled as a copper layer is first used or no longer used is checked against every land a stacked via or pad then has");

  // Copper text that shows a part's value, and a rule that reads the net of its neighbour: the part is edited, and the
  // text's own row is not. The new ink has fewer strokes, more, or as many.
  for (const [from, to] of [["8888", "11"], ["11", "8888"], ["b", "d"]]) {
    const project = Waffle.project("Shown field"), board = project.documents.find(d => d.kind === "pcb"), part = WaffleParts.catalogue.find(d => d.id === "std-r"), lib = new Map([[part.id, part]]);
    board.outline = rect(0, 0, 40, 30); project.library = [part];
    board.items.push({id: "u", kind: "part", def: part.id, ref: "R1", value: from, x: 9, y: 10.5, angle: 0, layer: "Top", pinNets: {"1": "A", "2": "B"}},
      {id: "l", kind: "label", layer: "Top", text: "{R1.Value}", x: 10, y: 10, size: 2, net: ""});
    for (let k = 0; k < 20; k++) board.items.push({id: "t" + k, kind: "track", layer: "Top", net: "N" + k, width: .1, points: [[6 + k * .6, 8], [6 + k * .6, 8.2 + k % 5 * .6]]});
    const set = R.create(), rule = set.list.find(r => r.type === "clearance");
    rule.gap = .3; set.list.unshift({...structuredClone(rule), id: "ofA", name: "A", scope: WaffleDesignQueryRecord.selector("net", "A"), gap: .35}); set.list.forEach((r, k) => { r.priority = k + 1; });
    R.store(board, project, set);
    const journal = WaffleDRCOnline.snapshots();
    const ask = operation => {
      journal.record(board, null, null, "");
      return WaffleDRCWorker.check(project, board, lib, {operation, checkPours: true, preferences: {}, version: journal.documentVersions(board), outer: ""}, {reader: journal});
    };
    const names = list => list.filter(v => v.type === "clearance").map(v => [v.id, v.otherId, v.ruleId, v.actual.toFixed(6)].join(" ")).sort();
    const whole = () => names(R.drc(board, lib, R.stored(board, project), {project, types: ["clearance"]}).violations);
    await ask("online"); await ask("certificates");
    const before = whole();
    board.items[0] = {...board.items[0], value: to};
    assert.notDeepEqual(whole(), before);
    assert.deepEqual(names((await ask("online")).violations), whole(), "a value shown as copper text, " + from + " to " + to);
  }
  console.log("ok - copper text follows the field it shows");
  console.log("ok - without a stored layer stack, stacked vias and pads keep their lands on layers only other objects use, and on one first used after the store is built");
});
