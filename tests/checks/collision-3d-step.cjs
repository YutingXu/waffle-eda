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
  "i18n", "nav-common", "drc-findings", "checks", "drc-live", "waivers", "drc-waivers", "problem-marks", "drc-markers", "drc-inspector",
  "drc", "drc-fixes", "drc-online", "drc-worker", "variants"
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

  // (f) DRC Worker batch path (WaffleDRCWorker.check) + enclosure BVH cache:
  doc.rules = set;
  Promise.resolve(WaffleDRCWorker.check(project, doc, defs, {
    operation: "report", types: ["componentClearance"], preferences: {}, version: {seq: 1}
  }, {})).then(async out => {
    const wViols = out.result.violations.filter(v => v.type === "componentClearance" && v.enclosure === "housing.step" && v.folded);
    assert.ok(wViols.length >= 1, "WaffleDRCWorker batch report returns folded STEP enclosure violations");

    // Verify worker caches enclosure BVH across repeated calls (including cached:true payload without tris).
    const liveWorkerEnc = MCST.enclosure(LID_ENC_STEP, {name: "cached-housing.step", offset: [0, 0, 0], rz: 0});
    const noTextDoc = {...doc, mcad: {version: 1, enclosure: {name: "cached-housing.step", digest: liveWorkerEnc.digest, offset: [0, 0, 0], rz: 0, gap: 0.5}}};
    const noTextProj = {...project, documents: [noTextDoc]};
    const encKey = liveWorkerEnc.digest + "|0,0,0|0|" + liveWorkerEnc.tris.length;
    const w1 = await WaffleDRCWorker.check(noTextProj, noTextDoc, defs, {
      operation: "report", types: ["componentClearance"], preferences: {}, version: {seq: 1},
      enclosure: {name: liveWorkerEnc.name, digest: liveWorkerEnc.digest, offset: [0, 0, 0], rz: 0, key: encKey, tris: liveWorkerEnc.tris, bbox: liveWorkerEnc.bbox, gap: 0.5}
    }, {});
    assert.ok(w1.result.violations.some(v => v.enclosure === "cached-housing.step" && v.folded), "first worker check with live enclosure finds violation");
    const w2 = await WaffleDRCWorker.check(noTextProj, noTextDoc, defs, {
      operation: "report", types: ["componentClearance"], preferences: {}, version: {seq: 2},
      enclosure: {cached: true, key: encKey, name: "renamed-housing.step", digest: liveWorkerEnc.digest, offset: [0, 0, 0], rz: 0, gap: 0.5}
    }, {});
    assert.ok(w2.result.violations.some(v => v.enclosure === "renamed-housing.step" && v.folded), "second worker check reuses cached enclosure BVH without tris");

    console.log("collision-3d-step ok");
  }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}

// ============================================================================
// 7. Regression tests for PR #321 code review findings
// ============================================================================

// 7.1 Finding #1a: Concave C-bracket with a pin cleanly inside the cavity (0.5 mm air gap) -> 0 false positives!
{
  // C-bracket outer [-6..6, -6..6], inner cavity opening on +X: X in [-3..6], Y in [-3..3], Z in [0..5].
  // Averaging the first 12 vertices lands right inside the empty cavity!
  const C_BRACKET_STEP = makeStepSolids("CBracket", [{
    name: "CBody",
    loops: [loopFromPts([[-6, -6], [6, -6], [6, -3], [-3, -3], [-3, 3], [6, 3], [6, 6], [-6, 6]])],
    z0: 0, z1: 5
  }]);
  // Pin 2x2x3 centered at local (0, 0) -> X in [-1..1], Y in [-1..1], inside the cavity with 2.0 mm clearance on -X, -Y, +Y.
  // Shift pin to local (-1.5, 0) -> X in [-2.5..-0.5], Y in [-1..1]: exact 0.5 mm air gap to inner back wall X = -3!
  const lib = [
    stepDef("cBracket", C_BRACKET_STEP),
    stepDef("pin", cubeStep(2, 2, 3, "Pin"))
  ];
  const {doc, defs, project} = makeFlatBoard([
    {def: "cBracket", ref: "J1", x: 30, y: 30},
    {def: "pin", ref: "U1", x: 28.5, y: 30}
  ], lib);
  const clear = C.check(doc, defs, {gap: 0.25, vertical: 0.25, project});
  assert.equal(clear.findings.length, 0, "concave C-bracket with pin in cavity (0.5 mm air gap) reports 0 collisions");
  const tight = C.check(doc, defs, {gap: 0.6, vertical: 0.6, project});
  assert.equal(tight.findings.length, 1, "tighter clearance detects exact 0.5 mm air gap inside C-bracket cavity");
  near(tight.findings[0].actual, 0.5, 1e-3, "C-bracket cavity gap");
}

// 7.2 Finding #1b: Multi-solid same-color STEP model where solid #2 is completely inside another solid -> 1 collision!
{
  // Two disconnected posts in ONE same-color STEP part:
  // Post1 at X in [-10..-8], Y in [-1..1], Z in [0..3] (outside);
  // Post2 at X in [4..6], Y in [-1..1], Z in [1..2] (completely contained inside Block!).
  const TWO_POSTS_STEP = makeStepSolids("TwoPosts", [
    {name: "Post1", loops: [rectLoop(-10, -1, -8, 1)], z0: 0, z1: 3},
    {name: "Post2", loops: [rectLoop(4, -1, 6, 1)], z0: 1, z1: 2}
  ]);
  const BLOCK_STEP = makeStepSolids("Block", [
    {name: "Block", loops: [rectLoop(2, -4, 8, 4)], z0: 0, z1: 5}
  ]);
  const lib = [stepDef("posts", TWO_POSTS_STEP), stepDef("block", BLOCK_STEP)];
  const {doc, defs, project} = makeFlatBoard([
    {def: "posts", ref: "U1", x: 30, y: 30},
    {def: "block", ref: "U2", x: 30, y: 30}
  ], lib);
  const res = C.check(doc, defs, {gap: 0.25, vertical: 0.25, project});
  assert.equal(res.findings.length, 1, "multi-solid STEP model with post #2 completely inside block reports 1 collision");
  assert.equal(res.findings[0].kind, "collision");
  assert.ok(res.findings[0].penetration >= 1 - 1e-3, "contained post #2 reports penetration depth: " + res.findings[0].penetration);
}

// 7.3 Finding #2: Altium-imported footprint.bodies3d STEP models use real STEP geometry (not 2D envelope)!
{
  const altiumStepDef = {
    id: "altL", name: "altL", prefix: "U",
    footprint: {
      name: "altL",
      pads: [{number: "1", x: 0, y: 0, w: 0.8, h: 0.8}],
      bodyModels: [{id: "stepL", stepText: L_BRACKET_STEP}],
      bodies3d: [{
        type: "step", side: "Top", ownerSide: "Top", modelId: "stepL",
        at: [0, 0], angle: 0, dz: 0, rotation: [0, 0, 0],
        minZ: 0, maxZ: 4,
        rings: [[[-5, -5], [5, -5], [5, 5], [-5, 5]]]
      }]
    }
  };
  const lib = [altiumStepDef, stepDef("cube4", cubeStep(4, 4, 3, "Cube4"))];
  const {doc, defs, project} = makeFlatBoard([
    {def: "altL", ref: "U1", x: 30, y: 30},
    {def: "cube4", ref: "U2", x: 32, y: 28}
  ], lib);
  const B = C.bodies(doc, defs, {project});
  const altBody = B.list.find(b => b.ref === "U1");
  assert.equal(altBody.source, "model", "Altium bodies3d STEP emits source:'model' in bodies mode");
  assert.equal(altBody.hasStepMesh, true, "Altium bodies3d STEP builds real STEP mesh");
  assert.equal(altBody.geometry, "step");
  // Inside L-notch with 1.0 mm clearance -> 0 collisions (an envelope would falsely collide!).
  assert.equal(C.check(doc, defs, {gap: 0.5, vertical: 0.5, project}).findings.length, 0,
    "Altium bodies3d STEP uses real L-bracket geometry, not bounding envelope");
  // A rule for the parts' own bodies, as Altium's import makes it, uses the STEP solid too: clear in the notch, a hit in the leg.
  const authored = at => { doc.items.find(i => i.ref === "U2").x = at; return C.check(doc, defs, {mode: "authored", gap: 0.5, vertical: 0.5, project}); };
  assert.deepEqual([32, 27].map(x => { const r = authored(x); return [r.findings.map(f => f.kind), r.unassessed]; }), [[[], []], [["collision"], []]]);
}

// 7.4 Finding #3: Online DRC skips componentClearance and the enclosure check (runs strictly in Batch DRC)!
{
  const LID_ENC = makeStepSolids("OnlineEnc", [
    {name: "Lid", loops: [rectLoop(-5, -35, 105, 5)], z0: 2, z1: 4}
  ]);
  const lib = [stepDef("tall", cubeStep(6, 6, 5, "Tall"))];
  const {doc, defs, project} = makeFlatBoard([{def: "tall", ref: "U1", x: 30, y: 20}], lib);
  doc.mcad = {version: 1, enclosure: {name: "low-lid.step", digest: "d1", bytes: LID_ENC.length, offset: [0, 0, 0], rz: 0, gap: 0.5, text: LID_ENC}};
  const set = R.create();
  set.list.push({
    id: "cc-on", type: "componentClearance", name: "ComponentClearance", comment: "", enabled: true, priority: 1,
    scope: WaffleDesignQueryRecord.selector("all"), scope2: WaffleDesignQueryRecord.selector("all"),
    gap: 0.25, vertical: 0.25, mode: "bodies", fold: "both", board: true, enclosure: true, enclosureGap: 0.5
  });
  R.validate(set);
  assert.equal(WaffleDRCOnline.NET_WIDE.has("componentClearance"), true, "componentClearance is in NET_WIDE");
  const engine = WaffleDRCOnline.create();
  const onlineRes = engine.update(doc, defs, set, {project});
  assert.equal(onlineRes.violations.filter(v => v.type === "componentClearance").length, 0,
    "online DRC never runs heavy componentClearance or the enclosure check during live editing");
  const onlineDefault = engine.update(doc, defs, R.create(), {project});
  assert.equal(onlineDefault.violations.filter(v => v.type === "componentClearance").length, 0,
    "online DRC with default rules skips the standalone enclosure check");
  // Batch DRC still finds the enclosure collision!
  const batchRes = DRC.batch(doc, defs, R.create(), {project});
  assert.ok(batchRes.violations.some(v => v.type === "componentClearance" && v.enclosure === "low-lid.step"),
    "batch DRC still runs the enclosure check");
}

// 7.5 Finding #4: Asymmetric h !== v (h=0.5, v=3.0) on bridge overhang and diagonal STEP pair!
{
  // Bridge posts at X in [-6..-4] and [4..6], top deck at Z in [4..6].
  // Place a wide low part (6.6 x 3 x 3) centered at (40, 30):
  //   - Horizontal gap to posts: (8 - 6.6)/2 = 0.7 mm >= h (0.5 mm) -> NON-VIOLATING horizontal!
  //   - Vertical gap to top deck: 4.0 - 3.0 = 1.0 mm < v (3.0 mm) -> VIOLATING vertical!
  const lib = [
    stepDef("bridge", BRIDGE_STEP),
    stepDef("wideLow", cubeStep(6.6, 3, 3, "WideLow")),
    stepDef("c2", cubeStep(2, 2, 2, "C2"))
  ];
  const {doc, defs, project} = makeFlatBoard([
    {def: "bridge", ref: "J1", x: 40, y: 30},
    {def: "wideLow", ref: "U2", x: 40, y: 30}
  ], lib);
  const res = C.check(doc, defs, {gap: 0.5, vertical: 3.0, project});
  assert.equal(res.findings.length, 1, "asymmetric h=0.5, v=3.0 detects vertical overhang violation despite closer 0.7 mm horizontal post");
  assert.equal(res.findings[0].kind, "vertical");
  near(res.findings[0].actual, 1.0, 1e-3, "vertical overhang distance");
  assert.equal(res.findings[0].required, 3.0);

  // Diagonal pair: dh = 1.8 < h=2.0 and dv = 2.6 < v=3.0, where Euclidean d = hypot(1.8, 2.6) = 3.162 > max(h, v) = 3.0!
  const diagLib = [
    stepDef("lo", cubeStep(2, 2, 2, "Lo")),
    stepDef("hi", cubeStep(2, 2, 2, "Hi"), [0, 0, 4.6]) // Z in [4.6..6.6], dv = 2.6 above Lo [0..2]
  ];
  // Lo at x=20 (X [19..21]), Hi at x=23.8 (X [22.8..24.8]) -> dh = 1.8, dv = 2.6!
  const diag = makeFlatBoard([
    {def: "lo", ref: "U1", x: 20, y: 20},
    {def: "hi", ref: "U2", x: 23.8, y: 20}
  ], diagLib);
  const diagRes = C.check(diag.doc, diag.defs, {gap: 2.0, vertical: 3.0, project: diag.project});
  assert.equal(diagRes.findings.length, 1, "diagonal pair with dh=1.8<2.0, dv=2.6<3.0 (d=3.16>max(h,v)) is NOT pruned");
  near(diagRes.findings[0].horizontal, 1.8, 1e-3, "diagonal dh");
  near(diagRes.findings[0].vertical, 2.6, 1e-3, "diagonal dv");
}

// 7.6 Finding #5: Coplanar/touching triTriDistance(..., 0) & bvhMeshDistance(..., 0)!
{
  const T1 = new Float64Array([0, 0, 0, 4, 0, 0, 0, 4, 0]);
  const T2 = new Float64Array([1, 1, 0, 5, 1, 0, 1, 5, 0]);
  const T2Eps = new Float64Array([1, 1, 1e-16, 5, 1, 1e-16, 1, 5, 1e-16]);
  const rExact = WaffleMeshDistance.triTriDistance(T1, 0, T2, 0, 0);
  assert.ok(rExact && rExact.hit && rExact.dSq === 0, "coplanar overlapping triangles hit with maxDistSq === 0");
  const rNoise = WaffleMeshDistance.triTriDistance(T1, 0, T2Eps, 0, 0);
  assert.ok(rNoise && rNoise.hit && rNoise.dSq === 0, "coplanar triangles with 1e-16 plane noise hit with maxDistSq === 0");
  // Touching boxes sharing face X = 4 with maxDist = 0:
  const bA = C.buildBVH(MCST.enclosure(cubeStep(4, 4, 4, "A"), {offset: [2, 2, 0]}).tris);
  const bB = C.buildBVH(MCST.enclosure(cubeStep(4, 4, 4, "B"), {offset: [6, 2, 0]}).tris);
  const touch = C.bvhMeshDistance(bA, bB, 0);
  assert.ok(touch && touch.hit && touch.d === 0, "face-touching boxes hit with maxDist === 0");
}

// 7.7 Finding #6: Deep finely tessellated cylinder penetration depth!
{
  const CYL_STEP = makeStepSolids("Cyl", [{
    name: "Cyl", loops: [S.circleLoop([0, 0], 2, true)], z0: 0, z1: 8
  }]);
  const BLK_STEP = makeStepSolids("Blk", [{
    name: "Blk", loops: [rectLoop(-10, -10, 10, 10)], z0: 0, z1: 10
  }]);
  // Cylinder spans Z [7..15], penetrating 3.0 mm into Block Z [0..10] (center at X=0, Y=0, far from block side walls).
  const cylBvh = C.buildBVH(MCST.enclosure(CYL_STEP, {offset: [0, 0, 7]}).tris);
  const blkBvh = C.buildBVH(MCST.enclosure(BLK_STEP, {offset: [0, 0, 0]}).tris);
  assert.ok(cylBvh.count >= 40, "finely tessellated cylinder has many triangles: " + cylBvh.count);
  const penRes = C.bvhMeshDistance(cylBvh, blkBvh, 1);
  assert.ok(penRes && penRes.hit, "cylinder penetrates block");
  assert.ok(penRes.penetration >= 2.9 && penRes.penetration <= 3.05,
    "deep cylinder penetration depth is ~3.0 mm, not underestimated: " + penRes.penetration);
}

// 7.8 Finding #7: Board-vs-Enclosure waiver safety, distinct waiver keys, and drc-inspector objects!
{
  const LID_ENC = makeStepSolids("WaiverEnc", [
    {name: "Lid", loops: [rectLoop(-5, -35, 105, 5)], z0: 12, z1: 13}
  ]);
  const lib = [stepDef("sPart", cubeStep(6, 6, 2, "SPart"))];
  const {doc, defs, project} = makeRigidFlexBoard(90, [{def: "sPart", ref: "U3", x: 60, y: 15}], lib);
  doc.mcad = {version: 1, enclosure: {name: "waiver-housing.step", digest: "w1", bytes: LID_ENC.length, offset: [0, 0, 0], rz: 0, gap: 0.5, text: LID_ENC}};
  const res = DRC.batch(doc, defs, R.create(), {types: ["componentClearance"], project});
  const boardViol = res.violations.find(v => v.board === true && v.enclosure === "waiver-housing.step");
  const u3Viol = res.violations.find(v => !v.board && v.enclosure === "waiver-housing.step");
  assert.ok(boardViol && u3Viol, "both Board and U3 enclosure violations present");
  assert.equal(boardViol.id, null, "Board-vs-Enclosure emits id: null");
  assert.equal(boardViol.otherId, null, "Board-vs-Enclosure emits otherId: null");
  assert.equal(WaffleDRCWaivers.canWaive(boardViol), false, "Board-vs-Enclosure is not waivable");
  assert.throws(() => WaffleWaivers.waive(project, WaffleDRCFindings.fromDRC(boardViol, doc), {doc}), /names no object/,
    "waiving Board-vs-Enclosure does not crash with 'no longer on the board'");

  // Distinct keys for flat vs folded vs board vs enclosure violations on the same component U3!
  const kFoldEnc = WaffleDRCFindings.fromDRC(u3Viol, doc.id).key;
  const kFlatEnc = WaffleDRCFindings.fromDRC({...u3Viol, folded: false, subject: {enclosure: "waiver-housing.step", clearanceKey: "enc:waiver-housing.step|flat"}}, doc.id).key;
  const kFoldBoard = WaffleDRCFindings.fromDRC({...u3Viol, enclosure: undefined, subject: {target: "board", folded: true, clearanceKey: "board|folded"}}, doc.id).key;
  const kOtherEnc = WaffleDRCFindings.fromDRC({...u3Viol, enclosure: "other.step", subject: {enclosure: "other.step", folded: true, clearanceKey: "enc:other.step|folded"}}, doc.id).key;
  assert.equal(new Set([kFoldEnc, kFlatEnc, kFoldBoard, kOtherEnc]).size, 4,
    "flat/folded/board/enclosure violations on the same component produce 4 distinct waiver keys");

  // Waiving U3 vs waiver-housing.step (folded) must NOT waive U3 vs folded board!
  WaffleWaivers.waive(project, WaffleDRCFindings.fromDRC(u3Viol, doc), {doc, note: "checked"});
  const boardFake = {...u3Viol, enclosure: undefined, title: "U3 ↔ board (folded)", subject: {target: "board", folded: true, clearanceKey: "board|folded"}};
  const matched = WaffleWaivers.match(project, [u3Viol, boardFake].map(v => WaffleDRCFindings.fromDRC(v, doc)), {doc});
  assert.equal(matched.waived.length, 1, "only the waived enclosure finding is waived");
  assert.equal(matched.active.length, 1, "component-vs-folded-board stays active");
  // WaffleFindings.merge must keep component-vs-enclosure and component-vs-folded-board separate!
  const merged = WaffleFindings.merge([WaffleDRCFindings.fromDRC(u3Viol, doc.id), WaffleDRCFindings.fromDRC(boardFake, doc.id)]);
  assert.equal(merged.length, 2, "WaffleFindings.merge keeps distinct 3D clearance findings on the same component separate");

  // drc-inspector displays BOTH U3 and enclosure name!
  const inspObjs = WaffleDRCInspector.objects(u3Viol);
  assert.equal(inspObjs.length, 2, "inspector lists both component and enclosure");
  assert.equal(inspObjs[0].id, u3Viol.id);
  assert.match(inspObjs[1].text, /waiver-housing\.step/);
  assert.equal(inspObjs[1].id, null);
}

// 7.9 Finding #8: Through-hole STEP pin on 90° folded board -> 0 false-positive board collisions!
{
  // THT connector: housing at Z [0..4], through-hole pin extending down to Z [-2.5..0] through the 1.6 mm board!
  const THT_STEP = makeStepSolids("THTConn", [
    {name: "Housing", loops: [rectLoop(-3, -2, 3, 2)], z0: 0, z1: 4},
    {name: "Pin1", loops: [S.circleLoop([-1, 0], 0.3, true)], z0: -2.5, z1: 0},
    {name: "Pin2", loops: [S.circleLoop([1, 0], 0.3, true)], z0: -2.5, z1: 0}
  ]);
  const thtDef = {
    id: "tht", name: "tht", prefix: "J",
    footprint: {
      name: "tht",
      pads: [
        {number: "1", x: -1, y: 0, w: 1.6, h: 1.6, drill: 1.0, shape: "round", layer: "Multi", plated: true},
        {number: "2", x: 1, y: 0, w: 1.6, h: 1.6, drill: 1.0, shape: "round", layer: "Multi", plated: true}
      ],
      model3d: {stepText: THT_STEP, offset: [0, 0, 0], rotation: [0, 0, 0]}
    }
  };
  const {doc, defs, project} = makeRigidFlexBoard(90, [
    {def: "tht", ref: "J1", x: 15, y: 15},
    {def: "tht", ref: "J2", x: 85, y: 15}
  ], [thtDef]);
  const thtRes = C.check(doc, defs, {gap: 0.25, vertical: 0.25, t: 1, project});
  assert.equal(thtRes.findings.filter(f => f.kind === "board").length, 0,
    "through-hole STEP parts on 90° folded board do NOT false-positive collide with their own board: " + JSON.stringify(thtRes.findings));
}

// 7.10 Finding #9: Shared-edge pointInsideBVH, mcad-step.insideMesh, embeddedEncCache stale meta, Undo resync, and prism with hole!
{
  // Shared-edge pointInsideBVH on a cube [0..4]^3 (including points along face diagonals y === z and x === y).
  const cubeEnc = MCST.enclosure(cubeStep(4, 4, 4, "UnitCube"), {offset: [2, 2, 0]});
  const cubeBvh = C.buildBVH(cubeEnc.tris);
  for (const pt of [[2, 2, 2], [1, 2, 2], [2, 1, 1], [3, 3, 3], [2, 2 - 1.41421356e-9, 2 - 3.14159265e-9]]) {
    assert.equal(C.pointInsideBVH(cubeBvh, pt), true, "pointInsideBVH robust on shared edges: " + JSON.stringify(pt));
    assert.equal(MCST.insideMesh(cubeEnc, pt), true, "MCST.insideMesh delegates to pointInsideBVH: " + JSON.stringify(pt));
  }
  assert.equal(MCST.insideMesh(cubeEnc, [5, 2, 2]), false, "MCST.insideMesh outside returns false");

  // embeddedEncCache does not serve stale name or gap when metadata changes for the same STEP text.
  const encText = cubeStep(10, 10, 10, "CacheEnc");
  const d1 = makeFlatBoard([], []).doc;
  d1.mcad = {version: 1, enclosure: {name: "first.step", offset: [0, 0, 0], rz: 0, gap: 0.5, text: encText}};
  const r1 = C.resolveEnclosure(d1).enc;
  assert.equal(r1.name, "first.step");
  assert.equal(r1.gap, 0.5);
  d1.mcad.enclosure = {name: "second.step", offset: [0, 0, 0], rz: 0, gap: 2.0, text: encText};
  const r2 = C.resolveEnclosure(d1).enc;
  assert.equal(r2.name, "second.step", "embeddedEncCache returns updated name");
  assert.equal(r2.gap, 2.0, "embeddedEncCache returns updated gap");
  assert.equal(r2.bvh, r1.bvh, "embeddedEncCache still shares the cached BVH");

  // Undo resync: live session enclosure placed at [20,0,0] resyncs to doc.mcad.enclosure offset [0,0,0].
  const dUndo = makeFlatBoard([], []).doc;
  const liveEnc = MCST.enclosure(encText, {name: "undo.step", offset: [20, 0, 0], rz: 45});
  MCST.attach(dUndo, liveEnc);
  dUndo.mcad = {version: 1, enclosure: {name: "undo.step", digest: liveEnc.digest, offset: [0, 0, 0], rz: 0, gap: 1}};
  try {
    const synced = C.resolveEnclosure(dUndo).enc;
    assert.deepEqual(synced.offset, [0, 0, 0], "live enclosure offset resynced after Undo");
    assert.equal(synced.rz, 0, "live enclosure rz resynced after Undo");
  } finally {
    MCST.attach(dUndo, null);
  }

  // Extruded prism with hole (p.body.loops with inner hole) triangulated cleanly via WaffleSTEPImport.core().triangulate:
  // Frame outer [-6..6, -6..6] with inner hole [-3..3, -3..3], Z [0..4], and a 2x2x3 STEP pin centered inside the hole!
  const frameDef = {
    id: "frame", name: "frame", prefix: "U",
    footprint: {
      name: "frame",
      pads: [{number: "1", x: 0, y: 0, w: 0.5, h: 0.5}],
      bodies3d: [{
        type: "extruded", side: "Top", ownerSide: "Top", minZ: 0, maxZ: 4,
        rings: [[[-6, -6], [6, -6], [6, 6], [-6, 6]], [[-3, -3], [-3, 3], [3, 3], [3, -3]]]
      }]
    }
  };
  const holeBoard = makeFlatBoard([
    {def: "frame", ref: "U1", x: 30, y: 30},
    {def: "pin", ref: "U2", x: 30, y: 30}
  ], [frameDef, stepDef("pin", cubeStep(2, 2, 3, "Pin"))]);
  assert.equal(C.check(holeBoard.doc, holeBoard.defs, {gap: 0.5, vertical: 0.5, project: holeBoard.project}).findings.length, 0,
    "STEP pin passing cleanly through an extruded prism's inner hole reports 0 collisions");
}

// 7.11 Pass-2 Finding #2: layout.componentClearance waivers stay non-stale on Online DRC!
{
  assert.equal(WaffleFindings.check("layout.componentClearance")?.netWide, true,
    "layout.componentClearance is registered as net-wide (batch-only)");
  const LID_ENC = makeStepSolids("OnlineWaiverEnc", [
    {name: "Lid", loops: [rectLoop(-5, -35, 105, 5)], z0: 2, z1: 4}
  ]);
  const lib = [stepDef("tallW", cubeStep(6, 6, 5, "TallW"))];
  const {doc, defs, project} = makeFlatBoard([{def: "tallW", ref: "U1", x: 30, y: 20}], lib);
  doc.mcad = {version: 1, enclosure: {name: "online-waiver.step", digest: "ow1", bytes: LID_ENC.length, offset: [0, 0, 0], rz: 0, gap: 0.5, text: LID_ENC}};
  const batchRes = DRC.batch(doc, defs, R.create(), {types: ["componentClearance"], project});
  const viol = batchRes.violations.find(v => v.type === "componentClearance" && v.id);
  assert.ok(viol, "batch DRC reports componentClearance violation on U1");
  WaffleWaivers.waive(project, WaffleDRCFindings.fromDRC(viol, doc), {doc, note: "verified mechanically"});

  WaffleChecks.clear();
  const adapt = v => WaffleDRCFindings.fromDRC(v, doc.id);
  // Online DRC pass publishes drc (pending:false) and drc-net (batch:false): waiver must NOT turn stale!
  WaffleChecks.publish(doc.id, "drc", [], adapt, {pending: false});
  WaffleChecks.publish(doc.id, "drc-net", [], adapt, {batch: false});
  const onlineReport = WaffleChecks.problemReport(project);
  assert.equal(onlineReport.stale.length, 0,
    "layout.componentClearance waiver does NOT turn stale on Online DRC pass (drc-net batch:false)");

  // Once a fresh Batch DRC pass (drc-net batch:true) runs with the violation gone, waiver turns stale.
  WaffleChecks.publish(doc.id, "drc-net", [], adapt, {batch: true});
  const batchReport = WaffleChecks.problemReport(project);
  assert.equal(batchReport.stale.length, 1,
    "layout.componentClearance waiver properly turns stale after Batch DRC confirms violation resolved");
  WaffleChecks.clear();
}

// 7.12 Pass-2 Finding #3: Open clipped stepBVH on 45° folded board produces 0 false collisions & valid penetration!
{
  // THT connector on a 45° folded rigid-flex board: pins extend below z_local = 0 so stepBVH(b, true)
  // clips triangles at z_local >= SEAT and marks bvh.open = true.
  const THT45_STEP = makeStepSolids("THT45", [
    {name: "Body", loops: [rectLoop(-4, -3, 4, 3)], z0: 0, z1: 5},
    {name: "Lead1", loops: [S.circleLoop([-2, 0], 0.35, true)], z0: -2.2, z1: 0},
    {name: "Lead2", loops: [S.circleLoop([2, 0], 0.35, true)], z0: -2.2, z1: 0}
  ]);
  const tht45Def = {
    id: "tht45", name: "tht45", prefix: "J",
    footprint: {
      name: "tht45",
      pads: [
        {number: "1", x: -2, y: 0, w: 1.6, h: 1.6, drill: 1.0, shape: "round", layer: "Multi", plated: true},
        {number: "2", x: 2, y: 0, w: 1.6, h: 1.6, drill: 1.0, shape: "round", layer: "Multi", plated: true}
      ],
      model3d: {stepText: THT45_STEP, offset: [0, 0, 0], rotation: [0, 0, 0]}
    }
  };
  const {doc, defs, project} = makeRigidFlexBoard(45, [
    {def: "tht45", ref: "J1", x: 18, y: 15},
    {def: "tht45", ref: "J2", x: 82, y: 15}
  ], [tht45Def]);
  const res45 = C.check(doc, defs, {gap: 0.25, vertical: 0.25, t: 1, project});
  assert.equal(res45.findings.filter(f => f.kind === "board").length, 0,
    "open clipped STEP body on 45° folded board reports 0 false-positive board collisions: " + JSON.stringify(res45.findings));

  // Synthetic open-box (bottom face removed) whose AABB overlaps a closed slab underneath without intersecting:
  // bvhMeshDistance must NOT falsely report b-in-a containment, and on a real 0.4 mm overlap must report
  // penetration ~0.4 mm (never bogus ray-escape depth against the open mesh).
  const fullBoxTris = MCST.enclosure(cubeStep(6, 6, 6, "OpenBox"), {offset: [0, 0, 0]}).tris;
  const openTrisArr = [];
  for (let i = 0; i < fullBoxTris.length; i += 9) {
    if (fullBoxTris[i + 2] <= 1e-6 && fullBoxTris[i + 5] <= 1e-6 && fullBoxTris[i + 8] <= 1e-6) continue;
    for (let k = 0; k < 9; k++) openTrisArr.push(fullBoxTris[i + k]);
  }
  const openBvh = C.buildBVH(new Float64Array(openTrisArr));
  openBvh.open = true;
  // Tilted/overlapping AABB slab sitting strictly outside the open box (z in [-2..-0.2], x in [-2..2], y in [-2..2])
  // shifted slightly into the open bottom cavity only via AABB overlap by putting an inner closed block at z in [1..2]
  // Wait: place closed block strictly BELOW z=0 except a tiny AABB-only overlap? Better: put closed block at [0,0,-1.5.. -0.5]
  // and tilt/offset open box so AABBs overlap without surface touch: a small cube inside the open cavity z in [0.5..1.5]
  // has no surface intersection with openBvh and must NOT report b-in-a because openBvh is open!
  const innerBlock = C.buildBVH(MCST.enclosure(cubeStep(1, 1, 1, "Inner"), {offset: [0, 0, 0.5]}).tris);
  assert.equal(C.pointInsideBVH(openBvh, [0, 0, 1]), false, "pointInsideBVH returns false for open BVH");
  assert.equal(C.bvhMeshDistance(openBvh, innerBlock, 0, {containment: true}), null,
    "bvhMeshDistance never calls pointInsideBVH on open BVH as dst");
  // Real penetration: closed slab z in [-2..0.4] overlaps open box bottom edge z = 0..6 by 0.4 mm.
  const slabBvh = C.buildBVH(MCST.enclosure(cubeStep(20, 20, 2.4, "Slab"), {offset: [0, 0, -2.0]}).tris);
  const pen = C.bvhMeshDistance(openBvh, slabBvh, 0, {collectHits: true, penetration: true, containment: true});
  assert.ok(pen && pen.hit, "open mesh intersecting closed slab still detects real collision");
  assert.ok(pen.penetration >= 0.35 && pen.penetration <= 0.45,
    "penetration against closed slab is ~0.4 mm without bogus open-mesh probing: " + pen.penetration);
}

// 7.13 Pass-2 Finding #4: bvhMeshDistanceAniso sloped-triangle refinement (golden-section search)!
{
  // Exact sloped ramp repro:
  //   U1: 4 x 4 x 1 box at X in [16..20], Y in [-22..-18], Z in [0..1] (right top edge at X=20, Z=1).
  //   Ramp U2: extruded in local XY as right-trapezoid [(0.208, 0), (2, 0), (2, 10), (0, 10)] with z0=-2, z1=2,
  //   rotated +90 deg about X and placed at (20, 20) with offset [0, 0, 1], so its slanted face runs from
  //   (X=20.208, Z=1) to (X=20.0, Z=11) — relative to U1's top-right edge (X=20, Z=1):
  //     dh(z) = 0.208 * (1 - z / 10), dv(z) = z; with h = 0.2, v = 1.0:
  //     dh(z)/h == dv(z)/v at z* = 1.04 / 1.104 ≈ 0.94203 -> m* ≈ 0.94203 < 1.0 (VIOLATION!).
  const RAMP_STEP = makeStepSolids("Ramp", [{
    name: "Ramp",
    loops: [loopFromPts([[0.208, 0], [2, 0], [2, 10], [0, 10]])],
    z0: -2, z1: 2
  }]);
  const lib = [
    stepDef("u1Box", cubeStep(4, 4, 1, "U1Box")),
    {
      id: "ramp", name: "ramp", prefix: "U",
      footprint: {
        name: "ramp",
        pads: [{number: "1", x: 0, y: 0, w: 0.5, h: 0.5}],
        model3d: {stepText: RAMP_STEP, offset: [0, 0, 1], rotation: [90, 0, 0]}
      }
    }
  ];
  const {doc, defs, project} = makeFlatBoard([
    {def: "u1Box", ref: "U1", x: 18, y: 20},
    {def: "ramp", ref: "U2", x: 20, y: 20}
  ], lib);
  const rampRes = C.check(doc, defs, {gap: 0.2, vertical: 1.0, project});
  assert.equal(rampRes.findings.length, 1,
    "sloped ramp (0.208,0)->(0,10) with h=0.2, v=1.0 detects exact violation via golden-section refinement");
  const f = rampRes.findings[0];
  const mFound = Math.max(f.horizontal / 0.2, f.vertical / 1.0);
  near(f.vertical, 0.94203, 5e-3, "sloped ramp vertical distance z* ≈ 0.942");
  near(f.horizontal, 0.208 * (1 - 0.94203 / 10), 2e-3, "sloped ramp horizontal distance dh(z*) ≈ 0.1884");
  assert.ok(mFound < 0.95 && mFound > 0.935, "sloped ramp anisotropic metric m ≈ 0.942 < 1.0: " + mFound);

  // Also test refinement tightening when L2-scaled pair ALREADY beats bestM (if vs else if):
  // Ramp from (0.19, 0) -> (0, 10) has L2-scaled m ≈ 0.948 < 1.0, yet true optimum is z* = 0.95/1.095 ≈ 0.8676!
  const RAMP2_STEP = makeStepSolids("Ramp2", [{
    name: "Ramp2",
    loops: [loopFromPts([[0.19, 0], [2, 0], [2, 10], [0, 10]])],
    z0: -2, z1: 2
  }]);
  const lib2 = [
    stepDef("u1Box2", cubeStep(4, 4, 1, "U1Box2")),
    {
      id: "ramp2", name: "ramp2", prefix: "U",
      footprint: {
        name: "ramp2",
        pads: [{number: "1", x: 0, y: 0, w: 0.5, h: 0.5}],
        model3d: {stepText: RAMP2_STEP, offset: [0, 0, 1], rotation: [90, 0, 0]}
      }
    }
  ];
  const b2 = makeFlatBoard([
    {def: "u1Box2", ref: "U1", x: 18, y: 20},
    {def: "ramp2", ref: "U2", x: 20, y: 20}
  ], lib2);
  const ramp2Res = C.check(b2.doc, b2.defs, {gap: 0.2, vertical: 1.0, project: b2.project});
  assert.equal(ramp2Res.findings.length, 1);
  const f2 = ramp2Res.findings[0];
  const m2 = Math.max(f2.horizontal / 0.2, f2.vertical / 1.0);
  near(m2, 0.95 / 1.095, 5e-3, "refinement also tightens bestM when L2 pair already hit (< 1.0)");
}

// ============================================================================
// 8. STEP mesh BVHs are kept per tessellation and placement between checks, within a bound of bytes
// ============================================================================
{
  const lib = [stepDef("L", L_BRACKET_STEP), stepDef("c4", cubeStep(4, 4, 3, "C4"))];
  const board = shift => makeFlatBoard([
    {def: "L", ref: "U1", x: 15, y: 15}, {def: "c4", ref: "U2", x: 22.1 + shift, y: 15},
    {def: "c4", ref: "U3", x: 15, y: 22.3}, {def: "c4", ref: "U4", x: 40, y: 40, angle: 30}
  ], lib);
  const show = r => r.findings.map(f => [f.kind, f.a.ref, f.b.ref, f.actual, f.at, f.at3d].join(" ")).sort();
  const {doc, defs, project} = board(0), opts = {gap: 0.4, vertical: 0.3, project};
  assert.equal(C.letGo(0), 0, "everything can be let go");
  const first = C.check(doc, defs, opts);
  assert.equal(first.stats.meshBuilds, 3, "the first check builds the three meshes it tests");
  const again = C.check(doc, defs, opts);
  assert.equal(again.stats.meshBuilds, 0, "an unchanged board builds nothing");
  assert.deepEqual(show(again), show(first));
  doc.items[1].x += 0.05;
  const moved = C.check(doc, defs, opts);
  assert.equal(moved.stats.meshBuilds, 1, "only the moved part is rebuilt");
  assert.notDeepEqual(show(moved), show(first));
  doc.items[1].x -= 0.05;
  assert.equal(C.check(doc, defs, opts).stats.meshBuilds, 0, "the placement two checks back is still kept");
  // Meshes stay while they fit the bound; past it, the ones unused the longest go first.
  for (const k of [1, 2, 3]) {
    const far = board(k);
    far.doc.items.forEach(i => { i.y += 10; });
    C.check(far.doc, far.defs, {...opts, project: far.project});
  }
  assert.equal(C.check(doc, defs, opts).stats.meshBuilds, 0, "kept across other checks");
  const held = C.letGo(Infinity);
  assert.ok(C.letGo(held - 1) < held);
  assert.equal(C.check(doc, defs, opts).stats.meshBuilds, 0, "the meshes just used are not the first to go");
  C.letGo(0);
  const back = C.check(doc, defs, opts);
  assert.equal(back.stats.meshBuilds, 3, "meshes let go are built again");
  assert.deepEqual(show(back), show(first));
  // Folded, a through-hole part's mesh against the board is clipped at its seat: it is kept
  // apart from the whole mesh its neighbour is tested against.
  const tht = {id: "tht8", name: "tht8", prefix: "J", footprint: {name: "tht8",
    pads: [{number: "1", x: 0, y: 0, w: 1.6, h: 1.6, drill: 1, shape: "round", layer: "Multi", plated: true}],
    model3d: {stepText: makeStepSolids("THT8", [{name: "Body", loops: [rectLoop(-2, -2, 2, 2)], z0: 0, z1: 3},
      {name: "Pin", loops: [S.circleLoop([0, 0], 0.3, true)], z0: -2.5, z1: 0}]), offset: [0, 0, 0], rotation: [0, 0, 0]}}};
  const flex = makeRigidFlexBoard(90, [{def: "tht8", ref: "J1", x: 15, y: 15}, {def: "tht8", ref: "J2", x: 19.2, y: 15}], [tht]);
  const folded = C.check(flex.doc, flex.defs, {gap: 0.25, vertical: 0.25, t: 1, project: flex.project});
  assert.deepEqual(folded.findings.map(f => f.kind + " " + f.a.ref + " " + (f.b?.ref || "board")), ["horizontal J1 J2"], "no board collision from the pins");
}

// ============================================================================
// 9. Dual-BVH search and triangle pair: exact results, the tied contact points it picks and the
//    number of triangle pairs it tests (the values main gave before the shared traversal)
// ============================================================================
{
  const mesh = (x0, y0, z0, x1, y1, z1, loop = rectLoop(x0, y0, x1, y1)) => {
    const res = WaffleSTEPImport.ensure(makeStepSolids("B", [{name: "B", loops: [loop], z0, z1}]));
    let n = 0; for (const p of res.parts) n += p.indices.length / 3;
    const T = new Float64Array(n * 9); let o = 0;
    for (const p of res.parts) for (let i = 0; i < p.indices.length; i++) {
      const v = p.indices[i] * 3; T[o++] = p.positions[v]; T[o++] = p.positions[v + 1]; T[o++] = p.positions[v + 2];
    }
    return C.buildBVH(T);
  };
  const a = mesh(0, 0, 0, 4, 4, 4), b = mesh(5.25, 0.5, 0, 9.25, 4.5, 4), c = mesh(3.5, 1, 0.5, 7.5, 5, 4.5), d = mesh(1, 4.3, 1, 3, 6, 3.5);
  const pick = r => r && {d: r.d, pA: r.pA, pB: r.pB, hit: r.hit, penetration: r.penetration, tests: r.tests};
  assert.deepEqual([C.bvhMeshDistance(a, b, 2), C.bvhMeshDistance(a, c, 1), C.bvhMeshDistance(a, d, 1), C.bvhMeshDistance(c, d, 3)].map(pick), [
    {d: 1.25, pA: [4, 4, 4], pB: [5.25, 4, 4], hit: false, penetration: 0, tests: 52},
    {d: 0, pA: [3.7916666666666665, 2.5, 2.613095238095238], pB: [3.7916666666666665, 2.5, 2.613095238095238], hit: true, penetration: 0.5, tests: 24},
    {d: 0.3000001907348633, pA: [1, 4, 1], pB: [1, 4.300000190734863, 1], hit: false, penetration: 0, tests: 20},
    {d: 0.5, pA: [3.5, 5, 1], pB: [3, 5, 1], hit: false, penetration: 0, tests: 28}
  ]);
  const cylinder = mesh(0, 0, -1, 0, 0, 6, S.circleLoop([3, 2], 2.5, true));
  assert.equal(cylinder.count, 100);
  // Each half-cylinder face is a strip: every quad's first triangle has two bottom corners. The wall's angles at
  // both heights can differ in the last bit of atan2 (Node, not JavaScriptCore); that tie must not flip a quad.
  const wall = WaffleSTEPImport.ensure(makeStepSolids("B", [{name: "B", loops: [S.circleLoop([3, 2], 2.5, true)], z0: -1, z1: 6}])).parts.flatMap(p => {
    const out = []; for (let i = 0; i < p.indices.length; i += 3) out.push([0, 1, 2].map(k => p.positions[p.indices[i + k] * 3 + 2]));
    return out;
  }).filter(z => z.includes(-1) && z.includes(6));
  assert.ok(wall.length === 52 && wall.every((z, i) => z.filter(v => v === -1).length === (i % 2 ? 1 : 2)), "strip quads start at the bottom");
  // The tied contact point follows that triangulation.
  assert.deepEqual(pick(C.bvhMeshDistance(cylinder, a, 3)), {d: 0, pA: [0.94121109301443, 1.9845400430893694, 2.000168866989872],
    pB: [0.94121109301443, 1.9845400430893694, 2.000168866989872], hit: true, penetration: 1.736560533338581, tests: 72}, "a contact tightens the bound");
  const T1 = new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), T2 = new Float64Array([1 + 1e-11, 0, 0, 2, 0, 0, 1.5, 1, 0]), T3 = new Float64Array([0.2, 0.2, 1, 0.4, 0.2, 1, 0.2, 0.4, 2]);
  assert.deepEqual(WaffleMeshDistance.triTriDistance(T1, 0, T2, 0, 1), {dSq: 0, pA: [1, 0, 0], pB: [1.00000000001, 0, 0], hit: true}, "edges 1e-11 apart touch");
  assert.deepEqual(WaffleMeshDistance.triTriDistance(T1, 0, T3, 0, 4), {dSq: 1, pA: [0.19999999999999998, 0.19999999999999998, 0], pB: [0.2, 0.2, 1], hit: false});
  assert.equal(WaffleMeshDistance.triTriDistance(T1, 0, T3, 0, 0.5), null, "farther than the limit");
  const U1 = new Float64Array([0, 0, 0, 2, 0, 0, 0.3, -0.5, 0]), U2 = new Float64Array([1, -1, 1e-11, 1, 1, 1e-11, 1, 0, 1e-3]);
  assert.deepEqual(WaffleMeshDistance.triTriDistance(U1, 0, U2, 0, 1), {dSq: 0, pA: [1, 0, 0], pB: [1, 0, 1e-11], hit: true}, "skew edges 1e-11 apart touch");
  assert.equal(WaffleMeshDistance.gjk(new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]), new Float64Array([2, 2, 2, 3, 2, 2, 2, 3, 2, 2, 2, 3])), 2.886751345948129, "GJK between tetrahedra");
  // Point clouds whose distance depends on GJK keeping only the closest feature of its simplex.
  const F = a => new Float64Array(a);
  assert.equal(WaffleMeshDistance.gjk(F([1.987, 0.527, 1.029, 0.258, 0.789, 1.934, 1.784, 0.064, 1.109, 1.181, 1.231, 0.252]),
    F([2.555, 1.294, 1.786, 2.041, 1.283, 1.38, 1.916, 2.106, 0.22, 2.294, 1.74, 1.533])), 0.8014095855859205);
  assert.equal(WaffleMeshDistance.gjk(F([0.435, 0.969, 1.937, 0.522, 1.737, 0.005, 0.446, 0.549, 0.56, 0.117, 1.997, 0.786, 0.137, 1.302, 1.078, 0.119, 1.208, 1.886, 0.413, 0.337, 0.931, 0.968, 1.317, 1.526]),
    F([1.892, 3.964, 2.246, 0.561, 3.49, 2.573, 1.618, 3.571, 2.057, 0.716, 3.485, 3.269, 0.297, 4.687, 2.615, 1.494, 3.951, 1.799, 1.195, 3.017, 3.221, 1.663, 4.433, 1.542])), 2.267148224424665);
}

// ============================================================================
// 10. The rules as the batch check applies them, and what it says it could not check
// ============================================================================
const ring = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const extruded = (id, rings, z0, z1, more = {}) => ({id, name: id, prefix: "U", footprint: {name: id, pads: [{number: "1", x: 0, y: 0, w: 0.5, h: 0.5}], shapes: [],
  bodies3d: [{type: "extruded", side: "Top", ownerSide: "Top", minZ: z0, maxZ: z1, sourceRecord: id, rings}], ...more}});
const ruleOf = (id, type, props, scopes = []) => ({id, type, name: id, comment: "", enabled: true, priority: 1, ...props,
  ...Object.fromEntries((R.types[type].two ? ["scope", "scope2"] : ["scope"]).map((k, i) => [k, scopes[i] ? WaffleDesignQueryRecord.create(scopes[i]) : WaffleDesignQueryRecord.selector("all")]))});
const clears = (id, props, scopes) => ruleOf(id, "componentClearance", {gap: 0.25, vertical: 0.25, mode: "bodies", fold: "both", board: true, ...props}, scopes);
const check = (b, rules, types = ["componentClearance"]) => {
  const set = R.create();
  set.list = set.list.filter(r => !types.includes(r.type)).concat(rules);
  R.validate(set);
  return DRC.batch(b.doc, b.defs, set, {types, project: b.project, checkMode: "all"});
};
const said = r => r.violations.map(v => v.title + ": " + v.detail);
const flat = (items, lib, enclosure) => {
  const b = makeFlatBoard(items, lib);
  if (enclosure) b.doc.mcad = {version: 1, enclosure: {name: "case", digest: "d", offset: [0, 0, 0], rz: 0, gap: 0.5, ...(enclosure === true ? {} : {text: enclosure})}};
  return b;
};
const named = ref => 'part where component.designator = "' + ref + '"';

// Two bodies break a clearance when they are too close both across and up, also where the two values are equal.
{
  const lib = [stepDef("low", cubeStep(4, 2, 1)), stepDef("high", cubeStep(4, 2, 1), [0, 0, 1.2])], items = [{def: "low", x: 10, y: 10}, {def: "high", x: 14.2, y: 10}];
  assert.deepEqual([[0.25, 0.25], [0.25, 0.2501]].map(([gap, vertical]) => said(check(flat(items, lib), [clears("r", {gap, vertical})])).length), [1, 1]);
}
// A part free inside the opening of a frame.
{
  const lib = [extruded("frame", [ring(-5, -5, 5, 5), ring(-4, -4, 4, 4).reverse()], 0, 3), boxDef("part", 2, 2, 1)];
  assert.deepEqual([20, 23.5].map(x => said(check(flat([{def: "frame", x: 20, y: 20}, {def: "part", x, y: 20}], lib), [clears("r")])).length), [0, 1]);
}
// The first rule that names a pair judges it, whatever body each rule compares.
{
  const b = () => flat([{def: "part", x: 10, y: 10}, {def: "part", x: 14.2, y: 10}], [boxDef("part", 4, 2, 1)]);
  for (const mode of ["bodies", "boxes", "authored"]) assert.deepEqual(said(check(b(), [clears("near", {gap: 0.1, vertical: 0.1}), clears("far", {gap: 1, vertical: 1, mode, priority: 2})])), []);
}
// Two bodies of one part near another part are one finding, the closest.
{
  const two = extruded("two", [ring(-1, -1, 0.85, 1)], 0, 1);
  two.footprint.bodies3d.push({...two.footprint.bodies3d[0], sourceRecord: "b", rings: [ring(-1, -1, 0.95, 1)]});
  const r = check(flat([{def: "two", x: 10, y: 10}, {def: "part", x: 14.1, y: 10}], [two, boxDef("part", 6, 2, 1)]), [clears("r", {gap: 0.3})]);
  assert.equal(r.violations.length, 1);
  near(r.violations[0].actual, 0.15);
}
// A vertical clearance as large as the rule allows puts every two parts of a folded board within reach of each other: more
// pairs than a Set can hold.
{
  const box = i => ({box: [i % 80, Math.floor(i / 80), 0, i % 80 + 0.5, Math.floor(i / 80) + 0.5, 1]}), list = Array.from({length: 5900}, (_, i) => box(i));
  let met = 0;
  assert.equal(C.pairs(list, 2540, true, () => { met++; }), 5900 * 5899 / 2);
  assert.equal(met, 5900 * 5899 / 2);
  // Each two once, whatever cells they share.
  const seen = new Map(), few = list.slice(0, 400);
  C.pairs(few, 1.2, false, (a, b) => { const k = few.indexOf(a) + "|" + few.indexOf(b); seen.set(k, (seen.get(k) || 0) + 1); });
  const near2 = few.flatMap((a, i) => few.slice(i + 1).filter(b => [0, 1].every(k => a.box[k] - b.box[k + 3] <= 1.2 && b.box[k] - a.box[k + 3] <= 1.2)));
  assert.deepEqual([seen.size, new Set(seen.values())], [near2.length, new Set([1])]);
}
// An enclosure holds for every body and the board, with or without a rule. A rule changes the gap of the bodies it names, or exempts them.
{
  const LID = makeStepSolids("Lid", [{loops: [rectLoop(0, -60, 80, 0)], z0: 4, z1: 5}]), lib = [boxDef("tall", 4, 2, 4)];
  const b = () => flat([{def: "tall", x: 10, y: 10}, {def: "tall", x: 30, y: 10}, {def: "tall", x: 50, y: 10}], lib, LID), hit = rules => check(b(), rules).violations.map(v => v.refs[0] + " " + v.ruleId);
  assert.deepEqual(hit([]), ["U1", "U2", "U3"].map(u => u + " enclosure-clearance"));
  assert.deepEqual(hit([clears("one", {}, [named("U1")])]), ["U1", "U2", "U3"].map(u => u + " enclosure-clearance"));
  assert.deepEqual(hit([clears("one", {enclosure: false}, [named("U1")])]), ["U2", "U3"].map(u => u + " enclosure-clearance"));
  assert.deepEqual(hit([clears("one", {enclosure: false}, [named("U1")]), clears("rest", {enclosureGap: 0.1, priority: 2})]), ["U2 rest", "U3 rest"]);
  assert.match(check(b(), []).violations[0].detail, /penetration at least /);
}
// The board rests on a standoff and touches a wall, but may not go into either; a rule as Altium's import makes it does not switch that off.
{
  const post = z1 => makeStepSolids("Post", [{loops: [rectLoop(5, -8, 8, -5)], z0: -4, z1}]), wall = x => makeStepSolids("Wall", [{loops: [rectLoop(x - 2, -60, x, 0)], z0: -4, z1: 6}]);
  const board = (text, rules = []) => check(flat([], [], text), rules).violations.map(v => v.title);
  assert.deepEqual([post(0), post(-0.01), wall(0)].map(t => board(t)), [[], [], []], "contact is no collision");
  assert.deepEqual([post(0.05), wall(0.05), post(6)].map(t => board(t)), [["Board \u2194 case"], ["Board \u2194 case"], ["Board \u2194 case"]]);
  assert.deepEqual(board(post(6), [clears("r", {mode: "authored", board: false, fold: "flat"})]), ["Board \u2194 case"]);
  // So does a round board in a round wall, though the chords of the two curves overlap.
  const round = (r, gap) => { const b = flat([], [], makeStepSolids("Ring", [{loops: [S.circleLoop([50, -50], r + 5, true), S.circleLoop([50, -50], r + gap, false)], z0: -2, z1: 4}]));
    b.doc.outline = Array.from({length: 720}, (_, i) => [50 + r * Math.cos(i * Math.PI / 360), 50 + r * Math.sin(i * Math.PI / 360)]); return check(b, []).violations.length; };
  assert.deepEqual([20, 45].map(r => [0, 0.005, -0.06].map(gap => round(r, gap))), [[0, 0, 1], [0, 0, 1]]);
  // A pin or a screw post may stand in a hole of the board: a free one, or a mounting hole's, which has no body of its own.
  const pin = r => makeStepSolids("Pin", [{loops: [S.circleLoop([30, -20], r, true)], z0: -6, z1: 3}]), hole = {number: "1", w: 3.2, h: 3.2, drill: 3.2, shape: "round", layer: "Multi", plated: false};
  const holed = r => {
    const free = flat([], [], pin(r)), mount = flat([{def: "mh", x: 30, y: 20}], [{id: "mh", name: "mh", prefix: "H", footprint: {name: "mh", pads: [{...hole, x: 0, y: 0}], shapes: [{kind: "circle", layer: "F.Courtyard", x: 0, y: 0, r: 3}]}}], pin(r));
    free.doc.items.push({...hole, id: "h", kind: "pad", x: 30, y: 20, net: ""});
    return [free, mount].map(b => [check(b, []).violations.map(v => v.title), MCST.clearance(b.project, b.doc, MCST.enclosure(pin(r), {name: "case"})).findings.map(f => f.ref)]);
  };
  assert.deepEqual([1.25, 1.6, 1.8].map(holed), [[[[], []], [[], []]], [[[], []], [[], []]], Array(2).fill([["Board \u2194 case"], ["Board"]])]);
  // The panel and mcad_status ask the same question.
  const b = flat([], [], post(6)), r = MCST.clearance(b.project, b.doc, MCST.enclosure(post(6), {name: "case"}));
  assert.deepEqual([r.findings.map(f => [f.id, f.ref, f.kind]), r.incomplete], [[[null, "Board", "collision"]], []]);
}
// Solids that overlap are one solid; a cavity is outside.
{
  const inside = solids => check(flat([{def: "part", x: 20, y: 20}], [boxDef("part", 2, 2, 1)], makeStepSolids("Case", solids)), []).violations.some(v => v.refs[0] === "U1");
  const block = (d = 0) => ({loops: [rectLoop(10 + d, -30 + d, 30 + d, -10 + d)], z0: 1 - d, z1: 8 + d});
  assert.deepEqual([[block()], [block(), block(1)], [block(), block(1), block(2)], [{loops: [rectLoop(10, -30, 30, -10), rectLoop(15, -25, 25, -15, false)], z0: 1, z1: 8}]].map(inside), [true, true, true, false]);
}
// What was not looked at is told and is no pass: a missing or partly read model, a missing enclosure.
{
  const cut = text => text.replace(/=EDGE_LOOP\(.*/, "=UNREAD_LOOP();"), round = makeStepSolids("Can", [{loops: [S.circleLoop([0, 0], 2, true)], z0: 0, z1: 5}]);
  assert.notEqual(cut(round), round);
  const open = (def, rules = [clears("r")], enclosure) => { const r = check(flat([{def: def.id, x: 10, y: 10}], [def], enclosure), rules); return [r.violations.length, R.fullyChecked(r), r.notes.filter(n => /not checked|not loaded/.test(n))]; };
  const not = why => [0, false, ["Component clearance is not checked in full: U1 (" + why + ")."]];
  assert.deepEqual(open(stepDef("can", round)), [0, true, []]);
  assert.deepEqual(open(stepDef("can", cut(round))), not("STEP model only partly read"));
  assert.deepEqual(open(stepDef("can", "ISO-10303-21;\nDATA;\n#1=GARBAGE();\nENDSEC;\nEND-ISO-10303-21;")), not("3D model missing or not readable"));
  assert.deepEqual(open(stepDef("can", undefined)), not("3D model missing or not readable"));
  assert.deepEqual(check(flat([{def: "box", x: 10, y: 10}, {def: "can", x: 12, y: 10}], [boxDef("box", 2, 2, 1), stepDef("can", round)]), [clears("r", {mode: "authored"})]).notes, ["Component clearance is not checked in full: U1 (no 3D body)."]);
  assert.deepEqual(open(stepDef("can", round), [], true), [0, false, ['Enclosure "case" is referenced but not loaded; reload it in the MCAD panel to check enclosure clearance.']]);
  assert.deepEqual(open(stepDef("can", round), [], cut(makeStepSolids("Tube", [{loops: [S.circleLoop([40, -40], 5, true)], z0: 3, z1: 8}]))),
    [0, false, ['The STEP file of enclosure "case" was only partly read, so clearance to its missing faces is not checked.']]);
  // The unread model's estimated body still takes part.
  assert.equal(check(flat([{def: "can", x: 10, y: 10}, {def: "box", x: 10, y: 10}], [stepDef("can", undefined), boxDef("box", 2, 2, 1)]), [clears("r")]).violations.length, 1);
  const b = flat([{def: "can", x: 10, y: 10}], [stepDef("can", cut(round))]), far = MCST.enclosure(makeStepSolids("Far", [{loops: [rectLoop(200, 0, 210, 10)], z0: 0, z1: 1}]), {name: "far"});
  assert.deepEqual(MCST.clearance(b.project, b.doc, far).incomplete, [{id: "p0", ref: "U1", reason: "STEP model only partly read"}]);
  // The 3D view reads the same list, the enclosure included.
  const shown = b => C.leftOut(C.check(b.doc, b.defs, {project: b.project, rules: [], t: 0, gap: 0, vertical: 0}).unassessed), can = [{def: "can", x: 10, y: 10}], tube = makeStepSolids("Tube", [{loops: [S.circleLoop([40, -40], 5, true)], z0: 3, z1: 8}]);
  assert.deepEqual([undefined, true, tube, cut(tube)].map(e => shown(flat(can, [stepDef("can", round)], e))), ["", " \u00b7 enclosure case not loaded, not checked", "", " \u00b7 enclosure case only partly read"]);
  assert.equal(C.leftOut([{id: "a", ref: "U1"}, {id: "b", ref: "U2"}]), " \u00b7 2 parts not fully checked");
}
// So is a body record that is not drawn, and a part without any body. A stored outline stands in for the record.
{
  const odd = (id, body) => { const d = extruded(id, [ring(-2, -1, 2, 1)], 0, 3); Object.assign(d.footprint.bodies3d[0], body); return d; }, part = boxDef("part", 4, 2, 2), empty = {id: "empty", name: "empty", prefix: "L", footprint: {name: "empty", pads: [], shapes: [], height: 7}};
  const over = (def, mode = "bodies") => { const r = check(flat([{def: def.id, x: 10, y: 10}, {def: "part", x: 10, y: 10}], [def, part]), [clears("r", {mode})]); return [r.violations.length, r.unassessed.map(u => u.text.replace("Component clearance is not checked in full: ", ""))]; };
  const undrawn = "U1 (a 3D body that Waffle cannot draw).";
  assert.deepEqual(over(odd("sphere", {type: "unsupported"})), [1, [undrawn]]);
  assert.deepEqual(over(odd("sphere", {type: "unsupported"}), "authored"), [0, [undrawn, "U2 (no 3D body)."]]);
  assert.deepEqual([odd("bare", {rings: []}), odd("thin", {maxZ: 0}), empty].map(d => over(d)), [[0, [undrawn]], [0, [undrawn]], [0, ["U1 (no 3D body)."]]]);
}
// A part that the bill of materials leaves out, or a net tie, has nothing standing on the board when it says nothing of a body, a
// model or a height: it is not named. Every other part without a body is.
{
  const bare = (id, more, fp) => { const d = boxDef(id, 2, 2); delete d.footprint.height; Object.assign(d.footprint, fp); return {...d, ...more}; }, out = {excludeFromBOM: true};
  const noPads = {pads: [], shapes: []}, part = boxDef("part", 4, 2, 2), limits = [clears("r", {mode: "authored"}), ruleOf("h", "componentHeight", {min: 0, max: 3})];
  const keep = {id: "k", kind: "graphic", layer: "Top", keepout: true, points: ring(0, 0, 60, 20), fill: true, closed: true, width: 0, mcadKind: "component", mcadZ: [5, null], keepoutRestrictions: 0};
  const told = (def, item) => { const b = makeFlatBoard([{def: def.id, x: 10, y: 10}, {def: "part", x: 12, y: 10}], [def, part]); Object.assign(b.doc.items[0], item); b.doc.items.push(keep);
    return check(b, limits, ["componentClearance", "componentHeight", "componentArea"]).unassessed.filter(u => u.ids?.includes("p0")).map(u => u.type).filter((t, i, a) => a.indexOf(t) === i).sort(); };
  const all = ["componentArea", "componentClearance", "componentHeight"];
  assert.deepEqual(told(bare("plain")), all);
  assert.deepEqual([[bare("flag", out)], [bare("kind", {componentKind: "standardNoBom"})], [bare("tie", {}, {netTie: true})], [bare("own"), out], [bare("part tie"), {componentKind: "netTie"}], [bare("print", out, noPads)]].map(a => told(...a)), [[], [], [], [], [], []]);
  // What it does say of a body counts, and so does a footprint that is not there.
  assert.deepEqual(told({...stepDef("lost", undefined), ...out}), all);
  assert.deepEqual(told(bare("jumper", {componentKind: "jumper"})), all);
  assert.deepEqual(told({...bare("high", out), height: 2}), ["componentClearance"]);
  assert.deepEqual(told({id: "gone", name: "gone", prefix: "U", ...out}), all);
  // A model is measured at the size its footprint gives it, so a scale leaves nothing to tell.
  const scaled = scale => { const d = stepDef("scaled", cubeStep(2, 2, 1)); d.footprint.model3d.scale = scale; return d; };
  assert.deepEqual([told(scaled([1, 1, 1])), told(scaled([1, 1, 2]))], [[], []]);
  const high = scale => { const b = flat([{def: "scaled", x: 10, y: 10}], [scaled(scale)]); return [WafflePartBody.heights(b.project, b.doc, b.defs)(b.doc.items[0]).height, C.bodies(b.doc, b.defs, {project: b.project}).list[0].z1]; };
  assert.deepEqual([high([1, 1, 1]), high([1, 1, 2])], [[1, 1], [2, 2]]);
}
// Bodies and the board anywhere in space, for a board that is part of an assembly.
{
  const b = flat([{def: "part", x: 10, y: 10}], [boxDef("part", 2, 2, 1)]), drilled = {id: "h", kind: "pad", number: "", x: 40, y: 30, w: 3, h: 3, drill: 3, shape: "round", layer: "Multi", net: "", plated: false};
  b.doc.items.push(drilled);
  const away = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0, 50, 1], B = C.bodies(b.doc, b.defs, {project: b.project, holes: true}), at = C.boardBVH(B.model), moved = C.boardBVH(B.model, {matrix: away});
  assert.deepEqual([...moved.box].map((v, i) => Math.round((v - at.box[i]) * 1e6) / 1e6), [100, 0, 50, 100, 0, 50]);
  assert.equal(C.pointInsideBVH(at, [40, -30, 0.8]), false, "the drilled hole is open");
  assert.equal(C.pointInsideBVH(C.boardBVH(C.bodies(b.doc, b.defs, {project: b.project, holes: false}).model), [40, -30, 0.8]), true);
  const [part] = B.list, copy = {...part, M: part.M.map((v, i) => i === 12 ? v + 100 : v), box: part.box.map((v, i) => i % 3 ? v : v + 100)};
  assert.ok(C.bvhOf(part).box[0] + 100 - C.bvhOf(copy).box[0] < 1e-9, "a copied body has a tree of its own");
}

// ============================================================================
// 11. Height: the 3D body a part shows, else its component height; never an estimate
// ============================================================================
{
  const limit = [ruleOf("h", "componentHeight", {min: 0, max: 3})], bare = (id, more) => { const d = boxDef(id, 4, 2); delete d.footprint.height; return {...d, ...more}; };
  const asset = cubeStep(4, 2, 8), stored = extruded("stored", [ring(-2, -1, 2, 1)], 0, 0.254, {bodyModels: [{id: "m", stepText: asset}]});
  Object.assign(stored.footprint.bodies3d[0], {type: "step", modelId: "m", at: [0, 0], angle: 0, dz: 0, rotation: [0, 0, 0]});
  // A model kept as its packed file, as an opened folder project has it, is read like any other.
  const packed = require("node:zlib").deflateSync(Buffer.from(cubeStep(4, 2, 7.5))).toString("base64"), native = stepDef("native", undefined);
  Object.assign(native.footprint.model3d, {file: "n.step", model: {sha256: "0".repeat(64), byteLength: 1}, zlib: packed});
  const lib = [boxDef("height", 4, 2, 8), extruded("body", [ring(-2, -1, 2, 1)], 0, 8), extruded("low", [ring(-2, -1, 2, 1)], 0, 2, {height: 8}), stepDef("model", asset), stored,
    {...stepDef("lying", asset)}, native, bare("symbol", {height: 8}), bare("parameter", {parameters: {Height: "8mm"}}), bare("none"), stepDef("lost", undefined)];
  lib.find(d => d.id === "lying").footprint.model3d.rotation = [90, 0, 0];
  const b = makeFlatBoard(lib.map((d, i) => ({def: d.id, ref: d.id, x: 5 + i * 7, y: 10, layer: i % 2 ? "Bottom" : "Top"})), lib), r = check(b, limit, ["componentHeight"]);
  assert.deepEqual(r.violations.map(v => v.title + " " + Math.round(v.actual * 1000) / 1000).sort(), ["body 8", "height 8", "model 8", "native 7.5", "parameter 8", "stored 8", "symbol 8"]);
  assert.deepEqual(r.notes.filter(n => /^Height/.test(n)).sort(), ["Height is not checked in full: lost (3D model missing or not readable).", "Height is not checked in full: none (no 3D body or height)."]);
  assert.deepEqual(r.unassessed.map(u => [u.type, u.ids]), [["componentHeight", ["p9"]], ["componentHeight", ["p10"]]]);
  assert.equal(R.fullyChecked(check(b, [ruleOf("any", "componentHeight", {min: 0})], ["componentHeight"])), true, "a rule without a limit asks nothing");
  // While editing, a model no full check has read stands in with its stored height.
  const own = makeStepSolids("Other", [{loops: [rectLoop(-2, -1, 2, 1)], z0: 0, z1: 7}]), late = makeFlatBoard([{def: "model", x: 10, y: 10}], [stepDef("model", own)]), set = R.create();
  set.list.push(...limit);
  const online = () => R.drc(late.doc, late.defs, set, {project: late.project, checkMode: "online", types: ["componentHeight"]}).violations.length;
  assert.deepEqual([online(), check(late, limit, ["componentHeight"]).violations.length, online()], [0, 1, 1]);
  // The active variant's alternate is what stands on the board.
  const v = makeFlatBoard([{def: "low", ref: "U1", x: 10, y: 10}], lib);
  v.project.variants = [{id: "v", name: "V", parts: {p0: {fitted: true, alternate: {def: "body"}}}}]; v.project.activeVariant = "v";
  assert.equal(WaffleVariants.modelDef(v.project, v.doc.items[0], v.defs)?.id, "body");
  assert.deepEqual(check(v, limit, ["componentHeight"]).violations.map(x => x.actual), [8]);
}

// ============================================================================
// 12. Component keep-outs and keep-ins of a mechanical exchange
// ============================================================================
{
  const area = (id, kind, box, z, layer = "Top") => ({id, kind: "graphic", layer, ...(layer !== "Keepout" && {keepout: true}), points: ring(...box), fill: true, closed: true, width: 0, mcadKind: kind, keepoutRestrictions: 0, ...(z && {mcadZ: z})});
  const L = stepDef("ell", L_BRACKET_STEP), lib = [boxDef("tall", 4, 2, 8), boxDef("low", 4, 2, 1), L, boxDef("guess", 4, 2)];
  delete lib[3].footprint.height;
  const run = (parts, areas) => { const b = makeFlatBoard(parts, lib); b.doc.items.push(...areas); const r = DRC.batch(b.doc, b.defs, R.create(), {project: b.project, checkMode: "all"});
    return [r.violations.filter(v => v.type === "componentArea").map(v => v.title), r.unassessed.filter(u => u.type === "componentArea").map(u => u.text)]; };
  const parts = [{def: "tall", x: 10, y: 10}, {def: "low", x: 30, y: 10}, {def: "low", x: 30, y: 10, layer: "Bottom"}], not = (ref, why) => "Component keep-outs are not checked in full: " + ref + " (" + why + ").";
  assert.deepEqual(run(parts, [area("a", "component", [0, 0, 60, 20])]), [["U1 is in a component keep-out", "U2 is in a component keep-out"], []], "one side, any height");
  assert.deepEqual(run(parts, [area("a", "component", [0, 0, 60, 20], null, "Keepout")])[0].length, 3, "both sides");
  assert.deepEqual(run(parts, [area("a", "component", [12, 0, 28, 20])]), [[], []], "contact is no conflict");
  assert.deepEqual(run(parts, [area("a", "component", [0, 0, 60, 20], [3, null])]), [["U1 is in a component keep-out that starts 3 mm above the board"], []]);
  assert.deepEqual(run(parts, [area("a", "component", [0, 0, 60, 20], [8, 20])]), [[], []]);
  // 0 to 3 mm: legacy unmarked [0, 3] keeps the pre-0.8.8 IDF compatibility heuristic; 0.9+ mcadVolume: true strictly forbids [0, 3].
  assert.deepEqual(run(parts, [area("a", "component", [0, 0, 60, 20], [0, 3])]), [["U1 is in a component keep-out and rises above its 3 mm"], [not("U2", "a component keep-out up to 3 mm that may allow lower parts")]]);
  const volArea = {...area("a", "component", [0, 0, 60, 20], [0, 3]), mcadVolume: true};
  assert.deepEqual(run(parts, [volArea]), [["U1 is in a component keep-out up to 3 mm above the board", "U2 is in a component keep-out up to 3 mm above the board"], []], "volumetric [0, 3] flags parts inside [0, 3] without unsure");
  const raisedDef = {id: "raised", name: "raised", prefix: "U", footprint: {name: "raised", pads: [], shapes: [],
    bodies3d: [{type: "extruded", side: "Top", ownerSide: "Top", layer: "Mechanical 13", identifier: "B", sourceRecord: "", modelId: "", at: [0, 0], angle: 0, dz: 0, rotation: [0, 0, 0], minZ: 4, maxZ: 6, rings: [ring(-2, -1, 2, 1)]}]}};
  const bRaised = makeFlatBoard([{def: "raised", x: 10, y: 10}], [raisedDef]);
  bRaised.doc.items.push(volArea);
  const rRaised = DRC.batch(bRaised.doc, bRaised.defs, R.create(), {project: bRaised.project, checkMode: "all"});
  assert.deepEqual([rRaised.violations.filter(v => v.type === "componentArea").length, rRaised.unassessed.filter(u => u.type === "componentArea").length], [0, 0], "part standing above volumetric [0, 3] is clear");
  // Accepting a [0, 3] component keep-out through WaffleMCAD sets mcadVolume: true so enclosure bosses and IDX volumes are strictly enforced.
  if (globalThis.WaffleMCAD) {
    const bAcc = makeFlatBoard([{def: "low", x: 10, y: 10}], lib);
    const rec = WaffleMCAD.receive(bAcc.project, bAcc.doc, {kind: "changes", keepouts: [{ident: {scope: "T", number: "boss1"}, kind: "component", layer: "Top", points: ring(0, 0, 20, 20), z0: 0, z1: 3}]});
    WaffleMCAD.accept(bAcc.project, bAcc.doc, rec.proposals[0].id);
    const added = bAcc.doc.items.find(i => i.mcadKind === "component");
    assert.equal(added.mcadVolume, true);
    const rAcc = DRC.batch(bAcc.doc, bAcc.defs, R.create(), {project: bAcc.project, checkMode: "all"});
    assert.deepEqual([rAcc.violations.filter(v => v.type === "componentArea").length, rAcc.unassessed.filter(u => u.type === "componentArea").length], [1, 0], "accepted volumetric [0, 3] keep-out strictly flags 1 mm part");
  }
  // Waffle.validate validates turnedOver, modelTurned, mcadZ, and mcadVolume.
  {
    const vp = Waffle.project("val"), vd = vp.documents.find(d => d.kind === "pcb");
    vp.library.push({id: "d1", name: "D", prefix: "U", turnedOver: true, modelTurned: false, footprint: {name: "F", pads: [], shapes: []}});
    vd.items.push({id: "k1", kind: "graphic", layer: "Top", keepout: true, points: [[0, 0], [10, 0], [10, 10]], fill: true, closed: true, width: 0, mcadKind: "component", mcadZ: [0, 3], mcadVolume: true});
    Waffle.validate(vp);
    assert.throws(() => Waffle.validate({...vp, library: [{...vp.library[0], turnedOver: "yes"}]}));
    assert.throws(() => Waffle.validate({...vp, library: [{...vp.library[0], modelTurned: 1}]}));
    assert.throws(() => Waffle.validate({...vp, documents: [{...vd, items: [{...vd.items[0], mcadZ: [0]}]}]}));
    assert.throws(() => Waffle.validate({...vp, documents: [{...vd, items: [{...vd.items[0], mcadVolume: "yes"}]}]}));
  }
  // A keep-in: wholly inside the areas of the face together, and no higher than the highest of them there.
  assert.deepEqual(run(parts, [area("a", "keepin", [0, 0, 60, 20], [0, 8])]), [[], []]);
  assert.deepEqual(run(parts, [area("a", "keepin", [0, 0, 30, 20]), area("b", "keepin", [30, 0, 60, 20])]), [[], []], "across two areas that meet");
  assert.deepEqual(run(parts, [area("a", "keepin", [0, 0, 29, 20])]), [["U2 is not wholly inside the component keep-in"], []]);
  assert.deepEqual(run(parts, [area("a", "keepin", [0, 0, 60, 20], [0, 2]), area("b", "keepin", [5, 5, 15, 15], [0, 8])]), [[], []]);
  assert.deepEqual(run(parts, [area("a", "keepin", [0, 0, 60, 20], [0, 2])]), [["U1 rises above the 2 mm of the component keep-in"], []]);
  // The shape itself counts: an area in the notch of an L.
  assert.deepEqual([[30.5, 26, 34, 29], [27, 26, 34, 29]].map(box => run([{def: "ell", x: 30, y: 30}], [area("a", "component", box)])[0].length), [0, 1]);
  // An estimated height proves nothing.
  assert.deepEqual(run([{def: "guess", x: 10, y: 10}], [area("a", "component", [0, 0, 60, 20], [5, null])]), [[], [not("U1", "no 3D body or height")]]);
  assert.deepEqual(run(parts, [area("a", "route", [0, 0, 60, 20])]), [[], []]);
}
// A check on the editor's thread asks for the module that measures bodies where a mechanical exchange bounds them, whatever the rules.
{
  const collisions = globalThis.WaffleCollision3D, lazy = globalThis.WaffleLazy, board = items => ({kind: "pcb", items});
  try {
    delete globalThis.WaffleCollision3D;
    globalThis.WaffleLazy = {modules: () => ["WaffleCollision3D"]};
    assert.deepEqual([[], [{mcadKind: "component"}], [{mcadKind: "keepin"}], [{mcadKind: "route"}]].map(items => WaffleRules.modulesFor({list: []}, board(items))), [[], ["WaffleCollision3D"], ["WaffleCollision3D"], []]);
    assert.deepEqual(WaffleRules.modulesFor({list: []}, {...board([]), mcad: {enclosure: {name: "case"}}}), ["WaffleCollision3D"]);
  } finally { globalThis.WaffleCollision3D = collisions; globalThis.WaffleLazy = lazy; }
}
// What a height remembers of a STEP file does not keep the file once its project is gone.
{
  let gc = null;
  try { require("node:v8").setFlagsFromString("--expose-gc"); gc = require("node:vm").runInNewContext("gc"); } catch {}
  if (gc) {
    const held = () => { gc(); gc(); const m = process.memoryUsage(); return m.heapUsed + m.external; };
    const measure = () => {
      const lib = Array.from({length: 20}, (_, i) => stepDef("big" + i, Buffer.alloc(1e6, "unread" + i + ";").toString("latin1")));
      const b = makeFlatBoard(lib.map((d, i) => ({def: d.id, x: 5 + i, y: 10})), lib), of = WafflePartBody.heights(b.project, b.doc, b.defs, {});
      return b.doc.items.filter(i => i.kind === "part").map(i => of(i).reason);
    };
    // The reader keeps 128 MB of the files it read last: as much of others before as after.
    const others = name => { for (let i = 0; i < 66; i++) WaffleSTEPImport.ensure(Buffer.alloc(2.1e6, name + i + ";").toString("latin1")); };
    others("before");
    const before = held(), reasons = measure();
    others("after");
    const kept = held() - before;
    assert.deepEqual(reasons, Array(20).fill("3D model missing or not readable"));
    assert.ok(kept < 5e6, "20 files of 1 MB are gone with their project, " + Math.round(kept / 1e6) + " MB kept");
  }
}
