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
const said = notes => notes.map(n => Waffle.units.sentence(n)).join(" ");
const L = (a, b) => ({a, b});
const rect = (x0, y0, x1, y1, ccw = true) => { const P = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], Q = ccw ? P : P.slice().reverse(); return Q.map((p, i) => L(p, Q[(i + 1) % 4])); };

// An enclosure tray (STEP export coordinates: Y up, board from z 0 to 1.6): walls round the board
// with 1 mm play, a floor 2 mm under the board, a lid at z 10 and a boss over J1 (45, -32) from z 5.
function enclosureStep(bodies) {
  const m = S.model({name: "Tray", documents: [{id: "e", kind: "pcb", name: "Tray", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []}], library: []}, "e", {components: false});
  m.name = "Tray";
  m.board.bodies = bodies || [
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
  const vm = require("node:vm"), scope = vm.createContext({TextEncoder, TextDecoder, performance, setTimeout});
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
  // The boss's underside at z 5 leaves 5 - 1.545 = 3.455 mm over J1, which stands on the copper: what is taller is kept out.
  const face = ST.derive(p, d, enc, {mode: "face", z: 5, up: false});
  assert.equal(face.keepouts.length, 1);
  const k = face.keepouts[0];
  assert.deepEqual([k.z0, k.z1], [3.455, null]);
  {
    const tall = structuredClone(p), t = tall.documents[0], at = ST.enclosure(text, {offset: [0, 0, 0.01]});
    assert.equal(S.seating(t, new Map(tall.library.map(x => [x.id, x])), WaffleGeometryMaterial.datum(t, new Map(tall.library.map(x => [x.id, x]))))("Top", t.items.find(i => i.id === "pJ1"), tall.library.find(x => x.id === t.items.find(i => i.id === "pJ1").def).footprint) + k.z0, 5, "the limit counts from where the part stands");
    assert.equal(ST.derive(tall, t, at, {mode: "face", z: 5.01, up: false}).keepouts[0].z0, 3.465);
  }
  assert.ok(k.points.every(q => Math.abs(Math.hypot(q[0] - 45, q[1] - 32) - 1.5) < 0.05), "the keep-out is the boss footprint (Waffle coordinates)");
  const r2 = MC.receive(p, d, face, {source: "enclosure"});
  assert.deepEqual(r2.proposals.map(x => x.kind), ["keepout-add"]);
  MC.accept(p, d, r2.proposals[0].id);
  assert.equal(d.items.at(-1).mcadKind, "component");
  assert.deepEqual(MC.snapshot(p, d).keepouts.filter(o => o.key === d.items.at(-1).id).map(o => [o.z0, o.z1]), [[3.455, null]], "and keeps its height on the board");
}

// ---- which wall is the outline, and what a face limits
{
  const p = mcadBoard(), d = p.documents[0], box = P => [Math.min(...P.map(q => q[0])), Math.min(...P.map(q => q[1])), Math.max(...P.map(q => q[0])), Math.max(...P.map(q => q[1]))];
  const body = (z0, z1, ...loops) => ({name: "B", prism: {loops: loops.map((l, i) => rect(...l, !i)), z0, z1}}), out = [-3, -43, 63, 3], tray = body(-3, 9, out, [-1, -41, 61, 1]);
  const derive = (bodies, o) => { const des = ST.derive(p, d, ST.enclosure(enclosureStep(bodies)), o); return {outline: des.board && box(des.board.outline), areas: des.keepouts.map(k => [k.kind, ...box(k.points), k.z0, k.z1]), notes: said(des.notes)}; };
  const section = (...bodies) => derive(bodies, {mode: "section", inset: 0.5}), around = [-0.5, -0.5, 60.5, 40.5], post = [28, -22, 32, -18];
  assert.deepEqual(section(tray), {outline: around, areas: [], notes: ""});
  // The nearest wall that holds the board is the outline, though a hair of the board lies in it and none in a wall further out.
  assert.deepEqual(section(tray, body(-3, 9, [-0.6, -40.6, 60.6, 0.6], [-0.1, -40.1, 60.1, -0.001])).outline, [0.4, 0.501, 59.6, 39.6]);
  // What stands at the middle of the board, solid or hollow, is not the wall round it.
  assert.deepEqual(section(tray, body(-3, 8, post)), {outline: around, areas: [["component", 28, 18, 32, 22, 0, null]], notes: ""});
  assert.deepEqual(section(tray, body(-3, 8, post, [29, -21, 31, -19])), {outline: around, areas: [["component", 28, 18, 32, 22, 0, null]], notes: ""});
  // A wall made of parts that touch is one wall; one that is open gives no outline, and says so.
  const bars = [[-3, -43, -1, 3], [61, -43, 63, 3], [-1, -43, 61, -41], [-1, 1, 61, 3]].map(b => body(-3, 9, b));
  assert.deepEqual(section(...bars), {outline: around, areas: [], notes: ""});
  const gap = section(...bars.slice(1), body(-3, 8, post));
  assert.equal(gap.outline, null); assert.deepEqual(gap.areas, [["component", 28, 18, 32, 22, 0, null]]); assert.match(gap.notes, /No closed wall runs round the board at z = 2\.045 mm/);
  assert.match(section(body(-3, 9, out)).notes, /solid over the whole board/);
  // One with a small opening beside the board is not solid over all of it.
  const half = section(body(-3, 9, out, [-1, -18, 61, 1]));
  assert.deepEqual([half.outline, half.areas], [null, []]); assert.match(half.notes, /covers 55 % of the board/); assert.doesNotMatch(half.notes, /solid over/);
  // A wall that divides the tray stands on the board: the outline goes round both rooms. Where the two are one body the
  // larger room is all there is, and what it leaves outside is told.
  assert.deepEqual(section(tray, body(-3, 9, [38, -41, 40, 1])), {outline: around, areas: [["component", 38, -1, 40, 41, 0, null]], notes: ""});
  const rooms = section(body(-3, 9, out, [-1, -41, 38, 1], [40, -41, 61, 1]));
  assert.deepEqual([rooms.outline, rooms.areas], [[-0.5, -0.5, 37.5, 40.5], []]); assert.match(rooms.notes, /does not hold the whole board: 37 % of it lies outside/);
  // A cut at the height of a face lies above it at every height, whatever single precision makes of that height.
  for (const h of [4.3, 4.5, 6.8, 7.8, 7.9]) assert.deepEqual(derive([tray, body(-3, h, post)], {mode: "section", z: h}).areas, [], "z " + h);
  // A lid limits the parts under it, a window in it does not, and a boss on it reaches lower.
  const lid = (...more) => derive([body(8, 10, out, ...more.filter(Array.isArray)), ...more.filter(m => !Array.isArray(m))], {mode: "face", z: 8, up: false}), room = 6.455;
  assert.deepEqual(lid(), {outline: null, areas: [["keepin", -3, -3, 63, 43, 0, room]], notes: ""});
  const window = lid([10, -20, 20, -10]);
  assert.deepEqual(window, {outline: null, areas: [["component", -3, -3, 15, 43, room, null], ["component", 15, -3, 63, 43, room, null]], notes: ""});
  const boss = lid(body(5, 8, [10, -15, 20, -11]));
  assert.deepEqual(boss.areas, [["keepin", -3, -3, 63, 43, 0, room]]); assert.match(boss.notes, /reaches lower \(10 × 4 mm\)/);
  const at = (des, x, y) => des.keepouts.some(k => WaffleGeometry.inRingAt(x, y, k.points)), open = ST.derive(p, d, ST.enclosure(enclosureStep([body(8, 10, out, [10, -20, 20, -10])])), {mode: "face", z: 8, up: false});
  assert.deepEqual([[14, 15], [16, 15], [9, 15], [21, 15], [15.5, 9]].map(q => at(open, ...q)), [false, false, true, true, true], "the window is free, all round it is limited");
  // The upper face of a post takes the room under it; that of a lid or a bridge does not, and says where the limit is.
  const top = (z, ...bodies) => derive(bodies, {mode: "face", z, up: true});
  assert.deepEqual(top(5, tray, body(-3, 5, post)), {outline: null, areas: [["component", 28, 18, 32, 22, 0, 3.455]], notes: ""});
  assert.deepEqual(top(5, tray, body(1.6, 5, post)).areas, [["component", 28, 18, 32, 22, 0, 3.455]], "one that rests on the board");
  for (const [z, ...bodies] of [[10, body(8, 10, out)], [6, tray, body(5, 6, [10, -41, 20, 1])]]) { const des = top(z, ...bodies); assert.deepEqual(des.areas, []); assert.match(des.notes, /there is room above the board .* underside/); }
  assert.deepEqual(top(6, body(5, 6, [10, -41, 20, 1]), body(-3, 5, [10, -41, 12, 1])).areas, [["component", 10, -1, 12, 41, 0, 4.455]], "only the leg of a bridge takes room");
  assert.match(derive([tray, body(-5, -3, out)], {mode: "face", z: -3, up: true}).notes, /below the top of the board: no height limit/);
  assert.match(derive([tray, body(3, 5, [70, -10, 75, -5])], {mode: "face", z: 3, up: false}).notes, /does not lie over the board/);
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

// ---- a STEP board of another tool or of other export options
{
  const via = (id, x, y, drill) => ({id, kind: "via", x, y, diameter: drill + 0.3, drill, net: "GND"}), board = () => {
    const p = mcadBoard(), d = p.documents[0];
    d.items.push(via("v1", 50, 5, 0.3), via("v2", 52, 5, 0.3), via("v3", 54, 5, 0.3), via("w1", 50, 8, 0.8), via("w2", 52, 8, 0.8));
    return p;
  };
  const p = board(), d = p.documents[0], read = (o, q = p) => ST.boardFromStep(S.export(q, q.documents[0], {deterministic: true, components: false, ...o})), vias = q => q.documents[0].items.filter(i => i.kind === "via").length;
  const before = vias(p);
  // An export without the vias, without the small ones or without any hole: what it leaves out is told, never removed.
  for (const [o, told] of [[{vias: false}, /leaves out 5 vias \(Ø0\.3, Ø0\.8 mm\)/], [{minHole: 0.5}, /leaves out 3 vias \(Ø0\.3 mm\)/], [{holes: false}, /leaves out 5 vias .*leaves out 2 holes/]]) {
    const q = structuredClone(p), {proposals} = MC.receive(q, q.documents[0], read(o), {source: "step"});
    assert.deepEqual(proposals.filter(x => x.kind !== "info"), [], JSON.stringify(o)); assert.match(proposals.map(x => x.label).join(" "), told);
    MC.acceptAll(q, q.documents[0], MC.pending(q.documents[0]).map(x => x.id), e => { throw e; }); assert.equal(vias(q), before);
  }
  // However many larger vias there are, and for the other holes too.
  const free = (id, x, y, d) => ({id, kind: "pad", number: "", x, y, w: d, h: d, drill: d, shape: "round", layer: "Multi", net: "", plated: false});
  const most = (o, ...items) => { const q = mcadBoard(); q.documents[0].items = q.documents[0].items.filter(i => i.kind !== "part").concat(items); return MC.compare(q, q.documents[0], read(o, q)).map(x => x.kind + " " + x.label.replace(/\),.*/, ")")); };
  const large = [0, 1, 2, 3, 4, 5].map(i => via("w" + i, 48 + 2 * i, 8, 0.8)), small = [0, 1, 2].map(i => via("v" + i, 50 + 2 * i, 5, 0.3)), tooling = [0, 1, 2, 3].map(i => free("t" + i, 20 + 3 * i, 5, 1));
  assert.deepEqual(most({minHole: 0.5}, ...large, ...small), ["info The file leaves out 3 vias (Ø0.3 mm)"]);
  assert.deepEqual(most({minHole: 1.5}, ...tooling), ["info The file leaves out 4 holes (Ø1 mm)"]);
  assert.deepEqual(most({vias: false}, ...large, ...tooling), ["info The file leaves out 6 vias (Ø0.8 mm)"]);
  // A size that is gone while the file has a smaller one was removed.
  { const q = mcadBoard(), e = q.documents[0], lacking = structuredClone(q); e.items.push(...large, ...small, ...tooling); lacking.documents[0].items.push(...small);
    assert.deepEqual(MC.compare(q, e, read({}, lacking)).map(x => x.kind), Array(10).fill("hole-remove")); }
  // A file that has the others of its size lacks one that MCAD removed.
  const q = board(); q.documents[0].items = q.documents[0].items.filter(i => i.id !== "v2");
  assert.deepEqual(MC.compare(p, d, read({}, q)).map(x => x.label), ["Remove via Ø0.3 mm at 52, 5"]);

  // Another origin: the board's own (as Altium writes it), found by the holes too when MCAD changed the outline; or any
  // other, found by the outline.
  const shift = (des, x, y) => { const at = P => P.map(q => [q[0] - x, q[1] - y]); return {...des, board: {...des.board, outline: at(des.board.outline), cutouts: des.board.cutouts.map(at)}, holes: des.holes.map(h => ({...h, x: h.x - x, y: h.y - y})), notes: []}; };
  const own = {...d, origin: [12.5, 30]}, plain = shift(read({}), 12.5, 30), labels = (doc, des) => MC.compare({...p, documents: [doc]}, doc, des).map(x => x.label);
  assert.deepEqual(labels(own, plain), ["The file is measured from the board's origin: it was moved by 12.5, 30 mm to compare."]);
  // Without a hole that tells, the shape alone is a guess and is told as one; in Waffle's own file it is a change.
  const bare = {...d, items: d.items.filter(i => !["via", "pad", "part"].includes(i.kind))}, alone = {...plain, holes: []};
  assert.match(labels(bare, {...alone, ours: false}).join("|"), /^The outline in the file .* no hole tells why\. .* if MCAD moved the board, move it in Waffle\.$/);
  assert.equal(alone.ours, true); assert.deepEqual(labels(bare, alone), ["Board outline and cutouts changed (1 cutout)"]);
  assert.deepEqual(labels(d, plain), ["The file is measured from an origin of its own: it was moved by 12.5, 30 mm to compare."]);
  const wider = shift(read({}), 12.5, 30); wider.board.outline = wider.board.outline.map(([x, y]) => [x > 0 ? x + 5 : x, y]);
  assert.deepEqual(labels(own, wider), ["Board outline changed (1 cutout)", "The file is measured from the board's origin: it was moved by 12.5, 30 mm to compare."]);
  // An outline that MCAD moved over the holes, which stayed, is a change.
  const moved = read({}); moved.board = {...moved.board, outline: moved.board.outline.map(([x, y]) => [x + 2, y])};
  assert.deepEqual(labels(own, moved), ["Board outline changed (1 cutout)"]);
  // An enclosure drawn round such a file goes to the same origin; one that already lies round the board stays.
  const offset = (doc, e) => ST.originOffset({...p, documents: [doc]}, doc, e);
  assert.deepEqual(offset(own, ST.enclosure(text, {offset: [-12.5, 30, 0]})), [12.5, -30, 0]);
  assert.deepEqual(offset(own, enc), [0, 0, 0]); assert.deepEqual(offset(d, enc), [0, 0, 0]);
}
// A board on edge is refused, and other boards in the file are named.
{
  const read = (...boxes) => ST.boardFromStep(enclosureStep(boxes.map(([x0, y0, x1, y1, z0, z1]) => ({name: "B", prism: {loops: [rect(x0, y0, x1, y1)], z0, z1}}))));
  assert.throws(() => read([0, 0, 60, 1.6, 0, 40]), /stands on edge \(60 × 1\.6 mm seen from above, 40 mm high\)/);
  // A damaged file whose board has no walls to cut.
  const flat = enclosureStep([{name: "B", prism: {loops: [rect(0, 0, 60, 40)], z0: 0, z1: 1.6}}]), whole = WaffleSTEPImport.tessellate(flat);
  const level = whole.parts.map(p => ({...p, indices: p.indices.filter((_, i) => { const t = i - i % 3, z = [0, 1, 2].map(k => p.positions[3 * p.indices[t + k] + 2]); return z[0] === z[1] && z[1] === z[2]; })}));
  assert.throws(() => ST.boardFromStep({...whole, parts: level}), /^Error: The board top face has no closed outline\.$/);
  assert.deepEqual(read([0, 0, 60, 40, 0, 1.6]).notes, []);
  assert.deepEqual(read([0, 0, 60, 40, 0, 1.6], [10, 10, 24, 24, 1.7, 3.1]).notes, [], "a component is no board");
  assert.match(said(read([0, 0, 60, 40, 0, 1.6], [70, 0, 130, 40, 0, 1.6]).notes), /another flat body that can be a board or a part of one \(60 × 40 mm\)/);
  assert.match(said(read([0, 0, 60, 40, 0, 1.6], [0, 0, 50, 38, 11.6, 13.2]).notes), /another flat body .*\(50 × 38 mm\); only the one of 60 × 40 mm is read/);
  // import_mcad_changes gives the notes as text, not as the parts they are made of.
  require("../../mcp/mcad.js");
  const p = mcadBoard(), context = {project: () => p, mutable: () => p, board: MC.pcbOf, settled() {}, touched() {}};
  const two = enclosureStep([[0, 60], [70, 130]].map(([x0, x1]) => ({name: "B", prism: {loops: [rect(x0, 0, x1, 40)], z0: 0, z1: 1.6}})));
  assert.deepEqual(WaffleMCADHeadless.headless("mcad_import", {file: "two.step"}, context, two).untrusted_design_text.notes,
    ["The file has another flat body that can be a board or a part of one (60 × 40 mm); only the one of 60 × 40 mm is read."]);
  assert.match(said(read([0, 0, 20, 20, 0, 1.6], [20, 0, 30, 20, 0.7, 0.9], [30, 0, 50, 20, 0, 1.6]).notes), /2 more flat bodies/);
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
  const least = hole("least", 40, 6, 0.4); // the smaller hole shows that the file has them down to its size
  assert.deepEqual(labels([edge, least], [least]), ["Remove hole Ø0.6 mm at 60, 20"]);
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
    const p = board([...holes, least]), q = board([least]), B = WaffleBoardShape, d = q.documents[0];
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
// Waffle's own file, with a display over the board as large as it and a connector whose post ends in its hole: neither is read
// as a board or as an opening of one. From another tool they stay in question.
{
  const p = mcadBoard(), ring = (x, y) => [[[-x, -y], [x, -y], [x, y], [-x, y]]], block = (id, rings, minZ, maxZ) => ({type: "extruded", sourceRecord: id, side: "Top", rings, minZ, maxZ});
  p.library[0].footprint.bodies3d = [block("d", ring(26, 17), 1, 4)];
  p.library[2].footprint.bodies3d = [block("j", ring(3, 3), 0, 6), block("post", ring(.3, .3).map(r => r.map(([x, y]) => [x - 1, y])), -.8, 0)];
  Object.assign(p.documents[0].items.find(i => i.id === "pR1"), {x: 40, y: 20});
  const text = WaffleSTEP.export(p, p.documents[0], {deterministic: true}), other = text.replace("Waffle STEP export", "Other").replace(/ PCB'/g, " board'");
  const [own, plain] = [text, other].map(t => MC.compare(p, p.documents[0], ST.boardFromStep(t)).map(x => x.label));
  assert.deepEqual(own, []);
  assert.match(plain.join("|"), /another flat body/);
}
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
  assert.deepEqual(labels([blind, other], [other]), ["Remove via Ø0.3 mm at 30, 6"]);
  assert.deepEqual(labels(sets["overlap, one depth"], [blind]), ["Remove via Ø0.3 mm at 30.2, 6"]);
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
// The panel claims a clearance only for what was held to it: a rule may exempt a component or set it another gap.
{
  const says = (rules, gap) => {
    const p = mcadBoard(), d = p.documents[0], set = WaffleRules.create(), all = () => WaffleDesignQueryRecord.selector("all");
    set.list = rules.map((r, i) => ({id: "r" + i, type: "componentClearance", name: "r" + i, comment: "", enabled: true, priority: i + 1, scope: all(), scope2: all(), gap: 0, vertical: 0, mode: "bodies", fold: "both", board: true, ...r}));
    WaffleRules.store(d, p, set);
    const r = ST.clearance(p, d, enc, {gap});
    return [WaffleMCADPanel.verdict(r), r.ruled.map(x => x.ref + " " + x.gap).sort(), p];
  }, two = (...a) => says(...a).slice(0, 2), only = {scope: WaffleDesignQueryRecord.create('part where component.designator = "J1"'), scope2: WaffleDesignQueryRecord.create('part where component.designator = "J1"')};
  assert.deepEqual(two([], 0.5), ["1 clearance problem with the enclosure (0.5 mm)", []]);
  assert.deepEqual(two([{...only, enclosure: false}], 0.5), ["All but the components listed clear the enclosure by 0.5 mm, and the board does not go into it", ["J1 null"]]);
  assert.deepEqual(two([{enclosure: false}], 0.5), ["All but the components listed clear the enclosure by 0.5 mm", ["Board null", "J1 null", "R1 null", "U1 null"]]);
  const rules = [{...only, enclosure: false}, {enclosureGap: 0.1}], p = says(rules, 1.5)[2];
  assert.deepEqual(two(rules, 1.5), ["All but the components listed clear the enclosure by 1.5 mm, and the board does not go into it", ["J1 null", "R1 0.1", "U1 0.1"]]);
  // mcad_status names them too.
  require("../../mcp/mcad.js");
  const c = WaffleMCADHeadless.headless("mcad_status", {gap: 1.5}, {project: () => p, board: () => p.documents[0]}, text).clearance;
  assert.deepEqual([c.total, c.by_rule.map((x, i) => c.untrusted_design_text.by_rule[i] + " " + (x.exempt ? "exempt" : x.gap)).sort()], [0, ["J1 exempt", "R1 0.1", "U1 0.1"]]);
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
// Over-budget folder meshes (>128 MB combined) must not livelock runClearance(): models that cannot coexist within
// MESH_LIMIT are recorded in leftOut so clearance completes and reports them as incomplete until room frees up.
async function overBudgetFolderModels() {
  const p = mcadBoard(), d = p.documents[0];
  const refA = {mediaType: "model/step", sha256: "a".repeat(64), byteLength: 1001};
  const refB = {mediaType: "model/step", sha256: "b".repeat(64), byteLength: 1002};
  const pJ1 = d.items.find(i => i.id === "pJ1"), pR1 = d.items.find(i => i.id === "pR1");
  const defJ1 = p.library.find(x => x.id === pJ1.def), defR1 = p.library.find(x => x.id === pR1.def);
  defJ1.model3d = {file: "big-a.step", model: refA, offset: [0, 0, 0], rotation: [0, 0, 0]};
  defR1.model3d = {file: "big-b.step", model: refB, offset: [0, 0, 0], rotation: [0, 0, 0]};
  const make70MBMesh = () => ({
    parts: [
      {positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), indices: new Uint32Array([0, 1, 2])},
      {positions: {byteLength: 70 * 1048576}, normals: {byteLength: 0}, indices: new Uint32Array(0)}
    ],
    bbox: [-1, -1, 0, 1, 1, 2],
    notes: [],
    stats: {}
  });
  let readCalls = 0;
  const origJobs = globalThis.WaffleSTEPJobs;
  globalThis.WaffleSTEPJobs = {
    async readAssets(assets, opts, receive) {
      readCalls++;
      if (readCalls > 5) throw Error("Infinite livelock in WafflePartModels.meshes()");
      for (const asset of assets) {
        await opts.readModel(asset);
        receive(asset, make70MBMesh());
      }
    }
  };
  try {
    ST.attach(d, enc);
    MC.store(d).enclosure = {name: enc.name, digest: enc.digest, gap: 0.5};
    WaffleMCADPanel.attach({
      project: () => p, activeProjectId: () => p.id, doc: () => d, revision: () => 0, authoredRevision: () => 0,
      folderProject: (folder => () => folder)({readModel: async () => new Uint8Array([1, 2, 3])})
    });
    WaffleMCADPanel.runClearance();
    for (let i = 0; i < 20 && !WaffleMCADPanel.clearance(d); i++) await new Promise(r => setTimeout(r, 10));
    const res1 = WaffleMCADPanel.clearance(d);
    assert.ok(res1, "runClearance terminates when folder meshes exceed MESH_LIMIT");
    assert.equal(readCalls, 1, "over-budget models are not re-queued in a loop");
    assert.ok(!res1.incomplete.some(x => x.ref === "R1"), "first 70 MB model fits and is assessed");
    assert.ok(res1.incomplete.some(x => x.ref === "J1"), "second 70 MB model exceeding 128 MB is reported incomplete");
    // Deleting the first 70 MB part frees the budget so the previously omitted model loads and is assessed.
    d.items = d.items.filter(i => i.id !== "pR1");
    d.mcad.enclosure.gap = 0.6;
    WaffleMCADPanel.runClearance();
    for (let i = 0; i < 20 && !WaffleMCADPanel.clearance(d); i++) await new Promise(r => setTimeout(r, 10));
    const res2 = WaffleMCADPanel.clearance(d);
    assert.ok(res2, "clearance completes after freeing budget");
    assert.equal(readCalls, 2, "previously omitted model is read once room opens up");
    assert.ok(!res2.incomplete.some(x => x.ref === "J1"), "second model is now assessed within 128 MB");
  } finally {
    globalThis.WaffleSTEPJobs = origJobs;
    ST.attach(d, null);
  }
}

require("../support/async-suite.cjs")(() => Promise.all([workerClearance(), rejectedImport(), overBudgetFolderModels()]));
