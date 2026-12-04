"use strict";
// Real STEP geometry collision checks (BVH + exact tri-tri intersection & distance +
// penetration depth), folded rigid-flex enclosure checks (components + folded board against
// non-convex STEP enclosures), and Batch DRC integration (with componentClearance rules,
// standalone embedded/attached enclosure checks, and WaffleDRCWorker).
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "parts", "pcb-appearance", "pcb-pours", "altium-rules", "pcb-draw",
  "component-classes", "query", "rules", "stackup", "board-shape", "rigid-flex",
  "zip", "fab-outputs", "step-export", "flex-fold", "step-import", "collision-3d",
  "pcb-edit", "mcad-xml", "mcad", "mcad-idx", "mcad-step",
  "drc", "drc-fixes", "drc-online", "drc-worker"
]) require(appFile(m + ".js"));

const A = Waffle, S = WaffleSTEP, C = WaffleCollision3D, ST = WaffleStackup, RF = WaffleRigidFlex;
const R = WaffleRules, MCST = WaffleMCADStep, DRC = WaffleDRC;
const near = (a, b, e = 1e-3, msg = "") => assert.ok(Math.abs(a - b) <= e, (msg ? msg + ": " : "") + a + " vs " + b);
const L = (a, b) => ({a, b});
const loopFromPts = pts => pts.map((p, i) => L(p, pts[(i + 1) % pts.length]));
const rectLoop = (x0, y0, x1, y1, ccw = true) => {
  const P = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  return loopFromPts(ccw ? P : P.slice().reverse());
};

// Build a valid ISO 10303-21 STEP string from an array of {name, loops, z0, z1} prisms.
function makeStepSolids(name, prisms) {
  const doc = {id: "s", kind: "pcb", name, grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []};
  const m = S.model({name, documents: [doc], library: []}, "s", {components: false});
  m.name = name;
  m.board.bodies = prisms.map((p, i) => ({name: p.name || ("Solid" + i), prism: {loops: p.loops, z0: p.z0, z1: p.z1}}));
  m.parts = []; m.layers = [];
  return S.step(m, {deterministic: true});
}

// L-shaped STEP solid in local part coords: 10x10 mm outer [-5..5, -5..5],
// with a 6x6 mm open cutout in the (+X, +Y) quadrant [-1..5, -1..5] (Y up).
// Solid arms: X in [-5..-1], Y in [-5..5] AND X in [-1..5], Y in [-5..-1]; height Z in [0..4].
const L_BRACKET_STEP = makeStepSolids("LBracket", [{
  name: "LBody",
  loops: [loopFromPts([[-5, -5], [5, -5], [5, -1], [-1, -1], [-1, 5], [-5, 5]])],
  z0: 0, z1: 4
}]);

// 3D overhang / bridge STEP solid: two posts on left/right (X in [-6..-4] and [4..6])
// supporting a top bridge at Z in [4..6], leaving a 4 mm tall open tunnel underneath (X in [-4..4], Z in [0..4]).
const BRIDGE_STEP = makeStepSolids("Bridge", [
  {name: "LeftPost", loops: [rectLoop(-6, -3, -4, 3)], z0: 0, z1: 4},
  {name: "RightPost", loops: [rectLoop(4, -3, 6, 3)], z0: 0, z1: 4},
  {name: "TopDeck", loops: [rectLoop(-6, -3, 6, 3)], z0: 4, z1: 6}
]);

// Simple rectangular STEP cube solid: w x h x height centred in XY, Z in [0..height].
const cubeStep = (w, h, height, name = "Cube") => makeStepSolids(name, [{
  name, loops: [rectLoop(-w / 2, -h / 2, w / 2, h / 2)], z0: 0, z1: height
}]);

const stepDef = (id, stepText, offset = [0, 0, 0]) => ({
  id, name: id, prefix: "U",
  footprint: {
    name: id,
    pads: [{number: "1", x: 0, y: 0, w: 0.8, h: 0.8}],
    model3d: {stepText, offset, rotation: [0, 0, 0]}
  }
});

const boxDef = (id, w, h, height) => ({
  id, name: id, prefix: "U",
  footprint: {
    name: id,
    pads: [{number: "1", x: -w / 2 + 0.3, y: 0, w: 0.5, h: 0.5}, {number: "2", x: w / 2 - 0.3, y: 0, w: 0.5, h: 0.5}],
    shapes: [{kind: "path", layer: "Mechanical 13", closed: true, points: [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]]}],
    height
  }
});

function makeFlatBoard(items, lib) {
  const doc = A.sheet("pcb", "Board");
  doc.outline = [[0, 0], [80, 0], [80, 60], [0, 60]];
  doc.items.push(...items.map((it, k) => ({id: "p" + k, kind: "part", ref: it.ref || ("U" + (k + 1)), angle: 0, ...it})));
  const defs = new Map(lib.map(d => [d.id, d]));
  const project = {name: "StepCollisionTest", documents: [doc], library: lib};
  return {doc, defs, project};
}

function makeRigidFlexBoard(angle, items, lib, bendX = 50, radius = 2) {
  const doc = A.sheet("pcb", "RigidFlex");
  doc.outline = [[0, 0], [100, 0], [100, 30], [0, 30]];
  const st = ST.preset(4); delete st.derived;
  const cu = st.layers.filter(ST.isCopper);
  st.substacks = [{id: "flex", name: "Flex", flex: true, layers: ST.flexLayers(["Top", "Bottom"], cu)}];
  doc.stackup = JSON.parse(JSON.stringify(st));
  ST.splitRegion(doc, {a: [35, -1], b: [35, 31]});
  ST.splitRegion(doc, {a: [70, -1], b: [70, 31]});
  ST.assignStack(doc, RF.regions(doc).find(g => RF.geometry.inside([50, 15], g.points)).id, "flex");
  RF.addBend(doc, {a: [bendX, 0], b: [bendX, 30], angle, radius, name: "B1"});
  doc.items.push(...items.map((it, k) => ({id: "p" + k, kind: "part", ref: it.ref || ("U" + (k + 1)), angle: 0, ...it})));
  const defs = new Map(lib.map(d => [d.id, d]));
  const project = {name: "FlexStepTest", documents: [doc], library: lib};
  return {doc, defs, project};
}

// ============================================================================
// 1. BVH + exact triangle-triangle primitives (distance, intersection, penetration)
// ============================================================================
{
  const makeBoxTris = (x0, y0, z0, x1, y1, z1) => {
    const step = makeStepSolids("B", [{name: "B", loops: [rectLoop(x0, y0, x1, y1)], z0, z1}]);
    const res = WaffleSTEPImport.ensure(step);
    let n = 0; for (const p of res.parts) n += p.indices.length / 3;
    const T = new Float64Array(n * 9); let o = 0;
    for (const p of res.parts) for (let i = 0; i < p.indices.length; i++) {
      const v = p.indices[i] * 3; T[o++] = p.positions[v]; T[o++] = p.positions[v + 1]; T[o++] = p.positions[v + 2];
    }
    return C.buildBVH(T, [[(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2]]);
  };
  // Separated by exactly 1.25 mm along X.
  const b1 = makeBoxTris(0, 0, 0, 4, 4, 4), b2 = makeBoxTris(5.25, 0, 0, 9.25, 4, 4);
  const dSep = C.bvhMeshDistance(b1, b2, 2);
  assert.ok(dSep && !dSep.hit);
  near(dSep.d, 1.25, 1e-6, "exact separated box distance");
  near(dSep.pA[0], 4, 1e-6, "closest point on A");
  near(dSep.pB[0], 5.25, 1e-6, "closest point on B");

  // Overlapping by 0.5 mm along X -> penetration depth === 0.5 mm.
  const b3 = makeBoxTris(3.5, 0, 0, 7.5, 4, 4);
  const dPen = C.bvhMeshDistance(b1, b3, 1);
  assert.ok(dPen && dPen.hit && dPen.d === 0);
  near(dPen.penetration, 0.5, 1e-4, "exact 0.5 mm penetration depth");

  // Crossed beams overlapping by 0.4 mm in Z (no vertex of either beam inside the other!).
  const beamA = makeBoxTris(0, 4, 0, 10, 6, 2);
  const beamB = makeBoxTris(4, 0, 1.6, 6, 10, 3.6);
  const dCross = C.bvhMeshDistance(beamA, beamB, 1);
  assert.ok(dCross && dCross.hit && dCross.d === 0, "crossed beams collide");
  near(dCross.penetration, 0.4, 1e-4, "crossed beams penetration depth");

  // Complete containment (small cube inside big cube, no surface triangles intersect).
  const big = makeBoxTris(0, 0, 0, 10, 10, 10), small = makeBoxTris(3, 3, 3, 5, 5, 5);
  const dIn = C.bvhMeshDistance(small, big, 1);
  assert.ok(dIn && dIn.hit && dIn.contained === "a-in-b", "containment detected via dual-ray BVH");
  assert.ok(dIn.penetration >= 3 - 1e-4, "containment penetration >= distance to nearest wall");
}

// ============================================================================
// 2. Concave L-shaped STEP mesh: overlapping AABBs with NO real collision!
// ============================================================================
{
  const lib = [
    stepDef("L", L_BRACKET_STEP),
    stepDef("cube4", cubeStep(4, 4, 3, "Cube4")),
    boxDef("gen4", 4, 4, 3)
  ];
  // L-bracket at (30, 30) -> world Y = -30.
  // Its inner cutout in local coords (Y up) is X in [-1..5], Y in [-1..5], so world X in [29..35], world Y in [-31..-25] -> board Y in [25..31].
  // Place U2 (4x4 mm) at board (32, 28) -> world (32, -28), spanning world X [30..34], world Y [-30..-26].
  // Exact horizontal gap to L's inner walls (world X=29 and world Y=-31) is 1.0 mm!
  // Meanwhile L's AABB is world X [25..35], world Y [-35..-25], completely containing U2's XY AABB!
  for (const neighborDef of ["cube4", "gen4"]) {
    const {doc, defs, project} = makeFlatBoard([
      {def: "L", ref: "U1", x: 30, y: 30},
      {def: neighborDef, ref: "U2", x: 32, y: 28}
    ], lib);

    // Bounding-box mode MUST report a false-positive collision (proving AABBs overlap).
    const boxRes = C.check(doc, defs, {gap: 0.25, vertical: 0.25, mode: "boxes", project});
    assert.equal(boxRes.findings.length, 1, "AABB boxes overlap for " + neighborDef);
    assert.equal(boxRes.findings[0].kind, "collision");

    // Real STEP mesh mode: 0 findings when required clearance is 0.5 mm (< 1.0 mm actual gap).
    const stepClear = C.check(doc, defs, {gap: 0.5, vertical: 0.5, project});
    assert.equal(stepClear.findings.length, 0, "real STEP mesh clears inside L-notch (" + neighborDef + ")");
    assert.ok(stepClear.stats.mesh >= 1, "mesh BVH narrowphase ran");

    // Real STEP mesh mode: exact 1.0 mm clearance violation when required clearance is 1.5 mm.
    const stepClose = C.check(doc, defs, {gap: 1.5, vertical: 1.5, project});
    assert.equal(stepClose.findings.length, 1, "detects exact 1.0 mm clearance violation");
    const f = stepClose.findings[0];
    assert.equal(f.geometry, "step");
    near(f.actual, 1.0, 1e-3, "exact L-notch clearance distance");
    assert.ok(f.at3d && f.otherAt3d, "exact 3D closest points reported");
    near(Math.hypot(f.at3d[0] - f.otherAt3d[0], f.at3d[1] - f.otherAt3d[1], f.at3d[2] - f.otherAt3d[2]), 1.0, 1e-3, "distance between at3d and otherAt3d matches actual");
  }

  // Real STEP collision + exact penetration depth: shift U2 left by 1.6 mm so it penetrates the X=-1 wall by 0.6 mm.
  // U2 at board (30.4, 28) -> world X [28.4..32.4] vs L's vertical arm X [25..29] -> 0.6 mm penetration!
  const {doc, defs, project} = makeFlatBoard([
    {def: "L", ref: "U1", x: 30, y: 30},
    {def: "cube4", ref: "U2", x: 30.4, y: 28}
  ], lib);
  const hitRes = C.check(doc, defs, {gap: 0.25, vertical: 0.25, project});
  assert.equal(hitRes.findings.length, 1);
  const hf = hitRes.findings[0];
  assert.equal(hf.kind, "collision");
  assert.equal(hf.actual, 0);
  assert.equal(hf.geometry, "step");
  near(hf.penetration, 0.6, 1e-3, "exact STEP penetration depth");
  assert.ok(hf.at3d[0] >= 28.3 && hf.at3d[0] <= 29.1, "contact point X lies in overlap zone: " + hf.at3d[0]);
}

// ============================================================================
// 3. 3D Overhang / Bridge STEP mesh: short part cleanly underneath overhang!
// ============================================================================
{
  const lib = [
    stepDef("bridge", BRIDGE_STEP),
    stepDef("low", cubeStep(4, 3, 2, "LowPart"))
  ];
  // Bridge at (40, 30) has open tunnel X in [36..44], Z_local in [0..4].
  // LowPart (4x3x2) at (40, 30) occupies X in [38..42], Z_local in [0..2]:
  // Clears posts horizontally by 2.0 mm and clears bridge deck vertically by 2.0 mm!
  const {doc, defs, project} = makeFlatBoard([
    {def: "bridge", ref: "J1", x: 40, y: 30},
    {def: "low", ref: "U2", x: 40, y: 30}
  ], lib);

  // Bounding boxes report a false collision.
  assert.equal(C.check(doc, defs, {gap: 0.25, vertical: 0.25, mode: "boxes", project}).findings.length, 1);
  // Real STEP mesh clears cleanly at 0.5 mm!
  assert.equal(C.check(doc, defs, {gap: 0.5, vertical: 0.5, project}).findings.length, 0, "part under bridge overhang clears");
  // At 2.5 mm required clearance, detects exact 2.0 mm clearance!
  const r25 = C.check(doc, defs, {gap: 2.5, vertical: 2.5, project});
  assert.equal(r25.findings.length, 1);
  near(r25.findings[0].actual, 2.0, 1e-3, "exact 2.0 mm tunnel clearance");
}

// ============================================================================
// 4. Folded rigid-flex STEP self-collision across folded arms (clear flat, collides folded!)
// ============================================================================
{
  const lib = [
    stepDef("L", L_BRACKET_STEP),
    stepDef("tallCube", cubeStep(3, 3, 3, "TallCube"))
  ];
  // 180° fold at x=50, radius=2: board folds back over itself so far-arm parts come face-to-face with fixed-arm parts.
  // Place L-bracket at fixed arm (15, 15) and TallCube on far arm (85, 15) -> folds directly over (15, 15)!
  // Wait: compute exact folded X of (85, 15) vs (15, 15):
  // Let's inspect folded world position of a probe part at (85, 15) first so we test both notch-fit and arm-hit accurately!
  const probe = makeRigidFlexBoard(180, [
    {def: "L", ref: "UA", x: 15, y: 15},
    {def: "tallCube", ref: "UB", x: 85, y: 15}
  ], lib);
  const foldedB = C.bodies(probe.doc, probe.defs, {t: 1, project: probe.project});
  const ubBox = foldedB.list.find(b => b.ref === "UB").box;
  const ubCenterX = (ubBox[0] + ubBox[3]) / 2;
  // Place L-bracket at fixed arm so its cutout (+X, +Y in world, i.e. board X > xA - 1, board Y < yA + 1) surrounds ubCenterX!
  // L-bracket at (ubCenterX - 2, 17):
  //   - L solid vertical arm: world X in [ubCenterX-7 .. ubCenterX-3]
  //   - L solid horizontal arm: world Y in [-22 .. -18]
  //   - L cutout: world X in [ubCenterX-3 .. ubCenterX+3], world Y in [-18 .. -12]
  //   - UB (3x3 mm) at (85, 15) folds to world X in [ubCenterX-1.5 .. ubCenterX+1.5], world Y in [-16.5 .. -13.5]!
  //   -> UB fits cleanly inside UA's L-cutout with 1.5 mm clearance!
  {
    const {doc, defs, project} = makeRigidFlexBoard(180, [
      {def: "L", ref: "UA", x: ubCenterX - 2, y: 17},
      {def: "tallCube", ref: "UB", x: 85, y: 15}
    ], lib);
    assert.equal(C.check(doc, defs, {gap: 0.25, vertical: 0.25, t: 0, project}).findings.length, 0, "flat clear");
    // Box mode falsely collides when folded because AABBs overlap!
    const boxFold = C.check(doc, defs, {gap: 0.25, vertical: 0.25, t: 1, mode: "boxes", board: false, project});
    assert.ok(boxFold.findings.some(f => f.a.ref === "UA" && f.b?.ref === "UB" || f.a.ref === "UB" && f.b?.ref === "UA"),
      "folded box mode reports false positive when UB fits in UA's L-notch");
    // Real STEP mesh clears cleanly when folded!
    const stepFold = C.check(doc, defs, {gap: 0.25, vertical: 0.25, t: 1, board: false, project});
    assert.equal(stepFold.findings.length, 0, "folded STEP meshes clear inside L-notch!");
  }
  // Now shift UA so UB hits UA's solid vertical arm when folded 180° (still completely clear when flat!).
  {
    const {doc, defs, project} = makeRigidFlexBoard(180, [
      {def: "L", ref: "UA", x: ubCenterX + 3, y: 15},
      {def: "tallCube", ref: "UB", x: 85, y: 15}
    ], lib);
    assert.equal(C.check(doc, defs, {gap: 0.25, vertical: 0.25, t: 0, project}).findings.length, 0, "flat clear");
    const hitFold = C.check(doc, defs, {gap: 0.25, vertical: 0.25, t: 1, board: false, project});
    assert.equal(hitFold.folded, true);
    assert.equal(hitFold.findings.length, 1, "folded STEP arms collide");
    assert.equal(hitFold.findings[0].kind, "collision");
    assert.equal(hitFold.findings[0].geometry, "step");
    assert.ok(hitFold.findings[0].penetration > 0.1, "real folded penetration depth > 0: " + hitFold.findings[0].penetration);
  }
}

// ============================================================================
// 5. Folded rigid-flex enclosure checks & non-convex enclosure cutout window
// ============================================================================
{
  // Enclosure with a lid at z = 12..13 mm (clear when flat at z <= 4 mm, hit when 90° folded arm rises to z > 30 mm!).
  const LID_ENC_STEP = makeStepSolids("Housing", [
    {name: "Floor", loops: [rectLoop(-5, -35, 105, 5)], z0: -4, z1: -3},
    {name: "Lid", loops: [rectLoop(-5, -35, 105, 5)], z0: 12, z1: 13}
  ]);
  const enc = MCST.enclosure(LID_ENC_STEP, {name: "housing.step"});
  const lib = [stepDef("sPart", cubeStep(6, 6, 2, "SPart"))];
  const {doc, defs, project} = makeRigidFlexBoard(90, [
    {def: "sPart", ref: "U_FIXED", x: 15, y: 15},
    {def: "sPart", ref: "U_FOLDED", x: 85, y: 15}
  ], lib);

  // Flat (t = 0): everything is below z = 4 mm, clears lid at z = 12 mm by > 8 mm!
  const flatEnc = MCST.clearance(project, doc, enc, {gap: 0.5, t: 0});
  assert.equal(flatEnc.folded, false);
  assert.deepEqual(flatEnc.findings, [], "flat board and components clear enclosure");

  // Slight fold (t = 0.1): arm lifts only slightly, still clears lid at z = 12 mm.
  const partialEnc = MCST.clearance(project, doc, enc, {gap: 0.5, t: 0.1});
  assert.equal(partialEnc.folded, true);
  assert.equal(partialEnc.findings.length, 0, "10% fold still clears lid");

  // Full 90° fold (t = 1): folded board and U_FOLDED shoot past z = 12 mm -> collide with lid!
  const foldedEnc = MCST.clearance(project, doc, enc, {gap: 0.5, t: 1});
  assert.equal(foldedEnc.folded, true);
  assert.equal(foldedEnc.t, 1);
  assert.ok(foldedEnc.findings.some(f => f.board && f.kind === "collision" && f.folded),
    "folded board collision with enclosure lid detected: " + JSON.stringify(foldedEnc.findings));
  // Make U_FOLDED straddle z = 12 mm (at board x = 58 -> ~10 mm up along the 90° arm, so U_FOLDED hits z = 12 mm directly!).
  doc.items.find(i => i.ref === "U_FOLDED").x = 60;
  const foldedHitComp = MCST.clearance(project, doc, enc, {gap: 0.5, t: 1});
  const compHit = foldedHitComp.findings.find(f => f.ref === "U_FOLDED");
  assert.ok(compHit && compHit.kind === "collision" && compHit.folded,
    "folded STEP component hits enclosure lid: " + JSON.stringify(foldedHitComp.findings));
  assert.ok(compHit.at3d && compHit.at3d[2] >= 11.5 && compHit.at3d[2] <= 13.5,
    "contact point Z is at the enclosure lid (12..13 mm): " + JSON.stringify(compHit.at3d));

  // Non-convex enclosure with a cutout window directly around a tall STEP connector: 0 false positives!
  // Lid at z = 5..6 mm with a 12x12 mm cutout window centred at world (40, -30) -> X [34..46], Y [-36..-24].
  const WINDOW_ENC_STEP = makeStepSolids("WindowLid", [{
    name: "LidWithWindow",
    loops: [rectLoop(0, -60, 80, 0, true), rectLoop(34, -36, 46, -24, false)],
    z0: 5, z1: 6
  }]);
  const windowEnc = MCST.enclosure(WINDOW_ENC_STEP, {name: "window.step"});
  const connLib = [stepDef("conn", cubeStep(6, 6, 8, "TallConn"))];
  const fb = makeFlatBoard([{def: "conn", ref: "J1", x: 40, y: 30}], connLib);
  // J1 spans world X [37..43], Y [-33..-27], Z [~1.6..9.6] -> clears cutout edge by exactly 3.0 mm!
  const winClear = MCST.clearance(fb.project, fb.doc, windowEnc, {gap: 1.0});
  assert.equal(winClear.findings.length, 0, "tall connector passes cleanly through enclosure cutout window");
  const winTight = MCST.clearance(fb.project, fb.doc, windowEnc, {gap: 3.5});
  assert.equal(winTight.findings.length, 1);
  near(winTight.findings[0].distance, 3.0, 1e-3, "exact 3.0 mm clearance to cutout edge");
  // Shift J1 into the lid material (x = 45 -> X [42..48] hits cutout wall at X = 46 by 2.0 mm).
  fb.doc.items[0].x = 45;
  const winHit = MCST.clearance(fb.project, fb.doc, windowEnc, {gap: 0.5});
  assert.equal(winHit.findings.length, 1);
  assert.equal(winHit.findings[0].kind, "collision");
  near(winHit.findings[0].penetration, 1.0, 1e-3, "penetration into 1 mm thick lid");
}

// ============================================================================
// 6. Batch DRC integration: componentClearance + embedded enclosure + folded state
// ============================================================================
{
  const LID_ENC_STEP = makeStepSolids("Housing", [
    {name: "Floor", loops: [rectLoop(-5, -35, 105, 5)], z0: -4, z1: -3},
    {name: "Lid", loops: [rectLoop(-5, -35, 105, 5)], z0: 12, z1: 13}
  ]);
  const lib = [
    stepDef("L", L_BRACKET_STEP),
    stepDef("cube4", cubeStep(4, 4, 3, "Cube4")),
    stepDef("sPart", cubeStep(6, 6, 2, "SPart"))
  ];
  // Board has:
  //  - U1 (L-bracket) + U2 (cube4 inside U1's L-notch with 1.0 mm gap -> MUST NOT violate 0.25 mm rule!)
  //  - U3 (sPart on 90° folded arm at x=60 -> clears enclosure when flat, COLLIDES with lid when folded!)
  const {doc, defs, project} = makeRigidFlexBoard(90, [
    {def: "L", ref: "U1", x: 15, y: 15},
    {def: "cube4", ref: "U2", x: 17, y: 13},
    {def: "sPart", ref: "U3", x: 60, y: 15}
  ], lib);
  // Embed the enclosure on the board document as MCAD stores it (doc.mcad.enclosure.text).
  doc.mcad = {version: 1, enclosure: {name: "housing.step", digest: "test", bytes: LID_ENC_STEP.length, offset: [0, 0, 0], rz: 0, gap: 0.5, text: LID_ENC_STEP}};

  // (a) Batch DRC WITH an explicit componentClearance rule:
  const set = R.create();
  set.list.push({
    id: "cc-step", type: "componentClearance", name: "ComponentClearance", comment: "", enabled: true, priority: 1,
    scope: WaffleDesignQueryRecord.selector("all"), scope2: WaffleDesignQueryRecord.selector("all"),
    gap: 0.25, vertical: 0.25, mode: "bodies", fold: "both", board: true, enclosure: true, enclosureGap: 0.5
  });
  R.validate(set);
  const res = DRC.batch(doc, defs, set, {types: ["componentClearance"], project});
  const ccViols = res.violations.filter(v => v.type === "componentClearance");
  // Zero false positives between U1 (L-bracket) and U2 (inside notch)!
  assert.equal(ccViols.some(v => v.refs?.includes("U1") && v.refs?.includes("U2")), false,
    "Batch DRC has zero false positives for concave STEP L-bracket");
  // Folded enclosure violations reported for U3 and/or Board against housing.step!
  const encViols = ccViols.filter(v => v.enclosure === "housing.step");
  assert.ok(encViols.length >= 1, "Batch DRC reports folded enclosure violations: " + JSON.stringify(ccViols));
  assert.ok(encViols.every(v => v.folded === true), "enclosure violations occur only in folded state");
  const u3Viol = encViols.find(v => v.refs?.includes("U3"));
  assert.ok(u3Viol, "U3 folded enclosure collision reported");
  assert.equal(u3Viol.actual, 0);
  assert.ok(Array.isArray(u3Viol.at3d) && u3Viol.at3d.length === 3, "structured 3D coordinates");
  assert.ok(Array.isArray(u3Viol.otherAt3d) && u3Viol.otherAt3d.length === 3, "structured enclosure 3D coordinates");
  assert.match(u3Viol.title, /U3.*housing\.step.*folded/);
  assert.match(u3Viol.detail, /enclosure.*folded/i);

  // (b) Batch DRC WITH DEFAULT RULES (no explicit componentClearance rule):
  // Automatically runs standalone enclosure check (flat + folded) when doc.mcad.enclosure is present!
  const defaultRules = R.create();
  assert.equal(defaultRules.list.filter(r => r.type === "componentClearance").length, 0);
  const autoRes = DRC.batch(doc, defs, defaultRules, {types: ["componentClearance"], project});
  assert.ok(autoRes.rules.some(r => r.id === "enclosure-clearance" && r.count >= 1),
    "Batch DRC automatically adds EnclosureClearance summary rule when an enclosure is attached");
  assert.ok(autoRes.violations.some(v => v.enclosure === "housing.step" && v.folded === true && v.refs?.includes("U3")),
    "Standalone Batch DRC reports folded enclosure violation with default rules");
  // Also verify with legacy R.defaults() (no rules argument / flat defaults):
  const autoLegacy = DRC.batch(doc, defs, R.defaults(), {types: ["componentClearance"], project});
  assert.ok(autoLegacy.violations.some(v => v.enclosure === "housing.step" && v.folded === true && v.refs?.includes("U3")),
    "Standalone Batch DRC works with R.defaults() too");

  // (c) Batch DRC with session-attached enclosure (WaffleMCADStep.attach, without embedded text):
  const attachedBoard = makeRigidFlexBoard(90, [{def: "sPart", ref: "U_ATT", x: 60, y: 15}], lib);
  const attachedEnc = MCST.enclosure(LID_ENC_STEP, {name: "attached.step"});
  MCST.attach(attachedBoard.doc, attachedEnc);
  try {
    const attRes = DRC.batch(attachedBoard.doc, attachedBoard.defs, defaultRules, {types: ["componentClearance"], project: attachedBoard.project});
    assert.ok(attRes.violations.some(v => v.enclosure === "attached.step" && v.folded === true && v.refs?.includes("U_ATT")),
      "Batch DRC picks up live session-attached enclosure in folded state");
  } finally {
    MCST.attach(attachedBoard.doc, null);
  }

  // (d) Folded STEP component vs folded board (short STEP clears its own seat, tall STEP hits folded flap):
  {
    const seatLib = [
      stepDef("shortStep", cubeStep(6, 6, 1, "ShortStep")),
      stepDef("tallStep", cubeStep(6, 6, 6, "TallStep"))
    ];
    const okFlex = makeRigidFlexBoard(180, [{def: "shortStep", ref: "US", x: 15, y: 15}], seatLib);
    assert.equal(C.check(okFlex.doc, okFlex.defs, {gap: 0.25, vertical: 0.25, t: 1, project: okFlex.project}).findings.length, 0,
      "short STEP component clears its own mounting seat and the folded flap");
    const hitFlex = makeRigidFlexBoard(180, [{def: "tallStep", ref: "UT", x: 15, y: 15}], seatLib);
    const hitBoard = C.check(hitFlex.doc, hitFlex.defs, {gap: 0.25, vertical: 0.25, t: 1, project: hitFlex.project});
    assert.ok(hitBoard.findings.some(f => f.kind === "board" && f.a.ref === "UT" && f.geometry === "step" && f.folded),
      "tall STEP component hitting folded board flap is detected with real STEP geometry");
  }

  // (e) Batch DRC with NO enclosure and default rules: zero overhead, no enclosure rule added.
  const plainBoard = makeFlatBoard([{def: "cube4", ref: "U1", x: 20, y: 20}], lib);
  const plainRes = DRC.batch(plainBoard.doc, plainBoard.defs, defaultRules, {types: ["componentClearance"], project: plainBoard.project});
  assert.equal(plainRes.violations.length, 0);
  assert.equal(plainRes.rules.length, 0, "no synthetic enclosure rule when board has no enclosure");

  // (f) DRC Worker batch path (WaffleDRCWorker.check):
  doc.rules = set;
  Promise.resolve(WaffleDRCWorker.check(project, doc, defs, {
    operation: "report", types: ["componentClearance"], preferences: {}, version: {seq: 1}
  }, {})).then(out => {
    const wViols = out.result.violations.filter(v => v.type === "componentClearance" && v.enclosure === "housing.step" && v.folded);
    assert.ok(wViols.length >= 1, "WaffleDRCWorker batch report returns folded STEP enclosure violations");
    console.log("collision-3d-step ok");
  }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}
