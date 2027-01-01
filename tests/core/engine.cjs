"use strict";
// Rust/WebAssembly kernels (app/engine-core.js) vs JS connectivity/airwires fallback.
const {assert, eq, load, lcg, withGlobals, docOf} = require("../support/kernel-test.cjs"), fs = require("node:fs"), path = require("node:path");
const option = n => { const i = process.argv.indexOf(n); if (i < 0) return null; if (!process.argv[i + 1]) throw Error("Missing " + n); return path.resolve(process.argv[i + 1]); };
const asset = option("--asset"), fixtures = option("--fixtures"), mode = globalThis.ATRIUM_ENGINE ?? process.env.ATRIUM_ENGINE;
require(asset || "../../app/engine-core.js");
const wasm = globalThis.WaffleEngine?.available ? globalThis.WaffleEngine : null;
if (asset || mode === "wasm") assert.ok(wasm, "Wasm: " + globalThis.WaffleEngine?.failure);
if (mode === "js") assert.equal(globalThis.WaffleEngine.available, false);
load("model", "parts", "connectivity"); assert.equal(wasm?.openSweep, undefined);
const inspect = (eng, doc, defs) => withGlobals({WaffleEngine: eng || undefined}, () => WaffleConnectivity.inspect(doc, defs));
const parity = (doc, defs) => { const ref = inspect(null, doc, defs); if (wasm) eq(inspect(wasm, doc, defs), ref); return ref; };
const board = Waffle.sheet("pcb", "Intersecting copper"), emptyDefs = new Map(), ex = WaffleParts.example();
board.items = Array.from({length: 90}, (_, i) => ({kind: "pad", id: String(i), number: "1", net: "N" + i % 4,
  x: (i % 10) * .9, y: Math.floor(i / 10) * .9, w: 1, h: 1, shape: "round", layer: i % 5 === 0 ? "Bottom" : "Top"}));
const expected = inspect(null, board, emptyDefs); assert.ok(expected.stats.candidates > expected.stats.contacts);
eq([inspect({airwires: () => null}, board, emptyDefs), inspect({}, board, emptyDefs)], [expected, expected]);
parity(board, emptyDefs); parity(docOf(ex, "pcb"), new Map(ex.library.map(d => [d.id, d])));
const ids = ["a", "a!", "a#", "a\"", "a\\", "\"q", "A", "a\u0001", "a\n", "ab", "\u00e9", "\ud800", "\ud83d\ude00", "\udc00x", "z"];
const grid = (count, nets, s0, unique = true) => {
  const random = lcg(s0), doc = Waffle.sheet("pcb", "Airwire grid");
  doc.items = Array.from({length: count}, (_, i) => {
    const id = (unique ? i + ":" : "") + ids[Math.floor(random() * ids.length)], x = Math.floor(random() * 30) * 1.27, y = Math.floor(random() * 20) * 1.27;
    return random() < .25 ? {kind: "track", id, net: "N" + i % nets, layer: "Top", width: .2, points: [[x, y], [x + 1.27, y]]}
      : {kind: "pad", id, number: String(i % 3), net: "N" + i % nets, x, y, w: .5, h: .5, shape: "round", layer: i % 7 ? "Top" : "Bottom"};
  });
  return doc;
};
if (wasm) {
  for (const [c, n, s0] of [[60, 3, 1], [400, 7, 2], [900, 2, 3], [2600, 1, 4]]) {
    const bf = wasm.stats.fallbacks, res = parity(grid(c, n, s0), emptyDefs); assert.ok(res.airwires.length > 0 && wasm.stats.fallbacks === bf);
  }
  parity(grid(300, 2, 5, false), emptyDefs);
  eq([wasm.airwires([[[{kind: "pad", anchors: [{at: [NaN, 0], key: "a"}]}], [{kind: "pad", anchors: [{at: [1, 0], key: "b"}]}]]], ["N"]),
    wasm.airwires([[[{kind: "pad", anchors: [{at: [0, 0], key: 7}]}], [{kind: "pad", anchors: [{at: [1, 0], key: "b"}]}]]], ["N"]),
    wasm.airwires([[[{kind: "pad", anchors: [{at: [0, 0], key: "a", id: "A", label: "A"}]}], [{kind: "pad", anchors: [{at: [3, 4], key: "b", id: "B", label: "B"}]}]]], ["N"])],
  [null, null, [[{net: "N", from: [0, 0], to: [3, 4], fromId: "A", toId: "B", fromLabel: "A", toLabel: "B", distance: 5}]]]);
}
if (fixtures) {
  global.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js"); load("pcb-import", "io");
  const data = WaffleAltiumIO.read("qfsae-0.PcbDoc", fs.readFileSync(path.join(fixtures, "qfsae-0.PcbDoc")));
  const res = parity(data.documents[0], new Map(data.library.map(d => [d.id, d]))); eq([res.nets.length, res.nets.reduce((n, net) => n + net.vias, 0)], [42, 53]);
}
console.log(wasm ? "engine: Wasm airwires ok" : "engine: JS fallback ok");
