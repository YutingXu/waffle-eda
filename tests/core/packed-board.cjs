"use strict";
// The packed board (app/kernel/model/packed-board.js): every row of a generated board, the repository's
// boards and, when they are in ~/.cache/waffle, three imported ones reads back with the same keys, order
// and values, bit for bit, also after edits; a view keeps its identity, cannot be written, and throws once
// released; a view given to releaseLater reads on while it is held and gives its slot back once it is not;
// and the bytes the tables hold for each object stay within a budget.
// Run: node tests/core/packed-board.cjs [--quick]   (--quick: no imported boards)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");
const oracle = require("../support/pour-oracle.cjs");
const P = require(appFile("packed-board.js"));
require("../pcb/dense-board.js");
const quick = process.argv.includes("--quick");

// deepStrictEqual tells -0 from 0 and an absent key from an undefined one, but not the order of keys.
const order = v => v !== null && typeof v === "object" ? Object.keys(v).map(k => [k, order(v[k])]) : 0;
function same(view, row, label) {
  const back = P.plain(view);
  assert.deepStrictEqual(back, row, label);
  assert.deepStrictEqual(order(back), order(row), label + ": key order");
  for (const key of Object.keys(row)) assert.deepStrictEqual(view[key], row[key], label + ": ." + key);
}
function random(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

// ---- Values ------------------------------------------------------------------------------------
{
  const track = {id: "a", kind: "track", width: .2, net: "GND", points: [[1, 2], [3.5, -4.25]]};
  // On the 1e-6 mm grid or not, a number is the one that went in. Whether it is on the grid is one answer for
  // the whole row, so each value is tried alone, in a coordinate and in a field that is not one.
  const grid = [0, 1, -1, .1, .2, .3, 1e-6, -1e-6, 123.456789, 2147.483647, -2147.483647, 2147.483646];
  const off = [-0, NaN, Infinity, -Infinity, 1 / 3, .1 + .2, 1e-7, 1.5e-6, .1000001, 123.4567891, 2147.483648, -2147.483648, 2147.4836475, 5e-324, 1e21,
    Number.MAX_SAFE_INTEGER, 1.0000000000000002, 501.19793842, 1.6128999999999998];
  const columns = row => { const B = P.make(); same(B.add(row), row, JSON.stringify(row)); return B.bytes(); };
  const small = columns(track);
  for (const v of [...grid, ...off]) {
    const exact = grid.includes(v) && !Object.is(v, -0), at = String(v);
    for (const row of [{...track, width: v}, {...track, points: [[1, 2], [v, 3]]}, {...track, points: [[1, v]]}]) {
      const held = columns(row);
      if (row.width === v || Number.isNaN(v) && Number.isNaN(row.width)) assert.equal(held.columns === small.columns, exact, at + " is held as an integer only when it reads back");
    }
  }
  // The one inexact number of a row need not be a coordinate: its points are kept whole too.
  same(P.make().add({...track, width: 1 / 3}), {...track, width: 1 / 3}, "an inexact width");
  assert.ok(columns({...track, width: 1 / 3}).points > small.points);
  // Every type a field can have, a type that changes between rows of one kind, and names of Object's own.
  const B = P.make(), rows = [
    {id: "1", kind: "x"}, {}, {kind: "x", id: "2"}, {id: 7, kind: null}, {id: "", kind: ""},
    {id: "3", kind: "x", a: null, b: undefined, c: true, d: false, e: "", f: "x".repeat(300), g: "Ω ↔ \ud800"},
    {id: "3", kind: "x", a: "null", b: 0, c: "true", d: 0, e: [], f: {}, g: [[1, 2]]},
    {id: "4", kind: "x", points: []}, {id: "5", kind: "x", points: [[1, 2, 3]]}, {id: "6", kind: "x", points: [[1, "2"]]}, {id: "7", kind: "x", points: null},
    {id: "8", kind: "x", points: "none"}, {id: "9", kind: "x", points: [[1, 2], null]}, {id: "10", kind: "x", points: [[NaN, -0], [Infinity, 1]]}, {id: "9b", kind: "x", points: [[1, 2, ,]]},
    {id: "11", kind: "x", points: Object.assign([[1, 2]], {closed: true})}, {id: "12", kind: "x", points: [Object.assign([1, 2], {bulge: 1})]}, {id: "13", kind: "x", points: [, [1, 2]]},
    {id: "14", kind: "x", constructor: "c", toString: 1, hasOwnProperty: true, valueOf: null}, JSON.parse('{"id":"15","kind":"x","__proto__":{"polluted":true},"z":1}'),
    {id: "16", kind: "x", pinNets: {"1": "A", "2": "B"}, arc: {c: [1, -0], r: 2}, 5: "five", 1: "one"}];
  const views = rows.map(B.add);
  rows.forEach((row, k) => same(views[k], row, "row " + k));
  assert.equal(views[0].constructor, Object, "a name of Object's own that another row has reads as on a plain row");
  assert.equal({}.polluted, undefined);
  assert.equal(views[0].pinNets, undefined, "a field another row has reads as absent");
  assert.equal(views.at(-1).pinNets, rows.at(-1).pinNets, "a nested value is kept by reference");
}

// ---- Views -------------------------------------------------------------------------------------
{
  const B = P.make(), row = {id: "a", kind: "via", x: 1, y: 2, net: "N1", note: undefined}, view = B.add(row);
  assert.ok(P.is(view) && !P.is(row) && !P.is(null) && !P.is("a"));
  assert.throws(() => { view.x = 5; }, TypeError);
  assert.throws(() => { view.unheard = 5; }, TypeError, "nor given a field");
  assert.throws(() => JSON.stringify([view]), /plain\(row\)/);
  assert.equal(view.x, 1);
  for (const r of [view, row]) assert.deepEqual(["id", "x", "note", "drill", "points", "constructor", "no such"].map(k => P.has(r, k)), [true, true, true, false, false, false, false]);
  assert.equal(P.plain(row), row, "a plain row is itself");

  // A replaced row keeps its view, and the view given back holds what it was.
  const change = [{...row, x: 9}, {id: "a", kind: "via", x: 1 / 3, y: 2}, {id: "b", kind: "track", points: [[0, 0], [1, 1]]}, row];
  let was = row;
  for (const next of change) {
    const past = B.replace(view, next);
    same(past, was, "the row as it was"); same(view, next, "the row as it is");
    B.release(past);
    was = next;
  }
}

// ---- Slots used again --------------------------------------------------------------------------
{
  const B = P.make(), via = (id, x) => ({id, kind: "via", x, y: 0, net: "N" + id}), live = B.add(via("a", 1));
  const past = B.replace(live, via("a", 2)), older = B.replace(live, via("a", 3)), before = B.bytes();
  B.release(past);
  const next = B.add(via("b", 4));
  assert.equal(B.bytes().rows, 3); assert.equal(B.bytes().columns, before.columns, "the slot is used again");
  // Its new row never shows through the view that had it.
  for (const read of [() => past.x, () => past.net, () => past.id, () => P.plain(past), () => P.has(past, "x"), () => P.pointCount(past), () => P.readPoints(past, []), () => B.release(past), () => B.replace(past, via("c", 1))])
    assert.throws(read, /read after its release/);
  same(older, via("a", 2), "a row still in the history"); same(live, via("a", 3), "live"); same(next, via("b", 4), "new");
}

// ---- Points ------------------------------------------------------------------------------------
{
  const B = P.make(), out = [];
  for (const row of [{id: "a", kind: "t", points: [[1, 2], [3, 4], [-5.5, 6]]}, {id: "b", kind: "t", points: [[1 / 3, -0]]}, {id: "c", kind: "t", points: []}, {id: "d", kind: "t"},
    {id: "e", kind: "t", points: "none"}, {id: "f", kind: "t", points: [[1, 2, 3], [4, 5, 6]]}]) for (const r of [row, B.add(row)]) {
    const want = Array.isArray(row.points) ? row.points : [];
    assert.equal(P.pointCount(r), want.length);
    const flat = P.is(r) && Array.isArray(row.points) && want.every(q => q.length === 2);
    assert.equal(P.readPoints(r, out), flat ? want.length : -1);
    if (flat) assert.deepStrictEqual(out.slice(0, 2 * want.length), want.flat());
  }
}

// A path changed over and over: the pool gives its room back, and the paths that did not change stay.
{
  const B = P.make(), path = n => ({id: "p" + n, kind: "t", points: Array.from({length: 50}, (_, k) => [k + n / 8, k % 2 ? 1 / 3 : -n])});
  const views = Array.from({length: 40}, (_, n) => B.add(path(n))), start = B.bytes().points;
  for (let k = 0; k < 5000; k++) B.release(B.replace(views[k % 20], path(k % 20)));
  assert.ok(B.bytes().points <= 4 * start, "5,000 changes: " + B.bytes().points + " bytes, " + start + " at first");
  views.forEach((view, n) => same(view, path(n), "path " + n));
}

// ---- Boards ------------------------------------------------------------------------------------
const corpus = path.join(process.env.HOME || "", ".cache/waffle/permissive-corpus/altium");
const load = file => oracle.load([{name: path.basename(file), bytes: new Uint8Array(fs.readFileSync(file))}]).board.items;
function dense(n) {
  const {d: board} = makeWaffleBenchmarkBoard(n), net = y => "N" + Math.floor(y / 3.44) % 9;
  for (const i of board.items) { if (i.kind === "part") i.pinNets = {"1": net(i.y), "2": net(i.y)}; else i.net = net(i.y ?? i.points[0][1]); }
  return board.items;
}
const boards = [["generated", () => dense(120)], ["example", () => WaffleParts.example().documents.find(d => d.kind === "pcb").items],
  ...["import/demo.kicad_pcb", "census/kicad/census.kicad_pcb"].map(f => [f, () => load(path.join(__dirname, "../fixtures", f))]),
  ...(quick ? [] : ["oak-bw1097/PCB/BW1097.PcbDoc", "imx8m-mini-som/iMX8M_CPU.PcbDoc", "odrive-v3/PCB.PcbDoc"].map(f => path.join(corpus, f)).filter(f => fs.existsSync(f)).map(f => [path.basename(f), () => load(f)]))];
for (const [name, read] of boards) {
  const items = structuredClone(read()), B = P.make(), views = items.map(B.add);
  items.forEach((row, k) => same(views[k], row, name + " " + row.id));
  const held = B.bytes();
  assert.equal(held.rows, items.length);
  assert.equal(held.total, held.columns + held.points + held.strings + held.handles);
  console.log("  " + name + ": " + items.length + " rows, " + held.tables + " tables, " + (held.total / items.length).toFixed(1) + " bytes a row besides its view");
  // The generated board is on the grid; an imported one mostly is not until it is saved.
  if (name === "generated") assert.ok(held.total / items.length < 90, "a budget of 90 bytes a row: " + held.total / items.length);
  assert.ok(held.tables < 300, "tables stay few");

  // Rows changed, taken away and added many times over: all still read back, and nothing grows without end.
  const r = random(11), one = () => Math.floor(r() * items.length), past = [];
  let half;
  for (let k = 0; k < 6000; k++) {
    const at = one(), row = items[at];
    if (k % 7 === 0) {
      past.push([views[at], row]);
      items[at] = {...structuredClone(items[one()]), id: "n" + k}; views[at] = B.add(items[at]);
    } else {
      const next = k % 3 ? {...row, net: "E" + k} : row.points ? {...row, points: row.points.map(([x, y]) => [x + k % 5, y - 1])} : {...row, x: k / 8, y: 1 / 3};
      past.push([B.replace(views[at], next), row]);
      items[at] = next;
    }
    if (k === 3000) half = B.bytes();
    if (past.length > 100) { const [view, was] = past.shift(); if (k % 97 === 0) same(view, was, name + ": the history"); B.release(view); }
  }
  items.forEach((row, k) => same(views[k], row, name + ", edited: " + row.id));
  for (const [view, was] of past) { same(view, was, name + ": the history"); B.release(view); }
  const after = B.bytes();
  assert.equal(after.rows, items.length);
  // The second 3,000 edits find the room the first ones left. (A pool of points may be half garbage, and doubles then.)
  for (const [key, times] of [["columns", 1.25], ["points", 2.3], ["strings", 1.25], ["handles", 1.25]])
    assert.ok(after[key] <= times * half[key] + 4096, name + ": " + key + " after 6,000 edits " + after[key] + ", after 3,000 " + half[key]);
}
// The generated board as an import leaves it: no number on the grid. No budget: the figure is here to be seen.
{
  const off = v => typeof v === "number" ? v + 1 / 3e7 : Array.isArray(v) ? v.map(off) : v, B = P.make(), items = dense(120);
  for (const row of items) B.add(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, off(v)])));
  console.log("  generated, every number off the grid: " + (B.bytes().total / items.length).toFixed(1) + " bytes a row besides its view");
}

// ---- Released later ----------------------------------------------------------------------------
const via = (id, x) => ({id, kind: "via", x, y: 1 / 3, net: "N" + id}), line = (id, x) => ({id, kind: "track", net: "A", points: [[x, 0], [1, x]]});
{
  // Without FinalizationRegistry the slot is not used again, and is counted.
  const Registry = globalThis.FinalizationRegistry, module_ = P;
  globalThis.FinalizationRegistry = undefined;
  new Function("module", fs.readFileSync(appFile("packed-board.js"), "utf8"))(undefined);
  const Q = globalThis.WafflePackedBoard, B = Q.make(), old = B.add(via("a", 1));
  globalThis.FinalizationRegistry = Registry; globalThis.WafflePackedBoard = module_;
  B.releaseLater(old); B.add(via("b", 2));
  assert.deepEqual([B.bytes().rows, B.bytes().leaving, old.x], [2, 1, 1]);
}
const collect = globalThis.gc || (() => { try { require("node:v8").setFlagsFromString("--expose-gc"); return require("node:vm").runInNewContext("gc"); } catch { return null; } })();
async function releasedLater() {
  if (typeof FinalizationRegistry !== "function" || typeof collect !== "function") { console.log("skipped - slots released once their views are collected (needs gc)"); return; }
  const settle = async () => { for (let k = 0; k < 3; k++) { collect(); await new Promise(done => setTimeout(done, 0)); } };
  const B = P.make(), live = Array.from({length: 500}, (_, k) => B.add(k % 2 ? via("v" + k, k) : line("t" + k, k)));
  let edits = 0;
  const edit = () => { const at = edits * 7 % live.length; B.releaseLater(live[at]); live[at] = B.add(at % 2 ? via("v" + at, edits) : line("t" + at, edits)); edits++; };
  // A holder that keeps a replaced row reads what it was, however late, and its slot is nobody else's.
  const held = live[7]; for (let k = 0; k < 500; k++) edit();
  await settle();
  assert.ok(B.bytes().leaving <= 2 && B.bytes().leaving >= 1, "every row but the held one has gone: " + B.bytes().leaving);
  same(held, via("v7", 7), "a replaced row that is still held");
  // 20,000 edits, collected every 200: the tables stay as they were after the first few.
  let early;
  for (let k = 1; k <= 100; k++) { for (let n = 0; n < 200; n++) edit(); await settle(); if (k === 5) early = B.bytes(); }
  const end = B.bytes();
  assert.ok(end.rows <= live.length + 2, "slots are used again: " + end.rows + " rows");
  for (const [key, times] of [["columns", 1.5], ["points", 2.5], ["strings", 1.5]]) assert.ok(end[key] <= times * early[key], key + " after 21,000 edits: " + end[key] + ", after 1,500: " + early[key]);
  // Collected late: the tables hold the rows there are and one for each edit since, and that room serves the edits after.
  let most = 0;
  for (let k = 0; k < 4; k++) {
    const before = B.bytes().rows;
    for (let n = 0; n < 3000; n++) edit();
    const late = B.bytes(); assert.ok(late.rows <= before + 3000 && late.rows - late.leaving === live.length, "one row an edit: " + late.rows);
    if (k === 1) most = late.columns; else if (k > 1) assert.ok(late.columns <= 1.1 * most, "round " + k + ": " + late.columns + ", " + most);
    await settle();
  }
  live.forEach((view, at) => assert.equal(view.id, (at % 2 ? "v" : "t") + at));
  same(held, via("v7", 7), "the held row at the end");
}
require("../support/async-suite.cjs")(async () => { await releasedLater(); console.log("packed board: passed"); });
