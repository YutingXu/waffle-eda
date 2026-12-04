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
  "mcad-step", "view3d", "view3d-edit"
]) require(appFile(m + ".js"));
require("../support/3d-geometry.cjs");

const A = Waffle;
const S = WaffleSTEP;
const SI = WaffleSTEPImport;
const V = Waffle3D;
const E = WaffleView3DEdit;
const U = WaffleUndoStore;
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
  U.record(project);

  const defsOf = () => new Map(project.library.map(d => [d.id, d]));
  const ctx = {
    project,
    doc,
    document: () => project.documents.find(d => d.id === doc.id),
    currentProject: () => project,
    defsOf,
    info: () => {},
    edit(fn, label, touchedFn) {
      const before = U.mark(project, {current: doc.id});
      U.duringEdit(fn);
      U.checkpoint(history, future, before, label);
      U.record(project, typeof touchedFn === "function" ? touchedFn() : undefined);
      return true;
    },
    undo() {
      const cur = U.mark(project, {current: doc.id});
      const restored = U.jump(history, future, cur, -1);
      if (restored) { U.touch(project); U.record(project); }
      return restored;
    },
    redo() {
      const cur = U.mark(project, {current: doc.id});
      const restored = U.jump(history, future, cur, 1);
      if (restored) { U.touch(project); U.record(project); }
      return restored;
    },
    history,
    future
  };
  return {project, doc, ctx};
}

function buildWorldScene(project, doc) {
  const model = S.model(project, doc, {copper: false, silk: false});
  const meshed = S.mesh(model, {tolerance: 0.02, modelMesh: text => SI.ensure(text)});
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
  const plane = E.boardPlane("Top", 1.6);
  const hit = E.rayPlaneIntersect(eye, d, plane.origin, plane.normal);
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

// ---- 2. 3D Move plan (Y-up -> Y-down, grid snap, Alt free, multi-part, undo/redo) --------
{
  const {project, doc, ctx} = makeBoardFixture();
  const r1 = doc.items.find(i => i.kind === "part" && i.ref === "R1");
  const c1 = doc.items.find(i => i.kind === "part" && i.ref === "C1");
  assert.ok(r1 && c1, "fixture has R1 and C1");
  const origR1 = [r1.x, r1.y], origC1 = [c1.x, c1.y];

  // Move in 3D: +2.3 mm in +X_3d and +1.7 mm in +Y_3d -> PCB (+2.3, -1.7), snapped to 0.5 mm grid
  const planSnapped = E.computeMovePlan(doc, ctx.defsOf(), [r1.id, c1.id], [0, 0, 1.6], [2.3, 1.7, 1.6], {anchorId: r1.id});
  near(planSnapped.items[0].toX % 0.5, 0, 1e-6, "anchor X snapped to 0.5 mm grid");
  near(planSnapped.items[0].toY % 0.5, 0, 1e-6, "anchor Y snapped to 0.5 mm grid");
  // Relative spacing preserved across multi-selection
  near(planSnapped.items[1].toX - planSnapped.items[0].toX, origC1[0] - origR1[0], 1e-6, "multi-select X spacing preserved");
  near(planSnapped.items[1].toY - planSnapped.items[0].toY, origC1[1] - origR1[1], 1e-6, "multi-select Y spacing preserved");

  // Free move (Alt override) preserves exact sub-grid delta with Y-up -> Y-down conversion
  const planFree = E.computeMovePlan(doc, ctx.defsOf(), [r1.id], [10, -5, 1.6], [11.37, -3.22, 1.6], {free: true});
  near(planFree.dx, 1.37, 1e-6);
  near(planFree.dy, -1.78, 1e-6, "3D +Y movement decreases 2D PCB Y");

  // Commit move undoably and verify 3D scene + Undo/Redo sync
  const res = E.moveParts(ctx, [r1.id, c1.id], planSnapped.dx, planSnapped.dy);
  assert.equal(res.ok, true);
  near(r1.x, planSnapped.items[0].toX, 1e-6);
  near(r1.y, planSnapped.items[0].toY, 1e-6);
  const movedScene = buildWorldScene(project, doc).scene;
  const movedInst = movedScene.parts.find(p => p.id === r1.id);
  near(movedInst.matrix[12], r1.x, 1e-5, "3D instance X matches moved PCB X");
  near(movedInst.matrix[13], -r1.y, 1e-5, "3D instance Y matches -moved PCB Y");

  // Undo reverts both parts and 3D scene
  ctx.undo();
  near(r1.x, origR1[0], 1e-6, "undo restored R1.x");
  near(r1.y, origR1[1], 1e-6, "undo restored R1.y");
  near(c1.x, origC1[0], 1e-6, "undo restored C1.x");
  near(c1.y, origC1[1], 1e-6, "undo restored C1.y");

  // Redo re-applies move
  ctx.redo();
  near(r1.x, planSnapped.items[0].toX, 1e-6, "redo re-applied R1.x");

  // Locked part cannot be moved
  r1.locked = true;
  const lockedRes = E.moveParts(ctx, [r1.id], 5, 0);
  assert.equal(lockedRes.ok, false);
  assert.equal(lockedRes.locked, true);
  delete r1.locked;
}

// ---- 3. 3D Rotate (90 deg CCW/CW, arbitrary angle, multi-part centroid, undo/redo) -------
{
  const {project, doc, ctx} = makeBoardFixture();
  const r1 = doc.items.find(i => i.kind === "part" && i.ref === "R1");
  const c1 = doc.items.find(i => i.kind === "part" && i.ref === "C1");
  const a0 = r1.angle || 0;

  // 90° CCW (-90)
  assert.equal(E.rotateParts(ctx, [r1.id], -90).ok, true);
  near(r1.angle, ((a0 - 90) % 360 + 360) % 360, 1e-4, "Space rotates 90 CCW");

  // Verify 3D matrix matches rotated angle (theta = -angle * D2R)
  const sc1 = buildWorldScene(project, doc).scene;
  const inst1 = sc1.parts.find(p => p.id === r1.id);
  const theta = -r1.angle * Math.PI / 180;
  near(inst1.matrix[0], Math.cos(theta), 1e-5, "3D matrix cos(theta)");
  near(inst1.matrix[1], Math.sin(theta), 1e-5, "3D matrix sin(theta)");

  // Arbitrary custom angle (+37.5°)
  assert.equal(E.rotateParts(ctx, [r1.id], 37.5).ok, true);
  near(r1.angle, ((a0 - 90 + 37.5) % 360 + 360) % 360, 1e-4, "arbitrary angle rotation");

  // Undo twice returns to original angle
  ctx.undo();
  ctx.undo();
  near(r1.angle || 0, a0, 1e-4, "undo restored original angle");

  // Multi-part rotation about selection centroid: 4 x 90° restores exact original positions
  const p0 = [[r1.x, r1.y, r1.angle || 0], [c1.x, c1.y, c1.angle || 0]];
  for (let k = 0; k < 4; k++) {
    assert.equal(E.rotateParts(ctx, [r1.id, c1.id], 90, {about: "center"}).ok, true);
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
  const flipRes = E.flipParts(ctx, [u1.id]);
  assert.equal(flipRes.ok, true);
  assert.equal(u1.layer, "Bottom");
  assert.notEqual(u1.def, origDef, "mirrored counterpart footprint definition assigned");
  const flippedDef = ctx.defsOf().get(u1.def);
  assert.equal(flippedDef.mirrorOf, origDef, "mirrored definition points back to original");
  assert.ok(flippedDef.footprint.pads.some(p => WafflePCBAppearance.padLayer(u1, p) === "Bottom"), "SMD pads mirrored to Bottom");

  const botScene = buildWorldScene(project, doc);
  const u1Bot = botScene.scene.parts.find(p => p.id === u1.id);
  assert.equal(u1Bot.side, "Bottom");
  assert.ok(u1Bot.box[5] <= 0.01 && u1Bot.box[2] < 0, "Bottom part hangs below z = 0");

  // Flipping back restores Top side and original definition
  assert.equal(E.flipParts(ctx, [u1.id]).ok, true);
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
  U.record(project);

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

  const applied = E.applyFaceSnap(ctx, snapPlan);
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
  assert.equal(E.applyFaceSnap(ctx, gapPlan).ok, true);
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
    assert.equal(E.applyFaceSnap(ctx, matePlan).ok, true);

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
    assert.equal(E.applyFaceSnap(ctx, flushPlan).ok, true);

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

  assert.equal(E.applyFaceSnap(ctx, tiltPlan).ok, true);

  // Rebuild 3D scene through WaffleSTEP.model + WaffleSTEP.mesh and verify the mated face now sits flat on the board top!
  const built1 = buildWorldScene(project, doc);
  const u1Inst1 = built1.scene.parts.find(p => p.id === u1.id);
  const afterFaces = E.extractPlanarFaces(u1Inst1);
  const seatedFace = afterFaces.find(f => f.normal[2] < -0.999 && Math.abs(f.area - 24) < 0.2);
  assert.ok(seatedFace, "tilted 24 mm² face now points straight down (-Z)");
  near(seatedFace.centroid[2], boardTop.centroid[2], 1e-3, "tilted STEP model now sits flush on board top");

  // Repeat on Bottom side!
  assert.equal(E.flipParts(ctx, [u1.id]).ok, true);
  u1.model3d = {stepText: stepPart, offset: [0, 0, 0.7], rotation: [0, 90, 0]};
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
  assert.equal(E.applyFaceSnap(ctx, botPlan).ok, true);

  const builtBot1 = buildWorldScene(project, doc);
  const botSeated = E.extractPlanarFaces(builtBot1.scene.parts.find(p => p.id === u1.id))
    .find(f => f.normal[2] > 0.999 && Math.abs(f.area - 24) < 0.2);
  assert.ok(botSeated, "bottom tilted face now points straight up (+Z) against board bottom");
  near(botSeated.centroid[2], boardBot.centroid[2], 1e-3, "bottom tilted STEP model sits flush on board bottom");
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
    refresh: () => {},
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

  // Rotate and Flip commands execute through controller
  const aBefore = r1.angle || 0;
  assert.equal(ctrl.command("rotate-ccw"), true);
  near(r1.angle, ((aBefore - 90) % 360 + 360) % 360, 1e-4);
  assert.equal(ctrl.command("flip-side"), true);
  assert.equal(r1.layer, "Bottom");

  ctrl.dispose();
}

console.log("PASS view3d-edit: ray-plane move, grid snap, rotate, flip, STEP face extraction, and face-to-face mating.");
