"use strict";
// Clearance rules that name pads by designator and number (a KiCad pad's own clearance is imported so).
//   answers    the pads of one part and net keep their own gaps; the pad number is part of a rule's cached answer
//   signatures a pour's signature says such rules without tracing them, and still changes with a pad number,
//              a designator, a footprint, a place and a rule; undone, it is the first one again
//   saved      copper signed by a build that traced those scopes still reads current, and stale after an edit
//   search     one wide rule for one part does not widen the search around every object
//   online     the online check equals a full check after each of those edits
// Run: node tests/pcb/pad-clearance-rules.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "net-ties", "parts", "nav-common", "findings", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "altium-rules", "pcb-draw", "component-classes",
  "net-intent", "rules", "viastack", "polygon-pour", "connectivity", "drc", "checks", "drc-view", "drc-certs", "undo-store"]) require(appFile(m + ".js"));
const P = WafflePolygonPour, R = WaffleRules, Q = WaffleDesignQueryRecord;
const box = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const land = (number, x, w = 1) => ({number, x, y: 0, w, h: 1, shape: "rect", layer: "Top"});
const part = (id, pads) => ({id, kind: "component", name: id, footprint: {name: id, pads, shapes: []}});
const defs = new Map([part("two", [land("1", -1.5), land("2", 1.5)]), part("wide", [land("1", -1.5, 1.6), land("2", 1.5)])].map(d => [d.id, d]));

function board(scopes, extra = []) {
  const doc = Waffle.sheet("pcb", "Pad clearances");
  doc.outline = box(0, 0, 60, 30);
  doc.items = [
    {id: "u1", kind: "part", def: "two", ref: "U1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {1: "A", 2: "A"}},
    {id: "u2", kind: "part", def: "two", ref: "U2", x: 30, y: 10, angle: 0, layer: "Top", pinNets: {1: "A", 2: "B"}},
    P.make(box(1, 1, 59, 29), {id: "ground", net: "GND", removeDeadCopper: false}), ...extra
  ];
  const set = R.kit.migrate(R.defaults()), base = set.list.find(r => r.type === "clearance" && Q.isAll(r.scope));
  base.gap = .2;
  set.list = [...scopes.map(([source, gap], n) => ({...base, id: "pads-" + n, name: "Pads " + n, priority: n + 1, gap, objects: {}, scope: Q.create(source), scope2: Q.create("object")})),
    ...set.list.map(r => ({...r, priority: r.priority + scopes.length}))];
  doc.rules = R.normalize(set);
  P.apply(doc, defs, {reuse: false});
  return doc;
}
const PADS = [['pad where pin.number = "2" and component.designator = "U1"', .9], ['pad where pin.number = "1" and component.designator = "U2"', .6]];
const sign = (doc, options) => P.polygonSignatures(doc, defs, options).ground;
const key = v => JSON.stringify(Object.keys(v).sort().map(k => [k, v[k]]));
const found = (doc, types) => R.drc(doc, defs, null, types && {types}).violations.map(key).sort();
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

const EDITS = [
  ["designator", doc => { doc.items[0].ref = "U9"; }],
  ["footprint", doc => { doc.items[0].def = "wide"; }],
  ["place", doc => { doc.items[0].x += .4; }],
  ["net", doc => { doc.items[0].pinNets = {1: "A", 2: "C"}; }]
];
// (A pad is renumbered in its definition: the board's copy changes with its library.)
const renumber = () => { const pads = defs.get("two").footprint.pads, was = pads.map(p => p.number); pads[0].number = "2"; pads[1].number = "1"; return () => pads.forEach((p, k) => { p.number = was[k]; }); };

test("answers: two pads of one part and net keep their own gaps", () => {
  const doc = board(PADS), rules = R.resolver(doc, {defs}), pad = (ref, number) => ({kind: "pad", ck: "pad", net: "A", layer: "Top", span: [0, 0], designator: ref, component: ref, pin: number, number});
  const track = {kind: "track", ck: "track", net: "X", layer: "Top", span: [0, 0]};
  assert.deepEqual([["U1", "1"], ["U1", "2"], ["U2", "1"], ["U2", "2"]].map(([ref, n]) => rules.clearanceBetween(pad(ref, n), track)), [.2, .9, .6, .2]);
});

test("signatures: said without a trace, and changed by whatever the rules read", () => {
  const doc = board(PADS), first = sign(doc);
  assert.match(first, /^6:[0-9a-f]+r$/, "no gap was traced");
  assert.deepEqual(P.stale(doc, defs), []);
  for (const [name, edit] of EDITS) {
    const was = structuredClone(doc.items[0]);
    edit(doc);
    assert.deepEqual(P.stale(doc, defs), ["ground"], name);
    const fresh = structuredClone(doc); P.apply(fresh, defs, {reuse: false});
    P.apply(doc, defs);
    assert.deepEqual(doc.pcbDrawing.pours, fresh.pcbDrawing.pours, name + ": the refill is a full one's");
    doc.items[0] = was;
    P.apply(doc, defs);
    assert.equal(sign(doc), first, name + " undone");
  }
  const back = renumber();
  assert.deepEqual(P.stale(doc, defs), ["ground"], "pad number");
  back();
  assert.deepEqual(P.stale(doc, defs), []);
  doc.rules.list.find(r => r.id === "pads-0").gap = .7;
  assert.deepEqual(P.stale(doc, defs), ["ground"], "rule");
});

test("saved: copper of a build that traced the scopes is current until an edit", () => {
  const saved = board(PADS), traced = sign(saved, {traced: true, signatureVersion: 5});
  assert.match(traced, /^5:[0-9a-f]+$/);
  Object.assign(saved.pcbDrawing, {pourSignatures: {ground: traced}, pourSignatureVersion: 5});
  for (const p of saved.items) if (p.copperBasis) p.copperBasis.inputs = traced;
  const opened = structuredClone(saved), edited = structuredClone(saved);
  WaffleCopper.reads(opened); WaffleCopper.reads(edited);
  assert.deepEqual(P.stale(opened, defs), []);
  assert.deepEqual(P.stale(edited, defs), []);
  edited.items[0].ref = "U9";
  assert.deepEqual(P.stale(edited, defs), ["ground"]);
});

test("search: a wide rule for one part leaves the pairs of the others alone", () => {
  const tracks = Array.from({length: 40}, (_, n) => ({id: "t" + n, kind: "track", layer: "Top", net: "N" + n, width: .2, points: [[20, 14 + n * .35], [55, 14 + n * .35]]}));
  const count = gap => R.drc(board([['pad where component.designator = "U1"', gap]], tracks), defs, null, {types: ["clearance"]});
  const narrow = count(.2), wide = count(3);
  assert.ok(wide.stats.candidates < narrow.stats.candidates + 40, wide.stats.candidates + " pairs measured, " + narrow.stats.candidates + " without the wide rule");
  // (and the part it names is still held apart, whichever of the two objects comes first)
  const near = board([['pad where component.designator = "U1"', 3]], [{id: "near", kind: "track", layer: "Top", net: "N", width: .2, points: [[14.5, 5], [14.5, 15]]}]);
  for (const items of [near.items, [...near.items].reverse()]) {
    near.items = items;
    assert.ok(R.drc(near, defs, null, {types: ["clearance"]}).violations.some(v => v.required === 3 && [v.id, v.otherId].includes("near")));
  }
});

test("online: each edit gives a full check's findings", () => {
  const doc = board([...PADS, ['pad where component.designator = "U1"', 2.5]], [{id: "t", kind: "track", layer: "Top", net: "X", width: .2, points: [[12.8, 5], [12.8, 15]]}, {id: "v", kind: "via", layer: "Multi", net: "Y", x: 27.6, y: 10, diameter: .6, drill: .3}]);
  const E = WaffleDRCView.online();
  let at = 1;
  const check = (name, ids) => {
    const r = E.update(doc, defs, doc.rules, {from: ids ? at : null, to: ++at, ids: ids && new Set(ids), items: ids && new Map(ids.map(id => [id, doc.items.find(i => i.id === id)])), outer: "o", pours: 0});
    assert.deepEqual(r.violations.map(key).sort(), found(doc, E.types()), name);
    if (E.wantsStore()) for (const g = E.buildStore(); !g.next().done;);
    return r;
  };
  assert.ok(check("first").violations.length > 0);
  for (const [name, edit] of EDITS) {
    const was = doc.items[0];
    doc.items[0] = structuredClone(was);
    edit(doc); check(name, ["u1"]);
    doc.items[0] = was; check(name + " undone", ["u1"]);
  }
});
console.log(passed + " pad clearance rule tests passed");
