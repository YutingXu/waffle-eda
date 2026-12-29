"use strict";
// Saved moments of the undo journal (undo-store.js savedMark, savedChanges, savedView): the document
// tabs keep the last clean moment as one and ask the journal which documents changed since and what a
// document held then, instead of keeping each document's JSON. Seeded random edits, undo, redo, moves
// to alternate branches and documents that come and go, on a board of a few objects and on one of
// thousands (the journal indexes lists of 512 and more differently), checked against whole-document
// snapshots taken at the moment: every document that differs is named and no other (an edit put back
// by hand, an object replaced by an equal one), the journal reads each document as the snapshot holds it, and a moment the journal no
// longer holds reads as unknown, never as another state.
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh undo-saved-moment).
const assert = require("node:assert/strict");
let budgetMB = 64;
require("../../app/kernel/trace/kernel-host.js");
globalThis.WafflePref = {get: (k, d) => k === "history.undoBudgetMB" ? budgetMB : d};
globalThis.WaffleKernelHost.provide("prefs", globalThis.WafflePref);
require(require("../support/app-source-paths.cjs").appFile("undo-store.js"));
const U = WaffleUndoStore, J = WaffleJournal, json = x => JSON.stringify(x);
const rng = seed => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };

function project(n) {
  const items = [];
  for (let i = 0; i < n; i++) items.push(i % 4 ? {id: "t" + i, kind: "track", layer: "Top", width: .2, net: "N" + (i % 9), points: [[i, 0], [i + 1, 1]]} : {id: "v" + i, kind: "via", x: i, y: 1, net: "N" + (i % 9)});
  return {name: "Moments", library: [{id: "d1", pins: [1, 2]}],
    documents: [{id: "b", kind: "pcb", name: "Board", grid: .5, items, pcbDrawing: {annotations: {}}},
      {id: "s", kind: "schematic", name: "Sheet", items: [{id: "w1", kind: "wire", points: [[0, 0], [1, 0]]}, {id: "l1", kind: "label", text: "A"}]}]};
}
const snapshot = p => new Map(p.documents.map(d => [d.id, json(d)]));

function run(n, steps, seed, label, {inPlace = false} = {}) {
  const r = rng(seed), pick = a => a[Math.floor(r() * a.length)];
  let p = project(n), uid = 0;
  U.reset(); J.touch(p); J.sync(p);
  const history = [], future = [];
  const doc = id => p.documents.find(d => d.id === id);
  // A step the way editor.js makes one: the mark before it, the edit, its declaration.
  const edit = (fn, name) => { const before = U.mark(p); const hint = fn(); U.checkpoint(history, future, before, name); J.record(p, hint); };
  const go = (n, tip) => { const here = U.mark(p); const t = tip ? U.adopt(history, future, here, tip) : U.jump(history, future, here, n); if (t) { J.touch(p, undefined, true); J.sync(); } return t; };
  const ops = [
    ["move", () => { const d = doc(pick(["b", "b", "s"])), i = pick(d.items); if (i.points) i.points = i.points.map(q => [q[0] + 1, q[1]]); else i.x = (i.x ?? 0) + 1; return {doc: d, items: [i]}; }],
    ["move back", () => { const d = doc("b"), i = pick(d.items); if (i.points) i.points = i.points.map(q => [q[0] - 1, q[1]]); else i.x = (i.x ?? 0) - 1; return {doc: d, items: [i]}; }],
    ["rename", () => { const d = doc(pick(["b", "s"])); d.name = d.name === "Board" ? "Board 2" : d.name === "Board 2" ? "Board" : d.name + "!"; return {doc: d, fields: ["name"]}; }],
    ["grid", () => { const d = doc("b"); d.grid = d.grid === .5 ? 1 : .5; return {doc: d, fields: ["grid"]}; }],
    ...(inPlace ? [] : [
      ["add", () => { const d = doc(pick(["b", "s"])), v = {id: "n" + ++uid, kind: "via", x: uid, y: 2}; d.items.splice(Math.floor(r() * (d.items.length + 1)), 0, v); return {doc: d, items: [v]}; }],
      ["remove", () => { const d = doc(pick(["b", "s"])); if (d.items.length < 2) return null; const i = pick(d.items); d.items.splice(d.items.indexOf(i), 1); return {doc: d, items: [i]}; }],
      ["replace", () => { const d = doc("b"), k = Math.floor(r() * d.items.length), was = d.items[k], now = {...was, note: "r" + ++uid}; d.items[k] = now; return {doc: d, items: [was, now]}; }],
      ["a document comes", () => { if (p.documents.length > 3) return null; p.documents.push({id: "x" + ++uid, kind: "drawing", name: "Extra", items: [{id: "q" + uid, kind: "note"}]}); return undefined; }],
      ["a document goes", () => { if (p.documents.length < 3) return null; p.documents.splice(2, 1); return undefined; }]])];
  let saved = null, checked = 0, unknown = 0, reads = 0;
  const check = where => {
    const changed = U.savedChanges(saved.mark);
    if (!changed) { unknown++; assert.equal(U.savedView(saved.mark), null, where + ": a moment the journal cannot reach is not read"); return; }
    const now = snapshot(p);
    for (const [id, text] of saved.docs) {
      const differs = now.get(id) !== text;
      if (differs) assert.ok(changed.has(id), where + ": " + id + " changed since the saved moment and is named");
      else assert.ok(!changed.has(id), where + ": " + id + " is unchanged since the saved moment and is not named");
    }
    for (const id of now.keys()) if (!saved.docs.has(id)) assert.ok(changed.has(id), where + ": " + id + " came since the saved moment and is named");
    const view = U.savedView(saved.mark);
    assert.ok(view, where + ": the journal reads the saved moment");
    for (const [id, text] of saved.docs) assert.equal(json(view.doc(id)), text, where + ": " + id + " reads as it was at the saved moment");
    for (const id of now.keys()) if (!saved.docs.has(id)) assert.equal(view.doc(id), null, where + ": " + id + " was not there at the saved moment");
    checked++; reads++;
  };
  const take = () => {
    saved = {mark: U.savedMark(p), docs: snapshot(p)};
    // Nothing changed yet: each document reads as the live object, with nothing copied.
    for (const d of p.documents) assert.equal(U.savedView(saved.mark).doc(d.id), d, label + ": at the moment, " + d.id + " is the live document");
    assert.equal(U.savedChanges(saved.mark).size, 0, label + ": at the moment, nothing changed");
  };
  take();
  for (let k = 0; k < steps; k++) {
    const x = r();
    if (x < .12 && history.length) go(-1 - Math.floor(r() * 3));
    else if (x < .2 && future.length) go(1 + Math.floor(r() * 2));
    else if (x < .24 && U.branches().length) { const b = pick(U.branches()); go(0, pick(b.trees)); }
    else { const [name, apply] = pick(ops); const before = U.mark(p); const hint = apply(); if (hint === null) continue; U.checkpoint(history, future, before, name); J.record(p, hint); }
    if (r() < .08) take();
    check(label + ", step " + k);
  }
  // (no steps are dropped here and the branches stay within the eight kept: every moment is held)
  assert.equal(unknown, 0, label + ": every moment is read");
  console.log("ok - " + label + ": " + checked + " checks against snapshots, " + unknown + " moments no longer held");
  U.reset();
}
run(6, 400, 3, "a few objects");
run(6, 300, 5, "a few objects, edits in place only", {inPlace: true});
run(1200, 200, 9, "thousands of objects");

// A moment from before a reset, or of another project, is not read; nor is one whose steps were dropped.
{
  const p = project(4);
  U.reset(); J.touch(p); J.sync(p);
  const m = U.savedMark(p);
  U.reset(); J.touch(p); J.sync(p);
  assert.equal(U.savedChanges(m), null, "a moment from before a reset is unknown");
  assert.equal(U.savedView(m), null);
  const history = [], future = [], m2 = U.savedMark(p);
  budgetMB = 4;
  const big = "x".repeat(600000);
  for (let k = 0; k < 20; k++) { const before = U.mark(p); p.documents[0].items[0].note = big + k; U.checkpoint(history, future, before, "big"); J.record(p, {doc: p.documents[0], items: [p.documents[0].items[0]]}); }
  assert.ok(history.length < 20, "the budget dropped steps");
  assert.equal(U.savedChanges(m2), null, "a moment whose steps were dropped is unknown");
  // A moment is read exactly while the history still reaches it, also when the steps dropped end where
  // it is (each step here is large enough that the budget drops one at a time).
  const marks = [], half = "y".repeat(300000);
  let heldAt = 0;
  for (let k = 0; k < 24; k++) {
    const before = U.mark(p); p.documents[0].items[1].note = half + k; U.checkpoint(history, future, before, "note"); J.record(p, {doc: p.documents[0], items: [p.documents[0].items[1]]});
    marks.push({mark: U.savedMark(p), docs: snapshot(p)});
    for (const m of marks) {
      const held = m.mark.pos >= history[0].pos, changed = U.savedChanges(m.mark);
      assert.equal(changed !== null, held, "a moment is read while the history reaches it (" + m.mark.pos + ", oldest " + history[0].pos + ")");
      if (held && m.mark.pos === history[0].pos) { heldAt++; assert.equal(json(U.savedView(m.mark).doc("b")), m.docs.get("b")); }
    }
  }
  assert.ok(heldAt > 4, "moments where the dropped steps end are tested (" + heldAt + ")");
  // A moment after the dropped steps is still read.
  const m3 = U.savedMark(p), before = U.mark(p);
  p.documents[1].name = "Renamed"; U.checkpoint(history, future, before, "rename"); J.record(p, {doc: p.documents[1], fields: ["name"]});
  assert.deepEqual([...U.savedChanges(m3)], ["s"]);
  assert.equal(U.savedView(m3).doc("s").name, "Sheet");
  budgetMB = 64; U.reset();
  console.log("ok - moments from before a reset or before dropped steps read as unknown");
}
console.log("PASS saved moments: the journal names what changed since a moment and reads it as it was");
