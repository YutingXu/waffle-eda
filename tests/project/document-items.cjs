"use strict";
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/transactions/undo-store.js");

const A = Waffle, U = WaffleUndoStore;
const project = A.project("Dense document items"), board = project.documents.find(d => d.kind === "pcb");
const tracks = Array.from({length: 25596}, (_, i) => ({id: "track-" + i, kind: "track", width: .2, layer: "Top", points: [[i,0],[i,1]]}));
const parts = Array.from({length: 4}, (_, i) => ({id: "part-" + i, kind: "part", ref: "R" + i, def: "def", x: i, y: 0}));
board.items.push(...parts, ...tracks);
const meta = {current: board.id}, history = [], future = [];
U.mark(project, meta);

let visits = 0;
function projectItems() {
  const items = board.items, iterator = items[Symbol.iterator];
  Object.defineProperty(items, Symbol.iterator, {configurable:true, value() {
    visits += this.length;
    return iterator.call(this);
  }});
  try { return U.documentItems(board, project); }
  finally { delete items[Symbol.iterator]; }
}
function compare() {
  const expected = new Map(), matches = new Map();
  board.items.forEach(item => {
    expected.set(item.kind, (expected.get(item.kind) || 0) + 1);
    matches.set(item.id,item);
  });
  const view = projectItems();
  assert.ok(view);
  assert.deepEqual(new Map([...view.counts].filter(([,n]) => n > 0)), expected);
  assert.deepEqual(view.byId, matches);
  assert.deepEqual(view.components, board.items.filter(item => item.kind === "part"));
  // named: the ids of the items that bear a designator or a name, by it.
  const named = new Map();
  for (const item of board.items) for (const label of [item.ref, item.name]) if (typeof label === "string" && label) {
    if (!named.has(label)) named.set(label, new Set());
    named.get(label).add(item.id);
  }
  assert.deepEqual(new Map([...view.named].map(([label, ids]) => [label, new Set(ids)])), named);
  return view;
}
function edit(fn, items = []) {
  const before = U.mark(project, meta);
  fn();
  U.checkpoint(history, future, before);
  U.record(project, {doc:board, items});
}
function step(direction) {
  assert.ok(U.jump(history, future, U.mark(project,meta), direction));
}

const first = compare(), originalParts = first.components;
assert.equal(visits, 25600);
visits = 0;
for (let i = 0; i < 12; i++) {
  edit(() => { tracks[0].points[1][1] += .05; }, [tracks[0]]);
  const current = compare();
  assert.equal(current.components,originalParts,"same components after a track reshape");
}
assert.equal(visits,0,"settled track reshapes never walk the document");
const beforePartEdit = projectItems().components;
edit(() => { parts[1].ref = "R1X"; }, [parts[1]]);
assert.notEqual(compare().components,beforePartEdit);
step(-1); assert.equal(compare().components[1].ref,"R1");
step(1); assert.equal(compare().components[1].ref,"R1X");
// A name given, shared and taken away again.
edit(() => { tracks[0].name = "R1X"; tracks[1].name = "Feed"; }, [tracks[0], tracks[1]]);
assert.deepEqual([...compare().named.get("R1X")].sort(), [parts[1].id, tracks[0].id].sort());
edit(() => { delete tracks[0].name; parts[1].ref = "R1Y"; }, [tracks[0], parts[1]]);
assert.equal(compare().named.has("R1X"), false);
step(-1); assert.equal(compare().named.get("R1X").size, 2);
step(1); step(-1); step(-1); assert.equal(compare().named.has("Feed"), false);
step(1); step(1); compare();
assert.equal(visits,0,"part updates are journal patches through Undo and Redo");

const addition = {id:"added",kind:"part",ref:"R0",def:"def",x:5,y:0};
edit(() => board.items.push(addition), [addition]);
assert.equal(compare().components.at(-1),addition);
step(-1); assert.equal(compare().byId.has(addition.id),false);
step(1); assert.equal(compare().components.at(-1),addition);
assert.equal(visits,0,"append and removal preserve item order without an item walk");

edit(() => board.items.splice(2,0,board.items.pop()), [addition]);
assert.equal(compare().components[2],addition,"middle insertion uses true document order");
assert.equal(visits,board.items.length,"ambiguous reordering uses the full projection");
visits = 0;
// A replaced item list is in the journal like any other change.
edit(() => { board.items = [...board.items]; }, [addition]);
compare();
assert.equal(visits,0,"a new list of the same items in the same order changes nothing");
const gone = tracks[7];
edit(() => { board.items = board.items.filter(item => item !== gone); }, [gone]);
assert.equal(compare().byId.has(gone.id),false);
assert.equal(visits,0,"a filter that takes items out reads as their removal");
step(-1); assert.equal(compare().byId.get(gone.id),gone);
assert.equal(visits,0,"an object that is not a part put back in the middle is followed by its id");
// A track put in place of another under its id, and two tracks that change places: by id too.
const replaced = {...tracks[9], width: .3};
edit(() => { board.items[board.items.indexOf(tracks[9])] = replaced; }, [tracks[9], replaced]);
assert.equal(compare().byId.get(replaced.id),replaced);
edit(() => { const k = board.items.indexOf(tracks[20]); [board.items[k], board.items[k + 1]] = [board.items[k + 1], board.items[k]]; }, [tracks[20], tracks[21]]);
compare(); step(-1); compare(); step(-1); compare(); step(1); step(1); compare();
assert.equal(visits,0,"a replaced object and a change of places are followed by id");
// A part put back in the middle of the list (Undo of its removal) is projected afresh: the parts keep the list's order.
edit(() => { board.items.splice(board.items.indexOf(parts[2]), 1); }, [parts[2]]);
compare(); step(-1);
assert.ok(compare().components.includes(parts[2]));
assert.equal(visits,board.items.length,"a part put back in the middle uses the full projection");
visits = 0;
visits = 0;
edit(() => { board.items = [...board.items.slice(1), board.items[0]]; }, []);
compare();
assert.equal(visits,board.items.length,"a new list in another order uses the full projection");
visits = 0;
U.touch(project, {doc:board, items:[parts[0]]});
assert.equal(U.documentItems(board,project),null,"the committed projection is withheld while an edit is unrecorded");
U.record(project);
compare();
console.log("PASS dense document item projection, membership, ordering, and Undo/Redo");
