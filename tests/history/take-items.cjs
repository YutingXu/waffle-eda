"use strict";
// Waffle.takeItems (model.js) with journal placeOf() on lists of 40 and 3000 objects.
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh take-items).
const {ok, eq, deq, json, load, lcg} = require("../support/history-test.cjs"); load("model", "undo-store");
const U = WaffleUndoStore, J = WaffleJournal, A = Waffle; globalThis.ATRIUM_UNDO_VERIFY = "throw"; let spliced = 0, filtered = 0;
for (const [n, rounds, seed0] of [[40, 300, 11], [3000, 300, 7]]) {
  const rnd = lcg(seed0), doc = {id: "b1", kind: "pcb", name: "Board", items: Array.from({length: n}, (_, k) => ({id: "o" + k, kind: "via", x: k, y: 0}))};
  const project = {name: "Take", documents: [doc]}, history = [], future = [], states = [json(project)]; U.reset(); J.record(project); let serial = 0;
  const edit = (fn, hint) => { const b = U.mark(project); fn(); U.checkpoint(history, future, b, "Edit"); J.record(project, typeof hint === "function" ? hint() : hint); states.push(json(project)); };
  for (let r = 0; r < rounds; r++) {
    const op = rnd(10), items = doc.items;
    if (op < 2) {
      const add = Array.from({length: 1 + rnd(3)}, () => ({id: "n" + serial++, kind: "via", x: rnd(100), y: 1}));
      edit(() => { if (rnd(2)) items.push(...add); else items.splice(rnd(items.length + 1), 0, ...add); }, [{doc, items: add}]);
    } else if (op < 3 && items.length > 2) {
      const a = rnd(items.length), moved = items[a]; edit(() => { items.splice(a, 1); items.splice(rnd(items.length + 1), 0, moved); }, [{doc, items: [moved]}]);
    } else if (op < 4 && items.length) {
      const a = rnd(items.length), was = items[a], now = {...was, x: was.x + 1}; edit(() => { items[a] = now; }, [{doc, items: [was, now]}]);
    } else if (op < 5 && items.length > 2 && rnd(4) === 0) {
      const a = rnd(items.length), twin = {id: items[rnd(items.length)].id, kind: "via", x: -1, y: -1}; edit(() => { items.splice(a, 0, twin); }, [{doc, items: [twin]}]);
    } else if (items.length) {
      const ids = new Set(), many = rnd(8) === 0 ? 70 : 1 + rnd(5);
      for (let k = 0; k < many; k++) ids.add(items[rnd(items.length)].id); if (rnd(10) === 0) ids.add("missing" + r);
      const list = doc.items, first = rnd(3) === 0 ? {id: "m" + serial++, kind: "via", x: 0, y: 2} : null, firstAt = rnd(list.length + 1);
      const before = list.slice(); if (first) before.splice(firstAt, 0, first);
      const expect = before.filter(i => !ids.has(i.id)), gone = before.filter(i => ids.has(i.id)); let out;
      edit(() => { if (first) doc.items.splice(firstAt, 0, first); out = A.takeItems(doc, ids); }, () => [{doc, items: first ? [first, ...out] : out}]);
      eq(doc.items, list); deq([doc.items.map(i => i.id), out], [expect.map(i => i.id), gone]); ok(doc.items.every((i, k) => i === expect[k]) && out.every((i, k) => i === gone[k]));
      if (gone.length > 16) filtered++; else spliced++;
    }
    for (let k = 0; k < 3 && doc.items.length; k++) { const at = rnd(doc.items.length), p = J.placeOf(doc, doc.items[at]); ok(p === -1 || p === at); }
  }
  for (let k = states.length - 1; k > 0; k--) { ok(U.jump(history, future, U.mark(project), -1)); doc.items = J.root().documents[0].items; eq(json(J.root()), states[k - 1]); }
  for (let k = 1; k < states.length; k++) { U.jump(history, future, U.mark(J.root()), 1); eq(json(J.root()), states[k]); } eq(J.stats().missed, 0);
}
ok(spliced > 50 && filtered > 10); console.log("take-items: ok (" + spliced + " takes of a few, " + filtered + " of many)");
