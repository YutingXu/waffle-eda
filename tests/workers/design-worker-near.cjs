"use strict";
// The design worker's one spatial index a board: "near" queries over a run of edits hold one index, brought up to
// date by the changed objects, and answer as a worker that has only ever seen that state of the board.
// Node: node tests/workers/design-worker-near.cjs
const assert = require("node:assert/strict"), vm = require("node:vm");
require("node:v8").setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc"), {worker} = require("../support/packed-mirror.cjs");
// Every index of this worker is a query's: count them, and the objects put into them.
const watch = `(() => {
  const S = globalThis.WaffleSpatial, seen = globalThis.__indexes = {made: [], inserted: 0};
  globalThis.WaffleSpatial = {...S, create(...args) {
    const grid = S.create(...args), insert = grid.insert;
    grid.insert = (...row) => { seen.inserted++; return insert(...row); };
    seen.made.push(new WeakRef(grid));
    return grid;
  }};
})();`;
const start = options => worker({...options, source: (text, name) => name === "spatial.js" ? text + "\n" + watch : text});
const heap = () => { gc(); gc(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; };
async function ask(w, query) {
  const {result, error} = await w.ask("query-search", {query, documentId: "b", limit: 100});
  assert.equal(error, undefined, query);
  await w.settle();
  const {snapshotId, visited, ...said} = result;
  return said;
}
const open = (w, {fields, library, items}) => w.open({id: "p", name: "P", library, documents: [{...fields, items}]});
async function edit(w, {changes = [], append = [], fields, library}) {
  const generation = w.begin(library && {library: true});
  if (library) w.send({type: "definitions", rows: library});
  if (fields) w.send({type: "fields", index: 0, pours: generation, fields});
  w.batches("updates", 0, changes);
  w.batches("appends", 0, append);
  w.send({type: "commit", generation});
  await w.settle();
  assert.deepEqual(w.errors, []);
}

const lands = (n, pitch) => Array.from({length: n}, (_, i) => ({id: "p" + i, number: String(i + 1), x: (i - n / 2) * pitch, y: i % 2 ? 1 : -1, w: .5, h: .6, shape: "rect", layer: "Top"}));
const definition = (pitch, reach) => ({id: "ic", name: "IC", symbol: {pins: []}, footprint: {pads: lands(8, pitch), courtyard: [-reach, -2, reach, 2]}});
const outline = size => [[0, 0], [size, 0], [size, size], [0, size]];
function board(rows) {
  const side = Math.ceil(Math.sqrt(rows)), items = [];
  for (let i = 0; i < rows; i++) {
    const x = i % side * 2, y = Math.floor(i / side) * 2, id = "i" + i, net = "N" + i % 40, layer = i % 2 ? "Top" : "Bottom";
    if (i % 20 === 0) items.push({id, kind: "part", ref: "U" + i, def: "ic", x, y, angle: 0, layer: "Top", pinNets: {1: net}});
    else if (i % 20 < 5) items.push({id, kind: "via", x, y, diameter: .5, drill: .2, layer: "Multi", net,
      ...(i % 3 === 0 && {stackMode: "full", padStack: {Top: {w: .5, h: .5}, "Inner 1": {w: 1.4, h: 1.4}, Bottom: {w: .5, h: .5}}})});
    else if (i % 20 === 5) items.push({id, kind: "polygon", layer, net, width: .1, points: [[x, y], [x + 1.5, y], [x + 1.5, y + 1], [x, y + 1]]});
    else if (i % 20 === 6) items.push({id, kind: "pad", x, y, w: .6, h: .9, shape: "rect", number: "1", layer, net});
    else items.push({id, kind: "track", layer, width: .2, net, points: [[x, y], [x + 1.5, y], [x + 1.8, y + .5]]});
  }
  return {fields: {id: "b", kind: "pcb", name: "B", board: outline(side * 2), pcbDrawing: {pours: []}}, library: [definition(1, 4.5)], items};
}
const sources = anchor => ["object", "track", "via", "pad", "part", "polygon"].map(kind => kind + " near " + anchor + " within 3 mm")
  .concat("via where not near " + anchor + " within 40 mm", "pad on layer Top near origin of " + anchor + " within 4 mm",
    "via on layer \"Inner 1\" near " + anchor + " within 3 mm");

require("../support/async-suite.cjs")(async () => {
  // The answers after each of a run of edits, against a worker opened on that state.
  let seed = 7;
  const random = n => (seed = seed * 48271 % 2147483647) % n;
  const state = board(400), first = state.items.find(item => item.ref === "U180"), states = [], removed = [];
  const move = item => {
    const by = random(9) - 4;
    return item.points ? {...item, points: item.points.map(([x, y]) => [x + by, y])} : {...item, x: item.x + by};
  };
  // A history of few rows, so the geometry's position is also forgotten and the rows it read are let go.
  const w = start({historyLimit: 9});
  await open(w, state);
  for (let step = 0; step < 48; step++) {
    const {items} = state, turn = step % 12, at = random(items.length), change = {};
    if (turn === 3 && items[at] !== first) {
      removed.push(items[at]); change.changes = [[items[at].id, null]]; items.splice(at, 1);
    } else if (turn === 4 && removed.length) {
      change.append = [removed.pop()]; items.push(change.append[0]);
    } else if (turn === 7) {
      state.library = [definition(1 + random(4) / 10, 4 + random(3))]; change.library = state.library;
    } else if (turn === 9) {
      state.fields = {...state.fields, board: outline(30 + random(10))}; change.fields = state.fields;
    } else if (step === 32) {
      change.changes = [["blind", null]]; items.splice(items.findIndex(item => item.id === "blind"), 1);
    } else if (step === 30) {
      // No object is on the inner layer: a blind via that ends there brings it.
      assert.ok(!items.some(item => item.layer === "Inner 1"));
      change.append = [{id: "blind", kind: "via", x: 0, y: 0, diameter: .5, drill: .2, layer: "Multi", net: "N1", fromLayer: "Top", toLayer: "Inner 1"}];
      items.push(change.append[0]);
    } else if (turn === 10) {
      // The one inner track leaves its layer, or comes back to it, as another object arrives.
      const k = items.findIndex(item => item.id === "i7"), added = {id: "new" + step, kind: "track", layer: "Top", width: .2, net: "N1", points: [[step, 0], [step, 1]]};
      if (k >= 0) change.changes = [["i7", items[k] = {...items[k], layer: items[k].layer === "Inner 1" ? "Top" : "Inner 1"}]];
      change.append = [added]; items.push(added);
    } else if (step) {
      change.changes = [];
      for (const k of new Set([at, random(items.length), ...(turn === 5 ? [items.findIndex(item => item.id === first.id)] : [])]))
        change.changes.push([items[k].id, items[k] = turn === 6 && items[k].kind === "part" && items[k].id !== first.id ? {...items[k], ref: "R" + step} : move(items[k])]);
    }
    if (step) await edit(w, change);
    const said = [];
    // Some states pass without a question.
    if (step % 7 === 3) continue;
    for (const source of sources("U180")) said.push(await ask(w, source));
    states.push({fields: state.fields, library: state.library, items: items.slice(), said});
  }
  let found = 0;
  let fresh, library;
  for (const [step, {said, ...held}] of states.entries()) {
    // (A worker that has seen no other library.)
    if (library !== held.library) { fresh = start(); library = held.library; }
    await open(fresh, held);
    for (const [k, source] of sources("U180").entries()) {
      const own = await ask(fresh, source);
      assert.deepEqual(said[k], own, "state " + step + ": " + source);
      if (own.count) found++;
    }
  }
  assert.ok(found > states.length * 4, "the queries find objects");

  // What is held: every state asked "near" one kind or another, each kind's rows remember a state of their own.
  const large = board(3600), queries = sources("U1800"), rows = large.items, held = start({many: "undefined"});
  await open(held, large);
  for (const source of queries) await ask(held, source);
  const seen = held.G.__indexes, live = () => { gc(); return seen.made.filter(ref => ref.deref()).length; };
  assert.equal(live(), 1);
  assert.equal(seen.inserted, rows.length);
  const one = heap();
  for (let step = 0; step < 9; step++) {
    rows[step + 1] = move(rows[step + 1]);
    await edit(held, {changes: [[rows[step + 1].id, rows[step + 1]]]});
    await ask(held, queries[step % queries.length]);
  }
  assert.equal(seen.made.length, 1, "no edit made another index");
  assert.equal(seen.inserted, rows.length + 9, "an edit puts the changed object into it, no other");
  assert.equal(live(), 1);
  // Nor does an object that comes as one that names no inner layer changes.
  const note = {id: "note", kind: "graphic", layer: "Multi", width: .1, points: [[0, 0], [1, 0]]}, track = {id: "come", kind: "track", layer: "Top", width: .2, net: "N1", points: [[0, 0], [1, 1]]};
  rows.push(note, track);
  await edit(held, {append: [note]});
  await ask(held, queries[0]);
  await edit(held, {changes: [[note.id, move(note)]], append: [track]});
  await ask(held, queries[0]);
  assert.equal(seen.made.length, 1);
  assert.equal(seen.inserted, rows.length + 10);
  const nine = heap();
  assert.ok(nine < one * 1.2, "nine states of a board weigh as one: " + one + " bytes after the first, " + nine + " after the last");
  console.log("PASS " + states.length + " board states answer as a worker opened on each, and nine states hold one spatial index");
});
