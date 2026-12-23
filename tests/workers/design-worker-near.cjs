"use strict";
// The design worker's one spatial index a board: "near" queries over a run of edits hold one index, brought up to
// date by the changed objects, and answer as a worker that has only ever seen that state of the board.
// Node: node tests/workers/design-worker-near.cjs
const assert = require("node:assert/strict"), path = require("node:path"), vm = require("node:vm");
require("node:v8").setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc"), app = path.join(__dirname, "../../app");
const waiting = new Map(), geometries = [];
let generation = 0, requests = 0, inserted = 0;
globalThis.postMessage = message => {
  assert.notEqual(message.type, "sync-error", message.error);
  if (message.type === "result") { waiting.get(message.id)(message); waiting.delete(message.id); }
};
globalThis.importScripts = (...files) => {
  for (const file of files) {
    require(path.join(app, file.replace(/^(\.\.\/)+/, "")));
    if (!file.endsWith("/design-query-geometry.js")) continue;
    // Every index of this worker is a query's: count them, and the objects put into them.
    const S = globalThis.WaffleSpatial;
    globalThis.WaffleSpatial = {...S, create(...args) {
      const grid = S.create(...args), insert = grid.insert;
      grid.insert = (...row) => { inserted++; return insert(...row); };
      geometries.push(new WeakRef(grid));
      return grid;
    }};
  }
};
require("../../app/shell/loader-workers/design-worker.js");
const send = data => globalThis.onmessage({data});
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const live = () => { gc(); return geometries.filter(ref => ref.deref()).length; };
const heap = () => { gc(); gc(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; };
async function ask(query) {
  const id = ++requests, answer = new Promise(resolve => waiting.set(id, resolve));
  send({type: "run", id, generation, operation: "query-search", args: {query, documentId: "b", limit: 100}});
  const {result, error} = await answer;
  assert.equal(error, undefined);
  await settle();
  const {snapshotId, visited, ...said} = result;
  return said;
}
const post = (type, message) => send({type, ...message});
async function open({fields, library, items}) {
  generation++;
  post("begin", {generation, reset: true, revision: generation, ids: ["b"], fields: {id: "p", name: "P"}, library: true, assembly: 1});
  post("definitions", {rows: structuredClone(library)});
  post("document", {index: 0, pours: 1, fields: structuredClone(fields)});
  post("items", {index: 0, rows: structuredClone(items)});
  post("commit", {generation});
  await settle();
}
async function edit({changes, append, fields, library}) {
  generation++;
  post("begin", {generation, revision: generation, ids: ["b"], assembly: 1, ...(library && {library: true})});
  if (library) post("definitions", {rows: structuredClone(library)});
  if (fields) post("fields", {index: 0, pours: generation, fields: structuredClone(fields)});
  if (changes) post("updates", {index: 0, rows: structuredClone(changes)});
  if (append) post("appends", {index: 0, rows: structuredClone(append)});
  post("commit", {generation});
  await settle();
}

const lands = (n, pitch) => Array.from({length: n}, (_, i) => ({id: "p" + i, number: String(i + 1), x: (i - n / 2) * pitch, y: i % 2 ? 1 : -1, w: .5, h: .6, shape: "rect", layer: "Top"}));
const definition = (pitch, reach) => ({id: "ic", name: "IC", symbol: {pins: []}, footprint: {pads: lands(8, pitch), courtyard: [-reach, -2, reach, 2]}});
const outline = size => [[0, 0], [size, 0], [size, size], [0, size]];
function board(rows) {
  const side = Math.ceil(Math.sqrt(rows)), items = [];
  for (let i = 0; i < rows; i++) {
    const x = i % side * 2, y = Math.floor(i / side) * 2, id = "i" + i, net = "N" + i % 40, layer = i % 2 ? "Top" : "Bottom";
    if (i % 20 === 0) items.push({id, kind: "part", ref: "U" + i, def: "ic", x, y, angle: 0, layer: "Top", pinNets: {1: net}});
    else if (i % 20 < 5) items.push({id, kind: "via", x, y, diameter: .5, drill: .2, layer: "Multi", net});
    else if (i % 20 === 5) items.push({id, kind: "polygon", layer, net, width: .1, points: [[x, y], [x + 1.5, y], [x + 1.5, y + 1], [x, y + 1]]});
    else if (i % 20 === 6) items.push({id, kind: "pad", x, y, w: .6, h: .9, shape: "rect", number: "1", layer, net});
    else items.push({id, kind: "track", layer, width: .2, net, points: [[x, y], [x + 1.5, y], [x + 1.8, y + .5]]});
  }
  return {fields: {id: "b", kind: "pcb", name: "B", board: outline(side * 2), pcbDrawing: {pours: []}}, library: [definition(1, 4.5)], items};
}
const sources = anchor => ["object", "track", "via", "pad", "part", "polygon"].map(kind => kind + " near " + anchor + " within 3 mm")
  .concat("via where not near " + anchor + " within 40 mm", "pad on layer Top near origin of " + anchor + " within 4 mm");

require("../support/async-suite.cjs")(async () => {
  // The answers after each of a run of edits, against a worker opened on that state.
  let seed = 7;
  const random = n => (seed = seed * 48271 % 2147483647) % n;
  const state = board(400), first = state.items.find(item => item.ref === "U180"), states = [], removed = [];
  const move = item => {
    const by = random(9) - 4;
    return item.points ? {...item, points: item.points.map(([x, y]) => [x + by, y])} : {...item, x: item.x + by};
  };
  await open(state);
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
    } else if (step) {
      change.changes = [];
      for (const k of new Set([at, random(items.length), ...(turn === 5 ? [items.findIndex(item => item.id === first.id)] : [])]))
        change.changes.push([items[k].id, items[k] = turn === 6 && items[k].kind === "part" && items[k].id !== first.id ? {...items[k], ref: "R" + step} : move(items[k])]);
    }
    if (step) await edit(change);
    const said = [];
    for (const source of sources("U180")) said.push(await ask(source));
    states.push({fields: state.fields, library: state.library, items: items.slice(), said});
  }
  let found = 0;
  for (const [step, {said, ...held}] of states.entries()) {
    await open(held);
    for (const [k, source] of sources("U180").entries()) {
      const fresh = await ask(source);
      assert.deepEqual(said[k], fresh, "state " + step + ": " + source);
      if (fresh.count) found++;
    }
  }
  assert.ok(found > states.length * 4, "the queries find objects");

  // What is held: every state asked "near" one kind or another, each kind's rows remember a state of their own.
  await open({fields: {id: "b", kind: "pcb"}, library: [], items: []});
  await ask("track");
  geometries.length = inserted = 0;
  const large = board(3600), queries = sources("U1800"), rows = large.items;
  await open(large);
  for (const source of queries) await ask(source);
  assert.equal(live(), 1);
  assert.equal(inserted, rows.length);
  const one = heap();
  for (let step = 0; step < 9; step++) {
    rows[step + 1] = move(rows[step + 1]);
    await edit({changes: [[rows[step + 1].id, rows[step + 1]]]});
    await ask(queries[step % queries.length]);
  }
  assert.equal(geometries.length, 1, "no edit made another index");
  assert.equal(inserted, rows.length + 9, "an edit puts the changed object into it, no other");
  assert.equal(live(), 1);
  const nine = heap();
  assert.ok(nine < one * 1.2, "nine states of a board weigh as one: " + one + " bytes after the first, " + nine + " after the last");
  console.log("PASS " + states.length + " board states answer as a worker opened on each, and nine states hold one spatial index");
});
