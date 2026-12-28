"use strict";
// Issue #265 & Online DRC scale regressions:
// 1. Non-meander outer changes bridge incrementally when DRC inputs (outerPrint / defsPrint) are unchanged,
//    including board renames with {Sheet.Name} texts (with and without the certificate store), while real
//    DRC-input outer changes and in-place library mutations still rebuild.
// 2. Compact SoA snapshots(), O(N) 2D/sparse counting-sort spatial grids (BoxStore, drc-certs, pairs),
//    and isolated-leaf huge-net EMST unrouted updates produce exact equivalence with a cold full check
//    across moves, contacts, multi-point tracks, exotic/mutated properties, deletions, reorders, and sparse coords.
// Run: node tests/checks/drc-online-scale-265.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
globalThis.performance ||= {now: () => Date.now()};

for (const m of [
  "model", "parts", "nav-common", "spatial", "connectivity", "rules", "undo-store", "edit-summary",
  "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours", "polygon-pour",
  "stroke-font", "vectorize", "note-fields", "query-fields", "pcb-text-rich", "pcb-text", "pcb-draw",
  "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry",
  "net-ties", "drc-certs", "drc-pours", "drc-findings", "checks", "drc", "drc-online"
]) require(appFile(m + ".js"));

const R = WaffleRules, O = WaffleDRCOnline;
const vKey = v => JSON.stringify([v.type, v.ruleId, v.id, v.otherId, v.net || "", v.title, v.what || "", +(v.actual ?? 0).toFixed(6), v.required ?? null, v.at?.map(n => +n.toFixed(4)) || null, v.otherAt?.map(n => +n.toFixed(4)) || null]);
const sortedKeys = list => (list || []).map(vKey).sort();
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

function assertMatchesCold(label, res, doc, defs, rules, project) {
  const cold = O.create().update(doc, defs, rules, {project});
  assert.deepEqual(sortedKeys(res.violations), sortedKeys(cold.violations), label + ": violations differ from cold check");
  assert.deepEqual(sortedKeys(res.netWide), sortedKeys(cold.netWide), label + ": netWide differs from cold check");
}

// 1. Non-meander outer changes: bridge non-DRC metadata & meanders, rebuild real DRC inputs.
{
  const project = Waffle.project("Outer265"), doc = project.documents.find(d => d.kind === "pcb");
  const defs = new Map(WaffleParts.catalogue.map(p => [p.id, structuredClone(p)]));
  doc.outline = rect(0, 0, 80, 50);
  doc.name = "A";
  doc.items = [
    {id: "p1", kind: "part", def: "std-r", ref: "R1", value: "10k", x: 10, y: 10, angle: 0, pinNets: {"1": "N1", "2": "GND"}},
    {id: "p2", kind: "part", def: "std-r", ref: "R2", value: "10k", x: 30, y: 10, angle: 0, pinNets: {"1": "N1", "2": "GND"}},
    {id: "lbl", kind: "label", layer: "Top", x: 20, y: 25, size: 1, net: "", text: "{Sheet.Name}"},
    {id: "t1", kind: "track", layer: "Top", net: "SIG", width: .2, points: [[21, 22], [21, 28]]}
  ];
  const rules = R.migrate(R.create());
  const eng = O.create();
  let r = eng.update(doc, defs, rules, {project, to: 0, outer: 0, library: 0, pours: 0});
  assert.equal(r.mode, "full");

  // Adding lengthTuning.topologies rebuilds; meander/target-only edits under outer bump bridge cleanly.
  doc.lengthTuning = {topologies: {N1: {order: []}}, targets: [{net: "N1", target: 20}], meanders: [{id: "m1", points: [[1, 1], [2, 2]]}]};
  r = eng.update(doc, defs, rules, {project, from: 0, to: 1, outer: 1, library: 0, pours: 0});
  assert.equal(r.mode, "full", "adding lengthTuning.topologies must rebuild");
  doc.lengthTuning.meanders.push({id: "m2", points: [[3, 3], [4, 4]]});
  r = eng.update(doc, defs, rules, {project, from: 1, to: 2, outer: 2, library: 0, pours: 0});
  assert.notEqual(r.mode, "full", "meanders-only outer bump must bridge");
  assertMatchesCold("meanders-only outer", r, doc, defs, rules, project);

  // Unrelated outer metadata bump + 1-part nudge: bridges incrementally.
  doc.items[0].x = 10.5;
  r = eng.update(doc, defs, rules, {project, from: 2, to: 3, outer: 3, library: 0, pours: 0});
  assert.equal(r.mode, "incremental", "non-DRC outer bump + edit must stay incremental");
  assertMatchesCold("non-DRC outer + edit", r, doc, defs, rules, project);

  // Board rename without cert store: bridges and re-checks {Sheet.Name} copper text.
  doc.name = "LONG_BOARD_NAME_FOR_SHEET_TEXT";
  r = eng.update(doc, defs, rules, {project, from: 3, to: 4, outer: 4, library: 0, pours: 0});
  assert.notEqual(r.mode, "full", "board rename must bridge");
  assertMatchesCold("board rename without certs", r, doc, defs, rules, project);

  // Real DRC-input outer changes (including 3D bodies and pour-currency metadata) must still trigger full rebuilds.
  let seq = 4, outer = 4;
  for (const [what, mutate] of [
    ["lengthTuning.xSignals", () => { doc.lengthTuning = {...doc.lengthTuning, xSignals: [{name: "X1", nets: ["N1"]}]}; }],
    ["pdn", () => { doc.pdn = {rails: [{net: "GND"}]}; }],
    ["timing", () => { doc.timing = {groups: []}; }],
    ["sourceArcVersion", () => { doc.sourceArcVersion = 2; }],
    ["layerNames", () => { doc.layerNames = {Top: "TopCu"}; }],
    ["bodies3d", () => { doc.bodies3d = [{id: "b1", height: 5}]; }],
    ["bodyModels", () => { doc.bodyModels = {m1: {kind: "box"}}; }],
    ["bodyModelVersion", () => { doc.bodyModelVersion = 3; }],
    ["sourcePourSignature", () => { doc.sourcePourSignature = "sig-1"; }],
    ["pcbDrawing.sourceFill", () => { doc.pcbDrawing = {...(doc.pcbDrawing || {}), sourceFill: "f1"}; }],
    ["pcbDrawing.sourceHatchSignature", () => { doc.pcbDrawing = {...(doc.pcbDrawing || {}), sourceHatchSignature: "h1"}; }],
    ["pcbDrawing.pourSignatures", () => { doc.pcbDrawing = {...(doc.pcbDrawing || {}), pourSignatures: {p: "s1"}}; }],
    ["pcbDrawing.pourSignatureVersion", () => { doc.pcbDrawing = {...(doc.pcbDrawing || {}), pourSignatureVersion: 2}; }],
    ["pcbDrawing.unverified", () => { doc.pcbDrawing = {...(doc.pcbDrawing || {}), unverified: true}; }],
    ["project.savedQueries", () => { project.savedQueries = [{name: "q1", query: "net = 'N1'"}]; }],
    ["outline", () => { doc.outline = rect(0, 0, 90, 50); }]
  ]) {
    mutate();
    r = eng.update(doc, defs, rules, {project, from: seq, to: ++seq, outer: ++outer, library: 0, pours: 0});
    assert.equal(r.mode, "full", what + " change must trigger full rebuild");
    assertMatchesCold(what, r, doc, defs, rules, project);
  }

  // Board rename WITH cert store active: silkscreen lowercase {sheet.name} & footprint shape {Sheet.Name} must be re-checked,
  // and hint.geometry.changes(revision) must NOT be skipped on pure board rename.
  {
    const docR = Waffle.sheet("pcb", "A");
    docR.outline = rect(0, 0, 80, 50);
    const defsR = new Map(WaffleParts.catalogue.map(p => [p.id, structuredClone(p)]));
    const fpDef = structuredClone(defsR.get("std-r"));
    fpDef.id = "std-r-sheet-txt";
    fpDef.footprint.shapes = [...(fpDef.footprint.shapes || []), {kind: "text", layer: "TopOverlay", x: 0, y: 0, size: 1, text: "{Sheet.Name}"}];
    defsR.set(fpDef.id, fpDef);
    docR.items = [
      {id: "p1", kind: "part", def: fpDef.id, ref: "R1", value: "10k", x: 10, y: 10, angle: 0, pinNets: {"1": "N1", "2": "GND"}},
      {id: "silk", kind: "label", layer: "TopOverlay", x: 10, y: 10, size: 1, text: "{sheet.name}"},
      {id: "cu", kind: "label", layer: "Top", x: 20, y: 20, size: 1, net: "", text: "{sheet.name}"},
      {id: "t1", kind: "track", layer: "Top", net: "SIG", width: .2, points: [[21, 18], [21, 22]]}
    ];
    const rulesR = R.migrate(R.create());
    const engR = O.create();
    engR.update(docR, defsR, rulesR, {to: 0, outer: 0, library: 0, pours: 0});
    const it = engR.buildStore();
    while (!it.next().done) {}
    assert.ok(engR.store(), "cert store active for board rename test");
    docR.name = "VERY_LONG_BOARD_NAME_SILKSCREEN_TEST";
    r = engR.update(docR, defsR, rulesR, {from: 0, to: 1, outer: 1, library: 0, pours: 0});
    assert.notEqual(r.mode, "full", "unscoped board rename with certs must bridge");
    assertMatchesCold("board rename with certs + silkscreen + footprint text", r, docR, defsR, rulesR, null);
    engR.reset();

    // Pure board rename with real WaffleResolvedGeometry must not skip geometry.changes()
    // and must detect new collisions from expanded {sheet.name} copper & silkscreen texts.
    const projG = Waffle.project("GeoRename");
    const docG = projG.documents.find(d => d.kind === "pcb");
    docG.name = "G1";
    docG.outline = rect(0, 0, 80, 50);
    docG.items = [
      {id: "cu", kind: "label", layer: "Top", x: 10, y: 10, size: 1, net: "", text: "{sheet.name}"},
      {id: "t1", kind: "track", layer: "Top", net: "SIG", width: 0.2, points: [[13, 8], [13, 12]]},
      {id: "silk", kind: "label", layer: "TopOverlay", x: 20, y: 20, size: 1, text: "{sheet.name}"}
    ];
    WaffleUndoStore.reset(); WaffleJournal.touch(projG); WaffleJournal.sync(projG);
    const readGeo = () => WaffleResolvedGeometry.read({kind: "editor", project: projG, root: docG});
    const engG = O.create();
    const v0 = WaffleJournal.documentVersions(docG, projG, true);
    engG.update(docG, defsR, rulesR, {project: projG, to: v0.seq, outer: v0.outer, library: v0.library, pours: v0.pours, floor: v0.floor, ids: new Set(), items: new Map(), journal: WaffleJournal, geometry: readGeo()});
    docG.name = "G2_LONG_RENAMED_BOARD_COLLIDING_WITH_TRACK";
    WaffleJournal.touch(projG); WaffleJournal.sync(projG);
    const v1 = WaffleJournal.documentVersions(docG, projG, true);
    const rGeo = engG.update(docG, defsR, rulesR, {project: projG, from: v0.seq, to: v1.seq, outer: v1.outer, library: v1.library, pours: v1.pours, floor: v1.floor, ids: new Set(), items: new Map(), journal: WaffleJournal, geometry: readGeo()});
    assert.ok(rGeo.dirty >= 1, "pure board rename with WaffleResolvedGeometry must recheck renamed sheet text");
    assert.ok(rGeo.violations.some(v => v.type === "clearance" && (v.id === "cu" || v.otherId === "cu")), "renamed {sheet.name} text must produce clearance violation");
    assertMatchesCold("pure board rename with WaffleResolvedGeometry", rGeo, docG, defsR, rulesR, projG);
    engG.reset();

    // Board rename when a rule reads sheet.name must rebuild.
    const rec = source => ({languageVersion: 1, source});
    const rulesScoped = R.migrate(R.create());
    rulesScoped.list.push({...rulesScoped.list.find(r => r.type === "clearance"), id: "r-sheet", name: "SheetClearance", priority: 1, scope: rec('track where sheet.name = "S1"'), gap: 0.25});
    const engS = O.create();
    docR.name = "S1";
    engS.update(docR, defsR, rulesScoped, {to: 0, outer: 0, library: 0, pours: 0});
    docR.name = "S2";
    r = engS.update(docR, defsR, rulesScoped, {from: 0, to: 1, outer: 1, library: 0, pours: 0});
    assert.equal(r.mode, "full", "board rename with scoped rules must rebuild");
    assertMatchesCold("board rename with scoped rules", r, docR, defsR, rulesScoped, null);
    engS.reset();
  }

  // In-place defs mutations without hint.library (footprint and non-footprint fields) must trigger full rebuilds.
  const engNoLib = O.create();
  engNoLib.update(doc, defs, rules, {project, to: 0, outer: 0});
  let dSeq = 0, dOut = 0;
  for (const [what, mutate] of [
    ["def.footprint.pads", () => { defs.get("std-r").footprint.pads[0].w = 2.4; }],
    ["def.mirrorOf", () => { defs.get("std-r").mirrorOf = "alt-r"; }],
    ["def.model3d", () => { defs.get("std-r").model3d = {height: 3}; }],
    ["def.models", () => { defs.get("std-r").models = [{id: "m1"}]; }],
    ["def.name", () => { defs.get("std-r").name = "ResistorRenamed"; }],
    ["def.parameters", () => { defs.get("std-r").parameters = {tol: "1%"}; }],
    ["def.value", () => { defs.get("std-r").value = "20k"; }],
    ["def.description", () => { defs.get("std-r").description = "Updated"; }],
    ["def.pinMap", () => { defs.get("std-r").pinMap = {"1": "1", "2": "2"}; }]
  ]) {
    mutate();
    r = engNoLib.update(doc, defs, rules, {project, from: dSeq, to: ++dSeq, outer: ++dOut});
    assert.equal(r.mode, "full", "in-place " + what + " mutation without hint.library must rebuild");
    assertMatchesCold("in-place " + what, r, doc, defs, rules, project);
  }
  eng.reset();
  engNoLib.reset();
  console.log("ok - Issue #265 non-meander outer bridging and DRC-input rebuilds");
}

// 2. Huge-net isolated-leaf EMST + SoA snapshots() + O(N) 2D & sparse grid equivalence.
{
  const defs = new Map(WaffleParts.catalogue.map(p => [p.id, structuredClone(p)]));
  const doc = Waffle.sheet("pcb", "Scale265");
  doc.outline = rect(-10, -10, 400, 400);
  const items = [];
  let oid = 1;
  // Build a board with >= 320 items on huge nets "GND" and "H0" (parts, 3-pt tracks, vias, pads) + smaller nets.
  for (let row = 0; row < 20; row++) {
    for (let col = 0; col < 16; col++) {
      const x = col * 18, y = row * 16;
      const net = (row + col) % 2 === 0 ? "H0" : "S" + ((row * 16 + col) % 7);
      items.push({id: "p" + oid++, kind: "part", def: "std-r", ref: "R" + oid, value: "10k", x, y, angle: 0, pinNets: {"1": net, "2": "GND"}});
      items.push({id: "v" + oid++, kind: "via", layer: "Multi", net, x: x + 4.5, y: y + 0.5, diameter: 0.6, drill: 0.3});
      items.push({id: "t" + oid++, kind: "track", layer: "Top", net, width: 0.22, points: [[x + 7, y], [x + 9, y + 1], [x + 12, y + 1]]});
      items.push({id: "d" + oid++, kind: "pad", layer: "Top", net: "S0", x: x + 14, y: y + 2, w: 0.9, h: 0.6, angle: 45, shape: "rect"});
    }
  }
  doc.items = items;
  const rules = R.migrate(R.create());
  const eng = O.create();
  let r = eng.update(doc, defs, rules, {to: 0});
  assert.equal(r.mode, "full");
  assertMatchesCold("initial huge-net board", r, doc, defs, rules, null);

  // Build cert store and verify incremental edits with cert store active too.
  const it = eng.buildStore();
  while (!it.next().done) {}
  assert.ok(eng.store(), "certificate store built");

  const p0 = doc.items.find(i => i.id === "p1");
  const v0 = doc.items.find(i => i.kind === "via");
  const t0 = doc.items.find(i => i.kind === "track");
  const pad0 = doc.items.find(i => i.kind === "pad");

  const steps = [
    ["nudge part on huge nets H0+GND", () => { p0.x += 0.25; }],
    ["nudge part back", () => { p0.x -= 0.25; }],
    ["move part into contact with neighbor via", () => { p0.x = v0.x - 0.8; p0.y = v0.y; }],
    ["move part back out of contact", () => { p0.x = 0; p0.y = 0; }],
    ["edit 3-pt track middle point", () => { t0.points = t0.points.map((q, k) => k === 1 ? [q[0], q[1] + 0.5] : q); }],
    ["extend track to 5 points (extra array path)", () => { t0.points = [...t0.points, [t0.points[2][0] + 1, t0.points[2][1]], [t0.points[2][0] + 2, t0.points[2][1] + 0.5]]; }],
    ["edit 5th point of track", () => { t0.points = t0.points.map((q, k) => k === 4 ? [q[0] + 0.3, q[1]] : q); }],
    ["edit pad angle & size", () => { pad0.angle = 90; pad0.w = 1.2; }],
    ["add exotic property to via (SoA fallback)", () => { v0.customMeta = {tag: 1}; }],
    ["mutate exotic property in place", () => { v0.customMeta.tag = 2; }],
    ["remove exotic property from via", () => { delete v0.customMeta; }],
    ["negative zero coordinate edge case", () => { p0.x = -0; }],
    ["change part pinNets", () => { p0.pinNets = {"1": "S1", "2": "GND"}; }],
    ["append new track", () => { doc.items.push({id: "t_extra", kind: "track", layer: "Top", net: "H0", width: 0.2, points: [[1, 1], [3, 1]]}); }],
    ["delete appended track", () => { doc.items.pop(); }],
    ["reorder two items", () => { const tmp = doc.items[1]; doc.items[1] = doc.items[2]; doc.items[2] = tmp; }],
    ["add extreme sparse-coord item (triggers sparse grid fallback)", () => { doc.items.push({id: "far_via", kind: "via", layer: "Multi", net: "S0", x: 1e6, y: -1e6, diameter: 0.6, drill: 0.3}); }],
    ["nudge part while sparse grid active", () => { p0.x = 0.5; }],
    ["remove extreme sparse-coord item", () => { doc.items.pop(); }]
  ];

  let seq = 0;
  for (const [name, fn] of steps) {
    fn();
    r = eng.update(doc, defs, rules, {from: seq, to: ++seq});
    assert.ok(r.mode === "incremental" || (name === "reorder two items" && r.mode === "none"), name + ": unexpected mode " + r.mode + " (" + r.why + ")");
    assertMatchesCold(name, r, doc, defs, rules, null);
    // Verify netWide airwires remain sorted in ascending actual distance within each net.
    const lastDist = new Map();
    for (const v of r.netWide) if (v.type === "unrouted") {
      const prev = lastDist.get(v.net);
      if (prev !== undefined) assert.ok(v.actual >= prev - 1e-12, name + ": unrouted netWide out of ascending distance order on net " + v.net);
      lastDist.set(v.net, v.actual);
    }
  }
  eng.reset();
  console.log("ok - " + steps.length + " incremental scale/equivalence edits match cold full DRC exactly");
}

// 3. B2: snapshots() duplicate-ID same-length replacement and silent reorder-only pass.
{
  const W = WaffleDRCOnlineWide;
  const snap = W.snapshots();
  const doc = Waffle.sheet("pcb", "SnapB2");
  const a = {id: "A", kind: "via", layer: "Multi", net: "N1", x: 1, y: 1, diameter: 0.6, drill: 0.3};
  const b = {id: "B", kind: "via", layer: "Multi", net: "N1", x: 5, y: 1, diameter: 0.6, drill: 0.3};
  const c = {id: "C", kind: "via", layer: "Multi", net: "N1", x: 9, y: 1, diameter: 0.6, drill: 0.3};
  doc.items = [a, b, c];
  snap.record(doc, null, null, "k0");
  const at0 = snap.documentVersions(doc).seq;

  // Silent reorder-only pass: [A, B, C] -> [A, C, B] must invalidate orderedItemChanges so order refreshes.
  doc.items = [a, c, b];
  snap.record(doc, null, null, "k0");
  const at1 = snap.documentVersions(doc).seq;
  assert.ok(at1 > at0, "reorder-only pass must record a step");
  assert.equal(snap.orderedItemChanges(doc, at0, () => true), null, "reorder-only pass must return null from orderedItemChanges");

  // Duplicate-ID replacement keeping same length: [A, C, B] -> [A, C, A] must delete B and record B in was.
  doc.items = [a, c, a];
  snap.record(doc, null, null, "k0");
  const ch = snap.recordedChanges(doc, at1);
  assert.ok(ch.ids.has("B"), "duplicate-ID same-length replacement must report B in recordedChanges");
  assert.equal(ch.items.has("B"), false, "deleted B must not appear in live recordedChanges.items");
  const sides = snap.recordedSides(doc, at1).sides;
  const bSide = sides.find(s => s.item.id === "B");
  assert.ok(bSide && bSide.present === false && bSide.was, "recordedSides must report B as deleted");
  snap.release();
  console.log("ok - B2 snapshots() duplicate-ID replacement & silent reorder-only invalidation");
}

// 4. B3: tryLeafUnrouted finite limit cap & footprint default pad.net equivalence.
{
  const defs = new Map(WaffleParts.catalogue.map(p => [p.id, structuredClone(p)]));
  const fpDef = structuredClone(defs.get("std-r"));
  fpDef.id = "std-r-padnet";
  fpDef.footprint.pads[0].net = "H0";
  defs.set(fpDef.id, fpDef);
  const doc = Waffle.sheet("pcb", "LeafB3");
  doc.outline = rect(-10, -10, 400, 400);
  const items = [];
  for (let i = 0; i < 270; i++) {
    const x = (i % 18) * 16, y = Math.floor(i / 18) * 16;
    items.push({id: "v" + i, kind: "via", layer: "Multi", net: "H0", x, y, diameter: 0.6, drill: 0.3});
  }
  // Part whose pad 1 inherits net "H0" from footprint default pad.net (no pinNets).
  items.push({id: "p_def", kind: "part", def: fpDef.id, ref: "R999", value: "10k", x: 5, y: 5, angle: 0});
  doc.items = items;
  const rules = R.migrate(R.create());

  // Finite limit on huge net must match cold DRC with the same limit.
  const engLim = O.create({limit: 5});
  engLim.update(doc, defs, rules, {to: 0});
  items[0].x += 0.4;
  const rLim = engLim.update(doc, defs, rules, {from: 0, to: 1});
  const coldLim = O.create({limit: 5}).update(doc, defs, rules, {});
  assert.deepEqual(sortedKeys(rLim.netWide), sortedKeys(coldLim.netWide), "B3: finite limit netWide must match cold check");
  engLim.reset();

  // Footprint default pad.net on huge net must match cold DRC when moving a leaf toward/onto it.
  const engPad = O.create();
  engPad.update(doc, defs, rules, {to: 0});
  items[0].x = 5; items[0].y = 5;
  const rPad = engPad.update(doc, defs, rules, {from: 0, to: 1});
  assertMatchesCold("B3 footprint default pad.net contact", rPad, doc, defs, rules, null);
  engPad.reset();
  console.log("ok - B3 tryLeafUnrouted finite limit & footprint default pad.net equivalence");
}

// 5. B4: itemNetIndex.rank stays live across boardOrder.follow() rebuilds.
{
  const doc = Waffle.sheet("pcb", "RankB4");
  const a = {id: "a", kind: "via", layer: "Multi", net: "N1", x: 1, y: 1, diameter: 0.6, drill: 0.3};
  const b = {id: "b", kind: "via", layer: "Multi", net: "N1", x: 5, y: 1, diameter: 0.6, drill: 0.3};
  doc.items = [a, b];
  const order = WaffleSpatial.boardOrder(doc);
  const idx = R.itemNetIndex(doc, order);
  assert.equal(idx.rank.get("a"), 0);
  assert.equal(idx.rank.get("b"), 1);
  doc.items = [b, a];
  order.follow(new Map(), null);
  assert.equal(idx.rank, order.ranks(), "netIndex.rank must reflect live order.ranks() after rebuild");
  assert.equal(idx.rank.get("b"), 0);
  assert.equal(idx.rank.get("a"), 1);
  console.log("ok - B4 itemNetIndex.rank tracks live boardOrder rebuilds");
}

// 6. B5: Hostile/inverted boxes & >2^53 coordinates in BoxStore, drc-certs, and rules.pairs.
{
  const bs = WaffleDRCOnlineWide.createBoxStore(8);
  bs.set("inv", [10, 10, 5, 5]);
  bs.set("huge", [1e17, 1e17, 1e17 + 1, 1e17 + 1]);
  bs.set("ok", [0, 0, 2, 2]);
  assert.deepEqual(bs.spatial().query([0, 0, 2, 2]), ["ok"]);
  assert.deepEqual(bs.spatial().query([1e17, 1e17, 1e17 + 1, 1e17 + 1]), ["huge"]);
  bs.delete("inv"); bs.delete("huge");
  assert.deepEqual(bs.spatial().query([0, 0, 2, 2]), ["ok"]);
  bs.release();

  const defs = new Map(WaffleParts.catalogue.map(p => [p.id, structuredClone(p)]));
  const docH = Waffle.sheet("pcb", "HostileB5");
  docH.outline = rect(0, 0, 50, 50);
  docH.items = [
    {id: "v1", kind: "via", layer: "Multi", net: "A", x: 10, y: 10, diameter: 0.6, drill: 0.3},
    {id: "v2", kind: "via", layer: "Multi", net: "B", x: 10.4, y: 10, diameter: 0.6, drill: 0.3},
    {id: "vh", kind: "via", layer: "Multi", net: "C", x: 1e17, y: 1e17, diameter: 0.6, drill: 0.3}
  ];
  const rulesH = R.migrate(R.create());
  const drcH = R.drc(docH, defs, rulesH);
  assert.ok(drcH.violations.some(v => v.type === "clearance"), "rules.drc handles >2^53 coords safely");
  const engH = O.create();
  engH.update(docH, defs, rulesH, {to: 0});
  const stepIt = engH.buildStore();
  while (!stepIt.next().done) {}
  assert.ok(engH.store() && engH.store().violations().length >= 1, "drc-certs handles >2^53 coords without infinite loop or crash");
  docH.items[2].x = 1e17 + 10;
  const rH = engH.update(docH, defs, rulesH, {from: 0, to: 1});
  assert.ok(rH.violations.some(v => v.type === "clearance"), "drc-certs incremental update handles >2^53 coords safely");
  engH.reset();
  console.log("ok - B5 hostile/inverted boxes & >2^53 coords guarded safely");
}

// 7. B6: Broken rule scope diagnostics preserved for unrouted flag() fast path and splitShort.
{
  const defs = new Map(WaffleParts.catalogue.map(p => [p.id, structuredClone(p)]));
  const docB6 = Waffle.sheet("pcb", "ScopeB6");
  docB6.outline = rect(0, 0, 50, 50);
  docB6.items = [
    {id: "v1", kind: "via", layer: "Multi", net: "N1", x: 10, y: 10, diameter: 0.6, drill: 0.3},
    {id: "v2", kind: "via", layer: "Multi", net: "N1", x: 20, y: 10, diameter: 0.6, drill: 0.3},
    {id: "v3", kind: "via", layer: "Multi", net: "N2", x: 10.1, y: 10, diameter: 0.6, drill: 0.3}
  ];
  const rulesB6 = R.migrate(R.create());
  const rec = source => ({languageVersion: 1, source});
  rulesB6.list.push({...rulesB6.list.find(r => r.type === "unrouted"), id: "bad-unrouted", name: "BadUnroutedScope", priority: 1, scope: rec("object where )")});
  rulesB6.list.push({...rulesB6.list.find(r => r.type === "short"), id: "bad-short", name: "BadShortScope", priority: 1, scope: rec("object where )")});

  const coldDirect = R.drc(docB6, defs, rulesB6, {types: ["unrouted", "short"]});
  const badU = coldDirect.violations.find(v => v.type === "unrouted" && v.ruleId === "bad-unrouted");
  assert.ok(badU && badU.what === "Rule scope" && badU.scopeDiagnostic, "B6: unrouted broken scope diagnostic must preserve what & scopeDiagnostic");
  const badS = coldDirect.violations.find(v => v.type === "short" && v.ruleId === "bad-short");
  assert.ok(badS && badS.what === "Rule scope" && badS.scopeDiagnostic, "B6: short broken scope diagnostic must exist");

  // Full pass via OnlineDRC (exercises splitShort when limit === Infinity and both short + unrouted run).
  const engB6 = O.create({limit: Infinity});
  const resB6 = engB6.update(docB6, defs, rulesB6, {});
  const onlineBadS = resB6.violations.find(v => v.type === "short" && v.ruleId === "bad-short");
  assert.ok(onlineBadS && onlineBadS.what === "Rule scope" && onlineBadS.scopeDiagnostic, "B6: splitShort must preserve short rule scope diagnostics");
  assert.equal(resB6.complete, false, "B6: splitShort must propagate complete: false on short scope diagnostics");
  const onlineBadU = resB6.netWide.find(v => v.type === "unrouted" && v.ruleId === "bad-unrouted");
  assert.ok(onlineBadU && onlineBadU.what === "Rule scope" && onlineBadU.scopeDiagnostic, "B6: OnlineDRC netWide must preserve unrouted scope diagnostics");
  engB6.reset();
  console.log("ok - B6 unrouted flag() fast path & splitShort preserve scope diagnostics");
}

console.log("all drc-online-scale-265 tests passed");
