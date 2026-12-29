"use strict";
// Online DRC: poured copper under a keep-out. A keep-out moved over the copper of a pour is checked against it
// (drc-pours.js session()), and a refill re-checks the copper it moves. After each step the engine and the pour
// session that have followed the edits equal a new engine's and a batch's findings.
const assert = require("node:assert/strict");
const {resolve} = require("node:path");
const root = resolve(__dirname, "../..");
const {appFile} = require(resolve(root, "tests/support/app-source-paths.cjs"));
for (const m of ["model", "nav-common", "spatial", "connectivity", "rules", "drc", "drc-findings", "checks", "drc-online", "drc-view", "shell/problems-diagnostics/problem-marks",
  "drc-markers", "drc-certs", "waivers", "drc-waivers", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours",
  "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "pcb-draw", "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "drc-pours"])
  require(appFile(m + ".js"));
require(resolve(root, "tests/pcb/dense-board.js"));
const P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules, V = WaffleDRCView;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const p = Waffle.project("Keep-out pours"), doc = p.documents.find(d => d.kind === "pcb");
const defs = new Map(p.library.map(d => [d.id, d]));
doc.outline = rect(0, 0, 40, 30);
const NETS = ["GND", "SIG", "A", "B", "C"];
const {d: bench, defs: benchDefs} = makeWaffleBenchmarkBoard(14);
for (const [id, def] of benchDefs) if (!defs.has(id)) {defs.set(id, def); p.library.push(def);}
let k = 0;
for (const i of bench.items) {
  if (i.kind === "part") i.pinNets = {"1": NETS[k % 5], "2": NETS[(k + 1) % 5]}; else i.net = NETS[k % 5];
  if (i.x != null) i.x += 2;
  if (i.y != null) i.y += 2;
  if (i.points) i.points = i.points.map(q => [q[0] + 2, q[1] + 2]);
  k++; doc.items.push(i);
}
for (let n = 0; n < 2; n++) doc.items.push({id: "ko" + n, kind: "track", layer: "Top", net: "", width: .3, keepout: true, points: [[8 + n * 15, 3], [8 + n * 15, 27]]});
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "top", net: "GND", layer: "Top"}));
doc.items.push(P.make(rect(3, 2, 20, 24), {id: "second", net: "SIG", layer: "Top", pourIndex: 1}));
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "bottom", net: "GND", layer: "Bottom"}));
WaffleSignals.attach(p);
P.apply(doc, defs, {project: p, reuse: false});
U.reset(); J.touch(p); J.sync(p);
const rules = () => R.stored(doc, p) || R.defaults();
function hint(engine) {
  const from = engine.at(), changes = J.recordedChanges(doc, from, 8192), v = J.documentVersions(doc, p, true);
  return {from, to: changes?.seq, ids: changes?.ids, items: changes?.items, outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"),
    library: v.library, pours: v.pours, floor: v.floor, project: p, journal: J,
    geometry: WaffleResolvedGeometry.read({kind: "editor", project: p, root: doc})};
}
const keepouts = list => list.filter(v => v.what === "Keep-out").map(v => [v.id, v.otherId, v.at.join(",")].join(" ")).sort();
const polygons = new Set(["top", "second", "bottom"]);
// A board's keep-out findings after an edit, as the editor has them: its engine's and its pour session's.
const following = (doc, defs, project, rules, hint) => {
  const engine = V.online({budget: 30}), session = WaffleDRCPours.session();
  const poured = () => { const it = session.steps(doc, defs, rules(), {project, journal: J, key: "board", seq: J.recordedChanges(doc)?.seq}); let r = it.next(); while (!r.done) r = it.next(); return r.value; };
  engine.update(doc, defs, rules(), hint(engine)); poured(); poured();
  return () => {
    const online = engine.update(doc, defs, rules(), hint(engine)), pours = poured(), fresh = V.online({budget: 30}), full = fresh.update(doc, defs, rules(), hint(fresh));
    return {modes: [online.mode, pours.mode, pours.why], online: online.violations.concat(pours.violations), full: full.violations.concat(WaffleDRCPours.verify(doc, defs, rules(), {project}).violations)};
  };
};
const follow = following(doc, defs, p, rules, hint);
const keepout = doc.items.find(i => i.id === "ko0");
let poured = 0;
// Moves the keep-out over the copper, refills (the copper leaves it), and moves again.
for (const step of ["move", "refill", "move", "refill", "move"]) {
  if (step === "move") keepout.points = keepout.points.map(q => [q[0] + 3, q[1]]);
  else P.apply(doc, defs, {project: p, reuse: false});
  J.touch(p); J.sync(p);
  const {modes, online, full} = follow();
  assert.ok(!modes.includes("full"), step + ": both stay incremental: " + modes);
  assert.deepEqual(keepouts(online), keepouts(full), step + ": keep-out findings match a full check");
  poured += full.filter(v => v.what === "Keep-out" && polygons.has(v.id)).length;
}
assert.ok(poured > 0, "the moved keep-out covers poured copper at least once");

// Tiled live-pour invalidation (KIND_FIELDS) & until-changed waiver invalidation (PCB_FIELDS)
// when ONLY keepoutRestrictions changes on a keepout graphic or legacy keepout track.
{
  const p2 = WaffleSignals.attach(Waffle.project("Keepout bit invalidation"));
  const d2 = p2.documents.find(d => d.kind === "pcb"), defs2 = new Map();
  d2.outline = rect(0, 0, 20, 20);
  const koGraphic = {id: "ko-g", kind: "graphic", layer: "Top", keepout: true, fill: true, closed: true, width: 0, points: rect(4, 4, 8, 8)};
  const koTrack = {id: "ko-t", kind: "track", layer: "Top", keepout: true, width: .4, points: [[12, 4], [12, 10]]};
  const trX = {id: "tr-x", kind: "track", layer: "Top", width: .25, points: [[5, 6], [7, 6]]};
  const pour = P.make(rect(1, 1, 19, 19), {id: "pour1", net: "GND", layer: "Top", removeDeadCopper: false});
  d2.items = [koGraphic, koTrack, trX, pour];
  P.apply(d2, defs2, {project: p2, reuse: false});

  const st = P.tiles.build(d2, defs2, {project: p2});
  // Unchanged -> empty diff.
  assert.deepEqual(P.tiles.diff(d2, defs2, st, {project: p2}).changed, []);
  // Changing ONLY keepoutRestrictions on graphic keepout invalidates tileDiff!
  koGraphic.keepoutRestrictions = 3; // copper bit OFF
  assert.deepEqual(P.tiles.diff(d2, defs2, st, {project: p2}).changed.map(i => i.id), ["ko-g"]);
  // Deleting keepoutRestrictions (back to all 31) also invalidates tileDiff!
  delete koGraphic.keepoutRestrictions;
  assert.deepEqual(P.tiles.diff(d2, defs2, st, {project: p2}).changed.map(i => i.id), ["ko-g"]);
  // Changing ONLY keepoutRestrictions on legacy track keepout invalidates tileDiff too!
  koTrack.keepoutRestrictions = 0;
  assert.deepEqual(P.tiles.diff(d2, defs2, st, {project: p2}).changed.map(i => i.id), ["ko-t"]);

  // Waivers: until-changed waiver signature changes when ONLY keepoutRestrictions changes.
  const sigBefore = WaffleWaivers.signature(koGraphic, "pcb");
  const viol = WaffleDRCFindings.fromDRC({type: "keepout", id: trX.id, otherId: koGraphic.id, title: "Track in keep-out", ruleName: "Keep-out"}, d2);
  WaffleWaivers.waive(p2, viol, {note: "ok", holds: "until-changed", doc: d2});
  assert.equal(WaffleWaivers.match(p2, [viol]).waived.length, 1);
  koGraphic.keepoutRestrictions = 27;
  assert.notEqual(WaffleWaivers.signature(koGraphic, "pcb"), sigBefore, "waiver signature tracks keepoutRestrictions");
  const after = WaffleWaivers.match(p2, [viol]);
  assert.equal(after.stale.length, 1, "until-changed waiver turns stale when keepoutRestrictions changes");
  assert.equal(after.active.length, 1, "violation re-surfaces when waiver turns stale");

  // Waivers & live tile pours: track pad slotLength, slotAngle, and holeOnly.
  const padSlot = {id: "pad-slot", kind: "pad", x: 10, y: 10, w: 3, h: 1.6, shape: "oval", layer: "Multi", drill: .8, plated: true};
  d2.items.push(padSlot);
  const stPad = P.tiles.build(d2, defs2, {project: p2});
  assert.deepEqual(P.tiles.diff(d2, defs2, stPad, {project: p2}).changed, []);
  const sig0 = WaffleWaivers.signature(padSlot, "pcb");
  const padViol = WaffleDRCFindings.fromDRC({type: "keepout", id: padSlot.id, otherId: koGraphic.id, title: "Pad in keep-out", ruleName: "Keep-out"}, d2);
  WaffleWaivers.waive(p2, padViol, {note: "ok", holds: "until-changed", doc: d2});
  assert.equal(WaffleWaivers.match(p2, [padViol]).waived.length, 1);

  padSlot.slotLength = 2.4;
  assert.deepEqual(P.tiles.diff(d2, defs2, stPad, {project: p2}).changed.map(i => i.id), ["pad-slot"], "tileDiff tracks pad slotLength");
  const sig1 = WaffleWaivers.signature(padSlot, "pcb");
  assert.notEqual(sig1, sig0, "waiver signature tracks slotLength");
  const afterSlot = WaffleWaivers.match(p2, [padViol]);
  assert.ok(afterSlot.stale.some(w => w.key === padViol.key), "until-changed waiver turns stale when slotLength changes");
  assert.equal(afterSlot.active.length, 1, "pad violation re-surfaces when slotLength changes");

  padSlot.slotAngle = 45;
  assert.deepEqual(P.tiles.diff(d2, defs2, stPad, {project: p2}).changed.map(i => i.id), ["pad-slot"], "tileDiff tracks pad slotAngle");
  const sig2 = WaffleWaivers.signature(padSlot, "pcb");
  assert.notEqual(sig2, sig1, "waiver signature tracks slotAngle");

  padSlot.holeOnly = true;
  assert.deepEqual(P.tiles.diff(d2, defs2, stPad, {project: p2}).changed.map(i => i.id), ["pad-slot"], "tileDiff tracks pad holeOnly");
  const sig3 = WaffleWaivers.signature(padSlot, "pcb");
  assert.notEqual(sig3, sig2, "waiver signature tracks holeOnly");
}
// A keep-out in a part's chosen alternate footprint (footprintName): after a refill moves the copper out of
// it, the persistent engine drops the finding as a full check does.
{
  const p3 = Waffle.project("Alt keep-out"), d3 = p3.documents.find(d => d.kind === "pcb"), defs3 = new Map(p3.library.map(d => [d.id, d]));
  d3.outline = rect(0, 0, 40, 30);
  const ko = {kind: "graphic", layer: "Top", keepout: true, fill: true, closed: true, width: 0, points: rect(-2, -2, 2, 2)};
  const alt = {id: "alt", name: "Alt", footprint: {name: "Default", pads: [], shapes: []}, footprints: [{name: "Default", pads: [], shapes: []}, {name: "Fenced", pads: [], shapes: [ko]}]};
  defs3.set(alt.id, alt); p3.library.push(alt);
  const part = {id: "u1", kind: "part", def: "alt", ref: "U1", x: 30, y: 15, angle: 0, layer: "Top", footprintName: "Fenced", pinNets: {}};
  d3.items.push(part, {id: "v1", kind: "via", x: 5, y: 5, diameter: .6, drill: .3, net: "GND"}, P.make(rect(1, 1, 25, 29), {id: "top", net: "GND", layer: "Top"}));
  WaffleSignals.attach(p3);
  P.apply(d3, defs3, {project: p3, reuse: false});
  U.reset(); J.touch(p3); J.sync(p3);
  const rules3 = () => R.stored(d3, p3) || R.defaults();
  const hint3 = engine => {
    const from = engine.at(), changes = J.recordedChanges(d3, from, 8192), v = J.documentVersions(d3, p3, true);
    return {from, to: changes?.seq, ids: changes?.ids, items: changes?.items, outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"),
      library: v.library, pours: v.pours, floor: v.floor, project: p3, journal: J, geometry: WaffleResolvedGeometry.read({kind: "editor", project: p3, root: d3})};
  };
  const ids = list => list.filter(v => v.what === "Keep-out").map(v => v.id + " " + v.otherId).sort();
  const follow = following(d3, defs3, p3, rules3, hint3);
  const poly = d3.items.find(i => i.id === "top"), seen = [];
  for (const step of ["move the part over the copper", "refill", "shrink the polygon", "refill"]) {
    if (step === "move the part over the copper") part.x = 12; else if (step === "shrink the polygon") poly.points = rect(1, 1, 8, 29); else P.apply(d3, defs3, {project: p3, reuse: false});
    J.touch(p3); J.sync(p3);
    const {online, full} = follow();
    assert.deepEqual(ids(online), ids(full), step + ": alternate-footprint keep-out findings match a full check");
    seen.push(ids(full).length);
  }
  assert.deepEqual(seen, [1, 1, 1, 0], "the poured copper enters the alternate footprint's keep-out and leaves it after the last refill");
}
console.log("PASS online DRC re-checks poured copper under a moved keep-out and after a refill");
