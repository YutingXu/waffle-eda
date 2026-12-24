"use strict";
// What the pour clearance check costs (app/packages/drc/drc-pours.js session(), edgeTable, reachOf) once a refill has
// replaced the copper everywhere, and that its search near many objects misses nothing. The boards are generated.
// Run: node tests/checks/drc-pours-work.cjs
const assert = require("node:assert/strict"), root = require("node:path").resolve(__dirname, "../..");
require(root + "/tests/e2e/modules.cjs").load(root);
const {appFile} = require(root + "/tests/support/app-source-paths.cjs");
for (const m of ["nav-common", "spatial", "drc-pours"]) { const f = appFile(m + ".js"); delete require.cache[require.resolve(f)]; require(f); }
if (!globalThis.makeWaffleBenchmarkBoard) require(root + "/tests/pcb/dense-board.js");
const D = WaffleDRCPours, P = WafflePolygonPour, P0 = WafflePCBPours, R = WaffleRules;
const run = it => { let r = it.next(); while (!r.done) r = it.next(); return r.value; };

// A dense board of n by n vias, tracks and parts under a pour on each side.
function dense(n, polygons = 1) {
  const {d, defs} = makeWaffleBenchmarkBoard(n), p = Waffle.project("Pour work"), doc = p.documents.find(x => x.kind === "pcb"), w = n * 2.3, h = n * 1.72;
  d.items.forEach((i, k) => doc.items.push(i.kind === "part" ? {...i, pinNets: {1: "N" + k % 10, 2: "N" + (k + 1) % 10}} : {...i, net: "N" + k % 10}));
  doc.outline = d.outline; p.library = [...defs.values()];
  for (let q = 0; q < polygons; q++) for (const layer of ["Top", "Bottom"]) {
    const x0 = 1 + q * (w - 2) / polygons, x1 = (q + 1) * (w - 2) / polygons;
    doc.items.push(P.make([[x0, 1], [x1, 1], [x1, h - 1], [x0, h - 1]], {id: layer + q, net: "N0", layer, clearance: .2}));
  }
  const rules = R.migrate(R.defaults()), session = D.session();
  // Pours the board, `more` farther from everything than the polygons ask, so another amount replaces all copper.
  const pour = more => {
    const own = doc.items;
    doc.items = own.map(i => i.kind === "polygon" ? {...i, clearance: i.clearance + more} : i);
    P.apply(doc, defs, {project: p, reuse: false});
    doc.items = own;
  };
  let seq = 1;
  const check = (ids = [], on = session) => run(on.steps(doc, defs, rules, {project: p, key: "k", seq: seq++, changes: {ids: new Set(ids), items: new Map(doc.items.filter(i => ids.includes(i.id)).map(i => [i.id, i]))}}));
  const move = (n, dx) => {
    const step = Math.max(1, Math.floor(doc.items.length / n)), ids = [];
    doc.items = doc.items.map((i, k) => i.kind === "polygon" || k % step || ids.length >= n ? i : (ids.push(i.id), i.points ? {...i, points: i.points.map(q => [q[0] + dx, q[1]])} : {...i, x: i.x + dx}));
    return ids;
  };
  const edges = () => doc.pcbDrawing.pours.reduce((n, r) => n + WafflePCBPours.contours(r).reduce((m, c) => m + (c.length >> 1), 0), 0);
  return {p, doc, defs, rules, session, pour, check, move, edges, verify: () => D.verify(doc, defs, rules, {project: p})};
}

// Twelve vias in a row along a wide board, each in a void of the copper, and the first low at the copper's edge.
function inARow() {
  const row = dense(4), {doc} = row;
  doc.outline = [[0, 0], [300, 0], [300, 20], [0, 20]];
  doc.items = [P.make([[1, 1], [299, 1], [299, 19], [1, 19]], {id: "wide", net: "N0", layer: "Top", clearance: .2, removeDeadCopper: false}),
    ...Array.from({length: 12}, (_, k) => ({id: "row" + k, kind: "via", layer: "Multi", net: "N1", x: 12 + 25 * k, y: k ? 14 : 1.9, diameter: .6, drill: .3}))];
  row.pour(0);
  return row;
}

{
  // After a refill of all copper every object is checked again. To find the edges near them costs a few looks for
  // each edge, not one for each edge and object.
  const cost = (n, polygons) => {
    const b = dense(n, polygons);
    b.pour(.1); b.check(); b.check();
    const ids = b.move(1, .05); b.pour(0);
    const r = b.check(ids);
    assert.equal(r.mode, "incremental");
    assert.ok(r.objects > n * n, "the check asks every object again: " + r.objects);
    assert.deepEqual(r.violations, b.verify().violations);
    return {looks: b.session.looks(), edges: b.edges(), objects: r.objects};
  };
  for (const [n, polygons] of [[24, 1], [24, 12]]) {
    const c = cost(n, polygons);
    assert.ok(c.looks > 0 && c.looks < 3 * (c.edges + c.objects), c.looks + " looks for " + c.edges + " edges and " + c.objects + " objects");
  }
  console.log("ok - the check after a refill of all copper looks at each edge and object a few times");
}
{
  // Edits among many objects at once, and copper that stays while objects come too near it: the session finds what a
  // check of the whole board finds, near few objects and near many.
  const b = dense(16), found = [];
  b.pour(0); b.check(); b.check();
  for (const [n, dx] of [[1, .3], [5, .3], [12, -.35], [150, .25], [40, .3]]) {
    const r = b.check(b.move(n, dx)), whole = b.verify();
    assert.equal(r.mode, "incremental");
    assert.deepEqual(r.violations, whole.violations, n + " objects moved");
    found.push(whole.violations.length);
  }
  assert.ok(found[1] > 0 && found.at(-1) > 50, "the moved objects are too near: " + found);
  // On a coarse map the row of vias is its last line. An object alone needs the edges near it, not the whole length of
  // a long one.
  const row = inARow(), wide = D.session();
  row.check([], wide); row.check([], wide);
  const cells = {n: 0}, plain = WaffleGeometry;
  globalThis.WaffleGeometry = {...plain, boxGrid: size => { const g = plain.boxGrid(size); return {...g, get held() { return g.held; }, get cells() { return g.cells; }, insert(id, x0, y0, x1, y1) { cells.n += (Math.floor(x1 / size) - Math.floor(x0 / size) + 1) * (Math.floor(y1 / size) - Math.floor(y0 / size) + 1); g.insert(id, x0, y0, x1, y1); }}; }};
  const inRow = D.session({keep: 0});
  try { row.check([], inRow); row.check([], inRow); cells.n = 0; row.check(["row0"], inRow); } finally { globalThis.WaffleGeometry = plain; }
  const moved = row.move(99, .05), all = row.check(moved, wide);
  assert.equal(moved.length, 12);
  assert.deepEqual(all.violations, row.verify().violations);
  assert.deepEqual(all.violations.map(v => v.actual.toFixed(2)), Array(12).fill("0.15"), "each is still in its void");
  assert.ok(cells.n > 0 && cells.n < 300, "an edge is stored near what is checked alone, however long it is: " + cells.n + " cells");
  // The gap found is the least of the region's edges, each measured without a grid.
  const K = R.kit, features = new Map();
  for (const f of K.extract(b.doc, b.defs, {copperOnly: true}).copper) { let l = features.get(f.id); if (!l) features.set(f.id, l = []); l.push(f); }
  let measured = 0;
  for (const v of b.verify().violations) {
    if (measured >= 60) break;
    const region = b.doc.pcbDrawing.pours.find(r => r.polygon === v.id), rings = WafflePCBPours.contours(region), idx = K.copperIndex(region.layer);
    const every = {inside: (x, y) => D.inside(x, y, rings), query(box, fn) { rings.forEach((ring, r) => { for (let i = 0; 2 * i < ring.length; i++) fn(r, i); }); }};
    const least = Math.min(...features.get(v.otherId).filter(f => f.net !== region.net && idx >= f.span[0] && idx <= f.span[1]).map(f => D.gapTo(f, rings, every, v.required).d));
    assert.ok(Math.abs(least - v.actual) < 1e-9, v.title + ": " + v.actual + ", " + least);
    measured++;
  }
  assert.ok(measured > 40);
  console.log("ok - near few objects and near many, the session finds what a check of the whole board finds");
}
{
  // The arrays a run reads the copper into are kept for the next one, if they are small, and never shared by two
  // runs under way.
  const b = dense(8), source = WaffleGeometry;
  let made = 0;
  const grids = fn => { made = 0; globalThis.WaffleGeometry = {...source, boxGrid: (...a) => { if (new Error().stack.includes("edgeTable")) made++; return source.boxGrid(...a); }}; try { fn(); } finally { globalThis.WaffleGeometry = source; } return made; };
  b.pour(0); b.check(); b.check();
  assert.equal(grids(() => b.check(b.move(3, .3))), 0, "a run uses the arrays of the one before");
  const small = D.session({keep: 1});
  b.check([], small); b.check([], small);
  assert.equal(grids(() => b.check(b.move(3, .01), small)), 1, "arrays past the bound are let go");
  // (the bands a containment test reads may be of more edges than the object is near: those of every void beside it)
  const row = inARow(), some = D.session({keep: 256});
  row.check([], some); row.check([], some); row.check(["row3"], some);
  assert.ok(grids(() => row.check(["row3"], some)) > 0, "the bands count to the bound");
  // The bands too are read into one scratch, for each region again.
  const bands = P0.edgeBands, scratches = new Set();
  let asked = 0;
  globalThis.WafflePCBPours = {...P0, edgeBands: (...a) => { asked++; scratches.add(a[3]); return bands(...a); }};
  try { b.check(b.doc.items.map(i => i.id)); } finally { globalThis.WafflePCBPours = P0; }
  assert.ok(asked > 1 && scratches.size === 1 && !scratches.has(undefined), asked + " regions in " + scratches.size + " scratches");
  {
    // Two islands, and a via put deep in each after they were poured: each is inside its own.
    const two = dense(4), {doc} = two, via = (id, x) => ({id, kind: "via", layer: "Multi", net: "N1", x, y: 10, diameter: .6, drill: .3});
    doc.outline = [[0, 0], [60, 0], [60, 20], [0, 20]];
    doc.items = [0, 30].map(x => P.make([[x + 1, 1], [x + 29, 1], [x + 29, 19], [x + 1, 19]], {id: "island" + x, net: "N0", layer: "Top", clearance: .2, removeDeadCopper: false}));
    two.pour(0); two.check(); two.check();
    doc.items = [...doc.items, via("a", 15), via("b", 45)];
    const r = two.check(["a", "b"]);
    assert.equal(r.mode, "incremental");
    assert.deepEqual(r.violations.map(v => v.id + " " + v.otherId), ["island0 a", "island30 b"]);
    assert.deepEqual(r.violations, two.verify().violations);
  }
  // One run stops half way, another runs, and the first goes on.
  const at = {project: b.p, key: "k", seq: 90, changes: null}, first = b.session.steps(b.doc, b.defs, b.rules, at);
  let r = first.next(), n = 0;
  while (!r.done && !(r.value.region && r.value.part && ++n === 2)) r = first.next();
  assert.equal(r.done, false);
  run(b.session.steps({...b.doc, items: b.doc.items.map(i => i.points ? i : {...i, x: i.x + .4})}, b.defs, b.rules, at));
  assert.deepEqual(run(first).violations, b.verify().violations, "a run others came between");
  console.log("ok - the arrays are kept between runs within a bound, and each run under way has its own");
}
require("../support/async-suite.cjs")(async () => {
  // Bytes the check allocates in its own code and the geometry it calls, collected ones too, on a board whose
  // copper was all replaced. Measured at 60 by 60 objects a list, a key and a box for each edge and object made 430 MB
  // of them; the limit is far above what is left, and far below that.
  const {Session} = require("node:inspector/promises"), inspector = new Session(), b = dense(40);
  inspector.connect();
  b.pour(.1); b.check(); b.check();
  const ids = b.move(1, .05); b.pour(0);
  await inspector.post("HeapProfiler.startSampling", {samplingInterval: 4096, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true});
  const r = b.check(ids), {profile} = await inspector.post("HeapProfiler.stopSampling");
  inspector.disconnect();
  let bytes = 0;
  (function walk(n) { if (/(drc-pours|shared\/geometry-graphics\/geometry)\.js$/.test(n.callFrame.url)) bytes += n.selfSize; n.children.forEach(walk); })(profile.head);
  const each = bytes / r.objects;
  console.log("   " + Math.round(each) + " bytes an object");
  assert.ok(each > 0 && each < 20000, "bytes allocated for each object checked: " + Math.round(each));
  console.log("ok - the check after a refill allocates little for each object");
});
