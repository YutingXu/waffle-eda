"use strict";
// The canvas's content prints (canvas.js snapshot): one number per item, which an edit in place must
// change. Seeded random items and edits (a coordinate nudged, signs flipped, points swapped or
// mirrored, keys added, removed or put in another order, strings changed, a value nested deep) are
// compared with the flattened copy the prints replace: the print must differ exactly when the copy
// does, and its size hint must equal the copy's length. A board the canvas has indexed keeps a number
// per item, not an array.
// Run: node tests/canvas/canvas-prints.cjs [--quick]
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "pcb-appearance", "undo-store", "canvas", "pcb-net-labels"]) require(appFile(m + ".js"));
require("../pcb/dense-board.js");
const quick = process.argv.includes("--quick"), print = WaffleCanvas.contentPrint;
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

// The flattened copy the prints replace, and its comparison (same values in the same order).
const ARR = {}, OBJ = {}, END = {};
function flatten(v, out, depth) {
  if (typeof v !== "object" || v === null || depth > 12) { out.push(v); return out; }
  if (Array.isArray(v)) { out.push(ARR, v.length); for (const x of v) flatten(x, out, depth + 1); return out; }
  out.push(OBJ);
  for (const k in v) { out.push(k); flatten(v[k], out, depth + 1); }
  out.push(END);
  return out;
}
const sameValue = (x, v) => x === v || (x !== x && v !== v);
const sameFlat = (a, b) => a.length === b.length && a.every((x, n) => sameValue(x, b[n]) && !(x === 0 && 1 / x !== 1 / b[n]));

const r = rng(7), pick = l => l[Math.floor(r() * l.length)];
const coordinate = () => (r() - .5) * 400;
const point = () => [coordinate(), coordinate()];
function item(k) {
  switch (k % 5) {
    case 0: return {id: "t" + k, kind: "track", layer: pick(["Top", "Bottom", "Inner 1"]), net: "N" + (k % 97), width: .1 + r(), points: [point(), point(), point()]};
    case 1: return {id: "v" + k, kind: "via", x: coordinate(), y: coordinate(), diameter: .6, drill: .3, layer: "Multi", net: "N" + (k % 31)};
    case 2: return {id: "p" + k, kind: "part", def: "d" + (k % 7), ref: "U" + k, x: coordinate(), y: coordinate(), angle: pick([0, 90, 180]), pinNets: {1: "A", 2: "B"}, fields: {Value: "10k", Tolerance: "1%"}};
    case 3: return {id: "g" + k, kind: "polygon", layer: "Top", net: "GND", fill: true, points: Array.from({length: 3 + Math.floor(r() * 40)}, point), arc: r() < .3 ? {c: point(), r: 2, start: 0, end: 90} : undefined};
    default: { let deep = {leaf: r()}; for (let d = 0; d < 15; d++) deep = {d, next: deep}; return {id: "x" + k, kind: "label", text: "Ünïcödé " + k, deep, list: [[[1, [2, [3]]]]]}; }
  }
}
const edits = [
  ["nudge a coordinate", i => { if (i.points) i.points[0][0] += 1e-9; else if ("x" in i) i.x += .05; else i.text += " "; }],
  ["flip the signs of a point", i => { if (i.points) i.points[1] = [-i.points[1][0], -i.points[1][1]]; else if ("x" in i) { i.x = -i.x; i.y = -i.y; } }],
  ["mirror every point", i => { if (i.points) i.points = i.points.map(p => [-p[0], -p[1]]); }],
  ["swap two points", i => { if (i.points?.length > 1) [i.points[0], i.points[1]] = [i.points[1], i.points[0]]; }],
  ["add a key", i => { i.extra = r() < .5 ? 0 : "0"; }],
  ["remove a key", i => { delete i.net; }],
  ["put the keys in another order", i => { const {id, ...rest} = i; for (const k of Object.keys(i)) delete i[k]; Object.assign(i, rest, {id}); }],
  ["change a string by one character", i => { i.id = i.id.slice(0, -1) + String.fromCharCode(i.id.charCodeAt(i.id.length - 1) + 1); }],
  ["change a value nested twelve deep", i => { if (i.deep) { let d = i.deep; for (let k = 0; k < 10; k++) d = d.next; d.d += 1; } }],
  ["set NaN", i => { if ("x" in i) i.x = NaN; }],
  ["zero to negative zero", i => { i.zero = 0; return () => { i.zero = -0; }; }],
  ["true to 1", i => { i.flag = true; return () => { i.flag = 1; }; }],
  ["null to undefined", i => { i.maybe = null; return () => { i.maybe = undefined; }; }],
  ["an array to an object with the same entries", i => { i.pair = [1, 2]; return () => { i.pair = {0: 1, 1: 2}; }; }],
  ["a value moved from one array into the next", i => { i.runs = [[1, 2], [3]]; return () => { i.runs = [[1], [2, 3]]; }; }],
  ["a key renamed, its value kept", i => { i.side = "top"; return () => { delete i.side; i.face = "top"; }; }],
  ["nothing", () => {}],
];
const n = quick ? 400 : 4000;
let compared = 0, changed = 0;
for (let k = 0; k < n; k++) {
  const it = item(k), [name, edit] = pick(edits);
  // Some edits first set a value that the edit then changes.
  const later = edit(it);
  const before = print(it), flat = flatten(it, [], 0);
  assert.equal(typeof before, "number");
  assert.equal(before % 1048576, Math.min(flat.length, 1048575), "the size hint is the number of values");
  if (typeof later === "function") later(); else (pick(edits)[1])(it);
  const after = print(it), differs = !sameFlat(flat, flatten(it, [], 0));
  assert.equal(after !== before, differs, `${name}: the print ${differs ? "kept" : "changed"} on ${JSON.stringify(it).slice(0, 120)}`);
  compared++; if (differs) changed++;
}
assert.ok(changed > compared / 3 && changed < compared, "the edits change some items and leave others");
// Distinct items, distinct prints: no two of thousands of different items share one.
const seen = new Map();
for (let k = 0; k < n; k++) { const it = item(k), p = print(it), key = JSON.stringify(flatten(it, [], 0)); if (seen.has(p)) assert.equal(seen.get(p), key, "two different items share a print"); seen.set(p, key); }

// A board the canvas has indexed keeps one number per item.
const ctx = new Proxy({}, {get: (target, key) => target[key] ?? (() => {})});
const {d: doc, defs} = makeWaffleBenchmarkBoard(quick ? 20 : 60);
const v = WaffleCanvas.create({isConnected: true, getContext: () => ctx, getBoundingClientRect: () => ({width: 400, height: 300})}).internals();
const c = v.sync(doc, defs);
assert.equal(c.prints.size, doc.items.length);
for (const p of c.prints.values()) assert.equal(typeof p, "number", "a kept print is a number");
// An item changed in place is found, and one left alone is not.
const moved = doc.items.find(i => i.kind === "via");
moved.x += .25;
WaffleCanvas.edited(false);
const after = v.sync(doc, defs);
assert.equal(after.delta?.changed.length, 1);
assert.equal(after.delta.changed[0], moved);
// The board's own fields have one print. An outline mirrored in place changes it: two signs in each edge.
const outline = () => { WaffleCanvas.edited(false); return v.sync(doc, defs).docSig; };
doc.outline = [[0, -10], [50, -10], [50, -40], [0, -40]];
const lower = outline();
for (const q of doc.outline) q[1] = -q[1];
assert.notEqual(outline(), lower, "the board was drawn as before its outline was mirrored");
for (const q of doc.outline) q[1] = -q[1];
assert.equal(outline(), lower);
console.log(`PASS content prints: ${compared} edits (${changed} that change the item) and ${n} distinct items, against the flattened copy; a board of ${doc.items.length} objects keeps ${c.prints.size} numbers`);
