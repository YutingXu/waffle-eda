"use strict";
// A board's connections are read by one pass at a time, for any number of readers (connectivity-live.js stages): the
// ratsnest, the short check, the panels and the route suggestions join the pass that runs, and none starts it again or
// reads the board a second time.
// Run: node tests/checks/connectivity-one-pass.cjs
const assert = require("node:assert/strict");
for (const file of ["kernel/model/model", "kernel/model/spatial", "kernel/transactions/undo-store", "packages/pcb-editing/pcb-appearance", "packages/connectivity/connectivity", "packages/connectivity/connectivity-live", "shell/canvas-host/canvas"])
  require("../../app/" + file + ".js");
const A = Waffle, C = WaffleConnectivity, L = WaffleConnectivityLive, U = WaffleUndoStore, J = WaffleJournal;
const fields = r => ({nets: r.nets, airwires: r.airwires, shorts: r.shorts}), fresh = d => fields(C.inspectFull(A.clone(d), new Map()));
function board() {
  const project = A.project("One pass"), d = project.documents.find(x => x.kind === "pcb");
  d.items = Array.from({length: 9000}, (_, i) => ({id: "p" + i, kind: "pad", number: "1", net: "N" + (i >> 1), x: (i % 100) * 3, y: Math.floor(i / 100) * 3, w: 1, h: 1, shape: "round", layer: "Top"}));
  U.reset(); U.mark(project);
  const move = () => { d.items[0].x += .1; J.touch(project); J.sync(project); };
  return {project, d, move, defs: new Map()};
}
const passes = d => L.kept(d)?.passes;
const drain = work => { let n = 0, step = work.next(); while (!step.done) { n++; step = work.next(); } return {n, value: step.value}; };

// Two readers turn by turn: one pass, half the stages each, one result.
{
  const {d, defs, project, move} = board(), a = L.stages(d, defs, J, undefined, {project}), b = L.stages(d, defs, J, undefined, {project});
  const alone = drain(L.stages(A.clone(d), defs)).n;
  assert.ok(alone > 6, "the pass has stages");
  let x = a.next(), y = b.next(), turns = 2;
  while (!x.done || !y.done) { if (!x.done) { x = a.next(); turns++; } if (!y.done) { y = b.next(); turns++; } }
  assert.ok(x.value && x.value === y.value, "both have the one result");
  assert.deepEqual(passes(d), {whole: 1, kept: 0, same: 0});
  assert.ok(turns < alone * 1.1, turns + " turns for " + alone + " stages");
  assert.deepEqual(fields(x.value), fresh(d));
}
{
  // One leaves: the other goes on with the same pass.
  const {d, defs, project, move} = board(), one = L.stages(d, defs, J, undefined, {project}), two = L.stages(d, defs, J, undefined, {project});
  one.next(); two.next(); one.return();
  assert.deepEqual(fields(drain(two).value), fresh(d));
  assert.deepEqual(passes(d), {whole: 1, kept: 0, same: 0});
}
{
  // The board changes meanwhile: no reader has an answer of the old board, and the next pass is of the new one.
  const {d, defs, project, move} = board(), late = L.stages(d, defs, J, undefined, {project});
  move(); const old = L.stages(d, defs, J, undefined, {project}); old.next();
  move(); const now = L.stages(d, defs, J, undefined, {project});
  assert.deepEqual(fields(drain(now).value), fresh(d));
  assert.equal(drain(old).value, undefined);
  assert.deepEqual(fields(drain(late).value), fresh(d), "a reader that had not begun reads the board as it is");
}
// A caller without the journal reads the board whole between two stages: the pass is made again, for all its readers.
{
  const {d, defs, project} = board(), a = L.stages(d, defs, J, undefined, {project}), b = L.stages(d, defs, J, undefined, {project});
  a.next(); b.next(); C.inspect(d, defs);
  const x = drain(a).value, y = drain(b).value;
  assert.deepEqual(fields(x), fresh(d)); assert.deepEqual(fields(y), fresh(d));
}
// The editor's canvas: the ratsnest of the frame, a panel that waits and the short check. An edit while they wait is answered.
require("../support/async-suite.cjs")(async () => {
  const {d, defs, project, move} = board(), listeners = {}, ctx = new Proxy({}, {get: (o, key) => o[key] ?? (() => {}), set: (o, key, v) => { o[key] = v; return true; }});
  const canvas = {getContext: () => ctx, getBoundingClientRect: () => ({width: 690, height: 450})}, now = performance.now;
  const pages = require("../support/follow.cjs").page(), host = globalThis.WaffleNavHost = {doc: () => d, project: () => project, revision: () => 0, on(event, fn) { (listeners[event] ||= []).push(fn); return () => {}; }};
  WaffleFollowHost.attach(host);
  const edit = () => { WaffleFollow.edit(); move(); WaffleFollow.resume(); for (const fn of listeners.change) fn({}); };   // (as the editor: what was staged goes)
  globalThis.WaffleLazy = {need: async name => globalThis[name], modules: () => ["WaffleConnectivityLive"], pending: () => false};
  let t = 0, whole = 0; performance.now = () => t += 5;   // every slice ends after a stage
  const {inspect} = C; C.inspect = (...args) => { whole++; return inspect(...args); };
  try {
    let paints = 0;
    const view = WaffleCanvas.create(canvas), draw = () => view.render(d, defs, {project, showUnrouted: true, grid: false});
    view.onRepaint(() => { paints++; }); draw();
    assert.equal(view.connections(d, defs), null, "not known yet: nobody waits for it in the frame");
    const ask = options => L.ask(d, () => defs, J, options);
    let read = null; view.readConnections(d, () => defs, ask).then(r => { read = r; });
    await null; await null;
    const short = L.stages(d, defs, J, undefined, {project});
    let step = {}; const turn = async () => { pages.turn(); if (!step.done) step = short.next(); await null; await null; };
    for (let k = 0; k < 4; k++) await turn();
    assert.ok(!read, "the pass has stages left");
    for (let k = 0; k < 500 && (!read || !step.done); k++) await turn();
    assert.deepEqual(passes(d), {whole: 1, kept: 0, same: 0}, "three readers, one pass");
    assert.ok(step.value === read && view.connections(d, defs) === read, "one result, known from now on");
    assert.ok(paints, "the ratsnest is drawn");
    // An edit while the panel waits.
    read = null; d.items.length = 8000; edit(); view.invalidate(d);
    view.readConnections(d, () => defs, ask).then(r => { read = r; });
    await null; await null; pages.turn(); pages.turn();
    edit(); view.invalidate(d);
    for (let k = 0; k < 500 && !read; k++) { pages.turn(); await null; await null; }
    assert.deepEqual(fields(read), fresh(d), "the answer is of the board as it is");
    // Another project while it waits: there is no answer, and nobody waits for ever.
    let left = 0; d.items.length = 7000; edit(); view.invalidate(d); view.readConnections(d, () => defs, ask).then(r => { left = r; });
    await null; await null; pages.turn(); host.project = () => null; for (const fn of listeners.replace) fn(); await null; await null; await null;
    assert.equal(left, null);
    assert.equal(whole, 0, "no reader has the whole board read in one call");
  } finally { performance.now = now; C.inspect = inspect; WaffleFollow.reset(); delete globalThis.WaffleNavHost; delete globalThis.WaffleLazy; U.reset(); }
  console.log("PASS one pass of a board's connections for all its readers");
});
