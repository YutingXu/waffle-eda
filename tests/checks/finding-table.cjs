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
// A worker's reply gives its buffers away, the findings' numbers too, and reads the same where it lands.
{
  const list = [{type: "width", title: "a"}, {type: "width", title: "b"}], reply = {list, serials: Float64Array.of(4, 9), pours: [], pourSerials: new Float64Array(0), seeded: true};
  const transfer = T.pack(reply), landed = T.unpack(structuredClone(reply, {transfer}));
  assert.ok(transfer.every(b => b.detached), "nothing is left in the worker");
  assert.equal(reply.serials.length, 0, "the numbers are moved, not copied");
  assert.deepEqual([landed.list, [...landed.serials], landed.pours, landed.pourSerials.length], [list, [4, 9], [], 0]);
  assert.deepEqual(T.pack({pours: null, pourSerials: null}), [], "a reply without findings gives nothing away");
}
console.log("ok - findings read back from their tables equal, with the same Problems rows: " + JSON.stringify(out));
