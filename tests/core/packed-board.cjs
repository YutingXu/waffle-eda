"use strict";
// Packed board (app/kernel/model/packed-board.js): lossless round-trip, view identity & release,
// rare shapes, hash collisions, points/kinds, dense & imported boards, releaseLater, and memory budgets.
const {assert, eq, appFile, throwsAll, mulberry32, withGlobals, tick} = require("../support/kernel-test.cjs");
const fs = require("node:fs"), path = require("node:path"), oracle = require("../support/pour-oracle.cjs"), P = require(appFile("packed-board.js"));
require("../pcb/dense-board.js");
const quick = process.argv.includes("--quick"), order = v => v !== null && typeof v === "object" ? Object.keys(v).map(k => [k, order(v[k])]) : 0;
function same(view, row, label) {
  const back = P.plain(view); assert.deepStrictEqual(back, row, label); assert.deepStrictEqual(order(back), order(row), label);
  for (const key of Object.keys(row)) assert.deepStrictEqual(view[key], row[key], label + "." + key);
}
{ // Values, types & views
  const tr = {id: "a", kind: "track", width: .2, net: "GND", points: [[1, 2], [3.5, -4.25]]};
  const grid = [0, 1, -1, .1, .2, .3, 1e-6, -1e-6, 123.456789, 2147.483647, -2147.483647, 2147.483646];
  const off = [-0, NaN, Infinity, -Infinity, 1 / 3, .1 + .2, 1e-7, 1.5e-6, .1000001, 123.4567891, 2147.483648, -2147.483648, 2147.4836475,
    5e-324, 1e21, Number.MAX_SAFE_INTEGER, 1.0000000000000002, 501.19793842, 1.6128999999999998];
  const cols = row => { const B = P.make(1); same(B.add(row), row, JSON.stringify(row)); return B.bytes(); }, small = cols(tr);
  for (const v of [...grid, ...off]) {
    const exact = grid.includes(v) && !Object.is(v, -0);
    for (const row of [{...tr, width: v}, {...tr, points: [[1, 2], [v, 3]]}, {...tr, points: [[1, v]]}]) {
      const held = cols(row); if (row.width === v || Number.isNaN(v) && Number.isNaN(row.width)) assert.equal(held.columns === small.columns, exact, String(v));
    }
  }
  same(P.make(1).add({...tr, width: 1 / 3}), {...tr, width: 1 / 3}, "inexact"); assert.ok(cols({...tr, width: 1 / 3}).points > small.points);
  const B = P.make(1), L = P.make(), ptRow = (id, points) => ({id, kind: "x", points});
  const rows = [{id: "1", kind: "x"}, {}, {kind: "x", id: "2"}, {id: 7, kind: null}, {id: "", kind: ""},
    {id: "3", kind: "x", a: null, b: undefined, c: true, d: false, e: "", f: "x".repeat(300), g: "Ω ↔ \ud800"},
    {id: "3", kind: "x", a: "null", b: 0, c: "true", d: 0, e: [], f: {}, g: [[1, 2]]},
    ...[["4", []], ["5", [[1, 2, 3]]], ["6", [[1, "2"]]], ["7", null], ["8", "none"], ["9", [[1, 2], null]], ["10", [[NaN, -0], [Infinity, 1]]], ["9b", [[1, 2, ,]]],
      ["11", Object.assign([[1, 2]], {closed: true})], ["12", [Object.assign([1, 2], {bulge: 1})]], ["13", [, [1, 2]]]].map(([i, p]) => ptRow(i, p)),
    {id: "14", kind: "x", constructor: "c", toString: 1, hasOwnProperty: true, valueOf: null}, JSON.parse('{"id":"15","kind":"x","__proto__":{"polluted":true},"z":1}'),
    {id: "16", kind: "x", pinNets: {"1": "A", "2": "B"}, arc: {c: [1, -0], r: 2}, 5: "five", 1: "one"}, {id: "17", kind: "y", a: null}, {id: "18", kind: "y", a: undefined}];
  const views = rows.map(B.add), loose = rows.map(L.add);
  rows.forEach((row, k) => { same(views[k], row, "r" + k); same(loose[k], row, "l" + k); }); eq([L.bytes().tables, L.bytes().rows], [0, rows.length]);
  for (const key of ["a", "pinNets", "constructor", "no such", "id"])
    rows.forEach((row, k) => { for (const v of [views[k], loose[k]]) eq([v[key], P.has(v, key)], [row[key], Object.hasOwn(row, key)]); });
  assert.ok(views[0].constructor === Object && ({}).polluted === undefined && views[0].pinNets === undefined && views.at(-3).pinNets === rows.at(-3).pinNets);
  const row = {id: "a", kind: "via", x: 1, y: 2, net: "N1", note: undefined}, view = B.add(row);
  assert.ok(P.is(view) && !P.is(row) && !P.is(null) && !P.is("a") && view.x === 1 && P.plain(row) === row);
  throwsAll([[() => { view.x = 5; }, TypeError], [() => { view.unheard = 5; }, TypeError], [() => JSON.stringify([view]), /plain\(row\)/]]);
  for (const r of [view, row]) eq(["id", "x", "note", "drill", "points", "constructor", "no such"].map(k => P.has(r, k)), [true, true, true, false, false, false, false]);
  for (const many of [1, undefined]) {
    const held = P.make(many).add({...row}), cp = P.plain(held); cp.x = 77; cp.more = 1; same(held, row, "mut"); assert.notEqual(P.plain(held), P.plain(held));
    const M = P.make(many), old = {id: "a", kind: "via", x: 1, net: "N", points: [[1, 2]]}, now = {...old, x: 2}, v = M.add(old), past = M.replace(v, now), redo = M.replace(v, past);
    same(v, old, "u"); same(redo, now, "r"); same(M.add(past), old, "a"); same(P.make(many).add(past), old, "o"); same(M.replace(v, v), old, "s"); same(v, old, "s2");
  }
  let was = row;
  for (const next of [{...row, x: 9}, {id: "a", kind: "via", x: 1 / 3, y: 2}, {id: "b", kind: "track", points: [[0, 0], [1, 1]]}, row]) {
    const past = B.replace(view, next); same(past, was, "p"); same(view, next, "n"); B.release(past); was = next;
  }
}
{ // Rare shapes, hash collisions, slot reuse, points, kinds & pool compaction
  const B = P.make(), row = (n, more) => ({id: "r" + n, kind: "part", x: n / 4, value: "v" + n, pinNets: {"1": "N" + n}, points: [[n, 1]], ...more});
  const rows = Array.from({length: 200}, (_, n) => row(n)), views = rows.slice(0, 60).map(B.add);
  const chg = B.replace(views[5], row(5, {x: 500})), other = B.add(row("other", {note: 1})), gone = B.add(row("gone")); B.release(gone);
  eq([B.bytes().tables, B.bytes().rows, B.bytes().fixed], [0, 62, 0]);
  views.push(...rows.slice(60, 62).map(B.add)); assert.equal(B.bytes().tables, 0);
  const last = B.add(rows[62]); eq([B.bytes().tables, B.bytes().rows], [1, 65]);
  rows.slice(0, 62).forEach((r, n) => { if (n !== 5) same(views[n], r, "b" + n); });
  same(views[5], row(5, {x: 500}), "rep"); same(chg, rows[5], "was"); same(other, row("other", {note: 1}), "oth"); same(last, rows[62], "64");
  assert.throws(() => gone.x, /read after its release/);
  const was = B.replace(views[0], row(0, {note: 2})); same(was, rows[0], "was"); same(views[0], row(0, {note: 2}), "loose");
  B.release(was); B.release(B.replace(views[0], rows[0])); assert.ok(B.bytes().columns > 0 && P.readPoints(views[0], []) === 1); same(views[0], rows[0], "tbl");
  B.release(B.replace(views[0], row(0, {note: 2}))); same(views[0], row(0, {note: 2}), "l2"); B.release(B.replace(views[0], rows[0])); same(views[0], rows[0], "bk");
  const C = P.make(); for (let n = 0; n < 500; n++) C.release(C.add(row(n))); eq([C.bytes().tables, C.bytes().rows, C.bytes().loose], [0, 0, 24]);
  const {imul} = Math;
  try {
    Math.imul = () => 0;
    for (const many of [1, 5]) {
      const M = P.make(many), rws = [{id: "a", kind: "t", a: 1}, {id: "b", kind: "t", a: 1 / 3}, {id: "c", kind: "t", b: 1}, {id: "d", kind: "v", b: 1},
        {id: "e", kind: "t", b: null}, {id: "f", kind: "t", b: undefined}, {id: "g", kind: "t", b: "1"}, {id: "h", kind: "t", b: 1, a: 1}, {id: "i", kind: "t", a: 1, b: 1},
        {id: "j", kind: "t"}, {id: "k", kind: "t", b: []}, {id: "l", kind: "t", points: [[1, 2]]}, {id: "m", kind: "t", points: [[1 / 3, 2]]}];
      Array.from({length: 6 * rws.length}, (_, k) => M.add({...rws[k % rws.length]})).forEach((v, k) => same(v, rws[k % rws.length], "col" + k));
      if (many === 1) assert.equal(M.bytes().tables, rws.length);
    }
  } finally { Math.imul = imul; }
  const S = P.make(1), mkV = (id, x) => ({id, kind: "via", x, y: 0, net: "N" + id}), live = S.add(mkV("a", 1));
  const past = S.replace(live, mkV("a", 2)), older = S.replace(live, mkV("a", 3)), before = S.bytes(); S.release(past); const next = S.add(mkV("b", 4));
  eq([S.bytes().rows, S.bytes().columns], [3, before.columns]);
  throwsAll([() => past.x, () => past.net, () => past.id, () => P.plain(past), () => P.has(past, "x"), () => P.pointCount(past), () => P.ofKind([past], "via"),
    () => P.readPoints(past, []), () => S.release(past), () => S.replace(past, mkV("c", 1))].map(fn => [fn, /read after its release/]));
  same(older, mkV("a", 2), "o"); same(live, mkV("a", 3), "l"); same(next, mkV("b", 4), "n");
  const out = [], K = P.make(3), kinds = ["via", "track", "via", 7, "via", undefined, "via", 7, "polygon", 7, "track", null, 7];
  for (const r of [{id: "a", kind: "t", points: [[1, 2], [3, 4], [-5.5, 6]]}, {id: "b", kind: "t", points: [[1 / 3, -0]]}, {id: "c", kind: "t", points: []},
    {id: "d", kind: "t"}, {id: "e", kind: "t", points: "none"}, {id: "f", kind: "t", points: [[1, 2, 3], [4, 5, 6]]}])
    for (const v of [r, S.add(r)]) {
      const want = Array.isArray(r.points) ? r.points : [], flat = P.is(v) && Array.isArray(r.points) && want.every(q => q.length === 2);
      eq([P.pointCount(v), P.readPoints(v, out)], [want.length, flat ? want.length : -1]); if (flat) assert.deepStrictEqual(out.slice(0, 2 * want.length), want.flat());
    }
  const plain = kinds.map((kind, n) => ({id: "k" + n, kind, x: n})).concat({id: "none", x: 1}), mixed = plain.map((r, n) => n % 5 === 4 ? r : K.add({...r}));
  assert.ok(K.bytes().tables > 1 && mixed.some(r => !P.is(r)));
  for (const kind of new Set([...kinds, "pad"])) assert.deepStrictEqual(P.ofKind(mixed, kind).map(r => r.id), plain.filter(r => r.kind === kind).map(r => r.id));
  const PM = P.make(1), mkP = n => ({id: "p" + n, kind: "t", points: Array.from({length: 50}, (_, k) => [k + n / 8, k % 2 ? 1 / 3 : -n])});
  const pvs = Array.from({length: 40}, (_, n) => PM.add(mkP(n))), start = PM.bytes().points;
  for (let k = 0; k < 5000; k++) PM.release(PM.replace(pvs[k % 20], mkP(k % 20)));
  assert.ok(PM.bytes().points <= 4 * start); pvs.forEach((v, n) => same(v, mkP(n), "p" + n));
}
{ // packPoints: page items stay plain objects, their paths wait in a pool
  const mk = () => [{id: "t0", kind: "track", width: .2, points: [[0, 0], [1.25, -2.5], [10, 20]]}, {id: "t1", kind: "track", points: [[1 / 3, -0], [NaN, Infinity]], width: .15},
    {id: "v0", kind: "via", x: 5, y: 6}, {id: "t2", kind: "track", points: []}, {id: "t3", kind: "track", points: [[1, 2, 3]]}, JSON.parse('{"id":"t4","__proto__":{"a":1},"points":[[7,8]]}')];
  const orig = mk(), list = mk(), shapes = [{kind: "path", points: [[-1, -1], [1, 1]]}], lists = [list, shapes], packed = () => list.map(P.isPointsPacked), out = [];
  eq([P.packPoints(lists, {fresh: true, lists: true}), packed().some(Boolean)], [{packed: 0, points: 0}, false]); // below minPoints
  eq([P.packPoints(lists, {fresh: true, lists: true, minPoints: 1}), packed(), P.isPointsPacked(shapes[0])], [{packed: 4, points: 8}, [true, true, false, false, false, true], true]);
  for (const k of [0, 1]) { eq([P.pointCount(list[k]), P.readPoints(list[k], out)], [orig[k].points.length, orig[k].points.length]); assert.deepStrictEqual(out.slice(0, 2 * orig[k].points.length), orig[k].points.flat()); }
  eq(packed().slice(0, 2), [true, true]);
  list.forEach((item, k) => { assert.deepStrictEqual(Object.keys(item), Object.keys(orig[k])); assert.equal(JSON.stringify(item), JSON.stringify(orig[k])); assert.deepStrictEqual(structuredClone(item), structuredClone(orig[k])); assert.deepStrictEqual({...item}, {...orig[k]}); });
  const [first] = list; first.points[0][0] = 42.5; first.points.push([99, 100]); // a read makes them live, an edit of them stays
  eq([packed()[0], P.packPoints(lists, {lists: true, minPoints: 1}).packed, list[0] === first, packed()[0], P.pointCount(first), first.points], [false, 3, true, true, 4, [[42.5, 0], [1.25, -2.5], [10, 20], [99, 100]]]);
  first.points = null; eq([first.points, P.pointCount(first), P.packPoints(list, {minPoints: 1}).packed], [null, 0, 0]);
  const gone = [{id: "d0", points: [[1, 2], [3, 4]]}, {id: "d1", points: [[5, 6], [7, 8]]}]; P.packPoints(gone, {fresh: true, minPoints: 1}); void gone[1].points;
  for (const item of gone) { delete item.points; item.points = [[77, 88]]; eq([P.isPointsPacked(item), P.pointCount(item), P.readPoints(item, out)], [false, 1, -1]); }
  eq([P.packPoints(gone, {minPoints: 1}).packed, gone[0].points, gone[1].points], [0, [[77, 88]], [[77, 88]]]);
  const cold = [{id: "f0", points: [[1, 2], [3, 4]]}]; P.packPoints(cold, {fresh: true, minPoints: 1}); const child = Object.create(Object.freeze(cold[0]));
  eq(child.points, [[1, 2], [3, 4]]); child.points = [[9, 10]]; eq([child.points, cold[0].points], [[[9, 10]], [[1, 2], [3, 4]]]);
}
// Boards, releaseLater & heap memory
const corpus = path.join(process.env.HOME || "", ".cache/waffle/permissive-corpus/altium");
const loadFile = f => oracle.load([{name: path.basename(f), bytes: new Uint8Array(fs.readFileSync(f))}]).board.items;
const dense = n => { const {d} = makeWaffleBenchmarkBoard(n), net = y => "N" + Math.floor(y / 3.44) % 9;
  for (const i of d.items) { if (i.kind === "part") i.pinNets = {"1": net(i.y), "2": net(i.y)}; else i.net = net(i.y ?? i.points[0][1]); } return d.items; };
const generated = dense(120), boards = [["generated", () => generated], ["example", () => WaffleParts.example().documents.find(d => d.kind === "pcb").items],
  ...["import/demo.kicad_pcb", "census/kicad/census.kicad_pcb"].map(f => [f, () => loadFile(path.join(__dirname, "../fixtures", f))]),
  ...(quick ? [] : ["oak-bw1097/PCB/BW1097.PcbDoc", "imx8m-mini-som/iMX8M_CPU.PcbDoc", "odrive-v3/PCB.PcbDoc"].map(f => path.join(corpus, f))
    .filter(f => fs.existsSync(f)).map(f => [path.basename(f), () => loadFile(f)]))];
for (const [board, read] of boards) for (const many of [1, undefined]) {
  const name = board + (many ? ",1" : ""), items = structuredClone(read()), B = P.make(many), views = items.map(B.add), held = B.bytes();
  items.forEach((r, k) => same(views[k], r, name + " " + r.id));
  eq([held.rows, held.total], [items.length, held.columns + held.points + held.strings + held.handles + held.loose + held.fixed]);
  if (board === "generated") assert.ok((held.total - held.loose) / items.length < 94 && held.loose <= 63 * 400 * held.tables + 100);
  const r = mulberry32(11), one = () => Math.floor(r() * items.length), past = []; let half;
  for (let k = 0; k < 6000; k++) {
    const at = one(), row = items[at];
    if (k % 7 === 0) { past.push([views[at], row]); items[at] = {...structuredClone(items[one()]), id: "n" + k}; views[at] = B.add(items[at]); }
    else { const nx = k % 3 ? {...row, net: "E" + k} : row.points ? {...row, points: row.points.map(([x, y]) => [x + k % 5, y - 1])} : {...row, x: k / 8, y: 1 / 3};
      past.push([B.replace(views[at], nx), row]); items[at] = nx; }
    if (k === 3000) half = B.bytes();
    if (past.length > 100) { const [v, was] = past.shift(); if (k % 97 === 0) same(v, was, name + ":h"); B.release(v); }
  }
  items.forEach((r, k) => same(views[k], r, name + ":e" + r.id)); for (const [v, was] of past) { same(v, was, name + ":h"); B.release(v); }
  const after = B.bytes(); assert.equal(after.rows, items.length);
  for (const [key, times] of many ? [["columns", 1.25], ["points", 2.3], ["strings", 1.25], ["handles", 1.25]] : [["total", 1.5]])
    assert.ok(after[key] <= times * half[key] + (many ? 4096 : 65536), name + ":" + key);
}
{ const off = v => typeof v === "number" ? v + 1 / 3e7 : Array.isArray(v) ? v.map(off) : v, B = P.make(1);
  for (const r of dense(120)) B.add(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, off(v)]))); }
const gc = globalThis.gc || (() => { try { require("node:v8").setFlagsFromString("--expose-gc"); return require("node:vm").runInNewContext("gc"); } catch { return null; } })();
const via = (id, x) => ({id, kind: "via", x, y: 1 / 3, net: "N" + id}), line = (id, x) => ({id, kind: "track", net: "A", points: [[x, 0], [1, x]]});
withGlobals({FinalizationRegistry: undefined, WafflePackedBoard: P}, () => {
  new Function("module", fs.readFileSync(appFile("packed-board.js"), "utf8"))(undefined);
  const B = globalThis.WafflePackedBoard.make(), old = B.add(via("a", 1)); B.releaseLater(old); B.add(via("b", 2)); eq([B.bytes().rows, B.bytes().leaving, old.x], [2, 1, 1]);
});
const cost = w => {
  const r = require("node:child_process").spawnSync(process.execPath, ["--expose-gc", path.join(__dirname, "../support/packed-cost.cjs"), JSON.stringify(w)], {encoding: "utf8"});
  assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout);
};
require("../support/async-suite.cjs")(async () => {
  if (typeof FinalizationRegistry === "function" && typeof gc === "function") {
    const settle = async (ms = 0, n = 3) => { for (let k = 0; k < n; k++) { gc(); await tick(ms); } };
    for (const many of [1, undefined, 1e9]) {
      const B = P.make(many), live = Array.from({length: 500}, (_, k) => B.add(k % 2 ? via("v" + k, k) : line("t" + k, k))); let edits = 0;
      const edit = () => { const at = edits * 7 % live.length; B.releaseLater(live[at]); live[at] = B.add(at % 2 ? via("v" + at, edits) : line("t" + at, edits)); edits++; };
      const held = live[7]; for (let k = 0; k < 500; k++) edit(); await settle();
      assert.ok(B.bytes().leaving <= 2 && B.bytes().leaving >= 1); same(held, via("v7", 7), "held");
      let early; for (let k = 1; k <= 100; k++) { for (let n = 0; n < 200; n++) edit(); await settle(); if (k === 5) early = B.bytes(); }
      const end = B.bytes(); assert.ok(end.rows <= live.length + 2);
      for (const [key, times] of [["columns", 1.5], ["points", 2.5], ["strings", 1.5]]) assert.ok(end[key] <= times * early[key], key);
      let most = 0;
      for (let k = 0; k < 4; k++) {
        const before = B.bytes().rows; for (let n = 0; n < 3000; n++) edit();
        const late = B.bytes(); assert.ok(late.rows <= before + 3000 && late.rows - late.leaving === live.length);
        if (k === 1) most = late.columns; else if (k > 1) assert.ok(late.columns <= 1.1 * most); await settle();
      }
      live.forEach((v, at) => assert.equal(v.id, (at % 2 ? "v" : "t") + at)); same(held, via("v7", 7), "held end");
    }
    if (typeof process !== "undefined" && process.memoryUsage) {
      for (const many of [1, undefined]) {
        const B = P.make(many), ref = (() => { const r = {id: "x".repeat(1000), kind: "part", pinNets: {"1": "A"}}; B.release(B.add(r)); return new WeakRef(r.pinNets); })();
        await settle(2, 4); assert.ok(ref.deref() === undefined && B.bytes().total < 2000);
      }
      for (const columns of [10, 20]) { const {real, held} = cost({columns, how: "packed"}); assert.ok(held.tables >= 78 && Math.abs(real - 40 - held.total / 5000) < .2 * real); }
      for (const fields of [0, 4, 6, 8, 10, 14]) {
        const [plain, read, packed] = ["plain", "read", "packed"].map(how => cost({fields, how}));
        assert.ok(plain.real > 100 && packed.real <= read.real + 40 + 48 + packed.held.fixed / 5000);
      }
    }
  }
  console.log("packed board: passed");
});
