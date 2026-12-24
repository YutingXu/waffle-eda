"use strict";
// A live refill frees the buffers of solutions nothing will read again (polygon-pour.js releaseSolutions). The
// copper must be what it is when nothing is freed. Here a pour that removes dead copper has a via's hole and a
// cutout whose edge lies in the sliver between the hole's chords and its circle, so the hole keeps no true arc.
// Local refills replace every other ring of the first solution; then the cutout goes while its island is dead, so
// that solution is freed, and the island comes back: the arc scan compares it with the rings of its last scan, one of
// them freed. Each scene is refilled three times: with nothing freed, with freed rings that read as empty, as in the
// app, and with freed rings that throw. SEEDS=n: scenes 1 to n (default 100; about 20 ms each on an idle Mac).
const assert = require("node:assert/strict"), walk = require("../support/freed-rings.cjs");
for (const f of ["model", "parts", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "net-intent", "signals", "query", "rules",
  "project-rules", "viastack", "polygon-pour", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
walk.loaded();
const P = WafflePolygonPour, I = P._internal, A = Waffle, free = A.freeBuffer, loud = require("../support/loud-rings.cjs"), solvePool = require("../support/solve-pool.cjs");
const reports = []; globalThis.WaffleDiagnostics = {record: (kind, what) => reports.push(kind + " " + what)};
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]], notch = d => [[1, 1], [30, 1], [30, 29], [24, 29], [24, 29 - d], [20, 29 - d], [20, 29], [1, 29]];
const EMPTY = "read as empty", MODES = {"nothing freed": {free: () => {}}, [EMPTY]: {free}, "throw": {free, view: loud}};
// alive: the cutout goes while its island stays.
async function scene({cutout, at, tol}, mode, {alive = false, walked = false} = {}) {
  A.freeBuffer = MODES[mode].free;
  const project = A.project("Freed"), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map();
  const via = (id, x, y, net, diameter) => ({id, kind: "via", layer: "Multi", net, x, y, diameter, drill: .3});
  doc.outline = rect(0, 0, 40, 30); doc.pcbDrawing = {annotations: {}};
  doc.items = [Object.assign(P.make(notch(6), {layer: "Top", net: "GND", removeDeadCopper: true, arcApproximation: tol, clearance: .2, neckWidth: 0}), {id: "p"}),
    via("anchor", 4, 4, "GND", .6), via("x", at[0], at[1], "S1", 2), {id: "y", kind: "polygon", cutout: true, layer: "Top", points: cutout}];
  for (let k = 0; k < 24; k++) doc.items.push(via("e" + k, k < 12 ? 3 + 2 * k : 30, k < 12 ? 1 : 3 + (k - 12) * 2, "E", .5));
  const area = {sessions: new Map(), dirtyBoxes: null, changedItems: null}, mirrorSignatures = new WeakMap(), table = I.scopeTable(), hold = {log: null, unlisted: false}, pool = solvePool(I, MODES[mode].view);
  let jobs = 0;
  const steps = [];
  const refill = async (label, ids, dirtyBoxes) => {
    area.changedItems = ids ? new Set(ids) : null; area.dirtyBoxes = dirtyBoxes; delete area.narrowed; delete area.since;
    const touched = I.scopeTouched(table, doc, defs, project, ids ? {ids: area.changedItems, items: new Map(doc.items.filter(i => ids.includes(i.id)).map(i => [i.id, i]))} : null);
    if (touched) { for (const id of touched) area.changedItems.add(id); area.narrowed = true; }
    I.logJob(hold, area, ++jobs, doc, defs, id => { const k = doc.items.findIndex(i => i.id === id); return k < 0 ? null : k; });
    const v = await pool.refill(I.liveWorkerSteps(doc, defs, {project, known: new Set(), failed: {}, area, mirrorSignatures, parallel: true}), doc, defs);
    assert.deepEqual(Object.values(v.failed || {}), [], label + ": no solve failed");
    if (v.drawing) { for (const k of ["pourSignatures", "pourSignatureVersion", "pours"]) if (v.drawing[k]) doc.pcbDrawing[k] = v.drawing[k]; else delete doc.pcbDrawing[k]; if (v.stamp) doc.sourcePourSignature = v.stamp; }
    if (walked) walk.check({area, doc, mirrorSignatures, kept: I.keptState()}, label);
    steps.push({label, copper: JSON.stringify(doc.pcbDrawing.pours || []), tested: v.stats?.polygons?.p?.arcRunsTested});
  };
  const box = id => { const i = doc.items.find(i => i.id === id); return i ? [I.itemBox(i, defs)] : []; };
  const edit = (label, ...changes) => {
    const boxes = [];
    for (const [id, next] of changes) {
      const k = doc.items.findIndex(i => i.id === id); boxes.push(...box(id));
      if (next) doc.items[k] = {...doc.items[k], ...next}; else doc.items.splice(k, 1);
      boxes.push(...box(id));
    }
    return refill(label, changes.map(c => c[0]), boxes);
  };
  await refill("first", null, null);
  await edit("the via moved", ["x", {x: at[0] + (at[0] > 15 ? .3 : -.3)}]);
  await edit("the via moved back", ["x", {x: at[0]}]);
  await edit("the outline moved", ["p", {points: notch(6.3)}]);
  if (alive) await edit("the cutout gone", ["y", null]);
  else {
    await edit("the island dead, the cutout gone", ["anchor", {x: 36}], ["y", null]);
    await edit("the island back", ["anchor", {x: 4}]);
  }
  assert.equal(steps.at(-1).copper, JSON.stringify(P.repourAll(doc, defs, {project, reuse: false}).regions), "the copper equals a full repour");
  return {steps, freed: pool.sent.filter(b => b.detached).length};
}
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
// A cutout of 3 to 6 sides and a via whose hole's circle comes close to one of them, by less than the arc tolerance.
function shapes(seed) {
  const r = rng(seed), tol = [.02, .05, .1][Math.floor(r() * 3)], m = 3 + Math.floor(r() * 4), a0 = r() * 7, q = v => Math.round(v * 1e3) / 1e3;
  const cutout = Array.from({length: m}, (_, k) => { const a = a0 + k * 2 * Math.PI / m, d = 1.5 + r(); return [q(15 + d * Math.cos(a)), q(12 + d * Math.sin(a))]; });
  const k = Math.floor(r() * m), [a, b] = [cutout[k], cutout[(k + 1) % m]], l = Math.hypot(b[0] - a[0], b[1] - a[1]), nx = (b[1] - a[1]) / l, ny = -(b[0] - a[0]) / l, gap = tol * r() * .9, t = .3 + .4 * r();
  const c = [a[0] + (b[0] - a[0]) * t + nx * (1.2 + gap - tol), a[1] + (b[1] - a[1]) * t + ny * (1.2 + gap - tol)].map(v => Math.round(v * 1e4) / 1e4);
  return {cutout, tol, at: r() < .5 ? c : [c[0] + nx * tol, c[1] + ny * tol]};
}
async function compare(seed, options) {
  const s = shapes(seed), kept = await scene(s, "nothing freed", options), out = {kept};
  for (const mode of [EMPTY, "throw"]) {
    const other = out[mode] = await scene(s, mode, options);
    other.steps.forEach((x, k) => assert.equal(x.copper, kept.steps[k].copper, "scene " + seed + ", freed rings " + mode + ", " + x.label + ": the copper differs from the one with nothing freed"));
  }
  return out;
}

require("../support/async-suite.cjs")(async () => {
  // The scenes in which the scan meets a freed ring: the runs whose verdict could rest on it are tested again.
  for (const seed of [232, 616, 776, 1433]) {
    const {kept, [EMPTY]: empty} = await compare(seed, {walked: true});
    assert.ok(empty.freed, "scene " + seed + ": a solution was freed");
    assert.ok(empty.steps.at(-1).tested > kept.steps.at(-1).tested, "scene " + seed + ": the freed ring was met");
  }
  assert.ok(walk.met.size, "a freed ring was still held where it is guarded");
  // Freeing waits until the pour is finished: the scan of an island that stays still reads the rings that went, and
  // tests no run more than with nothing freed.
  for (const seed of [776, 1433]) {
    const {kept, [EMPTY]: empty} = await compare(seed, {alive: true, walked: true});
    assert.ok(empty.freed, "scene " + seed + ": a solution was freed");
    assert.deepEqual(empty.steps.map(s => s.tested), kept.steps.map(s => s.tested), "scene " + seed + ": the arc runs tested");
  }
  const n = +(process.env.SEEDS || 100);
  for (let seed = 1; seed <= n; seed++) await compare(seed);
  assert.deepEqual(reports, [], "no session held a freed ring");
  console.log("pour-freed-rings: " + n + " scenes: the copper is the one with nothing freed; freed rings are held only by " + [...walk.met.keys()].join("; "));
});
