"use strict";
// Workstream 1: Several switchable footprints per component (#239 / #319).
// Covers model/store helpers, 3D blob hoisting across alternates, instance-level resolution,
// bottom-side mirroring, component swap, forward/reverse ECO, Altium multi-footprint
// SchLib+PcbLib import/export round-trip, KiCad ki_fp_filters pairing, and UI/inspector switching.
const assert = require("node:assert/strict");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "parts", "component-families", "library-pairing", "library-store",
  "pcb-appearance", "pcb-edit", "component-match", "component-swap", "eco",
  "library-panel", "library-editor", "part-inspector",
  "altium-records", "altium-ids", "sch-import", "pcb-import", "io",
  "library-import-altium", "altium-library-export",
  "sexpr", "import-kicad", "library-import-kicad",
  "pcb-pours", "polygon-pour", "plane-planner", "router", "pcb-text",
  "stackup", "board-shape", "dfm", "dfa", "rules", "panel", "checks", "checks-cross", "bom", "edit-selection"
]) require(appFile(m));

const A = Waffle;
const S = WaffleLibraryStore;
const L = WaffleLibrary;
const E = WaffleECO;
const SW = WaffleSwap;
const clone = v => JSON.parse(JSON.stringify(v));

function makeFp(name, pitchX, padW, padH, extra = {}) {
  return {
    name,
    shapes: [{kind: "path", style: "silk", closed: true, points: [[-pitchX, -padH], [pitchX, -padH], [pitchX, padH], [-pitchX, padH]]}],
    pads: [
      {number: "1", x: -pitchX, y: 0, w: padW, h: padH, drill: 0, shape: "roundrect", angle: 0},
      {number: "2", x: pitchX, y: 0, w: padW, h: padH, drill: 0, shape: "roundrect", angle: 0}
    ],
    ...extra
  };
}

function makeResistorDef(id = "r-multi") {
  return {
    id,
    name: "Resistor Multi",
    category: "Resistors",
    prefix: "R",
    value: "10k",
    symbol: {
      pins: [
        {number: "1", name: "1", x: -5.08, y: 0, orientation: "left", length: 2.54},
        {number: "2", name: "2", x: 5.08, y: 0, orientation: "right", length: 2.54}
      ],
      shapes: [{kind: "path", style: "body", closed: true, points: [[-2.54, -1.27], [2.54, -1.27], [2.54, 1.27], [-2.54, 1.27]]}]
    },
    footprint: makeFp("R_0603", 0.8, 0.9, 0.95, {height: 0.45})
  };
}

// ------------------------------------------------------------------ 1. Model & WaffleLibraryStore helpers
{
  const def = makeResistorDef();
  assert.deepEqual(S.footprintsOf(def).map(f => f.name), ["R_0603"]);
  assert.equal(S.activeFootprintName(def), "R_0603");
  assert.equal(S.resolveFootprint(def).name, "R_0603");

  const fp0805 = makeFp("R_0805", 0.95, 1.05, 1.4, {height: 0.55});
  const fp1206 = makeFp("R_1206", 1.5, 1.15, 1.75, {height: 0.65, pinMap: {"1": ["1"], "2": ["2"]}});

  S.addFootprint(def, fp0805);
  assert.equal(def.footprints.length, 2);
  assert.equal(def.footprint.name, "R_0603", "adding an alternate keeps existing active footprint");
  assert.equal(def.activeFootprint, "R_0603");
  assert.deepEqual(S.footprintsOf(def).map(f => f.name), ["R_0603", "R_0805"]);

  assert.throws(() => S.addFootprint(def, fp0805), /already exists/);
  S.addFootprint(def, fp1206, {activate: true});
  assert.equal(def.footprint.name, "R_1206");
  assert.equal(def.activeFootprint, "R_1206");
  assert.equal(def.footprintName, "R_1206");
  assert.equal(def.footprints.length, 3);

  S.setActiveFootprint(def, "r_0805"); // case-insensitive lookup
  assert.equal(def.footprint.name, "R_0805");
  assert.equal(def.activeFootprint, "R_0805");
  assert.equal(def.footprintName, "R_0805");

  // Direct edit to def.footprint syncs back to def.footprints.
  def.footprint.height = 0.77;
  S.syncActiveFootprint(def);
  assert.equal(def.footprints.find(f => f.name === "R_0805").height, 0.77);

  // Removing inactive keeps active; removing active promotes next.
  S.removeFootprint(def, "R_1206");
  assert.deepEqual(S.footprintsOf(def).map(f => f.name), ["R_0603", "R_0805"]);
  assert.equal(def.activeFootprint, "R_0805");

  S.removeFootprint(def, "R_0805");
  assert.deepEqual(S.footprintsOf(def).map(f => f.name), ["R_0603"]);
  assert.equal(def.footprint.name, "R_0603");
  assert.equal(def.activeFootprint, "R_0603");

  // Footprint-only component refuses to remove its last footprint.
  const fpOnly = {id: "fp-only", name: "Pad Only", footprint: makeFp("ONLY_1", 1, 1, 1)};
  assert.throws(() => S.removeFootprint(fpOnly, "ONLY_1"), /must keep at least one/);

  // Symbol+footprint component can remove its last footprint.
  S.removeFootprint(def, "R_0603");
  assert.equal(def.footprint, undefined);
  assert.equal(def.footprints, undefined);
  assert.equal(S.footprintsOf(def).length, 0);

  // 3D model blob hoisting and inflation cover alternate footprints too.
  const stepA = "ISO-10303-21;\n/* A */\nEND-ISO-10303-21;\n";
  const stepB = "ISO-10303-21;\n/* B */\nEND-ISO-10303-21;\n";
  const with3d = makeResistorDef("r-3d");
  with3d.footprint.model3d = {file: "a.step", stepText: stepA, offset: [0, 0, 0], rotation: [0, 0, 0]};
  S.addFootprint(with3d, makeFp("R_0805", 0.95, 1.05, 1.4, {model3d: {file: "b.step", stepText: stepB, offset: [0, 0, 0], rotation: [0, 0, 0]}}));
  const hInline = S.contentHash(clone(with3d));
  const proj3d = A.project("3D", [with3d]);
  const hoistRes = S.hoistAll(proj3d);
  assert.ok(hoistRes.blobs === 2, "hoisted both primary and alternate 3D blobs");
  assert.equal(S.contentHash(proj3d.library[0]), hInline, "hoisted multi-footprint def hashes identically");
  const inflated = S.inflate(proj3d, proj3d.library[0]);
  assert.equal(inflated.footprints[1].model3d.stepText, stepB);

  // Model validation accepts valid multi-footprint defs & rejects malformed entries.
  A.validate(proj3d);
  const bad = clone(proj3d);
  bad.library[0].footprints.push({name: "broken"});
  assert.throws(() => A.validate(bad));

  // Per-footprint pinMap works via Waffle.padsForPin / pinForPad.
  const mappedDef = makeResistorDef("r-map");
  S.addFootprint(mappedDef, makeFp("R_ALT_MAP", 1.2, 1.0, 1.0, {pinMap: {"1": ["2"], "2": ["1"]}}));
  assert.deepEqual(A.padsForPin(mappedDef, "1"), ["1"]);
  assert.deepEqual(A.padsForPin(mappedDef, "1", {footprintName: "R_ALT_MAP"}), ["2"]);
  assert.equal(A.pinForPad(mappedDef, "2", {footprintName: "R_ALT_MAP"}), "1");

  console.log("PASS 1: model & WaffleLibraryStore multi-footprint helpers, validation, 3D blobs, and pinMap");
}

// ------------------------------------------------------------------ 2. Instance-level resolution, mirroring, and WaffleSwap.planFootprint
{
  const def = makeResistorDef("r-inst");
  S.addFootprint(def, makeFp("R_0805", 1.0, 1.1, 1.4, {height: 0.6}));
  S.addFootprint(def, makeFp("R_1206", 1.5, 1.2, 1.8, {height: 0.7}));

  const proj = A.project("Inst", [def]);
  const [sch, pcb] = proj.documents;
  const r1Sch = {id: "s-r1", kind: "part", def: def.id, ref: "R1", value: "10k", link: "l-r1", x: 10, y: 10, angle: 0, pinNets: {}};
  const r2Sch = {id: "s-r2", kind: "part", def: def.id, ref: "R2", value: "10k", link: "l-r2", x: 30, y: 10, angle: 0, pinNets: {}, footprintName: "R_1206"};
  sch.items.push(r1Sch, r2Sch);

  const r1Pcb = {id: "b-r1", kind: "part", def: def.id, ref: "R1", value: "10k", link: "l-r1", x: 10, y: 10, angle: 0, pinNets: {"1": "VCC", "2": "GND"}};
  const r2Pcb = A.instantiate(proj, def, [25, 10], 0, r2Sch);
  assert.equal(r2Pcb.footprintName, "R_1206", "Waffle.instantiate propagates other.footprintName");
  pcb.items.push(r1Pcb, r2Pcb);
  A.validate(proj);

  const defs = new Map(proj.library.map(d => [d.id, d]));
  const r1Pads = A.pins(r1Pcb, def, "pcb");
  const r2Pads = A.pins(r2Pcb, def, "pcb");
  assert.equal(r1Pads[0].at[0], 10 - 0.8);
  assert.equal(r2Pads[0].at[0], 25 - 1.5);
  assert.equal(WafflePCBAppearance.readDefinition(defs, r2Pcb.def, pcb, r2Pcb).footprint.name, "R_1206");

  // Bottom-side mirror mirrors all footprints in def.footprints.
  const mirror = WafflePCBEdit.counterpart(proj, def);
  assert.ok(Array.isArray(mirror.footprints) && mirror.footprints.length === 3);
  const btmR2 = {...r2Pcb, id: "b-r2-btm", def: mirror.id, layer: "Bottom", x: 40, y: 10};
  const btmPads = A.pins(btmR2, mirror, "pcb");
  // Pad 1 was at -1.5 on top -> +1.5 when mirrored about local Y.
  assert.equal(btmPads[0].at[0], 40 + 1.5, "bottom-side alternate footprint is X-mirrored");

  // WaffleSwap.planFootprint switches both PCB and linked schematic part without duplicating def.
  const plan = SW.planFootprint(pcb, defs, r1Pcb.id, "R_0805", {project: proj});
  assert.equal(plan.ok, true);
  assert.equal(plan.addDefs.length, 0);
  SW.apply(proj, plan);
  assert.equal(r1Pcb.footprintName, "R_0805");
  assert.equal(r1Sch.footprintName, "R_0805");
  assert.equal(A.pins(r1Pcb, def, "pcb")[0].at[0], 10 - 1.0);

  // Switching back to the default active footprint clears the override cleanly.
  const backPlan = SW.planFootprint(pcb, defs, r1Pcb.id, "R_0603", {project: proj});
  assert.equal(backPlan.ok, true);
  SW.apply(proj, backPlan);
  assert.equal(r1Pcb.footprintName, undefined);
  assert.equal(r1Sch.footprintName, undefined);

  console.log("PASS 2: instance-level resolution, bottom-side mirroring, instantiate, and WaffleSwap.planFootprint");
}

// ------------------------------------------------------------------ 3. Forward & Reverse ECO
{
  const def = makeResistorDef("r-eco");
  S.addFootprint(def, makeFp("R_0805", 1.0, 1.1, 1.4));
  S.addFootprint(def, makeFp("R_1206", 1.5, 1.2, 1.8));
  const proj = A.project("ECO", [def]);
  const [sch, pcb] = proj.documents;
  sch.items.push(
    {id: "s-r1", kind: "part", def: def.id, ref: "R1", value: "10k", link: "l-r1", x: 10, y: 10, angle: 0, pinNets: {}, footprintName: "R_0805"},
    {id: "s-r2", kind: "part", def: def.id, ref: "R2", value: "10k", link: "l-r2", x: 30, y: 10, angle: 0, pinNets: {}, footprintName: "R_1206"}
  );
  // R1 is already on PCB with default R_0603; R2 is new.
  pcb.items.push(
    {id: "b-r1", kind: "part", def: def.id, ref: "R1", value: "10k", link: "l-r1", x: 10, y: 10, angle: 0, pinNets: {}}
  );

  // Forward ECO: updates R1 to R_0805 (same def) and adds R2 with footprintName R_1206.
  const fwd = E.plan(proj, {board: pcb.id, direction: "pcb"});
  const fpCh = fwd.changes.find(c => c.action === "footprint" && c.component === "R1");
  const addCh = fwd.changes.find(c => c.action === "addComponent" && c.component === "R2");
  assert.ok(fpCh, "forward ECO plans footprint change for R1");
  assert.equal(fpCh.before, "R_0603");
  assert.equal(fpCh.after, "R_0805");
  assert.equal(fpCh.def, def.id);
  assert.equal(fpCh.footprintName, "R_0805");
  assert.ok(addCh && addCh.footprintName === "R_1206", "forward ECO carries footprintName on addComponent");

  const fwdRes = E.execute(proj, fwd);
  assert.equal(fwdRes.failed, 0);
  assert.equal(pcb.items.find(i => i.ref === "R1").footprintName, "R_0805");
  assert.equal(pcb.items.find(i => i.ref === "R2").footprintName, "R_1206");
  assert.equal(proj.library.length, 1, "no duplicate def created");

  // Reverse ECO: change R1 on board to R_1206 -> schematic R1 updates footprintName on same def.
  pcb.items.find(i => i.ref === "R1").footprintName = "R_1206";
  const rev = E.plan(proj, {board: pcb.id, direction: "sch"});
  const revFp = rev.changes.find(c => c.action === "footprint" && c.component === "R1");
  assert.ok(revFp, "reverse ECO detects board footprint switch");
  assert.equal(revFp.before, "R_0805");
  assert.equal(revFp.after, "R_1206");
  assert.equal(revFp.def, def.id);
  assert.equal(revFp.cloneOf, undefined, "does not clone def when alternate exists on same def");
  const revRes = E.execute(proj, rev);
  assert.equal(revRes.failed, 0);
  assert.equal(sch.items.find(i => i.ref === "R1").footprintName, "R_1206");
  assert.equal(proj.library.length, 1);

  // Reverse ECO back to default R_0603 clears schematic footprintName override.
  delete pcb.items.find(i => i.ref === "R1").footprintName;
  const rev2 = E.plan(proj, {board: pcb.id, direction: "sch"});
  assert.equal(E.execute(proj, rev2).failed, 0);
  assert.equal(sch.items.find(i => i.ref === "R1").footprintName, undefined);

  console.log("PASS 3: forward & reverse ECO with instance-level switchable footprints");
}

// ------------------------------------------------------------------ 4. Altium SchLib + PcbLib multi-footprint import & export round-trip
{
  const enc = s => new TextEncoder().encode(s);
  const schLibAscii = [
    "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=11",
    "|RECORD=1|LIBREFERENCE=DUAL_FP_IC|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1",
    "|RECORD=2|OWNERINDEX=0|OWNERPARTID=1|PINCONGLOMERATE=24|PINLENGTH=20|LOCATION.X=0|LOCATION.Y=0|NAME=IN|DESIGNATOR=1",
    "|RECORD=2|OWNERINDEX=0|OWNERPARTID=1|PINCONGLOMERATE=24|PINLENGTH=20|LOCATION.X=60|LOCATION.Y=0|NAME=OUT|DESIGNATOR=2",
    "|RECORD=44|OWNERINDEX=0|OWNERPARTID=-1",
    "|RECORD=45|OWNERINDEX=3|OWNERPARTID=-1|MODELNAME=ALT_0805|MODELTYPE=PCBLIB|DESCRIPTION=Wide package",
    "|RECORD=46|OWNERINDEX=4|OWNERPARTID=-1",
    "|RECORD=47|OWNERINDEX=5|OWNERPARTID=-1|DESINTF=1|DESIMPCOUNT=1|DESIMP0=2",
    "|RECORD=47|OWNERINDEX=5|OWNERPARTID=-1|DESINTF=2|DESIMPCOUNT=1|DESIMP0=1",
    "|RECORD=45|OWNERINDEX=3|OWNERPARTID=-1|MODELNAME=MAIN_0603|MODELTYPE=PCBLIB|DESCRIPTION=Nominal package|ISCURRENT=T"
  ].join("\r\n");
  const pcbLibAscii = [
    "|HEADER=Protel for Windows - PCB Library ASCII File Version 1.0",
    "|RECORD=Component|PATTERN=MAIN_0603",
    "|RECORD=Pad|COMPONENT=0|NAME=1|LAYER=Top|SHAPE=Rectangle|X=-30mil|Y=0mil|XSIZE=30mil|YSIZE=30mil",
    "|RECORD=Pad|COMPONENT=0|NAME=2|LAYER=Top|SHAPE=Rectangle|X=30mil|Y=0mil|XSIZE=30mil|YSIZE=30mil",
    "|RECORD=Component|PATTERN=ALT_0805",
    "|RECORD=Pad|COMPONENT=1|NAME=1|LAYER=Top|SHAPE=Rectangle|X=-50mil|Y=0mil|XSIZE=40mil|YSIZE=50mil",
    "|RECORD=Pad|COMPONENT=1|NAME=2|LAYER=Top|SHAPE=Rectangle|X=50mil|Y=0mil|XSIZE=40mil|YSIZE=50mil"
  ].join("\r\n");

  const schRead = WaffleAltiumIO.read("Multi.SchLib", enc(schLibAscii));
  assert.equal(schRead.library.length, 1);
  assert.equal(schRead.library[0].footprintName, "MAIN_0603");
  assert.equal(schRead.library[0].footprintModels.length, 2, "both RECORD=45 PCBLIB entries preserved");

  const pcbRead = WaffleAltiumIO.read("Multi.PcbLib", enc(pcbLibAscii));
  assert.equal(pcbRead.library.length, 2);

  const paired = WaffleLibraryImportAltium.pair([
    {name: "Multi.SchLib", library: schRead.library},
    {name: "Multi.PcbLib", library: pcbRead.library}
  ]);
  assert.equal(paired.library.length, 1);
  assert.equal(paired.report.paired, 1);
  assert.equal(paired.report.unused.length, 0, "both footprints consumed by component");
  const imported = paired.library[0];
  assert.equal(imported.footprint.name, "MAIN_0603", "ISCURRENT=T footprint is active");
  assert.equal(imported.activeFootprint, "MAIN_0603");
  assert.deepEqual(S.footprintsOf(imported).map(f => f.name).sort(), ["ALT_0805", "MAIN_0603"]);
  assert.deepEqual(S.resolveFootprint(imported, {footprintName: "ALT_0805"}).pinMap, {"1": ["2"], "2": ["1"]}, "per-footprint pinMap preserved");

  // Export back to binary .PcbLib + .SchLib and re-import to verify full round-trip.
  const pcbExp = WaffleAltiumLibraryExport.exportPcbLib([imported], {name: "RoundTrip"});
  assert.equal(pcbExp.counts.footprints, 2, "PcbLib export emits both active and alternate footprints");
  const schExp = WaffleAltiumLibraryExport.exportSchLib([imported], {name: "RoundTrip", patternMap: pcbExp.patternMap});
  assert.equal(schExp.counts.components, 1);

  const reSch = WaffleAltiumIO.read(schExp.name, schExp.bytes);
  const rePcb = WaffleAltiumIO.read(pcbExp.name, pcbExp.bytes);
  const rePaired = WaffleLibraryImportAltium.pair([
    {name: schExp.name, library: reSch.library},
    {name: pcbExp.name, library: rePcb.library}
  ]);
  assert.equal(rePaired.library.length, 1);
  const rt = rePaired.library[0];
  assert.equal(rt.footprint.name, "MAIN_0603", "active footprint survives SchLib+PcbLib round-trip");
  assert.equal(rt.activeFootprint, "MAIN_0603");
  assert.deepEqual(S.footprintsOf(rt).map(f => f.name).sort(), ["ALT_0805", "MAIN_0603"]);
  assert.deepEqual(S.resolveFootprint(rt, {footprintName: "ALT_0805"}).pinMap, {"1": ["2"], "2": ["1"]});

  console.log("PASS 4: Altium multi-footprint SchLib + PcbLib import/export round-trip");
}

// ------------------------------------------------------------------ 5. KiCad ki_fp_filters alternate footprint pairing
{
  const symText = `(kicad_symbol_lib
    (version 20231120)
    (generator "test")
    (symbol "R_Multi"
      (property "Reference" "R" (at 0 2.54 0) (effects (font (size 1.27 1.27))))
      (property "Value" "R" (at 0 -2.54 0) (effects (font (size 1.27 1.27))))
      (property "Footprint" "Resistor_SMD:R_0603_1608Metric" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
      (property "ki_fp_filters" "R_0603* R_0805* R_1206*" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
      (symbol "R_Multi_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
      )
    )
  )`;
  const modText = (name, x) => `(footprint "${name}"
    (version 20240108)
    (layer "F.Cu")
    (pad "1" smd roundrect (at ${-x} 0) (size 0.9 0.95) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
    (pad "2" smd roundrect (at ${x} 0) (size 0.9 0.95) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
  )`;
  const res = WaffleLibraryImportKiCad.pair([
    {name: "Device.kicad_sym", text: symText},
    {name: "R_0603_1608Metric.kicad_mod", path: "Resistor_SMD.pretty/R_0603_1608Metric.kicad_mod", text: modText("R_0603_1608Metric", 0.8)},
    {name: "R_0805_2012Metric.kicad_mod", path: "Resistor_SMD.pretty/R_0805_2012Metric.kicad_mod", text: modText("R_0805_2012Metric", 1.0)},
    {name: "SOT-23.kicad_mod", path: "Package_TO_SOT_SMD.pretty/SOT-23.kicad_mod", text: modText("SOT-23", 1.2)}
  ]);
  const rDef = res.library.find(d => d.name === "R_Multi");
  assert.ok(rDef);
  assert.equal(rDef.footprint.name, "R_0603_1608Metric", "primary Footprint field stays active");
  assert.equal(rDef.activeFootprint, "R_0603_1608Metric");
  assert.deepEqual(S.footprintsOf(rDef).map(f => f.name), ["R_0603_1608Metric", "R_0805_2012Metric"], "matching ki_fp_filters alternate attached; non-matching SOT-23 excluded");
  assert.ok(res.library.some(d => d.name === "SOT-23"), "non-matching footprint stays standalone");

  console.log("PASS 5: KiCad ki_fp_filters attaches matching alternates alongside primary Footprint");
}

// ------------------------------------------------------------------ 6. Library Editor, Part Inspector & Library Inspector UI
{
  // LibraryEditor.build preserves & switches activeFootprint when copying a multi-footprint def.
  const multi = makeResistorDef("r-ui");
  S.addFootprint(multi, makeFp("R_0805", 1.0, 1.1, 1.4));
  const dr = WaffleLibraryEditor.draft(multi, [multi]);
  dr.activeFootprint = "R_0805";
  dr.footprint = "R_0805_Custom";
  const built = WaffleLibraryEditor.build(dr);
  assert.equal(built.footprint.name, "R_0805_Custom");
  assert.equal(built.activeFootprint, "R_0805_Custom");
  assert.deepEqual(S.footprintsOf(built).map(f => f.name), ["R_0603", "R_0805_Custom"]);

  // Minimal DOM harness (no external deps) to exercise real WaffleUIKit, WafflePartInspector, and WaffleLibraryInspector.
  function makeNode(tag) {
    const attrs = new Map(), listeners = new Map(), children = [];
    const cls = new Set();
    const dataset = new Proxy({}, {
      get: (_, k) => attrs.get("data-" + String(k).replace(/[A-Z]/g, m => "-" + m.toLowerCase())),
      set: (_, k, v) => { attrs.set("data-" + String(k).replace(/[A-Z]/g, m => "-" + m.toLowerCase()), String(v)); return true; },
      deleteProperty: (_, k) => { attrs.delete("data-" + String(k).replace(/[A-Z]/g, m => "-" + m.toLowerCase())); return true; }
    });
    const node = {
      nodeType: 1, tagName: tag.toUpperCase(), children, dataset, style: {},
      get options() { return children.filter(c => c && c.tagName === "OPTION"); },
      get childElementCount() { return children.filter(c => c && c.nodeType === 1).length; },
      get firstElementChild() { return children.find(c => c && c.nodeType === 1) || null; },
      get lastChild() { return children[children.length - 1] || null; },
      get className() { return [...cls].join(" "); },
      set className(v) { cls.clear(); for (const c of String(v || "").split(/\s+/).filter(Boolean)) cls.add(c); },
      classList: {add: (...a) => a.forEach(x => cls.add(x)), remove: (...a) => a.forEach(x => cls.delete(x)), contains: x => cls.has(x), toggle: (x, f) => { if (f === undefined) f = !cls.has(x); if (f) cls.add(x); else cls.delete(x); return f; }},
      textContent: "", value: "", title: "", type: "", hidden: false, disabled: false,
      setAttribute(k, v) { if (k === "class") node.className = v; else attrs.set(k, String(v)); },
      getAttribute(k) { return k === "class" ? node.className : (attrs.has(k) ? attrs.get(k) : null); },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      append(...items) { for (const x of items) if (x != null) { if (x.nodeType === 11) children.push(...x.children); else children.push(typeof x === "string" ? {nodeType: 3, textContent: x} : x); } },
      replaceChildren(...items) { children.length = 0; node.append(...items); },
      add(opt) { children.push(opt); },
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
      removeEventListener(type, fn) { const l = listeners.get(type); if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } },
      dispatchEvent(ev) {
        const e = ev || {type: ""}; e.target ||= node; e.stopPropagation ||= () => {}; e.preventDefault ||= () => {};
        for (const fn of listeners.get(e.type) || []) fn(e);
        if (typeof node["on" + e.type] === "function") node["on" + e.type](e);
      },
      click() { node.dispatchEvent({type: "click"}); },
      matches(sel) {
        return String(sel).split(",").some(part => {
          const s = part.trim();
          if (s.startsWith(".")) return cls.has(s.slice(1));
          return node.tagName.toLowerCase() === s.toLowerCase();
        });
      },
      querySelectorAll(sel) {
        const out = [];
        const match = n => {
          if (!n || n.nodeType !== 1) return false;
          if (sel === 'select[data-part-footprint]') return n.tagName === "SELECT" && n.hasAttribute("data-part-footprint");
          if (sel === 'select[data-part-footprint="1"]') return n.tagName === "SELECT" && n.getAttribute("data-part-footprint") === "1";
          if (sel === "[data-footprint-name]") return n.hasAttribute("data-footprint-name");
          if (sel === ".ui-badge") return n.classList.contains("ui-badge");
          if (sel.startsWith('button[aria-label="')) { const want = sel.slice(19, -2); return n.tagName === "BUTTON" && n.getAttribute("aria-label") === want; }
          return false;
        };
        const walk = cur => { for (const c of cur.children || []) { if (match(c)) out.push(c); walk(c); } };
        walk(node);
        return out;
      },
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; }
    };
    return node;
  }
  const fakeDoc = {
    nodeType: 9,
    createElement: tag => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => ({nodeType: 11, children: [], get firstElementChild() { return this.children.find(c => c && c.nodeType === 1) || null; }, append(...a) { this.children.push(...a); }}),
    addEventListener() {}
  };
  globalThis.document = fakeDoc;
  globalThis.Option = function Option(text, value) { const o = makeNode("option"); o.textContent = text; o.value = value ?? text; return o; };
  globalThis.WaffleUI = {
    button(n, v, s) { n.classList.add("ui-button"); if (v) n.dataset.variant = v; if (s) n.dataset.size = s; return n; },
    nativeButton(label, run, cls, title, o = {}) {
      const b = fakeDoc.createElement("button"); b.type = "button"; b.textContent = label;
      b.classList.add("ui-button"); if (cls) b.classList.add(cls);
      if (o.variant) b.dataset.variant = o.variant; if (o.size) b.dataset.size = o.size;
      if (title) b.title = title; if (o.disabled) b.disabled = true;
      if (run || o.run) b.addEventListener("click", run || o.run);
      return b;
    }
  };
  globalThis.WaffleNavCommon = {
    el(tag, text, cls) { const n = fakeDoc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; },
    measure(f, u) { const s = fakeDoc.createElement("span"); s.append(f, fakeDoc.createElement("span")); void u; return s; },
    appendSwitchRow(parent, label) { parent.append(fakeDoc.createElement("div")); void label; }
  };
  require(appFile("shell/ui/kit.js"));
  require(appFile("library-ui.js"));

  // Part Inspector dropdown switching.
  const section = fakeDoc.createElement("section");
  const part = {id: "p1", kind: "part", def: multi.id, ref: "R1", value: "10k", x: 0, y: 0, angle: 0, pinNets: {"1": "N1", "2": "N2"}};
  const ctx = {
    pcb: true,
    unit: "mm",
    ui: {
      row(parent, label, text) { const d = fakeDoc.createElement("div"); d.textContent = label + ": " + text; parent.append(d); return d; },
      disclosure(parent, label, fill) { const d = fakeDoc.createElement("details"); fill(d); parent.append(d); return d; }
    },
    edit(fn) { fn(); }
  };
  WafflePartInspector.extend(section, part, multi, ctx);
  const sel = section.querySelector('select[data-part-footprint="1"]');
  assert.ok(sel, "Part Inspector renders Footprint select dropdown for multi-footprint component");
  assert.deepEqual(sel.options.map(o => o.value), ["R_0603", "R_0805"]);
  assert.equal(sel.value, "R_0603");
  sel.value = "R_0805";
  sel.dispatchEvent({type: "change"});
  assert.equal(part.footprintName, "R_0805");
  sel.value = "R_0603";
  sel.dispatchEvent({type: "change"});
  assert.equal(part.footprintName, undefined, "switching back to default footprint clears override");

  // Library Inspector renders Footprints section using WaffleUIKit rows & badges and triggers callbacks.
  const host = fakeDoc.createElement("div");
  let activated = null, removed = null;
  WaffleLibraryInspector.render(host, {
    def: multi,
    facts: WaffleLibrary.facts(multi),
    currentKind: "pcb",
    actions: {
      setActiveFootprint: name => { activated = name; },
      removeFootprint: name => { removed = name; },
      addFootprint: () => {}
    }
  });
  const fpRows = host.querySelectorAll("[data-footprint-name]");
  assert.deepEqual(fpRows.map(r => r.dataset.footprintName), ["R_0603", "R_0805"]);
  assert.equal(fpRows[0].querySelector(".ui-badge")?.textContent.trim(), "Default");
  fpRows[1].click();
  assert.equal(activated, "R_0805");
  const rmBtn = fpRows[1].querySelector('button[aria-label="Remove footprint R_0805"]');
  assert.ok(rmBtn, "remove icon button uses aria-label");
  rmBtn.click();
  assert.equal(removed, "R_0805");

  console.log("PASS 6: LibraryEditor, PartInspector dropdown, and LibraryInspector Footprints UI");
}

// ------------------------------------------------------------------ 7. Finding 1: Per-footprint pinMap isolation, syncing & validation
{
  const def = makeResistorDef("r-pinmap");
  def.pinMap = {"1": ["2"], "2": ["1"]};
  // Adding an alternate footprint without its own pinMap must preserve primary def.pinMap onto primary fp only.
  S.addFootprint(def, makeFp("R_UNMAPPED", 1.2, 1.0, 1.0));
  assert.deepEqual(def.footprints[0].pinMap, {"1": ["2"], "2": ["1"]}, "primary def.pinMap copied onto primary footprint");
  assert.equal(def.footprints[1].pinMap, undefined, "alternate footprint does not inherit primary def.pinMap");

  // Primary resolves via primary pinMap; alternate does NOT leak primary def.pinMap!
  assert.deepEqual(A.padsForPin(def, "1"), ["2"]);
  assert.deepEqual(A.padsForPin(def, "1", {footprintName: "R_0603"}), ["2"]);
  assert.deepEqual(A.padsForPin(def, "1", {footprintName: "R_UNMAPPED"}), ["1"], "primary def.pinMap must not leak onto alternate footprint");
  assert.equal(A.pinForPad(def, "2", {footprintName: "R_UNMAPPED"}), "2", "pinForPad must not leak primary def.pinMap onto alternate footprint");

  // Explicit partial fp.pinMap must NOT fall back to def.pinMap for unmapped keys.
  S.addFootprint(def, makeFp("R_PARTIAL", 1.4, 1.0, 1.0, {pinMap: {"1": ["1"]}}));
  assert.deepEqual(A.padsForPin(def, "1", {footprintName: "R_PARTIAL"}), ["1"]);
  assert.deepEqual(A.padsForPin(def, "2", {footprintName: "R_PARTIAL"}), ["2"], "unmapped key in explicit fp.pinMap must not fall back to def.pinMap");

  // setActiveFootprint syncs def.pinMap to active footprint (and clears it when active has none).
  S.setActiveFootprint(def, "R_UNMAPPED");
  assert.equal(def.pinMap, undefined, "switching to unmapped footprint clears def.pinMap");
  S.setActiveFootprint(def, "R_PARTIAL");
  assert.deepEqual(def.pinMap, {"1": ["1"]}, "switching to mapped footprint syncs def.pinMap");

  // addFootprint({activate: true}) syncs def.pinMap.
  S.addFootprint(def, makeFp("R_ACT", 1.5, 1.0, 1.0, {pinMap: {"1": ["1", "2"]}}), {activate: true});
  assert.deepEqual(def.pinMap, {"1": ["1", "2"]});

  // removeFootprint syncs def.pinMap to promoted active footprint (or deletes when empty).
  S.removeFootprint(def, "R_ACT");
  assert.equal(def.footprint.name, "R_0603");
  assert.deepEqual(def.pinMap, {"1": ["2"], "2": ["1"]});

  // validateDef checks alternate footprints' pin maps too.
  const badAltDef = makeResistorDef("r-val-alt");
  S.addFootprint(badAltDef, {
    name: "R_MISSING_PAD",
    shapes: [],
    pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, drill: 0, shape: "rect", angle: 0}]
  });
  const val = L.validateDef(badAltDef);
  assert.ok(val.warnings.some(w => /R_MISSING_PAD/.test(w)), "validateDef flags missing pads on alternate footprints");

  console.log("PASS 7: Per-footprint pinMap isolation, syncing, and validateDef alternate checks");
}

// ------------------------------------------------------------------ 8. Finding 2: Copper pours & signatures honor item.footprintName
{
  const def = makeResistorDef("r-pour");
  // Default R_0603 has pads at x = -0.8 (VCC) and +0.8 (GND).
  // Alternate R_WIDE has pads at x = -4.0 (VCC) and +4.0 (GND).
  S.addFootprint(def, makeFp("R_WIDE", 4.0, 1.2, 1.2));
  const proj = A.project("Pour", [def]);
  const pcb = proj.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  const part = {id: "p-r1", kind: "part", def: def.id, ref: "R1", value: "10k", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "VCC", "2": "GND"}};
  const poly = {id: "poly-gnd", kind: "polygon", layer: "Top", net: "GND", priority: 0, clearance: 0.3,
    outline: [[1, 1], [19, 1], [19, 19], [1, 19]]};
  pcb.items.push(part, poly);
  const defs = new Map(proj.library.map(d => [d.id, d]));

  const sigDefault = WafflePCBPours.signature(pcb, defs, proj);
  const pourDefault = WafflePolygonPour.pour(pcb, defs, poly);
  const connDefault = WafflePolygonPour.connections(pcb, defs, poly);
  assert.equal(connDefault.length, 1);
  assert.ok(Math.abs(connDefault[0].at[0] - 10.8) < 1e-3, "default pour connects to R_0603 GND pad at x=10.8");

  // Switch instance to alternate R_WIDE.
  part.footprintName = "R_WIDE";
  const sigWide = WafflePCBPours.signature(pcb, defs, proj);
  assert.notEqual(sigWide, sigDefault, "pour signature changes when item.footprintName switches");

  const pourWide = WafflePolygonPour.pour(pcb, defs, poly);
  const connWide = WafflePolygonPour.connections(pcb, defs, poly);
  assert.equal(connWide.length, 1);
  assert.ok(Math.abs(connWide[0].at[0] - 14.0) < 1e-3, "alternate pour connects to R_WIDE GND pad at x=14.0");
  assert.notEqual(pourWide[0].data, pourDefault[0].data, "poured copper geometry reflects switched alternate footprint");

  // Verify pour clears the alternate VCC pad center (6, 10) and fills the old default VCC pad center (9.2, 10).
  const toPts = f => { const a = []; for (let k = 0; k < f.length; k += 2) a.push([f[k], f[k + 1]]); return a; };
  const hasCopperAt = (regions, pt) => regions.some(r => {
    const rings = WafflePolygonPour.rings(r).map(toPts);
    if (!rings.length || !WaffleGeometry.inRing(pt, rings[0])) return false;
    return !rings.slice(1).some(h => WaffleGeometry.inRing(pt, h));
  });
  assert.equal(hasCopperAt(pourWide, [6.0, 10.0]), false, "pour clears alternate VCC pad at (6, 10)");
  assert.equal(hasCopperAt(pourWide, [9.2, 10.0]), true, "pour fills over inactive default VCC pad position (9.2, 10)");

  console.log("PASS 8: Copper pours, connections, and pour signatures honor item.footprintName");
}

// ------------------------------------------------------------------ 9. Finding 3: Interactive PCB router honors item.footprintName
{
  const def = makeResistorDef("r-route");
  S.addFootprint(def, makeFp("R_WIDE", 4.0, 1.2, 1.2));
  const proj = A.project("Route", [def]);
  const pcb = proj.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  const part = {id: "p-r1", kind: "part", def: def.id, ref: "R1", value: "10k", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "VCC", "2": "GND"}, footprintName: "R_WIDE"};
  pcb.items.push(part);
  const defs = new Map(proj.library.map(d => [d.id, d]));

  // Check track segments for an unrelated net ("SIG") against the router world:
  // Passing through (9.2, 10) [default R_0603 pad 1] must be clear, while (6.0, 10) [R_WIDE pad 1] must collide!
  const W = WaffleRouter.world(pcb, defs);
  const rules = {clearance: () => 0.2, edgeClearance: () => 0.3};
  const clearAtOld = WaffleRouter.check(W, rules, {net: "SIG", layer: "Top", width: 0.25, points: [[9.2, 8], [9.2, 12]]});
  const hitAtAlt = WaffleRouter.check(W, rules, {net: "SIG", layer: "Top", width: 0.25, points: [[6.0, 8], [6.0, 12]]});
  assert.equal(clearAtOld.ok, true, "router sees no obstacle at inactive default pad (9.2, 10)");
  assert.equal(hitAtAlt.ok, false, "router blocks track crossing switched alternate pad at (6.0, 10)");

  console.log("PASS 9: Interactive PCB router honors item.footprintName");
}

// ------------------------------------------------------------------ 10. Finding 4: PCB text & part referenceAnchor honor item.footprintName
{
  const def = makeResistorDef("r-text");
  S.addFootprint(def, makeFp("R_TALL", 1.0, 1.0, 6.0, {
    shapes: [
      {kind: "path", style: "silk", closed: true, points: [[-1, -3], [1, -3], [1, 3], [-1, 3]]},
      {kind: "text", layer: "Silk", text: "ALT_MARK", x: 0, y: 0, size: 1.0, angle: 0}
    ]
  }));
  const proj = A.project("Text", [def]);
  const pcb = proj.documents.find(d => d.kind === "pcb");
  const part = {id: "p-r1", kind: "part", def: def.id, ref: "R1", value: "10k", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {}};
  pcb.items.push(part);
  const defs = new Map(proj.library.map(d => [d.id, d]));

  const defaultAnchorY = Array.from(WafflePCBAppearance.partText(pcb, part, def))[0].text.y;
  part.footprintName = "R_TALL";
  const tallAnchorY = Array.from(WafflePCBAppearance.partText(pcb, part, def))[0].text.y;
  assert.ok(tallAnchorY < defaultAnchorY - 1.5, "referenceAnchor moves above taller alternate footprint");

  const emitted = [];
  WafflePCBText.collect({doc: pcb, defs, item: part, project: proj, emit: (_m, _r, _l, _g, meta) => emitted.push(meta.text.content)});
  assert.ok(emitted.includes("ALT_MARK"), "WafflePCBText.collect emits text shapes from switched alternate footprint");

  console.log("PASS 10: WafflePCBText.collect & referenceAnchor honor item.footprintName");
}

// ------------------------------------------------------------------ 11. Finding 5: DFM, DFA, DRC height, Panelize, Cross-checks & Clipboard
{
  const def = makeResistorDef("r-checks");
  S.addFootprint(def, makeFp("R_ALT_BIG", 3.0, 2.0, 4.0, {
    height: 4.5,
    courtyard: [-5, -3, 5, 3],
    pads: [
      {number: "1", x: -3.0, y: 0, w: 1.6, h: 1.6, drill: 0.1, shape: "circle", angle: 0},
      {number: "2", x: 3.0, y: 0, w: 1.6, h: 1.6, drill: 0.1, shape: "circle", angle: 0},
      {number: "3", x: 0, y: 0, w: 1.0, h: 1.0, drill: 0, shape: "rect", angle: 0}
    ],
    model3d: {file: "alt.step", sha256: "deadbeef1234", offset: [0, 0, 0], rotation: [0, 0, 0]}
  }));
  const proj = A.project("Checks", [def]);
  proj.blobs = {deadbeef1234: {mime: "model/step", bytes: "STEP_DATA"}};
  const [sch, pcb] = proj.documents;
  pcb.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  const r1Sch = {id: "s-r1", kind: "part", def: def.id, ref: "R1", value: "10k", link: "l1", x: 10, y: 10, angle: 0, pinNets: {}};
  const r2Sch = {id: "s-r2", kind: "part", def: def.id, ref: "R2", value: "10k", link: "l2", x: 20, y: 10, angle: 0, pinNets: {}, footprintName: "R_ALT_BIG"};
  sch.items.push(r1Sch, r2Sch);
  const r1Pcb = {id: "b-r1", kind: "part", def: def.id, ref: "R1", value: "10k", link: "l1", x: 10, y: 15, angle: 0, layer: "Top", pinNets: {}};
  const r2Pcb = {id: "b-r2", kind: "part", def: def.id, ref: "R2", value: "10k", link: "l2", x: 25, y: 15, angle: 0, layer: "Top", pinNets: {}, footprintName: "R_ALT_BIG"};
  pcb.items.push(r1Pcb, r2Pcb);
  const defs = new Map(proj.library.map(d => [d.id, d]));

  // DFM: only r2Pcb (R_ALT_BIG, drill 0.1mm < 0.25mm minHole) triggers minHole, proving per-footprintName cache key.
  const dfm = WaffleDFM.run(pcb, defs, {minHole: 0.25}, {checks: ["minHole"], project: proj});
  assert.ok(dfm.issues.length >= 1 && dfm.issues.every(f => f.id === r2Pcb.id), "DFM isolates alternate footprint holes via per-footprintName cache key");

  // DFA: r1Pcb is smd/small, r2Pcb is tht/big courtyard.
  const rec1 = WaffleDFA.record(r1Pcb, defs, {measure: "courtyard"});
  const rec2 = WaffleDFA.record(r2Pcb, defs, {measure: "courtyard"});
  assert.equal(rec1.tht, false);
  assert.equal(rec2.tht, true, "DFA sees alternate footprint THT pads");
  assert.ok((rec2.box[2] - rec2.box[0]) > (rec1.box[2] - rec1.box[0]) + 4, "DFA measures alternate footprint courtyard");

  // DRC componentHeight rule reads alternate footprint height (4.5mm > max 2.0mm) only on r2Pcb.
  const hRules = WaffleRules.migrate(WaffleRules.defaults());
  hRules.list.push({id: "h-max", type: "componentHeight", name: "Height", enabled: true, priority: 1, scope: clone(hRules.list[0].scope), min: 0, max: 2.0});
  const drc = WaffleRules.drc(pcb, defs, hRules, {project: proj, types: ["componentHeight"]});
  const hViol = drc.violations.filter(v => v.type === "componentHeight");
  assert.equal(hViol.length, 1);
  assert.equal(hViol[0].id, r2Pcb.id);
  assert.equal(hViol[0].actual, 4.5, "DRC componentHeight reads alternate footprint height");

  // Cross-checks: cross.footprintPins flags extra pad 3 on R2 (R_ALT_BIG) even after seeing R1 (R_0603).
  const cross = WaffleChecksCross.run(proj);
  const pinWarn = cross.list.filter(v => v.check === "cross.footprintPins");
  assert.equal(pinWarn.length, 1, "cross.footprintPins keys seen by footprintName");
  assert.match(pinWarn[0].text, /R2.*R_ALT_BIG.*pad 3/);

  // Panelize: mirrored panel board mirrors all entries in source.footprints & features uses resolveFootprint.
  const panelDoc = WafflePanel.create(proj, {board: pcb.id, cols: 1, rows: 1, cells: {"0,0": {mirror: true}}});
  const flat = WafflePanel.flatten(proj, panelDoc, defs);
  const mirR2 = flat.doc.items.find(i => i.kind === "part" && i.ref === "R2");
  const mirDef = flat.defs.get(mirR2.def);
  assert.ok(mirDef && mirDef.id !== def.id && mirDef.footprints && mirDef.footprints.length === 2, "panelize mirror preserves mirrored def.footprints array");
  const mirAlt = A.resolveFootprint(mirDef, mirR2);
  assert.equal(mirAlt.name, "R_ALT_BIG");
  assert.equal(mirAlt.pads[0].x, 3.0, "mirrored alternate pad 1 X flipped from -3.0 to +3.0");
  const feats = WafflePanel.features(pcb, defs);
  const fR1 = feats.parts.find(p => p.ref === "R1"), fR2 = feats.parts.find(p => p.ref === "R2");
  assert.ok(fR1 && fR2 && (fR2.box[2] - fR2.box[0]) > (fR1.box[2] - fR1.box[0]) + 4, "panel features measures alternate footprint extent");

  // Clipboard capture includes 3D blobs from alternate footprints.
  const clip = WaffleEditSelection.capture(pcb, defs, new Set([r1Pcb.id]), false, proj.blobs, proj);
  assert.ok(clip.blobs && clip.blobs.deadbeef1234, "clipboard capture includes alternate footprint 3D blobs");

  console.log("PASS 11: DFM, DFA, DRC height, cross-checks, panelize mirroring, and clipboard 3D blobs");
}

// ------------------------------------------------------------------ 12. Findings 6 & 7: Reverse ECO compatible multi-fp def & dangling footprintName cleanup
{
  // Finding 6: Schematic uses defA (R_0603), board uses compatible multi-footprint defB with active R_0603 + alt R_1206,
  // and board part R1 has footprintName = "R_1206". Reverse ECO must preserve footprintName = "R_1206" on schematic R1.
  const defA = makeResistorDef("r-sch-a");
  const defB = makeResistorDef("r-brd-b");
  S.addFootprint(defB, makeFp("R_1206", 1.5, 1.2, 1.8));
  const proj = A.project("RevCompat", [defA, defB]);
  const [sch, pcb] = proj.documents;
  sch.items.push({id: "s-r1", kind: "part", def: defA.id, ref: "R1", value: "10k", link: "l1", x: 10, y: 10, angle: 0, pinNets: {}});
  pcb.items.push({id: "b-r1", kind: "part", def: defB.id, ref: "R1", value: "10k", link: "l1", x: 10, y: 10, angle: 0, pinNets: {}, footprintName: "R_1206"});

  const rev = E.plan(proj, {board: pcb.id, direction: "sch"});
  const fpCh = rev.changes.find(c => c.action === "footprint" && c.component === "R1");
  assert.ok(fpCh, "reverse ECO plans footprint change");
  assert.equal(fpCh.def, defB.id, "switches to compatible board def");
  assert.equal(fpCh.footprintName, "R_1206", "preserves alternate footprintName on compatible multi-footprint board def");
  assert.equal(E.execute(proj, rev).failed, 0);
  assert.equal(sch.items[0].def, defB.id);
  assert.equal(sch.items[0].footprintName, "R_1206");

  // Finding 7: Removing alternate footprint + updateParts clears dangling item.footprintName;
  // BOM & component-match prefer resolveFootprint(def, item)?.name over a stale item.footprintName.
  const staleProj = A.project("Dangling", [clone(defB)]);
  const [sDoc, pDoc] = staleProj.documents;
  sDoc.items.push({id: "s1", kind: "part", def: defB.id, ref: "R1", value: "10k", link: "l1", x: 0, y: 0, angle: 0, pinNets: {}, footprintName: "R_1206"});
  pDoc.items.push({id: "b1", kind: "part", def: defB.id, ref: "R1", value: "10k", link: "l1", x: 0, y: 0, angle: 0, pinNets: {}, footprintName: "R_1206"});

  const oldDef = clone(staleProj.library[0]);
  S.removeFootprint(staleProj.library[0], "R_1206");
  // Even before updateParts runs, BOM & component-match must not leak the removed footprintName!
  const bomBefore = WaffleBOM.collect(staleProj, {source: "schematic"});
  assert.equal(bomBefore.parts[0].footprint, "R_0603", "BOM prefers resolved footprint over dangling item.footprintName");
  const descBefore = WaffleComponentMatch.describe(sDoc.items[0], staleProj.library[0], "schematic");
  assert.equal(descBefore.footprint, "R_0603", "component-match prefers resolved footprint over dangling item.footprintName");

  // updateParts strips dangling footprintName from both schematic and board parts.
  L.updateParts(staleProj, staleProj.library[0], {oldDef});
  assert.equal(sDoc.items[0].footprintName, undefined, "updateParts deletes dangling footprintName on schematic part");
  assert.equal(pDoc.items[0].footprintName, undefined, "updateParts deletes dangling footprintName on PCB part");

  console.log("PASS 12: Reverse ECO compatible multi-fp def & dangling footprintName cleanup / BOM priority");
}

// ------------------------------------------------------------------ 13. Round-2 Findings A4 & A6: bodyModels hoisting/Format-2 & createFootprint metadata preservation
{
  const {nativeRoundTrip} = require("../support/native-cad.cjs");
  const stepA = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n#1=PRODUCT('A','A','',());\nENDSEC;\nEND-ISO-10303-21;\n";
  const stepB = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n#1=PRODUCT('B','B','',());\nENDSEC;\nEND-ISO-10303-21;\n";
  const def = makeResistorDef("r-bm-hoist");
  def.footprint.bodyModels = [{id: "bm-a", file: "bodyA.step", stepText: stepA}];
  S.addFootprint(def, makeFp("R_0805", 1.1, 1.0, 1.2, {
    bodyModels: [{id: "bm-b", file: "bodyB.step", stepText: stepB}],
    model3d: {file: "bodyB-ref.step", stepText: stepB}
  }));
  const proj = A.project("BodyModelsProj", [def]);
  const libDef = proj.library[0];
  const hashBefore = S.contentHash(libDef);
  const res = S.hoistAll(proj);
  assert.equal(res.models, 4, "hoists primary footprint.bodyModels, footprints[0].bodyModels, footprints[1].bodyModels, and footprints[1].model3d");
  assert.equal(res.blobs, 2, "deduplicates identical STEP text across bodyModels and model3d into 2 blobs");
  assert.equal(S.contentHash(libDef), hashBefore, "normalised/contentHash is invariant across bodyModels hoisting");
  assert.equal(libDef.footprint.bodyModels[0].stepText, undefined, "primary footprint.bodyModels hoisted");
  assert.equal(libDef.footprints[1].bodyModels[0].stepText, undefined, "alternate footprint bodyModels hoisted");
  assert.equal(S.usedBlobs(proj).size, 2, "usedBlobs tracks bodyModels blobs on primary and alternate footprints");
  assert.equal(S.pruneBlobs(proj), 0, "pruneBlobs retains bodyModels blobs");
  const inflated = S.inflate(proj, libDef);
  assert.equal(inflated.footprint.bodyModels[0].stepText, stepA, "inflate restores primary footprint.bodyModels stepText");
  assert.equal(inflated.footprints[1].bodyModels[0].stepText, stepB, "inflate restores alternate footprint bodyModels stepText");

  // Format 2 model externalizes & restores footprints[].bodyModels
  const prep = WaffleFormat2Model.fromEditor(proj);
  const libFile = prep.files.find(f => f.file.header.kind === "library")?.file;
  const settings = [...libFile.records()].find(r => r.kind === "librarySettings");
  assert.ok(settings && !JSON.stringify(settings.value).includes("ISO-10303-21"), "Format 2 externalizes footprints[].bodyModels STEP text out of librarySettings");
  const reopened = nativeRoundTrip(proj);
  const rDef = reopened.library.find(d => d.id === "r-bm-hoist");
  assert.equal(rDef.footprint.bodyModels[0].stepText, stepA, "Format 2 round-trip restores primary footprint.bodyModels");
  assert.equal(rDef.footprints[1].bodyModels[0].stepText, stepB, "Format 2 round-trip restores alternate footprints[].bodyModels");

  // A6: non-MCP createFootprint(replace_def_id) preserves footprints, activeFootprint, pinMap, spiceModel, ibisModel, models, releaseNote, state, verified
  const rich = makeResistorDef("r-rich-keep");
  S.addFootprint(rich, makeFp("R_1206", 1.5, 1.2, 1.8));
  rich.pinMap = {"1": ["1"], "2": ["2"]};
  rich.spiceModel = {name: "R_MODEL", kind: "model", pinMap: {"1": "P", "2": "N"}};
  rich.ibisModel = {component: "IC1", model: "DRV", pinMap: {"1": "1"}};
  rich.models = [{type: "SIM", name: "R_MODEL"}];
  rich.state = "released";
  rich.verified = {by: "engineer", at: "2026-01-01"};
  rich.releaseNote = "Rev 1 sign-off";
  const pKeep = A.project("KeepMeta", [rich]);
  const replaced = L.createFootprint(pKeep, {replace_def_id: rich.id, footprint: makeFp("R_0603_NEW", 0.9, 0.9, 0.9)}).def;
  assert.equal(replaced.footprints.length, 2, "createFootprint syncs active footprint without dropping alternates");
  assert.ok(replaced.footprints.some(f => f.name === "R_0603_NEW") && replaced.footprints.some(f => f.name === "R_1206"));
  assert.equal(replaced.activeFootprint, "R_0603_NEW");
  assert.deepEqual(replaced.pinMap, {"1": ["1"], "2": ["2"]});
  assert.equal(replaced.spiceModel.name, "R_MODEL");
  assert.equal(replaced.ibisModel.component, "IC1");
  assert.equal(replaced.models.length, 1);
  assert.equal(replaced.releaseNote, "Rev 1 sign-off");
  assert.equal(replaced.state, "released");
  assert.equal(replaced.verified.by, "engineer");
  rich.spiceModel.name = "MUTATED";
  assert.equal(replaced.spiceModel.name, "R_MODEL", "preserved metadata is deep-cloned");

  console.log("PASS 13: bodyModels hoisting/Format-2 externalization & createFootprint metadata preservation");
}
