"use strict";
// Waffle.takeItems (model.js) takes objects off a document's list and keeps the list the same array: by
// the places the undo journal keeps (WaffleJournal.placeOf) when it places them all, else by one pass.
// Seeded random edits on lists of 40 and of 3000 objects (the journal indexes lists of 512 and more
// differently): objects added at the end and in the middle, moved, replaced, given an id another bears,
// and taken off by takeItems (a few, spliced out, and many, closed up), at times after an object the
// journal has not recorded was put in the middle; each edit recorded with the hint naming what it changed
// and verification on (the journal compares the whole project after each record and throws on a wrong
// declaration). After each removal the list must hold what a filter of the list before it holds, in the
// same order, and the objects returned must be those the filter left out, in list order; placeOf must
// answer an object's index or -1; undo and redo must restore each state.
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/transactions/undo-store.js");
const U = WaffleUndoStore, J = WaffleJournal, A = Waffle;
globalThis.ATRIUM_UNDO_VERIFY = "throw";
const json = v => JSON.stringify(v);
let spliced = 0, filtered = 0;
for (const [n, rounds, seed0] of [[40, 300, 11], [3000, 300, 7]]) {
  let seed = seed0;
  const rnd = k => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
  const doc = {id: "b1", kind: "pcb", name: "Board", items: Array.from({length: n}, (_, k) => ({id: "o" + k, kind: "via", x: k, y: 0}))};
  const project = {name: "Take", documents: [doc]}, history = [], future = [], states = [json(project)];
  U.reset(); J.record(project);
  let serial = 0;
  const everTwin = new Set();
  const edit = (fn, hint) => { const before = U.mark(project); fn(); U.checkpoint(history, future, before, "Edit"); J.record(project, hint); states.push(json(project)); };
  for (let r = 0; r < rounds; r++) {
    const op = rnd(10), items = doc.items;
    if (op < 2) {
      const add = Array.from({length: 1 + rnd(3)}, () => ({id: "n" + serial++, kind: "via", x: rnd(100), y: 1}));
      edit(() => { if (rnd(2)) items.push(...add); else items.splice(rnd(items.length + 1), 0, ...add); }, [{doc, items: add}]);
    } else if (op < 3 && items.length > 2) {
      const a = rnd(items.length), moved = items[a];
      edit(() => { items.splice(a, 1); items.splice(rnd(items.length + 1), 0, moved); }, [{doc, items: [moved]}]);
    } else if (op < 4 && items.length) {
      const a = rnd(items.length), was = items[a], now = {...was, x: was.x + 1};
      edit(() => { items[a] = now; }, [{doc, items: [was, now]}]);
    } else if (op < 5 && items.length > 2 && rnd(4) === 0) {
      // An object under an id another bears: a pass then takes both.
      const a = rnd(items.length), twin = {id: items[rnd(items.length)].id, kind: "via", x: -1, y: -1};
      everTwin.add(twin.id);
      edit(() => { items.splice(a, 0, twin); }, [{doc, items: [twin]}]);
    } else if (items.length) {
      const ids = new Set(), many = rnd(8) === 0 ? 70 : 1 + rnd(5);
      for (let k = 0; k < many; k++) ids.add(items[rnd(items.length)].id);
      if (rnd(10) === 0) ids.add("missing" + r);
      // Sometimes the same edit first puts an object in the middle of the list, which the journal has not
      // recorded when the objects are taken: the places it keeps are then off by one after it.
      const list = doc.items, first = rnd(3) === 0 ? {id: "m" + serial++, kind: "via", x: 0, y: 2} : null, firstAt = rnd(list.length + 1);
      const before = list.slice();
      if (first) before.splice(firstAt, 0, first);
      const expect = before.filter(i => !ids.has(i.id)), gone = before.filter(i => ids.has(i.id));
      let out;
      edit(() => { if (first) doc.items.splice(firstAt, 0, first); out = A.takeItems(doc, ids); }, () => [{doc, items: first ? [first, ...out] : out}]);
      assert.deepEqual(doc.items.map(i => i.id), expect.map(i => i.id), "the list without them, in order");
      assert.ok(doc.items.every((i, k) => i === expect[k]), "the same objects");
      assert.deepEqual(out, gone, "the objects taken, in list order");
      assert.equal(doc.items, list, "the list stays the same array");
      if (gone.length > 16) filtered++; else spliced++;
    }
    // placeOf answers the journal's places, or -1.
    for (let k = 0; k < 3 && doc.items.length; k++) {
      const at = rnd(doc.items.length), item = doc.items[at], p = J.placeOf(doc, item);
      assert.ok(p === -1 || p === at, "placeOf is the object's index or -1");
    }
  }
  for (let k = states.length - 1; k > 0; k--) { const t = U.jump(history, future, U.mark(project), -1); assert.ok(t); doc.items = J.root().documents[0].items; assert.equal(json(J.root()), states[k - 1], "undo to " + (k - 1)); }
  for (let k = 1; k < states.length; k++) { U.jump(history, future, U.mark(J.root()), 1); assert.equal(json(J.root()), states[k], "redo to " + k); }
  assert.equal(J.stats().missed, 0);
}
assert.ok(spliced > 50 && filtered > 10, "a few and many were taken: " + spliced + " and " + filtered);
console.log("take-items: ok (" + spliced + " takes of a few, " + filtered + " of many)");
