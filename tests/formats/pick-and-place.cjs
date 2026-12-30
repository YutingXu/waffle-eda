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
  "kicad-schematic", "ipc2581", "panel", "waivers", "drc-waivers", "output-jobs"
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
  // J1 will be flipped to Bottom via WaffleBoardEdit.flip (creates def.mirrorOf and negates angle: 30° -> 330°).
  doc.items.push({id: "j1", kind: "part", def: "hdr", ref: "J1", value: "HDR4", x: 20, y: 15, angle: 30, layer: "Top", pinNets: {}});
  WaffleBoardEdit.flip(doc, proj, ["j1"]);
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
      {number: "2", x: 4, y: 0, w: 2, h: 1, angle: 45, shape: "roundrect", roundrectRadiusRatio: 0.25, layer: "Top"},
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

  // MacroFab / Eurocircuits / Generic IPC-7351B state it as seen from the bottom: (180 - topCCW) % 360
  for (const asm of ["macrofab", "eurocircuits", "ipc-7351"]) {
    // Waffle angle = -30 -> topCCW = 30° -> bottom-view-mirror = 150°
    const rBot = P.resolveRotation(part("U1", "SOIC-8", -30, "Bottom"), {assembler: asm});
    assert.equal(rBot.baseRotation, 30);
    assert.equal(rBot.rotation, 150, asm + " bottom-view mirror");
    const rTop = P.resolveRotation(part("U1", "SOIC-8", -30, "Top"), {assembler: asm});
    assert.equal(rTop.rotation, 30, asm + " top unchanged");
  }

  // Custom assembler with bottom-view-x (the earlier second name of the same view), cw direction, and (-180, 180] range
  const rCustom = P.resolveRotation(part("U1", "QFN-16", -30, "Bottom"), {
    assembler: "custom",
    bottomConvention: "bottom-view-x",
    rotationOverrides: [{footprint: "QFN-*", offset: 90, bottomOffset: -90}],
    angleRange: "(-180,180]"
  });
  // topCCW = 30 -> bottom-view-x = 150 -> bottomOffset -90 -> 60
  assert.equal(rCustom.rotation, 60, "custom bottom-view-x with distinct bottomOffset");
  assert.equal(rCustom.bottomConvention, "bottom-view-mirror", "one name for one view");
  assert.deepEqual(P.resolveProjectSettings({project: {pickAndPlace: {assembler: "custom", bottomConvention: "bottom-view-x"}}}).bottomConvention, "bottom-view-mirror");
  // JLCPCB uses bottom-view-mirror ((180 - topCCW) + offset); PCBWay bottom convention remains unconfirmed.
  for (const [, label] of P.BOTTOM_CONVENTIONS) assert.doesNotMatch(label, /JLC|PCBWay/);
  assert.equal(P.ASSEMBLERS.jlcpcb.bottomConvention, "bottom-view-mirror");
  assert.equal(P.ASSEMBLERS.jlcpcb.bottomOffsetSign, 1);
  assert.match(P.ASSEMBLERS.pcbway.description, /for bottom parts is not confirmed/);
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
  assert.deepEqual(rows[0], ["Designator", "Mid X", "Mid Y", "Layer", "Rotation", "Centroid Source", "Centroid dX(mm)", "Centroid dY(mm)", "Base Rotation", "Rotation Offset", "Rotation Rule", "Centroid Mode"]);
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
}

// ---- 7b. Placement scope: parts the BOM leaves out are not placed (Altium places Standard components only) ----
{
  const proj = A.project("PnPScope", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [40, 0], [40, 20], [0, 20]];
  proj.library.push({id: "chip", name: "Chip", prefix: "R", symbol: {pins: [], shapes: []},
    footprint: {name: "R_0603", pads: [-.8, .8].map((x, i) => ({number: String(i + 1), x, y: 0, w: .8, h: .9, shape: "rect", layer: "Top"})), shapes: []}});
  const part = (ref, x, extra) => ({id: ref.toLowerCase(), kind: "part", def: "chip", ref, value: "10k", x, y: 10, angle: 0, layer: "Top", pinNets: {}, ...extra});
  doc.items.push(part("R1", 5), part("J2", 10, {parameters: {"Exclude from BOM": "Yes"}}), part("M1", 15, {componentKind: "standardNoBom"}),
    part("R4", 20, {parameters: {DNP: "Yes"}}), part("TP1", 25, {parameters: {"Exclude from BOM": "Yes", DNP: "Yes"}}));
  const notes = model => F.warnings(model).filter(w => /pick and place file/.test(w));
  for (const pnpStyle of ["altium", "jlc", "macrofab", "eurocircuits"]) {
    const built = F.build(proj, doc, {date: DATE, pnpStyle}), file = built.files.find(f => f.kind === "pnp");
    const refs = parseCsv(file.content).map(r => r[0]).filter(r => /^[A-Z]+\d+$/.test(r));
    assert.deepEqual(refs, ["R1"], pnpStyle + ": only the Standard, fitted part is placed");
    assert.equal(file.stats.components, 1);
    assert.equal(file.stats.dnp, 1, pnpStyle + ": dnp counts the do-not-populate part only");
    assert.equal(file.stats.notInBOM, 3, pnpStyle + ": notInBOM counts the parts the BOM leaves out");
    assert.deepEqual(notes(built.model), ["Do-not-populate components are left out of the pick and place file: R4.",
      "Components not in the BOM are left out of the pick and place file: J2, M1, TP1."]);
    assert.deepEqual([...built.model.dnp].map(i => i.ref), ["R4"], "the do-not-populate set is unchanged");
  }
  // The Fabrication Outputs dialog preview and panels read the same rows.
  assert.deepEqual(P.computePlacements(F.analyse(proj, doc), {}).placements.map(r => r.ref), ["R1"]);
  // An Output Job run on this thread and the order notes count the same placed rows as the file.
  const job = J.run(proj, {name: "Scope", folder: "", outputs: [{kind: "pnp", id: "p", folder: "", options: {style: "jlc", name: "CPL.csv"}}]}, {date: DATE});
  assert.equal(job.report.outputs[0].summary, "1 placement");
  assert.match(WafflePanel.orderNotes(proj, doc.id, {date: DATE}).text, /Assembly sides: +top, 1 placement/);
  const panelDoc = WafflePanel.create(proj, {board: doc.id, rows: 1, cols: 2, spacing: 2});
  proj.documents.push(panelDoc);
  const panelPnp = WafflePanel.build(proj, panelDoc, {date: DATE, pnpStyle: "jlc"}).files.find(f => f.kind === "pnp");
  assert.deepEqual(parseCsv(panelPnp.content).slice(1).map(r => r[0]), ["R1_1", "R1_2"]);
}

// ---- 7c. Per-part centroid overrides: a rule's centroid beats the export's mode for the parts it matches ----
{
  const proj = A.project("PnPCentroidRules", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [60, 0], [60, 30], [0, 30]];
  proj.library.push(
    // Asymmetric pad field: the pad extents centre is (1.75, 0.75) from the origin.
    {id: "asym", name: "Asym", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "QFN-ASYM-3", shapes: [], pads: [
      {number: "1", x: 0, y: 0, w: 2, h: 2, shape: "rect", layer: "Top"},
      {number: "2", x: 4, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"},
      {number: "3", x: 0, y: 2, w: 1, h: 1, shape: "rect", layer: "Top"}]}},
    // Symmetric connector with pin 1 at the origin: pad extents centre (3.81, 0).
    {id: "conn", name: "Conn", prefix: "J", symbol: {pins: [], shapes: []}, footprint: {name: "CONN-4", shapes: [],
      pads: [0, 1, 2, 3].map(i => ({number: String(i + 1), x: i * 2.54, y: 0, w: 1.4, h: 1.4, shape: "rect", layer: "Top"}))}});
  doc.items.push(
    {id: "u1", kind: "part", def: "asym", ref: "U1", value: "IC", x: 20, y: 10, angle: 0, layer: "Top", pinNets: {}},
    {id: "j1", kind: "part", def: "conn", ref: "J1", value: "HDR", x: 30, y: 20, angle: 0, layer: "Top", pinNets: {}});
  const rowsOf = (options, pnpStyle) => {
    const file = F.build(proj, doc, {date: DATE, pnpStyle, ...options}).files.find(f => f.kind === "pnp");
    return Object.fromEntries(parseCsv(file.content).filter(r => r[0] === "U1" || r[0] === "J1").map(r => [r[0], r]));
  };
  for (const pnpStyle of ["altium", "jlc", "macrofab", "eurocircuits"]) {
    const bbox = rowsOf({}, pnpStyle), origin = rowsOf({pnpCentroid: "origin"}, pnpStyle);
    assert.notDeepEqual(bbox.U1, origin.U1, pnpStyle + ": the fixture's U1 moves between pad extents and origin");
    assert.notDeepEqual(bbox.J1, origin.J1, pnpStyle + ": the fixture's J1 moves between pad extents and origin");
    for (const rules of [[{ref: "U1", centroid: "origin"}], [{footprint: "QFN-ASYM*", centroid: "origin"}], "U1:centroid=origin", "fp:QFN-*:centroid=origin"]) {
      const ruled = rowsOf({pnpRotationOverrides: rules}, pnpStyle);
      assert.deepEqual(ruled.U1, origin.U1, pnpStyle + " " + JSON.stringify(rules) + ": U1 is placed at its origin");
      assert.deepEqual(ruled.J1, bbox.J1, pnpStyle + " " + JSON.stringify(rules) + ": J1 keeps the export's pad extents centre");
    }
  }

  // A centroid-only rule takes no part in rotation: the assembler's QFN +270° stays, and a footprint rotation rule still wins.
  const placed = options => P.computePlacements(F.analyse(proj, doc), {pnpAssembler: "jlcpcb", ...options}).placements.find(r => r.ref === "U1");
  const jlc = placed({pnpRotationOverrides: "U1:centroid=origin"});
  assert.equal(jlc.rotation, 270, "centroid-only rule leaves the JLCPCB QFN rotation");
  assert.match(jlc.rotationRule.note, /JLCPCB QFN/);
  assert.equal(jlc.centroidInfo.mode, "origin");
  const both = placed({pnpRotationOverrides: [{ref: "U1", centroid: "origin"}, {footprint: "QFN-*", offset: 90}]});
  assert.equal(both.rotation, 90, "the footprint rotation rule applies though a centroid-only ref rule is more specific");
  assert.equal(both.centroidInfo.mode, "origin");
  const combined = placed({pnpRotationOverrides: "U1:+90:centroid=pad-mean"});
  assert.equal(combined.rotation, 90);
  assert.equal(combined.centroidInfo.mode, "pad-mean");
  // Specificity within a tier picks the centroid too: ref beats footprint.
  assert.equal(placed({pnpRotationOverrides: "fp:QFN-*:centroid=origin, U1:centroid=pad-area"}).centroidInfo.mode, "pad-area");

  // The string form parses, formats and round-trips; unknown modes are rejected with the valid list.
  const parsed = P.parseOverrides("U803:centroid=origin, fp:QFN-*:+90:centroid=pad-mean, U1+=45:centroid=Pad-Area, SOT-23*:+180, val:\"100\":centroid=origin");
  assert.deepEqual(parsed, [
    {match: "ref", pattern: "U803", centroid: "origin"},
    {match: "footprint", pattern: "QFN-*", offset: 90, mode: "replace", centroid: "pad-mean"},
    {match: "ref", pattern: "U1", offset: 45, mode: "add", centroid: "pad-area"},
    {match: "footprint", pattern: "SOT-23*", offset: 180, mode: "replace"},
    {match: "value", pattern: "100", centroid: "origin"}
  ]);
  assert.equal(P.formatOverrides(parsed), "U803:centroid=origin, QFN-*:+90:centroid=pad-mean, U1+=+45:centroid=pad-area, SOT-23*:+180, val:\"100\":centroid=origin");
  assert.deepEqual(P.parseOverrides(P.formatOverrides(parsed)), parsed, "centroid rules round-trip through the string form");
  for (const bad of ["U803:centroid=body", "R1:+90:centroid=", "R1:centroid= "]) {
    assert.throws(() => P.parseOverrides(bad), /Unknown centroid mode ".*".*pad-bbox, pad-mean, pad-area, origin/, bad);
  }
  for (const bad of ["body", "", true]) assert.throws(() => P.cleanRule({ref: "U803", centroid: bad}), /pad-bbox, pad-mean, pad-area, origin/);
  assert.equal(P.cleanRule({ref: "U803", centroid: "ORIGIN"}).centroid, "origin", "modes are matched case-insensitively");
  assert.equal(P.cleanRule({ref: "U803"}), null, "a rule needs a rotation or a centroid");
  // A bare field tag before the centroid is a footprint name, as `fp:+90` has always been.
  assert.deepEqual(P.parseOverrides("fp:centroid=origin"), [{match: "footprint", pattern: "fp", centroid: "origin"}]);
  // A field tag and a value that ends in digits is the pattern, not a rotation: `fp:0603` is the footprint 0603.
  const natural = P.parseOverrides("fp:0603:centroid=origin, val:10:centroid=origin, fp:0603:+90:centroid=origin");
  assert.deepEqual(natural, [
    {match: "footprint", pattern: "0603", centroid: "origin"},
    {match: "value", pattern: "10", centroid: "origin"},
    {match: "footprint", pattern: "0603", offset: 90, mode: "replace", centroid: "origin"}
  ]);
  assert.deepEqual(P.parseOverrides(P.formatOverrides(natural)), natural, "the natural form round-trips");

  // Project, board and fab-profile settings keep the field, and exports read it from there.
  P.setProjectSettings(proj, {overrides: [{ref: "U1", centroid: "origin", note: "Body centre"}]});
  assert.deepEqual(P.getProjectSettings(proj).overrides, [{match: "ref", pattern: "U1", centroid: "origin", note: "Body centre"}]);
  assert.ok(A.validate(JSON.parse(JSON.stringify(proj))), "project with a centroid rule stays valid");
  assert.deepEqual(rowsOf({}, "jlc").U1, rowsOf({pnpCentroid: "origin"}, "jlc").U1, "the project rule applies to an export");
  assert.equal(placed({pnpRotationOverrides: "fp:QFN-*:centroid=pad-mean"}).centroidInfo.mode, "pad-mean", "a job rule beats a more specific project rule");
  delete proj.pickAndPlace;
  doc.pickAndPlace = {overrides: [{footprint: "QFN-*", centroid: "pad-mean"}]};
  assert.equal(P.resolveProjectSettings({project: proj, doc}, {}).projectOverrides[0].centroid, "pad-mean");
  delete doc.pickAndPlace;
  const prof = WaffleFabProfiles.cleanProfile({name: "CM", vendor: "CM", track: 0.12, space: 0.12, viaDrill: 0.25, viaDiameter: 0.5, annularRing: 0.12,
    pickAndPlace: {overrides: [{ref: "U1", centroid: "origin"}]}});
  assert.deepEqual(prof.pickAndPlace.overrides, [{match: "ref", pattern: "U1", centroid: "origin"}]);
  assert.equal(P.computePlacements(F.analyse(proj, doc), {fabProfile: prof}).placements.find(r => r.ref === "U1").centroidInfo.mode, "origin");

  // Provenance names the mode each part used and the rule that chose it.
  const prov = parseCsv(F.build(proj, doc, {date: DATE, pnpStyle: "jlc", pnpProvenance: true, pnpRotationOverrides: "U1:centroid=origin"})
    .files.find(f => f.kind === "pnp").content);
  assert.equal(prov[0].at(-1), "Centroid Mode");
  assert.equal(prov.find(r => r[0] === "U1").at(-1), "origin (job-override:ref=U1)");
  assert.equal(prov.find(r => r[0] === "J1").at(-1), "pad-bbox");
}

// ---- 7d. Override strings: legacy strings parse as on main, rules round-trip, stored bad modes are notes ----
{
  // Frozen from the parser on origin/main (before centroid rules): [input, [[match, pattern, offset, mode], ...]].
  const LEGACY = [
    ["val:100", [["footprint", "val", 100, "replace"]]],
    ["ref:90", [["footprint", "ref", 90, "replace"]]],
    ["fp : -45", [["footprint", "fp", -45, "replace"]]],
    ["value:10deg", [["footprint", "value", 10, "replace"]]],
    ["mpn:5", [["footprint", "mpn", 5, "replace"]]],
    ["val=100", [["footprint", "val", 100, "replace"]]],
    ["val:100:5", [["value", "100", 5, "replace"]]],
    ["U1:90", [["ref", "U1", 90, "replace"]]],
    ["fp:+90", [["footprint", "fp", 90, "replace"]]],
    ["fp:SOT-23:+180", [["footprint", "SOT-23", 180, "replace"]]],
    ["pkg:QFN*+=90", [["footprint", "QFN*", 90, "add"]]],
    ["R1, R2:90", [["ref", "R1, R2", 90, "replace"]]],
    ["val:100, R1:90", [["value", "100, R1", 90, "replace"]]],
    ["/U\\d+:A/:+90", [["footprint", "/U\\d+:A/", 90, "replace"]]],
    ["centroid:90", [["footprint", "centroid", 90, "replace"]]],
    ["Centroid=5", [["footprint", "Centroid", 5, "replace"]]],
    ["a:b:90", [["footprint", "a:b", 90, "replace"]]],
    ["X:centroid=origin:90", [["footprint", "X:centroid=origin", 90, "replace"]]],
    ["X:centroid=5", [["footprint", "X:centroid", 5, "replace"]]],
    ["U1+=45", [["ref", "U1", 45, "add"]]],
    ["designator: J1 = 180deg", [["ref", "J1", 180, "replace"]]],
    ["footprint:Package_SO:SOIC-8:+270", [["footprint", "Package_SO:SOIC-8", 270, "replace"]]],
    ["Package_SO:SOIC-8_3.9x4.9mm:+270", [["footprint", "Package_SO:SOIC-8_3.9x4.9mm", 270, "replace"]]],
    ["val:10k, 1%:+180, U1:+90", [["value", "10k, 1%", 180, "replace"], ["ref", "U1", 90, "replace"]]],
    [{val: 100}, [["footprint", "val", 100, "replace"]]],
    [{"SOT-23": 90}, [["footprint", "SOT-23", 90, "replace"]]],
    [{"ref:U1": -90}, [["ref", "U1", -90, "replace"]]]
  ];
  for (const [input, want] of LEGACY) {
    assert.deepEqual(P.parseOverrides(input).map(r => [r.match, r.pattern, r.offset, r.mode]), want, "legacy " + JSON.stringify(input));
  }

  // format then parse gives the same rule, for every field, with and without rotation and centroid.
  const patterns = {ref: ["U803", "J1_2", "U1,U2", "/U\\d+:A/"], footprint: ["QFN-*", "CONN:5", "Package_SO:SOIC-8", "ref:U1", "val", "fp", "0603", "centroid", "/QFN-.*/", "SOT:23:+5"],
    value: ["100", "10k, 1%", "LED:RED", "100nF/50V"], mpn: ["C12345", "LMV358*", "X:9"]};
  const shapes = [{offset: 90, mode: "replace"}, {offset: -45.5, mode: "add"}, {centroid: "origin"}, {offset: 180, mode: "replace", centroid: "pad-mean"}, {offset: 0, mode: "add", centroid: "pad-area"}];
  for (const [match, list] of Object.entries(patterns)) for (const pattern of list) for (const shape of shapes) {
    const rule = {match, pattern, ...shape};
    const text = P.formatOverrides([rule]);
    assert.deepEqual(P.parseOverrides(text), [rule], JSON.stringify(rule) + " -> " + text);
  }
  const many = Object.entries(patterns).flatMap(([match, list]) => list.map((pattern, i) => ({match, pattern, ...shapes[i % shapes.length]})));
  assert.deepEqual(P.parseOverrides(P.formatOverrides(many)), many, "a list of mixed rules round-trips");

  // A bad mode stored in a project, a board or a fab profile drops only that centroid and leaves a note;
  // other outputs still build. Explicit job input still throws.
  const proj = A.project("PnPStoredModes", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  proj.library.push({id: "ic", name: "IC", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "SOIC-8", shapes: [], pads: [
    {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}, {number: "2", x: 4, y: 2, w: 1, h: 1, shape: "rect", layer: "Top"}]}});
  for (const [i, ref] of ["U1", "U2", "U3", "U4"].entries()) doc.items.push({id: ref.toLowerCase(), kind: "part", def: "ic", ref, value: "IC", x: 5 + i * 5, y: 10, angle: 0, layer: "Top", pinNets: {}});
  proj.pickAndPlace = {overrides: [{ref: "U1", offset: 90, centroid: "body"}, {ref: "U2", centroid: "Origin"}, {ref: "U3", offset: 10, centroid: true}, {ref: "U4", centroid: "future-mode"}]};
  const notes = [], cleaned = P.cleanSettings(proj.pickAndPlace, notes);
  assert.deepEqual(cleaned.overrides, [{match: "ref", pattern: "U1", offset: 90, mode: "replace"}, {match: "ref", pattern: "U2", centroid: "origin"},
    {match: "ref", pattern: "U3", offset: 10, mode: "replace"}]);
  assert.deepEqual(notes, [
    "Pick and place rule ref U1: centroid \"body\" is not a centroid mode (pad-bbox, pad-mean, pad-area, origin) and is ignored.",
    "Pick and place rule ref U3: centroid true is not a centroid mode (pad-bbox, pad-mean, pad-area, origin) and is ignored.",
    "Pick and place rule ref U4: centroid \"future-mode\" is not a centroid mode (pad-bbox, pad-mean, pad-area, origin) and is ignored."]);
  const built = F.build(proj, doc, {date: DATE, pnpStyle: "jlc"});
  assert.ok(built.files.some(f => f.kind === "gerber") && built.files.some(f => f.kind === "pnp"), "every output builds");
  for (const n of notes) assert.ok(built.warnings.includes(n), "the build warns: " + n);
  assert.ok(notes.every(n => built.files.find(f => f.kind === "readme").content.includes(n)), "the readme names the ignored modes");
  assert.match(built.files.find(f => f.kind === "readme").content, /Pick and place settings: centroid pad-bbox with per-part overrides, assembler profile none/);
  const pnpModel = F.analyse(proj, doc), pnpPlan = F.plan(pnpModel, {date: DATE, pnpStyle: "jlc"}), pnpFile = pnpPlan.files.find(f => f.kind === "pnp");
  F.generate(pnpModel, pnpPlan, pnpFile);
  F.generate(pnpModel, pnpPlan, pnpFile);
  assert.deepEqual(pnpPlan.extraWarnings, notes, "a preview that generates again adds no copies");
  // A stored job rule shows in its row with the bad centroid dropped and noted; only new input throws.
  const shown = [];
  assert.equal(P.formatOverrides(proj.pickAndPlace.overrides, shown), "U1:+90, U2:centroid=origin, U3:+10");
  assert.deepEqual(shown, notes);
  assert.throws(() => P.formatOverrides(proj.pickAndPlace.overrides), /Unknown centroid mode "body"/);
  const rows = parseCsv(built.files.find(f => f.kind === "pnp").content);
  assert.equal(rows.find(r => r[0] === "U1")[4], "90", "U1 keeps its rotation");
  assert.deepEqual(rows.find(r => r[0] === "U2").slice(1, 3), ["10.0000mm", "10.0000mm"], "U2's \"Origin\" is read as origin");
  assert.throws(() => F.build(proj, doc, {date: DATE, pnpRotationOverrides: [{ref: "U1", centroid: "body"}]}), /Unknown centroid mode "body"/, "job input still throws");
  // A fab profile holding such a rule survives a save and a reload with the rule kept.
  const prevStorage = globalThis.localStorage, store = new Map();
  globalThis.localStorage = {getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k)};
  try {
    const base = {name: "CM", vendor: "CM", track: 0.12, space: 0.12, viaDrill: 0.25, viaDiameter: 0.5, annularRing: 0.12};
    const saved = WaffleFabProfiles.saveUser({...base, id: "user-cm-a"});
    const key = [...store.keys()].find(k => store.get(k).includes("user-cm-a"));
    store.set(key, JSON.stringify([{...saved, pickAndPlace: {overrides: [{ref: "U1", offset: 90, centroid: "Body"}]}}]));
    WaffleFabProfiles.saveUser({...base, id: "user-cm-b", name: "CM 2"});
    const kept = WaffleFabProfiles.list().find(p => p.id === "user-cm-a");
    assert.ok(kept, "a profile with a bad stored mode is not dropped");
    assert.deepEqual(kept.pickAndPlace.overrides, [{match: "ref", pattern: "U1", offset: 90, mode: "replace"}]);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevStorage;
  }
}

// ---- 8. Regression tests: exact pad geometry, padStack offsets & holeOnly -----
{
  const item = {x: 0, y: 0, angle: 0, layer: "Top"};

  // 8a. Obround / oval pad rotated 45°: exact half-extent and area (NOT rectangle math).
  // 4x2 obround at 45°: r = 1, halfSpan = 1, hx = 1*cos(45°) + 1 = 1 + sqrt(2)/2 ≈ 1.707107
  // Paired with a tiny 0.001x0.001 reference pad at (-10, 0) to measure maxX directly via pad-bbox,
  // and paired with a 1x1 unit-area pad at (10, 0) to measure exact area via pad-area!
  const obroundFp = {
    name: "OBROUND_TEST",
    pads: [
      {number: "1", x: 0, y: 0, w: 4, h: 2, angle: 45, shape: "oval", layer: "Top"},
      {number: "2", x: -10, y: 0, w: 2, h: 2, angle: 0, shape: "rect", layer: "Top"}
    ]
  };
  const obBbox = P.padCentroid(item, obroundFp, "Top", {mode: "pad-bbox"});
  // minX = -11, maxX = 1 + Math.SQRT1_2 -> cx = (-11 + 1 + Math.SQRT1_2) / 2
  near(obBbox.local[0], (-11 + (1 + Math.SQRT1_2)) / 2, 1e-5, "obround 45° exact bbox extent (not rect)");
  const obAreaExpected = Math.PI * 1 * 1 + 2 * 1 * (4 - 2); // pi + 4
  const obArea = P.padCentroid(item, obroundFp, "Top", {mode: "pad-area"});
  // area1 = pi+4 at x=0, area2 = 4 at x=-10 -> cx = -40 / (obAreaExpected + 4)
  near(obArea.local[0], -40 / (obAreaExpected + 4), 1e-5, "obround exact copper area");

  // 8b. Roundrect pad: uses roundrectRadiusRatio * Math.min(w, h) (and default 0.18 when omitted).
  const rrFp = {
    name: "RR_TEST",
    pads: [
      {number: "1", x: 0, y: 0, w: 4, h: 2, angle: 45, shape: "roundrect", roundrectRadiusRatio: 0.25, layer: "Top"},
      {number: "2", x: -10, y: 0, w: 2, h: 2, angle: 0, shape: "rect", layer: "Top"}
    ]
  };
  // r = 0.25 * min(4, 2) = 0.5; a = 2 - 0.5 = 1.5, b = 1 - 0.5 = 0.5
  // hx = (1.5 + 0.5) * cos(45°) + 0.5 = sqrt(2) + 0.5
  const rrBbox = P.padCentroid(item, rrFp, "Top", {mode: "pad-bbox"});
  near(rrBbox.local[0], (-11 + (Math.SQRT2 + 0.5)) / 2, 1e-5, "roundrect 45° exact bbox with roundrectRadiusRatio*min(w,h)");
  const rrAreaExpected = 4 * 2 - (4 - Math.PI) * 0.5 * 0.5;
  const rrArea = P.padCentroid(item, rrFp, "Top", {mode: "pad-area"});
  near(rrArea.local[0], -40 / (rrAreaExpected + 4), 1e-5, "roundrect exact area");

  // Default roundrect ratio = 0.18 (Waffle.padCornerRatio)
  const rrDefFp = {
    name: "RR_DEF",
    pads: [
      {number: "1", x: 0, y: 0, w: 4, h: 2, angle: 0, shape: "roundrect", layer: "Top"},
      {number: "2", x: -10, y: 0, w: 2, h: 2, angle: 0, shape: "rect", layer: "Top"}
    ]
  };
  const rrDefR = 0.18 * 2;
  const rrDefArea = 4 * 2 - (4 - Math.PI) * rrDefR * rrDefR;
  near(P.padCentroid(item, rrDefFp, "Top", {mode: "pad-area"}).local[0], -40 / (rrDefArea + 4), 1e-5, "roundrect default 0.18 corner ratio");

  // 8c. Octagon pad: regular octagon chamfer = (1 - 1/sqrt(2)) * Math.min(w, h) matching resolved-land.js
  const octFp = {
    name: "OCT_TEST",
    pads: [
      {number: "1", x: 0, y: 0, w: 4, h: 2, angle: 0, shape: "octagon", layer: "Top"},
      {number: "2", x: -10, y: 0, w: 2, h: 2, angle: 0, shape: "rect", layer: "Top"}
    ]
  };
  // t = (1 - SQRT1_2) * 2 -> area = 8 - 2*t^2 = 8*SQRT2 - 4
  const octArea = P.padCentroid(item, octFp, "Top", {mode: "pad-area"});
  near(octArea.local[0], -40 / ((8 * Math.SQRT2 - 4) + 4), 1e-5, "octagon exact area with regular octagon chamfer");

  // 8d. Custom polygon pad: asymmetric right triangle (0,0)-(6,0)-(0,3) -> area 9, centroid (2,1), bbox center (3, 1.5)
  const triFp = {
    name: "TRI_TEST",
    pads: [
      {number: "1", x: 1, y: 2, w: 6, h: 3, angle: 0, shape: "custom", poly: [[0, 0], [6, 0], [0, 3]], layer: "Top"}
    ]
  };
  nearPt(P.padCentroid(item, triFp, "Top", {mode: "pad-bbox"}).local, [4, 3.5], 1e-6, "custom triangle bbox center");
  nearPt(P.padCentroid(item, triFp, "Top", {mode: "pad-area"}).local, [3, 3], 1e-6, "custom triangle area centroid");

  // 8e. Per-layer padStack x/y offset
  const stackFp = {
    name: "PADSTACK_OFFSET",
    pads: [
      {number: "1", x: 0, y: 0, w: 1, h: 1, drill: 0.4, shape: "rect", layer: "Multi",
        stackMode: "top-mid-bottom",
        padStack: {Top: {x: 3, y: 1, w: 1, h: 1, shape: "rect"}, Bottom: {x: -3, y: -1, w: 1, h: 1, shape: "rect"}}}
    ]
  };
  nearPt(P.padCentroid(item, stackFp, "Top").local, [3, 1], 1e-6, "padStack Top x/y offset honored");
  nearPt(P.padCentroid({...item, layer: "Bottom"}, stackFp, "Bottom").local, [-3, -1], 1e-6, "padStack Bottom x/y offset honored");

  // 8f. Unnumbered plated holeOnly pad with w > 0 && h > 0 is classified mechanical, not electrical THT
  const holeOnlyFp = {
    name: "HOLE_ONLY_PLATED",
    pads: [
      {number: "1", x: -1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
      {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
      {number: "", x: 12, y: 8, w: 2.0, h: 2.0, drill: 1.5, plated: true, holeOnly: true, shape: "round", layer: "Multi"}
    ]
  };
  const hoRes = P.padCentroid(item, holeOnlyFp, "Top", {padFilter: "electrical"});
  nearPt(hoRes.local, [0, 0], 1e-6, "unnumbered plated holeOnly pad ignored as mechanical");
  assert.equal(hoRes.padCount, 2);
  assert.equal(hoRes.ignoredPadCount, 1);
}

// ---- 9. Regression tests: bottom-side & CW asymmetric rotation offsets ---------
{
  const part = (ref, fpName, angle, side = "Top") => ({
    item: {ref, angle, layer: side, value: "", parameters: {}},
    def: {name: fpName, footprintName: fpName, parameters: {}},
    fp: {name: fpName, pads: []},
    side
  });

  // JLCPCB (bottom-view-mirror, bottomOffsetSign = +1): side = (180 - base) % 360, then +offset
  const jlcBot0 = P.resolveRotation(part("U1", "SOIC-8", 0, "Bottom"), {assembler: "jlcpcb"});
  assert.equal(jlcBot0.sideRotation, 180);
  assert.equal(jlcBot0.rotation, 90, "JLCPCB Bottom SOIC-8 at 0° -> (180 - 0 + 270) % 360 = 90°");
  assert.equal(jlcBot0.offset, 270);

  const jlcBot90 = P.resolveRotation(part("U1", "SOIC-8", -90, "Bottom"), {assembler: "jlcpcb"});
  assert.equal(jlcBot90.baseRotation, 90);
  assert.equal(jlcBot90.rotation, 0, "JLCPCB Bottom SOIC-8 at 90° CCW -> (180 - 90 + 270) % 360 = 0°");

  // PCBWay (top-view) Bottom +90° override -> -90° = 270°
  assert.equal(
    P.resolveRotation(part("U1", "QFN-32", 0, "Bottom"), {assembler: "pcbway", rotationOverrides: "QFN-*:+90"}).rotation,
    270, "PCBWay Bottom +90° override applies with -1 sign"
  );

  // top-view-add180 Bottom +90° override -> 180 - 90 = 90°
  assert.equal(
    P.resolveRotation(part("U1", "QFN-32", 0, "Bottom"), {assembler: "custom", bottomConvention: "top-view-add180", rotationOverrides: "QFN-*:+90"}).rotation,
    90, "top-view-add180 Bottom +90° override applies with -1 sign"
  );

  // MacroFab / Eurocircuits (bottom-view-mirror, bottomOffsetSign = +1): +270° applies with +1 sign
  const mfBot = P.resolveRotation(part("U1", "SOIC-8", -30, "Bottom"), {assembler: "macrofab", rotationOverrides: "SOIC-*:+270"});
  // base = 30 -> bottom-view-mirror = 150 -> 150 + 270 = 420 ≡ 60°
  assert.equal(mfBot.rotation, 60, "MacroFab bottom-view-mirror +270° applies with +1 sign");

  // CW assembler direction: negates CCW offset on both Top and Bottom
  // Top: base 30° CCW -> sideRotation 330° CW; +90° CCW offset -> -90° CW -> 240° CW (== 120° CCW)
  const cwTop = P.resolveRotation(part("U1", "QFN-32", -30, "Top"), {assembler: "custom", direction: "cw", rotationOverrides: "QFN-*:+90"});
  assert.equal(cwTop.rotation, 240, "CW Top +90° CCW offset -> 330 - 90 = 240° CW");

  // Bottom top-view CW: base 30° CCW -> sideRotation 330° CW; top-view bottom offset = -90° CCW -> +90° CW -> 60° CW
  const cwBotTop = P.resolveRotation(part("U1", "QFN-32", -30, "Bottom"), {assembler: "custom", direction: "cw", bottomConvention: "top-view", rotationOverrides: "QFN-*:+90"});
  assert.equal(cwBotTop.rotation, 60, "CW Bottom top-view +90° CCW offset -> 60° CW");

  // Bottom bottom-view-mirror CW: base 30° -> mirror 150° -> CW 210°; bottom-view offset = +90° CCW -> -90° CW -> 120° CW
  const cwBotMir = P.resolveRotation(part("U1", "QFN-32", -30, "Bottom"), {assembler: "custom", direction: "cw", bottomConvention: "bottom-view-mirror", rotationOverrides: "QFN-*:+90"});
  assert.equal(cwBotMir.rotation, 120, "CW Bottom bottom-view-mirror +90° CCW offset -> 120° CW");
}

// ---- 10. Regression tests: mirrored panel cells & base-refdes matching --------
{
  const proj = A.project("MirroredPanelPnP", []), board = proj.documents.find(d => d.kind === "pcb");
  board.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  proj.library.push({
    id: "hdr", name: "Pin1Header", prefix: "J",
    symbol: {pins: [], shapes: []},
    footprint: {
      name: "HDR_1x4",
      pads: [0, 1, 2, 3].map(i => ({number: String(i + 1), x: i * 2.54, y: 0, w: 1.4, h: 1.4, shape: "rect", layer: "Top"})),
      shapes: []
    }
  });
  board.items.push({id: "j1", kind: "part", def: "hdr", ref: "J1", value: "HDR4", x: 5, y: 6, angle: 0, layer: "Top", pinNets: {}});

  const panelDoc = WafflePanel.create(proj, {
    board: board.id, rows: 1, cols: 2, spacing: 2,
    cells: {"0,1": {mirror: true}}
  });
  proj.documents.push(panelDoc);

  const panelModel = WafflePanel.analyse(proj, panelDoc);
  const comp = P.computePlacements(panelModel, {origin: "absolute", rotationOverrides: "J1:+90, J1_2:+180"});
  const j1_1 = comp.placements.find(r => r.ref === "J1_1");
  const j1_2 = comp.placements.find(r => r.ref === "J1_2");
  assert.ok(j1_1 && j1_2, "both panel instances present");
  assert.equal(j1_1.layer, "Top");
  assert.equal(j1_2.layer, "Bottom");

  // Verify J1_2 centroid matches the EXACT center of the plotted Bottom SMD pads on the panel!
  const botFlashes = (panelModel.layers.get("Bottom") || []).filter(f => f.t === "flash" && f.fn !== "FiducialPad,Global");
  assert.equal(botFlashes.length, 4, "mirrored cell plotted 4 Bottom pads");
  const botPadXs = botFlashes.map(f => f.at[0]), botPadYs = botFlashes.map(f => f.at[1]);
  const expectedCenter = [
    (Math.min(...botPadXs) + Math.max(...botPadXs)) / 2,
    (Math.min(...botPadYs) + Math.max(...botPadYs)) / 2
  ];
  nearPt(j1_2.centroid, expectedCenter, 1e-4, "mirrored panel J1_2 centroid matches plotted Bottom pads");

  // Verify panel base-refdes matching + exact instance precedence (J1 listed before J1_2!)
  assert.equal(j1_1.rotation, 90, "base rule J1:+90 matches panel instance J1_1");
  // Flipped, the part itself is at 180: a top part at r is at 180 - r on the bottom, as Altium and KiCad count.
  assert.equal(j1_2.rotation, 0, "exact rule J1_2:+180 beats base rule J1:+90 even when J1 is listed first");
  assert.equal(P.matchPattern("J1_1", "J1_2", "ref"), false, "instance-specific rule J1_1 does not match J1_2");

  // The board's J1_2 and the second occurrence of J1 share a spelling.
  board.items.push({...board.items[0], id: "j2", ref: "J1_2", y: 12});
  assert.equal(P.matchPattern("J1", "J1_2", "ref"), true, "string matcher retains legacy panel fallback");
  board.pickAndPlace = {overrides: [{match: "ref", pattern: "J1", offset: 35, centroid: "origin"}]};
  const standalone = P.computePlacements(F.analyse(proj, board)).placements;
  assert.deepEqual(standalone.map(r => [r.ref, r.rotationOffset, r.centroidInfo.mode]),
    [["J1", 35, "origin"], ["J1_2", 0, "pad-bbox"]]);

  board.pickAndPlace = {overrides: [{match: "ref", pattern: "J1_2", offset: 35, centroid: "pad-area"}]};
  const overlap = WafflePanel.analyse(proj, panelDoc);
  const rows = options => P.computePlacements(overlap, options).placements
    .map(r => [r.ref, r.rotationOffset, r.centroidInfo.mode]);
  const source = [["J1_2_1", 35, "pad-area"], ["J1_2_2", -35, "pad-area"]];
  assert.deepEqual(rows(), [["J1_1", 0, "pad-bbox"], ["J1_2", 0, "pad-bbox"], ...source]);
  assert.deepEqual(rows({rotationOverrides: [{match: "ref", pattern: "j1_2", offset: 90, centroid: "origin"}]}),
    [["J1_1", 0, "pad-bbox"], ["J1_2", -90, "origin"], ...source]);
}

// ---- 11. Regression tests: F.build inheriting project.pickAndPlace & README ---
{
  const proj = A.project("InheritPnP", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  proj.library.push({
    id: "ic", name: "AsymIC", prefix: "U",
    symbol: {pins: [], shapes: []},
    footprint: {
      name: "SOIC-8",
      pads: [
        {number: "1", x: 0, y: 0, w: 2, h: 1, shape: "rect", layer: "Top"},
        {number: "2", x: 6, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"},
        {number: "3", x: 6, y: 2, w: 1, h: 1, shape: "rect", layer: "Top"}
      ],
      shapes: []
    }
  });
  doc.items.push({id: "u1", kind: "part", def: "ic", ref: "U1", value: "IC", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {}});

  // Save project settings and build WITHOUT passing pnpCentroid/pnpAssembler/pnpProvenance
  P.setProjectSettings(proj, {centroidMode: "pad-mean", padFilter: "smd", assembler: "jlcpcb", provenance: true});
  const built = F.build(proj, doc, {date: DATE});
  const cpl = built.files.find(f => f.kind === "pnp");
  assert.equal(cpl.stats.centroidMode, "pad-mean", "F.build inherits project.pickAndPlace.centroidMode");
  assert.equal(cpl.stats.padFilter, "smd", "F.build inherits project.pickAndPlace.padFilter");
  assert.equal(cpl.stats.assembler, "jlcpcb", "F.build inherits project.pickAndPlace.assembler");
  assert.equal(cpl.placements[0].rotation, 270, "JLCPCB SOIC-8 offset applied via inherited project settings");
  assert.match(cpl.content, /Centroid Source/, "F.build inherits project.pickAndPlace.provenance");
  const readme = built.files.find(f => f.kind === "readme").content;
  assert.match(readme, /Pick and place settings: centroid pad-mean \(smd pads\), assembler profile jlcpcb \(bottom: bottom-view-mirror\)\./);

  // Switch to MacroFab (bottom-view-mirror) on board doc.pickAndPlace (beats project.pickAndPlace)
  doc.pickAndPlace = {assembler: "macrofab", centroidMode: "pad-bbox"};
  const mfBuilt = F.build(proj, doc, {date: DATE});
  assert.equal(mfBuilt.files.find(f => f.kind === "pnp").stats.assembler, "macrofab", "doc.pickAndPlace overrides project.pickAndPlace");
  const mfReadme = mfBuilt.files.find(f => f.kind === "readme").content;
  assert.match(mfReadme, /as viewed from the bottom \(\(180 - top CCW\) mod 360/, "README reflects active bottom-view-mirror convention");
  assert.match(mfReadme, /assembler profile macrofab \(bottom: bottom-view-mirror\)/);
}

// ---- 12. Regression tests: empty param trap, parsing, ReDoS, SMA & stacked rules
{
  const mkPart = (ref, fpName, params = {}) => ({
    item: {ref, angle: 0, layer: "Top", value: "", parameters: params},
    def: {name: fpName, footprintName: fpName, parameters: {}},
    fp: {name: fpName, pads: []},
    side: "Top"
  });

  // Empty/whitespace/null/boolean component params must NOT coerce to 0° replace override
  for (const bad of ["", "   ", "°", null, false, true]) {
    assert.equal(P.cleanRule({ref: "U1", offset: bad}), null, "cleanRule rejects offset=" + JSON.stringify(bad));
    assert.equal(
      P.resolveRotation(mkPart("U1", "SOIC-8", {"PNP Rotation Offset": bad}), {assembler: "jlcpcb"}).rotation,
      270, "empty/non-numeric PNP Rotation Offset does not clobber JLCPCB +270°"
    );
  }

  // Value containing "/" parses cleanly without tripping regex scanner
  const slashRules = P.parseOverrides("val:100nF/50V:+90, U1:+180");
  assert.deepEqual(slashRules.map(r => [r.match, r.pattern, r.offset]), [
    ["value", "100nF/50V", 90],
    ["ref", "U1", 180]
  ], "val:100nF/50V:+90, U1:+180 parses cleanly");

  // Patterns containing commas format with ";" and round-trip cleanly
  const commaRules = [{match: "ref", pattern: "U1,U2", offset: 90, mode: "replace"}, {match: "ref", pattern: "U3", offset: 180, mode: "replace"}];
  const commaFmt = P.formatOverrides(commaRules);
  assert.ok(commaFmt.includes(";"), "formatOverrides uses semicolon when a rule pattern contains comma");
  assert.deepEqual(P.parseOverrides(commaFmt), commaRules, "comma-pattern rules round-trip cleanly");

  // Single-rule comma patterns (values / footprints containing commas) round-trip losslessly (Pass-2 #7)
  const singleComma = P.parseOverrides("val:10k, 1%:+180");
  assert.deepEqual(singleComma, [{match: "value", pattern: "10k, 1%", offset: 180, mode: "replace"}], "single comma-pattern value rule parses intact");
  assert.equal(P.formatOverrides(singleComma), "val:10k, 1%:+180");
  assert.deepEqual(P.parseOverrides(P.formatOverrides(singleComma)), singleComma, "single comma-pattern rule round-trips losslessly");
  assert.deepEqual(P.parseOverrides("val:100, 1%:+180"), [{match: "value", pattern: "100, 1%", offset: 180, mode: "replace"}], "numeric value before comma does not prematurely split");
  assert.deepEqual(P.parseOverrides("fp:QFN-32, 5x5mm:+270"), [{match: "footprint", pattern: "QFN-32, 5x5mm", offset: 270, mode: "replace"}], "footprint with comma parses intact");
  assert.deepEqual(P.parseOverrides("val:10k, 1%:+180, U1:+90"), [
    {match: "value", pattern: "10k, 1%", offset: 180, mode: "replace"},
    {match: "ref", pattern: "U1", offset: 90, mode: "replace"}
  ], "comma-pattern rule followed by comma-separated second rule parses both");

  // ReDoS rejection & case-sensitive regex flag (including optional/variable quantifiers in repeated groups, Pass-2 #2)
  for (const evil of [
    "/(a+)+$/:+90",
    "/([a-z]+)*$/:+90",
    "/(a|aa)+$/:+90",
    "/(a?a?)+b/:+90",
    "/(a?a)+b/:+90",
    "/(a{0,1}a{0,1})+b/:+90",
    "/(a?a?){25}b/:+90",
    "/((a?)b)+/:+90",
    "/((a)?b)+/:+90",
    "/(a)\\1/:+90",
    "/(?=a)a/:+90",
    "/(?<=a)a/:+90",
    "/(a|b|c|d|e|f|g|h|i|j|k|l|m|n|o|p|q|r)/:+90",
    "/a{1,200}/:+90",
    "/SOIC-8/ii:+90"
  ]) {
    assert.deepEqual(P.parseOverrides(evil), [], "rejects unsafe/invalid regex " + evil);
  }
  assert.equal(P.parseOverrides("/(?:ab)+/:+90").length, 1, "safe non-capturing repeated group accepted");
  for (const r of P.ASSEMBLERS.jlcpcb.rules) {
    assert.ok(P.cleanRule(r), "built-in JLCPCB rule remains accepted: " + r.pattern);
  }
  assert.equal(P.matchPattern("/SOIC-8/", "SOIC-8", "footprint"), true, "case-sensitive regex matches exact case");
  assert.equal(P.matchPattern("/SOIC-8/", "soic-8", "footprint"), false, "case-sensitive regex rejects wrong case");
  assert.equal(P.matchPattern("/SOIC-8/i", "soic-8", "footprint"), true, "case-insensitive /i regex matches");
  // Linear-time glob does not hang on repeated wildcards
  const t0 = Date.now();
  assert.equal(P.matchPattern("a*a*a*a*a*a*a*a*a*b", "a".repeat(60) + "c", "footprint"), false);
  assert.ok(Date.now() - t0 < 50, "linear-time glob finishes immediately");

  // JLCPCB SMA RF connectors must NOT be rotated as diodes; diodes & separator-free ICs DO match
  for (const rf of ["SMA_Amphenol", "SMA-EDGE", "SMB_Jack", "SMC_Plug", "SMA_Vertical"]) {
    assert.equal(P.resolveRotation(mkPart("J1", rf), {assembler: "jlcpcb"}).rotation, 0, rf + " RF connector not rotated as diode");
  }
  for (const diode of ["SMA", "SMB", "SMC", "D_SMA", "DO-214AC", "SOD123", "LED0603"]) {
    assert.equal(P.resolveRotation(mkPart("D1", diode), {assembler: "jlcpcb"}).rotation, 180, diode + " rotated +180°");
  }
  for (const ic of ["SOIC8", "TSSOP16", "LQFP48", "QFN32", "BGA256"]) {
    assert.equal(P.resolveRotation(mkPart("U1", ic), {assembler: "jlcpcb"}).rotation, 270, ic + " separator-free IC rotated +270°");
  }

  // Stacked additive rules summarize ALL rules in provenance CSV
  const stackProj = A.project("StackedProv", []), stackDoc = stackProj.documents.find(d => d.kind === "pcb");
  stackDoc.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  stackProj.library.push({id: "s8", name: "SOIC8", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "SOIC-8", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}});
  stackDoc.items.push({id: "u1", kind: "part", def: "s8", ref: "U1", value: "IC", x: 5, y: 5, angle: 0, layer: "Top", pinNets: {}});
  const stackBuilt = F.build(stackProj, stackDoc, {date: DATE, pnpStyle: "jlc", pnpAssembler: "jlcpcb", pnpRotationOverrides: "U1+=90", pnpProvenance: true});
  const stackRows = parseCsv(stackBuilt.files.find(f => f.kind === "pnp").content);
  const ruleCol = stackRows.find(r => r[0] === "U1")[10];
  assert.match(ruleCol, /job-override:ref=U1/, "provenance includes additive job override");
  assert.match(ruleCol, /JLCPCB gull-wing/, "provenance includes underlying JLCPCB rule");
}

// ---- 13. Regression test: Output Jobs ctx.fabProfile forwarding & bottomConvention field
{
  assert.ok(J.KINDS.pnp.fields.some(f => f[0] === "bottomConvention"), "KINDS.pnp.fields exposes bottomConvention");
  const proj = A.project("JobFabProfilePnP", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  proj.library.push({
    id: "ic", name: "SOIC8", prefix: "U",
    symbol: {pins: [], shapes: []},
    footprint: {name: "SOIC-8", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}
  });
  doc.items.push({id: "u1", kind: "part", def: "ic", ref: "U1", value: "IC", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {}});

  // Register a temporary user fabProfile via WaffleFabProfiles (using an in-memory localStorage mock if needed)
  const prevStorage = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: k => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k)
  };
  try {
    const prof = WaffleFabProfiles.saveUser({
      id: "user-test-pnp-cm", name: "Test CM", vendor: "TestCM",
      track: 0.12, space: 0.12, viaDrill: 0.25, viaDiameter: 0.5, annularRing: 0.12,
      pickAndPlace: {assembler: "custom", bottomConvention: "bottom-view-mirror", overrides: [{footprint: "SOIC-*", offset: 120}]}
    });
    const out = J.run(proj, {
      name: "Profile Job", folder: "", fabProfile: prof.id,
      outputs: [{kind: "pnp", id: "p1", folder: "", options: {style: "jlc", name: "CPL.csv"}}]
    }, {date: DATE});
    assert.equal(out.report.ok, true, JSON.stringify(out.report.outputs));
    const cplRows = parseCsv(text(out.files.find(f => f.name === "CPL.csv").data));
    assert.equal(cplRows.find(r => r[0] === "U1")[4], "120", "Output Job forwards ctx.fabProfile to pick-and-place");
    // An order takes the placement settings of the board's own profile only when the order goes to that profile's house.
    doc.fabProfile = {id: prof.id};
    const order = J.run(proj, {name: "Order", folder: "", package: {mode: "vendor", vendor: "JLCPCB"}, outputs: [{kind: "pnp", id: "p1", options: {}}]}, {date: DATE});
    assert.equal(parseCsv(text(order.files[0].data)).find(r => r[0] === "U1")[4], "0", "another house's placement settings stay out of the order");
    delete doc.fabProfile;

    // Output Job explicit provenance: false overrides project.pickAndPlace.provenance: true (Pass-2 #5)
    P.setProjectSettings(proj, {provenance: true});
    const outNoProv = J.run(proj, {
      name: "NoProv Job", folder: "",
      outputs: [{kind: "pnp", id: "p2", folder: "", options: {style: "jlc", name: "CPL_NO_PROV.csv", provenance: false}}]
    }, {date: DATE});
    assert.equal(outNoProv.report.ok, true, JSON.stringify(outNoProv.report.outputs));
    assert.doesNotMatch(text(outNoProv.files.find(f => f.name === "CPL_NO_PROV.csv").data), /Centroid Source/,
      "explicit Output Job provenance: false overrides project provenance: true");
    const outInheritProv = J.run(proj, {
      name: "InheritProv Job", folder: "",
      outputs: [{kind: "pnp", id: "p3", folder: "", options: {style: "jlc", name: "CPL_INHERIT_PROV.csv"}}]
    }, {date: DATE});
    assert.match(text(outInheritProv.files.find(f => f.name === "CPL_INHERIT_PROV.csv").data), /Centroid Source/,
      "omitted Output Job provenance still inherits project provenance: true");
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
}

// ---- 13b. Regression test: cross-tier bottomConvention/sign/direction/angleRange isolation (Pass-2 #1)
{
  const proj = {pickAndPlace: {assembler: "macrofab", bottomConvention: "bottom-view-mirror", bottomOffsetSign: 1, direction: "cw", angleRange: "(-180,180]"}};
  const resOpt = P.resolveProjectSettings({project: proj, doc: {}}, {pnpAssembler: "pcbway"});
  assert.equal(resOpt.assembler, "pcbway");
  assert.equal(resOpt.bottomConvention, "top-view", "options assembler blocks project bottomConvention leakage");
  assert.equal(resOpt.bottomOffsetSign, -1, "options assembler blocks project bottomOffsetSign leakage");
  assert.equal(resOpt.direction, "ccw", "options assembler blocks project direction leakage");
  assert.equal(resOpt.angleRange, "[0,360)", "options assembler blocks project angleRange leakage");

  // doc-tier assembler blocks proj-tier convention fields
  const resDoc = P.resolveProjectSettings({project: proj, doc: {pickAndPlace: {assembler: "pcbway"}}}, {});
  assert.equal(resDoc.assembler, "pcbway");
  assert.equal(resDoc.bottomConvention, "top-view");
  assert.equal(resDoc.bottomOffsetSign, -1);
  assert.equal(resDoc.direction, "ccw");
  assert.equal(resDoc.angleRange, "[0,360)");

  // doc-tier bottomConvention blocks proj-tier bottomOffsetSign (convTier isolation)
  const resConv = P.resolveProjectSettings(
    {project: {pickAndPlace: {assembler: "custom", bottomConvention: "bottom-view-mirror", bottomOffsetSign: 1}},
      doc: {pickAndPlace: {bottomConvention: "top-view"}}},
    {}
  );
  assert.equal(resConv.assembler, "custom");
  assert.equal(resConv.bottomConvention, "top-view");
  assert.equal(resConv.bottomOffsetSign, -1, "doc bottomConvention does not inherit stale proj bottomOffsetSign");

  // Same-tier explicit bottomOffsetSign is preserved
  const resSame = P.resolveProjectSettings(
    {project: {pickAndPlace: {assembler: "custom", bottomConvention: "bottom-view-mirror", bottomOffsetSign: -1}}, doc: {}},
    {}
  );
  assert.equal(resSame.bottomOffsetSign, -1, "same-tier explicit bottomOffsetSign honored");
}

// ---- 14. Regression test: openOverridesDialog smoke check (UI contract) --------
require("../support/async-suite.cjs")(async () => {
  const mkEl = tag => {
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      attrs: {},
      className: "",
      textContent: "",
      dataset: {},
      hidden: false,
      value: "",
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener() {}
    };
    return node;
  };
  const mockDoc = {createElement: mkEl};
  const iconCalls = [], toolbarCalls = [], tableCalls = [];
  let dialogArgs = null;
  const mockKit = {
    button: (label, opts) => ({kind: "button", label, opts}),
    empty: opts => ({kind: "empty", opts}),
    select: (options, opts) => ({kind: "select", options, opts, value: opts?.value || ""}),
    field: opts => ({kind: "field", opts}),
    iconButton: (name, label, opts) => { iconCalls.push({name, label, opts}); return {kind: "iconButton", name, label, opts}; },
    toolbarField: (caption, control) => ({kind: "toolbarField", caption, control}),
    toolbar: (items, opts) => { toolbarCalls.push({items, opts}); return {kind: "toolbar", items, opts}; },
    section: (title, opts, ...content) => ({kind: "section", title, opts, content, querySelector: sel => sel === ".ui-section-title" ? {textContent: title} : null}),
    propRow: (label, control) => ({kind: "propRow", label, control, hidden: false}),
    checkbox: (label, opts) => ({kind: "checkbox", label, opts}),
    badge: (text, tone) => ({kind: "badge", text, tone}),
    statusLine: text => ({kind: "statusLine", text}),
    analysisTable: (cols, rows, renderRow, opts) => {
      const rendered = rows.map(renderRow);
      tableCalls.push({cols, rows, rendered, opts});
      return {kind: "analysisTable", cols, rendered, opts, querySelectorAll: () => []};
    }
  };
  const prevDoc = globalThis.document, prevKit = globalThis.WaffleUIKit, prevShell = globalThis.WaffleShell;
  globalThis.document = mockDoc;
  globalThis.WaffleUIKit = mockKit;
  globalThis.WaffleShell = {
    dialog(args) { dialogArgs = args; return {open: true, close() { this.open = false; }}; }
  };

  try {
    const proj = A.project("DialogSmoke", []), pcbDoc = proj.documents.find(d => d.kind === "pcb");
    pcbDoc.outline = [[0, 0], [100, 0], [100, 50], [0, 50]];
    proj.library.push({id: "r", name: "R0603", prefix: "R", symbol: {pins: [], shapes: []}, footprint: {name: "R_0603", pads: [{number: "1", x: -0.8, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"}, {number: "2", x: 0.8, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"}], shapes: []}});
    for (let i = 1; i <= 105; i++) {
      pcbDoc.items.push({id: "r" + i, kind: "part", def: "r", ref: "R" + i, value: "10k", x: (i % 10) * 5, y: Math.floor(i / 10) * 4, angle: 0, layer: "Top", pinNets: {}});
    }
    P.setProjectSettings(proj, {
      assembler: "custom",
      bottomConvention: "bottom-view-mirror",
      bottomOffsetSign: -1,
      direction: "cw",
      angleRange: "(-180,180]",
      overrides: [{ref: "R1", offset: 90}, {ref: "R2", centroid: "origin"}]
    });
    const model = F.analyse(proj, pcbDoc);

    let editCalled = 0, infoMsg = "", applied = null;
    // workflowContext shape: ctx.doc is a PCB document OBJECT (NOT a function!)
    const ctx = {
      project: proj,
      doc: pcbDoc,
      edit(fn, label) { editCalled++; assert.equal(typeof label, "string"); fn(); },
      info(m) { infoMsg = m; }
    };

    await P.openOverridesDialog(ctx, model, {}, next => { applied = next; });
    assert.ok(dialogArgs, "WaffleShell.dialog was invoked");
    assert.equal(Array.isArray(dialogArgs.body), true, "body passed as Array");
    assert.equal(dialogArgs.doc, mockDoc, "domDoc passed (did not call ctx.doc())");
    assert.ok(dialogArgs.actions.every(a => typeof a.label === "string" && !a.kind), "actions are descriptor objects, not DOM buttons");
    assert.ok(iconCalls.length > 0 && iconCalls.every(c => c.name === "delete"), "uses #i-delete icon, never trash");
    assert.ok(toolbarCalls.length > 0 && toolbarCalls.every(c => c.opts?.wrap === true), "rule toolbar sets wrap: true");
    // Each rule row has one centroid select; a centroid-only rule set headlessly shows its mode and an empty offset.
    const rowControl = (bar, kind, label) => bar.items.map(c => c.control || c).find(c => c.kind === kind && c.opts?.label === label);
    assert.deepEqual(toolbarCalls[0].items.filter(i => i.kind === "toolbarField").map(i => i.caption), ["Match", "Rotation", "Mode", "Centroid"], "a rule's values have captions on screen");
    const [r1Bar, r2Bar] = toolbarCalls;
    assert.deepEqual(rowControl(r1Bar, "select", "Rule centroid").options.map(o => o[0]), ["", "pad-bbox", "pad-mean", "pad-area", "origin"]);
    assert.equal(rowControl(r1Bar, "select", "Rule centroid").value, "", "a rotation-only rule follows the export's centroid");
    assert.equal(rowControl(r2Bar, "select", "Rule centroid").value, "origin");
    assert.equal(rowControl(r2Bar, "field", "Rotation offset").opts.value, "", "a centroid-only rule shows no offset");
    rowControl(r1Bar, "select", "Rule centroid").opts.onChange("pad-mean");

    const lastTable = tableCalls.at(-1);
    assert.equal(lastTable.opts.tableClass, "ui-table", "analysisTable passes tableClass: ui-table");
    assert.equal(lastTable.rendered.length, 100, "preview capped at 100 rows");
    assert.equal(lastTable.rendered[0].tagName, "TR", "renderRow returns real <tr>");
    assert.equal(lastTable.rendered[0].children.length, 8, "<tr> contains 8 <td> cells");
    assert.ok(lastTable.rendered[0].children.every(c => c.tagName === "TD"), "all row children are <td>");

    // Verify truncation notice is present for 105 > 100 components
    const previewSection = dialogArgs.body[2], preview = previewSection.content[0].children;
    assert.equal(previewSection.title, "Placement preview");
    assert.equal(lastTable.opts.labelledBy.textContent, previewSection.title);
    assert.match(preview[0].textContent, /showing first 100 of 105/, "truncation noted in the section's note");
    assert.ok(preview.some(c => c.kind === "statusLine" && /100 of 105/.test(c.text)), "truncation statusLine rendered");

    // Verify "Save to project" uses ctx.edit, keeps dialog open, and preserves direction/angleRange/bottomOffsetSign (Pass-2 #8)
    const saveAct = dialogArgs.actions.find(a => a.label === "Save to project");
    assert.equal(saveAct.run(), false, "Save to project keeps dialog open");
    assert.equal(editCalled, 1, "Save to project runs inside ctx.edit");
    assert.match(infoMsg, /Saved pick-and-place/);
    assert.equal(proj.pickAndPlace.direction, "cw", "Save to project preserves direction");
    assert.equal(proj.pickAndPlace.angleRange, "(-180,180]", "Save to project preserves angleRange");
    assert.equal(proj.pickAndPlace.bottomOffsetSign, -1, "Save to project preserves bottomOffsetSign when bottomConvention unchanged");
    assert.deepEqual(proj.pickAndPlace.overrides, [
      {match: "ref", pattern: "R1", offset: 90, mode: "replace", centroid: "pad-mean"},
      {match: "ref", pattern: "R2", centroid: "origin"}
    ], "Save to project keeps the headless centroid rule and the centroid chosen in the row");

    // Changing assembler (which changes bottomConvention) drops stale bottomOffsetSign on Save to project while keeping direction/angleRange
    const settingsSection = dialogArgs.body[0];
    const asmRow = settingsSection.content.find(r => r.label === "Assembler");
    asmRow.control.opts.onChange("pcbway");
    assert.equal(saveAct.run(), false);
    assert.equal(proj.pickAndPlace.assembler, "pcbway");
    assert.equal(proj.pickAndPlace.bottomConvention, "top-view");
    assert.equal(proj.pickAndPlace.direction, "cw", "Save to project still preserves direction");
    assert.equal(proj.pickAndPlace.angleRange, "(-180,180]", "Save to project still preserves angleRange");
    assert.equal(proj.pickAndPlace.bottomOffsetSign, undefined, "Save to project clears stale bottomOffsetSign when bottomConvention changes");

    // Delete the rules and click Apply: must NOT silently fall back to project overrides!
    iconCalls[0].opts.run();
    iconCalls.at(-1).opts.run();
    const applyAct = dialogArgs.actions.find(a => a.label === "Apply");
    assert.equal(applyAct.role, "primary", "Apply action is primary");
    assert.equal(dialogArgs.actions.find(a => a.label === "Save to project").role, "utility", "Save to project is a footer utility");
    assert.equal(dialogArgs.title, "Pick-and-place centroids and rotation offsets");
    applyAct.run();
    assert.ok(applied, "onApply called");
    assert.deepEqual(applied.pnpRotationOverrides, [], "deleted rule yields empty override array");
    assert.equal(applied.pnpReplaceProjectOverrides, true, "flags replacing project overrides");
    const resolvedAfterDelete = P.resolveProjectSettings(model, applied);
    assert.deepEqual(resolvedAfterDelete.rotationOverrides, []);
    assert.deepEqual(resolvedAfterDelete.projectOverrides, [], "deleted project override does not resurrect");

    // ---- 15. Regression test: Fab dialog single-file export after Save to project (Pass-2 #3)
    //          and Release UI clearing stale hidden bottomConvention on assembler change (Pass-2 #6)
    // 15a. A single file's Export refreshes a stale modelVersion after Save to project bumps the revision.
    const dom = require("../support/builder-dom.cjs").install();
    if (!dom) console.log("SKIP 15a: linkedom is not installed");
    else try {
      const {appFile} = require("../support/app-source-paths.cjs"), lazy = globalThis.WaffleLazy;
      require(appFile("resolved-geometry.js"));
      globalThis.WaffleLazy = {...lazy, needsRuleQuery: require(appFile("rule-scope-demand.js")), need: async name => name === "WaffleTranslatorClient"
        ? {export: async (_kind, _p, o) => ({files: [{name: o.fileName || "out.csv", text: "ok"}]})} : lazy.need(name)};
      let rev = 1;
      const exported = [];
      const fabDlg = await F.open({project: proj, doc: pcbDoc, revision: () => rev, currentProject: () => proj, info() {},
        exportFile: async (name, data) => { exported.push({name, data}); return true; }});
      // Simulate "Save to project" bumping editor revision while dialog stays open
      rev = 2;
      const filesTab = [...fabDlg.querySelectorAll("[role=tab]")].find(t => t.textContent.trim() === "Files");
      assert.ok(filesTab, "Files tab present");
      filesTab.click();
      const exportOne = fabDlg.querySelector("[aria-label=Files] .ui-row button");
      assert.equal(exportOne?.textContent, "Export", "a file's Export button is present");
      const status = () => fabDlg.querySelector(".ui-dialog-status")?.textContent || "";
      const before = status();
      exportOne.click();
      for (let i = 0; i < 2000 && !exported.length; i++) await new Promise(r => setTimeout(r, 1));
      assert.equal(status(), before, "a single file's Export after Save to project has no stale-version error");
      assert.equal(exported.length, 1, "a single file's Export exported the file cleanly after the revision bump");
      fabDlg.close();
    } finally { dom.restore(); }
    class MockNode {
      constructor(tag) {
        this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.dataset = {}; this.hidden = false;
        this.textContent = ""; this.className = ""; this.value = ""; this.parent = null; this.style = {setProperty() {}};
        this.listeners = new Map();
        this.classList = {
          contains: name => this.className.split(/\s+/).includes(name),
          add: name => { if (!this.classList.contains(name)) this.className = (this.className + " " + name).trim(); },
          remove: name => { this.className = this.className.split(/\s+/).filter(x => x && x !== name).join(" "); },
          toggle: (name, on) => { if (on ?? !this.classList.contains(name)) this.classList.add(name); else this.classList.remove(name); }
        };
      }
      matches(selectors) {
        return selectors.split(",").some(s => {
          s = s.trim();
          if (/^\.[\w-]+$/.test(s)) return this.classList.contains(s.slice(1));
          if (s === "[data-variant=danger][data-ui-default]:not([data-ui-default=false])") {
            return this.dataset.variant === "danger" && "uiDefault" in this.dataset && this.dataset.uiDefault !== "false";
          }
          return false;
        });
      }
      append(...list) { for (const c of list) { if (c == null) continue; const n = typeof c === "string" ? Object.assign(new MockNode("#text"), {textContent: c}) : c; n.parent?.removeChild?.(n); n.parent = this; this.children.push(n); } }
      prepend(...list) { this.append(...list); this.children.unshift(...this.children.splice(-list.length)); }
      removeChild(n) { this.children = this.children.filter(x => x !== n); n.parent = null; }
      replaceChildren(...list) { for (const c of this.children) c.parent = null; this.children = []; this.append(...list); }
      remove() { this.parent?.removeChild(this); }
      setAttribute(k, v) { this.attrs[k] = String(v); }
      getAttribute(k) { return this.attrs[k] ?? null; }
      hasAttribute(k) { return Object.hasOwn(this.attrs, k); }
      get type() { return this.getAttribute("type") || (this.tagName === "BUTTON" ? "submit" : "text"); }
      set type(v) { this.setAttribute("type", v); }
      addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
      get childElementCount() { return this.children.length; }
      get isConnected() { return !!this.parent; }
      add(o) { this.children.push(o); if (this.children.length === 1) this.value = o.value; }
      showModal() { this.open = true; }
      close() { if (!this.open) return; this.open = false; this.onclose?.(); (this.listeners.get("close") || []).forEach(fn => fn()); }
      contains(n) { return n === this || this.children.some(c => c.contains?.(n)); }
      querySelector() { return null; }
      querySelectorAll() { return []; }
      find(f) { if (f(this)) return this; for (const c of this.children) { const r = c.find?.(f); if (r) return r; } return null; }
    }
    const prevOption = globalThis.Option, prevLazy = globalThis.WaffleLazy, prevPrev = globalThis.WaffleReleasePreview;
    try {
      const body = new MockNode("body");
      globalThis.document = {
        createElement: tag => new MockNode(tag),
        createElementNS: (_ns, tag) => new MockNode(tag),
        body,
        querySelectorAll: () => [],
        querySelector: () => null,
        getElementById: () => null,
        addEventListener() {}
      };
      globalThis.Option = class { constructor(t, v) { this.text = t; this.value = v; } };
      globalThis.WaffleReleasePreview = {revokeAll() {}};
      const running = () => ({done: new Promise(() => {}), cancel() {}, subscribe() {}});   // the previews never come: this is about the options
      globalThis.WaffleReleaseSession = {open: () => ({preview: running, check: running, words: () => "", close() {}})};
      require("../../app/shell/workbench/nav-common.js");
      require("../../app/shell/ui/dialog.js");
      require("../../app/shell/project-io-staging/release.js");
      require("../../app/shell/ui/kit.js");
      require("../../app/shell/project-io-staging/release-ui.js");
      // The one dialog builder, as far as these mock nodes go: the head actions, the toolbar, the body and the actions.
      globalThis.WaffleShell = {adoptDialog: WaffleUI.adoptDialog, dialog(o) {
        const dlg = new MockNode("dialog"), region = new MockNode("div"), row = new MockNode("div");
        const place = list => row.replaceChildren(...list.map(a => {
          const b = new MockNode("button"); b.textContent = a.label; b.onclick = () => a.run?.(dlg); a.button = b; return b;
        }));
        dlg.append(...(o.headActions || []), ...(o.toolbar || []).filter(n => typeof n !== "string"), region, row);
        dlg.update = ({body: parts, actions}) => { if (parts) region.replaceChildren(...parts); if (actions) place(actions); return dlg; };
        dlg.update({body: o.body, actions: o.actions});
        dlg.addEventListener("close", () => { dlg.remove(); o.onClose?.(null); });
        body.append(dlg); dlg.showModal();
        return dlg;
      }};
      globalThis.WaffleLazy = {
        need: async name => {
          if (name === "WaffleTranslatorClient") {
            return {
              export: async (_kind, _p, o) => ({files: [{name: o.fileName || "out.csv", text: "ok"}]})
            };
          }
          return globalThis[name];
        }
      };

      // 15b. Release UI clears stale hidden out.options.bottomConvention when assembler switches from custom
      const relProj = A.project("RelBottomConv", []);
      const jobSet = {
        name: "PnP Test Job", folder: "",
        outputs: [{id: "pnp1", kind: "pnp", enabled: true, folder: "", options: {assembler: "custom", bottomConvention: "bottom-view-mirror"}}]
      };
      relProj.outputJobs = [jobSet];
      const relCtx = {project: relProj, currentProject: () => relProj, edit(fn) { fn(); }, info() {}};
      const relDlg = WaffleReleaseUI.open(relCtx, {job: "PnP Test Job"});
      const asmSelect = relDlg.find(n => n.tagName === "SELECT" && n.getAttribute("aria-label") === "Assembler offsets");
      const convSelect = relDlg.find(n => n.tagName === "SELECT" && n.getAttribute("aria-label") === "Bottom-side rotation");
      assert.ok(asmSelect && convSelect, "assembler and bottomConvention selects rendered");
      assert.equal(convSelect.value, "bottom-view-mirror");
      assert.equal(convSelect.parent.hidden, false, "bottomConvention row visible when assembler is custom");

      // Switch assembler from custom -> jlcpcb and save job set: verify out.options.bottomConvention is deleted!
      asmSelect.value = "jlcpcb";
      asmSelect.onchange();
      assert.equal(convSelect.value, "", "bottomConvention select reset to empty when switching away from custom");
      assert.equal(convSelect.parent.hidden, true, "bottomConvention row hidden when switching away from custom");
      const saveJobBtn = relDlg.find(n => n.tagName === "BUTTON" && n.textContent === "Save");
      assert.ok(saveJobBtn, "Save job set button present");
      saveJobBtn.onclick();
      assert.equal(relProj.outputJobs[0].outputs[0].options.assembler, "jlcpcb");
      assert.equal(relProj.outputJobs[0].outputs[0].options.bottomConvention, undefined, "stale out.options.bottomConvention deleted on assembler switch");
      // Switch back to custom: stale bottomConvention must NOT come back
      asmSelect.value = "custom";
      asmSelect.onchange();
      assert.equal(convSelect.value, "", "stale bottomConvention stays cleared after switching back to custom");
      assert.equal(convSelect.parent.hidden, false, "bottomConvention row shown again for custom");
      relDlg.close();
    } finally {
      if (prevOption === undefined) delete globalThis.Option; else globalThis.Option = prevOption;
      if (prevLazy === undefined) delete globalThis.WaffleLazy; else globalThis.WaffleLazy = prevLazy;
      delete globalThis.WaffleReleaseSession;
      if (prevPrev === undefined) delete globalThis.WaffleReleasePreview; else globalThis.WaffleReleasePreview = prevPrev;
    }
  } finally {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevKit === undefined) delete globalThis.WaffleUIKit; else globalThis.WaffleUIKit = prevKit;
    if (prevShell === undefined) delete globalThis.WaffleShell; else globalThis.WaffleShell = prevShell;
  }

  // 16. Regression: fab-profiles PTH annular-ring check respects switchable footprintName
  {
    const fpProj = A.project("FabProfSwitchFP", []), fpDoc = fpProj.documents.find(d => d.kind === "pcb");
    fpDoc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
    const swDef = {
      id: "def-pth-sw", name: "HDR", prefix: "J", symbol: {pins: [], shapes: []},
      footprint: {name: "WIDE", pads: [{number: "1", x: 0, y: 0, w: 2.0, h: 2.0, drill: 1.0, shape: "round", layer: "Multi", plated: true}], shapes: []},
      footprints: [
        {name: "WIDE", pads: [{number: "1", x: 0, y: 0, w: 2.0, h: 2.0, drill: 1.0, shape: "round", layer: "Multi", plated: true}], shapes: []},
        {name: "TIGHT", pads: [{number: "1", x: 0, y: 0, w: 1.1, h: 1.1, drill: 1.0, shape: "round", layer: "Multi", plated: true}], shapes: []}
      ]
    };
    fpProj.library.push(swDef);
    fpDoc.items.push({id: "j-sw", kind: "part", def: "def-pth-sw", footprintName: "TIGHT", ref: "J1", x: 15, y: 15, angle: 0, layer: "Top", pinNets: {}});
    const defs = new Map([[swDef.id, swDef]]);
    const res = WaffleFabProfiles.compare(fpDoc, {...WaffleFabProfiles.list()[0], name: "TestPTH", pthRing: 0.15}, {defs, project: fpProj});
    assert.ok(res.capability.some(c => /plated component hole.*annular ring below/i.test(c.text)),
      "fab-profiles PTH ring check must inspect switched footprintName pads");
  }

  console.log("PASS pick-and-place: pad centroids (bbox/mean/area/origin), rotated & mirrored parts, SMD/THT/mechanical filtering, per-assembler offsets, precedence, variants, provenance, output jobs, panel mirror, ReDoS, dialog & worker");
});
