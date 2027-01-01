"use strict";
// 3D part editing (move, rotate, flip) and STEP face snapping (view3d-edit.js).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "parts", "pcb-appearance", "canvas", "pcb-pours", "stackup", "board-shape",
  "rigid-flex", "zip", "bom", "variants", "fab-outputs", "step-export", "step-import",
  "undo-store", "nav-common", "pcb-edit", "collision-3d", "mcad-xml", "mcad", "mcad-idx",
  "mcad-step", "view3d", "view3d-edit", "view3d-draft"
]) require(appFile(m + ".js"));
require("../support/3d-geometry.cjs");

const A = Waffle;
const S = WaffleSTEP;
const SI = WaffleSTEPImport;
const V = Waffle3D;
const E = WaffleView3DEdit;
const U = WaffleUndoStore, J = WaffleJournal;
const ST = WaffleMCADStep;

const near = (a, b, tol = 1e-4, msg = "") =>
  assert.ok(Math.abs(a - b) <= tol, (msg ? msg + ": " : "") + a + " ≉ " + b + " (tol " + tol + ")");
const vnear = (a, b, tol = 1e-4, msg = "") =>
  a.forEach((v, i) => near(v, b[i], tol, (msg || "vec") + "[" + i + "]"));

// Build a clean rectangular box STEP string with exact dimensions [x0..x1, y0..y1, z0..z1].
function boxStep(x0, y0, z0, x1, y1, z1, name = "Box") {
  const L = (a, b) => ({a, b});
  const P = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const loop = P.map((p, i) => L(p, P[(i + 1) % 4]));
  const m = S.model(
    {name, documents: [{id: "b", kind: "pcb", name, grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []}], library: []},
    "b", {components: false}
  );
  m.name = name;
  m.board.bodies = [{name, prism: {loops: [loop], z0, z1}}];
  m.parts = [];
  m.layers = [];
  return S.step(m, {deterministic: true});
}

// Create a small PCB project with two components and an undoable edit harness.
function makeBoardFixture() {
  const project = JSON.parse(JSON.stringify(WaffleParts.example()));
  const doc = project.documents.find(d => d.kind === "pcb");
  doc.grid = 0.5;
  doc.stackup = WaffleStackup.build(["Signal", "Signal"]);
  const history = [], future = [];
  U.reset();
  J.record(project);

  const defsOf = () => new Map(project.library.map(d => [d.id, d]));
  const ctx = {
    project,
    doc,
    document: () => project.documents.find(d => d.id === doc.id),
    currentProject: () => project,
    defsOf,
    info: () => {}, boardTurn: deg => deg,
    edit(fn, label, touchedFn) {
      const before = U.mark(project, {current: doc.id});
      J.duringEdit(fn);
      U.checkpoint(history, future, before, label);
      J.record(project, typeof touchedFn === "function" ? touchedFn() : undefined);
      return true;
    },
    undo() {
      const cur = U.mark(project, {current: doc.id});
      const restored = U.jump(history, future, cur, -1);
      if (restored) { J.touch(project); J.record(project); }
      return restored;
    },
    redo() {
      const cur = U.mark(project, {current: doc.id});
      const restored = U.jump(history, future, cur, 1);
      if (restored) { J.touch(project); J.record(project); }
      return restored;
    },
    history,
    future
  };
  // The part of editor.js drag3D that a face snap uses, as one edit.
  let held, steps;
  ctx.drag = {
    begin(item) { held = item; steps = []; },
    lift: () => true,
    ready: run => run(),
    change(run) { steps.push(() => run([])); },
    move(p) { const from = [held.x, held.y]; steps.push(() => { held.x += p[0] - from[0]; held.y += p[1] - from[1]; }); },
    end() { const done = []; ctx.edit(() => { for (const s of steps) done.push(s()); }, "Snap", () => [{doc, ...done[0]}]); }
  };
  return {project, doc, ctx};
}

// Rotate and Flip in the 3D view are the board's own (board-edit.js); here, what the bodies then do.
const turn = (ctx, ids, op) => ctx.edit(() => WaffleBoardEdit.transform(ctx.doc, ctx.project, ids, op));

function buildWorldScene(project, doc) {
  const model = S.model(project, doc, {copper: false, silk: false});
  const meshed = S.mesh(model, {tolerance: 0.02, modelMesh: (assetOrText, text) => SI.ensure(typeof assetOrText === "string" ? assetOrText : text)});
  const encParts = ST.sceneParts(doc) || [];
  const scene = V.buildScene({parts: meshed.parts.concat(encParts)});
  scene.thickness = model.board.thickness;
  return {model, meshed, scene};
}

// ---- 1. Ray-plane intersection & grid snapping -------------------------------------------
{
  // Oblique ray from (10, -20, 50) looking down toward (14, -10, 1.6)
  const target = [14, -10, 1.6];
  const eye = [10, -20, 50];
  const rawD = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
  const l = Math.hypot(...rawD);
  const d = rawD.map(v => v / l);
  const hit = E.rayPlaneIntersect(eye, d, [0, 0, 1.6], [0, 0, 1]);
  assert.ok(hit, "oblique ray hits top board plane");
  vnear(hit.point, target, 1e-6, "exact intersection point");

  // Parallel ray and behind-camera ray return null
  assert.equal(E.rayPlaneIntersect([0, 0, 10], [1, 0, 0], [0, 0, 0], [0, 0, 1]), null, "parallel ray returns null");
  assert.equal(E.rayPlaneIntersect([0, 0, 10], [0, 0, 1], [0, 0, 0], [0, 0, 1]), null, "away ray returns null");

  // Grid snapping & free override
  assert.equal(E.snapToGrid(3.62, 0.5, true), 3.5);
  assert.equal(E.snapToGrid(3.81, 0.5, true), 4);
  assert.equal(E.snapToGrid(3.62, 0.5, false), 3.62);
}

// ---- 2. A drag: the editor moves the objects, the view draws the parts where they then stand ------------
{
  const {project, doc, ctx} = makeBoardFixture();
  const r1 = doc.items.find(i => i.kind === "part" && i.ref === "R1"), c1 = doc.items.find(i => i.kind === "part" && i.ref === "C1");
  r1.angle = 30;
  const B = WaffleBoardEdit, calls = [], said = [], start = JSON.stringify(doc.items);
  let hooks, point = [0, 0], locked = false, kept = null, refreshed = 0, sel = new Set([r1.id, c1.id]), built = buildWorldScene(project, doc);
  const put = items => { doc.items = items; hooks.moved({lastDelta: point}); };
  ctx.info = m => said.push(m);
  ctx.pick = id => [id];
  // The part of editor.js drag3D that a view sees, on plain copies.
  ctx.drag = {
    begin(item, p, h) { hooks = h; calls.push(["begin", item.ref, ...p]); },
    lift() { calls.push(["lift"]); if (locked) hooks.ended(); return locked ? null : [...sel].filter(id => id !== kept); },
    move(p, free) { calls.push(["move", ...p.map(v => +v.toFixed(6)), free]); point = p; const was = JSON.parse(start); put(doc.items.map((i, k) => ({...i, x: was[k].x + p[0], y: was[k].y + p[1]}))); },
    turn(op) { calls.push(["turn", op]); B.applyTransform(doc, project, B.transformPlan(doc, ctx.defsOf(), [...sel], op), ctx.defsOf()); put(doc.items); },
    end(cancel, done) { calls.push(["end", cancel]); if (done) said.push(done); if (cancel) doc.items = JSON.parse(start); hooks.ended(); }
  };
  let at = [0, 0], hit = null, upright = false;
  const canvas = {classList: {toggle() {}, remove() {}}, ownerDocument: {createElement: () => ({})}, focus() {}};
  const ray = () => upright ? {o: [0, -50, 3.1], d: [0, 1, 0]} : {o: [at[0], at[1], 50], d: [0, 0, -1]};
  const ctrl = E.attach({ctx, canvas, scene: () => built.scene, camera: () => ({target: [0, 0, 0], dist: 50, yaw: -90, pitch: 0, fov: 30}), selected: () => sel, select: ids => { sel = new Set(ids); },
    pickAt: () => ({inst: hit, point: hit && [at[0], at[1], 1.6], ray: ray()}), rayAt: ray, recolor() {}, invalidate() {}, hudText() {}, refresh() { refreshed++; }, upToDate: () => true});
  const ev = (type, o) => ({type, button: 0, pointerId: 1, preventDefault() {}, stopPropagation() {}, ...o});
  const press = () => { hit = built.scene.parts.find(i => i.id === r1.id); at = [0, 0]; return ctrl.onPointerDown(ev("pointerdown"), [0, 0]); };
  const pull = (x, y, o) => { at = [x, y]; ctrl.onPointerMove(ev("pointermove", o), [x * 10, y * 10]); };
  const instances = id => built.scene.batches.flatMap(b => b.instances).filter(i => i.id === id);
  const matchesRebuild = what => {
    const now = buildWorldScene(project, doc).scene.batches.flatMap(b => b.instances);
    for (const id of sel) { const want = now.filter(i => i.id === id); assert.ok(want.length); instances(id).forEach((i, k) => vnear([...i.matrix], [...want[k].matrix], 1e-3, what + " " + id)); }
  };

  ctrl.command("view3d-move");
  assert.equal(press(), true);
  pull(.1, .1);
  assert.deepEqual(calls, [["begin", "R1", 0, -0]], "a press that has not moved yet lifts nothing");
  pull(3, 2);
  assert.deepEqual(calls.slice(1), [["lift"], ["move", 3, -2, undefined]], "3D +Y is the board's -Y");
  matchesRebuild("moved");
  assert.match(ctrl.hudText(), /2 parts: ΔX \+3\.00 mm · ΔY -2\.00 mm/);
  pull(4, 2, {altKey: true});
  assert.deepEqual(calls.at(-1), ["move", 4, -2, true], "Alt frees it from the grid");
  // Space and L turn what is held (#609), and the press of a second button starts nothing.
  for (const [command, op] of [["rotate-cw", {turn: 90}], ["view3d-rotate", {turn: 45}]]) {
    assert.equal(ctrl.command(command), true);
    assert.deepEqual(calls.at(-1), ["turn", op]);
    matchesRebuild(command);
  }
  ctrl.command("flip-side");
  assert.deepEqual(calls.at(-1), ["turn", {mirror: true}]);
  // A flip turns the body about a line in the board: the same solid, seen from the other side.
  for (const id of sel) for (const i of instances(id)) near(i.box[5], 0, .2, "the body hangs below the board");
  assert.equal(ctrl.isDragging(), true);
  ctrl.onPointerUp(ev("pointerup"));
  assert.deepEqual(calls.at(-1), ["end", false]);
  assert.equal(ctrl.isDragging(), false); assert.equal(refreshed, 1);

  // Escape, a lost pointer and an end from elsewhere leave the picture as it was.
  doc.items = JSON.parse(start); built = buildWorldScene(project, doc);
  for (const stop of [() => ctrl.command("escape"), () => ctrl.onPointerUp(ev("pointercancel")), () => { doc.items = JSON.parse(start); hooks.ended(); }]) {
    press(); pull(5, 5); stop();
    assert.equal(ctrl.isDragging(), false);
    matchesRebuild("cancelled");
  }
  // Locked: the editor refuses the lift, and the drag is over.
  locked = true; press(); pull(5, 5);
  assert.equal(ctrl.isDragging(), false); assert.equal(calls.at(-1)[0], "lift");
  locked = false;
  // One of two locked: the view holds the other alone.
  kept = c1.id; press(); pull(5, 5);
  assert.match(ctrl.hudText(), /^Move R1: ΔX/);
  ctrl.command("escape"); kept = null;
  // A standoff puts the objects back and records the height, and a generated box has none to give.
  ctrl.onKeyDown(ev("keydown", {key: "z"}));
  const def = ctx.defsOf().get(r1.def);
  for (const model of [null, {stepText: boxStep(-1, -1, 0, 1, 1, 1)}]) {
    for (const d of project.library) { delete d.model3d; delete d.footprint?.model3d; delete d.footprint?.bodies3d; }
    if (model) def.model3d = model;
    J.record(project);
    built = buildWorldScene(project, doc);
    calls.length = said.length = 0; press();
    upright = true; // seen from the side, the pointer's ray meets the upright drag plane 1.5 mm higher
    ctrl.onPointerMove(ev("pointermove"), [40, 40]);
    upright = false;
    ctrl.onPointerUp(ev("pointerup"));
    if (model) {
      assert.deepEqual(calls.at(-1), ["end", true]);
      assert.match(said.at(-1), /ΔZ \+1\.5/);
      near(doc.items.find(i => i.id === r1.id).model3d.offset[2], 1.5, 1e-6);
    } else { assert.deepEqual(calls.at(-1), ["end", true]); assert.match(said.at(-1), /3D model or STEP body/); }
  }
  // On a rigid-flex board a part dragged from the rigid onto the flex, and turned over there, seats on the flex.
  ctrl.onKeyDown(ev("keydown", {key: "z"}));
  doc.items = JSON.parse(start);
  const K = WaffleStackup, st = K.preset(4); delete st.derived;
  st.substacks = [{id: "flex", name: "Flex", flex: true, layers: K.flexLayers(["Top", "Bottom"], st.layers.filter(K.isCopper))}];
  const b = A.docBounds(doc, ctx.defsOf()), edge = b[2] + 1, box = (x, X) => [[x, b[1] - 20], [X, b[1] - 20], [X, b[3] + 20], [x, b[3] + 20]];
  doc.outline = box(b[0] - 5, edge + 80);
  doc.stackup = K.normalize({...JSON.parse(JSON.stringify(st)), regions: [{id: "R", name: "R", stack: "main", points: box(b[0] - 5, edge)}, {id: "X", name: "X", stack: "flex", points: box(edge, edge + 80)}]});
  built = buildWorldScene(project, doc);
  press(); pull(edge - b[0] + 5, 0);
  matchesRebuild("onto the flex");
  const M = WaffleGeometryMaterial, flex = M.places(WaffleRigidFlex.regionsResolved(doc, ctx.defsOf()), M.datum(doc, ctx.defsOf())).list.find(s => s.flex);
  for (const i of instances(r1.id)) near(i.box[2], flex.copper.get("Top")[1], 1e-3, "on the flex copper");
  ctrl.command("flip-side");
  for (const i of instances(r1.id)) near(i.box[5], flex.copper.get("Bottom")[0], 1e-3, "under the flex copper");
  ctrl.command("escape");
  ctrl.dispose();
}

// ---- 3. 3D Rotate (90 deg CCW/CW, arbitrary angle, multi-part centroid, undo/redo) -------
{
  const {project, doc, ctx} = makeBoardFixture();
  const r1 = doc.items.find(i => i.kind === "part" && i.ref === "R1");
  const c1 = doc.items.find(i => i.kind === "part" && i.ref === "C1");
  const a0 = r1.angle || 0;

  // 90° CCW (-90)
  turn(ctx, [r1.id], {turn: -90});
  near(r1.angle, ((a0 - 90) % 360 + 360) % 360, 1e-4, "Space rotates 90 CCW");

  // Verify 3D matrix matches rotated angle (theta = -angle * D2R)
  const sc1 = buildWorldScene(project, doc).scene;
  const inst1 = sc1.parts.find(p => p.id === r1.id);
  const theta = -r1.angle * Math.PI / 180;
  near(inst1.matrix[0], Math.cos(theta), 1e-5, "3D matrix cos(theta)");
  near(inst1.matrix[1], Math.sin(theta), 1e-5, "3D matrix sin(theta)");

  // Arbitrary custom angle (+37.5°)
  turn(ctx, [r1.id], {turn: 37.5});
  near(r1.angle, ((a0 - 90 + 37.5) % 360 + 360) % 360, 1e-4, "arbitrary angle rotation");

  // Undo twice returns to original angle
  ctx.undo();
  ctx.undo();
  near(r1.angle || 0, a0, 1e-4, "undo restored original angle");

  // Multi-part rotation about selection centroid: 4 x 90° restores exact original positions
  const p0 = [[r1.x, r1.y, r1.angle || 0], [c1.x, c1.y, c1.angle || 0]];
  for (let k = 0; k < 4; k++) {
    turn(ctx, [r1.id, c1.id], {turn: 90});
  }
  near(r1.x, p0[0][0], 1e-5, "4x90 group rotate restored R1.x");
  near(r1.y, p0[0][1], 1e-5, "4x90 group rotate restored R1.y");
  near(r1.angle || 0, p0[0][2], 1e-4, "4x90 group rotate restored R1.angle");
  near(c1.x, p0[1][0], 1e-5, "4x90 group rotate restored C1.x");
  near(c1.y, p0[1][1], 1e-5, "4x90 group rotate restored C1.y");
}

// ---- 4. 3D Flip (Top <-> Bottom with mirrored pads, Z placement, undo/redo) --------------
{
  const {project, doc, ctx} = makeBoardFixture();
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  const origDef = u1.def, origAngle = u1.angle || 0;

  const beforeScene = buildWorldScene(project, doc);
  const u1Top = beforeScene.scene.parts.find(p => p.id === u1.id);
  assert.equal(u1Top.side, "Top");
  assert.ok(u1Top.box[2] >= beforeScene.scene.thickness - 0.01, "Top part sits on top board surface");

  // Flip to Bottom
  turn(ctx, [u1.id], {mirror: true});
  assert.equal(u1.layer, "Bottom");
  assert.notEqual(u1.def, origDef, "mirrored counterpart footprint definition assigned");
  const flippedDef = ctx.defsOf().get(u1.def);
  assert.equal(flippedDef.mirrorOf, origDef, "mirrored definition points back to original");
  assert.ok(flippedDef.footprint.pads.some(p => WaffleLayers.padLayer(u1, p) === "Bottom"), "SMD pads mirrored to Bottom");

  const botScene = buildWorldScene(project, doc);
  const u1Bot = botScene.scene.parts.find(p => p.id === u1.id);
  assert.equal(u1Bot.side, "Bottom");
  assert.ok(u1Bot.box[5] <= 0.01 && u1Bot.box[2] < 0, "Bottom part hangs below z = 0");

  // Flipping back restores Top side and original definition
  turn(ctx, [u1.id], {mirror: true});
  assert.equal(u1.layer, undefined, "Top side omits layer");
  assert.equal(u1.def, origDef, "double flip restores original definition");
  near(u1.angle || 0, origAngle, 1e-4, "double flip restores original angle");

  // Undo restores Bottom, undo again restores Top
  ctx.undo();
  assert.equal(u1.layer, "Bottom", "undo restores Bottom flip");
  ctx.undo();
  assert.equal(u1.layer, undefined, "second undo restores Top");
}

// ---- 5. Euler <-> Matrix3 & rotationBetween exactness ------------------------------------
{
  const angles = [[0, 0, 0], [90, 0, 0], [0, 90, 0], [0, -90, 0], [180, 0, 0], [30, -45, 60], [-125.5, 42.25, 17.75]];
  for (const rot of angles) {
    const R = E.eulerToMatrix3(rot);
    const back = E.matrix3ToEuler(R);
    const R2 = E.eulerToMatrix3(back);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
      near(R2[r][c], R[r][c], 1e-5, "Euler round-trip for " + JSON.stringify(rot));
    }
  }
  // rotationBetween: aligned, orthogonal, antiparallel 180°
  for (const [a, b] of [
    [[0, 0, 1], [0, 0, 1]],
    [[0, 1, 0], [0, 0, -1]],
    [[1, 0, 0], [-1, 0, 0]],
    [[0, 0, 1], [0, 0, -1]],
    [[0.6, 0.8, 0], [0, 0, 1]]
  ]) {
    const R = E.rotationBetween(a, b);
    const mapped = [
      R[0][0] * a[0] + R[0][1] * a[1] + R[0][2] * a[2],
      R[1][0] * a[0] + R[1][1] * a[1] + R[1][2] * a[2],
      R[2][0] * a[0] + R[2][1] * a[1] + R[2][2] * a[2]
    ];
    vnear(mapped, b, 1e-6, "rotationBetween maps " + a + " -> " + b);
  }
}

// ---- 6. STEP planar face extraction (box STEP + real tray.step enclosure) ----------------
{
  const stepBox = boxStep(-3, -2, 0, 3, 2, 4, "Connector");
  const faces = E.extractPlanarFacesFromStep(stepBox);
  assert.equal(faces.length, 6, "rectangular STEP box yields exactly 6 planar faces");
  // Largest faces are top/bottom (6x4 = 24 mm²) and front/back (6x4 = 24 mm²); sides are 4x4 = 16 mm²
  const topFace = faces.find(f => f.normal[2] > 0.999);
  const botFace = faces.find(f => f.normal[2] < -0.999);
  const rightFace = faces.find(f => f.normal[0] > 0.999);
  assert.ok(topFace && botFace && rightFace);
  near(topFace.area, 24, 1e-2, "top face area");
  vnear(topFace.centroid, [0, 0, 4], 1e-3, "top face centroid");
  near(botFace.centroid[2], 0, 1e-3, "bottom face at z=0");
  near(rightFace.area, 16, 1e-2, "right face area");
  vnear(rightFace.centroid, [3, 0, 2], 1e-3, "right face centroid");
  assert.equal(topFace.boundary.length, 4, "simplified rectangular boundary has 4 vertices");

  // Real MCAD enclosure fixture: tests/fixtures/mcad/tray.step
  const trayText = fs.readFileSync(path.join(__dirname, "../fixtures/mcad/tray.step"), "utf8");
  const trayFaces = E.extractPlanarFacesFromStep(trayText);
  assert.ok(trayFaces.length >= 6, "tray.step yields multiple planar faces (" + trayFaces.length + ")");
  assert.ok(trayFaces.some(f => f.normal[2] > 0.999), "tray has upward horizontal faces");
  assert.ok(trayFaces.some(f => f.normal[2] < -0.999), "tray has downward horizontal faces");
  assert.ok(trayFaces.some(f => Math.abs(f.normal[0]) > 0.999), "tray has vertical X-wall faces");
}

// ---- 7. STEP Face Snapping: Board surface mate (Z standoff) + gap + Undo -----------------
{
  const {project, doc, ctx} = makeBoardFixture();
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  const stepText = boxStep(-2, -1.5, 0, 2, 1.5, 3, "ICBody");
  // Place component's STEP model hovering 0.85 mm above the board top!
  u1.model3d = {stepText, offset: [0, 0, 0.85], rotation: [0, 0, 0]};
  J.record(project);

  const built0 = buildWorldScene(project, doc);
  const u1Inst0 = built0.scene.parts.find(p => p.id === u1.id);
  const boardInst = built0.scene.batches.find(b => b.kind === "board").instances[0];
  const seatingZ = u1Inst0.matrix[14]; // actual seatingZ on Top copper foil

  const u1Faces = E.extractPlanarFaces(u1Inst0);
  const boardFaces = E.extractPlanarFaces(boardInst);
  const srcBot = u1Faces.find(f => f.normal[2] < -0.999);
  const tgtTop = boardFaces.find(f => f.normal[2] > 0.999);
  assert.ok(srcBot && tgtTop);
  near(srcBot.centroid[2], seatingZ + 0.85, 1e-3, "initially hovers 0.85 mm above seatingZ");

  // Snap component bottom face onto board top face (auto -> mate)
  const snapPlan = E.computeFaceSnapTransform(srcBot, tgtTop, {
    doc, project, defs: ctx.defsOf(), item: u1, def: ctx.defsOf().get(u1.def), thickness: built0.scene.thickness, seatingZ
  });
  assert.equal(snapPlan.ok, true);
  assert.equal(snapPlan.mode, "mate");
  assert.equal(snapPlan.kind, "z-standoff");
  near(snapPlan.deltaZ, tgtTop.centroid[2] - srcBot.centroid[2], 1e-4);

  const applied = E.applyFaceSnap(ctx, snapPlan, {moved() {}, ended() {}});
  assert.equal(applied.ok, true);

  // Rebuild 3D scene and verify component bottom face now sits FLUSH on board top face!
  const built1 = buildWorldScene(project, doc);
  const u1Inst1 = built1.scene.parts.find(p => p.id === u1.id);
  const srcBotAfter = E.extractPlanarFaces(u1Inst1).find(f => f.normal[2] < -0.999);
  near(srcBotAfter.centroid[2], tgtTop.centroid[2], 1e-4, "component bottom face seated flush on board top");

  // Also test with explicit clearance gap = 0.25 mm
  const gapPlan = E.computeFaceSnapTransform(srcBotAfter, tgtTop, {
    doc, project, defs: ctx.defsOf(), item: u1, def: ctx.defsOf().get(u1.def), thickness: built1.scene.thickness, seatingZ
  }, {mode: "mate", gap: 0.25});
  assert.equal(E.applyFaceSnap(ctx, gapPlan, {moved() {}, ended() {}}).ok, true);
  const builtGap = buildWorldScene(project, doc);
  const botGap = E.extractPlanarFaces(builtGap.scene.parts.find(p => p.id === u1.id)).find(f => f.normal[2] < -0.999);
  near(botGap.centroid[2], tgtTop.centroid[2] + 0.25, 1e-4, "component seated with 0.25 mm standoff gap");

  // Undo twice restores original 0.85 mm offset
  ctx.undo();
  ctx.undo();
  near(u1.model3d.offset[2], 0.85, 1e-5, "undo restored original Z standoff");
}

// ---- 8. STEP Face Snapping: Enclosure vertical wall (Mate + Flush + board-plane rotation) -
{
  const {project, doc, ctx} = makeBoardFixture();
  const r1 = doc.items.find(i => i.kind === "part" && i.ref === "R1");
  const stepConn = boxStep(-4, -2, 0, 4, 2, 5, "Conn");
  r1.model3d = {stepText: stepConn, offset: [0, 0, 0], rotation: [0, 0, 0]};
  r1.x = 15; r1.y = 10; r1.angle = 35; // skewed relative to enclosure wall!

  // Attach an MCAD enclosure wall sitting from x = 30 to x = 32 (inner wall at x = 30 facing -X, outer wall at x = 32 facing +X)
  const wallStep = boxStep(30, -30, -2, 32, 10, 12, "EnclosureWall");
  const enc = ST.enclosure(wallStep, {name: "Wall"});
  ST.attach(doc, enc);
  try {
    const built0 = buildWorldScene(project, doc);
    const r1Inst0 = built0.scene.parts.find(p => p.id === r1.id);
    const encInst = built0.scene.batches.find(b => b.kind === "enclosure").instances[0];
    assert.ok(r1Inst0 && encInst);

    // Pick face via pickFace() on the enclosure inner wall (ray from x=20 toward +X)
    const wallPick = E.pickFace(built0.scene, [20, -10, 5], [1, 0, 0], {excludeId: r1.id});
    assert.ok(wallPick && wallPick.face, "pickFace hits enclosure inner wall");
    assert.equal(wallPick.inst.kind, "enclosure");
    vnear(wallPick.face.normal, [-1, 0, 0], 1e-4, "inner wall normal points -X");
    near(wallPick.face.centroid[0], 30, 1e-3, "inner wall sits at x = 30");

    // Pick connector's +X local end face (the 4x5 = 20 mm² face facing toward +X at angle 35°)
    const r1Faces0 = E.extractPlanarFaces(r1Inst0);
    const connEnd = r1Faces0.find(f => Math.abs(f.normal[2]) < 1e-3 && f.normal[0] > 0.5 && Math.abs(f.area - 20) < 0.2);
    assert.ok(connEnd, "found connector end face");

    // Mode 1: MATE connector end face to enclosure inner wall with 0.5 mm clearance gap
    const matePlan = E.computeFaceSnapTransform(connEnd, wallPick.face, {
      doc, project, defs: ctx.defsOf(), item: r1, def: ctx.defsOf().get(r1.def), thickness: built0.scene.thickness
    }, {mode: "mate", gap: 0.5});
    assert.equal(matePlan.ok, true);
    assert.equal(matePlan.kind, "board-plane");
    assert.equal(E.applyFaceSnap(ctx, matePlan, {moved() {}, ended() {}}).ok, true);

    // Rebuild 3D scene and verify connector end face is now facing +X (antiparallel to -X wall) at x = 29.5 (0.5 mm clear!)
    const builtMated = buildWorldScene(project, doc);
    const r1Mated = builtMated.scene.parts.find(p => p.id === r1.id);
    const matedFaces = E.extractPlanarFaces(r1Mated);
    const matedEnd = matedFaces.find(f => f.normal[0] > 0.999);
    assert.ok(matedEnd, "connector end face rotated cleanly to +X");
    near(matedEnd.centroid[0], 29.5, 1e-3, "connector end face sits 0.5 mm clear of x=30 inner wall");

    // Mode 2: FLUSH connector end face (+X) coplanar with enclosure OUTER wall (+X at x = 32)
    const outerWall = E.extractPlanarFaces(encInst).find(f => f.normal[0] > 0.999);
    assert.ok(outerWall);
    near(outerWall.centroid[0], 32, 1e-3);
    const flushPlan = E.computeFaceSnapTransform(matedEnd, outerWall, {
      doc, project, defs: ctx.defsOf(), item: r1, def: ctx.defsOf().get(r1.def), thickness: builtMated.scene.thickness
    }, {mode: "flush", gap: 0});
    assert.equal(flushPlan.ok, true);
    assert.equal(flushPlan.mode, "flush");
    assert.equal(E.applyFaceSnap(ctx, flushPlan, {moved() {}, ended() {}}).ok, true);

    const builtFlushed = buildWorldScene(project, doc);
    const flushedEnd = E.extractPlanarFaces(builtFlushed.scene.parts.find(p => p.id === r1.id)).find(f => f.normal[0] > 0.999);
    assert.ok(flushedEnd);
    near(flushedEnd.centroid[0], 32, 1e-3, "connector front face is flush with enclosure outer wall at x = 32");
  } finally {
    ST.attach(doc, null);
  }
}

// ---- 9. STEP Face Snapping: Tilted / sideways STEP model onto board (Top & Bottom) -------
{
  const {project, doc, ctx} = makeBoardFixture();
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  const stepPart = boxStep(-3, -2, 0, 3, 2, 4, "SidewaysPart");
  // STEP model imported rotated 90° around X (so its z=0 base faces +Y instead of -Z!) on a rotated component (angle = 30°)
  u1.angle = 30;
  u1.model3d = {stepText: stepPart, offset: [0.5, -0.3, 1.2], rotation: [90, 0, 0]};

  const built0 = buildWorldScene(project, doc);
  const u1Inst0 = built0.scene.parts.find(p => p.id === u1.id);
  const boardInst = built0.scene.batches.find(b => b.kind === "board").instances[0];
  const seatingZ = u1Inst0.matrix[14];

  // Find the rotated base face (area 24 mm², lying vertically because of 90° X tilt)
  const tiltedFaces = E.extractPlanarFaces(u1Inst0);
  const sideFace = tiltedFaces.find(f => Math.abs(f.normal[2]) < 1e-3 && Math.abs(f.area - 24) < 0.2);
  const boardTop = E.extractPlanarFaces(boardInst).find(f => f.normal[2] > 0.999);
  assert.ok(sideFace && boardTop, "found tilted 24 mm² face and board top");

  const tiltPlan = E.computeFaceSnapTransform(sideFace, boardTop, {
    doc, project, defs: ctx.defsOf(), item: u1, def: ctx.defsOf().get(u1.def), thickness: built0.scene.thickness, seatingZ
  }, {mode: "mate", gap: 0});
  assert.equal(tiltPlan.ok, true);
  assert.equal(tiltPlan.kind, "3d-mate");
  assert.ok(tiltPlan.model3d, "produced 3D model rotation and offset");

  assert.equal(E.applyFaceSnap(ctx, tiltPlan, {moved() {}, ended() {}}).ok, true);
  assert.equal(u1.model3d.placed, true, "a model that Snap face turned is placed by hand");

  // Rebuild 3D scene through WaffleSTEP.model + WaffleSTEP.mesh and verify the mated face now sits flat on the board top!
  const built1 = buildWorldScene(project, doc);
  const u1Inst1 = built1.scene.parts.find(p => p.id === u1.id);
  const afterFaces = E.extractPlanarFaces(u1Inst1);
  const seatedFace = afterFaces.find(f => f.normal[2] < -0.999 && Math.abs(f.area - 24) < 0.2);
  assert.ok(seatedFace, "tilted 24 mm² face now points straight down (-Z)");
  near(seatedFace.centroid[2], boardTop.centroid[2], 1e-3, "tilted STEP model now sits flush on board top");

  // Repeat on Bottom side!
  turn(ctx, [u1.id], {mirror: true});
  // Longer on one side, so that a model half a turn off would seat its other face.
  u1.model3d = {stepText: boxStep(-3, -2, 0, 3, 3, 4, "SidewaysPart"), offset: [0, 0, 0.7], rotation: [0, 90, 0]};
  const builtBot0 = buildWorldScene(project, doc);
  const botInst0 = builtBot0.scene.parts.find(p => p.id === u1.id);
  const botSeatingZ = botInst0.matrix[14];
  const botSideFace = E.extractPlanarFaces(botInst0).find(f => Math.abs(f.normal[2]) < 1e-3 && Math.abs(f.area - 24) < 0.2);
  const boardBot = E.extractPlanarFaces(builtBot0.scene.batches.find(b => b.kind === "board").instances[0]).find(f => f.normal[2] < -0.999);
  assert.ok(botSideFace && boardBot);

  const botPlan = E.computeFaceSnapTransform(botSideFace, boardBot, {
    doc, project, defs: ctx.defsOf(), item: u1, def: ctx.defsOf().get(u1.def), thickness: builtBot0.scene.thickness, seatingZ: botSeatingZ
  }, {mode: "mate", gap: 0});
  assert.equal(botPlan.ok, true);
  assert.equal(E.applyFaceSnap(ctx, botPlan, {moved() {}, ended() {}}).ok, true);

  const builtBot1 = buildWorldScene(project, doc);
  const botSeated = E.extractPlanarFaces(builtBot1.scene.parts.find(p => p.id === u1.id))
    .find(f => f.normal[2] > 0.999 && Math.abs(f.area - 24) < 0.2);
  assert.ok(botSeated, "bottom tilted face now points straight up (+Z) against board bottom");
  near(botSeated.centroid[2], boardBot.centroid[2], 1e-3, "bottom tilted STEP model sits flush on board bottom");
}

// ---- 9b. What a face snap says is what it did --------------------------------------------
// Snaps a face of U1 (given by its normal) to the board top. Afterwards: the plan, and how far the scene's U1 stands off.
// faces(face, top, U1's world box) puts other faces in their place.
function snapU1(set, axis, sign, faces = (face, top) => [face, top], options = {}) {
  const {project, doc, ctx} = makeBoardFixture(), item = doc.items.find(i => i.ref === "U1"), def = ctx.defsOf().get(item.def);
  Object.assign(item, {x: 30, y: 10, angle: 0});
  delete item.model3d; delete def.model3d; delete def.footprint.model3d; delete def.footprint.bodies3d;
  set(item, def, doc); J.record(project);
  const before = JSON.stringify(item), built = buildWorldScene(project, doc), at = b => b.scene.parts.filter(p => p.id === item.id);
  const top = E.extractPlanarFaces(built.scene.batches.find(b => b.kind === "board").instances[0]).find(f => f.normal[2] > 0.999);
  const face = E.extractPlanarFaces(at(built)[0]).find(f => f.normal[axis] * sign > 0.9);
  const plan = E.computeFaceSnapTransform(...faces(face, top, at(built)[0].box), {doc, project, defs: ctx.defsOf(), item, def, thickness: built.scene.thickness, seatingZ: at(built)[0].matrix[14]}, {mode: "mate", ...options});
  if (plan.ok) E.applyFaceSnap(ctx, plan, {moved() {}, ended() {}});
  const {batch: {positions: P}, matrix: M} = at(buildWorldScene(project, doc))[0], z = [];
  for (let i = 0; i < P.length; i += 3) z.push(M[2] * P[i] + M[6] * P[i + 1] + M[10] * P[i + 2] + M[14] - top.centroid[2]);
  return {plan, moved: JSON.stringify(item) !== before, z: z.sort((a, b) => a - b)};
}
{
  const extruded = {type: "extruded", side: "Top", ownerSide: "Top", sourceRecord: "b0", identifier: "B", minZ: 0, maxZ: 2, angle: 0, at: [0, 0], rings: [[[-1.5, -.8], [2, -.8], [2, .8], [-1.5, .8]]]};
  const step = {type: "step", modelId: "m", side: "Top", ownerSide: "Top", sourceRecord: "b1", at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0};
  const bodies = (...list) => (item, def) => { def.footprint.bodies3d = JSON.parse(JSON.stringify(list)); def.footprint.bodyModels = [{id: "m", stepText: boxStep(-1, -1, 0, 1, 1, 3, "Both")}]; };
  // An extruded body stands upright, alone or beside a STEP body. Its bottom can be seated; its wall cannot be laid down.
  for (const list of [[extruded], [extruded, step], [step, extruded]]) {
    const wall = snapU1(bodies(...list), 0, 1);
    assert.equal(wall.plan.ok, false, "a wall of an extruded body is refused");
    assert.match(wall.plan.message, /^U1 has an extruded 3D body, which cannot be tilted\./);
    assert.equal(wall.moved, false);
  }
  const seated = snapU1(bodies({...extruded, minZ: .6, maxZ: 2.6}), 2, -1);
  assert.equal(seated.plan.ok, true); near(seated.z[0], 0, 1e-4, "its bottom is seated");
  // A model that leans by less than a degree is levelled, not only lowered: 0.3 degrees are 0.2 mm over 40 mm.
  for (const tilt of [0.02, 0.3, 0.8, 0.9]) {
    const {plan, z} = snapU1(item => { item.model3d = {stepText: boxStep(-20, -2, 0, 20, 2, 3, "Long"), offset: [0, 0, 1], rotation: [0, tilt, 0]}; }, 2, -1);
    assert.equal(plan.ok, true);
    near(z[0], 0, 1e-3, tilt + " degrees, lowest corner"); near(z[z.length / 2 - 1], 0, 1e-3, tilt + " degrees, highest corner of the bottom");
  }
  // A face from corners in order. One corner of a long, thin one is 0.4 µm off, as in the meshes of real STEP files: its
  // normal is 0.1 degrees off, and yet it is flat.
  const quad = (...corners) => E.extractPlanarFaces({positions: Float32Array.from(corners.flat()), indices: Uint32Array.from([0, 1, 2, 0, 2, 3])})[0];
  const N = 4e-4, W = 0.2, offLevel = n => Math.acos(Math.min(1, Math.abs(n))) * 180 / Math.PI;
  const strip = (x, y, z) => quad([x, y, z], [x + 12, y, z], [x + 12, y + W, z + N], [x, y + W, z + N]);
  assert.ok(offLevel(strip(0, 0, 1).normal[2]) > 0.1);
  const seatOn = snapU1(bodies(extruded), 2, -1, face => [face, strip(25, -10, 1.6)]);
  assert.equal(seatOn.plan.ok, true, "an extruded body is seated on it: " + seatOn.plan.message);
  assert.equal(seatOn.plan.kind, "z-standoff");
  const wide = item => { item.model3d = {stepText: boxStep(-7, -4, 0, 7, 4, 3, "Wide"), offset: [0, 0, 1], rotation: [0, 0, 0]}; };
  const {plan: level, z: corners} = snapU1(wide, 2, -1, (_, top, box) => [quad([24, -10, box[2]], [24, -10 + W, box[2] + N], [36, -10 + W, box[2] + N], [36, -10, box[2]]), top]);
  assert.equal(level.ok, true); assert.deepEqual(level.model3d.rotation, [0, 0, 0], "a STEP part is not turned by it");
  near(corners[0], 0, 1e-3); near(corners[corners.length / 2 - 1], 0, 1e-3, "all of its bottom is on the board");
  // The same for upright faces: a wall of the extruded body goes against a wall.
  const wall = quad([40, -16, 5], [40, -4, 5], [40 + N, -4, 5 + W], [40 + N, -16, 5 + W]);
  assert.ok(wall.normal[0] * wall.normal[2] !== 0);
  const against = snapU1(bodies(extruded), 0, -Math.sign(wall.normal[0]), face => [face, wall]);
  assert.equal(against.plan.ok, true, against.plan.message); assert.equal(against.plan.kind, "board-plane");
  // A face that slopes by 4 µm over 10 mm rises by less than 2 µm under the body.
  const gentle = snapU1(bodies(extruded), 2, -1, face => [face, quad([25, -14, 1.6], [35, -14, 1.604], [35, -6, 1.604], [25, -6, 1.6])]);
  assert.equal(gentle.plan.ok, true, gentle.plan.message);
  // A face that does slope, by 0.01 mm over 1.4 mm, is no seat for a body that stands upright.
  const slope = snapU1(bodies(extruded), 2, -1, face => [face, quad([29, -11, 1.6], [30.4, -11, 1.61], [30.4, -9, 1.61], [29, -9, 1.6])]);
  assert.match(slope.plan.message, /cannot be tilted\. Choose a face that is parallel/); assert.equal(slope.moved, false);
  // The top of an extruded body is parallel to the board's, but would have to be turned over. In Flush it needs no turning.
  const over = snapU1(bodies(extruded), 2, 1);
  assert.equal(over.plan.ok, false); assert.equal(over.moved, false);
  assert.equal(over.plan.message, "U1 has an extruded 3D body, which cannot be turned over, and this face points the wrong way. Choose the opposite face, or switch to Flush.");
  // A part without a body or model moves on the board alone, and is told what is left.
  const flatPart = snapU1(() => {}, 2, -1, face => [face, quad([40, -20, 1.6], [40, 0, 1.6], [36, 0, 4.6], [36, -20, 4.6])]);
  assert.equal(flatPart.plan.kind, "board-plane-fallback");
  assert.match(flatPart.plan.summary, /^Aligned U1 to .* on the board only: the faces are still 36\.87° and \d+\.\d\d mm apart$/);
  // The same where it goes to the other side: turned over, its top is still as far from the face as that one slopes.
  const turned = snapU1(() => {}, 2, 1, face => [face, quad([40, -20, 1.6], [40, 0, 1.6], [36, 0, 2.3], [36, -20, 2.3])], {allowSideFlip: true});
  assert.equal(turned.plan.kind, "side-flip"); near(turned.plan.residualAngleDeg, 9.9262, 1e-3);
  // A part with bodies is drawn with those, not with its model: a snap does not set the model nobody sees.
  const both = snapU1((item, def, doc) => { bodies(step)(item, def); item.model3d = {stepText: boxStep(-9, -9, 0, 9, 9, 9, "Unseen"), offset: [0, 0, 0], rotation: [0, 0, 0]}; }, 0, 1);
  assert.equal(both.plan.ok, true); assert.ok(both.plan.bodies3d && !both.plan.model3d);
  near(both.z[0], 0, 1e-3, "the drawn body lies on its side");
}

// ---- 10. Interactive controller state machine smoke test (headless mock) -----------------
{
  const {project, doc, ctx} = makeBoardFixture();
  const r1 = doc.items.find(i => i.kind === "part" && i.ref === "R1");
  const built = buildWorldScene(project, doc);
  let sel = new Set([r1.id]);
  let modeObserved = null;
  const classes = new Set();
  const mockCanvas = {
    classList: {
      toggle: (k, v) => { if (v) classes.add(k); else classes.delete(k); },
      remove: (...ks) => ks.forEach(k => classes.delete(k))
    },
    ownerDocument: {createElement: () => ({})},
    setPointerCapture: () => {},
    focus: () => {}
  };
  ctx.drag = {turn: op => turn(ctx, [...sel], op)};
  const ctrl = E.attach({
    ctx,
    canvas: mockCanvas,
    scene: () => built.scene,
    camera: () => ({target: [0, 0, 0], dist: 50, yaw: -90, pitch: 90, fov: 30}),
    selected: () => sel,
    select: ids => { sel = new Set(ids); },
    pickAt: () => ({inst: null, point: null, ray: {o: [0, 0, 50], d: [0, 0, -1]}}),
    rayAt: () => ({o: [0, 0, 50], d: [0, 0, -1]}),
    visibleInst: () => true,
    clipObj: () => null,
    recolor: () => {},
    invalidate: () => {},
    refresh: () => {}, upToDate: () => true,
    hudText: () => {},
    onModeChange: m => { modeObserved = m; }
  });

  assert.equal(ctrl.command("view3d-move"), true);
  assert.equal(modeObserved, "move");
  assert.equal(classes.has("is-moving"), true);
  assert.match(ctrl.hudText(), /3D Move/);

  assert.equal(ctrl.command("view3d-snap-face"), true);
  assert.equal(modeObserved, "snap");
  assert.equal(classes.has("is-snapping"), true);
  assert.equal(ctrl.snapMode(), "auto");

  // Tab cycles snap alignment mode: auto -> mate -> flush -> auto
  let prevented = false;
  assert.equal(ctrl.onKeyDown({key: "Tab", preventDefault() { prevented = true; }, stopPropagation() {}}), true);
  assert.equal(prevented, true);
  assert.equal(ctrl.snapMode(), "mate");
  ctrl.onKeyDown({key: "Tab", preventDefault() {}, stopPropagation() {}});
  assert.equal(ctrl.snapMode(), "flush");

  // Escape exits snap mode cleanly
  assert.equal(ctrl.command("escape"), true);
  assert.equal(ctrl.mode(), null);
  assert.equal(modeObserved, null);
  assert.equal(classes.has("is-snapping"), false);

  // Rotate (+90 CW, aligned with 2D), rotate-ccw (-90), and Flip commands execute through controller
  const aBefore = r1.angle || 0;
  assert.equal(ctrl.command("rotate"), true);
  near(r1.angle, ((aBefore + 90) % 360 + 360) % 360, 1e-4, "rotate matches 2D +90 CW");
  assert.equal(ctrl.command("rotate-ccw"), true);
  near(r1.angle, aBefore, 1e-4, "rotate-ccw reverses +90");
  assert.equal(ctrl.command("flip-side"), true);
  assert.equal(r1.layer, "Bottom");

  // onSceneRebuild resets Snap step 2 back to step 1
  ctrl.command("view3d-snap-face");
  assert.equal(ctrl.state().snapStep, 1);
  ctrl.onSceneRebuild();
  assert.equal(ctrl.state().snapStep, 1);
  ctrl.command("escape");

  ctrl.dispose();
}

// ---- 11. Regression: Context menu structure, separators, enabled flag & pointer option ---
{
  const {project, doc, ctx} = makeBoardFixture();
  const r1 = doc.items.find(i => i.kind === "part" && i.ref === "R1");
  const built = buildWorldScene(project, doc);
  let sel = new Set();
  const calls = [];
  const prevMenu = globalThis.WaffleContextMenu;
  globalThis.WaffleContextMenu = {
    popup(menuCtx, entries, heading, x, y, focus, opts) {
      calls.push({menuCtx, entries, heading, x, y, focus, opts});
    }
  };
  try {
    const mockCanvas = {
      classList: {toggle() {}, remove() {}},
      ownerDocument: {createElement: () => ({})},
      setPointerCapture: () => {},
      focus: () => {}
    };
    const ctrl = E.attach({
      ctx,
      canvas: mockCanvas,
      scene: () => built.scene,
      camera: () => ({target: [0, 0, 0], dist: 50, yaw: -90, pitch: 90, fov: 30}),
      selected: () => sel,
      select: ids => { sel = new Set(ids); },
      pickAt: () => ({inst: null, point: null, ray: {o: [0, 0, 50], d: [0, 0, -1]}}),
      rayAt: () => ({o: [0, 0, 50], d: [0, 0, -1]}),
      visibleInst: () => true,
      clipObj: () => null,
      recolor: () => {},
      invalidate: () => {},
      refresh: () => {}, upToDate: () => true,
      hudText: () => {},
      onModeChange: () => {}
    });

    // Without selection: rotate/flip entries have enabled: false (never disabled), separators are "-" (never null)
    assert.equal(ctrl.onContextMenu({clientX: 120, clientY: 240}, [10, 20]), true);
    assert.equal(calls.length, 1);
    const call0 = calls[0];
    assert.deepEqual(call0.opts, {pointer: true}, "popup called with {pointer: true}");
    assert.ok(!call0.entries.includes(null), "context menu never passes null separators");
    assert.ok(call0.entries.includes("-"), "context menu uses '-' separators");
    for (const entry of call0.entries) {
      if (entry === "-") continue;
      assert.equal("disabled" in entry, false, "entry uses enabled, not disabled");
      assert.equal(typeof entry.enabled, "boolean", "entry defines boolean enabled");
    }
    const rotEntry0 = call0.entries.find(e => e !== "-" && e.action === "rotate-ccw");
    assert.equal(rotEntry0.enabled, false, "rotate disabled when nothing selected");
    const snapEntry0 = call0.entries.find(e => e !== "-" && /Snap face/i.test(e.label));
    assert.ok(snapEntry0 && snapEntry0.label.startsWith("Snap face"), "Snap face uses sentence case");

    // With selection: rotate/flip entries enabled
    sel = new Set([r1.id]);
    assert.equal(ctrl.onContextMenu({clientX: 150, clientY: 260}, [10, 20]), true);
    const rotEntry1 = calls[1].entries.find(e => e !== "-" && e.action === "rotate-ccw");
    assert.equal(rotEntry1.enabled, true, "rotate enabled when component selected");
    ctrl.dispose();
  } finally {
    if (prevMenu === undefined) delete globalThis.WaffleContextMenu;
    else globalThis.WaffleContextMenu = prevMenu;
  }
}

// ---- 12. Regression: Folded rigid-flex and Folded STEP preview guard ---------------------
{
  const {project, doc, ctx} = makeBoardFixture();
  const r1 = doc.items.find(i => i.kind === "part" && i.ref === "R1");
  const built = buildWorldScene(project, doc);
  const messages = [];
  ctx.info = msg => messages.push(msg);
  let folded = true, previewing = false;
  let sel = new Set([r1.id]);
  const a0 = r1.angle || 0;
  const mockCanvas = {
    classList: {toggle() {}, remove() {}},
    ownerDocument: {createElement: () => ({})},
    setPointerCapture: () => {},
    focus: () => {}
  };
  ctx.drag = {turn: op => turn(ctx, [...sel], op)};
  const ctrl = E.attach({
    ctx,
    canvas: mockCanvas,
    scene: () => built.scene,
    camera: () => ({target: [0, 0, 0], dist: 50, yaw: -90, pitch: 90, fov: 30}),
    selected: () => sel,
    select: ids => { sel = new Set(ids); },
    pickAt: () => ({inst: null, point: null, ray: {o: [0, 0, 50], d: [0, 0, -1]}}),
    rayAt: () => ({o: [0, 0, 50], d: [0, 0, -1]}),
    visibleInst: () => true,
    clipObj: () => null,
    isFolded: () => folded,
    isPreview: () => previewing,
    recolor: () => {},
    invalidate: () => {},
    refresh: () => {}, upToDate: () => true,
    hudText: () => {},
    onModeChange: () => {}
  });

  // Folded blocks Move, Snap face, Rotate, Flip
  ctrl.command("view3d-move");
  assert.equal(ctrl.mode(), null, "Move blocked when folded");
  ctrl.command("view3d-snap-face");
  assert.equal(ctrl.mode(), null, "Snap face blocked when folded");
  assert.equal(ctrl.command("rotate-ccw"), true, "A refused command is still the 3D view's: the 2D editor must not run it");
  assert.equal(ctrl.command("flip-side"), true, "Flip blocked when folded");
  assert.equal(r1.angle || 0, a0, "angle untouched when folded");
  assert.equal(r1.layer, undefined, "side untouched when folded");
  assert.ok(messages.some(m => /folded/i.test(m)), "clear folded guard message shown");

  // Preview blocks Move, Snap face, Rotate, Flip
  messages.length = 0;
  folded = false; previewing = true;
  ctrl.command("view3d-move");
  assert.equal(ctrl.mode(), null, "Move blocked during STEP preview");
  assert.equal(ctrl.command("rotate"), true, "Rotate blocked during STEP preview");
  assert.ok(messages.some(m => /preview/i.test(m)), "clear preview guard message shown");

  // Flat + live allows editing again
  previewing = false;
  ctrl.command("rotate-ccw");
  assert.equal(r1.angle, ((a0 - 90) % 360 + 360) % 360, "Rotate works when unfolded and live");
  assert.equal(ctrl.command("via"), false, "not a 3D editing command");
  ctrl.dispose();
}

// ---- 13. Regression: Generated-box Z-drag / Z-standoff / Z-snap rejected cleanly ---------
{
  const {project, doc, ctx} = makeBoardFixture();
  const r1 = doc.items.find(i => i.kind === "part" && i.ref === "R1");
  const defR1 = ctx.defsOf().get(r1.def);
  delete r1.model3d; delete r1.bodies3d;
  delete defR1.model3d; delete defR1.footprint.model3d; delete defR1.footprint.bodies3d;
  J.record(project);
  const histBefore = ctx.history.length;

  // setPartStandoff on generated box is rejected with no undo entry
  const zSetRes = E.setPartStandoff(ctx, [r1.id], 2.0);
  assert.equal(zSetRes.ok, false, "standoff on generated box rejected");
  assert.match(zSetRes.message, /3D model|STEP body/i);
  assert.equal(ctx.history.length, histBefore, "no no-op undo entry from standoff");

  // Z-standoff face snap on generated box is rejected
  const built = buildWorldScene(project, doc);
  const r1Inst = built.scene.parts.find(p => p.id === r1.id);
  const boardInst = built.scene.batches.find(b => b.kind === "board").instances[0];
  const srcBot = E.extractPlanarFaces(r1Inst).find(f => f.normal[2] < -0.999);
  const tgtTop = E.extractPlanarFaces(boardInst).find(f => f.normal[2] > 0.999);
  const snapPlan = E.computeFaceSnapTransform(srcBot, tgtTop, {
    doc, project, defs: ctx.defsOf(), item: r1, def: defR1, thickness: built.scene.thickness
  });
  assert.equal(snapPlan.ok, false, "Z-snap on generated box rejected");
  assert.match(snapPlan.message, /3D model|STEP body/i);
  assert.equal(E.applyFaceSnap(ctx, snapPlan, {moved() {}, ended() {}}).ok, false);
  assert.equal(ctx.history.length, histBefore, "no no-op undo entry from generated-box Z-snap");
}

// ---- 14. Regression: bodies3d Case 3 with non-zero b.at / b.angle + bodyModels undo ------
{
  const {project, doc, ctx} = makeBoardFixture();
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  const defU1 = ctx.defsOf().get(u1.def);
  const stepText = boxStep(-3, -2, 0, 3, 2, 4, "TiltedBody3d");
  u1.angle = 25;
  delete u1.model3d; delete u1.bodies3d;
  delete defU1.model3d; delete defU1.footprint.model3d;
  defU1.footprint.bodyModels = [{id: "bm-inline-1", file: "tilted.step", stepText}];
  defU1.footprint.bodies3d = [{
    type: "step",
    layer: "Mechanical 1",
    side: "Top",
    ownerSide: "Top",
    sourceRecord: "cb-1",
    identifier: "TiltedBody3d",
    modelId: "bm-inline-1",
    at: [2.5, -1.25],
    angle: 40,
    dz: 0.6,
    minZ: 0,
    maxZ: 4,
    rotation: [90, 0, 0],
    rings: [[[-3, -2], [3, -2], [3, 2], [-3, 2]]]
  }];
  delete doc.bodyModels;
  J.record(project);

  const built0 = buildWorldScene(project, doc);
  const u1Inst0 = built0.scene.parts.find(p => p.id === u1.id);
  const boardInst = built0.scene.batches.find(b => b.kind === "board").instances[0];
  assert.ok(u1Inst0 && boardInst);

  const tiltedFaces = E.extractPlanarFaces(u1Inst0);
  const sideFace = tiltedFaces.find(f => Math.abs(f.normal[2]) < 1e-3 && Math.abs(f.area - 24) < 0.2);
  const boardTop = E.extractPlanarFaces(boardInst).find(f => f.normal[2] > 0.999);
  assert.ok(sideFace && boardTop, "found tilted bodies3d 24 mm² face");

  const plan = E.computeFaceSnapTransform(sideFace, boardTop, {
    doc, project, defs: ctx.defsOf(), item: u1, def: defU1, thickness: built0.scene.thickness
  }, {mode: "mate", gap: 0});
  assert.equal(plan.ok, true, "bodies3d Case 3 snap succeeded");
  assert.equal(plan.kind, "3d-mate");
  assert.ok(Array.isArray(plan.bodies3d?.[0]?.at), "bodies3d Case 3 computes updated b.at");
  assert.equal(E.applyFaceSnap(ctx, plan, {moved() {}, ended() {}}).ok, true);

  // Rebuild through WaffleSTEP.model + mesh and verify face sits flush on board top!
  const built1 = buildWorldScene(project, doc);
  const u1Inst1 = built1.scene.parts.find(p => p.id === u1.id);
  const seated = E.extractPlanarFaces(u1Inst1).find(f => f.normal[2] < -0.999 && Math.abs(f.area - 24) < 0.2);
  assert.ok(seated, "bodies3d tilted face now points straight down (-Z)");
  near(seated.centroid[2], boardTop.centroid[2], 1e-3, "bodies3d tilted body sits flush on board top");

  // Undo restores BOTH u1.bodies3d AND doc.bodyModels (no leaked inline bodyModels!)
  assert.ok(doc.bodyModels?.some(a => a.id === "bm-inline-1"), "inline bodyModel copied to doc.bodyModels");
  ctx.undo();
  assert.equal(u1.bodies3d, undefined, "undo removed instance bodies3d");
  assert.equal(doc.bodyModels, undefined, "undo cleanly removed copied doc.bodyModels without leaking");
}

// ---- 15. Regression: Format 2 native STEP model ownership preserved across edits & undo --
{
  const {project, doc, ctx} = makeBoardFixture();
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  const defU1 = ctx.defsOf().get(u1.def);
  const nativeModelRef = {mediaType: "model/step", sha256: "a".repeat(64), byteLength: 4321};

  // Case A: def.model3d Format 2 native asset owned by defU1.id
  delete u1.model3d; delete u1.bodies3d;
  delete defU1.footprint.bodies3d; delete defU1.footprint.bodyModels;
  defU1.model3d = {file: "ic-native.step", model: nativeModelRef, flip: "y", offset: [0, 0, 0], rotation: [0, 0, 0]};
  J.record(project);

  const resA = E.setPartStandoff(ctx, [u1.id], 1.25);
  assert.equal(resA.ok, true);
  assert.equal(u1.model3d.model, undefined, "Format 2 native model ref is NOT copied onto part.model3d");
  assert.equal(u1.model3d.file, undefined, "transform-only override omits src.file so library inheritance stays intact");
  assert.equal(u1.model3d.flip, undefined, "transform-only override omits non-overridden flip");
  near(u1.model3d.offset[2], 1.25, 1e-6);

  const modelA = S.model(project, doc, {copper: false, silk: false, deferBodyModels: true, deferNativeModels: true});
  const partA = modelA.parts.find(p => p.id === u1.id);
  assert.ok(partA?.model?.asset, "Format 2 native model resolved in WaffleSTEP.model");
  assert.equal(partA.model.asset.ownerId, defU1.id, "ownerId stays def.id (NOT doc.id) for folder.readModel verification");
  near(partA.model.placement.origin[2], 1.25, 1e-6, "instance Z standoff override applied");

  // Updating defU1.model3d to inline stepText still inherits into transform-only u1.model3d (even with legacy file field):
  const replacedStep = boxStep(-2, -2, 0, 2, 2, 3, "ReplacedIC");
  defU1.model3d = {file: "replaced.step", stepText: replacedStep, flip: "y", offset: [0, 0, 0], rotation: [0, 0, 0]};
  const modelReplaced = S.model(project, doc, {copper: false, silk: false});
  const partReplaced = modelReplaced.parts.find(p => p.id === u1.id);
  assert.ok(partReplaced?.model?.data, "transform-only override inherits updated def.model3d stepText");
  near(partReplaced.model.placement.origin[2], 1.25, 1e-6, "updated def keeps instance Z standoff override");

  // Legacy saved transform-only override that still carries a non-KiCad file name also inherits def.model3d stepText:
  u1.model3d.file = "old-native.step";
  const modelLegacy = S.model(project, doc, {copper: false, silk: false});
  assert.ok(modelLegacy.parts.find(p => p.id === u1.id)?.model?.data,
    "legacy non-KiCad file field on part.model3d does not block def.model3d payload inheritance");

  // External KiCad library path on part.model3d IS treated as ownPayload: the file is asked for by that path.
  u1.model3d.file = "${KICAD8_3DMODEL_DIR}/Package_SO.3dshapes/SOIC-8.step";
  const modelExt = S.model(project, doc, {copper: false, silk: false, deferBodyModels: true, deferNativeModels: true});
  assert.equal(modelExt.parts.find(p => p.id === u1.id)?.model?.asset?.link, "${KICAD8_3DMODEL_DIR}/Package_SO.3dshapes/SOIC-8.step",
    "external KiCad 3D model path on part.model3d is treated as ownPayload");

  // Restore native defU1.model3d and check view3d-edit reads inherited offset/flip from defM3 when part.model3d is partial:
  u1.model3d = {rotation: [0, 0, 90]};
  defU1.model3d = {file: "ic-native.step", model: nativeModelRef, flip: "y", offset: [0, 0, 0.4], rotation: [0, 0, 0]};
  near(E.readPartStandoff(u1, defU1), 0.4, 1e-6, "readPartStandoff merges defM3 offset into transform-only override");
  J.touch(project); J.record(project);

  ctx.undo();
  assert.equal(u1.model3d, undefined, "undo cleanly removed instance model3d override");

  // Case B: def.footprint.bodies3d + Format 2 native def.footprint.bodyModels owned by defU1.id
  delete defU1.model3d;
  delete doc.bodyModels;
  defU1.footprint.bodyModels = [{id: "bm-native-1", file: "native-body.step", model: nativeModelRef}];
  defU1.footprint.bodies3d = [{
    type: "step",
    layer: "Mechanical 1",
    side: "Top",
    ownerSide: "Top",
    sourceRecord: "cb-native",
    identifier: "NativeBody",
    modelId: "bm-native-1",
    at: [0, 0],
    angle: 0,
    dz: 0,
    minZ: 0,
    maxZ: 3,
    rotation: [0, 0, 0],
    rings: [[[-2, -2], [2, -2], [2, 2], [-2, 2]]]
  }];
  J.record(project);

  const resB = E.setPartStandoff(ctx, [u1.id], 0.75);
  assert.equal(resB.ok, true);
  assert.equal(doc.bodyModels, undefined, "Format 2 native bodyModel is NOT copied into doc.bodyModels");
  near(u1.bodies3d[0].dz, 0.75, 1e-6);

  const modelB = S.model(project, doc, {copper: false, silk: false, deferBodyModels: true, deferNativeModels: true});
  const partB = modelB.parts.find(p => p.id === u1.id);
  assert.ok(partB?.model?.asset, "Format 2 native bodyModel resolved via footprint fallback");
  assert.equal(partB.model.asset.ownerId, defU1.id, "bodies3d Format 2 ownerId stays def.id (NOT doc.id)");
  near(partB.model.placement.origin[2], 0.75, 1e-6, "bodies3d Z standoff applied");

  ctx.undo();
  assert.equal(u1.bodies3d, undefined, "undo cleanly removed instance bodies3d");
}

// ---- 16. Regression: pickFace culls back-faces & caches planar faces per instance --------
{
  const {project, doc} = makeBoardFixture();
  const wallStep = boxStep(10, -5, 0, 12, 5, 6, "CullWall");
  const enc = ST.enclosure(wallStep, {name: "CullWall"});
  ST.attach(doc, enc);
  try {
    const built = buildWorldScene(project, doc);
    // Ray starting inside the box at x=11 heading +X toward the back of the x=12 wall (+X normal):
    // without clip, back-face culling rejects the outward +X face when hit from behind!
    const fromInside = E.pickFace(built.scene, [11, 0, 3], [1, 0, 0], {kinds: new Set(["enclosure"])});
    assert.equal(fromInside, null, "pickFace culls back-faces when not clipped");

    // Ray from outside at x=5 heading +X hits the front of the x=10 wall (-X normal), and caches it
    const pick1 = E.pickFace(built.scene, [5, 0, 3], [1, 0, 0], {kinds: new Set(["enclosure"])});
    const pick2 = E.pickFace(built.scene, [5, 0.5, 3], [1, 0, 0], {kinds: new Set(["enclosure"])});
    assert.ok(pick1?.face && pick2?.face);
    assert.equal(pick1.face, pick2.face, "repeated picks on the same planar face reuse cached face object");
  } finally {
    ST.attach(doc, null);
  }
}

// ---- 17. Regression: switchable alternate footprints, colliding bodyModels, same-project Cut & Paste, and BodyModels.placed defaults ----
{
  const {project, doc, ctx} = makeBoardFixture();
  const altStepA = boxStep(-1, -1, 0, 1, 1, 2, "AltA");
  const altStepB = boxStep(-2, -2, 0, 2, 2, 4, "AltB");
  const defSw = {
    id: "def-sw", name: "Switchable", prefix: "U",
    footprint: {name: "FP_A", pads: [], shapes: [], bodies3d: [{type: "step", side: "Top", ownerSide: "Top", layer: "Mechanical 13", identifier: "A", sourceRecord: "", modelId: "m1", at: [0, 0], angle: 0, dz: 0, minZ: 0, maxZ: 2, rotation: [0, 0, 0], rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]}], bodyModels: [{id: "m1", file: "a.step", stepText: altStepA}]},
    footprints: [
      {name: "FP_A", pads: [], shapes: [], bodies3d: [{type: "step", side: "Top", ownerSide: "Top", layer: "Mechanical 13", identifier: "A", sourceRecord: "", modelId: "m1", at: [0, 0], angle: 0, dz: 0, minZ: 0, maxZ: 2, rotation: [0, 0, 0], rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]}], bodyModels: [{id: "m1", file: "a.step", stepText: altStepA}]},
      {name: "FP_B", pads: [], shapes: [], bodies3d: [{type: "step", side: "Top", ownerSide: "Top", layer: "Mechanical 13", identifier: "B", sourceRecord: "", modelId: "m1-alias", at: [0, 0], angle: 0, dz: 0.5, minZ: 0.5, maxZ: 4.5, rotation: [0, 0, 0], rings: [[[-2, -2], [2, -2], [2, 2], [-2, 2]]]}], bodyModels: [{id: "m1", file: "b.step", stepText: altStepB}, {id: "m1-alias", file: "b.step", assetId: "m1"}]}
    ]
  };
  project.library.push(defSw);
  const defs = new Map(project.library.map(d => [d.id, d]));
  // Pre-seed doc.bodyModels with a DIFFERENT asset under colliding id "m1".
  doc.bodyModels = [{id: "m1", file: "existing.step", stepText: altStepA}];
  const uSw = {id: "p-sw", kind: "part", def: defSw.id, footprintName: "FP_B", ref: "U9", value: "SW", x: 10, y: 10, angle: 0, layer: "Top"};
  doc.items.push(uSw);
  J.record(project);

  // readPartStandoff must read FP_B's dz (0.5), not FP_A's (0).
  near(E.readPartStandoff(uSw, defSw, defs), 0.5, 1e-6, "readPartStandoff uses resolved alternate footprint");
  const rSw = E.setPartStandoff(ctx, [uSw.id], 1.5);
  assert.equal(rSw.ok, true);
  assert.equal(uSw.bodies3d[0].identifier, "B", "ensureOwnBodies3d clones alternate footprint FP_B, not default FP_A");
  near(uSw.bodies3d[0].dz, 1.5, 1e-6);
  // Colliding id "m1" must be renamed (e.g. "m1:2") and assetId on "m1-alias" must follow it without overwriting existing "m1".
  assert.equal(doc.bodyModels.find(a => a.id === "m1").file, "existing.step", "existing doc.bodyModels entry preserved");
  const alias = doc.bodyModels.find(a => a.id === uSw.bodies3d[0].modelId);
  assert.ok(alias?.assetId && alias.assetId !== "m1", "colliding asset renamed and alias updated");
  assert.equal(doc.bodyModels.find(a => a.id === alias.assetId)?.stepText, altStepB, "renamed target holds FP_B STEP");

  // Same-project Cut & Paste must preserve Format-2 STEP reference even when the cut part was its sole owner.
  const BM = globalThis.WaffleBodyModels || require("../../app/kernel/model/body-models.js");
  const P2 = A.project("cut-paste-f2"), d2 = P2.documents.find(d => d.kind === "pcb");
  const refObj = {mediaType: "model/step", sha256: "a".repeat(64), byteLength: 123};
  const clipSame = {kind: "pcb", doc: d2.id, cut: true, origin: [0, 0], modelProject: BM.projectToken(P2),
    items: [{id: "cut1", kind: "part", def: "d-cut", ref: "R1", value: "", x: 0, y: 0, angle: 0, layer: "Top", model3d: {file: "r0603.step", model: refObj}}],
    library: [{id: "d-cut", name: "R", prefix: "R", footprint: {name: "0603", pads: [], shapes: []}}]};
  const arrivedSame = BM.arriving(clipSame, P2);
  assert.equal(arrivedSame.left, "", "same-project Cut & Paste keeps Format-2 model reference");
  assert.deepEqual(arrivedSame.source.items[0].model3d.model, refObj);
  const P3 = A.project("other-proj");
  const arrivedOther = BM.arriving(clipSame, P3);
  assert.match(arrivedOther.left, /r0603\.step/, "cross-project paste still strips foreign Format-2 model ref");
  assert.equal(arrivedOther.source.items[0].model3d.model, undefined);

  // WaffleBodyModels.placed handles Top bodies missing at/angle/rings without throwing.
  const placedTop = BM.placed([{type: "step", side: "Top", ownerSide: "Top", modelId: "m1"}], {x: 5, y: 6, angle: 90, layer: "Top"});
  assert.deepEqual(placedTop[0].at, [5, 6]);
  assert.equal(placedTop[0].angle, -90);
  assert.equal(placedTop[0].rings, undefined);
}

// ---- 18. Regression: Format-2 fp.bodyModels ID collision with doc.bodyModels must not shadow footprint asset ----
{
  const {project, doc, ctx} = makeBoardFixture();
  const BM = globalThis.WaffleBodyModels;
  const PB = globalThis.WafflePartBody;
  const docStep = boxStep(-1, -1, 0, 1, 1, 1, "UnrelatedDoc");
  const fpInlineStep = boxStep(-2, -2, 0, 2, 2, 3, "FpInline");
  const fpRef = {mediaType: "model/step", sha256: "f".repeat(64), byteLength: 4321};
  const fpRefMix = {mediaType: "model/step", sha256: "e".repeat(64), byteLength: 4322};
  const bodyRec = (id, modelId) => ({
    type: "step", side: "Top", ownerSide: "Top", layer: "Mechanical 13",
    identifier: id, sourceRecord: "sr-" + id, modelId,
    at: [0, 0], angle: 0, dz: 0, minZ: 0, maxZ: 2, rotation: [0, 0, 0],
    rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]
  });
  // Board already has unrelated doc.bodyModels entries under colliding ids "m1" and "m2".
  doc.bodyModels = [
    {id: "m1", file: "unrelated-board-model.step", stepText: docStep},
    {id: "m2", file: "unrelated-board-m2.step", stepText: docStep}
  ];
  // Pure Format-2 footprint with colliding id "m1".
  const defF2 = {
    id: "def-f2-col", name: "F2Col", prefix: "U",
    footprint: {
      name: "FP_F2", pads: [], shapes: [],
      bodies3d: [bodyRec("Native", "m1")],
      bodyModels: [{id: "m1", file: "fp-native.step", model: fpRef}]
    }
  };
  // Mixed footprint with BOTH colliding Format-2 native "m1" and colliding inline "m2".
  const defMix = {
    id: "def-f2-mix", name: "F2Mix", prefix: "U",
    footprint: {
      name: "FP_MIX", pads: [], shapes: [],
      bodies3d: [bodyRec("MixNative", "m1"), bodyRec("MixInline", "m2")],
      bodyModels: [
        {id: "m1", file: "fp-native-mix.step", model: fpRefMix},
        {id: "m2", file: "fp-inline-mix.step", stepText: fpInlineStep}
      ]
    }
  };
  project.library.push(defF2, defMix);
  const uF2 = {id: "p-f2", kind: "part", def: defF2.id, ref: "U20", value: "", x: 12, y: 12, angle: 0, layer: "Top"};
  const uMix = {id: "p-mix", kind: "part", def: defMix.id, ref: "U21", value: "", x: 24, y: 12, angle: 0, layer: "Top"};
  doc.items.push(uF2, uMix);
  J.record(project);

  // Pure Format-2 standoff edit: doc.bodyModels["m1"] must NOT shadow fp.bodyModels["m1"].
  const rF2 = E.setPartStandoff(ctx, [uF2.id], 0.9);
  assert.equal(rF2.ok, true);
  assert.equal(uF2.bodies3d[0].footprintModel, true, "Format-2 footprint body record is marked footprintModel");
  assert.equal(doc.bodyModels.find(a => a.id === "m1").file, "unrelated-board-model.step", "doc.bodyModels preserved");
  assert.deepEqual(BM.of([uF2], doc), [], "WaffleBodyModels.of ignores footprintModel records on doc");

  const defs = new Map(project.library.map(d => [d.id, d]));
  const files = PB.catalogues();
  const srcF2 = PB.bodySource(project, doc, uF2, defs);
  assert.equal(PB.bodyAsset(srcF2.owners.map(files), uF2.bodies3d[0].modelId)?.asset?.file, "fp-native.step",
    "WafflePartBody.bodyAsset with string modelId resolves fp-native.step (not unrelated doc.bodyModels)");
  assert.equal(PB.bodyAsset(srcF2.owners.map(files), uF2.bodies3d[0])?.asset?.file, "fp-native.step",
    "WafflePartBody.bodyAsset with body record resolves fp-native.step");

  // Second standoff edit preserves footprintModel tag.
  const rF2b = E.setPartStandoff(ctx, [uF2.id], 1.25);
  assert.equal(rF2b.ok, true);
  assert.equal(uF2.bodies3d[0].footprintModel, true, "subsequent standoff edit preserves footprintModel");

  // Mixed footprint standoff edit: inline "m2" renamed onto doc.bodyModels, native "m1" stays on fp.bodyModels unshadowed.
  const rMix = E.setPartStandoff(ctx, [uMix.id], 1.1);
  assert.equal(rMix.ok, true);
  assert.equal(uMix.bodies3d[0].footprintModel, true);
  assert.equal(uMix.bodies3d[1].footprintModel, undefined);
  assert.notEqual(uMix.bodies3d[1].modelId, "m2", "colliding inline m2 renamed on doc.bodyModels");

  // Schema validation accepts footprintModel: true cleanly (0.8.9-compatible optional boolean).
  A.validate(project);

  // WaffleSTEP.model resolves both pure and mixed parts to their true assets and ownerIds.
  const modelCol = S.model(project, doc, {copper: false, silk: false, deferBodyModels: true, deferNativeModels: true});
  const partF2 = modelCol.parts.find(p => p.id === uF2.id);
  assert.equal(partF2?.model?.asset?.file, "fp-native.step");
  assert.equal(partF2?.model?.asset?.ownerId, defF2.id);
  const partsMix = modelCol.parts.filter(p => p.id === uMix.id);
  assert.equal(partsMix.length, 2);
  const mixNative = partsMix.find(p => p.bodyName === "MixNative");
  const mixInline = partsMix.find(p => p.bodyName === "MixInline");
  assert.equal(mixNative?.model?.asset?.file, "fp-native-mix.step");
  assert.equal(mixNative?.model?.asset?.ownerId, defMix.id);
  assert.equal(mixInline?.model?.asset?.file, "fp-inline-mix.step");
  assert.equal(mixInline?.model?.asset?.ownerId, undefined, "inline asset stays inline without native ownerId");
}

// What a suggestion makes of a board stands where it stands once applied: a part that goes to the other side with its body, a new
// part, and a trace of what left (view3d-draft.js).
function checkDraft() {
  const project = WaffleParts.example(), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map(project.library.map(d => [d.id, d]));
  const meshed = board => S.mesh(S.model({...project, documents: [board]}, board, {components: true, copper: false, silk: false, holes: false, vias: false, deferBodyModels: true, deferNativeModels: true}), {tolerance: .02});
  const from = doc.items.find(i => i.ref === "C1"), gone = doc.items.find(i => i.ref === "R1").id;
  const to = {...from, x: from.x + 4, y: from.y - 3, angle: 90, layer: "Bottom"}, added = {...from, id: "new", ref: "C9", x: from.x + 8};
  const applied = {...doc, items: [...doc.items.filter(i => i.id !== gone).map(i => i === from ? to : i), added]};
  const now = meshed(doc).parts;
  const box = p => { const at = [], m = p.matrix; for (let i = 0; i < p.positions.length; i += 3) at.push([0, 1, 2].map(r => m[r] * p.positions[i] + m[4 + r] * p.positions[i + 1] + m[8 + r] * p.positions[i + 2] + m[12 + r])); return [0, 1, 2].flatMap(r => [Math.min(...at.map(q => q[r])), Math.max(...at.map(q => q[r]))]); };
  const draft = {items: [to, added], added: [added], moved: [{from, to}], gone: [gone], defs}, take = done => globalThis.WaffleView3DDraft.parts(now, project, doc, draft, WaffleSTEP.model(project, doc).board.thickness, done);
  return new Promise((done, fail) => take(error => error ? fail(error) : done())).then(() => {
    const drawn = take(), made = id => drawn.find(p => p.kind === "component" && p.id === id && p.draft === "made"), real = id => meshed(applied).parts.find(p => p.kind === "component" && p.id === id);
    for (const id of [from.id, "new"]) vnear(box(made(id)), box(real(id)), 1e-3, "drafted " + id);
    assert.equal(made(from.id).side, "Bottom");
    assert.deepEqual(drawn.filter(p => p.draft === "gone").map(p => p.id).sort(), [from.id, gone].sort());
  });
}

require("../support/async-suite.cjs")(() => checkDraft().then(() => console.log("PASS view3d-edit: ray-plane move, grid snap, rotate, flip, STEP face extraction, face mating, Format 2 safety, a suggestion in 3D, and guards.")));
