"use strict";
// WaffleGeometry's structural owners (geometry.js): the even-odd test, disjoint sets, the text hashes and
// the tolerance names, and the persisted outputs that moved onto them.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
require("../../app/kernel/model/model.js");
require("../../app/packages/drc/rules.js");
require("../../app/kernel/model/signals.js");
require("../../app/kernel/geometry/board-shape-core.js");
require("../../app/shared/geometry-graphics/vectorize.js");
require("../../app/kernel/findings/waivers.js");
require("../../app/shared/parsers/altium-records.js");
const K = WaffleGeometry;
let seed = 0x6b17;
const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
const pick = n => Math.floor(random() * n);
const text = n => Array.from({length: n}, () => String.fromCharCode(random() < 0.9 ? 32 + pick(95) : pick(0x10000))).join("");

// ---- persisted outputs, as origin/main wrote them -------------------------------------------------
// Signal ids keep "h1:" + twelve hex digits of WaffleSignals.hash, and a board outline's sig is
// WaffleBoardShape.signature: saved files hold both.
assert.deepEqual(["", "a", "USB_D+", "µV – 🔌", {nets: ["A", "B"], tags: ["x"]}, null, "s\u0001pair\u0001DDR_DQ0", "x".repeat(1000)].map(WaffleSignals.hash),
  ["h1:811c9dc501000193", "h1:e40c292c8f2a456f", "h1:f281cca33cac9579", "h1:662573b4008eecae", "h1:9dda7bb9df0caac6", "h1:77074ba4923a4084", "h1:7966c44893f5ba56", "h1:07d18165282dd209"],
  "signal hashes are unchanged");
assert.deepEqual([[], [[0, 0]], [[0, 0], [40, 0], [40, 20], [0, 20]], [[-1.23456, 7.89012], [1e3, -2e3], [0.00004, 0.00005], [-0.00005, 123.45675]], [[1e7, -1e7], [3.14159265, 2.71828183]], null].map(WaffleBoardShape.signature),
  ["0:811c9dc5", "1:117697cd", "4:c71ca665", "4:445a3627", "2:1fde1f00", "0:811c9dc5"], "board outline signatures are unchanged");
const items = [{kind: "track", layer: "Top", net: "GND", width: 0.2, points: [[0, 0], [1.5, 2]]}, {kind: "via", x: 3, y: 4, diameter: 0.6, drill: 0.3, net: "\u00b5"}, {kind: "part", ref: "U1", def: "d"}];
assert.deepEqual([...items.map(i => WaffleWaivers.signature(i)), WaffleWaivers.signature(items[2], "schematic")],
  ["6912dd146e870954", "9c9be091f92c5f11", "a300642b996048eb", "5d7b3a676e682a63"], "waiver signatures are unchanged");
const keys = ["", "U1", "pad:U1:1", "\u00b5\ud83d\udd0c", null, 42];
assert.deepEqual(keys.map(WaffleAltiumRecords.uniqueId), ["WEQJNNYX", "UQLSFLAA", "YOMJQPBX", "YKUAZENI", "WEQJNNYX", "YOCKCSAP"], "Altium unique ids are unchanged");
assert.deepEqual(keys.map(WaffleAltiumRecords.guid), ["{811C9DC5-9E37-79B1-1656-67B127D4EB2F}", "{03F2F613-119F-8EE7-EFBB-2CE7F281062D}", "{9A69DB33-6F5E-CC0F-93AD-7A0F50EF9A5D}",
  "{CB368301-FB8B-3B3D-F5FE-1D3DDE711DBF}", "{811C9DC5-9E37-79B1-1656-67B127D4EB2F}", "{87E38583-13B4-4F97-F1CF-ED97D8959AC9}"], "Altium GUIDs are unchanged");
// The formulas origin/main used, for random input.
function fnvDjb2(s) {
  let h1 = 2166136261, h2 = 5381;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2, 33) ^ c; }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}
function seeded(k, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < k.length; i++) h = Math.imul(h ^ k.charCodeAt(i), 16777619) >>> 0;
  return h;
}
function cacheKey(c) {
  let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < c.length; i++) { const x = c.charCodeAt(i); a = Math.imul(a ^ x, 0x01000193); b = Math.imul(b ^ x, 0x5bd1e995); }
  return (a >>> 0).toString(36) + "." + (b >>> 0).toString(36);
}
function subsetTag(gids) {
  let h = 0x811c9dc5;
  for (const g of gids) h = Math.imul(h ^ g, 0x01000193) >>> 0;
  return h;
}
function signalHash(s) {
  let a = 0x811c9dc5, b = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193); b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 13); }
  return "h1:" + (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}
function outlineSignature(points) {
  let h = 0x811c9dc5;
  for (const p of points || []) for (const v of p) { h ^= Math.round(v * 1e4) | 0; h = Math.imul(h, 16777619); }
  return (points?.length || 0) + ":" + (h >>> 0).toString(16);
}
for (let n = 0; n < 500; n++) {
  const s = text(pick(80)), points = Array.from({length: pick(12)}, () => [(random() - 0.5) * 10 ** pick(8), (random() - 0.5) * 10 ** pick(8)]);
  assert.equal(WaffleSignals.hash(s), signalHash(s));
  assert.equal(WaffleBoardShape.signature(points), outlineSignature(points));
  const h = Math.floor(random() * 2 ** 32);
  assert.equal(K.fnvDjb2(s).map(lane => lane.toString(16).padStart(8, "0")).join(""), fnvDjb2(s));
  assert.equal(K.textDigest(s), cacheKey(s), "save cache keys are unchanged");
  assert.equal(K.fnv1a(s, h >>> 0), seeded(s, h));
  const gids = Array.from({length: pick(40)}, () => pick(65536));
  assert.equal(K.fnv1a(gids), subsetTag(gids), "PDF font subset tags are unchanged");
}

// ---- even-odd ------------------------------------------------------------------------------------
// The half-open edge test of origin/main's copies (board outlines, glyph holes, router contours).
const oldInside = (ring, x, y) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
};
for (let n = 0; n < 300; n++) {
  // Integer vertices and points, so points on edges and on the ray through a vertex occur often.
  const ring = Array.from({length: 3 + pick(8)}, () => [pick(9), pick(9)]), flat = ring.flat();
  for (let k = 0; k < 20; k++) {
    const x = pick(11) - 1, y = pick(11) - 1, expected = oldInside(ring, x, y);
    assert.equal(K.inRingAt(x, y, ring), expected);
    assert.equal(K.inFlatRing(x, y, flat), expected, "packed contours take the same core");
    assert.equal(WaffleBoardShape.polyContains(ring, [x, y]), expected);
    assert.equal(WaffleVectorize.contains(ring, x, y), expected);
  }
}

// ---- disjoint sets -------------------------------------------------------------------------------
{
  const n = 300, sets = K.unionFind(n), label = Array.from({length: n}, (_, i) => i);
  for (let k = 0; k < 400; k++) {
    const a = pick(n), b = pick(n), joined = label[a] !== label[b];
    assert.equal(sets.union(a, b), joined);
    if (joined) { const from = label[b], to = label[a]; for (let i = 0; i < n; i++) if (label[i] === from) label[i] = to; }
  }
  for (let k = 0; k < 2000; k++) {
    const a = pick(n), b = pick(n);
    assert.equal(sets.find(a) === sets.find(b), label[a] === label[b]);
  }
  assert.equal(sets.add(), n);
  assert.equal(sets.size, n + 1);
  assert.equal(sets.find(n), n, "an added element is its own set");
}
{
  // Net ties name each island by its root entity: union by size, the first argument's root on a tie,
  // as net-ties.js chose it.
  const oldIslands = () => {
    const parent = new Map(), size = new Map();
    const root = n => { let r = n; while (parent.has(r)) r = parent.get(r); return r; };
    const join = (a, b) => {
      a = root(a); b = root(b);
      if (a === b) return false;
      const sa = size.get(a) || 1, sb = size.get(b) || 1;
      if (sa < sb) [a, b] = [b, a];
      parent.set(b, a); size.set(a, sa + sb); size.delete(b);
      return true;
    };
    return {root, join};
  };
  const keys = Array.from({length: 60}, (_, i) => ({key: i})), mine = K.keyedUnionFind(), theirs = oldIslands();
  for (let k = 0; k < 120; k++) {
    const a = keys[pick(60)], b = keys[pick(60)];
    assert.equal(mine.join(a, b), theirs.join(a, b));
    for (const x of keys) assert.equal(mine.root(x), theirs.root(x), "the same entity names each island");
  }
}

// ---- text digests ----------------------------------------------------------------------------------
assert.equal(K.fnv1a(""), 0x811c9dc5);
assert.equal(K.fnv1a("a"), 0xe40c292c, "FNV-1a test vector (draft-eastlake-fnv)");
assert.equal(K.fnv1a("foobar"), 0xbf9cf968, "FNV-1a test vector (draft-eastlake-fnv)");
assert.equal(K.fnv1a("bar", K.fnv1a("foo")), K.fnv1a("foobar"), "a digest continues");
assert.equal(K.fnv1a([1, 2, 3]), K.fnv1a("\u0001\u0002\u0003"), "integer lists hash as their values");

// ---- tolerance names ------------------------------------------------------------------------------
// The table names only values something reads, and each matches the literal its source kept.
const app = path.join(__dirname, "../../app"), source = file => fs.readFileSync(path.join(app, file), "utf8");
const literal = (file, pattern) => Number(source(file).match(pattern)?.[1]);
assert.deepEqual(Object.keys(K.tolerance), ["chord", "curveChain"]);
assert.match(source("kernel/geometry/land-contours.js"), /\beps = G\.tolerance\.chord\b/);
assert.equal(K.tolerance.chord, 1e-3, "land contours touch within 1 um, as origin/main wrote it");
assert.equal(literal("kernel/geometry/resolved-geometry-curves.js", /\bCHAIN_TOL = ([\d.e-]+);/), K.tolerance.curveChain);
assert.equal(WaffleBoardShape.CHAIN_TOL, K.tolerance.curveChain);
assert.ok(Object.isFrozen(K.tolerance));
console.log("ok   geometry kit owners and the persisted hashes on them");
