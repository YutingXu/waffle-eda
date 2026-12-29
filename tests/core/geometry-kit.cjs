"use strict";
// WaffleGeometry structural owners: persisted hashes, even-odd rings, disjoint sets & tolerances.
const {assert, load, lcg} = require("../support/kernel-test.cjs"), fs = require("node:fs"), path = require("node:path");
load("model", "rules", "signals", "board-shape-core", "vectorize", "waivers", "altium-records");
const K = WaffleGeometry, random = lcg(0x6b17), pick = n => Math.floor(random() * n);
const text = n => Array.from({length: n}, () => String.fromCharCode(random() < 0.9 ? 32 + pick(95) : pick(0x10000))).join("");
const items = [{kind: "track", layer: "Top", net: "GND", width: 0.2, points: [[0, 0], [1.5, 2]]},
  {kind: "via", x: 3, y: 4, diameter: 0.6, drill: 0.3, net: "\u00b5"}, {kind: "part", ref: "U1", def: "d"}];
const keys = ["", "U1", "pad:U1:1", "\u00b5\ud83d\udd0c", null, 42];
assert.deepEqual([
  ["", "a", "USB_D+", "µV – 🔌", {nets: ["A", "B"], tags: ["x"]}, null, "s\u0001pair\u0001DDR_DQ0", "x".repeat(1000)].map(WaffleSignals.hash),
  [[], [[0, 0]], [[0, 0], [40, 0], [40, 20], [0, 20]], [[-1.23456, 7.89012], [1e3, -2e3], [0.00004, 0.00005], [-0.00005, 123.45675]],
    [[1e7, -1e7], [3.14159265, 2.71828183]], null].map(WaffleBoardShape.signature),
  [...items.map(i => WaffleWaivers.signature(i)), WaffleWaivers.signature(items[2], "schematic")],
  keys.map(WaffleAltiumRecords.uniqueId), keys.map(WaffleAltiumRecords.guid)
], [
  ["h1:811c9dc501000193", "h1:e40c292c8f2a456f", "h1:f281cca33cac9579", "h1:662573b4008eecae", "h1:9dda7bb9df0caac6", "h1:77074ba4923a4084", "h1:7966c44893f5ba56", "h1:07d18165282dd209"],
  ["0:811c9dc5", "1:117697cd", "4:c71ca665", "4:445a3627", "2:1fde1f00", "0:811c9dc5"],
  ["6912dd146e870954", "9c9be091f92c5f11", "a300642b996048eb", "5d7b3a676e682a63"],
  ["WEQJNNYX", "UQLSFLAA", "YOMJQPBX", "YKUAZENI", "WEQJNNYX", "YOCKCSAP"],
  ["{811C9DC5-9E37-79B1-1656-67B127D4EB2F}", "{03F2F613-119F-8EE7-EFBB-2CE7F281062D}", "{9A69DB33-6F5E-CC0F-93AD-7A0F50EF9A5D}",
    "{CB368301-FB8B-3B3D-F5FE-1D3DDE711DBF}", "{811C9DC5-9E37-79B1-1656-67B127D4EB2F}", "{87E38583-13B4-4F97-F1CF-ED97D8959AC9}"]
]);
const hex8 = n => (n >>> 0).toString(16).padStart(8, "0");
const fnv = (s, seed = 0x811c9dc5) => { let h = seed >>> 0; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ (typeof s === "string" ? s.charCodeAt(i) : s[i]), 16777619) >>> 0; return h; };
const fnvDjb2 = s => { let b = 5381; for (let i = 0; i < s.length; i++) b = Math.imul(b, 33) ^ s.charCodeAt(i); return hex8(fnv(s)) + hex8(b); };
const cacheKey = s => { let b = 0x9747b28c; for (let i = 0; i < s.length; i++) b = Math.imul(b ^ s.charCodeAt(i), 0x5bd1e995); return (fnv(s) >>> 0).toString(36) + "." + (b >>> 0).toString(36); };
const sigHash = s => { let b = 0x01000193 ^ s.length; for (let i = 0; i < s.length; i++) b = Math.imul(b ^ s.charCodeAt(i), 0x5bd1e995) ^ (b >>> 13); return "h1:" + hex8(fnv(s)) + hex8(b); };
const outlineSig = pts => {
  let h = 0x811c9dc5; for (const p of pts || []) for (const v of p) h = Math.imul(h ^ (Math.round(v * 1e4) | 0), 16777619);
  return (pts?.length || 0) + ":" + (h >>> 0).toString(16);
};
for (let n = 0; n < 500; n++) {
  const s = text(pick(80)), pts = Array.from({length: pick(12)}, () => [(random() - 0.5) * 10 ** pick(8), (random() - 0.5) * 10 ** pick(8)]);
  const h = Math.floor(random() * 2 ** 32), gids = Array.from({length: pick(40)}, () => pick(65536));
  assert.deepEqual([WaffleSignals.hash(s), WaffleBoardShape.signature(pts), K.fnvDjb2(s).map(hex8).join(""), K.textDigest(s), K.fnv1a(s, h >>> 0), K.fnv1a(gids)],
    [sigHash(s), outlineSig(pts), fnvDjb2(s), cacheKey(s), fnv(s, h), fnv(gids)]);
}
const oldInside = (ring, x, y) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
};
for (let n = 0; n < 300; n++) {
  const ring = Array.from({length: 3 + pick(8)}, () => [pick(9), pick(9)]), flat = ring.flat();
  for (let k = 0; k < 20; k++) {
    const x = pick(11) - 1, y = pick(11) - 1, exp = oldInside(ring, x, y);
    assert.deepEqual([K.inRingAt(x, y, ring), K.inFlatRing(x, y, flat), WaffleBoardShape.polyContains(ring, [x, y]), WaffleVectorize.contains(ring, x, y)], [exp, exp, exp, exp]);
  }
}
{
  const n = 300, sets = K.unionFind(n), label = Array.from({length: n}, (_, i) => i);
  for (let k = 0; k < 400; k++) {
    const a = pick(n), b = pick(n), j = label[a] !== label[b]; assert.equal(sets.union(a, b), j);
    if (j) { const f = label[b], t = label[a]; for (let i = 0; i < n; i++) if (label[i] === f) label[i] = t; }
  }
  for (let k = 0; k < 2000; k++) { const a = pick(n), b = pick(n); assert.equal(sets.find(a) === sets.find(b), label[a] === label[b]); }
  assert.deepEqual([sets.add(), sets.size, sets.find(n)], [n, n + 1, n]);
  const parent = new Map(), size = new Map(), root = x => { let r = x; while (parent.has(r)) r = parent.get(r); return r; };
  const join = (a, b) => {
    a = root(a); b = root(b); if (a === b) return false;
    const sa = size.get(a) || 1, sb = size.get(b) || 1; if (sa < sb) [a, b] = [b, a];
    parent.set(b, a); size.set(a, sa + sb); size.delete(b); return true;
  };
  const ks = Array.from({length: 60}, (_, i) => ({key: i})), mine = K.keyedUnionFind();
  for (let k = 0; k < 120; k++) { const a = ks[pick(60)], b = ks[pick(60)]; assert.equal(mine.join(a, b), join(a, b)); for (const x of ks) assert.equal(mine.root(x), root(x)); }
}
const src = f => fs.readFileSync(path.join(__dirname, "../../app", f), "utf8");
assert.match(src("kernel/geometry/land-contours.js"), /\beps = G\.tolerance\.chord\b/);
assert.deepEqual([K.fnv1a(""), K.fnv1a("a"), K.fnv1a("foobar"), K.fnv1a("bar", K.fnv1a("foo")), K.fnv1a([1, 2, 3]), Object.keys(K.tolerance), K.tolerance.chord,
  Number(src("kernel/geometry/resolved-geometry-curves.js").match(/\bCHAIN_TOL = ([\d.e-]+);/)?.[1]), WaffleBoardShape.CHAIN_TOL, Object.isFrozen(K.tolerance)],
[0x811c9dc5, 0xe40c292c, 0xbf9cf968, K.fnv1a("foobar"), K.fnv1a("\u0001\u0002\u0003"), ["chord", "curveChain"], 1e-3, K.tolerance.curveChain, K.tolerance.curveChain, true]);
console.log("ok   geometry kit owners and the persisted hashes on them");
