"use strict";
// The packed board (app/kernel/model/packed-board.js): every row of a generated board, the repository's
// boards and, when they are in ~/.cache/waffle, three imported ones reads back with the same keys, order
// and values, bit for bit, also after edits; a view keeps its identity, cannot be written, and throws once
// released; a view given to releaseLater reads on while it is held and gives its slot back once it is not;
// and the bytes the board holds stay within a budget and never pass those of plain rows by much.
// Boards are held both as shipped and with a table for every shape (make(1)).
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
  const columns = row => { const B = P.make(1); same(B.add(row), row, JSON.stringify(row)); return B.bytes(); };
  const small = columns(track);
  for (const v of [...grid, ...off]) {
    const exact = grid.includes(v) && !Object.is(v, -0), at = String(v);
    for (const row of [{...track, width: v}, {...track, points: [[1, 2], [v, 3]]}, {...track, points: [[1, v]]}]) {
      const held = columns(row);
      if (row.width === v || Number.isNaN(v) && Number.isNaN(row.width)) assert.equal(held.columns === small.columns, exact, at + " is held as an integer only when it reads back");
    }
  }
  // The one inexact number of a row need not be a coordinate: its points are kept whole too.
  same(P.make(1).add({...track, width: 1 / 3}), {...track, width: 1 / 3}, "an inexact width");
  assert.ok(columns({...track, width: 1 / 3}).points > small.points);
  // Every type a field can have, a type that changes between rows of one kind, and names of Object's own.
  const B = P.make(1), L = P.make(), rows = [
    {id: "1", kind: "x"}, {}, {kind: "x", id: "2"}, {id: 7, kind: null}, {id: "", kind: ""},
    {id: "3", kind: "x", a: null, b: undefined, c: true, d: false, e: "", f: "x".repeat(300), g: "Ω ↔ \ud800"},
    {id: "3", kind: "x", a: "null", b: 0, c: "true", d: 0, e: [], f: {}, g: [[1, 2]]},
    {id: "4", kind: "x", points: []}, {id: "5", kind: "x", points: [[1, 2, 3]]}, {id: "6", kind: "x", points: [[1, "2"]]}, {id: "7", kind: "x", points: null},
    {id: "8", kind: "x", points: "none"}, {id: "9", kind: "x", points: [[1, 2], null]}, {id: "10", kind: "x", points: [[NaN, -0], [Infinity, 1]]}, {id: "9b", kind: "x", points: [[1, 2, ,]]},
    {id: "11", kind: "x", points: Object.assign([[1, 2]], {closed: true})}, {id: "12", kind: "x", points: [Object.assign([1, 2], {bulge: 1})]}, {id: "13", kind: "x", points: [, [1, 2]]},
    {id: "14", kind: "x", constructor: "c", toString: 1, hasOwnProperty: true, valueOf: null}, JSON.parse('{"id":"15","kind":"x","__proto__":{"polluted":true},"z":1}'),
    {id: "16", kind: "x", pinNets: {"1": "A", "2": "B"}, arc: {c: [1, -0], r: 2}, 5: "five", 1: "one"}];
  // One shape but for a null and an undefined.
  rows.push({id: "17", kind: "y", a: null}, {id: "18", kind: "y", a: undefined});
  const views = rows.map(B.add), loose = rows.map(L.add);
  rows.forEach((row, k) => { same(views[k], row, "row " + k); same(loose[k], row, "loose row " + k); });
  assert.deepEqual([L.bytes().tables, L.bytes().rows], [0, rows.length]);
  for (const key of ["a", "pinNets", "constructor", "no such", "id"]) rows.forEach((row, k) => { for (const view of [views[k], loose[k]]) assert.deepEqual([view[key], P.has(view, key)], [row[key], Object.hasOwn(row, key)]); });
  assert.equal(views[0].constructor, Object, "a name of Object's own that another row has reads as on a plain row");
  assert.equal({}.polluted, undefined);
  assert.equal(views[0].pinNets, undefined, "a field another row has reads as absent");
  assert.equal(views.at(-3).pinNets, rows.at(-3).pinNets, "a nested value is kept by reference");
}

// ---- Views -------------------------------------------------------------------------------------
{
  const B = P.make(1), row = {id: "a", kind: "via", x: 1, y: 2, net: "N1", note: undefined}, view = B.add(row);
  assert.ok(P.is(view) && !P.is(row) && !P.is(null) && !P.is("a"));
  assert.throws(() => { view.x = 5; }, TypeError);
  assert.throws(() => { view.unheard = 5; }, TypeError, "nor given a field");
  assert.throws(() => JSON.stringify([view]), /plain\(row\)/);
  assert.equal(view.x, 1);
  for (const r of [view, row]) assert.deepEqual(["id", "x", "note", "drill", "points", "constructor", "no such"].map(k => P.has(r, k)), [true, true, true, false, false, false, false]);
  assert.equal(P.plain(row), row, "a plain row is itself");
  // The plain row of a view is the caller's to change, in a table or loose.
  for (const many of [1, undefined]) { const held = P.make(many).add({...row}), copy = P.plain(held); copy.x = 77; copy.more = 1; same(held, row, "after its copy was changed"); assert.notEqual(P.plain(held), P.plain(held)); }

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

// ---- A view given as a row ---------------------------------------------------------------------
for (const many of [1, undefined]) {
  // An undo hands back the row as it was.
  const B = P.make(many), old = {id: "a", kind: "via", x: 1, net: "N", points: [[1, 2]]}, now = {...old, x: 2}, view = B.add(old), past = B.replace(view, now), redo = B.replace(view, past);
  same(view, old, "undone"); same(redo, now, "to be redone"); same(B.add(past), old, "added"); same(P.make(many).add(past), old, "in another board");
  same(B.replace(view, view), old, "for itself"); same(view, old, "for itself");
}

// ---- Rare shapes ---------------------------------------------------------------------------------
{
  const B = P.make(), row = (n, more) => ({id: "r" + n, kind: "part", x: n / 4, value: "v" + n, pinNets: {"1": "N" + n}, points: [[n, 1]], ...more}), rows = Array.from({length: 200}, (_, n) => row(n));
  const views = rows.slice(0, 60).map(B.add), changed = B.replace(views[5], row(5, {x: 500})), other = B.add(row("other", {note: 1})), gone = B.add(row("gone"));
  B.release(gone);
  const later = [views[5], changed];
  assert.deepEqual([B.bytes().tables, B.bytes().rows, B.bytes().fixed], [0, 62, 0], "61 rows of one shape and one of another");
  views.push(...rows.slice(60, 62).map(B.add));
  assert.equal(B.bytes().tables, 0);
  // The 64th row brings the table. The ones before it stay as they are, history and all.
  const last = B.add(rows[62]), held = B.bytes();
  assert.deepEqual([held.tables, held.rows], [1, 65]);
  rows.slice(0, 62).forEach((r, n) => { if (n !== 5) same(views[n], r, "before the table " + n); });
  same(later[0], row(5, {x: 500}), "a replaced row"); same(later[1], rows[5], "and as it was"); same(other, row("other", {note: 1}), "a row of another shape"); same(last, rows[62], "the 64th");
  assert.throws(() => gone.x, /read after its release/);
  // Between the loose rows and the table.
  const was = B.replace(views[0], row(0, {note: 2}));
  same(was, rows[0], "as it came"); same(views[0], row(0, {note: 2}), "loose");
  B.release(was); B.release(B.replace(views[0], rows[0]));
  assert.ok(B.bytes().columns > 0 && P.readPoints(views[0], []) === 1); same(views[0], rows[0], "in the table");
  B.release(B.replace(views[0], row(0, {note: 2}))); same(views[0], row(0, {note: 2}), "loose again");
  B.release(B.replace(views[0], rows[0])); same(views[0], rows[0], "back");
  // Only rows that are there count.
  const C = P.make();
  for (let n = 0; n < 500; n++) C.release(C.add(row(n)));
  assert.deepEqual([C.bytes().tables, C.bytes().rows, C.bytes().loose], [0, 0, 24]);
}
// Shapes whose numbers are the same: with this hash, all of them.
{
  const {imul} = Math;
  try {
    Math.imul = () => 0;
    for (const many of [1, 5]) {
      const B = P.make(many), rows = [{id: "a", kind: "t", a: 1}, {id: "b", kind: "t", a: 1 / 3}, {id: "c", kind: "t", b: 1}, {id: "d", kind: "v", b: 1}, {id: "e", kind: "t", b: null}, {id: "f", kind: "t", b: undefined},
        {id: "g", kind: "t", b: "1"}, {id: "h", kind: "t", b: 1, a: 1}, {id: "i", kind: "t", a: 1, b: 1}, {id: "j", kind: "t"}, {id: "k", kind: "t", b: []},
        {id: "l", kind: "t", points: [[1, 2]]}, {id: "m", kind: "t", points: [[1 / 3, 2]]}], views = Array.from({length: 6 * rows.length}, (_, k) => B.add({...rows[k % rows.length]}));
      views.forEach((view, k) => same(view, rows[k % rows.length], "row " + k));
      if (many === 1) assert.equal(B.bytes().tables, rows.length, "a table a shape");
    }
  } finally { Math.imul = imul; }
}

// ---- Slots used again --------------------------------------------------------------------------
{
  const B = P.make(1), via = (id, x) => ({id, kind: "via", x, y: 0, net: "N" + id}), live = B.add(via("a", 1));
  const past = B.replace(live, via("a", 2)), older = B.replace(live, via("a", 3)), before = B.bytes();
  B.release(past);
  const next = B.add(via("b", 4));
  assert.equal(B.bytes().rows, 3); assert.equal(B.bytes().columns, before.columns, "the slot is used again");
  // Its new row never shows through the view that had it.
  for (const read of [() => past.x, () => past.net, () => past.id, () => P.plain(past), () => P.has(past, "x"), () => P.pointCount(past), () => P.ofKind([past], "via"), () => P.readPoints(past, []), () => B.release(past), () => B.replace(past, via("c", 1))])
    assert.throws(read, /read after its release/);
  same(older, via("a", 2), "a row still in the history"); same(live, via("a", 3), "live"); same(next, via("b", 4), "new");
}

// ---- Points ------------------------------------------------------------------------------------
{
  const B = P.make(1), out = [];
  for (const row of [{id: "a", kind: "t", points: [[1, 2], [3, 4], [-5.5, 6]]}, {id: "b", kind: "t", points: [[1 / 3, -0]]}, {id: "c", kind: "t", points: []}, {id: "d", kind: "t"},
    {id: "e", kind: "t", points: "none"}, {id: "f", kind: "t", points: [[1, 2, 3], [4, 5, 6]]}]) for (const r of [row, B.add(row)]) {
    const want = Array.isArray(row.points) ? row.points : [];
    assert.equal(P.pointCount(r), want.length);
    const flat = P.is(r) && Array.isArray(row.points) && want.every(q => q.length === 2);
    assert.equal(P.readPoints(r, out), flat ? want.length : -1);
    if (flat) assert.deepStrictEqual(out.slice(0, 2 * want.length), want.flat());
  }
}

// ---- Kinds -------------------------------------------------------------------------------------
// Rows in tables, loose ones and plain ones; kinds that are no string, and none.
{
  const B = P.make(3), kinds = ["via", "track", "via", 7, "via", undefined, "via", 7, "polygon", 7, "track", null, 7];
  const plain = kinds.map((kind, n) => ({id: "k" + n, kind, x: n})).concat({id: "none", x: 1}), rows = plain.map((row, n) => n % 5 === 4 ? row : B.add({...row}));
  assert.ok(B.bytes().tables > 1 && rows.some(r => !P.is(r)));
  for (const kind of new Set([...kinds, "pad"])) assert.deepStrictEqual(P.ofKind(rows, kind).map(r => r.id), plain.filter(r => r.kind === kind).map(r => r.id));
}

// A path changed over and over: the pool gives its room back, and the paths that did not change stay.
{
  const B = P.make(1), path = n => ({id: "p" + n, kind: "t", points: Array.from({length: 50}, (_, k) => [k + n / 8, k % 2 ? 1 / 3 : -n])});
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
const generated = dense(120);
const boards = [["generated", () => generated], ["example", () => WaffleParts.example().documents.find(d => d.kind === "pcb").items],
  ...["import/demo.kicad_pcb", "census/kicad/census.kicad_pcb"].map(f => [f, () => load(path.join(__dirname, "../fixtures", f))]),
  ...(quick ? [] : ["oak-bw1097/PCB/BW1097.PcbDoc", "imx8m-mini-som/iMX8M_CPU.PcbDoc", "odrive-v3/PCB.PcbDoc"].map(f => path.join(corpus, f)).filter(f => fs.existsSync(f)).map(f => [path.basename(f), () => load(f)]))];
for (const [board, read] of boards) for (const many of [1, undefined]) {
  const name = board + (many ? ", a table for every shape" : ""), items = structuredClone(read()), B = P.make(many), views = items.map(B.add);
  items.forEach((row, k) => same(views[k], row, name + " " + row.id));
  const held = B.bytes();
  assert.equal(held.rows, items.length);
  assert.equal(held.total, held.columns + held.points + held.strings + held.handles + held.loose + held.fixed);
  console.log("  " + name + ": " + items.length + " rows, " + held.tables + " tables, " + (held.total / items.length).toFixed(1) + " bytes a row besides its view");
  // The generated board is on the grid; an imported one mostly is not until it is saved.
  // Of each shape, the 63 rows that came before its table are plain ones: a fixed cost, whatever the board's size.
  if (board === "generated") {
    assert.ok((held.total - held.loose) / items.length < 94, "a budget of 94 bytes a row, its tables included: " + (held.total - held.loose) / items.length);
    assert.ok(held.loose <= 63 * 400 * held.tables + 100, "at most 63 plain rows a table: " + held.loose);
  }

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
  // As shipped, a small board's rows and history can bring a table late: its total then.
  for (const [key, times] of many ? [["columns", 1.25], ["points", 2.3], ["strings", 1.25], ["handles", 1.25]] : [["total", 1.5]])
    assert.ok(after[key] <= times * half[key] + (many ? 4096 : 65536), name + ": " + key + " after 6,000 edits " + after[key] + ", after 3,000 " + half[key]);
}
// The generated board as an import leaves it: no number on the grid. No budget: the figure is here to be seen.
{
  const off = v => typeof v === "number" ? v + 1 / 3e7 : Array.isArray(v) ? v.map(off) : v, B = P.make(1), items = dense(120);
  for (const row of items) B.add(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, off(v)])));
  console.log("  generated, every number off the grid: " + (B.bytes().total / items.length).toFixed(1) + " bytes a row besides its view");
}

const gc = globalThis.gc || (() => { try { require("node:v8").setFlagsFromString("--expose-gc"); return require("node:vm").runInNewContext("gc"); } catch { return null; } })();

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
async function releasedLater(many) {
  if (typeof FinalizationRegistry !== "function" || typeof gc !== "function") { console.log("skipped - slots released once their views are collected (needs gc)"); return; }
  const settle = async () => { for (let k = 0; k < 3; k++) { gc(); await new Promise(done => setTimeout(done, 0)); } };
  const B = P.make(many), live = Array.from({length: 500}, (_, k) => B.add(k % 2 ? via("v" + k, k) : line("t" + k, k)));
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

// ---- Memory --------------------------------------------------------------------------------------
async function memory() {
  if (typeof gc !== "function" || typeof process === "undefined" || !process.memoryUsage) { console.log("skipped - the module's heap (needs Node's gc)"); return; }
  const settled = async () => { for (let k = 0; k < 4; k++) { gc(); await new Promise(done => setTimeout(done, 2)); } };
  const heap = async () => { await settled(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; };
  // What a released row held is let go: its nested values, and its id.
  for (const many of [1, undefined]) {
    const B = P.make(many), ref = (() => { const row = {id: "x".repeat(1000), kind: "part", pinNets: {"1": "A"}}; B.release(B.add(row)); return new WeakRef(row.pinNets); })();
    await settled();
    assert.equal(ref.deref(), undefined, "a nested value"); assert.ok(B.bytes().total < 2000, "an id: " + B.bytes().total);
  }
  // What bytes() says of a table's own cost is what it is: shapes of 64 rows each. A view is 40 bytes.
  for (const columns of [10, 20]) {
    const {real, held} = cost({columns, how: "packed"}), n = 5000;
    assert.ok(held.tables >= 78 && Math.abs(real - 40 - held.total / n) < .2 * real, columns + " columns, 64 rows a table: " + (real - 40).toFixed(1) + " bytes a row, " + (held.total / n).toFixed(1) + " by bytes()");
  }
  // Optional fields, each there or not: with 14, nearly every row has a shape of its own. The most that a row costs
  // is the plain row, its view (40), its places in the lists and its shape's count (48 with their spare room), and
  // the list of its keys: V8 makes one for each shape whose keys are read, of a plain row too. A shape with just over
  // 64 rows has 63 plain ones and its table besides (fixed).
  for (const fields of [0, 4, 6, 8, 10, 14]) {
    const [plain, read, packed] = ["plain", "read", "packed"].map(how => cost({fields, how}));
    console.log("  " + fields + " optional fields: " + packed.held.tables + " tables, " + packed.real.toFixed(0) + " bytes a row with its view, " + plain.real.toFixed(0) + " as plain objects, " + read.real.toFixed(0) + " once their keys are read");
    assert.ok(plain.real > 100 && packed.real <= read.real + 40 + 48 + packed.held.fixed / 5000, "never much above plain rows: " + packed.real);
  }
}
// A case of tests/support/packed-cost.cjs, in a process that holds nothing else that could be let go meanwhile.
function cost(wanted) {
  const {status, stdout, stderr} = require("node:child_process").spawnSync(process.execPath, ["--expose-gc", path.join(__dirname, "../support/packed-cost.cjs"), JSON.stringify(wanted)], {encoding: "utf8"});
  assert.equal(status, 0, stderr);
  return JSON.parse(stdout);
}
// ---- Page-thread coordinate packing (packPoints) -----------------------------------------------
{
  const makeItems = () => [
    {id: "t0", kind: "track", layer: "Top", width: 0.2, points: [[0, 0], [1.25, -2.5], [10, 20]]},
    {id: "t1", kind: "track", layer: "Bottom", width: 0.15, points: [[1 / 3, -0], [NaN, Infinity]]},
    {id: "v0", kind: "via", x: 5, y: 6, drill: 0.3, diameter: 0.6},
    {id: "t2", kind: "track", points: []},
  ];
  const orig = makeItems(), list = makeItems(), libShapes = [{kind: "path", layer: "Top Silk", points: [[-1, -1], [1, 1]]}];
  const res = P.packPoints([list, libShapes], {fresh: true, lists: true, minPoints: 1});
  assert.deepEqual(res, {packed: 3, points: 7}, "packs grid, off-grid, and library shape paths together");
  assert.equal(P.isPointsPacked(list[0]), true);
  assert.equal(P.isPointsPacked(list[1]), true);
  assert.equal(P.isPointsPacked(list[2]), false);
  assert.equal(P.isPointsPacked(libShapes[0]), true);
  // Zero-copy pointCount and readPoints do not unpack the item.
  const flat = new Float64Array(6);
  assert.equal(P.pointCount(list[0]), 3);
  assert.equal(P.readPoints(list[0], flat), 3);
  assert.deepEqual([...flat], [0, 0, 1.25, -2.5, 10, 20]);
  assert.equal(P.isPointsPacked(list[0]), true, "readPoints leaves packed item packed");
  assert.equal(P.pointCount(list[1]), 2);
  const wideOut = [];
  assert.equal(P.readPoints(list[1], wideOut), 2);
  assert.ok(Object.is(wideOut[1], -0) && Number.isNaN(wideOut[2]) && wideOut[3] === Infinity, "off-grid readPoints stays bit-exact");
  assert.equal(P.isPointsPacked(list[1]), true);
  // Exact plain-object behavior: key order, JSON, structuredClone, deepStrictEqual, and in-place mutation.
  const ref0 = list[0];
  assert.deepStrictEqual(Object.keys(list[0]), Object.keys(orig[0]), "packPoints preserves key order");
  assert.equal(JSON.stringify(list[0]), JSON.stringify(orig[0]), "JSON identical");
  assert.deepStrictEqual(structuredClone(list[0]), orig[0], "structuredClone identical");
  assert.deepStrictEqual(list[1], orig[1], "off-grid deepStrictEqual bit-exact");
  assert.equal(P.isPointsPacked(list[0]), false, "reading .points materializes live array");
  list[0].points[0][0] = 42.5;
  list[0].points.push([99, 100]);
  assert.deepEqual(list[0].points[0], [42.5, 0], "in-place point edit sticks");
  assert.equal(list[0].points.length, 4, "in-place push sticks");
  // In-place repack preserves exact object identity (===) and re-packs mutated points!
  const rep = P.packPoints([list, libShapes], {lists: true, minPoints: 1});
  assert.equal(rep.packed, 2, "repacks both unpacked items in place");
  assert.equal(list[0], ref0, "in-place repack keeps exact === identity");
  assert.equal(P.isPointsPacked(list[0]), true);
  assert.equal(P.pointCount(list[0]), 4);
  assert.deepEqual(list[0].points[3], [99, 100], "repacked mutated points read back identically");
  list[0].points = null;
  assert.equal(list[0].points, null, "setting points to null works cleanly");
  // Blocker 1: delete item.points + reassign must disarm stale pool/live slots so readPoints & repack never corrupt.
  const delList = [
    {id: "d0", kind: "track", points: [[1, 2], [3, 4]]},
    {id: "d1", kind: "track", points: [[5, 6], [7, 8]]},
  ];
  P.packPoints(delList, {fresh: true, minPoints: 1});
  assert.equal(P.isPointsPacked(delList[0]), true);
  delete delList[0].points;
  delList[0].points = [[99, 100]];
  assert.equal(P.isPointsPacked(delList[0]), false, "deleted accessor disarms packed state");
  assert.equal(P.pointCount(delList[0]), 1, "pointCount reads reassigned plain points");
  assert.equal(P.readPoints(delList[0], new Float64Array(4)), -1, "readPoints refuses stale pool after delete");
  // Unpacked before delete -> stale PTS_LIVE must not be repacked.
  void delList[1].points;
  assert.equal(P.isPointsPacked(delList[1]), false);
  delete delList[1].points;
  delList[1].points = [[77, 88]];
  assert.deepEqual(P.packPoints(delList, {minPoints: 1}), {packed: 0, points: 0}, "repack skips deleted-accessor items");
  assert.deepEqual(delList[1].points, [[77, 88]], "reassigned points stay intact after repack");
  // Polish 3: Object.create(Object.freeze(packedItem)) must not throw on read or write.
  const frz = [{id: "f0", kind: "track", points: [[1, 2], [3, 4]]}];
  P.packPoints(frz, {fresh: true, minPoints: 1});
  Object.freeze(frz[0]);
  const child = Object.create(frz[0]);
  assert.deepEqual(child.points, [[1, 2], [3, 4]], "prototype-delegating read on frozen packed item works");
  child.points = [[9, 10]];
  assert.deepEqual(child.points, [[9, 10]], "write on child shadows points without throwing on frozen prototype");
  assert.deepEqual(frz[0].points, [[1, 2], [3, 4]], "frozen prototype points stay unchanged");
}
require("../support/async-suite.cjs")(async () => { for (const many of [1, undefined, 1e9]) await releasedLater(many); await memory(); console.log("packed board: passed"); });
