"use strict";
// Dense document item projection (WaffleJournal.documentItems): membership, order, names, Undo/Redo, and fuzz.
const assert = require("node:assert/strict"), {loadApp, boardOf, mulberry32} = require("../support/project-test.cjs"); loadApp("model", "undo-store");
const A = Waffle, U = WaffleUndoStore, J = WaffleJournal, project = A.project("Dense document items"), board = boardOf(project);
const tracks = Array.from({length: 25596}, (_, i) => ({id: "track-" + i, kind: "track", width: .2, layer: "Top", points: [[i, 0], [i, 1]]}));
const parts = Array.from({length: 4}, (_, i) => ({id: "part-" + i, kind: "part", ref: "R" + i, def: "def", x: i, y: 0})); board.items.push(...parts, ...tracks);
const meta = {current: board.id}, history = [], future = []; U.mark(project, meta); let visits = 0;
function projectItems() {
  const items = board.items, iter = items[Symbol.iterator]; Object.defineProperty(items, Symbol.iterator, {configurable: true, value() { visits += this.length; return iter.call(this); }});
  try { return J.documentItems(board, project); } finally { delete items[Symbol.iterator]; }
}
function compare() {
  const expected = new Map(), matches = new Map(), named = new Map();
  for (const item of board.items) {
    expected.set(item.kind, (expected.get(item.kind) || 0) + 1); matches.set(item.id, item);
    for (const l of [item.ref, item.name]) if (typeof l === "string" && l) { if (!named.has(l)) named.set(l, new Set()); named.get(l).add(item.id); }
  }
  const view = projectItems(); assert.ok(view);
  assert.deepEqual([new Map([...view.counts].filter(([, n]) => n > 0)), view.byId, view.components,
    new Map([...view.named].map(([l, ids]) => [l, new Set(ids)]))], [expected, matches, board.items.filter(i => i.kind === "part"), named]);
  return view;
}
const edit = (fn, items = []) => { const b = U.mark(project, meta); fn(); U.checkpoint(history, future, b); J.record(project, {doc: board, items}); };
const step = dir => assert.ok(U.jump(history, future, U.mark(project, meta), dir)); const first = compare(), origParts = first.components; assert.equal(visits, 25600); visits = 0;
for (let i = 0; i < 12; i++) { edit(() => { tracks[0].points[1][1] += .05; }, [tracks[0]]); assert.equal(compare().components, origParts); } assert.equal(visits, 0);
const beforePart = projectItems().components; edit(() => { parts[1].ref = "R1X"; }, [parts[1]]); assert.notEqual(compare().components, beforePart);
step(-1); assert.equal(compare().components[1].ref, "R1"); step(1); assert.equal(compare().components[1].ref, "R1X");
edit(() => { tracks[0].name = "R1X"; tracks[1].name = "Feed"; }, [tracks[0], tracks[1]]); assert.deepEqual([...compare().named.get("R1X")].sort(), [parts[1].id, tracks[0].id].sort());
edit(() => { delete tracks[0].name; parts[1].ref = "R1Y"; }, [tracks[0], parts[1]]); assert.equal(compare().named.has("R1X"), false);
step(-1); assert.equal(compare().named.get("R1X").size, 2); step(1); step(-1); step(-1); assert.equal(compare().named.has("Feed"), false);
step(1); step(1); compare(); assert.equal(visits, 0); const addition = {id: "added", kind: "part", ref: "R0", def: "def", x: 5, y: 0};
edit(() => board.items.push(addition), [addition]); assert.equal(compare().components.at(-1), addition); step(-1); assert.equal(compare().byId.has(addition.id), false);
step(1); assert.deepEqual([compare().components.at(-1), visits], [addition, 0]);
edit(() => board.items.splice(2, 0, board.items.pop()), [addition]); assert.deepEqual([compare().components[2], visits], [addition, board.items.length]); visits = 0;
edit(() => { board.items = [...board.items]; }, [addition]); compare(); assert.equal(visits, 0);
const gone = tracks[7]; edit(() => { board.items = board.items.filter(i => i !== gone); }, [gone]); assert.deepEqual([compare().byId.has(gone.id), visits], [false, 0]);
step(-1); assert.deepEqual([compare().byId.get(gone.id), visits], [gone, 0]); step(1); assert.equal(compare().byId.has(gone.id), false); step(-1); compare(); assert.equal(visits, 0);
const middle = parts[2]; edit(() => board.items.splice(board.items.indexOf(middle), 1), [middle]); assert.equal(compare().byId.has(middle.id), false);
step(-1); assert.deepEqual(compare().components.map(p => p.id), board.items.filter(i => i.kind === "part").map(p => p.id)); step(1); step(-1); compare(); assert.equal(visits, 0);
const lone = {id: "lone", kind: "part", ref: "U77", def: "def", x: 9, y: 0}, several = [tracks[100], tracks[2000], parts[3], tracks[9]];
edit(() => board.items.splice(1, 0, lone), [lone]); assert.equal(compare().components[1], lone);
edit(() => { for (const x of several) board.items.splice(board.items.indexOf(x), 1); }, several); step(-1); compare(); step(1); compare(); step(-1); compare(); assert.equal(visits, 0);
const twin = {id: "twin", kind: "track", name: "Feed2", width: .2, layer: "Top", points: [[0, 0], [1, 1]]}, twin2 = {...twin, id: "twin2"}, twin3 = {...twin, id: "twin3"};
const sharing = () => [...compare().named.get("Feed2")], listed = () => board.items.filter(i => i.name === "Feed2").map(i => i.id);
edit(() => { board.items.splice(5, 0, twin); board.items.push(twin2); }, [twin, twin2]); edit(() => board.items.splice(3, 0, twin3), [twin3]); assert.deepEqual(sharing(), listed());
edit(() => board.items.splice(board.items.indexOf(twin), 1), [twin]); compare();
step(-1); assert.deepEqual(sharing(), listed()); step(1); step(-1); step(-1); step(1); assert.deepEqual([sharing(), visits], [listed(), 0]);
const replaced = {...tracks[9], width: .3}; edit(() => { board.items[board.items.indexOf(tracks[9])] = replaced; }, [tracks[9], replaced]);
assert.equal(compare().byId.get(replaced.id), replaced);
edit(() => { const k = board.items.indexOf(tracks[20]); [board.items[k], board.items[k + 1]] = [board.items[k + 1], board.items[k]]; }, [tracks[20], tracks[21]]);
compare(); step(-1); compare(); step(-1); compare(); step(1); step(1); compare(); assert.equal(visits, 0);
edit(() => { board.items = [...board.items.slice(1), board.items[0]]; }, []); compare(); assert.equal(visits, board.items.length); visits = 0;
J.touch(project, {doc: board, items: [parts[0]]}); assert.equal(J.documentItems(board, project), null); J.record(project); compare();

// 400-step seeded fuzz
{
  let uid = 0, walks = 0; const r = mulberry32(4242), pick = l => l[Math.floor(r() * l.length)], out = [], labels = ["R1", "R2", "U9", "Feed", "Feed2", "", undefined];
  const ops = [() => { const x = pick(board.items); edit(() => board.items.splice(board.items.indexOf(x), 1), [x]); out.push(x); }, () => {
      const x = out.length && r() < .7 ? out.pop() : r() < .3 ? {id: "rp" + (++uid), kind: "part", ref: "Q" + uid, def: "def", x: 0, y: 0}
        : {id: "rt" + (++uid), kind: "track", width: .2, layer: "Top", points: [[0, 0], [1, 1]]};
      if (!board.items.some(i => i.id === x.id)) edit(() => board.items.splice(Math.floor(r() * board.items.length), 0, x), [x]);
    }, () => { const x = pick(board.items), k = x.kind === "part" ? "ref" : "name", v = pick(labels); edit(() => { if (v === undefined) delete x[k]; else x[k] = v; }, [x]); },
    () => { const x = pick(board.items); edit(() => { x.width = (x.width || .1) + .01; }, [x]); },
    () => { if (history.length) step(-1 - Math.floor(r() * Math.min(3, history.length - 1))); }, () => { if (future.length) step(1); }
  ];
  visits = 0; for (let k = 0; k < 400; k++) { pick(ops)(); const v0 = visits; compare(); if (visits !== v0) walks++; }
  assert.ok(walks < 100, "walks=" + walks);
}
// A 5,000-object edit, its Undo and its Redo are followed, and an item journal that let go of old entries changes nothing else
{
  const bulk = board.items.filter(i => i.kind === "track").slice(0, 5000), before = [J.outer(), J.libraryVersion(), J.documentVersions(board).floor], first = J.recordedChanges(board, null).seq; compare(); visits = 0;
  const followed = act => { const since = J.recordedChanges(board, null).seq; act(); assert.deepEqual([J.recordedChanges(board, since).ids?.size, J.recordedSides(board, since).sides?.length], [5000, 5000]); compare(); };
  for (let round = 0; round < 3; round++) { followed(() => edit(() => { for (const t of bulk) t.width = +(t.width + .05).toFixed(4); }, bulk)); followed(() => step(-1)); followed(() => step(1)); }
  assert.deepEqual([visits, J.outer(), J.libraryVersion(), J.documentVersions(board).floor], [0, ...before]);
  assert.deepEqual([J.recordedChanges(board, first).ids, J.recordedSides(board, first).sides, J.placedItems(board, first)], [null, null, null], "a position the journal let go of is unknown");
}
// Kinds that change, ids that change, and ids that two objects bear
{
  const target = tracks[10], kinds = (...list) => { for (const k of list) edit(() => { target.kind = k; }, [target]); };
  kinds("via"); step(-1); compare(); kinds("via", "pad", "track"); compare(); kinds("via", "pad"); compare(); step(-2); compare();
  const a = {id: "came-a", kind: "via", x: 1, y: 2}, b = {id: "came-b", kind: "via", x: 3, y: 4}, esc = {id: "a\\", kind: "via", x: 9, y: 9}, nested = {id: "nested", kind: null, sub: {kind: "part"}};
  edit(() => board.items.push(a, b, esc, nested), [a, b, esc, nested]); edit(() => { a.kind = "track"; b.id = "came-c"; b.kind = "pad"; }, [a, b]);
  const view = projectItems(), parts = view.counts.get("part"); assert.deepEqual([view.byId.get("came-c"), view.byId.has("came-b")], [b, false]);
  const seq = J.recordedChanges(board, null).seq; edit(() => { esc.id = "a\\\\"; nested.kind = "track"; }, [esc, nested]);
  assert.deepEqual([...J.recordedChanges(board, seq).ids].sort(), ["a\\", "a\\\\", "nested"]); assert.equal(compare().counts.get("part"), parts);
  edit(() => { board.items = board.items.filter(i => ![a, b, esc, nested].includes(i)); }, [a, b, esc, nested]); compare();

  const p = A.project("Shared id"), d = boardOf(p), one = {id: "dup", kind: "via", x: 1, y: 1}, two = {id: "dup", kind: "track", width: .2, layer: "Top", points: [[0, 0], [1, 0]]};
  d.items.push(one, two); U.reset(); J.sync(p); const v = J.documentItems(d, p);
  assert.deepEqual([v.byId.get("dup"), [...v.counts].filter(([, n]) => n > 0)], [two, [["track", 1]]]);
  for (let k = 0; k < 2; k++) assert.deepEqual([J.placeOf(d, one), J.placeOf(d, two), J.placeOf(d, "dup")], [0, 1, -1]);
}
// Paths that the board holds packed: recording reads them where they lie, and Undo writes over them
{
  loadApp("packed-board"); const PB = WafflePackedBoard, p = A.project("Packed"), d = boardOf(p), h = [], f = [];
  const path = (i, n) => Array.from({length: n}, (_, k) => [i + k * .5, i % 3 ? k : k / 7]);
  for (let i = 0; i < 300; i++) d.items.push({id: "p" + i, kind: "track", layer: "Top", width: .2, points: path(i, i === 5 ? 400 : 3)});
  d.items.push({id: "odd", kind: "track", layer: "Top", width: .2, points: [[-0, 0], [NaN, 1]]}); const plain = JSON.parse(JSON.stringify(p)); U.reset(); J.sync(plain); const hash = J.hash();
  PB.packPoints(d.items, {fresh: true, minPoints: 1}); U.reset(); J.sync(p); assert.equal(J.hash(), hash, "a packed path records as the same path unpacked");
  const packed = () => d.items.filter(PB.isPointsPacked).length; assert.equal(packed(), 300);
  J.touch(p); J.sync(p); assert.deepEqual([packed(), J.hash()], [300, hash], "comparing the whole board leaves its paths packed");
  const [x, y, z] = d.items, mark = U.mark(p); x.points = [[10, 20], [30, 40]]; x.locked = true; y.points[0][0] = 77; y.locked = true; z.width = .3; J.record(p, {doc: d, items: [x, y, z]}); U.checkpoint(h, f, mark);
  PB.packPoints(d.items, {minPoints: 1}); assert.ok(PB.isPointsPacked(x)); const edited = J.hash(); J.touch(p); J.sync(p); assert.equal(J.hash(), edited, "packing an edited path is no edit");
  const was = [path(0, 3), path(1, 3)]; assert.ok(U.jump(h, f, U.mark(p), -1)); assert.deepEqual([x.points, y.points, "locked" in x, z.width, J.hash()], [...was, false, .2, hash]);
  assert.equal(PB.isPointsPacked(x), false); PB.packPoints(d.items, {minPoints: 1}); assert.deepEqual([x.points, y.points], was); J.touch(p); J.sync(p); assert.equal(J.hash(), hash);
}
console.log("PASS document-items");
