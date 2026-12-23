"use strict";
// A refill that replaces a pour's preparation lets the replaced one go once its replacement is known to be
// needed: at the first solve nothing holds it any more. A solution does not hold its refill's arc table.
// Neither does the board hold the solutions its solve workers sent, but for the rings the next refill builds on.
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
function steps(ids, boxes, parallel) {
  area.changedItems = ids ? new Set(ids) : null; area.dirtyBoxes = ids ? boxes : null; delete area.narrowed; delete area.since;
  const items = new Map();
  if (ids) for (const i of doc.items) if (ids.includes(i.id)) items.set(i.id, i);
  const touched = I.scopeTouched(table, doc, defs, project, ids ? {ids: area.changedItems, items} : null);
  if (touched) { for (const id of touched) area.changedItems.add(id); area.narrowed = true; }
  I.logJob(hold, area, ++jobs, doc, defs, id => { const k = doc.items.findIndex(i => i.id === id); return k < 0 ? null : k; });
  return I.liveWorkerSteps(doc, defs, {project, known: new Set(), failed: {}, area, mirrorSignatures: mirror, parallel});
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

// Solve workers as the live refill has them (live-pour-worker.js solverPool): an answer comes as a message does,
// every ring and edge tag of it a view of one buffer, as the engine gives them; reading one after its buffer
// is freed throws. Answers of one turn come together.
const sent = [], loud = require("../support/loud-rings.cjs");
// rounded(stage): whether an answer is said to have needed snap rounding, so the next refill cannot build on it (areaPatch).
let rounded = () => false;
const pool = {size: 4, available: true, busy: true, slotFor: () => -1, free: () => true, left: () => 0, cost: () => null,
  run: (task, transfer, progress, retry, route) => Promise.resolve().then(() => {
    const {islands, stats} = I.core.solve(task), rings = islands.flatMap(i => [i, ...i.holes]), all = new Int32Array(rings.reduce((n, r) => n + r.ring.length + (r.tags?.length || 0), 0));
    let end = 0;
    const put = a => { if (!a) return a; all.set(a, end); return all.subarray(end, end += a.length); }, view = r => ({...r, ring: put(r.ring), tags: put(r.tags)});
    if (all.length) sent.push(all.buffer);
    return loud({stats: rounded(route?.stage) ? {...stats, passes: 3} : stats, islands: islands.map(i => ({...view(i), holes: i.holes.map(view)}))});
  })};
// Every buffer that what is kept of the board between refills has a view in.
function reached(root) {
  const seen = new Set(), found = new Set(), stack = [root];
  while (stack.length) {
    const v = stack.pop();
    if (v === null || typeof v !== "object" || seen.has(v)) continue;
    seen.add(v);
    if (ArrayBuffer.isView(v)) { assert.equal(v.buffer.detached, false, "a kept ring whose buffer is gone"); found.add(v.buffer); }
    else if (v instanceof Map) v.forEach(x => stack.push(x)); else if (v instanceof Set) v.forEach(x => stack.push(x));
    else for (const [key, x] of Object.entries(v)) if (key !== "refs") stack.push(x); // (stage 3's: compared, never read)
  }
  return found;
}
async function sentSolutions() {
  // stop: cancelled at that answer. keep: false where the result never reaches the board.
  const refill = async (ids, boxes, {stop = Infinity, keep = true} = {}) => {
    const g = steps(ids, boxes, true), asked = sent.length;
    let x = g.next();
    while (!x.done) {
      const value = x.value?.repour ? await P._internal.repourParallel(doc, defs, {...x.value.repour, active: () => sent.length - asked < stop}, pool) : undefined;
      // (live-pour-worker.js forget)
      if (value === null) { area.sessions.clear(); area.basis?.clear(); return false; }
      x = g.next(value);
    }
    const {drawing, stamp, failed} = x.value;
    assert.deepEqual(Object.values(failed || {}), [], "no solve failed");
    if (!keep) return true;
    if (drawing) { for (const k of ["pourSignatures", "pourSignatureVersion", "pours"]) if (drawing[k]) doc.pcbDrawing[k] = drawing[k]; if (stamp) doc.sourcePourSignature = stamp; }
    if (x.value.next?.length) await refill([], []);
    return true;
  };
  // A changed row is another object, as in the worker's mirror.
  const at = id => doc.items.findIndex(i => i.id === id), change = (id, next) => { const k = at(id); doc.items[k] = {...doc.items[k], ...next(doc.items[k])}; };
  const edit = async (id, next, options) => { const before = boxOf(id); change(id, next); return refill([id], [...before, ...boxOf(id)], options); };
  // p ends inside q, which has copper beyond it, and the via moves along that edge. b is on its own: it and p finish in one turn.
  change("p", () => ({connectStyle: "relief", viaConnectStyle: "relief", points: rect(1, 1, 28.9, 39)}));
  change("q", () => ({removeDeadCopper: false}));
  doc.items.push(Object.assign(P.make(rect(1, 1, 59, 39), {layer: "Bottom", net: "GND", removeDeadCopper: true}), {id: "b"}));
  const edits = [null, ...Array.from({length: 9}, (_, k) => ["v137", v => ({x: v.x + (k % 3 ? .31 : -.5), y: v.y + (k % 4 ? .17 : -.4)})]),
    ["p", () => ({clearance: .27})], ["q", () => ({clearance: .22})], ["v137", () => ({net: "VCC"})], ["v137", () => ({net: "GND"})],
    ["p", () => ({minPrimLength: 0, islandAreaThreshold: 0})], ["v137", v => ({x: v.x + 1.1})], ["v137", v => ({x: v.x - .9})],
    // A frame of its own again, then necks removed or not: what is kept of a solution differs.
    ["q", () => ({points: rect(9.7, 10, 40, 30)})], ["q", () => ({points: rect(9.7, 9.4, 41, 30)})],
    // Another drill: solved again to the copper it had, whose rings stay.
    ["v137", () => ({drill: .29})], ["v137", () => ({drill: .31})], ["q", () => ({neckWidth: .4})], ["v137", () => ({drill: .32})], ["v137", () => ({drill: .33})], ["q", () => ({neckWidth: 0})], ["q", () => ({neckWidth: .4})]];
  const rounds = [() => false, () => true, stage => stage === 1, stage => stage === 2], undone = [];
  for (const [k, round] of rounds.entries()) {
    rounded = round;
    const was = {kept: 0, freed: 0};
    for (const [n, change1] of edits.entries()) {
      // Every pour solved for the first time.
      if (!change1) { area.sessions.clear(); sent.length = 0; for (const id of ["p", "q", "b"]) change(id, i => ({clearance: (i.clearance || .2) + .01, neckWidth: 0})); await refill(null); }
      else await edit(...change1);
      exact("solved by workers, round " + k + ", edit " + n);
      const kept = reached(area.sessions);
      for (const buffer of sent) if (!kept.has(buffer)) assert.equal(buffer.detached, true, "a solution that nothing kept lies in is freed at once"); else was.kept++;
      was.freed += sent.filter(b => b.detached).length;
      for (let k = sent.length; k--;) if (sent[k].detached) sent.splice(k, 1);
    }
    assert.ok(was.kept && was.freed, "round " + k);
    assert.ok(doc.pcbDrawing.pours.some(r => r.polygon === "q"));
    // Undo, by one refill and by two, gives the board the regions it had, whose rings may have gone with a
    // solution: a pour that clears them reads their copper.
    for (const back of [1, 2]) {
      const k = at("p"), item = doc.items[k], {pours, pourSignatures} = doc.pcbDrawing, stamp = doc.sourcePourSignature;
      for (let n = 0; n < back; n++) await edit("p", () => ({points: rect(1, 1, 26 - n, 39)}));
      doc.items[k] = {...item}; Object.assign(doc.pcbDrawing, {pours, pourSignatures}); doc.sourcePourSignature = stamp;
      await edit("q", i => ({clearance: i.clearance + .02}));
      exact("the copper taken back " + back + ", round " + k);
    }
    // A refill stopped at any of its answers leaves the board's copper, and the next one is a full repour's.
    for (let stop = 1; stop < 5; stop++) {
      const before = copper();
      change("v137", v => ({x: v.x + (stop % 2 ? .4 : -.4)}));
      assert.equal(await refill(null, null, {stop}), false, "stopped");
      assert.equal(copper(), before);
      await refill(null); exact("after a refill stopped at answer " + stop + ", round " + k);
    }
    // A result the editor never took: the board still has the regions from before it.
    await edit("p", () => ({points: rect(1, 1, 27, 39)}), {keep: false});
    await edit("p", () => ({points: rect(1, 1, 28.9, 39)})); exact("after a dropped result, round " + k);
    await edit("p", () => ({points: rect(1, 1, 27, 39)}), {keep: false});
    await edit("q", i => ({clearance: i.clearance - .02})); await refill(["p"], boxOf("p")); exact("after a dropped result and another pour's edit, round " + k);
    // A drop foreseen while dragging (live-pour-worker.js speculateRefill), then not taken.
    const items = doc.items, own = {...area};
    doc.items = items.slice(); change("v137", v => ({x: v.x + 2}));
    Object.assign(area, {sessions: new Map(), basis: new Map()});
    const g = I.liveWorkerSteps(doc, defs, {project, known: new Set(), failed: {}, area: {sessions: new Map(), basis: new Map()}, mirrorSignatures: new WeakMap(), parallel: false});
    let x = g.next();
    while (!x.done) x = g.next(x.value?.task ? I.core.solve(x.value.task) : undefined);
    assert.ok(x.value.drawing, "foreseen");
    doc.items = items; Object.assign(area, own);
    await edit("v137", v => ({x: v.x - .3})); exact("after a foreseen drop not taken, round " + k);
    reached(area.sessions);
  }
  // Answers of a pool that may keep them for another pour are left alone.
  sent.length = 0; rounded = () => true; delete pool.slotFor;
  for (let k = 0; k < 3; k++) { await edit("v137", v => ({x: v.x + .3})); exact("another pool"); }
  assert.ok(sent.length && sent.every(b => !b.detached), "a solution that others may read is not freed");
}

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
  await sentSolutions();
  console.log("pour-prep-release: a replaced preparation is let go at the first solve; abandoned and failed refills leave the copper and mend");
});
