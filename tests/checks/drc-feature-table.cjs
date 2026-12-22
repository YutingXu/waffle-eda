"use strict";
// One extraction of a board's copper for the design rule worker's consumers (WaffleRules.kit.featureTable): the
// whole-board check, the certificate store and the pour clearance session read the same features, made once per
// item and kept while the item is the same object, as a board mirror's rows are (an edit replaces the row). Each
// consumer's findings with the shared, frozen features equal its findings with its own extraction, after the
// build and after each edit (moves, a net change, a delete and a re-add, a part rotation), and they read one
// entry per item.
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
const table = R.kit.featureTable(), given = {check: new Map(), certs: new Map(), pours: new Map()};
const freeze = f => { for (const v of Object.values(f)) if (Array.isArray(v) && v !== f.item) Object.freeze(v); return Object.freeze(f); };
const frozen = new WeakSet();
const shared = who => ({
  key: table.key, prune: table.prune, size: table.size, objects: table.objects,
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
// A whole-board check, its findings in their order.
const check = features => R.drc(doc, defs, book, {project: p, limit: Infinity, features});
const compare = what => {
  const a = check(shared("check")), b = check(undefined);
  assert.equal(JSON.stringify(a.violations), JSON.stringify(b.violations), what + ": the whole-board check's findings with the shared features");
  assert.deepEqual([a.unassigned, a.excluded, a.notes, a.stats.copper, a.stats.holes, a.stats.silk], [b.unassigned, b.excluded, b.notes, b.stats.copper, b.stats.holes, b.stats.silk], what + ": its counts");
  checked = new Set(a.violations.map(v => v.type));
  assert.equal(sorted(mine.violations()), sorted(own.violations()), what + ": the store's findings with the shared features");
  assert.equal(sorted(lastPours.violations), sorted(DP.verify(doc, defs, book, {project: p}).violations), what + ": the pour session's findings with the shared features");
};
let lastPours = pours(null), checked;
lastPours = pours({ids: new Set(), items: new Map()});
compare("build");
assert.ok(own.violations().length > 0 && lastPours.violations.length > 0, "the board has findings of both: " + own.violations().length + ", " + lastPours.violations.length);
assert.ok(checked.size > 3, "the whole-board check has findings of several types: " + [...checked].join(", "));
for (const [id, e] of given.pours) for (const who of ["check", "certs"]) if (given[who].has(id)) assert.equal(e, given[who].get(id), "one entry per item for every consumer: " + id);
assert.ok(given.pours.size > 0 && given.certs.size > 0 && given.check.size > 0);
// Object numbers are an item's own on the whole board: a check pairs objects by them.
const owner = new Map();
for (const [id, e] of given.check) for (const f of [...e.copper, ...e.holes]) assert.equal(owner.get(f.obj) ?? (owner.set(f.obj, id), id), id, "an object number belongs to one item");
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
console.log("ok - the whole-board check, the certificate store and the pour clearance session share one extraction: " + own.violations().length + " clearance and " +
  lastPours.violations.length + " pour findings equal their own extractions' over 32 edits, " + table.size() + " items");

// In the worker the features go after a check that leaves nothing to hold them (a board's first: the pour
// checker's first run keeps no index and the certificate store is not built), and stay from the next one on.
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
})().catch(error => {console.error(error); process.exitCode = 1;});
