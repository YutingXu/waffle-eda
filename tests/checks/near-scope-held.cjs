"use strict";
// A scope that measures from an object ("near R1") is held past the board it was measured on: by compiled rules, by a
// pour or a check under way, by a query. Asked again it answers for the board as it is now, or fails where the object
// cannot be measured (app/packages/query/design-query-geometry.js prepareNear). It never answers "no match" instead.
// In the middle of an edit the answer is unknown ("?"), which a check reports.
// Run: node tests/checks/near-scope-held.cjs
const assert = require("node:assert/strict"), {appFile} = require("../support/app-source-paths.cjs");
globalThis.performance ??= {now: () => Date.now()};
for (const m of ["model", "net-ties", "parts", "nav-common", "spatial", "board-shape", "rooms", "stackup", "pcb-pours", "pcb-appearance", "query-exchange", "altium-rules", "pcb-draw",
  "component-classes", "net-intent", "signals", "rules", "length-tuning", "design-query-record", "design-query-parser", "design-query-geometry", "design-query-context", "design-query-index",
  "design-query", "viastack", "polygon-pour", "connectivity", "drc", "drc-pours", "checks", "undo-store", "geometry", "land-contours", "edit-summary", "dfa"]) require(appFile(m + ".js"));
const A = Waffle, R = WaffleRules, U = WaffleUndoStore, Q = WaffleDesignQuery, clone = v => JSON.parse(JSON.stringify(v));
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const via = (id, x, y = 0, more) => ({id, kind: "via", layer: "Multi", net: id, x, y, diameter: .6, drill: .3, ...more});
const SOURCE = "via near R1 within 6 mm", IDS = ["near", "mid", "far"];
const ask = plan => { try { return IDS.map(id => plan.requiredMissing({kind: "via", id}) ? "?" : plan.matches({kind: "via", id}) ? 1 : 0).join(""); } catch (e) { assert.match(e.message, /anchor is unavailable/); return "fails"; } };
const plan = (project, doc) => Q.compile(SOURCE, {project, doc, domain: "pcb"}).plan;

function board() {
  const doc = A.sheet("pcb", "B"), project = A.project("P");
  doc.outline = rect(-60, -20, 60, 20);
  const a = {id: "a", kind: "part", def: "std-r", ref: "R1", value: "1", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {}};
  doc.items = [a, via("near", 3), via("mid", 12), via("far", 50)];
  project.documents = [doc]; project.library = clone(WaffleParts.catalogue);
  return {doc, project, a};
}
const wide = d => { d.footprint.courtyard = [-10, -1, 10, 1]; return d; };
const definition = p => p.library.find(d => d.id === "std-r"), at = p => p.library.indexOf(definition(p));

{
  // A change of each kind of the frame a scope was measured on. "fails": the anchor, or the board, is no longer there.
  const past = [], future = [], edit = (p, fn) => { U.checkpoint(past, future, U.mark(p)); fn(); U.record(p); }, jump = (p, by) => assert.ok(U.jump(past, future, U.mark(p), by));
  const pour = (doc, layer) => { doc.pcbDrawing = {...doc.pcbDrawing, pours: [{polygon: "x", layer, net: "N"}]}; };
  const followed = {
    "nothing": [() => {}, "100"],
    "another object edited": [({project, doc}) => edit(project, () => { doc.items[3].y = 1; }), "100"],
    "the anchor moved": [({project, a}) => edit(project, () => { a.x = 50; }), "001"],
    "the anchor moved, undone": [({project, a}) => { edit(project, () => { a.x = 50; }); jump(project, -1); }, "100"],
    "the anchor moved, undone, redone": [({project, a}) => { edit(project, () => { a.x = 50; }); jump(project, -1); jump(project, 1); }, "001"],
    "the anchor deleted": [({project, doc}) => edit(project, () => { doc.items.splice(0, 1); }), "fails"],
    "the anchor deleted, undone": [({project, doc}) => { edit(project, () => { doc.items.splice(0, 1); }); jump(project, -1); }, "100"],
    "a refill": [({project, doc}) => { pour(doc, "Top"); U.touch(project); U.record(project); }, "100"],
    "a refill with another copper layer": [({project, doc}) => { pour(doc, "Inner 1"); U.record(project); }, "100"],
    "a definition replaced": [({project}) => edit(project, () => { project.library[at(project)] = wide(clone(definition(project))); }), "110"],
    "a definition added": [({project}) => edit(project, () => { project.library.push({...clone(project.library[0]), id: "new"}); }), "100"],
    "the definition removed": [({project}) => edit(project, () => { project.library = project.library.filter(d => d.id !== "std-r"); }), "fails"],
    "the library a copy": [({project}) => edit(project, () => { project.library = clone(project.library); }), "100"],
    "a sheet added": [({project}) => edit(project, () => { project.documents.push(A.sheet("schematic", "S")); }), "100"],
    "a sheet added and the anchor moved": [({project, a}) => edit(project, () => { a.x = 50; project.documents.push(A.sheet("schematic", "S")); }), "001"],
    "more edits than the journal lists": [({project, doc, a}) => { edit(project, () => { a.x = 50; }); for (let k = 0; k < 90; k++) edit(project, () => { for (let j = 0; j < 100; j++) doc.items.push(via("o" + k + "_" + j, 55)); }); }, "001"],
    "the journal reset, the anchor moved": [({project, a}) => { U.reset(); a.x = 50; U.mark(project); U.record(project); }, "001"],
    "the journal reset": [({project}) => { U.reset(); U.mark(project); U.record(project); }, "100"],
    "the board replaced by a copy": [({project, doc}) => { project.documents[0] = clone(doc); U.record(project); }, "fails"],
    "the objects replaced by a copy, the anchor moved": [({project, doc}) => { const l = clone(doc.items); l[0].x = 50; doc.items = l; U.record(project); }, "001"],
    "the objects replaced and the journal reset": [({project, doc}) => { const l = clone(doc.items); l[0].x = 50; doc.items = l; U.reset(); U.mark(project); U.record(project); }, "001"],
    "a second board edited": [({project}) => { const b = A.sheet("pcb", "B2"); project.documents.push(b); U.record(project); edit(project, () => { b.items.push(via("z", 1)); }); }, "100"],
    "another project followed for a while, the anchor moved": [({project, a}) => { const p = A.project("Q"); U.mark(p); U.record(p); a.x = 50; U.mark(project); U.record(project); }, "001"],
    "an edit the journal has not recorded": [({project, a}) => { a.x = 50; U.touch(project); }, "???"],
  };
  // The same for a scope measured before the journal followed the board. It then names no edit made until then.
  const begins = ({project}) => { U.mark(project); U.sync(project); };
  const unfollowed = {
    "nothing, before the journal": [begins, "100"],
    "the anchor moved before the journal": [c => { c.a.x = 50; begins(c); }, "001"],
    "the anchor moved, then a sheet added": [c => { U.sync(c.project); U.mark(c.project); c.a.x = 50; U.record(c.project); c.project.documents.push(A.sheet("schematic", "S")); U.record(c.project); }, "001"],
    "the anchor's definition edited in place": [c => { U.sync(c.project); U.mark(c.project); wide(definition(c.project)); U.record(c.project); }, "110"],
    "the anchor removed before the journal": [c => { c.doc.items.splice(0, 1); begins(c); }, "fails"],
    "the objects replaced before the journal": [c => { const l = clone(c.doc.items); l[0].x = 50; c.doc.items = l; begins(c); }, "001"],
    "the library replaced before the journal": [c => { const l = clone(c.project.library); wide(l.find(d => d.id === "std-r")); c.project.library = l; begins(c); }, "110"],
    "a definition replaced before the journal": [c => { c.project.library[at(c.project)] = wide(clone(definition(c.project))); begins(c); }, "110"],
  };
  let n = 0;
  for (const [cases, start] of [[followed, p => { U.mark(p); U.record(p); U.sync(p); }], [unfollowed, () => {}]]) for (const [name, [change, want]] of Object.entries(cases)) {
    const c = board(); past.length = future.length = 0;
    U.reset(); start(c.project);
    const held = plan(c.project, c.doc);
    assert.equal(ask(held), "100");
    change(c);
    assert.equal(ask(held), want, name);
    assert.equal(ask(held), want, name + ", asked twice");
    if (want === "???") assert.equal(held.indexTerms.find(t => t.type === "spatial").bounds, undefined, name + ": no area to search is known");
    if (want === "fails") assert.throws(() => held.indexTerms.find(t => t.type === "spatial").bounds, /anchor is unavailable/, name);
    else if (want !== "???") {
      const p = clone(c.project), d = p.documents.find(x => x.id === c.doc.id), other = Q.compile(SOURCE, {project: p, doc: d, domain: "pcb"}).plan, area = q => q.indexTerms.find(t => t.type === "spatial").bounds;
      assert.equal(ask(other), want, name + ": as on a board just opened");
      assert.deepEqual(area(held), area(other), name + ": the area it searches");
    }
    n++;
  }
  U.reset();
  console.log("ok - a held scope answers for the board as it is, or fails, after " + n + " kinds of change");
}
{
  // Who may not read the board gets no answer, as before, rather than a failure.
  const {doc, project} = board(), authority = {readProject: true};
  U.reset(); U.mark(project); U.record(project);
  const g = WaffleDesignQueryGeometry.context(project, doc, {authority}), near = g.prepareNear({anchor: {id: "a"}, radius: 6});
  assert.equal(near.matches({id: "near"}), true);
  authority.revoked = true;
  assert.equal(near.matches({id: "near"}), null);
}
{
  // On another frame it measures its one object again, once.
  const {doc, project} = board(), D = WaffleDFA, record = D.record;
  U.reset(); U.mark(project); U.record(project);
  const held = plan(project, doc);
  ask(held);
  let reads = [];
  globalThis.WaffleDFA = {...D, record: (item, ...rest) => { reads.push(item.id); return record(item, ...rest); }};
  try {
    ask(held); assert.deepEqual(reads, []);
    doc.items[0].x = 50; U.record(project, {doc, items: [doc.items[0]]});
    assert.equal(ask(held), "001"); ask(held);
    assert.deepEqual(reads, ["a"]);
  } finally { globalThis.WaffleDFA = D; }
  U.reset();
  // It looks its object up once a frame, however many are asked.
  let revision = 1; reads = [];
  const g = WaffleDesignQueryGeometry.create({doc, defs: new Map(project.library.map(d => [d.id, d])), revision: () => revision, lookup: id => { reads.push(id); return doc.items.find(i => i.id === id); }});
  const near = g.prepareNear({anchor: {id: "a"}, mode: "origin", radius: 6}), subject = R.kit.feature({}, [[50, 0]], .3);
  doc.items[0].x = 0; reads = [];
  assert.deepEqual([near.matches(subject), near.matches(subject), reads.length], [true, true, 0]);
  revision++;
  assert.deepEqual([near.matches(subject), near.matches(subject), near.matches(subject), reads], [false, false, false, ["a"]]);
  console.log("ok - asked on another frame, a scope reads its anchor alone, once");
}

// A board with a via whose land differs by layer, poured, and a refill made elsewhere that lands on it.
const stack = {stackMode: "tmb", padStack: {Top: {diameter: .6}, Mid: {diameter: .8}, Bottom: {diameter: .6}}}, tpl = R.create().list;
function poured() {
  const doc = A.sheet("pcb", "B"), project = A.project("P"), PP = WafflePolygonPour;
  doc.outline = rect(0, 0, 40, 30);
  doc.items = [{id: "u1", kind: "part", def: "std-r", ref: "R1", value: "1k", x: 20, y: 15, angle: 0, layer: "Top", pinNets: {1: "A", 2: "B"}},
    via("s1", 18, 12, stack), via("v1", 22, 12), via("v2", 18, 18), via("v3", 22, 18), via("g", 5, 5, {net: "GND"}), {...PP.make(rect(1, 1, 39, 29), {net: "GND", layer: "Top", pourIndex: 0}), id: "top"}];
  project.documents = [doc]; project.library = clone(WaffleParts.catalogue); WaffleSignals.attach(project);
  const near = {languageVersion: 1, source: "object near origin of R1 within 8 mm"};
  R.store(doc, project, {...R.create(), netClasses: {}, diffPairs: [], list: [
    {...tpl.find(t => t.type === "clearance"), id: "near", name: "near", priority: 1, scope: near, scope2: {languageVersion: 1, source: "object"}, gap: .3},
    {...tpl.find(t => t.type === "viaStyle"), id: "vs", name: "vs", enabled: true, priority: 1, scope: near, diameterMin: .9, diameterPreferred: 1, diameterMax: 2, holeMin: null, holeMax: null}]});
  const defs = new Map(project.library.map(d => [d.id, d]));
  const refill = () => { const p = clone(project), d = p.documents[0]; WaffleSignals.attach(p); PP.apply(d, new Map(p.library.map(x => [x.id, x])), {project: p, reuse: false});
    Object.assign(doc.pcbDrawing ||= {}, clone(d.pcbDrawing)); if (d.sourcePourSignature) doc.sourcePourSignature = d.sourcePourSignature; };
  refill(); U.reset(); U.touch(project); U.sync(project);
  U.mark(project); doc.items.push(via("late", 30, 25)); U.record(project);
  return {doc, project, defs, refill: () => { const from = U.documentVersions(doc, project, true); refill(); U.record(project); const to = U.documentVersions(doc, project, true); assert.ok(to.pours > from.pours && to.seq === from.seq, "the copper alone changed"); }};
}
{
  const {doc, project, defs, refill} = poured();
  R.compiled(doc, {defs, project});
  refill();
  const rule = R.compiled(doc, {defs, project}).byType.clearance[0], m = id => rule.m1({...doc.items.find(i => i.id === id)});
  assert.deepEqual([m("v1"), m("s1"), m("v1"), m("v2"), m("g")], [true, true, true, true, false], "a stacked land measured in between ends no answer");
}
{
  const {doc, project, defs, refill} = poured(), found = () => R.drc(doc, defs, R.stored(doc, project), {project, limit: 1000}).violations.filter(v => v.ruleId === "vs").map(v => v.id).sort();
  R.compiled(doc, {defs, project});
  refill();
  assert.deepEqual(found(), ["s1", "v1", "v2", "v3"], "each via near the part has too small a land");
  console.log("ok - after a refill the rules find what is near a part, a stacked via among them");
}
require("../support/async-suite.cjs")(async () => {
  // The index of a search is of the lands as they are: a stacked one that grew with another copper layer is found, and
  // a refill before the index is made does not end the making.
  const doc = A.sheet("pcb", "B"), project = A.project("P");
  doc.items = [via("s", 0, 0, {stackMode: "tmb", padStack: {Top: {diameter: .6}, Mid: {diameter: 9}, Bottom: {diameter: .6}}}), via("v", 20)];
  doc.pcbDrawing = {pours: [{polygon: "p", layer: "Top"}]}; project.documents = [doc];
  U.reset(); U.mark(project); U.record(project);
  const g = WaffleDesignQueryGeometry.context(project, doc), pours = l => { doc.pcbDrawing.pours = l; U.touch(project); U.sync(project); };
  assert.equal(g.distanceMm({id: "v"}, {id: "v"}), 0);
  pours([{polygon: "p", layer: "Top"}, {polygon: "q", layer: "Top"}]);
  assert.equal(await g.prepareSpatial(), true, "copper poured since changes nothing the index holds");
  assert.deepEqual(g.spatial([4, -1, 5, 1]), []);
  pours([{polygon: "p", layer: "Top"}, {polygon: "q", layer: "Inner 1"}]);
  assert.deepEqual(g.spatial([4, -1, 5, 1]), ["s"], "its inner land reaches there");
  U.reset();
  console.log("ok - the index of a search holds the lands of the layers there are");
});
