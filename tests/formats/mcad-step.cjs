"use strict";
// STEP round trip (mcad-step.js, step-export.js): an enclosure tray with a boss over the connector
// is read as a reference body; enclosure clearance finds the colliding and the too-close
// components; a section and a face of the enclosure propose the board outline and a keep-out with
// its height; a board outline edited in MCAD and saved as STEP comes back as proposals; the STEP
// export is byte-stable for an unchanged design and names its products by designator, with the
// Waffle id in each placement.
const assert = require("node:assert/strict");
require("../../app/kernel/runtime/project-session.js");
require("../support/app-source-paths.cjs").need("WaffleMCADPanel", "WaffleDRC");
require("./mcad-board.js");
const S = WaffleSTEP, MC = WaffleMCAD, ST = WaffleMCADStep;
const L = (a, b) => ({a, b});
const rect = (x0, y0, x1, y1, ccw = true) => { const P = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], Q = ccw ? P : P.slice().reverse(); return Q.map((p, i) => L(p, Q[(i + 1) % 4])); };

// An enclosure tray (STEP export coordinates: Y up, board from z 0 to 1.6): walls round the board
// with 1 mm play, a floor 2 mm under the board, a lid at z 10 and a boss over J1 (45, -32) from z 5.
function enclosureStep() {
  const m = S.model({name: "Tray", documents: [{id: "e", kind: "pcb", name: "Tray", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []}], library: []}, "e", {components: false});
  m.name = "Tray";
  m.board.bodies = [
    {name: "Walls", prism: {loops: [rect(-3, -43, 63, 3), rect(-1, -41, 61, 1, false)], z0: -3, z1: 11}},
    {name: "Floor", prism: {loops: [rect(-1, -41, 61, 1)], z0: -3, z1: -2}},
    {name: "Lid", prism: {loops: [rect(-1, -41, 61, 1)], z0: 10, z1: 11}},
    {name: "Boss", prism: {loops: [S.circleLoop([45, -32], 1.5, true)], z0: 5, z1: 10}}];
  m.parts = []; m.layers = [];
  return S.step(m, {deterministic: true});
}
const text = enclosureStep();
const enc = ST.enclosure(text, {name: "tray.step"});
assert.ok(enc.triangles > 50 && enc.bbox[0] === -3 && enc.bbox[5] === 11, JSON.stringify(enc.bbox));

// Check the packaged worker in isolation so it cannot borrow the editor's variant module.
async function workerClearance() {
  require("../../app/drc-worker-source.js");
  const vm = require("node:vm"), scope = vm.createContext({TextEncoder, TextDecoder});
  scope.self = scope;
  vm.runInContext(WaffleDRCWorkerSource, scope);
  const project = mcadBoard(), doc = project.documents[0], defs = new Map(project.library.map(d => [d.id, d]));
  project.variants = [{id: "lean", name: "Lean", parts: {pJ1: {fitted: false}}}];
  for (const variant of [null, "lean"]) {
    project.activeVariant = variant;
    const {result} = await scope.WaffleDRCWorker.check(project, doc, defs, {operation: "report", preferences: {}, enclosure: enc}, {});
    const hits = result.violations.filter(v => v.enclosure === enc.name);
    assert.deepEqual(Array.from(hits, v => v.refs[0]), variant ? [] : ["J1"]);
  }
}

// Local board IDs repeat across projects. Neither scene meshes nor batch DRC may cross projects.
{
  const left = mcadBoard(), right = mcadBoard(), a = left.documents[0], b = right.documents[0];
  assert.equal(a.id, b.id);
  function findings(project) {
    const defs = new Map(project.library.map(d => [d.id, d]));
    const result = WaffleDRC.batch(project.documents[0], defs, WaffleRules.create(), {project});
    return result.violations.filter(v => v.enclosure === enc.name).map(v => v.refs[0]);
  }
  ST.attach(a, enc);
  assert.deepEqual(findings(left), ["J1"]);
  assert.deepEqual(findings(right), []);
  assert.deepEqual(ST.sceneParts(b), []);
  ST.attach(b, null);
  assert.equal(ST.current(a), enc);

  WaffleSignals.attach(left);
  MC.store(a).enclosure = {name: enc.name, digest: enc.digest};
  ST.attach(a, enc);
  WaffleSignals.attach(right);
  MC.store(b).enclosure = {...a.mcad.enclosure};
  assert.equal(ST.current(b), null);
  const restored = {...a};
  left.documents[0] = restored;
  WaffleSignals.attach(left);
  assert.equal(ST.current(restored), enc);
  restored.mcad = {enclosure: {digest: "changed"}};
  assert.equal(ST.current(restored), null);
  restored.mcad = null;
  assert.equal(ST.current(restored), null);
  restored.mcad = a.mcad;
  assert.ok(ST.sceneParts(restored).length);
  ST.attach(restored, null);
}

// ---- enclosure clearance -----------------------------------------------------------------------
{
  const p = mcadBoard(), d = p.documents[0];
  let r = ST.clearance(p, d, enc, {gap: 0.5});
  assert.deepEqual(r.findings.map(f => f.ref + ":" + f.kind), ["J1:collision"], JSON.stringify(r.findings));
  r = ST.clearance(p, d, enc, {gap: 1.5});
  // U1 hangs 0.9 mm from the 35 µm bottom foil. The floor is 2 mm below the laminate.
  const floorGap = 2 - .9 - .035;
  assert.deepEqual(r.findings.map(f => f.ref + ":" + f.kind), ["J1:collision", "U1:clearance"]);
  assert.ok(Math.abs(r.findings[1].distance - floorGap) < 0.01, String(r.findings[1].distance));
  // Moving J1 out from under the boss clears it; turning the enclosure by 180 degrees about its centre is the same tray.
  d.items.find(i => i.id === "pJ1").x = 20;
  assert.deepEqual(ST.clearance(p, d, enc, {gap: 0.5}).findings, []);
  const turned = ST.place(ST.enclosure(text), {rz: 180, offset: [60, -40, 0]});
  d.items.find(i => i.id === "pJ1").x = 15; d.items.find(i => i.id === "pJ1").y = 8;  // under the turned boss at (60-45, -40+32)
  assert.deepEqual(ST.clearance(p, d, turned, {gap: 0.5}).findings.map(f => f.ref), ["J1"]);
  // A component sunk inside a wall (no triangle touches it) is still a collision.
  d.items.find(i => i.id === "pR1").x = -2; d.items.find(i => i.id === "pR1").y = 20;
  assert.ok(ST.clearance(p, d, turned, {gap: 0.1}).findings.some(f => f.ref === "R1" && f.kind === "collision"));
}

// ---- outline and keep-outs from the enclosure -------------------------------------------------
{
  const p = mcadBoard(), d = p.documents[0];
  const lv = ST.levels(enc);
  assert.ok(lv.some(l => l.z === 5 && !l.up), "the boss bottom is a downward face at z 5");
  // Section 3 mm up: the inner wall, pulled in 1 mm, is the board's outline: the rounded corner goes.
  const des = ST.derive(p, d, enc, {mode: "section", z: 3, inset: 1});
  assert.deepEqual(des.board.outline.map(q => q.map(v => Math.round(v * 1000) / 1000)).sort(), [[0, 0], [0, 40], [60, 0], [60, 40]]);
  const {proposals} = MC.receive(p, d, des, {file: "tray.step (section)", source: "enclosure"});
  assert.deepEqual(proposals.map(x => x.kind), ["outline"]);
  MC.accept(p, d, proposals[0].id);
  assert.equal(d.boardShape.cutouts.length, 1, "the cutout is kept");
  assert.ok(MC.samePoly(d.outline, [[0, 0], [60, 0], [60, 40], [0, 40]], 1e-6));
  // The boss's underside: a keep-out over J1, 5 - 1.6 = 3.4 mm above the board.
  const face = ST.derive(p, d, enc, {mode: "face", z: 5, up: false});
  assert.equal(face.keepouts.length, 1);
  const k = face.keepouts[0];
  assert.ok(Math.abs(k.z0 - (5 - MC.snapshot(p, d).board.thickness)) < 1e-3 && k.z1 === null, "from the underside up: there is room below it");
  assert.ok(k.points.every(q => Math.abs(Math.hypot(q[0] - 45, q[1] - 32) - 1.5) < 0.05), "the keep-out is the boss footprint (Waffle coordinates)");
  const r2 = MC.receive(p, d, face, {source: "enclosure"});
  assert.deepEqual(r2.proposals.map(x => x.kind), ["keepout-add"]);
  MC.accept(p, d, r2.proposals[0].id);
  assert.equal(d.items.at(-1).mcadKind, "component");
}

// ---- a board outline edited in MCAD, read back from STEP --------------------------------------
{
  const p = mcadBoard(), d = p.documents[0];
  const own = S.export(p, d, {deterministic: true});
  // Unchanged: nothing to propose (holes matched by position and diameter, vias and pin holes included).
  const same = ST.boardFromStep(own);
  assert.equal(same.board.cutouts.length, 1);
  assert.deepEqual(MC.compare(p, d, same).map(x => x.label), []);
  // The ME widens the board to 70 mm, moves the 3.2 mm hole and adds a 2.5 mm hole.
  const q = mcadBoard(), e = q.documents[0];
  WaffleBoardShape.apply(e, {contour: [WaffleBoardShape.line([0, 0], [70, 0]), WaffleBoardShape.line([70, 0], [70, 40]), WaffleBoardShape.line([70, 40], [0, 40]), WaffleBoardShape.line([0, 40], [0, 0])],
    cutouts: d.boardShape.cutouts}, "mcad");
  e.items.find(i => i.id === "h1").x = 6;
  e.items.push({id: "h7", kind: "pad", number: "", x: 66, y: 20, w: 2.5, h: 2.5, drill: 2.5, shape: "round", layer: "Multi", net: "", plated: false});
  const des = ST.boardFromStep(S.export(q, e, {deterministic: true}));
  const {proposals} = MC.receive(p, d, des, {file: "edited.step", source: "step"});
  const kinds = proposals.map(x => x.kind).sort();
  assert.deepEqual(kinds, ["hole-add", "hole-add", "hole-remove", "outline"], JSON.stringify(proposals.map(x => x.label)));
  for (const x of proposals) MC.accept(p, d, x.id);
  assert.deepEqual(MC.compare(p, d, des).map(x => x.label), [], "the board matches the STEP");
}

// ---- Waffle's own STEP read back: nothing to propose ------------------------------------------------
// A half-round board edge, a slot and a round cutout: the section follows the curved walls (a
// triangulation of the unwrapped wall joined points 50 degrees apart and cut 0.3 mm inside the arc),
// and the round cutout, read as a hole, is that cutout. A hole within a micrometre of its STEP
// section (single-precision triangles) is unchanged.
{
  const B = WaffleBoardShape, p = mcadBoard(), d = p.documents[0];
  B.apply(d, {contour: [B.line([0, 0], [35.3, 0]), B.line([35.3, 0], [35.3, 5]), B.arc([38.3, 5], 3, 180, 0, true), B.line([41.3, 5], [41.3, 0]), B.line([41.3, 0], [60, 0]),
    B.line([60, 0], [60, 40]), B.line([60, 40], [0, 40]), B.line([0, 40], [0, 0])], cutouts: [[B.arc([50, 20], 1.5, 0, 360, true)]]}, "test");
  d.items.push({id: "slot", kind: "pad", number: "", x: 30, y: 30, w: 3, h: 1.4, drill: 1, slotLength: 2.6, shape: "oval", layer: "Multi", net: "", plated: false});
  const des = ST.boardFromStep(S.export(p, d, {deterministic: true}));
  const arc = des.board.outline.filter(q => q[1] > 5.01 && q[1] < 39);
  assert.ok(arc.length > 8 && arc.every(q => Math.abs(Math.hypot(q[0] - 38.3, q[1] - 5) - 3) < 0.03), "the section follows the half-round edge: " + JSON.stringify(arc));
  assert.deepEqual(MC.compare(p, d, des).map(x => x.label), []);
  const h1 = des.holes.find(h => Math.abs(h.x - 4) < 0.1 && Math.abs(h.y - 36) < 0.1);
  h1.x += 0.0004; h1.d += 0.0004;
  assert.deepEqual(MC.compare(p, d, des).map(x => x.label), [], "a hole within the section's precision");
  h1.x += 0.002;
  assert.deepEqual(MC.compare(p, d, des).map(x => x.label), ["Hole Ø3.2 → Ø3.2 mm, moved"], "a hole moved by more than the precision");
}
// A notch drawn as a cutout on the board edge and two cutouts that overlap: the body is the outline less
// them (its top and bottom faces are written and read), with a note, and reads back as the same board.
{
  const B = WaffleBoardShape, p = mcadBoard(), d = p.documents[0], R = (x0, y0, x1, y1) => [B.line([x0, y0], [x1, y0]), B.line([x1, y0], [x1, y1]), B.line([x1, y1], [x0, y1]), B.line([x0, y1], [x0, y0])];
  B.apply(d, {contour: R(0, 0, 60, 40), cutouts: [R(10, 36, 14, 40), R(40, 10, 46, 14), R(44, 12, 48, 16)]}, "test");
  const m = S.model(p, d.id, {components: false}), text = S.step(m, {deterministic: true});
  assert.equal(WaffleSTEPImport.tessellate(text).stats.skipped, 0, "every board face has a boundary");
  assert.ok(m.notes.includes("2 cutouts meet the board edge or another cutout and were merged with it."), m.notes.join(" | "));
  const des = ST.boardFromStep(text);
  assert.equal(des.board.cutouts.length, 1, "the overlapping cutouts are one");
  assert.ok(des.board.outline.some(q => Math.abs(q[0] - 12) < 2.1 && Math.abs(q[1] - 36) < 1e-3), "the notch is in the outline");
  assert.deepEqual(MC.compare(p, d, des).map(x => x.label), [], "the notched outline is the board with its edge cutout");
}
// A hole wider than the 6.5 mm a section reads as a hole comes back as a round cutout: it is that hole.
{
  const p = mcadBoard(), d = p.documents[0];
  d.items.push({id: "h8", kind: "pad", number: "", x: 52, y: 22, w: 8, h: 8, drill: 8, shape: "round", layer: "Multi", net: "", plated: false});
  const des = ST.boardFromStep(S.export(p, d, {deterministic: true, components: false}));
  assert.equal(des.board.cutouts.length, 2, "the board's cutout and the Ø8 hole");
  assert.deepEqual(MC.compare(p, d, des).map(x => x.label), [], "a round cutout on a hole is that hole");
}
// A via inside a mounting hole and a duplicate via: STEP keeps the mounting hole and one via, and neither
// the inner via nor the duplicate is reported removed.
{
  const p = mcadBoard(), d = p.documents[0], via = (id, x, y) => ({id, kind: "via", x, y, diameter: 0.6, drill: 0.3, net: "GND"});
  d.items.push(via("inner", 52, 22), {id: "m25", kind: "pad", number: "", x: 52, y: 22, w: 2.5, h: 2.5, drill: 2.5, shape: "round", layer: "Multi", net: "", plated: false}, via("twinA", 50, 5), via("twinB", 50, 5));
  const des = ST.boardFromStep(S.export(p, d, {deterministic: true, components: false}));
  assert.ok(des.holes.some(h => h.x === 52 && h.y === 22 && h.d === 2.5), "the mounting hole is written, not the via inside it");
  assert.deepEqual(MC.compare(p, d, des).map(x => x.label), []);
}
// Holes the STEP file shows otherwise than the board: holes and slots that cross each other, a cutout or the edge are one
// opening. None of it is a change; a change made in MCAD is.
{
  const hole = (id, x, y, d) => ({id, kind: "pad", number: "", x, y, w: d, h: d, drill: d, shape: "round", layer: "Multi", net: "", plated: false});
  const slot = (id, x, y, angle) => ({...hole(id, x, y, 1), w: 8, shape: "oval", slotLength: 8, angle});
  const board = items => { const p = mcadBoard(); p.documents[0].items.push(...items); return p; };
  const labels = (was, now) => { const p = board(was), q = board(now); return MC.compare(p, p.documents[0], ST.boardFromStep(S.export(q, q.documents[0], {deterministic: true, components: false}))).map(x => x.label).sort(); };
  const edge = hole("edge", 60, 20, 0.6), a = hole("a", 30, 6, 1), b = hole("b", 30.5, 6, 1), x = slot("x", 12, 20, 0), y = slot("y", 12, 20, 90), key = hole("key", 16, 20, 2), open = slot("open", 25, 40, 90);
  for (const set of [[edge], [a, b], [x, y], [x, key], [open], [edge, a, b, x, y, key, open]]) assert.deepEqual(labels(set, set), [], set.map(i => i.id).join(" "));
  assert.deepEqual(labels([edge, a], [edge]), ["Remove hole Ø1 mm at 30, 6"]);
  assert.deepEqual(labels([edge], [hole("edge", 57, 20, 0.6)]), ["New non-plated hole Ø0.6 mm at 57, 20", "Remove hole Ø0.6 mm at 60, 20"]);
  assert.deepEqual(labels([edge], []), ["Remove hole Ø0.6 mm at 60, 20"]);
  assert.deepEqual(labels([a, b], []), ["Remove hole Ø1 mm at 30, 6", "Remove hole Ø1 mm at 30.5, 6"]);
  assert.deepEqual(labels([x, y], [x]), ["Remove slot 1x8 mm at 12, 20"]);
  assert.deepEqual(labels([x, key], [x]), ["Remove hole Ø2 mm at 16, 20"]);
  assert.deepEqual(labels([open], []), ["Remove slot 1x8 mm at 25, 40"]);
  assert.equal(labels([x, y], [x, slot("y", 13, 20, 90)]).length, 3, "a crossing slot moved: the opening is new and both slots go");
  // A slot outside the board or inside a cutout shows nowhere; a hole a hair wider than the slot over it is part of the slot.
  const outside = slot("outside", 25, 42, 0), wide = hole("wide", 12, 20, 1.01);
  for (const set of [[outside], [x, wide]]) assert.deepEqual(labels(set, set), [], set.map(i => i.id).join(" "));
  // The STEP model of the board is not built for the comparison.
  const model = S.model; let built = 0;
  globalThis.WaffleSTEP = {...S, model: (...o) => { built++; return model(...o); }};
  try {
    const p = board([a, b, edge]), des = ST.boardFromStep(S.export(p, p.documents[0], {deterministic: true, components: false}));
    built = 0;
    assert.deepEqual(MC.compare(p, p.documents[0], des), []);
  } finally { globalThis.WaffleSTEP = S; }
  assert.equal(built, 0, "no model to compare a board with its file");
  // Another tool cuts a hole on the edge into the outline, so one that is not there was removed.
  const notched = (holes, cut) => {
    const p = board(holes), q = board([]), B = WaffleBoardShape, d = q.documents[0];
    const now = B.current(d);
    B.apply(d, {...now, cutouts: [...now.cutouts, ...cut.map(h => [B.arc([h.x, h.y], h.drill / 2, 0, 360, true)])]}, "test");
    const text = S.export(q, d, {deterministic: true, components: false}), other = text.replace("Waffle STEP export", "Other").replace(/ PCB'/g, " board'");
    assert.equal(ST.boardFromStep(text).ours, true); assert.equal(ST.boardFromStep(text.replace("Waffle STEP export", "Other")).ours, true, "saved again by another tool");
    assert.equal(ST.boardFromStep(other).ours, false);
    assert.equal(ST.boardFromStep(text.replace("Waffle STEP export", "Other").replace("'PCB','PCB'", "'1','Widget PCB'")).ours, false, "another tool's assembly X with a part X PCB");
    return MC.compare(p, p.documents[0], ST.boardFromStep(other)).map(x => x.label).sort();
  };
  const second = hole("second", 60, 10, 0.6);
  assert.deepEqual(notched([edge, second], [edge, second]), []);
  assert.deepEqual(notched([edge, second], [edge]), ["Remove hole Ø0.6 mm at 60, 10"]);
  assert.deepEqual(notched([edge, second], []), ["Remove hole Ø0.6 mm at 60, 10", "Remove hole Ø0.6 mm at 60, 20"]);
}
// Blind and buried holes and back-drills are open at some depths only: the board's own file proposes nothing for them, one
// removed in MCAD goes, and an opening that goes part of the way and is no hole of the board is named, not made a hole.
{
  const cu = ["Top", "Inner 1", "Inner 2", "Bottom"], pad = (id, x, y, d, more) => ({id, kind: "pad", number: "", x, y, w: d, h: d, drill: d, shape: "round", layer: "Multi", net: "", plated: false, ...more});
  const via = (id, x, y, from, to, more) => ({id, kind: "via", x, y, diameter: 0.6, drill: 0.3, net: "GND", ...(from != null && {fromLayer: cu[from], toLayer: cu[to]}), ...more});
  const board = items => { const p = mcadBoard(), d = p.documents[0]; d.stackup = WaffleStackup.build(Array(4).fill("Signal")); d.items.push(...items); return p; };
  const read = p => ST.boardFromStep(S.export(p, p.documents[0], {deterministic: true, components: false}));
  const changes = (was, now = was) => { const p = board(was); return MC.compare(p, p.documents[0], read(board(now))); }, labels = (...o) => changes(...o).map(x => x.label).sort();
  const blind = via("blind", 30, 6, 0, 1), buried = via("buried", 30, 6, 1, 2), other = via("other", 34, 6, 2, 3), slot = pad("slot", 30, 6, 1, {w: 6, shape: "oval", slotLength: 6});
  const sets = {
    blind: [blind], "two sides": [blind, other], buried: [buried], "three spans": [blind, via("mid", 38, 6, 1, 2), other], "on one another": [blind, buried], "a full stack": [blind, buried, via("last", 30, 6, 2, 3)],
    "overlap, one depth": [blind, via("next", 30.2, 6, 0, 1)], "overlap, two depths": [blind, via("next", 30.2, 6, 1, 2)], "over a through hole": [blind, via("next", 30.2, 6)], "over a slot": [via("side", 30, 6.4, 0, 1), slot],
    "over the edge": [via("side", 30, 0.1, 0, 1)], "back-drilled": [via("bore", 30, 6, null, null, {backdrill: {from: "bottom", toLayer: cu[1], stubMax: 0.2, diameter: 0.5}})],
  };
  for (const [name, set] of Object.entries(sets)) assert.deepEqual(labels(set), [], name);
  assert.ok(read(board([blind])).holes.some(h => h.partial && h.x === 30 && h.y === 6), "a blind hole is marked so");
  assert.deepEqual(labels([blind, other], [other]), ["Remove hole Ø0.3 mm at 30, 6"]);
  assert.deepEqual(labels(sets["overlap, one depth"], [blind]), ["Remove hole Ø0.3 mm at 30.2, 6"]);
  const added = changes([], [blind]);
  assert.deepEqual(added.map(x => [x.kind, x.label]), [["info", "MCAD has an opening that goes only part of the way through the board, at 30, 6 (not applied)."]]);
  assert.deepEqual(labels([], [blind, other]), ["MCAD has 2 openings that go only part of the way through the board, the first at 30, 6 (not applied)."]);
  // A hole that touches the edge, a cutout or another hole, or lies within a few micrometres of it, is written that much clear of it.
  for (const gap of [-0.0015, 0, 0.0005]) {
    const y = 0.45 + gap, near = [pad("pad", 30, y, 0.9), via("via", 40, 0.15 + gap), via("low", 45, 0.15 + gap, 0, 1), pad("next", 30.9 + gap, y, 0.9)];
    assert.deepEqual(labels(near), [], `${gap} mm from the edge`);
  }
  assert.deepEqual(labels([pad("pad", 30, 6, 0.9)], [pad("pad", 30, 6, 0.896)]), ["Hole Ø0.9 → Ø0.896 mm"], "away from every edge it is a change");
}
// A board with holes of several depths is a stack of slabs: the holes of each are read.
{
  const m = S.model(mcadBoard(), "pcb1", {components: false}), slab = (z0, z1, ...holes) => ({name: "PCB", prism: {loops: [rect(0, -40, 60, 0), ...holes.map(([x, y]) => S.circleLoop([x, -y], 0.5, false))], z0, z1}});
  m.board.bodies = [slab(0, 0.4, [10, 10], [40, 10]), slab(0.4, 1.2, [10, 10]), slab(1.2, 1.6, [10, 10], [20, 30], [30, 30])]; m.parts = []; m.layers = [];
  const des = ST.boardFromStep(S.step(m, {deterministic: true}));
  assert.deepEqual(des.holes.map(h => [h.x, h.y]).sort(), [[10, 10], [20, 30], [30, 30], [40, 10]]);
  assert.equal(des.board.thickness, 1.6);
}
// A display module wider than the board, resting on it beside a smaller part: the board is the slab
// with holes, not the largest upward face.
{
  const m = S.model(mcadBoard(), "pcb1", {components: false});
  m.board.bodies = [
    {name: "Board", prism: {loops: [rect(0, -40, 60, 0), S.circleLoop([20, -20], 1, false)], z0: 0, z1: 1.6}},
    {name: "Display", prism: {loops: [rect(-5, -45, 65, 5)], z0: 4, z1: 6}},
    {name: "Spacer", prism: {loops: [rect(10, -30, 20, -10)], z0: 1.6, z1: 4}},
    {name: "Part", prism: {loops: [rect(40, -30, 50, -20)], z0: 4, z1: 5}}];
  m.parts = []; m.layers = [];
  const des = ST.boardFromStep(S.step(m, {deterministic: true}));
  assert.equal(des.board.thickness, 1.6);
  assert.deepEqual(des.board.outline.map(q => q.map(v => Math.round(v * 1000) / 1000)).sort(), [[0, 0], [0, 40], [60, 0], [60, 40]]);
  assert.deepEqual(des.holes.map(h => [h.x, h.y, h.d]), [[20, 20, 2]]);
}
// Other solids in the board's section are not its holes: a pin through a hole (material inside it), a square
// post through the board, and a can sunk 0.9 mm into the board over two holes (its walls inside the slab).
{
  const m = S.model(mcadBoard(), "pcb1", {components: false});
  m.board.bodies = [
    {name: "Board", prism: {loops: [rect(0, -40, 60, 0), S.circleLoop([20, -20], 1, false), S.circleLoop([40, -18], 0.4, false), S.circleLoop([40, -22], 0.4, false)], z0: 0, z1: 1.6}},
    {name: "Pin", prism: {loops: [S.circleLoop([20, -20], 0.5, true)], z0: -3, z1: 4}},
    {name: "Post", prism: {loops: [rect(9.7, -10.3, 10.3, -9.7)], z0: -3, z1: 4}},
    {name: "Can", prism: {loops: [S.circleLoop([40, -20], 3, true), S.circleLoop([40, -20], 2.7, false)], z0: 0.7, z1: 6}},
    {name: "Base", prism: {loops: [S.circleLoop([40, -20], 2.7, true), S.circleLoop([40, -20], 2.4, false)], z0: 0.7, z1: 1.1}}];
  m.parts = []; m.layers = [];
  const des = ST.boardFromStep(S.step(m, {deterministic: true}));
  assert.deepEqual(des.board.cutouts, [], "no cutouts from other solids");
  assert.deepEqual(des.holes.map(h => [h.x, h.y, h.d]).sort(), [[20, 20, 2], [40, 18, 0.8], [40, 22, 0.8]], "the board's three holes only");
}
// A section closes over a joint where the faces either side meet 3 um apart (a wall projected onto its own
// cylinder moves an off-surface vertex by that much): within the board shape's 10 um chaining tolerance.
{
  const C = [[0, 0], [10, 0], [10, 10], [0, 10]], tris = [];
  for (let i = 0; i < 4; i++) {
    const a = C[i].slice(), b = C[(i + 1) % 4].slice();
    if (i === 2) { a[1] += 3e-3; b[1] += 3e-3; }
    tris.push(a[0], a[1], 0, b[0], b[1], 0, b[0], b[1], 1, a[0], a[1], 0, b[0], b[1], 1, a[0], a[1], 1);
  }
  const loops = ST.section({tris: Float64Array.from(tris)}, 0.5);
  assert.equal(loops.length, 1, "one closed loop");
  assert.deepEqual([0, 1].map(k => Math.max(...loops[0].map(q => q[k]))), [10, 10.003]);
}
// ---- STEP export: byte-stable, stable names ------------------------------------------------------
{
  const a = S.export(mcadBoard(), "pcb1"), b = S.export(mcadBoard(), "pcb1");
  assert.equal(a, b, "the default export is byte-stable for an unchanged design (no wall-clock time)");
  assert.match(a, /FILE_NAME\('Board\.step','2000-01-01T00:00:00'/);
  // OpenCASCADE readers name an occurrence by its description, else by its name: the description is empty, and the ID is a
  // property. The board has that of its document.
  for (const [ref, id] of [["R1", "pR1"], ["J1", "pJ1"], ["PCB", "pcb1"]]) {
    const [, nauo] = new RegExp("#(\\d+)=NEXT_ASSEMBLY_USAGE_OCCURRENCE\\('" + ref + "','" + ref + "','',").exec(a), [, rep] = new RegExp("=PROPERTY_DEFINITION\\('Waffle ID','',#" + nauo + "\\);\\n#\\d+=DESCRIPTIVE_REPRESENTATION_ITEM\\('Waffle ID','(.*)'\\)").exec(a);
    assert.equal(rep, id);
  }
  // The file says what its coordinates mean, in lines a STEP header can hold.
  const [, said] = /FILE_DESCRIPTION\(\((.*)\),'2;1'\);/.exec(a), lines = said.match(/'(?:[^']|'')*'/g);
  assert.ok(lines.length === 3 && lines.every(l => l.length <= 258), said);
  const box = [Infinity, -Infinity], step = +/lowest dielectric \(([\d.]+) mm above the outside/.exec(said)[1];
  for (const b of S.model(mcadBoard(), "pcb1").board.bodies) { box[0] = Math.min(box[0], b.prism.z0); box[1] = Math.max(box[1], b.prism.z1); }
  assert.equal(box[0], 0, "Z = 0 is the bottom of the substrate, as the text says");
  const other = mcadBoard();
  assert.match(MC.snapshot(other, other.documents[0]).frame, new RegExp("lowest dielectric \\(" + step + " mm above it\\)"), "IDX says the same step from its side");
  // Renumbering stays local: a moved part changes its own placement only, the rest keeps its text.
  const p = mcadBoard(); p.documents[0].items.find(i => i.id === "pR1").x = 11;
  const c = S.export(p, "pcb1"), la = a.split("\n"), lc = c.split("\n");
  assert.equal(la.length, lc.length);
  const diff = la.filter((l, i) => l !== lc[i]);
  assert.ok(diff.length > 0 && diff.length <= 2, "only R1's placement point changes (" + diff.length + " lines)");
  assert.equal(S.export(mcadBoard(), "pcb1", {timestamp: "2026-11-19T12:00:00"}).includes("2026-11-19T12:00:00"), true);
}
// ---- hole matching without identifiers (STEP compares every via and pin hole) is linear -------------
{
  const p = mcadBoard(), d = p.documents[0], N = 2000;
  for (let i = 0; i < N; i++) d.items.push({id: "v" + i, kind: "via", x: 1 + (i % 50) * 1.1, y: 1 + Math.floor(i / 50) * 0.9, diameter: 0.6, drill: 0.3, net: "GND"});
  // Two vias on one spot each take one MCAD hole; a slot and a round hole on one spot keep their kind;
  // a slot whose width changed still matches its slot.
  const pad = (id, x, d, slot) => ({id, kind: "pad", number: "", x, y: 60, w: d + 0.4 + (slot ? 1.6 : 0), h: d + 0.4, drill: d, ...(slot && {slotLength: d + 1.6}), shape: slot ? "oval" : "round", layer: "Multi", net: "", plated: false});
  d.items.push({id: "twinA", kind: "via", x: 60, y: 60, diameter: 0.6, drill: 0.3, net: "GND"}, {id: "twinB", kind: "via", x: 60, y: 60, diameter: 0.6, drill: 0.3, net: "GND"},
    pad("round", 70, 0.8), pad("slot", 70, 0.8, true), pad("wider", 80, 0.8, true));
  const snap = MC.snapshot(p, d, {vias: true, pinHoles: true});
  const holes = snap.holes.filter(h => h.key !== "v7").map(h => ({ident: null, x: h.x + (h.key === "v5" ? 0.025 : 0), y: h.y, d: h.d + (h.key === "v9" ? 0.005 : 0), plated: h.plated, slot: h.slot || null})).reverse();
  holes.push({ident: null, x: 30.5, y: 30.5, d: 0.4, plated: true, slot: null});
  holes.find(h => h.x === 80).d = 1;
  const hypot = Math.hypot;
  let calls = 0;
  Math.hypot = (...a) => { calls++; return hypot(...a); };
  const out = MC.compare(p, d, {source: "step", kind: "baseline", full: true, scope: {holes: true, keepouts: false}, parts: [], holes, keepouts: [], removed: [], responses: [], notes: []},
    {vias: true, pinHoles: true, tolerance: .03, ignorePlating: true});
  Math.hypot = hypot;
  assert.deepEqual(out.map(x => x.kind + ":" + x.key), ["hole-change:wider", "hole-change:v9", "hole-change:v5", "hole-add:null", "hole-remove:v7"]);
  assert.ok(calls <= 3 * snap.holes.length, "distance checks grow with the hole count, not its square: " + calls + " for " + snap.holes.length + " holes");
}
// A hole at exactly the position tolerance still matches when h - r rounds past it (via at x -0.0211,
// MCAD hole at 0.028900000000000006, tolerance 0.05), and a hole inside the tolerance square but
// outside its circle does not.
{
  const holesOf = (vias, holes, tolerance) => {
    const p = mcadBoard(), d = p.documents[0];
    d.items = d.items.filter(i => !["part", "pad", "via"].includes(i.kind));
    vias.forEach(([x, y], i) => d.items.push({id: "h" + i, kind: "via", x, y, diameter: 0.6, drill: 0.3, net: "GND"}));
    const design = {source: "step", kind: "baseline", full: true, scope: {holes: true, keepouts: false}, parts: [], keepouts: [], removed: [], responses: [], notes: [],
      holes: holes.map(([x, y]) => ({ident: null, x, y, d: 0.3, plated: true, slot: null}))};
    return MC.compare(p, d, design, {vias: true, tolerance}).filter(x => x.kind.startsWith("hole")).map(x => x.kind + ":" + x.key + (/moved/.test(x.label) ? ":moved" : ""));
  };
  assert.deepEqual(holesOf([[-0.0211, 5]], [[0.028900000000000006, 5]], .05), ["hole-change:h0:moved"], "a hole at the tolerance edge");
  const t = .03, q = 10 + t * 0.9;
  assert.deepEqual(holesOf([[10, 10]], [[q, q]], t).sort(), ["hole-add:null", "hole-remove:h0"], "a diagonal hole between the tolerance and its square");
  // Of two holes in reach, the first in board order matches, not the nearer one, as the linear scan did.
  assert.deepEqual(holesOf([[10.02, 5], [10.01, 5]], [[10, 5]], t), ["hole-change:h0:moved", "hole-remove:h1"], "the first hole in reach");
}
// Clearance markers and viewer colors belong to the checked document and placement.
{
  const panel = WaffleMCADPanel, left = mcadBoard(), right = mcadBoard();
  const a = left.documents[0], b = right.documents[0];
  let active = left, render, revision = 0, authored = 0;
  panel.attach({project: () => active, doc: () => active.documents[0], revision: () => revision, authoredRevision: () => authored,
    addRenderer: fn => { render = fn; }});
  MC.store(a).enclosure = {name: enc.name, digest: enc.digest};
  ST.attach(a, enc);
  panel.runClearance();
  assert.ok(panel.clearance(a).flagged.has("pJ1"));
  assert.ok(render(a)?.overlay);
  active = right;
  assert.equal(panel.clearance(), null);
  assert.equal(render(b), null);
  assert.equal(panel.runClearance(), null);
  active = left;
  assert.ok(panel.clearance()?.flagged.has("pJ1"));
  a.mcad.enclosure.gap = 0.5;
  assert.equal(panel.clearance(), null);
  panel.runClearance();
  a.mcad.enclosure.offset = [20, 0, 0];
  assert.equal(render(a), null);
  a.mcad.enclosure.offset = [0, 0, 0];
  panel.runClearance();
  revision++;
  assert.ok(panel.clearance()?.flagged.has("pJ1"), "background repours preserve enclosure results");
  authored++;
  assert.equal(panel.clearance(), null);
  panel.runClearance();
  ST.attach(a, null);
  assert.equal(panel.clearance(), null);
}

// A rejected edit must leave the previous live mesh and import provenance alone.
async function rejectedImport() {
  const p = mcadBoard(), d = p.documents[0], messages = [];
  ST.attach(d, enc);
  WaffleMCADPanel.attach({project: () => p, doc: () => d, edit: () => false,
    lastInfo: () => "Board locked", info: message => messages.push(message)});
  const files = [{name: "replacement.step", bytes: new TextEncoder().encode(text)}];
  const provenance = {files, mechanical: {mesh: enc}};
  await WaffleMCADPanel.adoptTranslation({provenance}, files);
  assert.deepEqual(messages, ["Board locked"]);
  assert.equal(ST.current(d), enc);
  assert.equal(provenance.enclosure, undefined);
}
require("../support/async-suite.cjs")(() => Promise.all([workerClearance(), rejectedImport()]));
