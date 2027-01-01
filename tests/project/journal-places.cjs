"use strict";
// WaffleJournal.placedItems & WaffleJournal.documentItems differential fuzz.
// Run: node tests/project/journal-places.cjs [--quick]
const assert = require("node:assert/strict"), {loadApp, boardOf, mulberry32} = require("../support/project-test.cjs"); loadApp("model", "undo-store");
const U = WaffleUndoStore, J = WaffleJournal, quick = process.argv.includes("--quick");
function run(size, steps, seed, label) {
  const r = mulberry32(seed), pick = l => l[Math.floor(r() * l.length)], at = () => Math.floor(r() * (board.items.length + 1));
  const project = Waffle.project("Places"), board = boardOf(project), history = [], future = [], spare = []; let uid = 0, insideSeen = 0, walks = 0, kept = 0, visits = 0;
  const make = () => r() < .15 ? {id: "p" + (++uid), kind: "part", ref: "R" + Math.floor(r() * 9), def: "def", x: r() * 50, y: 0}
    : {id: "t" + (++uid), kind: "track", width: .2, layer: "Top", points: [[r() * 50, 0], [r() * 50, 1]], ...(r() < .1 && {name: pick(["Feed", "Sense"])})};
  board.items.push(...Array.from({length: size}, make)); U.reset(); J.touch(project); J.sync(project);
  const ops = [["end", () => { const i = make(); board.items.push(i); return [i]; }], ["inside", () => { const i = make(); board.items.splice(at(), 0, i); return [i]; }],
    ["3inside", () => { const l = [make(), make(), make()]; for (const i of l) board.items.splice(at(), 0, i); return l; }],
    ["del", () => { if (board.items.length < 8) return undefined; const i = pick(board.items); board.items.splice(board.items.indexOf(i), 1); spare.push(i); return [i]; }],
    ["back", () => { const i = spare.pop(); if (!i || board.items.some(x => x.id === i.id)) return undefined; board.items.splice(at(), 0, i); return [i]; }],
    ["move", () => { const i = pick(board.items); board.items.splice(board.items.indexOf(i), 1); board.items.splice(at(), 0, i); return [i]; }],
    ["partEnd", () => { const p = board.items.find(i => i.kind === "part"); if (!p) return undefined; board.items.splice(board.items.indexOf(p), 1); board.items.push(p); return [p]; }],
    ["swap", () => { const k = Math.floor(r() * (board.items.length - 1)); [board.items[k], board.items[k + 1]] = [board.items[k + 1], board.items[k]]; return [board.items[k + 1], board.items[k]]; }],
    ["replace", () => { const k = Math.floor(r() * board.items.length), was = board.items[k], now = {...was, x: 7, name: r() < .3 ? "Feed" : was.name}; board.items[k] = now; return [was, now]; }],
    ["ref", () => { const p = board.items.find(i => i.kind === "part"); if (!p) return undefined; p.ref = "R" + Math.floor(r() * 9); return [p]; }],
    ["becomePart", () => { const t = pick(board.items); if (t.kind !== "track") return undefined; Object.assign(t, {kind: "part", ref: "Q1", def: "def"}); return [t]; }], ["many", () => {
      const l = []; for (let k = 0; k < 6; k++) { const i = make(); board.items.splice(at(), 0, i); l.push(i); }
      const g = pick(board.items); board.items.splice(board.items.indexOf(g), 1); l.push(g); return l;
    }], ["undo", () => history.length ? (assert.ok(U.jump(history, future, U.mark(project), -1)), "jump") : undefined],
    ["undo", () => history.length ? (assert.ok(U.jump(history, future, U.mark(project), -1)), "jump") : undefined],
    ["redo", () => future.length ? (assert.ok(U.jump(history, future, U.mark(project), 1)), "jump") : undefined]];
  const readers = [1, 3].map(every => ({every, seq: J.recordedChanges(board, null).seq, list: board.items.slice()}));
  const project_ = () => {
    const items = board.items, iter = items[Symbol.iterator]; Object.defineProperty(items, Symbol.iterator, {configurable: true, value() { visits++; return iter.call(this); }});
    try { return J.documentItems(board, project); } finally { delete items[Symbol.iterator]; }
  };
  project_();
  for (let step = 0; step < steps; step++) {
    const [name, fn] = pick(ops), before = U.mark(project), told = fn(); if (told === undefined) continue; if (told !== "jump") U.checkpoint(history, future, before, name);
    if (Array.isArray(told) && r() < .7) J.record(project, {doc: board, items: told}); else J.record(project); const now = board.items, tag = label + " " + name + "#" + step;
    for (const reader of readers) {
      if (step % reader.every) continue; const placed = J.placedItems(board, reader.seq, Infinity);
      if (!placed) { assert.equal(J.recordedChanges(board, reader.seq).ids, null, tag); reader.seq = J.recordedChanges(board, null).seq; reader.list = now.slice(); continue; }
      const was = new Set(reader.list), had = new Set(now); for (const [item, k] of placed) assert.equal(now[k], item, tag);
      for (const item of now) if (!was.has(item)) assert.ok(placed.has(item), tag);
      const rest = list => list.filter(i => !placed.has(i) && had.has(i) && was.has(i)), places = [...placed.values()];
      assert.deepEqual([rest(reader.list), places], [rest(now), [...places].sort((a, b) => a - b)], tag); if (places.some(k => k < now.length - placed.size)) insideSeen++;
      reader.seq = J.recordedChanges(board, null).seq; reader.list = now.slice();
    }
    const v0 = visits, view = project_(), counts = new Map(), byId = new Map(), named = new Map();
    for (const i of now) {
      counts.set(i.kind, (counts.get(i.kind) || 0) + 1); byId.set(i.id, i);
      for (const l of [i.ref, i.name]) if (typeof l === "string" && l) { if (!named.has(l)) named.set(l, new Set()); named.get(l).add(i.id); }
    }
    assert.deepEqual([new Map([...view.counts].filter(([, n]) => n > 0)), view.byId, view.components,
      new Map([...view.named].map(([k, s]) => [k, new Set(s)]))], [counts, byId, now.filter(i => i.kind === "part"), named], tag);
    if (visits > v0) walks++; else kept++;
  }
  assert.ok(insideSeen > 10 && kept > walks, label); U.reset();
}
for (const [size, full, fast, seed, label] of [[40, 1200, 300, 3, "short 1"], [40, 1200, 300, 17, "short 2"], [3000, 300, 80, 5, "thousands"]]) run(size, quick ? fast : full, seed, label);
console.log("PASS journal-places");
