"use strict";
// Cross-subgroup integration smoke test for Roadmap Section 6 (#239 / #331):
// Exercises live seams across Subgroups A (authoring), B (hierarchy), C (ERC/ECO), and D (SPICE/BOM/variants).
const assert = require("assert");
const path = require("path");
const root = path.resolve(__dirname, "../..");

function load(rel) { require(path.join(root, rel)); }
load("app/kernel/model/model.js");
load("app/kernel/records/design-query-record.js");
load("app/packages/query/design-query-parser.js");
load("app/packages/query/design-query-context.js");
load("app/packages/query/design-query-index.js");
load("app/packages/drc/rules.js");
load("app/kernel/records/project-rules.js");
load("app/kernel/model/signals.js");
load("app/packages/schematic-authoring/sch-harness.js");
load("app/packages/schematic-authoring/sch-objects.js");
load("app/packages/schematic-authoring/sch-place.js");
load("app/packages/schematic-authoring/sch-appearance.js");
load("app/kernel/model/hierarchy.js");
load("app/packages/schematic-authoring/multichannel.js");
load("app/packages/library/component-match.js");
load("app/packages/erc/erc.js");
load("app/packages/eco-netlist/eco.js");
load("app/packages/editor-tools/variants.js");
load("app/packages/bom/part-choices.js");
load("app/packages/bom/bom.js");
load("app/packages/pcb-editing/pcb-edit.js");
load("app/packages/pcb-editing/pcb-list.js");

const A = globalThis.Waffle;
const SO = globalThis.WaffleSchObjects;
const SA = globalThis.WaffleSchAppearance;
const H = globalThis.WaffleHierarchy;
const S = globalThis.WaffleSignals;
const E = globalThis.WaffleERC;
const ECO = globalThis.WaffleECO;
const V = globalThis.WaffleVariants;
const BOM = globalThis.WaffleBOM;
const PE = globalThis.WafflePCBEdit;
const PL = globalThis.WafflePCBList;

function makeProject(name, library, documents) {
  const p = A.project(name, library);
  p.documents = documents;
  return p;
}

function makeResDef(id = "def-r") {
  return {
    id, name: "RES", kind: "part", prefix: "R", value: "10k",
    footprintName: "0603",
    symbol: {
      pins: [
        {number: "1", name: "1", x: -5.08, y: 0, length: 2.54, angle: 180, electrical: 4},
        {number: "2", name: "2", x: 5.08, y: 0, length: 2.54, angle: 0, electrical: 4}
      ],
      shapes: [{kind: "path", points: [[-2.54, -1.27], [2.54, -1.27], [2.54, 1.27], [-2.54, 1.27]], closed: true}]
    },
    footprint: {
      name: "0603",
      pads: [
        {number: "1", x: -0.8, y: 0, w: 0.8, h: 0.9, layer: "Top"},
        {number: "2", x: 0.8, y: 0, w: 0.8, h: 0.9, layer: "Top"}
      ],
      shapes: []
    }
  };
}

function makeGateWithHiddenPowerDef(id = "def-ic") {
  return {
    id, name: "BUF_HP", kind: "part", prefix: "U", value: "74LVC1G",
    footprintName: "SOT23-5",
    symbol: {
      pins: [
        {number: "1", name: "IN", x: -5.08, y: 0, length: 2.54, angle: 180, electrical: 0},
        {number: "2", name: "OUT", x: 5.08, y: 0, length: 2.54, angle: 0, electrical: 2},
        {number: "3", name: "VCC", x: 0, y: -5.08, length: 2.54, angle: 270, electrical: 7, hidden: true}
      ],
      shapes: [{kind: "path", points: [[-2.54, -2.54], [2.54, -2.54], [2.54, 2.54], [-2.54, 2.54]], closed: true}]
    },
    footprint: {
      name: "SOT23-5",
      pads: [
        {number: "1", x: -1, y: 0, w: 0.6, h: 0.6, layer: "Top"},
        {number: "2", x: 1, y: 0, w: 0.6, h: 0.6, layer: "Top"},
        {number: "3", x: 0, y: 1, w: 0.6, h: 0.6, layer: "Top"}
      ],
      shapes: []
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Blanket (A) + placed PCB rule directive (C) -> ECO pcbRule + netClass
// ---------------------------------------------------------------------------
{
  const def = makeResDef();
  const sch = A.sheet("schematic", "Top");
  const pcb = A.sheet("pcb", "Board");
  pcb.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];

  // Two resistors feeding wires CLK and DATA inside a blanket [0..40, 0..30].
  sch.items.push(
    {id: "r1", kind: "part", def: def.id, ref: "R1", value: "10k", x: 10.16, y: 10.16, link: "L1"},
    {id: "r2", kind: "part", def: def.id, ref: "R2", value: "10k", x: 10.16, y: 20.32, link: "L2"},
    {id: "w1", kind: "wire", points: [[15.24, 10.16], [30.48, 10.16]]},
    {id: "w2", kind: "wire", points: [[15.24, 20.32], [30.48, 20.32]]},
    {id: "n1", kind: "netlabel", x: 20.32, y: 10.16, text: "CLK"},
    {id: "n2", kind: "netlabel", x: 20.32, y: 20.32, text: "DATA"},
    SO.make("blanket", [0, 0], {w: 40.64, h: 30.48, text: "HS_ZONE"}),
    SO.make("directive", [40.64, 15.24], {
      directiveKind: "parameterSet",
      netClass: "HighSpeed",
      rules: [{type: "width", name: "HS_Width", min: 0.2, preferred: 0.3, max: 0.5}]
    })
  );
  // Also include a wire passing straight through the blanket (both endpoints outside) to verify SO.blanketNets seam.
  sch.items.push(
    {id: "w3", kind: "wire", points: [[-10.16, 25.4], [50.8, 25.4]]},
    {id: "n3", kind: "netlabel", x: -10.16, y: 25.4, text: "STROBE"}
  );
  const project = makeProject("Seam1", [def], [sch, pcb]);
  A.validate(project);

  const defs = new Map([[def.id, def]]);
  const blanket = sch.items.find(i => i.kind === "blanket");
  const covered = SO.blanketNets(sch, defs, blanket);
  assert.ok(covered.nets.has("CLK") && covered.nets.has("DATA") && covered.nets.has("STROBE"), "blanketNets should cover CLK, DATA, and through-crossing STROBE");

  const dirs = S.directives(project, defs).records;
  assert.ok(dirs.some(d => d.net === "CLK" && d.netTags.includes("HighSpeed")), "directive on blanket perimeter resolves onto CLK");
  assert.ok(dirs.some(d => d.net === "DATA" && d.netTags.includes("HighSpeed")), "directive on blanket perimeter resolves onto DATA");
  assert.ok(dirs.some(d => d.net === "STROBE" && d.netTags.includes("HighSpeed")), "directive on blanket perimeter resolves onto through-crossing STROBE via SO.blanketNets");

  const plan = ECO.plan(project, "all", pcb.id);
  const classChanges = plan.changes.filter(c => c.action === "netClass");
  const ruleChanges = plan.changes.filter(c => c.action === "pcbRule");
  assert.ok(classChanges.length >= 1, "ECO should emit netClass change from directive on blanket");
  assert.ok(ruleChanges.length >= 1, "ECO should emit pcbRule change from directive on blanket");

  const exec = ECO.execute(project, plan);
  assert.equal(exec.failed, 0, "ECO execute should succeed cleanly");
  assert.ok(project.rules?.list?.some(r => r.type === "width" && r.origin?.kind === "directive"), "project.rules should receive directive width rule");

  // Re-plan must be idempotent (no duplicate netClass or pcbRule changes).
  const plan2 = ECO.plan(project, "all", pcb.id);
  assert.equal(plan2.changes.filter(c => c.action === "pcbRule" || c.action === "netClass").length, 0, "directive ECO must be idempotent");
}

// ---------------------------------------------------------------------------
// 2. Compile mask (A) -> skipped by connectivity, hierarchy, ERC, ECO, BOM
// ---------------------------------------------------------------------------
{
  const def = makeResDef();
  const sch = A.sheet("schematic", "Top");
  const pcb = A.sheet("pcb", "Board");
  pcb.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];

  sch.items.push(
    {id: "r1", kind: "part", def: def.id, ref: "R1", value: "10k", x: 10.16, y: 10.16, link: "L1"},
    {id: "w1a", kind: "wire", points: [[5.08, 10.16], [0, 10.16]]},
    {id: "w1b", kind: "wire", points: [[15.24, 10.16], [20.32, 10.16]]},
    {id: "nl1", kind: "netlabel", x: 0, y: 10.16, text: "SIG_A"},
    {id: "nl2", kind: "netlabel", x: 20.32, y: 10.16, text: "SIG_B"},
    // Masked part R2 with intentionally floating pins inside compile mask [50..90, 0..30].
    {id: "r2", kind: "part", def: def.id, ref: "R2", value: "10k", x: 71.12, y: 15.24, link: "L2"},
    {id: "wm", kind: "wire", points: [[76.2, 15.24], [81.28, 15.24]]},
    {id: "nlm", kind: "netlabel", x: 81.28, y: 15.24, text: "MASKED_NET"},
    SO.make("compilemask", [50.8, 0], {w: 40.64, h: 30.48, text: "DNF_BLOCK"})
  );
  const project = makeProject("Seam2", [def], [sch, pcb]);
  A.validate(project);
  const defs = new Map([[def.id, def]]);

  const masked = SO.maskedIds(sch, defs);
  assert.ok(masked.has("r2") && !masked.has("r1"), "maskedIds must contain R2 and not R1");

  const conn = A.connectivity(sch, defs);
  assert.ok(!conn.byPin.has("r2/1") && !conn.byPin.has("r2/2"), "Waffle.connectivity skips masked R2");

  const comp = H.compile(project, defs);
  assert.ok(!comp.nets.some(n => n.name === "MASKED_NET"), "WaffleHierarchy.compile skips masked nets");

  const erc = E.run(project, {defs});
  assert.ok(!erc.messages.some(m => m.objectId === "r2" || (m.text || "").includes("R2")), "ERC skips masked R2");

  const plan = ECO.plan(project, "all", pcb.id);
  const addedRefs = plan.changes.filter(c => c.action === "addComponent").map(c => c.component);
  assert.ok(addedRefs.includes("R1") && !addedRefs.includes("R2"), "ECO skips masked R2");

  const bom = BOM.collect(project);
  const bomRefs = bom.parts.map(p => p.ref);
  assert.ok(bomRefs.includes("R1") && !bomRefs.includes("R2"), "BOM skips masked R2");
}

// ---------------------------------------------------------------------------
// 3. Per-violation No-ERC checks (A) -> selective ERC suppression (C)
// ---------------------------------------------------------------------------
{
  const ic = makeGateWithHiddenPowerDef();
  const sch = A.sheet("schematic", "Top");
  sch.grid = 2.54;
  // Place U1 slightly off-grid (x=10.5) so pin 1 (IN) at [5.42, 10.16] triggers BOTH offGrid and floatingInputs.
  sch.items.push(
    {id: "u1", kind: "part", def: ic.id, ref: "U1", value: "74LVC1G", x: 10.5, y: 10.16},
    {id: "wout", kind: "wire", points: [[15.58, 10.16], [20.32, 10.16]]},
    {id: "nout", kind: "netlabel", x: 20.32, y: 10.16, text: "Y"}
  );
  const project = makeProject("Seam3", [ic], [sch]);
  const defs = new Map([[ic.id, ic]]);
  const pin1 = A.pins(sch.items[0], ic, "schematic").find(p => p.number === "1");
  const pin2 = A.pins(sch.items[0], ic, "schematic").find(p => p.number === "2");

  // Suppress offGrid only on pin 1 and pin 2.
  const noErc1 = SO.make("noerc", pin1.at, {checks: ["offGrid"]});
  const noErc2 = SO.make("noerc", pin2.at, {checks: ["offGrid"]});
  sch.items.push(noErc1, noErc2);

  const r1 = E.run(project, {defs});
  assert.ok(!r1.messages.some(m => m.check === "offGrid" && m.objectId === "u1"), "Specific No-ERC suppresses offGrid on U1");
  assert.ok(r1.messages.some(m => m.check === "floatingInputs" && m.objectId === "u1"), "floatingInputs stays active when only offGrid is suppressed");

  noErc1.checks = ["offGrid", "floatingInputs"];
  const r2 = E.run(project, {defs});
  assert.ok(!r2.messages.some(m => m.check === "floatingInputs" && m.objectId === "u1"), "Adding floatingInputs to checks suppresses it too");
}

// ---------------------------------------------------------------------------
// 4. Snap grid doc.grid (A) -> honored by offGrid ERC (C) even with electricalGrid capture radius
// ---------------------------------------------------------------------------
{
  const def = makeResDef();
  const sch = A.sheet("schematic", "Top");
  sch.grid = 2.54;
  sch.electricalGrid = 1.016; // magnetic capture radius (40 mil), NOT placement grid
  // Pin 1 at [-3.81, 0], Pin 2 at [6.35, 0] — multiples of 1.27 mm, NOT 2.54 mm.
  sch.items.push(
    {id: "r1", kind: "part", def: def.id, ref: "R1", value: "10k", x: 1.27, y: 0}
  );
  const project = makeProject("Seam4", [def], [sch]);
  const defs = new Map([[def.id, def]]);

  const rCoarse = E.run(project, {defs});
  assert.ok(rCoarse.messages.some(m => m.check === "offGrid"), "offGrid fires at 1.27mm when doc.grid is 2.54mm");

  sch.grid = 1.27;
  const rFine = E.run(project, {defs});
  assert.ok(!rFine.messages.some(m => m.check === "offGrid"), "offGrid clears when doc.grid = 1.27mm even while doc.electricalGrid = 1.016mm");
}

// ---------------------------------------------------------------------------
// 5. Hidden power pin implicitPowerNet (B) -> ERC & ECO without false multipleNames
// ---------------------------------------------------------------------------
{
  const ic = makeGateWithHiddenPowerDef();
  const sch = A.sheet("schematic", "Top");
  const pcb = A.sheet("pcb", "Board");
  pcb.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
  sch.items.push(
    {id: "u1", kind: "part", def: ic.id, ref: "U1", value: "74LVC1G", x: 10.16, y: 10.16, link: "LU1"},
    {id: "p_vcc", kind: "power", x: 30.48, y: 10.16, text: "VCC", style: "bar", direction: 1},
    {id: "w_vcc", kind: "wire", points: [[30.48, 10.16], [35.56, 10.16]]}
  );
  const project = makeProject("Seam5", [ic], [sch, pcb]);
  const defs = new Map([[ic.id, ic]]);

  // Unwired hidden power pin -> connects implicitly to VCC in connectivity, ERC, and ECO.
  const conn1 = A.connectivity(sch, defs);
  assert.equal(conn1.byPin.get("u1/3"), "VCC", "Unwired hidden power pin joins VCC implicitly");
  const eco1 = ECO.plan(project, "all", pcb.id);
  const exec1 = ECO.execute(project, eco1);
  assert.equal(exec1.failed, 0, "ECO execute for hidden power pin succeeds");
  const pcbU1 = pcb.items.find(i => i.kind === "part" && i.ref === "U1");
  assert.equal(pcbU1?.pinNets?.["3"], "VCC", "ECO propagates implicit hidden power pin net VCC to PCB pad 3");

  // Explicitly wire pin 3 (at [10.16, 5.08]) to VDD_3V3 -> takes VDD_3V3 with NO multipleNames violation.
  sch.items.push(
    {id: "w_ovr", kind: "wire", points: [[10.16, 5.08], [10.16, 0]]},
    {id: "nl_ovr", kind: "netlabel", x: 10.16, y: 0, text: "VDD_3V3"}
  );
  const conn2 = A.connectivity(sch, defs);
  assert.equal(conn2.byPin.get("u1/3"), "VDD_3V3", "Explicitly wired hidden power pin takes explicit net VDD_3V3");
  const erc2 = E.run(project, {defs});
  assert.ok(!erc2.messages.some(m => m.check === "multipleNames"), "Explicitly wired hidden power pin must not cause false multipleNames");
}

// ---------------------------------------------------------------------------
// 6. Variant active name (D) + =VariantName special string (A) + 5-kind inspector/list parity
// ---------------------------------------------------------------------------
{
  const def = makeResDef();
  const sch = A.sheet("schematic", "Top");
  const lbl = {id: "t1", kind: "label", x: 5.08, y: 5.08, text: "Build: =VariantName"};
  sch.items.push(
    lbl,
    SO.make("compilemask", [0, 0], {w: 10, h: 10, text: "CM"}),
    SO.make("blanket", [20, 0], {w: 10, h: 10, text: "BL"}),
    SO.make("directive", [35, 0], {directiveKind: "netClass", netClass: "PWR"}),
    SO.make("harnessconnector", [50, 0], {harnessType: "SPI", entries: []}),
    SO.make("signalharness", [60, 0], {points: [[60, 0], [70, 0]]})
  );
  const project = makeProject("Seam6", [def], [sch]);
  const v = V.create(project, {name: "LowCost"});
  V.setActive(project, v.id);
  SA.setProject(project);
  SA.convertSpecialStrings(true);

  assert.equal(SA.resolveSpecialStrings("Build: =VariantName", project, sch), "Build: LowCost", "resolveSpecialStrings resolves =VariantName");
  assert.equal(SA.displayText("=VariantName", sch, project), "LowCost", "displayText resolves =VariantName");
  assert.equal(lbl.text, "Build: =VariantName", "stored raw special string stays unmutated");

  // Multi-object inspector & SCH List cover all 5 new Section 6 item kinds.
  for (const kind of ["compilemask", "blanket", "directive", "harnessconnector", "signalharness"]) {
    const it = sch.items.find(x => x.kind === kind);
    const {fields} = PE.sharedFields(sch, [it.id]);
    assert.ok(fields.length >= 2, "WafflePCBEdit.sharedFields covers " + kind);
  }
  const rows = PL.rows(sch, new Map([[def.id, def]]));
  for (const kind of ["compilemask", "blanket", "directive", "harnessconnector", "signalharness"]) {
    assert.ok(rows.some(r => r.item.kind === kind), "WafflePCBList.rows includes " + kind);
  }

  // Rect compilemask, rect blanket, and directive are all mirrorable via WaffleSchPlace.mirrorItems.
  const SP = globalThis.WaffleSchPlace;
  const cm = sch.items.find(x => x.kind === "compilemask");
  const bl = sch.items.find(x => x.kind === "blanket");
  const dir = sch.items.find(x => x.kind === "directive");
  assert.equal(SP.mirrorItems(sch, new Map(), [cm.id, bl.id, dir.id], "x", [20, 0]), 3, "mirrorItems mirrors rect compilemask, rect blanket, and directive");
  assert.equal(cm.x, 30, "rect compilemask mirrored about x=20 moves [0..10] -> [30..40]");
  assert.equal(bl.x, 10, "rect blanket mirrored about x=20 moves [20..30] -> [10..20]");
  assert.equal(dir.x, 5, "directive mirrored about x=20 moves 35 -> 5");
}

console.log("PASS section6-integration: all 6 cross-subgroup seams verified");
