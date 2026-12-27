"use strict";
// The hash a mark stores (app/kernel/transactions/undo-store.js rootHash): kept from one mark to the next
// while the shadow does not change, and taken ahead in the editor's frame (prepareMark). Seeded random
// edits, undos and redos on boards of 300 and 3000 objects (the journal indexes lists of 512 and more
// differently): every mark's hash equals one worked out afresh. A restore's hash check waits for the frame
// when the editor asks for marks there, and is made at once otherwise; either way a restore that differs
// from its state is reported, and one followed by another change before the frame is not checked against
// the wrong project. What is learned about a board (learn) stays through all of it, and no step is checked against it, in a frame or at once.
// Runs under Node and JavaScriptCore.
const assert = require("node:assert/strict");
globalThis.ATRIUM_UNDO_VERIFY = false; // It changes things unsignalled on purpose, which a strict run (scripts/test-undo-verified.py) throws.
globalThis.WafflePref = {get: (k, d) => d};
require(globalThis.UNDO_STORE_PATH || "../../app/kernel/transactions/undo-store.js");
const U = WaffleUndoStore;
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function project(n) {
  const items = [];
  for (let i = 0; i < n; i++) items.push(i % 3 ? {id: "t" + i, kind: "track", layer: "Top", width: .2, net: "N" + (i % 9), points: [[i, 0], [i + 1, 1]]} : {id: "v" + i, kind: "via", x: i, y: 2, diameter: .6, drill: .3, net: "N" + (i % 9)});
  return {name: "Hashes", library: [{id: "d1", name: "R"}], rules: {clearance: .2},
    documents: [{id: "b", kind: "pcb", name: "Board", items, outline: [[0, 0], [9, 9]]}, {id: "s", kind: "schematic", name: "Sheet", items: [{id: "w", kind: "wire", points: [[0, 0], [1, 0]]}]}]};
}
let serial = 0, checked = 0;
function run(n, seed) {
  U.reset();
  let p = project(n);
  const r = rng(seed), history = [], future = [], board = () => p.documents[0];
  U.record(p); U.prime();
  const pick = () => board().items[Math.floor(r() * board().items.length)];
  const edits = [
    () => { const i = pick(); if (i.kind === "via") i.x += 1; else i.points = i.points.map(q => [q[0] + 1, q[1]]); return [i]; },
    () => { const i = {id: "n" + serial++, kind: "via", x: r() * 9, y: 1, diameter: .6, drill: .3, net: ""}; board().items.push(i); return [i]; },
    () => { const k = Math.floor(r() * board().items.length), [i] = board().items.splice(k, 1); return [i]; },
    () => { board().name = "Board " + serial++; return [{doc: board(), items: [], fields: ["name"]}]; },
    () => { p.rules = {clearance: Math.round(r() * 100) / 100}; return [{fields: ["rules"]}]; },
    () => { p.library.push({id: "d" + serial++, name: "C"}); return [{library: true}]; },
  ];
  const mark = () => U.mark(p, {current: "b"});
  let known;
  for (let step = 0; step < 160; step++) {
    const x = r();
    if (x < .15 && history.length) { const t = U.jump(history, future, mark(), -1); if (t) { p = U.root(); U.touch(p, undefined, true); } }
    else if (x < .25 && future.length) { const t = U.jump(history, future, mark(), 1); if (t) { p = U.root(); U.touch(p, undefined, true); } }
    else if (x < .3) { const word = "w" + serial++; U.learn(p, () => { board().pcbDrawing = {word}; }, {doc: board(), items: [], fields: ["pcbDrawing"]}); known = word; }
    else {
      const before = mark(), e = edits[Math.floor(r() * edits.length)], told = e();
      U.checkpoint(history, future, before);
      U.record(p, told.some(h => h.kind) ? [{doc: board(), items: told}] : told);
    }
    assert.equal(board().pcbDrawing?.word, known, n + " objects, seed " + seed + ", step " + step + ": what was learned stays");
    // The editor's frame comes after some actions and not after others.
    if (r() < .6) U.prepareMark();
    if (r() < .5) {
      const kept = mark().hash, fresh = U.hash(true);
      assert.ok(kept != null, "a warm store hashes its marks");
      assert.equal(kept, fresh, n + " objects, seed " + seed + ", step " + step + ": the mark's hash is the project's");
      checked++;
    }
  }
  assert.equal(U.stats().mismatch, 0, "no restore differed from its state");
}
for (const [n, seed] of [[300, 1], [300, 7], [3000, 3], [3000, 11]]) run(n, seed);

// A restore checked at once (no frame asks for marks) and in the frame; a state whose hash is wrong is reported.
function restoreCheck(framed) {
  U.reset();
  const p = project(300), history = [], future = [], via = p.documents[0].items[0];
  U.record(p); U.prime();
  if (framed) U.prepareMark();
  const before = U.mark(p);
  via.x += 5; U.checkpoint(history, future, before); U.record(p, [{doc: p.documents[0], items: [via]}]);
  history[history.length - 1].hash += 1;
  const quiet = console.error, said = [];
  console.error = m => said.push(String(m));
  try {
    const was = U.stats().mismatch;
    U.jump(history, future, U.mark(p), -1);
    const atOnce = U.stats().mismatch - was;
    U.prepareMark();
    return {atOnce, after: U.stats().mismatch - was, said: said.length};
  } finally { console.error = quiet; }
}
assert.deepEqual(restoreCheck(false), {atOnce: 1, after: 1, said: 1}, "without frames the restore is checked at once");
assert.deepEqual(restoreCheck(true), {atOnce: 0, after: 1, said: 1}, "with frames it is checked in the next one");
// What was learned before the undo, or between it and the frame, is no difference from the state.
for (const framed of [false, true]) for (const late of [false, true]) {
  U.reset();
  const p = project(300), history = [], future = [], via = p.documents[0].items[0], quiet = console.error;
  const learn = () => U.learn(U.root(), () => { U.root().documents[0].pcbDrawing = {word: "w"}; }, {doc: U.root().documents[0], items: [], fields: ["pcbDrawing"]});
  U.record(p); U.prime();
  if (framed) U.prepareMark();
  const before = U.mark(p), was = U.stats().mismatch;
  via.x += 5; U.checkpoint(history, future, before); U.record(p, [{doc: p.documents[0], items: [via]}]);
  console.error = () => {};
  try {
    if (!late) learn();
    U.jump(history, future, U.mark(p), -1);
    if (late) learn();
    U.prepareMark();
  } finally { console.error = quiet; }
  assert.equal(U.stats().mismatch - was, 0, (framed ? "with" : "without") + " frames, learned " + (late ? "after" : "before") + " the undo");
}
// A change between the restore and the frame: the restored state can no longer be compared, and is not.
{
  U.reset();
  const p = project(300), history = [], future = [], via = p.documents[0].items[0];
  U.record(p); U.prime(); U.prepareMark();
  const before = U.mark(p);
  via.x += 5; U.checkpoint(history, future, before); U.record(p, [{doc: p.documents[0], items: [via]}]);
  U.jump(history, future, U.mark(p), -1);
  const q = U.root(), other = q.documents[0].items[1];
  other.points = other.points.map(x => [x[0] + 1, x[1]]); U.record(q, [{doc: q.documents[0], items: [other]}]);
  U.prepareMark();
  assert.equal(U.stats().mismatch, 0, "a restore followed by an edit before the frame is not reported");
}
// recordLater: the same random edits, undos and redos recorded at once and left for later, read back between them
// in random ways (a version, the recorded changes, a mark, an undo, the frame's settleLater, or nothing until the
// next edit): every reading is the same, and so are the hashes and the project at the end.
// (Each run with a store of its own: the journal's counts go on across a reset.)
const STORE = require.resolve(globalThis.UNDO_STORE_PATH || "../../app/kernel/transactions/undo-store.js");
function lazily(n, seed, later) {
  const kept = globalThis.WaffleUndoStore;
  delete require.cache[STORE]; require(STORE);
  const U = globalThis.WaffleUndoStore;
  globalThis.WaffleUndoStore = kept;
  let p = project(n);
  const r = rng(seed), history = [], future = [], board = () => p.documents[0], seen = [];
  U.record(p); U.prime();
  const pick = () => board().items[Math.floor(r() * board().items.length)];
  let made = 0;
  for (let step = 0; step < 220; step++) {
    const x = r();
    if (x < .1 && history.length) { if (U.jump(history, future, U.mark(p, {current: "b"}), -1)) { p = U.root(); U.touch(p, undefined, true); } }
    else if (x < .18 && future.length) { if (U.jump(history, future, U.mark(p, {current: "b"}), 1)) { p = U.root(); U.touch(p, undefined, true); } }
    else {
      const before = U.mark(p, {current: "b"}), y = r();
      let told;
      if (y < .4) { const i = pick(); if (i.kind === "via") i.x += 1; else i.points = i.points.map(q => [q[0] + 1, q[1]]); told = [{doc: board(), items: [i]}]; }
      else if (y < .6) { const i = {id: "z" + made++, kind: "via", x: r() * 9, y: 1, diameter: .6, drill: .3, net: ""}; board().items.push(i); told = [i]; }
      else if (y < .75) { const [i] = board().items.splice(Math.floor(r() * board().items.length), 1); told = [{doc: board(), items: [i]}]; }
      else if (y < .8) { board().name = "Board " + made++; told = [{doc: board(), items: [], fields: ["name"]}]; }
      else if (y < .85) { p.library.push({id: "e" + made++, name: "L"}); told = [{library: true}]; }
      else { const a = pick(), b = pick(); a.net = b.net = "M" + made++; told = [{doc: board(), items: [a, b]}]; }
      U.checkpoint(history, future, before);
      const hint = told.some(h => h.kind) ? [{doc: board(), items: told}] : told;
      if (later) U.recordLater(p, hint); else U.record(p, hint);
      // Nothing is left unrecorded for a reader, whichever way the edit was recorded.
      seen.push(U.unrecorded());
    }
    const z = r();
    if (z < .25) seen.push(JSON.stringify(U.documentVersions(board(), p)));
    else if (z < .45) seen.push(U.recordedChanges(board(), null)?.seq ?? null);
    else if (z < .55) { U.settleLater?.(); seen.push(U.stats().records); }
    else if (z < .65) seen.push(U.mark(p, {current: "b"}).hash);
    // (The counts read without settling: an edit left for later cannot have moved them.)
    else if (z < .8) seen.push(U.outer() + "/" + U.libraryVersion() + "/" + (U.root() === p));
  }
  U.sync(p);
  return {seen, hash: U.hash(true), project: JSON.stringify(p), records: U.stats().records};
}
for (const [n, seed] of [[300, 5], [3000, 9]]) {
  const now = lazily(n, seed, false), later = lazily(n, seed, true);
  assert.deepEqual(later.seen, now.seen, n + " objects, seed " + seed + ": every reading of an edit left for later is that of one recorded at once");
  assert.deepEqual([later.hash, later.records, later.project], [now.hash, now.records, now.project], n + " objects, seed " + seed + ": the same journal and project");
}

// The step limit: an edit's step is trimmed to it at once without frames, and in the frame after it (or before the
// next step or restore) with them; an undo before that frame restores the same state either way.
function steps(framed) {
  U.reset();
  const p = project(40), history = [], future = [], via = p.documents[0].items[0];
  U.record(p); U.prime();
  if (framed) U.prepareMark();
  for (let k = 0; k < 505; k++) { const before = U.mark(p); via.x += 1; U.checkpoint(history, future, before); U.record(p, [{doc: p.documents[0], items: [via]}]); }
  const pending = history.length;
  U.jump(history, future, U.mark(p), -1);
  const undone = history.length;
  U.prepareMark();
  return {pending, x: via.x, undone, settled: history.length};
}
assert.deepEqual(steps(false), {pending: 500, x: 504, undone: 499, settled: 499}, "without frames each step is trimmed at once");
assert.deepEqual(steps(true), {pending: 501, x: 504, undone: 499, settled: 499}, "with frames the step is trimmed in the frame after it, or before an undo that comes first");
console.log("PASS undo marks: " + checked + " kept hashes equal fresh ones; restores checked at once or in the frame; steps trimmed at once or in the frame; edits recorded later read as recorded at once");
