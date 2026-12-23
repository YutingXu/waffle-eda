"use strict";
// A refill that replaces a pour's preparation lets the replaced one go once its replacement is known to be
// needed: at the first solve nothing holds it any more. A solution does not hold its refill's arc table.
// A refill abandoned or failed after that leaves the board's copper as it was, and the next refill equals
// a full repour.
const assert = require("node:assert/strict");
require("node:v8").setFlagsFromString("--expose-gc");
const gc = require("node:vm").runInNewContext("gc");
for (const f of ["model", "parts", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "net-intent", "signals", "query", "rules",
  "project-rules", "viastack", "polygon-pour", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const P = WafflePolygonPour, I = P._internal, A = Waffle;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]], tick = () => new Promise(r => setImmediate(r));
const project = A.project("Release"), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map();
doc.outline = rect(0, 0, 60, 40);
doc.items = [Object.assign(P.make(rect(1, 1, 59, 39), {layer: "Top", net: "GND", removeDeadCopper: true}), {id: "p"}),
  Object.assign(P.make(rect(10, 10, 40, 30), {layer: "Top", net: "VCC", pourIndex: 1}), {id: "q"})];
for (let k = 0; k < 400; k++) doc.items.push({id: "v" + k, kind: "via", layer: "Multi", net: k % 5 ? "S" + k % 7 : "GND", x: 2 + k % 25 * 2.2, y: 2 + Math.floor(k / 25) * 2.2, diameter: .8, drill: .3});
doc.pcbDrawing = {annotations: {}};
const area = {sessions: new Map(), dirtyBoxes: null, changedItems: null}, mirror = new WeakMap(), table = I.scopeTable(), hold = {log: null, unlisted: false};
let jobs = 0;
function steps(ids, boxes) {
  area.changedItems = ids ? new Set(ids) : null; area.dirtyBoxes = ids ? boxes : null; delete area.narrowed; delete area.since;
  const items = new Map();
  if (ids) for (const i of doc.items) if (ids.includes(i.id)) items.set(i.id, i);
  const touched = I.scopeTouched(table, doc, defs, project, ids ? {ids: area.changedItems, items} : null);
  if (touched) { for (const id of touched) area.changedItems.add(id); area.narrowed = true; }
  I.logJob(hold, area, ++jobs, doc, defs, id => { const k = doc.items.findIndex(i => i.id === id); return k < 0 ? null : k; });
  return I.liveWorkerSteps(doc, defs, {project, known: new Set(), failed: {}, area, mirrorSignatures: mirror});
}
// Runs a refill; atSolve is called before each solve, and stopAt abandons the refill at that solve.
async function run(g, atSolve, stopAt = Infinity) {
  let x = g.next(), n = 0;
  while (!x.done) {
    await tick();
    if (!x.value?.task) { x = g.next(); continue; }
    if (n === stopAt) { g.return(); return null; }
    if (atSolve) await atSolve(n);
    n++; x = g.next(I.core.solve(x.value.task));
  }
  const v = x.value;
  if (v.drawing) { for (const k of ["pourSignatures", "pourSignatureVersion", "pours"]) if (v.drawing[k]) doc.pcbDrawing[k] = v.drawing[k]; if (v.stamp) doc.sourcePourSignature = v.stamp; }
  return v;
}
const all = async (ids, boxes, atSolve) => { let v = await run(steps(ids, boxes), atSolve); while (v.next?.length) v = await run(steps([], [])); return v; };
const copper = () => JSON.stringify(doc.pcbDrawing.pours);
const exact = label => assert.equal(copper(), JSON.stringify(P.repourAll(doc, defs, {project, reuse: false}).regions), label + ": the copper equals a full repour");
const collect = async () => { for (let k = 0; k < 3; k++) { await tick(); gc(); } };
const boxOf = id => [I.itemBox(doc.items.find(i => i.id === id), defs)];

require("../support/async-suite.cjs")(async () => {
  await all(null); exact("first");
  {
    const replaced = new WeakRef(area.sessions.get("p").prepared);
    doc.items[0].clearance = .31;
    let held = null;
    await all(["p"], boxOf("p"), async n => { if (n === 0 && held === null) { await collect(); held = !!replaced.deref(); } });
    assert.equal(held, false, "at the first solve after a clearance change the replaced preparation is held by nothing");
    exact("a clearance change");
  }
  {
    // Solved rings kept for the next refill keep the arcs they are tagged with, not the refill's table of every arc.
    const kept = {sessions: new Map()};
    let job = I.prepare(doc, defs, doc.items[0], {project, area: kept}), solved = I.core.solve(job.task);
    if (job.final) ({job, solved} = I.solveStages(job, solved));
    const table = new WeakRef(job.arcs);
    const arcs = (arcTable, islands) => I.finish({...job, regions: [], stats: {}, arcs: arcTable}, {...solved, islands}).map(r => Array.from(r.arcs || []));
    const first = arcs(job.arcs, solved.islands);
    assert.ok(first.some(a => a.length), "the copper has true arcs");
    // The same rings with every centre moved a little: the scan must not give the arcs it found with the old ones.
    const moved = Array.from(job.arcs, (v, k) => k % 3 ? v : v + 1e-5);
    const again = arcs(moved, solved.islands);
    assert.notDeepEqual(again, first);
    assert.deepEqual(again, arcs(moved, structuredClone(solved.islands)), "rings scanned before and rings never scanned give the same arcs");
    assert.deepEqual(arcs(job.arcs, solved.islands), first);
    job = null; kept.sessions.clear();
    await collect();
    assert.ok(solved.islands.length);
    assert.equal(table.deref(), undefined, "the arc table is held by nothing");
  }
  // Abandoned after the replaced preparation was let go.
  doc.items[0].clearance = .4;
  const was = copper();
  await run(steps(["p"], boxOf("p")), null, 0);
  assert.equal(copper(), was, "an abandoned refill leaves the board's copper");
  assert.equal(P.inspectCopper(doc, defs, {project}).state, "stale");
  doc.items[0].islandAreaThreshold = 3;
  await all(["p"], boxOf("p")); exact("the refill after an abandoned one");
  // A solve that fails after it.
  doc.items[0].clearance = .2;
  const g = steps(["p"], boxOf("p"));
  let x = g.next();
  while (!x.done && !x.value?.task) x = g.next();
  x = g.throw(Error("solve failed"));
  while (!x.done) x = x.value?.task ? g.next(I.core.solve(x.value.task)) : g.next();
  assert.ok((x.value.drawing?.pours || doc.pcbDrawing.pours).some(r => r.polygon === "p"), "a failed solve keeps the pour's copper");
  doc.items[0].minPrimLength = .5;
  await all(["p"], boxOf("p")); exact("the refill after a failed one");
  console.log("pour-prep-release: a replaced preparation is let go at the first solve; abandoned and failed refills leave the copper and mend");
});
