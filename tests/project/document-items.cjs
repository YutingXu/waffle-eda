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
// Bulk 5,000-object edit, Undo, and Redo stay incremental without triggering a journal gap or full list walk.
{
  const bulk = board.items.filter(i => i.kind === "track").slice(0, 5000);
  assert.equal(bulk.length, 5000);
  compare();
  visits = 0;
  const outer0 = J.outer(), lib0 = J.libraryVersion();
  for (let round = 0; round < 2; round++) {
    const seq0 = J.recordedChanges(board, null).seq;
    edit(() => { for (const t of bulk) t.width = +(t.width + .05).toFixed(4); }, bulk);
    const chEdit = J.recordedChanges(board, seq0), sdEdit = J.recordedSides(board, seq0);
    assert.equal(chEdit.ids?.size, 5000, "5k bulk edit stays within recordedChanges default limit");
    assert.equal(sdEdit.sides?.length, 5000, "5k bulk edit stays within recordedSides default limit");
    compare();
    const seq1 = chEdit.seq;
    step(-1);
    const chUndo = J.recordedChanges(board, seq1), sdUndo = J.recordedSides(board, seq1);
    assert.equal(chUndo.ids?.size, 5000, "5k bulk undo stays incremental");
    assert.equal(sdUndo.sides?.length, 5000, "5k bulk undo sides stay incremental");
    compare();
    const seq2 = chUndo.seq;
    step(1);
    const chRedo = J.recordedChanges(board, seq2), sdRedo = J.recordedSides(board, seq2);
    assert.equal(chRedo.ids?.size, 5000, "5k bulk redo stays incremental");
    assert.equal(sdRedo.sides?.length, 5000, "5k bulk redo sides stay incremental");
    compare();
  }
  assert.equal(visits, 0, "5k bulk edit/undo/redo never falls back to a full documentItems walk");
  assert.equal(J.outer(), outer0, "sliding jlog window never triggers a false outer gap");
  assert.equal(J.libraryVersion(), lib0, "sliding jlog window never invalidates libraryVersion");
}
// Regressions for oldKindsOf/updateProjection, escaped IDs, nested "kind" fields, duplicate IDs, and placeOf.
{
  // B1(a): kind change + Undo (and two kind changes returning to original) without an intermediate documentItems() read.
  compare();
  const target = tracks[10];
  edit(() => { target.kind = "via"; }, [target]);
  step(-1);
  compare();
  edit(() => { target.kind = "via"; }, [target]);
  edit(() => { target.kind = "pad"; }, [target]);
  edit(() => { target.kind = "track"; }, [target]);
  compare();

  // B1(b): item added after since, then kind-changed or renamed before documentItems() is read.
  const added1 = {id: "new-kind-change", kind: "via", x: 1, y: 2};
  const added2 = {id: "new-rename-a", kind: "via", x: 3, y: 4};
  edit(() => { board.items.push(added1, added2); }, [added1, added2]);
  edit(() => { added1.kind = "track"; added2.id = "new-rename-b"; added2.kind = "pad"; }, [added1, added2]);
  compare();
  edit(() => { board.items = board.items.filter(i => i !== added1 && i !== added2); }, [added1, added2]);
  compare();

  // B2: renaming an item with an escaped backslash id ("a\\" -> "a\\\\").
  const esc = {id: "a\\", kind: "via", x: 9, y: 9};
  edit(() => { board.items.push(esc); }, [esc]);
  compare();
  const seqEsc = J.recordedChanges(board, null).seq;
  edit(() => { esc.id = "a\\\\"; }, [esc]);
  const chEsc = J.recordedChanges(board, seqEsc);
  assert.ok(chEsc.ids.has("a\\") && chEsc.ids.has("a\\\\"), "escaped id rename records both old and new ids");
  const viewEsc = compare();
  assert.equal(viewEsc.byId.has("a\\"), false);
  assert.equal(viewEsc.byId.get("a\\\\"), esc);
  edit(() => { board.items.splice(board.items.indexOf(esc), 1); }, [esc]);
  compare();

  // B3: nested "kind":"..." with non-string top-level kind must not confuse kindOfVal().
  const partsBefore = compare().counts.get("part");
  const nested = {id: "nested-kind-1", kind: null, sub: {kind: "part"}};
  edit(() => { board.items.push(nested); }, [nested]);
  assert.equal(projectItems().counts.get("part"), partsBefore);
  edit(() => { nested.kind = "track"; }, [nested]);
  assert.equal(compare().counts.get("part"), partsBefore, "nested sub.kind must not decrement part count");
  edit(() => { board.items.splice(board.items.indexOf(nested), 1); }, [nested]);
  compare();

  // B1(c) & Polish 1: full rebuild with duplicate IDs keeps counts consistent with byId,
  // and placeOf(doc, obj) stays consistent before and after string-id placeOf(doc, "dup").
  const p2 = A.project("Duplicate IDs"), b2 = p2.documents.find(d => d.kind === "pcb");
  const d1 = {id: "dup", kind: "via", x: 1, y: 1}, d2 = {id: "dup", kind: "track", width: .2, layer: "Top", points: [[0, 0], [1, 0]]};
  b2.items.push(d1, d2);
  U.reset(); J.touch(p2); J.sync(p2);
  const v2 = J.documentItems(b2, p2);
  assert.equal(v2.byId.size, 1);
  assert.equal(v2.byId.get("dup"), d2);
  assert.deepEqual(new Map([...v2.counts].filter(([, n]) => n > 0)), new Map([["track", 1]]), "duplicate ids are not double-counted in counts");
  assert.equal(J.placeOf(b2, d1), 0, "placeOf by object ref before string-id lookup");
  assert.equal(J.placeOf(b2, d2), 1, "placeOf by object ref before string-id lookup");
  assert.equal(J.placeOf(b2, "dup"), -1, "placeOf by ambiguous string id returns -1");
  assert.equal(J.placeOf(b2, d1), 0, "placeOf by object ref stays consistent after string-id lookup");
  assert.equal(J.placeOf(b2, d2), 1, "placeOf by object ref stays consistent after string-id lookup");

  // Compressed shadow blocks (ValBank >= 256 items): Unicode & lone surrogate round-trip through prime() LZ4 + Undo/Redo.
  const p3 = A.project("ValBank LZ4"), b3 = p3.documents.find(d => d.kind === "pcb");
  for (let i = 0; i < 300; i++) {
    b3.items.push({id: "u" + i, kind: "label", x: i, y: i, text: i === 150 ? "Ω ↔ \ud800 lone" : "L" + i, ...(i === 200 ? {locked: true} : null)});
  }
  U.reset(); J.touch(p3); J.sync(p3);
  // Trigger idle LZ4 block compression via prime/hash.
  const h0 = J.hash(p3);
  assert.equal(J.elementText(b3, b3.items[150], 150), JSON.stringify(b3.items[150]), "UTF-16 + lone surrogate reads back bit-exact from LZ4 block");
  const hist3 = [], fut3 = [];
  const before3 = U.mark(p3);
  b3.items[150].text = "changed";
  J.record(p3, {doc: b3, items: [b3.items[150]]});
  U.checkpoint(hist3, fut3, before3, "edit surrogate");
  assert.ok(U.jump(hist3, fut3, U.mark(p3), -1), "undo restores surrogate item");
  assert.equal(b3.items[150].text, "Ω ↔ \ud800 lone", "lone surrogate preserved across LZ4 block + undo");
  assert.equal(J.hash(p3), h0, "root hash matches after LZ4 block undo");

  // Blocker 1: Undo/Redo patch() when keys change on packed-points items (both packed & unpacked at undo).
  require("../../app/kernel/model/packed-board.js");
  const PB = globalThis.WafflePackedBoard;
  const pPack = A.project("PackedPatch"), bPack = pPack.documents.find(d => d.kind === "pcb");
  bPack.items.push(
    {id: "pt0", kind: "track", layer: "Top", width: 0.2, points: [[1, 2], [3, 4]]},
    {id: "pt1", kind: "track", layer: "Top", width: 0.2, points: [[5, 6], [7, 8]]}
  );
  PB.packPoints(bPack.items, {fresh: true, minPoints: 1});
  U.reset(); J.touch(pPack); J.sync(pPack);
  const hPack = [], fPack = [], mPack0 = U.mark(pPack);
  bPack.items[0].points = [[10, 20], [30, 40]];
  bPack.items[0].locked = true; // adds a key so patch() deletes & rewrites keys on Undo
  bPack.items[1].points = [[50, 60], [70, 80]];
  bPack.items[1].locked = true;
  J.record(pPack, {doc: bPack, items: [bPack.items[0], bPack.items[1]]});
  U.checkpoint(hPack, fPack, mPack0, "edit packed with key change");
  // Leave item 0 packed at undo time, item 1 unpacked at undo time.
  PB.packPoints([bPack.items[0]], {minPoints: 1});
  assert.equal(PB.isPointsPacked(bPack.items[0]), true);
  assert.equal(PB.isPointsPacked(bPack.items[1]), false);
  assert.ok(U.jump(hPack, fPack, U.mark(pPack), -1), "undo packed items with key deletion");
  assert.deepEqual(bPack.items[0].points, [[1, 2], [3, 4]], "item 0 restored points");
  assert.deepEqual(bPack.items[1].points, [[5, 6], [7, 8]], "item 1 restored points");
  assert.equal(PB.isPointsPacked(bPack.items[0]), false, "patch() disarmed packed item 0");
  assert.equal(PB.readPoints(bPack.items[0], new Float64Array(4)), -1, "readPoints does not read stale pool after patch()");
  PB.packPoints(bPack.items, {minPoints: 1});
  assert.deepEqual(bPack.items[0].points, [[1, 2], [3, 4]], "repack after patch() keeps restored item 0 points");
  assert.deepEqual(bPack.items[1].points, [[5, 6], [7, 8]], "repack after patch() does not overwrite with stale PTS_LIVE");

  // Blocker 2: LZ4 exact bounds on incompressible tail after compressible prefix (~80 KB block, no \0 corruption).
  const pLz = A.project("LZ4Bounds"), bLz = pLz.documents.find(d => d.kind === "pcb");
  let seed = 0x12345678;
  const randAscii = len => {
    let s = "";
    for (let i = 0; i < len; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; s += String.fromCharCode(35 + (seed % 90)); }
    return s;
  };
  for (let i = 0; i < 260; i++) {
    const payload = i === 0 ? "A".repeat(10000) : i < 128 ? randAscii(555) : "s" + i;
    bLz.items.push({id: "lz" + i, kind: "label", x: i, y: 0, text: payload});
  }
  U.reset(); J.touch(pLz); J.sync(pLz);
  // Prime compresses all blocks via lz4Compress (block 0 is ~80 KB: 10 KB repeated + ~70 KB incompressible).
  U.prime();
  for (const idx of [0, 1, 64, 126, 127, 259]) {
    const got = J.elementText(bLz, bLz.items[idx], idx);
    assert.equal(got, JSON.stringify(bLz.items[idx]), "LZ4 incompressible-tail block item " + idx + " stays bit-exact");
  }

  // Blocker 3: numericExpressions >= 256 uses ValBank; WaffleJournal.nodeValuesSome reads it without .vals.
  const pNum = A.project("NumericExpr256");
  pNum.numericExpressions = Array.from({length: 270}, (_, k) => ({target: {scope: "document", documentId: k === 265 ? "doc-hit" : "other"}, source: "1+" + k}));
  const inst = J.create();
  inst.sync(pNum);
  const exprNode = inst.node().kids.get("numericExpressions");
  assert.ok(exprNode.vb && exprNode.vals === undefined, "numericExpressions >= 256 is stored in ValBank");
  assert.equal(J.nodeValuesSome(exprNode, s => JSON.parse(s).target.documentId === "doc-hit"), true, "nodeValuesSome finds target in ValBank");
  assert.equal(J.nodeValuesSome(exprNode, s => JSON.parse(s).target.documentId === "missing"), false, "nodeValuesSome returns false when absent");

  // Polish 2: ValBank reclaims dead blocks and nulls removed ov entries on bulk deletion.
  const blocksBefore = exprNode.vb.blocks.length;
  assert.ok(blocksBefore >= 2);
  pNum.numericExpressions.splice(0, 260);
  inst.api.record(pNum);
  assert.equal(exprNode.vb.slots.length, 10, "bulk delete shrinks ValBank slots");
  for (let i = 0; i < 10; i++) assert.equal(exprNode.vb.get(i), JSON.stringify(pNum.numericExpressions[i]), "surviving ValBank entry " + i + " intact");
  inst.dispose();
}
console.log("PASS dense document item projection, membership, ordering, and Undo/Redo");
