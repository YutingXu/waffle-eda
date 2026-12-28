"use strict";
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/transactions/undo-store.js");

const A = Waffle, U = WaffleUndoStore, J = WaffleJournal;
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
  try { return J.documentItems(board, project); }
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
  J.record(project, {doc:board, items});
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
assert.equal(visits,0,"putting one back in the middle takes it where it is");
step(1); assert.equal(compare().byId.has(gone.id),false);
step(-1); compare();
assert.equal(visits,0,"and so do Redo and Undo again");
// A part taken out of the middle and put back: the parts stay in the list's order, read from the shadow's places.
const middle = parts[2];
edit(() => board.items.splice(board.items.indexOf(middle),1), [middle]);
assert.equal(compare().byId.has(middle.id),false);
step(-1); assert.deepEqual(compare().components.map(p => p.id), board.items.filter(i => i.kind === "part").map(p => p.id));
step(1); step(-1); compare();
assert.equal(visits,0,"a part put back in the middle is placed among the parts without reading the list");
// A part with a designator of its own added in the middle, and several objects put back at once.
const lone = {id:"lone",kind:"part",ref:"U77",def:"def",x:9,y:0};
edit(() => board.items.splice(1,0,lone), [lone]);
assert.equal(compare().components[1],lone,"added in the middle, in the list's order");
const several = [tracks[100], tracks[2000], parts[3], tracks[9]];
edit(() => { for (const x of several) board.items.splice(board.items.indexOf(x),1); }, several);
step(-1); compare(); step(1); compare(); step(-1); compare();
assert.equal(visits,0,"several objects put back in the middle");
// A label another object bears: the objects under it are in the list's order, put in it by their places.
const twin = {id:"twin",kind:"track",name:"Feed2",width:.2,layer:"Top",points:[[0,0],[1,1]]}, twin2 = {...twin, id:"twin2"}, twin3 = {...twin, id:"twin3"};
const sharing = () => [...compare().named.get("Feed2")], listed = () => board.items.filter(i => i.name === "Feed2").map(i => i.id);
edit(() => { board.items.splice(5,0,twin); board.items.push(twin2); }, [twin, twin2]);
edit(() => board.items.splice(3,0,twin3), [twin3]);
assert.deepEqual(sharing(), listed(), "added in the middle under a label others bear");
edit(() => board.items.splice(board.items.indexOf(twin),1), [twin]);
compare(); step(-1);
assert.deepEqual(sharing(), listed(), "put back under a label others bear");
step(1); step(-1); step(-1); step(1);
assert.deepEqual(sharing(), listed());
assert.equal(visits,0,"objects that share a label are put in order without reading the list");
// A track put in place of another under its id, and two tracks that change places: by id too.
const replaced = {...tracks[9], width: .3};
edit(() => { board.items[board.items.indexOf(tracks[9])] = replaced; }, [tracks[9], replaced]);
assert.equal(compare().byId.get(replaced.id),replaced);
edit(() => { const k = board.items.indexOf(tracks[20]); [board.items[k], board.items[k + 1]] = [board.items[k + 1], board.items[k]]; }, [tracks[20], tracks[21]]);
compare(); step(-1); compare(); step(-1); compare(); step(1); step(1); compare();
assert.equal(visits,0,"a replaced object and a change of places are followed by id");
visits = 0;
edit(() => { board.items = [...board.items.slice(1), board.items[0]]; }, []);
compare();
assert.equal(visits,board.items.length,"a new list in another order uses the full projection");
visits = 0;
J.touch(project, {doc:board, items:[parts[0]]});
assert.equal(J.documentItems(board,project),null,"the committed projection is withheld while an edit is unrecorded");
J.record(project);
compare();
// Seeded random edits through the journal: objects taken out and put in anywhere, labels given, shared and
// taken away, Undo and Redo. After every step the kept projection equals one read afresh.
{
  let seed = 4242;
  const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const pick = list => list[Math.floor(r() * list.length)], out = [];
  let uid = 0, walks = 0, steps = 0;
  const labels = ["R1", "R2", "U9", "Feed", "Feed2", "", undefined];
  const ops = [
    () => { const x = pick(board.items); edit(() => board.items.splice(board.items.indexOf(x), 1), [x]); out.push(x); },
    () => { const x = out.length && r() < .7 ? out.pop() : r() < .3 ? {id: "rp" + (++uid), kind: "part", ref: "Q" + uid, def: "def", x: 0, y: 0} : {id: "rt" + (++uid), kind: "track", width: .2, layer: "Top", points: [[0, 0], [1, 1]]};
      if (board.items.some(i => i.id === x.id)) return; edit(() => board.items.splice(Math.floor(r() * board.items.length), 0, x), [x]); },
    () => { const x = pick(board.items), k = x.kind === "part" ? "ref" : "name", v = pick(labels); edit(() => { if (v === undefined) delete x[k]; else x[k] = v; }, [x]); },
    () => { const x = pick(board.items); edit(() => { x.width = (x.width || .1) + .01; }, [x]); },
    () => { if (history.length) step(-1 - Math.floor(r() * Math.min(3, history.length - 1))); },
    () => { if (future.length) step(1); }];
  visits = 0;
  for (let k = 0; k < 400; k++) {
    pick(ops)();
    const before = visits;
    compare();
    if (visits !== before) walks++;
    steps++;
  }
  assert.ok(walks < steps / 4, "most steps are taken without reading the list (" + walks + " of " + steps + ")");
  console.log("  " + steps + " random steps, the list read in " + walks);
}
console.log("PASS dense document item projection, membership, ordering, and Undo/Redo");
