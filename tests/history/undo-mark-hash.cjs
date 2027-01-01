"use strict";
// Mark hashes, framed restore checks, recordLater parity, and step-limit trimming.
const H = require("../support/history-test.cjs"), {ok, eq, deq, json, mulberry, makeBoard} = H; globalThis.ATRIUM_UNDO_VERIFY = false;
const {U, J} = H.loadUndo(64), STORE = require.resolve(globalThis.UNDO_STORE_PATH || H.appFile("undo-store.js")), JOURNAL = require.resolve(H.appFile("journal.js"));
let serial = 0, checked = 0;
function walkRandom(U0, J0, n, seed, steps, {later = null} = {}) {
  let p = makeBoard(n, "simple"), made = 0;
  const r = mulberry(seed), h = [], f = [], board = () => p.documents[0], mark = () => U0.mark(p, {current: "b"}), seen = [];
  J0.record(p); U0.prime(); const pick = () => board().items[Math.floor(r() * board().items.length)];
  const stepJump = dir => { if (U0.jump(h, f, mark(), dir)) { p = J0.root(); J0.touch(p, undefined, true); } };
  const via = (pfx, x) => ({id: pfx + (later === null ? serial++ : made++), kind: "via", x, y: 1, diameter: .6, drill: .3, net: ""});
  const mv = i => { if (i.kind === "via") i.x += 1; else i.points = i.points.map(q => [q[0] + 1, q[1]]); return [i]; };
  for (let step = 0; step < steps; step++) {
    const x = r(), uCut = later === null ? .15 : .1, rCut = later === null ? .25 : .18;
    if (x < uCut && h.length) stepJump(-1); else if (x < rCut && f.length) stepJump(1);
    else {
      const b = mark(), y = r(); let told;
      if (later === null) {
        const edits = [() => mv(pick()), () => { const i = via("n", r() * 9); board().items.push(i); return [i]; },
          () => [board().items.splice(Math.floor(r() * board().items.length), 1)[0]], () => { board().name = "Board " + serial++; return [{doc: board(), items: [], fields: ["name"]}]; },
          () => { p.rules = {clearance: Math.round(r() * 100) / 100}; return [{fields: ["rules"]}]; }, () => { p.library.push({id: "d" + serial++, name: "C"}); return [{library: true}]; }];
        told = edits[Math.floor(y * edits.length)]();
      } else if (y < .4) told = [{doc: board(), items: mv(pick())}];
      else if (y < .6) { const i = via("z", r() * 9); board().items.push(i); told = [i]; }
      else if (y < .75) told = [{doc: board(), items: [board().items.splice(Math.floor(r() * board().items.length), 1)[0]]}];
      else if (y < .8) { board().name = "Board " + made++; told = [{doc: board(), items: [], fields: ["name"]}]; }
      else if (y < .85) { p.library.push({id: "e" + made++, name: "L"}); told = [{library: true}]; }
      else { const a = pick(), b2 = pick(); a.net = b2.net = "M" + made++; told = [{doc: board(), items: [a, b2]}]; }
      U0.checkpoint(h, f, b); (later ? J0.recordLater : J0.record)(p, told.some(t => t.kind) ? [{doc: board(), items: told}] : told);
      if (later !== null) seen.push(J0.unrecorded());
    }
    if (later === null) {
      if (r() < .6) U0.prepareMark();
      if (r() < .5) { const kept = mark().hash, fresh = J0.hash(true); ok(kept != null && kept === fresh); checked++; }
    } else {
      const z = r();
      if (z < .25) seen.push(json(J0.documentVersions(board(), p))); else if (z < .45) seen.push(J0.recordedChanges(board(), null)?.seq ?? null);
      else if (z < .55) { J0.settleLater?.(); seen.push(U0.stats().records); } else if (z < .65) seen.push(mark().hash);
      else if (z < .8) seen.push(J0.outer() + "/" + J0.libraryVersion() + "/" + (J0.root() === p));
    }
  }
  if (later === null) eq(U0.stats().mismatch, 0);
  else { J0.sync(p); return {seen, hash: J0.hash(true), project: json(p), records: U0.stats().records}; }
}
for (const [n, seed] of [[300, 1], [300, 7], [3000, 3], [3000, 11]]) { U.reset(); walkRandom(U, J, n, seed, 160); }
const restoreCheck = framed => {
  U.reset(); const p = makeBoard(300, "simple"), h = [], f = [], via = p.documents[0].items[0]; J.record(p); U.prime(); if (framed) U.prepareMark();
  const b = U.mark(p); via.x += 5; U.checkpoint(h, f, b); J.record(p, [{doc: p.documents[0], items: [via]}]); h.at(-1).hash += 1;
  const quiet = console.error, said = []; console.error = m => said.push(String(m));
  try { const was = U.stats().mismatch; U.jump(h, f, U.mark(p), -1); const atOnce = U.stats().mismatch - was; U.prepareMark(); return {atOnce, after: U.stats().mismatch - was, said: said.length}; }
  finally { console.error = quiet; }
};
deq([restoreCheck(false), restoreCheck(true)], [{atOnce: 1, after: 1, said: 1}, {atOnce: 0, after: 1, said: 1}]);
{
  U.reset(); const p = makeBoard(300, "simple"), h = [], f = [], via = p.documents[0].items[0]; J.record(p); U.prime(); U.prepareMark();
  const b = U.mark(p); via.x += 5; U.checkpoint(h, f, b); J.record(p, [{doc: p.documents[0], items: [via]}]); U.jump(h, f, U.mark(p), -1);
  const q = J.root(), oth = q.documents[0].items[1]; oth.points = oth.points.map(x => [x[0] + 1, x[1]]); J.record(q, [{doc: q.documents[0], items: [oth]}]); U.prepareMark(); eq(U.stats().mismatch, 0);
}
const lazily = (n, seed, later) => {
  const kept = [globalThis.WaffleJournal, globalThis.WaffleUndoStore]; delete require.cache[STORE]; delete require.cache[JOURNAL]; require(JOURNAL); require(STORE);
  const U2 = globalThis.WaffleUndoStore, J2 = globalThis.WaffleJournal; [globalThis.WaffleJournal, globalThis.WaffleUndoStore] = kept; WaffleKernelHost.provide("journal", kept[0]);
  return walkRandom(U2, J2, n, seed, 220, {later});
};
for (const [n, seed] of [[300, 5], [3000, 9]]) deq(lazily(n, seed, true), lazily(n, seed, false));
const steps = framed => {
  U.reset(); const p = makeBoard(40, "simple"), h = [], f = [], via = p.documents[0].items[0]; J.record(p); U.prime(); if (framed) U.prepareMark();
  for (let k = 0; k < 505; k++) { const b = U.mark(p); via.x += 1; U.checkpoint(h, f, b); J.record(p, [{doc: p.documents[0], items: [via]}]); }
  const pending = h.length; U.jump(h, f, U.mark(p), -1); const undone = h.length; U.prepareMark(); return {pending, x: via.x, undone, settled: h.length};
};
deq([steps(false), steps(true)], [{pending: 500, x: 504, undone: 499, settled: 499}, {pending: 501, x: 504, undone: 499, settled: 499}]);
console.log("PASS undo marks: " + checked + " kept hashes");
