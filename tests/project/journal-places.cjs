"use strict";
// Where the objects that came into a document's list stand (WaffleJournal.placedItems), and the
// item projection that follows changes by id (WaffleJournal.documentItems). Seeded random changes
// of the list run through the real undo journal (objects added at the end and inside the list,
// removed, moved within it, two changing places, an object put in place of another under its id,
// several at once, undo and redo, declared and not), on a short list and on one of thousands; for
// readers at every step and behind:
//   - every object the journal places stands where it says, every object new to the list is placed,
//     and every other object keeps its order among the others (what a reader that keeps the list in
//     order needs to put the placed ones in and nothing else);
//   - the projection equals one made afresh from the list (its parts in the list's order), and it
//     reads the list only when a part came or moved anywhere but at the end of the list.
// Run: node tests/project/journal-places.cjs [--quick]
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/transactions/undo-store.js");
const U = WaffleUndoStore, J = WaffleJournal, quick = process.argv.includes("--quick");
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

function run(size, steps, seed, label) {
  const r = rng(seed), pick = list => list[Math.floor(r() * list.length)], at = () => Math.floor(r() * (board.items.length + 1));
  const project = Waffle.project("Places"), board = project.documents.find(d => d.kind === "pcb");
  let uid = 0;
  const track = () => ({id: "t" + (++uid), kind: "track", width: .2, layer: "Top", points: [[r() * 50, 0], [r() * 50, 1]], ...(r() < .1 && {name: pick(["Feed", "Sense"])})});
  const part = () => ({id: "p" + (++uid), kind: "part", ref: "R" + Math.floor(r() * 9), def: "def", x: r() * 50, y: 0});
  const make = () => r() < .15 ? part() : track();
  board.items.push(...Array.from({length: size}, make));
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [], spare = [];
  const ops = [
    ["one comes at the end", () => { const i = make(); board.items.push(i); return [i]; }],
    ["one comes inside", () => { const i = make(); board.items.splice(at(), 0, i); return [i]; }],
    ["three come inside", () => { const l = [make(), make(), make()]; for (const i of l) board.items.splice(at(), 0, i); return l; }],
    ["one goes", () => { if (board.items.length < 8) return undefined; const i = pick(board.items); board.items.splice(board.items.indexOf(i), 1); spare.push(i); return [i]; }],
    ["one comes back inside", () => { const i = spare.pop(); if (!i || board.items.some(x => x.id === i.id)) return undefined; board.items.splice(at(), 0, i); return [i]; }],
    ["one moves in the list", () => { const i = pick(board.items); board.items.splice(board.items.indexOf(i), 1); board.items.splice(at(), 0, i); return [i]; }],
    ["a part moves to the end of the list", () => { const p = board.items.find(i => i.kind === "part"); if (!p) return undefined; board.items.splice(board.items.indexOf(p), 1); board.items.push(p); return [p]; }],
    ["two change places", () => { const k = Math.floor(r() * (board.items.length - 1)), a = board.items[k], b = board.items[k + 1]; board.items[k] = b; board.items[k + 1] = a; return [a, b]; }],
    ["one is put in place of another under its id", () => { const k = Math.floor(r() * board.items.length), was = board.items[k], now = {...was, x: 7, name: r() < .3 ? "Feed" : was.name}; board.items[k] = now; return [was, now]; }],
    ["a part's designator", () => { const p = board.items.find(i => i.kind === "part"); if (!p) return undefined; p.ref = "R" + Math.floor(r() * 9); return [p]; }],
    ["a track becomes a part", () => { const t = pick(board.items); if (t.kind !== "track") return undefined; t.kind = "part"; t.ref = "Q1"; t.def = "def"; return [t]; }],
    ["many at once", () => { const l = []; for (let k = 0; k < 6; k++) { const i = make(); board.items.splice(at(), 0, i); l.push(i); } const g = pick(board.items); board.items.splice(board.items.indexOf(g), 1); l.push(g); return l; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  // Readers of the places: one at every step, one three steps behind.
  const readers = [1, 3].map(every => ({every, seq: J.recordedChanges(board, null).seq, list: board.items.slice()}));
  let checked = 0, gaps = 0, placedSeen = 0, insideSeen = 0, walks = 0, kept = 0;
  let visits = 0;
  const project_ = () => {
    const items = board.items, iterator = items[Symbol.iterator];
    Object.defineProperty(items, Symbol.iterator, {configurable: true, value() { visits++; return iterator.call(this); }});
    try { return J.documentItems(board, project); } finally { delete items[Symbol.iterator]; }
  };
  project_();
  for (let step = 0; step < steps; step++) {
    const [name, apply] = pick(ops), before = U.mark(project), told = apply();
    if (told === undefined) continue;
    if (told !== "jump") U.checkpoint(history, future, before, name);
    if (Array.isArray(told) && r() < .7) J.record(project, {doc: board, items: told}); else J.record(project);
    const tag = label + ", " + name + " (step " + step + ")", now = board.items;
    for (const reader of readers) {
      if (step % reader.every) continue;
      // (With no limit: a reader asks with one, and more objects than it says make it read the list.)
      const placed = J.placedItems(board, reader.seq, Infinity);
      if (!placed) {
        // Only where the journal cannot say what changed at all (a gap: it starts afresh).
        assert.equal(J.recordedChanges(board, reader.seq).ids, null, tag + ": the journal says where");
        reader.seq = J.recordedChanges(board, null).seq; reader.list = now.slice(); gaps++;
        continue;
      }
      const was = new Set(reader.list), had = new Set(now);
      for (const [item, k] of placed) assert.equal(now[k], item, tag + ": a placed object stands where the journal says");
      for (const item of now) if (!was.has(item)) assert.ok(placed.has(item), tag + ": an object new to the list is placed");
      const rest = list => list.filter(i => !placed.has(i) && had.has(i) && was.has(i));
      assert.deepEqual(rest(reader.list), rest(now), tag + ": every object not placed keeps its order among the others");
      const places = [...placed.values()];
      assert.deepEqual(places, [...places].sort((a, b) => a - b), tag + ": in the order of the list");
      placedSeen += placed.size; if (places.some(k => k < now.length - placed.size)) insideSeen++;
      reader.seq = J.recordedChanges(board, null).seq; reader.list = now.slice();
      checked++;
    }
    // The projection, against one made afresh.
    const v0 = visits, view = project_();
    const counts = new Map(), byId = new Map(), named = new Map();
    for (const i of now) {
      counts.set(i.kind, (counts.get(i.kind) || 0) + 1); byId.set(i.id, i);
      for (const l of [i.ref, i.name]) if (typeof l === "string" && l) { if (!named.has(l)) named.set(l, new Set()); named.get(l).add(i.id); }
    }
    assert.deepEqual(new Map([...view.counts].filter(([, n]) => n > 0)), counts, tag + ": counts");
    assert.deepEqual(view.byId, byId, tag + ": by id");
    assert.deepEqual(view.components, now.filter(i => i.kind === "part"), tag + ": the parts in the list's order");
    assert.deepEqual(new Map([...view.named].map(([k, s]) => [k, new Set(s)])), named, tag + ": names");
    if (visits > v0) walks++; else kept++;
  }
  console.log("ok - " + label + ": " + board.items.length + " objects, " + checked + " readings of the places (" + placedSeen + " objects placed, " + insideSeen + " with one inside the list), projection followed " + kept + " times and made afresh " + walks);
  assert.ok(insideSeen > 10 && kept > walks, label + ": objects came inside the list, and the projection mostly followed them");
  U.reset();
}
run(40, quick ? 300 : 1200, 3, "short list");
run(40, quick ? 300 : 1200, 17, "short list, another seed");
run(3000, quick ? 80 : 300, 5, "list of thousands");
console.log("PASS the journal places what came into the list, and the projection follows it");
