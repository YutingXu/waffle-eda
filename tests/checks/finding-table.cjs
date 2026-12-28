"use strict";
// Findings held as columns (app/packages/drc/finding-table.js): every finding of a full check of real and
// generated boards reads back from its table equal to itself, key for key in the same order, and gives the
// same Problems row (drc-findings.js fromDRC: key, text with its title, objects, points, measure). Titles of pair
// findings ("A ↔ B") are held as their two parts and read back with the same arrow.
// Run: node tests/checks/finding-table.cjs
const assert = require("node:assert/strict");
const path = require("node:path"), fs = require("node:fs");
const {appFile} = require("../support/app-source-paths.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
globalThis.CFB = require(appFile("shared/encoding-crypto/vendor/cfb.min.js"));
for (const m of ["model", "net-ties", "parts", "nav-common", "spatial", "sch-objects", "hierarchy", "board-shape", "stackup", "viastack", "pcb-appearance", "pcb-pours", "polygon-pour",
  "component-classes", "query", "import-link", "source-file", "sch-import", "altium-rules", "pcb-import", "io", "connectivity", "net-intent", "signals", "rules", "altium-rule-conversion", "import-rules",
  "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "pcb-draw", "drc", "drc-findings", "checks", "packages/drc/finding-table"]) require(appFile(m + ".js"));
require("../pcb/dense-board.js");
const R = WaffleRules, T = WaffleFindingTable, K = WaffleChecks;
const json = v => JSON.stringify(v, (k, x) => x === undefined ? "\u0000undefined" : Number.isNaN(x) ? "\u0000NaN" : Object.is(x, -0) ? "\u0000-0" : x);
function roundTrip(list, what) {
  const table = T.of(list), back = T.list(table);
  assert.equal(back.length, list.length, what + ": every finding has a row");
  let arrows = 0;
  for (let k = 0; k < list.length; k++) {
    const v = list[k], w = back[k];
    assert.deepEqual(Object.keys(w), Object.keys(v), what + ": the keys of finding " + k + " in their order");
    assert.deepStrictEqual(w, v, what + ": finding " + k);
    assert.equal(json(w), json(v), what + ": finding " + k + " as text");
    if (typeof v.title === "string" && v.title.includes(T.SEP)) arrows++;
    const a = WaffleDRCFindings.fromDRC(v, "doc"), b = WaffleDRCFindings.fromDRC(w, "doc");
    assert.equal(json(b), json(a), what + ": the Problems row of finding " + k);
    assert.deepEqual(b.keys, a.keys, what + ": the other keys (waivers) of finding " + k);
  }
  // A clone of the table (as postMessage makes) reads the same.
  assert.deepStrictEqual(T.list(structuredClone(table)), list, what + ": a cloned table");
  return {n: list.length, arrows, strings: table.strings.length, shapes: table.shapes.length, bytes: T.buffers(table).reduce((n, b) => n + b.byteLength, 0)};
}
const out = {};
{
  // The real Altium board with its imported rules, every check.
  const DIR = path.join(__dirname, "../fixtures/altium/pidp11-io-expander"), p = Waffle.project("PiDP-11 I/O Expander");
  p.documents = []; p.library = [];
  for (const name of ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"]) {
    const r = WaffleIO.read(name, new Uint8Array(fs.readFileSync(path.join(DIR, name))));
    p.documents.push(...(r.documents || [])); p.library.push(...(r.library || []));
  }
  WaffleImportLink.reconcile(p, p.documents);
  const defs = new Map(p.library.map(x => [x.id, x])), doc = p.documents.find(x => x.kind === "pcb");
  WaffleImportRules.apply(doc, p, defs);
  const list = R.drc(doc, defs, R.stored(doc, p), {project: p, limit: 1e6}).violations;
  out.pidp11 = roundTrip(list, "PiDP-11");
}
{
  // A generated board with tight rules: many pair findings of every copper kind.
  const {d: doc, defs} = makeWaffleBenchmarkBoard(10), NETS = ["GND", "SIG", "A", "B", "C"];
  let k = 0;
  for (const i of doc.items) { if (i.kind === "part") i.pinNets = {"1": NETS[k % 5], "2": NETS[(k + 1) % 5]}; else i.net = NETS[k % 5]; k++; }
  const rules = R.migrate({format: "atrium-rules", version: 1, units: "mm", defaults: {clearance: .4, trackWidth: .3, viaDrill: .4}, nets: {}});
  out.bench = roundTrip(R.drc(doc, defs, rules, {limit: 1e6}).violations, "benchmark board");
}
assert.ok(out.pidp11.n > 0 && out.bench.n > 0, "both boards have findings: " + JSON.stringify(out));
assert.ok(out.pidp11.arrows + out.bench.arrows > 0, "pair titles with an arrow are covered: " + JSON.stringify(out));
// An empty list, and the values a finding can carry that JSON would not keep.
roundTrip([], "empty");
// A finding's own "__proto__" field (structured clone keeps it as a field).
roundTrip([JSON.parse('{"type":"width","title":"t","__proto__":{"a":1}}')], "own __proto__ field");
roundTrip([{type: "width", title: "a ↔ b ↔ c", actual: -0, required: NaN, limit: undefined, at: [1, 2], otherAt: [1, 2, 3], subject: {nets: ["A"]}, warning: true, waived: null}], "odd values");
// Equal points (SAME_POINT) preserve Object.is (-0 vs +0, NaN), repeated plain REF values deduplicate,
// single-part strings take one Uint32 and small shape counts use Uint8Array.
{
  const repeated = Array.from({length: 40}, (_, k) => ({
    type: "clearance", title: k & 1 ? "Track ↔ Pad" : "Track", at: [k & 2 ? -0 : 0, k & 4 ? NaN : 5],
    otherAt: [0, k & 4 ? NaN : 5], subject: {nets: ["GND", "SIG"]}
  }));
  roundTrip(repeated, "same-point and deduped refs");
  const t = T.of(repeated);
  assert.ok(t.shape instanceof Uint8Array, "small shape count packs into Uint8Array");
  assert.equal(t.refs.length, 1, "identical plain REF objects deduplicate (" + t.refs.length + ")");
  assert.equal(T.of([{at: [-0, 1], otherAt: [0, 1]}]).nums.length, 4, "-0 and +0 do not collapse to SAME_POINT");
  assert.equal(T.of([{at: [1, NaN], otherAt: [1, NaN]}]).nums.length, 2, "equal NaN points share coordinates via SAME_POINT");
  // Sparse arrays with extra own properties must never collide with [undefined] or drop their properties.
  const sparse = new Array(1); sparse.foo = "bar";
  const sparseNested = new Array(1); sparseNested.tag = "baz";
  const rows = [
    {type: "custom", ref: [undefined]},
    {type: "custom", ref: sparse},
    {type: "custom", ref: {a: [undefined]}},
    {type: "custom", ref: {a: sparseNested}}
  ];
  const st = T.of(rows), back = T.list(st);
  assert.equal(st.refs.length, 4, "sparse arrays with own props do not deduplicate against [undefined]");
  assert.equal(back[1].ref.foo, "bar", "sparse array own property preserved");
  assert.equal(back[3].ref.a.tag, "baz", "nested sparse array own property preserved");
}
// A worker's reply gives its buffers away, the findings' numbers too, and reads the same where it lands.
{
  const list = [{type: "width", title: "a"}, {type: "width", title: "b"}], reply = {list, serials: Float64Array.of(4, 9), pours: [], pourSerials: new Float64Array(0), seeded: true};
  const transfer = T.pack(reply), landed = T.unpack(structuredClone(reply, {transfer}));
  assert.ok(transfer.every(b => b.detached), "nothing is left in the worker");
  assert.equal(reply.serials.length, 0, "the numbers are moved, not copied");
  assert.deepEqual([landed.list, [...landed.serials], landed.pours, landed.pourSerials.length], [list, [4, 9], [], 0]);
  assert.deepEqual(T.pack({pours: null, pourSerials: null}), [], "a reply without findings gives nothing away");
}
// Lazy finding views (>64 rows) match plain objects on keys, JSON, spread, __proto__, SAME_POINT,
// WeakMap identity, and isolate mutations to the mutated row without mutating sibling rows.
{
  const many = Array.from({length: 100}, (_, k) => {
    const row = {type: "clearance", title: "T" + (k % 7) + " ↔ P" + (k % 5), layer: "Top", at: [k * 0.25, -0], otherAt: [k * 0.25, -0], actual: 0.1, required: 0.2, subject: {nets: ["A", "B"]}};
    if (k === 5) Object.defineProperty(row, "__proto__", {value: {tag: 5}, writable: true, enumerable: true, configurable: true});
    return row;
  });
  roundTrip(many, "lazy >64 rows");
  const lazy = T.list(T.of(many)), seen = new WeakMap();
  seen.set(lazy[0], "id0");
  assert.equal(seen.get(lazy[0]), "id0", "lazy row keeps WeakMap identity");
  assert.deepStrictEqual({...lazy[5]}, {...many[5]}, "spread copies lazy row fields");
  assert.equal(Object.hasOwn(lazy[5], "__proto__"), true, "own __proto__ stays own on lazy row");
  lazy[10].waived = true;
  delete lazy[10].layer;
  assert.equal(lazy[10].waived, true, "mutated lazy row retains written property");
  assert.equal(Object.hasOwn(lazy[10], "layer"), false, "deleted property stays deleted on mutated lazy row");
  assert.equal(lazy[11].waived, undefined, "mutating one lazy row does not affect sibling rows");
  assert.equal(lazy[11].layer, "Top", "sibling lazy row keeps original fields");
  // Blocker 5: POINT/SAME_POINT identity & mutation parity, __proto__, Object.create(f), freeze/seal/preventExtensions, compact/detach, plain.
  const ptA = lazy[2].at, ptB = lazy[2].otherAt;
  assert.strictEqual(ptA, lazy[2].at, "repeated .at read returns identical array reference");
  assert.strictEqual(ptA, ptB, "SAME_POINT shares identical array reference between .at and .otherAt");
  lazy[2].at[0] = 999;
  assert.equal(lazy[2].at[0], 999, "in-place point mutation persists on lazy row");
  assert.equal(lazy[2].otherAt[0], 999, "in-place point mutation reflects on SAME_POINT alias");
  assert.strictEqual(lazy[3].__proto__, Object.prototype, "unmaterialized lazy row __proto__ is Object.prototype");
  const child = Object.create(lazy[4]);
  child.foo = 123;
  assert.equal(child.foo, 123, "write on Object.create(lazy) writes to child");
  assert.equal(lazy[4].foo, undefined, "write on Object.create(lazy) does not mutate prototype finding");
  Object.preventExtensions(lazy[6]);
  assert.deepStrictEqual(Object.keys(lazy[6]), Object.keys(many[6]), "Object.preventExtensions keeps Object.keys valid");
  Object.seal(lazy[7]);
  lazy[7].layer = "Bottom";
  assert.equal(lazy[7].layer, "Bottom", "Object.seal allows modifying existing fields");
  Object.freeze(lazy[8]);
  assert.deepStrictEqual(Object.keys(lazy[8]), Object.keys(many[8]), "Object.freeze keeps Object.keys valid");
  assert.throws(() => { "use strict"; lazy[8].layer = "X"; }, TypeError, "Object.freeze rejects mutation");
  // Sparse survivor compaction detaches old table while keeping exact === identity.
  const tBig = T.of(many), listBig = T.list(tBig), survivor = listBig[0];
  assert.equal(T.compact([survivor]), 1, "compact detaches sparse survivor from large table");
  assert.strictEqual(survivor, listBig[0], "detach preserves exact === identity");
  assert.equal(survivor.title, many[0].title, "detached survivor still reads fields");
  assert.equal(T.compact([survivor]), 0, "already-detached survivor is a no-op");
  const cloned = structuredClone(T.plain(lazy[2]));
  assert.equal(cloned.at[0], 999, "plain() produces structuredClone-able object with mutated point");
  assert.deepStrictEqual(structuredClone(T.plain(lazy[9])), many[9], "plain() on unmaterialized row clones cleanly");
}
console.log("ok - findings read back from their tables equal, with the same Problems rows: " + JSON.stringify(out));
