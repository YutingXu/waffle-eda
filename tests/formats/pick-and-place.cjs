"use strict";
// Pick-and-place true pad centroids and per-assembler rotation offsets
// (app/packages/fab-outputs/pick-and-place.js + fab-outputs.js + output-jobs.js).
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};

for (const m of [
  "model", "parts", "spatial", "pcb-appearance", "pcb-pours", "stackup", "board-shape",
  "rigid-flex", "zip", "variants", "bom", "rules", "altium-rules", "connectivity", "drc",
  "messages", "erc", "pcb-edit", "pick-and-place", "fab-outputs", "fab-presets",
  "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "step-export", "kicad-export",
  "kicad-schematic", "ipc2581", "panel", "waivers", "drc-waivers", "output-jobs",
  "release-worker-modules"
]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));

const A = Waffle, P = WafflePickAndPlace, F = WaffleFabOutputs, J = WaffleOutputJobs, V = WaffleVariants;
const DATE = new Date(Date.UTC(2026, 10, 18, 12, 0, 0));
const near = (a, b, tol = 1e-4, msg) => assert.ok(Math.abs(a - b) <= tol, (msg ? msg + ": " : "") + a + " vs " + b);
const nearPt = (a, b, tol = 1e-4, msg) => { near(a[0], b[0], tol, (msg || "") + " x"); near(a[1], b[1], tol, (msg || "") + " y"); };
const text = d => typeof d === "string" ? d : new TextDecoder().decode(d);
const parseCsv = raw => raw.trim().split(/\r?\n/).map(line =>
  (line.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).slice(0, -1).map(c => c.replace(/,$/, "").replace(/^"|"$/g, "").replace(/""/g, "\""))
);

// ---- 1. Angle normalization ----------------------------------------------------
{
  assert.equal(Object.is(P.normalizeAngle(-0), 0), true, "no -0");
  assert.equal(P.normalizeAngle(360), 0);
  assert.equal(P.normalizeAngle(720), 0);
  assert.equal(P.normalizeAngle(-90), 270);
  assert.equal(P.normalizeAngle(-450), 270);
  assert.equal(P.normalizeAngle(359.9999999999), 0, "snap near 360 to 0");
  assert.equal(P.normalizeAngle(45.5), 45.5);
  assert.equal(P.normalizeAngle(270, "(-180,180]"), -90);
  assert.equal(P.normalizeAngle(-180, "(-180,180]"), 180);
  assert.equal(P.normalizeAngle(180, "(-180,180]"), 180);
  assert.equal(P.normalizeAngle(-0, "(-180,180]"), 0);
}

// ---- 2. Asymmetric footprint: origin != pad centroid (all 4 modes) -------------
{
  // L-shaped asymmetric 3-pad footprint with unequal pad sizes:
  // Pad 1: (0, 0) 2x2 (area 4), Pad 2: (4, 0) 1x1 (area 1), Pad 3: (0, 2) 1x1 (area 1)
  // Local pad extents:
  //   x: [0-1, 4+0.5] = [-1, 4.5] -> bbox center x = 1.75
  //   y: [0-1, 2+0.5] = [-1, 2.5] -> bbox center y = 0.75
  // Pad-center mean:
  //   x: (0 + 4 + 0)/3 = 4/3, y: (0 + 0 + 2)/3 = 2/3
  // Area-weighted centroid (areas 4, 1, 1 -> sum 6):
  //   x: (4*0 + 1*4 + 1*0)/6 = 2/3, y: (4*0 + 1*0 + 1*2)/6 = 1/3
  const fp = {
    name: "ASYM_3",
    pads: [
      {number: "1", x: 0, y: 0, w: 2, h: 2, shape: "rect", layer: "Top"},
      {number: "2", x: 4, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"},
      {number: "3", x: 0, y: 2, w: 1, h: 1, shape: "rect", layer: "Top"}
    ],
    shapes: []
  };
  const item = {id: "p1", kind: "part", ref: "U1", x: 10, y: 20, angle: 0, layer: "Top"};

  const bbox = P.padCentroid(item, fp, "Top", {mode: "pad-bbox"});
  nearPt(bbox.local, [1.75, 0.75], 1e-6, "pad-bbox local");
  nearPt(bbox.at, [11.75, 20.75], 1e-6, "pad-bbox world");
  nearPt(bbox.delta, [1.75, 0.75], 1e-6, "pad-bbox delta");
  nearPt(bbox.deltaCam, [1.75, -0.75], 1e-6, "pad-bbox deltaCam");
  assert.equal(bbox.source, "pads-smd");
  assert.equal(bbox.padCount, 3);

  const mean = P.padCentroid(item, fp, "Top", {mode: "pad-mean"});
  nearPt(mean.local, [4 / 3, 2 / 3], 1e-6, "pad-mean local");
  nearPt(mean.at, [10 + 4 / 3, 20 + 2 / 3], 1e-6, "pad-mean world");

  const area = P.padCentroid(item, fp, "Top", {mode: "pad-area"});
  nearPt(area.local, [2 / 3, 1 / 3], 1e-6, "pad-area local");
  nearPt(area.at, [10 + 2 / 3, 20 + 1 / 3], 1e-6, "pad-area world");

  const orig = P.padCentroid(item, fp, "Top", {mode: "origin"});
  nearPt(orig.at, [10, 20], 1e-6, "origin");
  assert.equal(orig.source, "origin");

  // Rigid-body invariance under rotation (0°, 30°, 45°, 90°, 180°, 270°):
  // The local centroid must rotate strictly with Waffle.world([1.75, 0.75], rotatedItem).
  for (const angle of [0, 30, 45, 90, 180, 270]) {
    const rotItem = {...item, angle};
    const r = P.padCentroid(rotItem, fp, "Top", {mode: "pad-bbox"});
    nearPt(r.at, A.world([1.75, 0.75], rotItem), 1e-6, "rigid rotation " + angle + "°");
  }
}

// ---- 3. Bottom-side mirrored components (flip + item.mirror) & rotated pads ----
{
  const proj = A.project("MirrorPnP", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
  proj.library.push({
    id: "hdr", name: "Pin1Origin", prefix: "J",
    symbol: {pins: [], shapes: []},
    footprint: {
      name: "HDR_1x4",
      // Pin 1 at origin (0, 0), pins 1..4 along +X at pitch 2.54 mm -> local centroid = (3.81, 0).
      pads: [0, 1, 2, 3].map(i => ({number: String(i + 1), x: i * 2.54, y: 0, w: 1.6, h: 1.6, drill: 1.0, shape: "round", layer: "Multi"})),
      shapes: []
    }
  });
  // J1 will be flipped to Bottom via WafflePCBEdit.flip (creates def.mirrorOf and negates angle: 30° -> 330°).
  doc.items.push({id: "j1", kind: "part", def: "hdr", ref: "J1", value: "HDR4", x: 20, y: 15, angle: 30, layer: "Top", pinNets: {}});
  WafflePCBEdit.flip(doc, proj, ["j1"]);
  const flippedAngle = doc.items.find(i => i.ref === "J1").angle;
  // J2 uses direct item.mirror = true on Bottom at the same post-flip angle with the original unmirrored def.
  doc.items.push({id: "j2", kind: "part", def: "hdr", ref: "J2", value: "HDR4", x: 40, y: 25, angle: flippedAngle, layer: "Bottom", mirror: true, pinNets: {}});

  const defs = new Map(proj.library.map(d => [d.id, d]));
  const j1 = doc.items.find(i => i.ref === "J1"), j2 = doc.items.find(i => i.ref === "J2");
  const fp1 = defs.get(j1.def).footprint, fp2 = defs.get(j2.def).footprint;

  const c1 = P.padCentroid(j1, fp1, "Bottom");
  const c2 = P.padCentroid(j2, fp2, "Bottom");
  // Both flipped-via-def and mirrored-via-flag must place centroid at the exact midpoint of pins 1 and 4!
  const p1_a = WafflePCBAppearance.padCenter(fp1.pads[0], j1), p1_b = WafflePCBAppearance.padCenter(fp1.pads[3], j1);
  const p2_a = WafflePCBAppearance.padCenter(fp2.pads[0], j2), p2_b = WafflePCBAppearance.padCenter(fp2.pads[3], j2);
  nearPt(c1.at, [(p1_a[0] + p1_b[0]) / 2, (p1_a[1] + p1_b[1]) / 2], 1e-6, "flipped def bottom centroid");
  nearPt(c2.at, [(p2_a[0] + p2_b[0]) / 2, (p2_a[1] + p2_b[1]) / 2], 1e-6, "item.mirror bottom centroid");
  nearPt(c1.delta, c2.delta, 1e-6, "flip and item.mirror produce identical centroid delta");

  // Rotated pad extents (e.g. a 4x1 rect pad rotated 90° at (2, 0) has x in [1.5, 2.5], y in [-2, 2]).
  // Combined with a 1x1 square pad at (-2, 0) (x in [-2.5, -1.5], y in [-0.5, 0.5]):
  //   x in [-2.5, 2.5] -> cx = 0; y in [-2, 2] -> cy = 0.
  const rotPadFp = {
    name: "ROT_PAD",
    pads: [
      {number: "1", x: 2, y: 0, w: 4, h: 1, angle: 90, shape: "rect", layer: "Top"},
      {number: "2", x: -2, y: 0, w: 1, h: 1, angle: 0, shape: "rect", layer: "Top"}
    ]
  };
  const rcp = P.padCentroid({x: 0, y: 0, angle: 0, layer: "Top"}, rotPadFp, "Top");
  nearPt(rcp.local, [0, 0], 1e-6, "rotated pad extents");

  // Rotated oval, roundrect, ellipse, octagon, and custom polygon pads.
  const shapesFp = {
    name: "SHAPES",
    pads: [
      {number: "1", x: 0, y: 0, w: 2, h: 1, angle: 45, shape: "oval", layer: "Top"},
      {number: "2", x: 4, y: 0, w: 2, h: 1, angle: 45, shape: "roundrect", roundRectRatio: 0.25, layer: "Top"},
      {number: "3", x: 0, y: 4, w: 2, h: 1, angle: 30, shape: "ellipse", layer: "Top"},
      {number: "4", x: 4, y: 4, w: 2, h: 1, angle: 0, shape: "octagon", layer: "Top"},
      {number: "5", x: 2, y: 2, w: 2, h: 2, angle: 0, shape: "custom", poly: [[-1, -1], [1, -1], [1, 1], [-1, 1]], layer: "Top"}
    ]
  };
  const sc = P.padCentroid({x: 5, y: 5, angle: 0, layer: "Top"}, shapesFp, "Top", {mode: "pad-area"});
  assert.equal(sc.padCount, 5);
  assert.ok(Number.isFinite(sc.at[0]) && Number.isFinite(sc.at[1]));
}

// ---- 4. SMD vs THT vs Mechanical-only pads & padless fallback ------------------
{
  const item = {x: 10, y: 10, angle: 0, layer: "Top"};

  // SMD pads at (-1, 0) & (1, 0) + an asymmetric NPTH alignment peg at (10, 10)
  const smdPlusMech = {
    name: "CONN_SMD_PEG",
    pads: [
      {number: "1", x: -1, y: 0, w: 0.6, h: 1.2, shape: "rect", layer: "Top"},
      {number: "2", x: 1, y: 0, w: 0.6, h: 1.2, shape: "rect", layer: "Top"},
      {number: "", x: 10, y: 10, w: 1.5, h: 1.5, drill: 1.5, plated: false, shape: "round", layer: "Multi"}
    ]
  };
  const cElec = P.padCentroid(item, smdPlusMech, "Top", {padFilter: "electrical"});
  nearPt(cElec.local, [0, 0], 1e-6, "NPTH mechanical hole ignored in electrical mode");
  assert.equal(cElec.padCount, 2);
  assert.equal(cElec.ignoredPadCount, 1);
  assert.equal(cElec.source, "pads-smd");

  const cAll = P.padCentroid(item, smdPlusMech, "Top", {padFilter: "all"});
  assert.equal(cAll.padCount, 3);
  assert.ok(cAll.local[0] > 4, "all mode includes mechanical hole");

  // Mixed SMD signal pins (at y = -2) + plated THT shield legs (at y = +4) + NPTH peg (at y = +20)
  const mixed = {
    name: "USB_C_MIXED",
    pads: [
      {number: "A1", x: -1, y: -2, w: 0.4, h: 1.0, shape: "rect", layer: "Top"},
      {number: "A2", x: 1, y: -2, w: 0.4, h: 1.0, shape: "rect", layer: "Top"},
      {number: "S1", x: -3, y: 4, w: 1.6, h: 1.6, drill: 0.8, plated: true, shape: "round", layer: "Multi"},
      {number: "S2", x: 3, y: 4, w: 1.6, h: 1.6, drill: 0.8, plated: true, shape: "round", layer: "Multi"},
      {number: "", x: 0, y: 20, w: 1.0, h: 1.0, drill: 1.0, plated: false, shape: "round", layer: "Multi"}
    ]
  };
  const mixElec = P.padCentroid(item, mixed, "Top", {padFilter: "electrical"});
  assert.equal(mixElec.padCount, 4);
  assert.equal(mixElec.source, "pads-electrical");
  // y spans [-2.5, 4.8] -> center y = 1.15
  nearPt(mixElec.local, [0, 1.15], 1e-6, "electrical includes SMD + plated THT, ignores NPTH");

  const mixSmd = P.padCentroid(item, mixed, "Top", {padFilter: "smd"});
  assert.equal(mixSmd.padCount, 2);
  assert.equal(mixSmd.source, "pads-smd");
  nearPt(mixSmd.local, [0, -2], 1e-6, "smd mode prefers SMD pads only");

  // Mechanical-only component (e.g. standoff with only NPTH holes) falls back to mechanical pads
  const mechOnly = {
    name: "MOUNT_PAIR",
    pads: [
      {number: "", x: 2, y: 0, w: 3.2, h: 3.2, drill: 3.2, plated: false, shape: "round", layer: "Multi"},
      {number: "", x: 6, y: 0, w: 3.2, h: 3.2, drill: 3.2, plated: false, shape: "round", layer: "Multi"}
    ]
  };
  const cMech = P.padCentroid(item, mechOnly, "Top");
  nearPt(cMech.local, [4, 0], 1e-6, "mechanical-only falls back to mechanical pads");
  assert.equal(cMech.source, "pads-mechanical");

  // Padless component falls back to component origin
  const padless = {name: "LOGO", pads: [], shapes: []};
  const cNone = P.padCentroid(item, padless, "Top");
  nearPt(cNone.at, [10, 10], 1e-6, "padless falls back to origin");
  assert.equal(cNone.source, "fallback-origin");
}

// ---- 5. Per-assembler rotation offset tables & bottom-layer conventions --------
{
  const part = (ref, fpName, angle, side = "Top", extra = {}) => ({
    item: {ref, angle, layer: side, value: extra.value || "", parameters: extra.itemParams || {}, ...(extra.pnpRotationOffset != null ? {pnpRotationOffset: extra.pnpRotationOffset} : {})},
    def: {name: fpName, footprintName: fpName, parameters: extra.defParams || {}},
    fp: {name: fpName, pads: []},
    side
  });

  // JLCPCB built-in table (note: Waffle angle is CW, so base CCW = norm360(-angle))
  assert.equal(P.resolveRotation(part("U1", "SOT-23-5", 0), {assembler: "jlcpcb"}).rotation, 180, "JLC SOT-23-5 +180");
  assert.equal(P.resolveRotation(part("U2", "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm", 0), {assembler: "jlcpcb"}).rotation, 270, "JLC KiCad-prefixed SOIC-8 +270");
  assert.equal(P.resolveRotation(part("U3", "LQFP-48_7x7mm", -90), {assembler: "jlcpcb"}).rotation, 0, "JLC QFP at 90° CCW + 270° = 0°");
  assert.equal(P.resolveRotation(part("U4", "QFN-32-1EP", 0), {assembler: "jlcpcb"}).rotation, 270, "JLC QFN +270");
  assert.equal(P.resolveRotation(part("U5", "TSSOP-16", 0), {assembler: "jlcpcb"}).rotation, 270, "JLC TSSOP +270");
  assert.equal(P.resolveRotation(part("D1", "D_SOD-123", 0), {assembler: "jlcpcb"}).rotation, 180, "JLC diode +180");
  assert.equal(P.resolveRotation(part("D2", "LED_0603", -90), {assembler: "jlcpcb"}).rotation, 270, "JLC LED at 90° CCW + 180° = 270°");
  assert.equal(P.resolveRotation(part("J1", "USB-C-16P", 0), {assembler: "jlcpcb"}).rotation, 0, "JLC USB-C 0° baseline");
  assert.equal(P.resolveRotation(part("R1", "R_0603", 90), {assembler: "jlcpcb"}).rotation, 270, "JLC 0603 resistor no offset");

  // PCBWay uses top-view CCW with 0° IPC-7351 baseline
  assert.equal(P.resolveRotation(part("U1", "SOT-23-5", -90, "Bottom"), {assembler: "pcbway"}).rotation, 90, "PCBWay bottom top-view CCW");

  // MacroFab / Eurocircuits / Generic IPC-7351B mirror bottom-side rotation: (360 - topCCW) % 360
  for (const asm of ["macrofab", "eurocircuits", "ipc-7351"]) {
    // Waffle angle = -30 -> topCCW = 30° -> bottom-view-mirror = 330°
    const rBot = P.resolveRotation(part("U1", "SOIC-8", -30, "Bottom"), {assembler: asm});
    assert.equal(rBot.baseRotation, 30);
    assert.equal(rBot.rotation, 330, asm + " bottom-view mirror");
    const rTop = P.resolveRotation(part("U1", "SOIC-8", -30, "Top"), {assembler: asm});
    assert.equal(rTop.rotation, 30, asm + " top unchanged");
  }

  // Custom assembler with bottom-view-x (180 - topCCW), cw direction, and (-180, 180] range
  const rCustom = P.resolveRotation(part("U1", "QFN-16", -30, "Bottom"), {
    assembler: "custom",
    bottomConvention: "bottom-view-x",
    rotationOverrides: [{footprint: "QFN-*", offset: 90, bottomOffset: -90}],
    angleRange: "(-180,180]"
  });
  // topCCW = 30 -> bottom-view-x = 150 -> bottomOffset -90 -> 60
  assert.equal(rCustom.rotation, 60, "custom bottom-view-x with distinct bottomOffset");
}

// ---- 6. Override parsing, formatting, specificity & tier precedence ------------
{
  const parsed = P.parseOverrides("U1:+90, SOT-23*:+180, mpn:C12345:-90, val:LED_RED+=45, /QFN-.*/:+270");
  assert.equal(parsed.length, 5);
  assert.deepEqual(parsed.map(r => [r.match, r.pattern, r.offset, r.mode]), [
    ["ref", "U1", 90, "replace"],
    ["footprint", "SOT-23*", 180, "replace"],
    ["mpn", "C12345", -90, "replace"],
    ["value", "LED_RED", 45, "add"],
    ["footprint", "/QFN-.*/", 270, "replace"]
  ]);
  const formatted = P.formatOverrides(parsed);
  assert.deepEqual(P.parseOverrides(formatted), parsed, "override string round-trip");

  // Invalid / overly long regexes are safely rejected without throwing.
  assert.deepEqual(P.parseOverrides("/[unclosed/:90"), []);
  assert.deepEqual(P.parseOverrides("/" + "a".repeat(200) + "/:90"), []);

  // Precedence: component param > job override > project override > profile override > assembler built-in
  // Within a tier: ref > mpn > value > footprint
  const p = {
    item: {ref: "U1", angle: 0, layer: "Top", value: "LMV358", parameters: {"MPN": "LMV358IDGKR"}},
    def: {name: "OpAmp", footprintName: "SOIC-8", parameters: {}},
    fp: {name: "SOIC-8", pads: []},
    side: "Top"
  };

  // Built-in JLCPCB SOIC-8 = +270°
  assert.equal(P.resolveRotation(p, {assembler: "jlcpcb"}).rotation, 270);
  // Profile override replaces built-in
  assert.equal(P.resolveRotation(p, {assembler: "jlcpcb", profileOverrides: "SOIC-*:+90"}).rotation, 90);
  // Project override beats profile override
  assert.equal(P.resolveRotation(p, {assembler: "jlcpcb", profileOverrides: "SOIC-*:+90", projectOverrides: "val:LMV358:+180"}).rotation, 180);
  // Job override beats project override; within job tier, ref beats mpn beats value beats footprint
  const rTier = P.resolveRotation(p, {
    assembler: "jlcpcb",
    projectOverrides: "U1:+45",
    rotationOverrides: "SOIC-*:+10, val:LMV358:+20, mpn:LMV358*:+30, U1:+60"
  });
  assert.equal(rTier.rotation, 60);
  assert.equal(rTier.rule.match, "ref");
  assert.equal(rTier.rule.source, "job-override");

  // Additive mode ("+=") stacks on top of lower-tier assembler rule: JLC SOIC-8 (+270°) + 90° = 0°
  const rAdd = P.resolveRotation(p, {assembler: "jlcpcb", rotationOverrides: "U1+=90"});
  assert.equal(rAdd.rotation, 0);
  assert.equal(rAdd.offset, 360);

  // Component parameter override beats everything
  const pParam = {...p, item: {...p.item, parameters: {...p.item.parameters, "PNP Rotation Offset": "-45°"}}};
  const rParam = P.resolveRotation(pParam, {assembler: "jlcpcb", rotationOverrides: "U1:+90"});
  assert.equal(rParam.rotation, 315);
  assert.equal(rParam.rule.source, "component");
}

// ---- 7. End-to-end integration: fab-outputs, origin, variants, provenance, output-jobs & release worker ----
{
  const proj = A.project("PnPIntegration", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[10, 10], [60, 10], [60, 50], [10, 50]];
  doc.origin = [15, 45]; // user board origin (Y-down: CAM origin is (15, 45))

  proj.library.push(
    {
      id: "asym-ic", name: "AsymSOIC", prefix: "U",
      symbol: {pins: [], shapes: []},
      footprint: {
        name: "SOIC-8",
        // Pin 1 at (0, 0), pins 1-4 at x=0, y=0..3.81; pins 5-8 at x=5.4, y=3.81..0 -> pad bbox center = (2.7, 1.905)
        pads: [
          {number: "1", x: 0, y: 0, w: 1.5, h: 0.6, shape: "rect", layer: "Top"},
          {number: "4", x: 0, y: 3.81, w: 1.5, h: 0.6, shape: "rect", layer: "Top"},
          {number: "5", x: 5.4, y: 3.81, w: 1.5, h: 0.6, shape: "rect", layer: "Top"},
          {number: "8", x: 5.4, y: 0, w: 1.5, h: 0.6, shape: "rect", layer: "Top"}
        ],
        shapes: []
      }
    },
    {
      id: "sot", name: "Regulator", prefix: "U",
      symbol: {pins: [], shapes: []},
      footprint: {
        name: "SOT-23-5",
        pads: [
          {number: "1", x: -1.25, y: -0.95, w: 1.0, h: 0.6, shape: "rect", layer: "Top"},
          {number: "2", x: -1.25, y: 0, w: 1.0, h: 0.6, shape: "rect", layer: "Top"},
          {number: "3", x: -1.25, y: 0.95, w: 1.0, h: 0.6, shape: "rect", layer: "Top"},
          {number: "4", x: 1.25, y: 0.95, w: 1.0, h: 0.6, shape: "rect", layer: "Top"},
          {number: "5", x: 1.25, y: -0.95, w: 1.0, h: 0.6, shape: "rect", layer: "Top"}
        ],
        shapes: []
      }
    }
  );
  doc.items.push(
    {id: "u1", kind: "part", def: "asym-ic", ref: "U1", value: "LM358", x: 25, y: 30, angle: 0, layer: "Top", pinNets: {}},
    {id: "u2", kind: "part", def: "sot", ref: "U2", value: "LDO", x: 40, y: 20, angle: -90, layer: "Top", pinNets: {}},
    {id: "u3", kind: "part", def: "sot", ref: "U3", value: "DNI_PART", x: 45, y: 25, angle: 0, layer: "Top", pinNets: {}}
  );

  // Add an assembly variant that marks U3 as not fitted (DNI).
  proj.variants = [{id: "v-lite", name: "Lite", parts: {u3: {fitted: false}}}];
  proj.activeVariant = "v-lite";

  // Save a project-level override for U2 (+45°)
  P.setProjectSettings(proj, {overrides: [{ref: "U2", offset: 45, note: "Verified on JLC preview"}]});
  assert.ok(A.validate(JSON.parse(JSON.stringify(proj))), "project with pickAndPlace settings stays valid");

  // Run via WaffleFabOutputs.build with JLCPCB assembler + provenance columns + user origin ("auto" picks doc.origin [15, 45])
  const built = F.build(proj, doc, {
    date: DATE, pnpStyle: "jlc", pnpAssembler: "jlcpcb", pnpCentroid: "pad-bbox", pnpProvenance: true
  });
  const cplFile = built.files.find(f => f.kind === "pnp");
  assert.ok(cplFile, "CPL generated");
  assert.equal(cplFile.stats.components, 2, "U3 DNI excluded");
  assert.equal(cplFile.stats.dnp, 1);
  assert.equal(cplFile.stats.centroidShifted, 1, "U1 shifted from footprint origin");
  assert.equal(cplFile.stats.rotationAdjusted, 2, "U1 (JLC SOIC-8) and U2 (project override) rotated");

  const rows = parseCsv(cplFile.content);
  assert.deepEqual(rows[0], ["Designator", "Mid X", "Mid Y", "Layer", "Rotation", "Centroid Source", "Centroid dX(mm)", "Centroid dY(mm)", "Base Rotation", "Rotation Offset", "Rotation Rule"]);
  assert.equal(rows.length, 3, "header + U1 + U2 (U3 omitted by variant)");

  const u1 = rows.find(r => r[0] === "U1");
  // U1 origin = (25, 30), local centroid = (2.7, 1.905) -> board = (27.7, 31.905)
  // User origin = (15, 45) -> CAM = (27.7 - 15, 45 - 31.905) = (12.7000, 13.0950)
  assert.equal(u1[1], "12.7000mm");
  assert.equal(u1[2], "13.0950mm");
  assert.equal(u1[3], "Top");
  assert.equal(u1[4], "270");
  assert.equal(u1[5], "pads-smd");
  assert.equal(u1[6], "2.7000");
  assert.equal(u1[7], "-1.9050");
  assert.equal(u1[8], "0");
  assert.equal(u1[9], "270");
  assert.match(u1[10], /JLCPCB gull-wing/);

  const u2 = rows.find(r => r[0] === "U2");
  // U2 angle = -90 (base CCW = 90°) + project override +45° = 135°
  assert.equal(u2[4], "135");
  assert.equal(u2[8], "90");
  assert.equal(u2[9], "45");
  assert.match(u2[10], /Verified on JLC preview/);

  // Readme reflects non-default assembler settings
  const readme = built.files.find(f => f.kind === "readme").content;
  assert.match(readme, /Pick and place settings: centroid pad-bbox, assembler profile jlcpcb/);

  // Compare footprint origin mode vs pad-bbox mode
  const origBuilt = F.build(proj, doc, {date: DATE, pnpStyle: "jlc", pnpCentroid: "origin"});
  const origRows = parseCsv(origBuilt.files.find(f => f.kind === "pnp").content);
  const u1Orig = origRows.find(r => r[0] === "U1");
  assert.equal(u1Orig[1], "10.0000mm", "origin mode uses raw component X (25 - 15)");
  assert.equal(u1Orig[2], "15.0000mm", "origin mode uses raw component Y (45 - 30)");

  // Fab profile persistence of pickAndPlace settings
  const customProf = WaffleFabProfiles.cleanProfile({
    name: "My CM", vendor: "CustomCM", track: 0.12, space: 0.12, viaDrill: 0.25, viaDiameter: 0.5, annularRing: 0.12,
    pickAndPlace: {assembler: "custom", bottomConvention: "bottom-view-mirror", overrides: [{footprint: "SOIC-*", offset: 90}]}
  });
  assert.equal(customProf.pickAndPlace.assembler, "custom");
  assert.equal(customProf.pickAndPlace.bottomConvention, "bottom-view-mirror");
  assert.equal(customProf.pickAndPlace.overrides[0].offset, 90);
  assert.equal(WaffleFabProfiles.pnpAssemblerFor("jlcpcb-2l"), "jlcpcb");
  assert.equal(WaffleFabProfiles.pnpAssemblerFor("pcbway-standard"), "pcbway");
  assert.equal(WaffleFabProfiles.pnpAssemblerFor("eurocircuits-6"), "eurocircuits");
  assert.equal(WaffleFabPresets.pnpAssemblerFor("JLCPCB"), "jlcpcb");

  // Output Jobs integration (MacroFab + Eurocircuits + JLC with rotationOverrides & provenance)
  const job = {
    name: "Assembly Pack",
    folder: "",
    outputs: [
      {kind: "pnp", id: "jlc", folder: "", options: {style: "jlc", assembler: "jlcpcb", centroid: "pad-bbox", rotationOverrides: "U1:+90", provenance: true, name: "JLC.csv"}},
      {kind: "pnp", id: "mf", folder: "", options: {style: "macrofab", assembler: "macrofab", centroid: "pad-bbox", name: "MacroFab.csv"}},
      {kind: "pnp", id: "ec", folder: "", options: {style: "eurocircuits", assembler: "eurocircuits", centroid: "pad-bbox", name: "Eurocircuits.csv"}}
    ]
  };
  const jobOut = J.run(proj, job, {date: DATE});
  assert.equal(jobOut.report.ok, true, JSON.stringify(jobOut.report.outputs));
  const jlcJob = parseCsv(text(jobOut.files.find(f => f.name === "JLC.csv").data));
  assert.equal(jlcJob.find(r => r[0] === "U1")[4], "90", "Output Job override U1:+90 wins over JLC built-in +270");
  const mfJob = parseCsv(text(jobOut.files.find(f => f.name === "MacroFab.csv").data));
  assert.deepEqual(mfJob[0].slice(0, 5), ["Designator", "X-Loc", "Y-Loc", "Rotation", "Side"]);
  const ecJob = parseCsv(text(jobOut.files.find(f => f.name === "Eurocircuits.csv").data));
  assert.deepEqual(ecJob[0].slice(0, 5), ["Designator", "X", "Y", "Layer", "Rotation"]);

  // Release worker allowlist includes WafflePickAndPlace before WaffleFabOutputs
  const workerNames = WaffleReleaseWorkerModules.map(e => e[0]);
  assert.ok(workerNames.includes("WafflePickAndPlace"), "WafflePickAndPlace in release worker");
  assert.ok(workerNames.indexOf("WafflePickAndPlace") < workerNames.indexOf("WaffleFabOutputs"), "loaded before WaffleFabOutputs");
}

console.log("PASS pick-and-place: pad centroids (bbox/mean/area/origin), rotated & mirrored parts, SMD/THT/mechanical filtering, per-assembler offsets, precedence, variants, provenance, output jobs & worker");
