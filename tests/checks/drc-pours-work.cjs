"use strict";
// What the pour clearance check costs (app/packages/drc/drc-pours.js session(), edgeTable, pointTable, reachOf) once a refill has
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
  const edges = () => WaffleCopper.regions(doc).reduce((n, r) => n + WafflePCBPours.contours(r).reduce((m, c) => m + (c.length >> 1), 0), 0);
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
    assert.ok(c.looks > 0 && c.looks < 5 * (c.edges + c.objects), c.looks + " looks for " + c.edges + " edges and " + c.objects + " objects");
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
    const region = WaffleCopper.regions(b.doc).find(r => r.polygon === v.id), rings = WafflePCBPours.contours(region), idx = K.copperIndex(region.layer);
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
  // (the points asked count too: here a few edges, and many vias in the copper)
  const row = inARow(), some = D.session({keep: 256});
  row.check([], some); row.check([], some); row.check(["row3"], some);
  assert.equal(grids(() => row.check(["row3"], some)), 0);
  row.doc.items = row.doc.items.filter(i => i.kind === "polygon").concat(Array.from({length: 300}, (_, k) => ({id: "deep" + k, kind: "via", layer: "Multi", net: "N1", x: 20.5 + k * .8, y: 5, diameter: .6, drill: .3})));
  const deep = row.doc.items.slice(1).map(i => i.id), all = row.check(deep, some);
  assert.deepEqual(all.violations, row.verify().violations);
  assert.equal(all.violations.length, 300);
  assert.ok(grids(() => row.check(["deep3"], some)) > 0, "the points count to the bound");
  // (so do the cells of long edges, few as those are; and a session begun again holds nothing)
  row.doc.items = [row.doc.items[0], row.doc.items[1]];
  row.doc.pcbDrawing = {...row.doc.pcbDrawing, pours: [P0.regionLike(null, [[[1, 1], [299, 1], [299, 19], [1, 19]]], "Top", "N0", {polygon: "wide"})]};
  const cells = D.session({keep: 256}), roomy = D.session();
  for (const s of [cells, roomy]) { row.check([], s); row.check([], s); }
  assert.ok(grids(() => row.check(["deep0"], cells)) > 0, "the cells count to the bound");
  assert.equal(grids(() => row.check(["deep0"], roomy)), 0);
  roomy.reset();
  assert.equal(grids(() => row.check([], roomy)), 1, "begun again");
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
  // A local check of little copper does not give way at each region.
  {
    const one = b.doc.items.find(i => i.kind === "via" && i.net !== "N0" && i.x > 5 && i.y > 5), it = b.session.steps(b.doc, b.defs, b.rules, {project: b.p, key: "k", seq: 80, changes: {ids: new Set([one.id]), items: new Map([[one.id, one]])}});
    let step = it.next(), ways = 0;
    while (!step.done) { if (step.value.region && step.value.part) ways++; step = it.next(); }
    assert.equal(step.value.mode, "incremental");
    assert.ok(step.value.checked > 0);
    assert.equal(ways, 0, "times it gave way at a region");
  }
  // A run that is left, or whose copper is replaced, while it finds which points lie in a large region.
  for (const full of [true, false]) {
    const d = Waffle.sheet("pcb", "large"), rules = R.migrate(R.defaults()), session = D.session(), rect = (a, b, c, e) => [[a, b], [c, b], [c, e], [a, e]];
    const copper = w => { d.pcbDrawing = {...d.pcbDrawing, pours: [P0.regionLike(null, [rect(0, 0, w, 100), ...Array.from({length: 200}, (_, k) => rect(20 + k * .3, 2, 20.2 + k * .3, 98).reverse())], "Top", "GND", {polygon: "P"})]}; };
    d.items = [P.make(rect(0, 0, 100, 100), {id: "P", net: "GND", layer: "Top", clearance: .2}), ...Array.from({length: 1000}, (_, k) => ({id: "v" + k, kind: "via", layer: "Multi", net: "S", x: 1 + k * .08, y: 50, diameter: .02, drill: .01}))];
    let seq = 0;
    const start = () => session.steps(d, new Map(), rules, {key: full ? seq : "k", seq: seq++, changes: {ids: new Set(), items: new Map()}}), whole = () => D.verify(d, new Map(), rules).violations;
    // Half way: some points are tested and no gap is measured, by what the check calls.
    const calls = {crosses: 0, gaps: 0};
    globalThis.WaffleGeometry = {...source, crosses: (...a) => { calls.crosses++; return source.crosses(...a); }, closestEnd: (...a) => { calls.gaps++; return source.closestEnd(...a); }};
    const half = () => { calls.crosses = calls.gaps = 0; const it = start(); while (!calls.crosses) assert.ok(!it.next().done); assert.equal(calls.gaps, 0); return it; };
    try {
      copper(100); run(start()); run(start()); copper(101);
      const left = half(), was = whole();
      const again = run(start());
      assert.equal(again.mode, full ? "full" : "incremental");
      assert.deepEqual(again.violations, was, "the run after one that was left");
      copper(60);
      assert.deepEqual(run(left).violations, was, "a run reads the copper it started with");
      const next = half(), now = whole();
      assert.notDeepEqual(now, was);
      copper(50);
      const other = whole();
      assert.notDeepEqual(other, now);
      assert.deepEqual(run(next).violations, now, "copper replaced during a run is not in its result");
      assert.deepEqual(run(start()).violations, other, "and is in the next one's");
    } finally { globalThis.WaffleGeometry = source; }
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
{
  // What a check does is bounded by what is asked, not by how long the edges are that lie near it, how many of them,
  // or how much copper there is. `main`: the operations (comparisons with an edge, a ring or a point, cells stored and
  // walked, gaps measured) the check made of the same case before it read a region into arrays, at commit 3e649fc8.
  // `slice`: the most of them it then made before it gave way.
  const plain = WaffleGeometry, ops = {n: 0}, cells = (size, x0, y0, x1, y1) => (Math.floor(x1 / size) - Math.floor(x0 / size) + 1) * (Math.floor(y1 / size) - Math.floor(y0 / size) + 1);
  // (tests: the points tested against an edge, which looks() counts too but gives only at the end)
  const {crosses} = plain;
  let tests = 0;
  const counted = {...plain, crosses: (x, y, ax, ay, bx, by) => { tests++; return crosses(x, y, ax, ay, bx, by); }, closestEnd: (...a) => { ops.n++; return plain.closestEnd(...a); }, boxGrid: size => {
    const g = plain.boxGrid(size);
    if (!new Error().stack.includes("edgeTable")) return g;
    return {...g, get held() { return g.held; }, get cells() { return g.cells; }, insert(id, ...b) { ops.n += cells(size, ...b); g.insert(id, ...b); },
      walk(x0, y0, x1, y1, fn, done) { const met = new Set(); ops.n += cells(size, x0, y0, x1, y1); return g.walk(x0, y0, x1, y1, id => { ops.n += met.has(id) ? 1 : 2; met.add(id); return fn(id); }, done); }};
  }};
  const rect = (a, b, c, d) => [[a, b], [c, b], [c, d], [a, d]];
  let defs = new Map();
  const via = (id, x, y, more) => ({id, kind: "via", layer: "Multi", net: "SIG", x, y, diameter: .6, drill: .3, ...more});
  const polygon = (...b) => P.make(rect(...b), {id: "P", net: "GND", layer: "Top", clearance: .2, removeDeadCopper: false});
  const moved = (i, by = .1) => i.points ? {...i, points: i.points.map(q => [q[0] + by, q[1]])} : {...i, x: i.x + by};
  function shape(name, items, pour) {
    const doc = Waffle.sheet("pcb", name), rules = R.migrate({...R.defaults(), defaults: {...R.defaults().defaults, clearance: .2}});
    doc.items = items;
    pour(doc, rules);
    let seq = 0, session;
    const check = (what, ids, main, share = 1, slice = 0, least = 0) => {
      const at = {key: "k", seq: seq++, changes: {ids: new Set(ids), items: new Map(doc.items.filter(i => ids.includes(i.id)).map(i => [i.id, i]))}};
      globalThis.WaffleGeometry = counted;
      let r, longest = 0, ways = 0;
      try {
        session ??= D.session(); ops.n = tests = 0;
        for (let it = session.steps(doc, defs, rules, at), step = {}, was = 0; !step.done; ways++) { step = it.next(); longest = Math.max(longest, ops.n + tests - was); was = ops.n + tests; r = step.value; }
      } finally { globalThis.WaffleGeometry = plain; }
      const n = ops.n + session.looks();
      // (that count left out the one look at each region)
      const at1 = name + ", " + what + ": ", regions = WaffleCopper.regions(doc).length;
      if (main) assert.ok(n > 0 && n <= share * main + regions, at1 + n + " operations, " + main + " before");
      if (slice) assert.ok(longest > 0 && longest <= slice, at1 + longest + " operations at once, " + slice + " before");
      // (three times a region in a whole check, and otherwise by the work done alone)
      if (r.mode !== "full" || slice) assert.ok(ways <= 2 + (r.mode === "full" ? 3 * regions : 0) + r.objects / 64 + n / 65536 && ways >= least, at1 + ways + " steps");
      return r;
    };
    check("first", []);
    return {doc, rules, check, move(id, by) { doc.items = doc.items.map(i => i.id === id ? moved(i, by) : i); return [id]; }, moveAll() { doc.items = doc.items.map(i => i.kind === "polygon" ? i : moved(i)); return doc.items.filter(i => i.kind !== "polygon").map(i => i.id); }};
  }
  // A bus of n tall tracks beside a via: each void has two sides the height of the board.
  for (const [n, tall, whole, one, refill, slice] of [[64, 100, 209964, 986, 982, 112468], [200, 300, 2258275, 2761, 2745, 1318560], [2000, 400, 38226003, 26272, 26269, 22192745]]) {
    const pour = (doc, rules) => { doc.outline = rect(-1, -1, 21 + n * .6, tall + 1); doc.pcbDrawing = {...doc.pcbDrawing, pours: P.repourAll(doc, defs, {rules, reuse: false}).regions}; };
    const b = shape("a bus of " + n, [polygon(0, 0, 20 + n * .6, tall), ...Array.from({length: n}, (_, k) => ({id: "t" + k, kind: "track", layer: "Top", net: "S" + k, width: .15, points: [[10 + k * .6, 5], [10 + k * .6, tall - 5]]})), via("v", 4, tall / 2)], pour);
    b.check("the whole check", [], whole, 1, slice);
    for (let k = 0; k < 2; k++) assert.equal(b.check("one via moved", b.move("v", .02), one, 1, one).mode, "incremental");
    pour(b.doc, b.rules);
    assert.equal(b.check("a local refill", [], refill, 1, refill).objects, 1);
  }
  // Many vias on a plane of 100,004 edges, on one with 2,000 tall slots, and in one row beside 1,000 of those.
  const slot = (x, w, h) => [[x, 2], [x, h], [x + w, h], [x + w, 2]], tiny = {diameter: .02, drill: .01};
  const spread = Array.from({length: 40000}, (_, k) => via("v" + k, 2 * (k % 200) + 1, 2 * Math.floor(k / 200) + 1, tiny)), disc = (x, y) => Array.from({length: 40}, (_, k) => [x + Math.cos(-k / 20 * Math.PI), y + Math.sin(-k / 20 * Math.PI)]);
  for (const [name, w, h, voids, vias, whole, refill] of [
    ["a plane of many voids", 400, 400, Array.from({length: 2500}, (_, k) => disc(8 * (k % 50) + 4, 8 * Math.floor(k / 50) + 4)), spread, [4916294, 729290], [3267321234, 3251434034]],
    ["a plane of tall slots", 400, 400, Array.from({length: 2000}, (_, k) => slot(1 + k * .19, .05, 398)), spread, [101598864, 22363417]],
    ["a row beside tall slots", 700, 100, Array.from({length: 1000}, (_, k) => slot(20 + k * .5, .2, 98)), Array.from({length: 4000}, (_, k) => via("v" + k, 1 + k * .002, 50, tiny)), [10929586, 2530254], [20368000, 534496]]]) {
    const pour = more => doc => { doc.pcbDrawing = {...doc.pcbDrawing, pours: [P0.regionLike(null, [rect(0, 0, w + more, h), ...voids], "Top", "GND", {polygon: "P"})]}; };
    const b = shape(name, [polygon(0, 0, w, h), ...vias], pour(0));
    b.check("the whole check", [], whole[0], 1, whole[1]);
    if (!refill) continue;
    pour(1)(b.doc);
    assert.equal(b.check("a refill of all copper", [], refill[0], 1, refill[1]).objects, vias.length);
  }
  // Many small regions, and a via in each.
  {
    const at = k => [2 * (k % 32), 2 * Math.floor(k / 32)], pour = more => doc => { doc.pcbDrawing = {...doc.pcbDrawing, pours: Array.from({length: 1000}, (_, k) => P0.regionLike(null, [rect(...at(k), at(k)[0] + 1.6 + more, at(k)[1] + 1.6)], "Top", "GND", {polygon: "P"}))}; };
    const b = shape("islands", [polygon(0, 0, 64, 64), ...Array.from({length: 1000}, (_, k) => via("v" + k, at(k)[0] + .8, at(k)[1] + .8, tiny))], pour(0));
    b.check("the whole check", [], 30000);
    pour(.01)(b.doc);
    assert.equal(b.check("a refill of all copper", [], 10000, 1, 10000).objects, 1000);
    // A whole check gives way three times at each: before and after it asks which points lie in it, and at its end.
    for (const steps of [D.steps, D.session().steps]) assert.equal([...steps(b.doc, defs, b.rules, {key: "k", seq: 0})].length, 1 + 3 * 1000 + Math.floor(1000 / 64));
  }
  // A track of 140,000 pieces over a sheet: to take the points of those is work of more than one step.
  {
    const doc = Waffle.sheet("pcb", "long track"), rules = R.migrate(R.defaults());
    doc.items = [polygon(0, 0, 700, 400), {id: "t", kind: "track", net: "SIG", layer: "Top", width: .2, points: Array.from({length: 140001}, (_, k) => [500 + k * .001, 50 + k % 2 * .001])}];
    doc.pcbDrawing = {...doc.pcbDrawing, pours: [P0.regionLike(null, [rect(0, 0, 700, 400)], "Top", "GND", {polygon: "P"})]};
    // (six more: 140,000 points taken, as many put in order, and as many tested)
    assert.equal([...D.steps(doc, new Map(), rules)].length, 1 + 3 + Math.floor(140000 / 64) + 6);
  }
  // Regions of many edges and a via in each: to read them counts as work too.
  {
    const pour = more => doc => { doc.pcbDrawing = {...doc.pcbDrawing, pours: Array.from({length: 40}, (_, k) => P0.regionLike(null, [[[3 * k, 0], [3 * k + 2, 0], [3 * k + 2, 9 + more], ...Array.from({length: 5000}, (_, i) => [3 * k + 2 - i * 4e-4, 9 + (i % 2) * .1])]], "Top", "GND", {polygon: "P"}))}; };
    const b = shape("long outlines", [polygon(0, 0, 120, 10), ...Array.from({length: 40}, (_, k) => via("v" + k, 3 * k + 1, 1, tiny))], pour(0));
    b.check("the whole check", []); pour(.05)(b.doc);
    b.check("a refill of all copper", [], 0, 1, 0, 6);
  }
  // A comb a metre long whose teeth all lie left of the vias at its right end.
  {
    const ring = Array.from({length: 10000}, (_, k) => [k * .1, k % 2 ? .3 : 0]).concat([[1060, 0], [1060, 20], [0, 20]]);
    const pour = doc => { doc.pcbDrawing = {...doc.pcbDrawing, pours: [P0.regionLike(null, [ring.slice()], "Top", "GND", {polygon: "P"})]}; };
    const b = shape("a comb", [polygon(0, 0, 1060, 20), ...Array.from({length: 2000}, (_, k) => via("v" + k, 1003 + k % 50, .15 + (k % 7) * .03))], pour);
    b.check("the whole check", [], 105492, .5);
    b.check("one via moved", b.move("v5"), 20130);
    ring[1] = [.1, .35]; pour(b.doc);
    b.check("a refill", [], 40020143, .01);
    // (one via at the other end sees every tooth: the others still do not)
    b.doc.items = [...b.doc.items, via("left", 5, .2)];
    b.check("a via added at the left end", ["left"], 40008171, .01);
    ring[1] = [.1, .3]; pour(b.doc);
    assert.ok(b.check("a refill, with a via at each end", [], 40008171, .01).objects > 2000);
  }
  // Round voids in a sheet, and objects: few on a large sheet with copper crowded near them, three among 100,000 edges,
  // many in one cell, some in two corners, one that covers the board.
  const sheet = (name, items, one, main, [edges, size] = [20000, 100], share = 1) => {
    const n = Math.ceil(Math.sqrt(edges / 40)), pitch = size / n, voids = [], wide = size > 200;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const at = (k, near) => wide ? 400 * (k % 3) + 8 + (Math.floor(k / 3) + .5) * .6 : (k + .5) * pitch, q = wide ? .25 : pitch * .4;
      voids.push(Array.from({length: 40}, (_, k) => [at(i) + q * Math.cos(-k / 20 * Math.PI), at(j) + q * Math.sin(-k / 20 * Math.PI)]));
    }
    const pour = more => doc => { doc.pcbDrawing = {...doc.pcbDrawing, pours: [P0.regionLike(null, [rect(0, 0, size + more, size), ...voids], "Top", "GND", {polygon: "P"})]}; };
    const b = shape(name, [polygon(0, 0, size, size), ...items], pour(0)), [whole, single, refill, all] = main;
    b.check("the whole check", [], whole);
    assert.equal(b.check("one moved", b.move(one), single).mode, "incremental");
    pour(1)(b.doc);
    b.check("a refill that changes the outline", [], refill, share);
    assert.equal(b.check("all moved", b.moveAll(), all, share).objects, items.length);
    return b;
  };
  const big = {id: "big", kind: "track", layer: "Top", net: "SIG", width: 80, points: [[0, 50], [100, 50]]}, apart = n => Array.from({length: n}, (_, k) => via("v" + k, 400 * (k % 3) + 3, 400 * Math.floor(k / 3) + 3));
  // (and the map of where they lie is no larger for it)
  const array = globalThis.Float64Array;
  let longest = 0;
  globalThis.Float64Array = new Proxy(array, {construct(made, args) { const a = new made(...args); if (new Error().stack.includes("drc-pours.js")) longest = Math.max(longest, a.length); return a; }});
  try { sheet("nine objects far apart", apart(9), "v0", [621033, 114, 20066, 20066], [60000, 900]); } finally { globalThis.Float64Array = array; }
  assert.ok(longest > 0 && longest < 20000, "the longest array: " + longest);
  sheet("eight objects far apart", apart(8), "v0", [621031, 114, 17478, 17478], [60000, 900]);
  sheet("three objects", [via("a", 10, 10), via("b", 90, 90), via("c", 50, 50)], "a", [841282, 551, 3773, 3773], [100000, 100]);
  sheet("tiny vias in one cell", Array.from({length: 4000}, (_, k) => via("v" + k, 50 + (k % 64) * .001, 50 + (k >> 6) * .001, {diameter: .02, drill: .01})), "v7", [487974, 680, 2712002, 2712002]);
  {
    const corners = sheet("objects in two corners", Array.from({length: 200}, (_, k) => via("v" + k, (k < 100 ? 5 : 85) + k % 10, (k < 100 ? 5 : 85) + Math.floor(k / 10) % 10)), "v0", [206102, 1092, 239436, 239173], [20000, 100], .11);
    corners.doc.items = corners.doc.items.map(i => i.kind === "polygon" ? i : {...i, x: 100 - i.x});
    corners.check("all moved to the other corners", corners.doc.items.slice(1).map(i => i.id), 239173, .11);
  }
  sheet("an object over the board", [big], "big", [188114, 50173, 50173, 50173]);
  sheet("an object over the board, and vias", [big, ...Array.from({length: 40}, (_, k) => via("v" + k, 5 + 2 * k, 50 + k % 5))], "big", [191399, 50173, 90147, 90140]);
  // A crowded board, where most of what is gained lies: at most this share of the operations before.
  {
    const made = makeWaffleBenchmarkBoard(36), w = 36 * 2.3 - 2, h = 36 * 1.72 - 2;
    defs = made.defs;
    const items = made.d.items.map((i, k) => i.kind === "part" ? {...i, pinNets: {1: "N" + k % 10, 2: "N" + (k + 1) % 10}} : {...i, net: "N" + k % 10});
    const pours = ["Top", "Bottom"].map(layer => ({...P.make(rect(1, 1, w, h), {net: "N0", layer, clearance: .2}), id: layer}));
    const pour = more => (doc, rules = R.migrate(R.defaults())) => { const own = doc.items, x = {...doc, items: own.map(i => i.kind === "polygon" ? {...i, clearance: .2 + more} : i)}; doc.pcbDrawing = {...doc.pcbDrawing, pours: P.repourAll(x, defs, {rules, reuse: false}).regions}; };
    const b = shape("a crowded board", [...items, ...pours], pour(0)), nth = (kind, from) => items.find((i, k) => i.kind === kind && k > from).id;
    b.check("the whole check", [], 494718, .75, 100280);
    b.check("one via moved", b.move(nth("via", 600)), 4318);
    b.check("one part moved", b.move(nth("part", 600)), 7331, .45);
    const ids = b.move(nth("via", 500)); pour(0)(b.doc, b.rules);
    b.check("one via moved and a local refill", ids, 26776, .21);
    pour(.1)(b.doc, b.rules);
    assert.ok(b.check("a refill of all copper", [], 29166266, .02, 15835265).objects > 2000);
  }
  console.log("ok - long edges, many edges and crowded objects cost no more than before, for one object or a refill");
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
