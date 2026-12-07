"use strict";

// Comprehensive tests for Issue #239 Section 6 Subgroup B (items 7–11):
//  7. Two-way sheet entry and port synchronisation (WaffleSheetSync).
//  8. Multi-part placement gate advance & properties; hidden power pins implicit connect.
//  9. Positional PCB re-annotation, back-annotation & board-level channel designator overrides.
// 10. Strict hierarchical scope for power ports, compiled channel views, zone cross-references.
// 11. Altium-style schematic signal harnesses (model, connectivity, hierarchy, multichannel,
//     ERC, Format 2 round-trip, Altium Records 215–218 import).
const assert = require("node:assert/strict");
const path = require("node:path");

const load = rel => require(path.join(__dirname, "../../app", rel));
load("kernel/model/model.js");
load("packages/library/parts.js");
load("packages/schematic-authoring/sch-objects.js");
load("packages/schematic-authoring/sch-harness.js");
load("packages/schematic-authoring/sch-appearance.js");
load("packages/schematic-authoring/sch-place.js");
load("packages/schematic-authoring/multichannel.js");
load("kernel/model/hierarchy.js");
load("packages/schematic-authoring/sheet-connections.js");
load("packages/schematic-authoring/sheet-sync.js");
load("packages/schematic-authoring/channel-tabs.js");
load("packages/erc/erc.js");
load("packages/eco-netlist/eco.js");
load("packages/annotate/annotate.js");
load("packages/annotate/pcb-annotate.js");
load("packages/translator-worker/import-link.js");
load("shared/parsers/altium-records.js");
load("packages/import-export-altium/sch-import.js");
load("packages/drc/rules.js");
load("kernel/records/project-rules.js");
const {nativeRoundTrip} = require("../support/native-cad.cjs");

const A = globalThis.Waffle;
const SO = globalThis.WaffleSchObjects;
const SH = globalThis.WaffleSchHarness;
const SA = globalThis.WaffleSchAppearance;
const SP = globalThis.WaffleSchPlace;
const MC = globalThis.WaffleMultichannel;
const H = globalThis.WaffleHierarchy;
const SC = globalThis.WaffleSheetConnections;
const SS = globalThis.WaffleSheetSync;
const CT = globalThis.WaffleChannelTabs;
const E = globalThis.WaffleERC;
const ECO = globalThis.WaffleECO;
const PA = globalThis.WafflePCBAnnotate;
const IL = globalThis.WaffleImportLink;
const SCH = globalThis.WaffleSCH;

const defsFor = p => new Map(p.library.map(d => [d.id, d]));
const setNetScope = (p, scope) => {
  p.rules = {format: "atrium-rules", version: 3, units: "mm", list: [{id: "ns", type: "ercNetScope", enabled: true, netScope: scope, scope: {languageVersion: 1, source: "object"}}]};
};
const pinNet = (comp, inst, part, pin) => comp.byInstance.get(inst.id)?.byPin.get(part.id + "/" + pin);

function dualGateDef(id = "dual-opamp", extraPins = []) {
  return {
    id,
    name: "Dual Op-Amp",
    prefix: "U",
    value: "LM358",
    description: "Dual op-amp with hidden power pins",
    category: "IC",
    symbol: {
      parts: 2,
      displayModes: ["Normal", "De Morgan"],
      shapes: [
        {kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true, style: "body", part: 1, displayMode: 0},
        {kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true, style: "body", part: 2, displayMode: 0},
        {kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true, style: "body", part: 1, displayMode: 1}
      ],
      pins: [
        {number: "1", name: "OUTA", x: 7.62, y: 0, part: 1, electrical: 2},
        {number: "2", name: "INA-", x: -7.62, y: 2.54, part: 1, electrical: 0},
        {number: "3", name: "INA+", x: -7.62, y: -2.54, part: 1, electrical: 0},
        {number: "7", name: "OUTB", x: 7.62, y: 0, part: 2, electrical: 2},
        {number: "6", name: "INB-", x: -7.62, y: 2.54, part: 2, electrical: 0},
        {number: "5", name: "INB+", x: -7.62, y: -2.54, part: 2, electrical: 0},
        ...extraPins
      ]
    },
    footprint: {
      name: "SOIC-8",
      courtyard: [-3.5, -2.5, 3.5, 2.5],
      shapes: [],
      pads: [
        {number: "1", x: -2.5, y: -1.9, w: 1.5, h: 0.6, drill: 0, shape: "rect", angle: 0},
        {number: "2", x: -2.5, y: -0.635, w: 1.5, h: 0.6, drill: 0, shape: "rect", angle: 0},
        {number: "3", x: -2.5, y: 0.635, w: 1.5, h: 0.6, drill: 0, shape: "rect", angle: 0},
        {number: "4", x: -2.5, y: 1.9, w: 1.5, h: 0.6, drill: 0, shape: "rect", angle: 0},
        {number: "5", x: 2.5, y: 1.9, w: 1.5, h: 0.6, drill: 0, shape: "rect", angle: 0},
        {number: "6", x: 2.5, y: 0.635, w: 1.5, h: 0.6, drill: 0, shape: "rect", angle: 0},
        {number: "7", x: 2.5, y: -0.635, w: 1.5, h: 0.6, drill: 0, shape: "rect", angle: 0},
        {number: "8", x: 2.5, y: -1.9, w: 1.5, h: 0.6, drill: 0, shape: "rect", angle: 0}
      ]
    }
  };
}

function resDef() {
  return A.clone(WaffleParts.catalogue.find(d => d.prefix === "R"));
}

// =========================================================================
// ITEM 7: Two-way sheet entry and port synchronisation
// =========================================================================
{
  const p = A.project("SheetSync");
  const top = A.sheet("schematic", "Top");
  const child = A.sheet("schematic", "Child");
  p.documents = [top, child];

  const sym = SO.make("sheetsymbol", [20, 20], {
    name: "CH_SUB",
    sheet: child.id,
    entries: [
      {id: "e_in", name: "IN", side: "left", offset: 2.54, io: "input"},
      {id: "e_io", name: "SIG", side: "right", offset: 2.54, io: "input"},
      {id: "e_extra", name: "EXTRA_ENTRY", side: "left", offset: 5.08, io: "output"},
      {id: "e_har", name: "BUS_H", side: "right", offset: 5.08, io: "bidirectional", harnessType: "SPI"}
    ]
  });
  const ep = SO.entryPoint(sym, sym.entries[0]);
  const wireToIn = {id: A.id(), kind: "wire", points: [[0, ep[1]], ep.slice()]};
  top.items.push(sym, wireToIn);

  child.items.push(
    SO.make("port", [10, 10], {text: "IN", io: "input"}),
    SO.make("port", [10, 20], {text: "SIG", io: "output"}),
    SO.make("port", [10, 30], {text: "MISSING_ON_SYM", io: "output"}),
    SO.make("port", [10, 40], {text: "BUS_H", io: "bidirectional", harnessType: "I2C"})
  );

  const pairs = SS.pairs(p);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].symbol.id, sym.id);
  assert.equal(pairs[0].child.id, child.id);

  const diff1 = SS.diff(p, {symbol: sym, doc: top, includeMatched: true});
  const byName = Object.fromEntries(diff1.rows.map(r => [r.name, r]));
  assert.equal(byName.IN.kind, "matched");
  assert.equal(byName.SIG.kind, "io-mismatch");
  assert.equal(byName.EXTRA_ENTRY.kind, "missing-port");
  assert.equal(byName.MISSING_ON_SYM.kind, "missing-entry");
  assert.equal(byName.BUS_H.kind, "harness-mismatch");

  // Default direction: add missing entry on symbol, add missing port on child, sync I/O & harness to entry
  byName.MISSING_ON_SYM.action = "add-entry";
  byName.EXTRA_ENTRY.action = "add-port";
  byName.SIG.action = "entry-from-port";
  byName.BUS_H.action = "entry-from-port";
  const touched = [];
  const res = SS.apply(p, diff1.rows, {defs: defsFor(p), touched});
  assert.equal(res.addedEntries, 1);
  assert.equal(res.addedPorts, 1);
  assert.equal(res.updatedEntries, 2);
  assert.ok(touched.length >= 2, "records touched hints for both parent and child sheets");

  // Re-diff: everything matches!
  const after = SS.diff(p, {symbol: sym, doc: top, includeMatched: true});
  assert.ok(after.rows.every(r => r.kind === "matched"), "all entries and ports synchronised: " + JSON.stringify(after.rows.map(r => [r.name, r.kind])));
  assert.equal(sym.entries.find(e => e.name === "SIG").io, "output");
  assert.equal(sym.entries.find(e => e.name === "BUS_H").harnessType, "I2C");
  assert.ok(child.items.some(i => i.kind === "port" && i.text === "EXTRA_ENTRY"));
  // Wire attached to IN stayed connected after symbol reflow!
  const epAfter = SO.entryPoint(sym, sym.entries.find(e => e.name === "IN"));
  assert.ok(A.same(wireToIn.points.at(-1), epAfter), "attached wire followed entry after sync");

  // Reverse direction: remove extra port / entry
  child.items.push(SO.make("port", [10, 80], {text: "DROP_ME", io: "input"}));
  sym.entries.push({id: "e_drop", name: "DROP_ENTRY", side: "left", offset: 15.24, io: "input"});
  const diff2 = SS.diff(p, {symbol: sym, doc: top});
  diff2.rows.find(r => r.name === "DROP_ME").action = "remove-port";
  diff2.rows.find(r => r.name === "DROP_ENTRY").action = "remove-entry";
  const res2 = SS.apply(p, diff2.rows, {defs: defsFor(p)});
  assert.equal(res2.removedPorts, 1);
  assert.equal(res2.removedEntries, 1);
  assert.equal(SS.diff(p, {symbol: sym, doc: top}).rows.length, 0);
  // Simultaneous harnessType + io mismatch resolves in a single sync pass
  sym.entries.push({id: "e_both", name: "BOTH", side: "left", offset: 20.32, io: "input", harnessType: "SPI"});
  child.items.push(SO.make("port", [10, 90], {text: "BOTH", io: "output", harnessType: "I2C"}));
  const diffBoth = SS.diff(p, {symbol: sym, doc: top});
  assert.equal(diffBoth.rows.length, 1);
  assert.equal(diffBoth.rows[0].kind, "harness-mismatch");
  assert.equal(diffBoth.rows[0].action, "entry-from-port");
  SS.apply(p, diffBoth.rows, {defs: defsFor(p)});
  assert.equal(SS.diff(p, {symbol: sym, doc: top}).rows.length, 0, "single sync pass resolves both harnessType and io");
  assert.equal(sym.entries.find(e => e.name === "BOTH").io, "output");
  assert.equal(sym.entries.find(e => e.name === "BOTH").harnessType, "I2C");
  A.validate(p);
  console.log("PASS Item 7: two-way sheet entry & port sync");
}

// =========================================================================
// ITEM 8: Multi-part placement, gate/mode controls & hidden power pins
// =========================================================================
{
  const def = dualGateDef("u-pwr", [
    {number: "8", name: "VCC", x: 0, y: -5.08, part: 0, electrical: 7, hidden: true},
    {number: "4", name: "GND", x: 0, y: 5.08, part: 0, electrical: 7, hidden: true},
    {number: "9", name: "VBIAS", x: 0, y: 2.54, part: 0, electrical: 0, hidden: true, connectTo: "VREF"},
    {number: "10", name: "NC_HID", x: 0, y: -2.54, part: 0, electrical: 0, hidden: true}
  ]);

  // 8a. implicitPowerNet rules
  assert.equal(A.implicitPowerNet(def.symbol.pins.find(p => p.number === "8")), "VCC");
  assert.equal(A.implicitPowerNet(def.symbol.pins.find(p => p.number === "4")), "GND");
  assert.equal(A.implicitPowerNet(def.symbol.pins.find(p => p.number === "9")), "VREF", "connectTo overrides/enables hidden pin net");
  assert.equal(A.implicitPowerNet(def.symbol.pins.find(p => p.number === "10")), "", "non-power hidden pin without connectTo stays unconnected");
  assert.equal(A.implicitPowerNet({number: "1", name: "VCC", electrical: 7, hidden: false}), "", "visible power pin is not implicitly joined");

  // 8b. Multi-part placement advances gates, respects template unit/displayMode, canShareDesignator
  const p = A.project("MultiPart", [def, resDef()]);
  const sch = A.sheet("schematic", "Main");
  const pcb = A.sheet("pcb", "Board");
  p.documents = [sch, pcb];
  const defs = defsFor(p);

  const u1a = A.instantiate(p, def, [20, 20]);
  u1a.unit = 1;
  u1a.displayMode = 1;
  sch.items.push(u1a);
  const u1b = A.instantiate(p, def, [50, 20]);
  u1b.unit = 2;
  // Before sharing, u1b got U2 — check canShareDesignator allows setting u1b.ref = "U1"
  assert.equal(u1a.ref, "U1");
  const shareOk = A.canShareDesignator(sch, u1b, "U1", defs);
  assert.equal(shareOk.ok, true, "distinct gate of same def can share U1");
  assert.equal(A.canShareDesignator(sch, u1b, "u1", defs).ok, true, "canShareDesignator is case-insensitive");
  assert.equal(shareOk.link, u1a.link, "canShareDesignator returns shared package link");
  u1b.ref = "U1";
  u1b.link = shareOk.link;
  sch.items.push(u1b);

  const u2a = A.instantiate(p, def, [80, 20]);
  u2a.unit = 1;
  assert.equal(A.canShareDesignator(sch, u2a, "U1", defs).ok, false, "duplicate gate 1 cannot share U1");
  assert.equal(A.canShareDesignator(sch, u2a, "u1", defs).ok, false, "duplicate gate 1 rejected case-insensitively");

  // Placement template & multi-gate advance via WaffleSchPlace
  SP.beginPart(def);
  const g1 = SP.ghostPart(def, p, sch);
  assert.equal(g1.ref, "U2", "U1 has both gates placed, so next package is U2");
  assert.equal(g1.unit, 1, "starts at gate 1");
  SP.setTemplate({unit: 2, displayMode: 1});
  const g2 = SP.ghostPart(def, p, sch);
  assert.equal(g2.unit, 2, "template unit override reflected on ghost");
  assert.equal(g2.displayMode, 1, "template displayMode override reflected on ghost");
  // Place gate 1 and verify next placement advances to gate 2 of same package
  SP.beginPart(def);
  const placedA = SP.decorate(A.instantiate(p, def, [100, 20]), def, p, sch);
  sch.items.push(placedA);
  const placedB = SP.decorate(A.instantiate(p, def, [130, 20]), def, p, sch);
  assert.equal(placedA.ref, "U2"); assert.equal(placedA.unit, 1);
  assert.equal(placedB.ref, "U2"); assert.equal(placedB.unit, 2);
  assert.equal(placedB.link, placedA.link, "multi-part placement advances gate & shares package link");
  sch.items.pop(); // keep sch clean for ECO below

  // 8c. Hidden power pins connect implicitly across local connectivity, hierarchy, ERC & ECO!
  const pwrVcc = SO.make("power", [0, 0], {text: "VCC"});
  const pwrGnd = SO.make("power", [0, 10], {text: "GND"});
  const r1 = A.instantiate(p, p.library[1], [0, 20]);
  const rPins = A.pins(r1, p.library[1], "schematic");
  sch.items.push(
    pwrVcc, pwrGnd, r1,
    {id: A.id(), kind: "wire", points: [[0, 0], rPins[0].at]},
    {id: A.id(), kind: "wire", points: [[0, 10], rPins[1].at]},
    {id: A.id(), kind: "netlabel", x: 100, y: 0, text: "VREF"}
  );
  // Local connectivity
  const conn = A.connectivity(sch, defs);
  assert.equal(conn.byPin.get(u1a.id + "/8"), "VCC");
  assert.equal(conn.byPin.get(u1a.id + "/4"), "GND");
  assert.equal(conn.byPin.get(u1a.id + "/9"), "VREF");
  assert.equal(conn.byPin.get(u1a.id + "/10"), undefined);

  // Explicit wire on a hidden pin overrides implicit net name
  const pin8At = A.pins(u1a, def, "schematic").find(x => x.number === "8").at;
  const overrideWire = {id: A.id(), kind: "wire", net: "VCC_LOCAL", points: [pin8At, [pin8At[0], pin8At[1] - 5]]};
  sch.items.push(overrideWire);
  const connOv = A.connectivity(sch, defs);
  assert.equal(connOv.byPin.get(u1a.id + "/8"), "VCC_LOCAL", "explicit wire overrides implicit hidden power net");
  sch.items.pop();

  // Hidden power pin directly touching a sheet entry does NOT take implicit power net across model/hierarchy/ERC (H1 parity)
  {
    const pEnt = A.project("HiddenPowerEntry", [def]);
    const sEnt = A.sheet("schematic", "Main");
    const sSub = A.sheet("schematic", "Sub");
    pEnt.documents = [sEnt, sSub];
    const uEnt = A.instantiate(pEnt, def, [20, 20]);
    const p8 = A.pins(uEnt, def, "schematic").find(x => x.number === "8").at;
    const symEnt = SO.make("sheetsymbol", [p8[0], p8[1] - 2.54], {
      w: 15.24, h: 10.16, name: "Sub", sheet: sSub.id,
      entries: [{id: "se-pwr", name: "PWR_IN", side: "left", offset: 2.54, io: "input"}],
    });
    sSub.items.push(SO.make("port", [0, 0], {text: "PWR_IN", io: "input"}));
    sEnt.items.push(uEnt, symEnt);
    const dEnt = defsFor(pEnt);
    assert.notEqual(A.connectivity(sEnt, dEnt).byPin.get(uEnt.id + "/8"), "VCC", "model.connectivity excludes hidden power pin touching sheet entry");
    assert.notEqual(E.graph(sEnt, dEnt).byPin.get(uEnt.id + "/8"), "VCC", "ERC graph excludes hidden power pin touching sheet entry");
    const hcEnt = H.compile(pEnt, {defs: dEnt});
    const topEnt = hcEnt.instances.find(x => x.doc.id === sEnt.id);
    assert.notEqual(pinNet(hcEnt, topEnt, uEnt, "8"), "VCC", "hierarchy excludes hidden power pin touching sheet entry");
  }

  // Hierarchy compile + ECO transfer to PCB
  const comp = H.compile(p, {defs});
  const inst = comp.instances[0];
  assert.equal(pinNet(comp, inst, u1a, "8"), "VCC");
  assert.equal(pinNet(comp, inst, u1a, "4"), "GND");
  assert.equal(pinNet(comp, inst, u1a, "9"), "VREF");

  const ecoPlan = ECO.plan(p, {board: pcb.id, direction: "pcb"});
  const ecoRes = ECO.execute(p, ecoPlan);
  assert.equal(ecoRes.failed, 0, JSON.stringify(ecoRes.rows));
  const pcbU1 = pcb.items.find(i => i.kind === "part" && i.ref === "U1");
  assert.ok(pcbU1, "ECO created U1 on PCB");
  assert.equal(pcbU1.pinNets["8"], "VCC", "hidden VCC pin reached PCB pad 8");
  assert.equal(pcbU1.pinNets["4"], "GND", "hidden GND pin reached PCB pad 4");

  // ERC graph also sees hidden power pins as connected (not unconnected)
  const ercMsgs = E.run(p).messages;
  assert.ok(!ercMsgs.some(m => m.text.includes("U1-8") || m.text.includes("U1-4")), "hidden power pins are connected in ERC");
  A.validate(p);
  console.log("PASS Item 8: multi-part gate/mode controls & implicit hidden power pins");
}

// =========================================================================
// ITEM 9: Positional PCB re-annotation, back-annotation & channel overrides
// =========================================================================
{
  // 9a. Single-sheet + multi-gate positional PCB re-annotation & back-annotation
  const rD = resDef(), uD = dualGateDef("u-ann");
  const p = A.project("PCBAnnotate", [rD, uD]);
  const sch = A.sheet("schematic", "Sheet1");
  const pcb = A.sheet("pcb", "Board1");
  p.documents = [sch, pcb];

  // Create 3 resistors and 1 dual-gate IC on schematic
  const sr1 = A.instantiate(p, rD, [10, 10]); sr1.ref = "R3";
  const sr2 = A.instantiate(p, rD, [20, 10]); sr2.ref = "R1";
  const sr3 = A.instantiate(p, rD, [30, 10]); sr3.ref = "R2";
  const suA = A.instantiate(p, uD, [40, 10]); suA.ref = "U5"; suA.unit = 1;
  const suB = A.instantiate(p, uD, [50, 10]); suB.ref = "U5"; suB.unit = 2; suB.link = suA.link;
  const note = {id: A.id(), kind: "textframe", x: 0, y: 0, w: 30, h: 10, text: "Check @R3 and @U5", richText: {blocks: [{runs: []}]}};
  sch.items.push(sr1, sr2, sr3, suA, suB, note);

  // Place on PCB out of order: sr1 at (5,5) Top, sr2 at (25,5) Top, sr3 at (15,20) Bottom, su at (10,10) Top
  const pr1 = {id: A.id(), kind: "part", def: rD.id, ref: "R3", value: "10k", x: 5, y: 5, angle: 0, layer: "Top", link: sr1.link, pinNets: {}};
  const pr2 = {id: A.id(), kind: "part", def: rD.id, ref: "R1", value: "10k", x: 25, y: 5, angle: 0, layer: "Top", link: sr2.link, pinNets: {}};
  const pr3 = {id: A.id(), kind: "part", def: rD.id, ref: "R2", value: "10k", x: 15, y: 20, angle: 0, layer: "Bottom", link: sr3.link, pinNets: {}};
  const pu = {id: A.id(), kind: "part", def: uD.id, ref: "U5", value: "LM358", x: 10, y: 10, angle: 0, layer: "Top", link: suA.link, pinNets: {}};
  pcb.items.push(pr1, pr2, pr3, pu);

  const plan1 = PA.planPCB(p, pcb.id, {order: "across-down", sides: "top-then-bottom", bottomStartIndex: 101});
  assert.equal(plan1.changes.length, 4);
  const byId = Object.fromEntries(plan1.changes.map(c => [c.id, c.proposed]));
  assert.equal(byId[pr1.id], "R1", "top-left resistor becomes R1");
  assert.equal(byId[pr2.id], "R2", "top-right resistor becomes R2");
  assert.equal(byId[pr3.id], "R101", "bottom resistor starts at bottomStartIndex 101");
  assert.equal(byId[pu.id], "U1", "IC becomes U1");

  const touched = [];
  const prep = PA.preparePCB(p, plan1, {backAnnotate: true});
  const applied = prep.execute(touched);
  assert.equal(applied.board, 4);
  assert.equal(applied.schematic, 5, "all 3 resistors + both gates of U5 back-annotated");
  assert.ok(touched.length >= 2);
  assert.equal(sr1.ref, "R1");
  assert.equal(sr2.ref, "R2");
  assert.equal(sr3.ref, "R101");
  assert.equal(suA.ref, "U1");
  assert.equal(suB.ref, "U1");
  assert.ok(note.text.includes("@R1") && note.text.includes("@U1"), "note @ref mentions rewritten: " + note.text);

  // Band tolerance & order test: slight Y jitter (0.5mm) within band=2mm groups into same row!
  pr1.x = 30; pr1.y = 5.4;
  pr2.x = 10; pr2.y = 5.0;
  pr3.layer = "Top"; pr3.x = 20; pr3.y = 5.8; pr3.designatorLocked = true; // locked stays R101
  const bandPlan = PA.planPCB(p, pcb.id, {order: "across-down", band: 2});
  const afterMap = Object.fromEntries(bandPlan.changes.map(c => [c.id, c.proposed]));
  assert.equal(afterMap[pr2.id], "R1", "x=10 in same band becomes R1");
  assert.equal(afterMap[pr1.id], "R2", "x=30 in same band becomes R2");
  assert.equal(afterMap[pr3.id], undefined, "locked part R101 untouched");

  // Chained rename mention rewrite (R1->R2, R2->R3) captures pre-mutation oldRefDocs
  {
    const cp = A.project("ChainedMentions", [rD]);
    const cSch = A.sheet("schematic", "S1"), cPcb = A.sheet("pcb", "B1");
    cp.documents = [cSch, cPcb];
    const s1 = A.instantiate(cp, rD, [10, 10]); s1.ref = "R1";
    const s2 = A.instantiate(cp, rD, [20, 10]); s2.ref = "R2";
    const s0 = A.instantiate(cp, rD, [30, 10]); s0.ref = "R3";
    const cNote = {id: A.id(), kind: "textframe", x: 0, y: 0, w: 30, h: 10, text: "Swap @R1 and @R2 and @R3", richText: {blocks: [{runs: []}]}};
    cSch.items.push(s1, s2, s0, cNote);
    // On PCB, order left-to-right is s0 (R3), s1 (R1), s2 (R2) -> becomes R1, R2, R3!
    const b0 = {id: A.id(), kind: "part", def: rD.id, ref: "R3", value: "10k", x: 5, y: 5, angle: 0, layer: "Top", link: s0.link, pinNets: {}};
    const b1 = {id: A.id(), kind: "part", def: rD.id, ref: "R1", value: "10k", x: 15, y: 5, angle: 0, layer: "Top", link: s1.link, pinNets: {}};
    const b2 = {id: A.id(), kind: "part", def: rD.id, ref: "R2", value: "10k", x: 25, y: 5, angle: 0, layer: "Top", link: s2.link, pinNets: {}};
    cPcb.items.push(b0, b1, b2);
    const cPlan = PA.planPCB(cp, cPcb.id, {order: "across-down"});
    PA.applyPCB(cp, cPlan, {backAnnotate: true});
    assert.equal(cNote.text, "Swap @R2 and @R3 and @R1", "chained renames rewrite every mention without post-mutation collision");
  }

  // 9b. Multichannel board-level channel designator overrides + PCB back-annotation + ECO SCH
  const mp = A.project("MultiChannelOverrides", [rD]);
  const mTop = A.sheet("schematic", "Top");
  const mCh = A.sheet("schematic", "Amp");
  const mPcb = A.sheet("pcb", "Board");
  mp.documents = [mTop, mCh, mPcb];
  const sym = SO.make("sheetsymbol", [10, 10], {name: "Repeat(AMP,1,2)", sheet: mCh.id, entries: []});
  mTop.items.push(sym);
  const chR = A.instantiate(mp, rD, [20, 20]); chR.ref = "R1";
  mCh.items.push(chR);

  // Sync schematic -> board via ECO
  const eco1 = ECO.plan(mp, {board: mPcb.id, direction: "pcb"});
  assert.equal(ECO.execute(mp, eco1).failed, 0);
  const bParts = mPcb.items.filter(i => i.kind === "part");
  assert.equal(bParts.length, 2);
  assert.deepEqual(bParts.map(b => b.ref).sort(), ["R1_AMP1", "R1_AMP2"]);

  // Move AMP2 to the left of AMP1 on PCB, then positional re-annotate with back-annotation!
  const pAmp1 = bParts.find(b => b.ref === "R1_AMP1");
  const pAmp2 = bParts.find(b => b.ref === "R1_AMP2");
  pAmp2.x = 5; pAmp2.y = 5;
  pAmp1.x = 30; pAmp1.y = 5;
  const mcPlan = PA.planPCB(mp, mPcb.id, {order: "across-down"});
  const mcRes = PA.applyPCB(mp, mcPlan, {backAnnotate: true});
  assert.equal(mcRes.board, 2);
  assert.equal(mcRes.overrides, 2, "multichannel back-annotation wrote per-channel overrides");
  assert.equal(chR.ref, "R1", "logical schematic designator R1 preserved");
  assert.equal(pAmp2.ref, "R1");
  assert.equal(pAmp1.ref, "R2");

  // Verify compiled instances reflect overrides and ECO pcb->sch & sch->pcb are now clean!
  const mcRows = MC.overrideRows(mp);
  assert.equal(mcRows.length, 2);
  assert.equal(mcRows.filter(r => r.override).length, 2);
  const ecoCheck = ECO.plan(mp, {board: mPcb.id, direction: "pcb"});
  assert.equal(ecoCheck.changes.filter(c => c.selected).length, 0, "after back-annotating channel overrides, ECO to PCB has 0 diffs");

  // Manual board edit -> ECO Update Schematic proposes channelOverride
  pAmp1.ref = "R99";
  const ecoRev = ECO.plan(mp, {board: mPcb.id, direction: "sch"});
  assert.ok(ecoRev.changes.some(c => c.action === "channelOverride" && c.after === "R99"), "ECO reverse proposes channelOverride: " + JSON.stringify(ecoRev.changes));
  assert.equal(ECO.execute(mp, ecoRev).failed, 0);
  const insts = H.instances(mp).instances;
  const amp1Inst = insts.find(x => x.suffix === "_AMP1");
  assert.equal(MC.overrideOf(mp, amp1Inst.id, chR), "R99");
  assert.equal(ECO.plan(mp, {board: mPcb.id, direction: "sch"}).changes.length, 0);

  // Clearing overrides reverts to formula designators
  MC.clearOverrides(mp);
  assert.equal(MC.overrideOf(mp, amp1Inst.id, chR), "");
  assert.equal(MC.overrideRows(mp).filter(r => r.override).length, 0);
  A.validate(mp);
  console.log("PASS Item 9: positional PCB re-annotation, back-annotation & channel overrides");
}

// =========================================================================
// ITEM 10: Strict hierarchical scope, compiled channel views & zone cross-refs
// =========================================================================
{
  // 10a. Strict hierarchical scope isolates power ports per sheet instance
  const rD = resDef();
  const p = A.project("StrictHier", [rD]);
  setNetScope(p, "strict-hierarchical");
  const top = A.sheet("schematic", "Top");
  const child = A.sheet("schematic", "Sub");
  p.documents = [top, child];

  const sym = SO.make("sheetsymbol", [30, 20], {
    name: "Repeat(CH,1,2)",
    sheet: child.id,
    entries: [{id: "e1", name: "VIN", side: "left", offset: 2.54, io: "input"}]
  });
  const topR = A.instantiate(p, rD, [10, 10]);
  const topRPins = A.pins(topR, rD, "schematic");
  const topPwr = SO.make("power", [topRPins[0].at[0], topRPins[0].at[1]], {text: "VCC"});
  top.items.push(sym, topR, topPwr);

  const chR = A.instantiate(p, rD, [40, 20]);
  const chRPins = A.pins(chR, rD, "schematic");
  const chPwr = SO.make("power", [chRPins[0].at[0], chRPins[0].at[1]], {text: "VCC"});
  const chPort = SO.make("port", [chRPins[1].at[0], chRPins[1].at[1]], {text: "VIN", io: "input"});
  const chOff = SO.make("offsheet", [100, 60], {text: "OS1"});
  child.items.push(chR, chPwr, chPort, chOff);

  const defs = defsFor(p);
  const comp = H.compile(p, {defs});
  assert.equal(comp.scope, "strict-hierarchical");
  const topInst = comp.instances.find(i => i.doc.id === top.id);
  const chInsts = comp.instances.filter(i => i.doc.id === child.id);
  assert.equal(chInsts.length, 2);

  const topVccNet = pinNet(comp, topInst, topR, "1");
  const ch1VccNet = pinNet(comp, chInsts[0], chR, "1");
  const ch2VccNet = pinNet(comp, chInsts[1], chR, "1");
  assert.ok(topVccNet && ch1VccNet && ch2VccNet);
  assert.notEqual(topVccNet, ch1VccNet, "strict-hierarchical isolates parent and child power ports");
  assert.notEqual(ch1VccNet, ch2VccNet, "strict-hierarchical isolates power ports across channels");
  assert.equal(ch1VccNet, "VCC_CH1");
  assert.equal(ch2VccNet, "VCC_CH2");

  // Contrast with regular hierarchical scope where power ports are global
  setNetScope(p, "hierarchical");
  const compGlobal = H.compile(p, {defs});
  assert.equal(
    pinNet(compGlobal, topInst, topR, "1"),
    pinNet(compGlobal, chInsts[0], chR, "1"),
    "regular hierarchical scope joins power ports globally"
  );
  setNetScope(p, "strict-hierarchical");

  // Altium HierarchyMode=4 imports as strict-hierarchical
  const impParsed = {manifest: {}};
  const impRec = [];
  IL.manifestScope(impParsed, new TextEncoder().encode("[Design]\nHierarchyMode=4\n"), (...args) => impRec.push(args));
  assert.equal(impParsed.manifest.netScope, "strict-hierarchical");
  assert.equal(impRec[0]?.[0], "kept");

  // ERC runs cleanly with strict-hierarchical
  const erc = E.run(p);
  assert.ok(Array.isArray(erc.messages));

  // 10b. Compiled channel tab view reflects overrides and channel nets
  MC.setOverride(p, chInsts[1].id, chR, "R200");
  const view1 = CT.compiledView(p, child, chInsts[0].id, defs);
  const view2 = CT.compiledView(p, child, chInsts[1].id, defs);
  assert.equal(view1.displayPart(chR).ref, chR.ref + "_CH1");
  assert.equal(view2.displayPart(chR).ref, "R200", "compiled channel view renders board-level override");

  // 10c. Zone coordinates (ISO & ANSI) and port/off-sheet zone cross-references
  const isoDoc = A.sheet("schematic", "ISO");
  isoDoc.sheet = {size: "A4", orientation: "landscape", standard: "ISO", zones: true};
  const zTopLeft = SA.zoneOf(isoDoc, [5, 5]);
  const zBotRight = SA.zoneOf(isoDoc, [270, 185]);
  assert.equal(zTopLeft, "A1");
  assert.match(zBotRight, /^[D-F][4-8]$/);

  const ansiDoc = A.sheet("schematic", "ANSI");
  ansiDoc.sheet = {size: "ANSI A", orientation: "landscape", zones: true};
  const aTopLeft = SA.zoneOf(ansiDoc, [5, 5]);
  const aBotRight = SA.zoneOf(ansiDoc, [250, 190]);
  assert.match(aTopLeft, /^[A-D][1-8]$/);
  assert.equal(aBotRight, "A1", "ANSI numbers zones from bottom-right A1");

  // Connect Top sheet entry VIN to a wire so port on Sub has a cross-reference back to Top[zone]
  const epVin = SO.entryPoint(sym, sym.entries[0]);
  top.items.push({id: A.id(), kind: "wire", points: [[10, epVin[1]], epVin]});
  // Add a second sheet with matching off-sheet connector OS1
  const peer = A.sheet("schematic", "Peer");
  peer.items.push(SO.make("offsheet", [150, 100], {text: "OS1"}));
  p.documents.push(peer);
  setNetScope(p, "flat"); // so off-sheet OS1 pairs between Sub and Peer
  const compX = H.compile(p, {defs});
  const xrefs = SC.zoneCrossReferences(p, compX, child, null);
  const offRef = xrefs.get(chOff.id);
  assert.ok(offRef?.refs?.some(r => r.sheetName === "Peer" && /^[A-Z]\d+$/.test(r.zone)), "off-sheet cross-ref targets Peer[Zone]: " + JSON.stringify(offRef));
  assert.match(offRef.text, /^3-[A-Z]\d+$/);

  // Persist & clear generated cross-references
  setNetScope(p, "strict-hierarchical");
  const upd = CT.updateCrossReferences(p, defs);
  assert.ok(upd.updated >= 1, "updateCrossReferences writes generated cross-refs");
  assert.ok(chPort.schPaint?.crossReferences?.some(c => c.generated && /^\[?1-[A-Z]\d+\]?$/.test(c.text)), "port cross-ref cites Sheet 1 zone: " + JSON.stringify(chPort.schPaint?.crossReferences));
  // Preserve manual cross-ref across clear
  chPort.schPaint.crossReferences.push({text: "MANUAL", at: [0, 0]});
  const cleared = CT.clearCrossReferences(p);
  assert.ok(cleared >= 1);
  assert.deepEqual(chPort.schPaint.crossReferences.map(c => c.text), ["MANUAL"]);
  A.validate(p);
  console.log("PASS Item 10: strict-hierarchical power scope, compiled channel views & zone cross-references");
}

// =========================================================================
// ITEM 11: Altium-style schematic signal harnesses
// =========================================================================
{
  const rD = resDef();

  // 11a. Geometry, validation & single-sheet connector-to-connector harness connectivity
  const p = A.project("HarnessSingle", [rD]);
  const s = A.sheet("schematic", "Single");
  p.documents = [s];

  const hc1 = SH.make("harnessconnector", [20, 20], {harnessType: "SPI", side: "right", entries: ["MOSI", "MISO", "D[0..1]"]});
  const hc2 = SH.make("harnessconnector", [80, 20], {harnessType: "SPI", side: "left", entries: ["MOSI", "MISO", "D[0..1]"]});
  const p1 = SH.pinPoint(hc1), p2 = SH.pinPoint(hc2);
  const shWire = SH.make("signalharness", [0, 0], {points: [p1, [p1[0] + 10, p1[1]], [p1[0] + 10, p2[1]], p2]});

  const r1 = A.instantiate(p, rD, [0, 0]);
  const r2 = A.instantiate(p, rD, [120, 0]);
  const r1p = A.pins(r1, rD, "schematic"), r2p = A.pins(r2, rD, "schematic");
  const e1Mosi = SH.entryPoint(hc1, hc1.entries[0]);
  const e2Mosi = SH.entryPoint(hc2, hc2.entries[0]);
  const e1Miso = SH.entryPoint(hc1, hc1.entries[1]);
  const e2Miso = SH.entryPoint(hc2, hc2.entries[1]);

  s.items.push(
    hc1, hc2, shWire, r1, r2,
    {id: A.id(), kind: "wire", points: [r1p[0].at, e1Mosi]},
    {id: A.id(), kind: "wire", points: [r2p[0].at, e2Mosi]},
    {id: A.id(), kind: "wire", points: [r1p[1].at, e1Miso]},
    {id: A.id(), kind: "wire", points: [r2p[1].at, e2Miso]}
  );
  A.validate(p);

  const defs = defsFor(p);
  const conn = A.connectivity(s, defs);
  assert.equal(conn.byPin.get(r1.id + "/1"), conn.byPin.get(r2.id + "/1"), "MOSI connects across signal harness");
  assert.equal(conn.byPin.get(r1.id + "/2"), conn.byPin.get(r2.id + "/2"), "MISO connects across signal harness");
  assert.notEqual(conn.byPin.get(r1.id + "/1"), conn.byPin.get(r1.id + "/2"), "MOSI and MISO stay distinct");

  // Bus member inside harness expands and stays distinct (never shorts D0 & D1 together!)
  const hnList = SH.harnessNetworks(s);
  assert.equal(hnList.length, 1);
  assert.ok(hnList[0].members.includes("D0") && hnList[0].members.includes("D1"), "bus entry inside harness expands to D0, D1");
  assert.ok(hnList[0].bindings.filter(b => b.member === "D0" || b.member === "D1").every(b => b.bus === true), "bus bindings flagged with bus:true");
  // Wire D0 and D1 separately on a hierarchical harness with bus entry D[0..1]
  {
    const pb = A.project("HarnessBusBits", [rD]);
    setNetScope(pb, "hierarchical");
    const bTop = A.sheet("schematic", "Top"), bSub = A.sheet("schematic", "Sub");
    pb.documents = [bTop, bSub];
    const bSym = SO.make("sheetsymbol", [60, 20], {name: "Sub", sheet: bSub.id, entries: [{id: "be1", name: "BUS", side: "left", offset: 5.08, io: "bidirectional", harnessType: "DATA"}]});
    const bHcTop = SH.make("harnessconnector", [20, 20], {harnessType: "DATA", side: "right", entries: ["D[0..1]"]});
    const bShTop = SH.make("signalharness", [0, 0], {points: [SH.pinPoint(bHcTop), SO.entryPoint(bSym, bSym.entries[0])]});
    const tr = A.instantiate(pb, rD, [0, 0]), trp = A.pins(tr, rD, "schematic");
    bTop.items.push(
      bSym, bHcTop, bShTop, tr,
      {id: A.id(), kind: "wire", points: [trp[0].at, [trp[0].at[0] - 5, trp[0].at[1]]]},
      {id: A.id(), kind: "netlabel", x: trp[0].at[0] - 5, y: trp[0].at[1], text: "D0"},
      {id: A.id(), kind: "wire", points: [trp[1].at, [trp[1].at[0] + 5, trp[1].at[1]]]},
      {id: A.id(), kind: "netlabel", x: trp[1].at[0] + 5, y: trp[1].at[1], text: "D1"}
    );
    const bPort = SO.make("port", [10, 20], {text: "BUS", io: "bidirectional", harnessType: "DATA"});
    const bHcSub = SH.make("harnessconnector", [40, 20], {harnessType: "DATA", side: "left", entries: ["D[0..1]"]});
    const bShSub = SH.make("signalharness", [0, 0], {points: [[bPort.x, bPort.y], SH.pinPoint(bHcSub)]});
    const sr = A.instantiate(pb, rD, [90, 20]), srp = A.pins(sr, rD, "schematic");
    bSub.items.push(
      bPort, bHcSub, bShSub, sr,
      {id: A.id(), kind: "wire", points: [srp[0].at, [srp[0].at[0] - 5, srp[0].at[1]]]},
      {id: A.id(), kind: "netlabel", x: srp[0].at[0] - 5, y: srp[0].at[1], text: "D0"},
      {id: A.id(), kind: "wire", points: [srp[1].at, [srp[1].at[0] + 5, srp[1].at[1]]]},
      {id: A.id(), kind: "netlabel", x: srp[1].at[0] + 5, y: srp[1].at[1], text: "D1"}
    );
    const bDefs = defsFor(pb);
    // Single-sheet connectivity & ERC graph do not short D0 and D1
    const cTop = A.connectivity(bTop, bDefs);
    assert.notEqual(cTop.byPin.get(tr.id + "/1"), cTop.byPin.get(tr.id + "/2"), "local connectivity keeps bus bits D0 and D1 distinct");
    const eTop = E.graph(bTop, bDefs);
    assert.notEqual(eTop.byPin.get(tr.id + "/1"), eTop.byPin.get(tr.id + "/2"), "ERC graph keeps bus bits D0 and D1 distinct");
    // Hierarchical compile connects D0<->D0 and D1<->D1 across sheets while keeping them distinct
    const bc = H.compile(pb, {defs: bDefs});
    const biTop = bc.instances.find(i => i.doc.id === bTop.id), biSub = bc.instances.find(i => i.doc.id === bSub.id);
    const topD0 = pinNet(bc, biTop, tr, "1"), topD1 = pinNet(bc, biTop, tr, "2");
    const subD0 = pinNet(bc, biSub, sr, "1"), subD1 = pinNet(bc, biSub, sr, "2");
    assert.equal(topD0, subD0, "bus bit D0 connects end-to-end across hierarchical harness");
    assert.equal(topD1, subD1, "bus bit D1 connects end-to-end across hierarchical harness");
    assert.notEqual(topD0, topD1, "bus bits D0 and D1 stay distinct across hierarchical harness");
  }
  // Legacy off-sheet netlabel (schPaint.offSheet: true) with harnessType recognized by harnessNetworks
  {
    const osDoc = A.sheet("schematic", "OffHarness");
    osDoc.items.push({id: A.id(), kind: "netlabel", x: 10, y: 10, text: "LINK", harnessType: "SPI", schPaint: {offSheet: true}});
    const osNets = SH.harnessNetworks(osDoc);
    assert.equal(osNets.length, 1);
    assert.equal(osNets[0].ports[0]?.type, "offsheet");
  }

  // 11b. Nested harness (parent harness contains sub-harness entry)
  const pn = A.project("HarnessNested", [rD]);
  const sn = A.sheet("schematic", "Nested");
  pn.documents = [sn];
  const subA = SH.make("harnessconnector", [0, 0], {harnessType: "I2C", side: "right", entries: ["SDA", "SCL"]});
  const topA = SH.make("harnessconnector", [30, 0], {harnessType: "SENSOR", side: "right", entries: [{name: "BUS", side: "left", offset: 2.54, harnessType: "I2C"}, {name: "INT", side: "left", offset: 5.08}]});
  const topB = SH.make("harnessconnector", [90, 0], {harnessType: "SENSOR", side: "left", entries: [{name: "BUS", side: "right", offset: 2.54, harnessType: "I2C"}, {name: "INT", side: "right", offset: 5.08}]});
  const subB = SH.make("harnessconnector", [120, 0], {harnessType: "I2C", side: "left", entries: ["SDA", "SCL"]});
  const shSubA = SH.make("signalharness", [0, 0], {points: [SH.pinPoint(subA), SH.entryPoint(topA, topA.entries[0])]});
  const shMain = SH.make("signalharness", [0, 0], {points: [SH.pinPoint(topA), SH.pinPoint(topB)]});
  const shSubB = SH.make("signalharness", [0, 0], {points: [SH.entryPoint(topB, topB.entries[0]), SH.pinPoint(subB)]});
  const nr1 = A.instantiate(pn, rD, [-20, 0]), nr2 = A.instantiate(pn, rD, [150, 0]);
  const nr1p = A.pins(nr1, rD, "schematic"), nr2p = A.pins(nr2, rD, "schematic");
  sn.items.push(
    subA, topA, topB, subB, shSubA, shMain, shSubB, nr1, nr2,
    {id: A.id(), kind: "wire", points: [nr1p[0].at, SH.entryPoint(subA, subA.entries[0])]},
    {id: A.id(), kind: "wire", points: [nr2p[0].at, SH.entryPoint(subB, subB.entries[0])]}
  );
  const nConn = A.connectivity(sn, defsFor(pn));
  assert.equal(nConn.byPin.get(nr1.id + "/1"), nConn.byPin.get(nr2.id + "/1"), "nested harness propagates SDA end-to-end");

  // 11b-2. Cross-sheet nested harness where sub-harness enters via port/sheet entry (#52 #10)
  {
    const px = A.project("HarnessNestedCrossSheet", [rD]);
    setNetScope(px, "hierarchical");
    const sSrc = A.sheet("schematic", "SubI2C");
    const sMid = A.sheet("schematic", "Top");
    const sDst = A.sheet("schematic", "Dest");
    px.documents = [sMid, sSrc, sDst];

    // SubI2C: R_src pins 1,2 -> I2C harnessconnector -> port I2C_OUT (harnessType: I2C)
    const srcHC = SH.make("harnessconnector", [30, 20], {harnessType: "I2C", side: "right", entries: ["SDA", "SCL"]});
    const srcPort = SO.make("port", [60, 20], {text: "I2C_OUT", io: "bidirectional", harnessType: "I2C"});
    const srcSh = SH.make("signalharness", [0, 0], {points: [SH.pinPoint(srcHC), [srcPort.x, srcPort.y]]});
    const srcR = A.instantiate(px, rD, [0, 20]), srcRP = A.pins(srcR, rD, "schematic");
    sSrc.items.push(
      srcHC, srcPort, srcSh, srcR,
      {id: A.id(), kind: "wire", points: [srcRP[0].at, SH.entryPoint(srcHC, srcHC.entries[0])]},
      {id: A.id(), kind: "wire", points: [srcRP[1].at, SH.entryPoint(srcHC, srcHC.entries[1])]}
    );

    // Top: sheet symbol SubI2C (I2C_OUT) -> signalharness -> SENSOR connector (nested BUS:I2C, INT) -> signalharness -> sheet symbol Dest (SENS)
    const symSrc = SO.make("sheetsymbol", [0, 20], {
      name: "U_I2C", sheet: sSrc.id,
      entries: [{id: "e_i2c", name: "I2C_OUT", side: "right", offset: 5.08, io: "bidirectional", harnessType: "I2C"}]
    });
    const midHC = SH.make("harnessconnector", [40, 20], {
      harnessType: "SENSOR", side: "right",
      entries: [{name: "BUS", side: "left", offset: 2.54, harnessType: "I2C"}, {name: "INT", side: "left", offset: 5.08}]
    });
    const symDst = SO.make("sheetsymbol", [80, 20], {
      name: "U_Dst", sheet: sDst.id,
      entries: [{id: "e_sens", name: "SENS", side: "left", offset: 5.08, io: "bidirectional", harnessType: "SENSOR"}]
    });
    const sh1 = SH.make("signalharness", [0, 0], {points: [SO.entryPoint(symSrc, symSrc.entries[0]), SH.entryPoint(midHC, midHC.entries[0])]});
    const sh2 = SH.make("signalharness", [0, 0], {points: [SH.pinPoint(midHC), SO.entryPoint(symDst, symDst.entries[0])]});
    sMid.items.push(symSrc, midHC, symDst, sh1, sh2);

    // Dest: port SENS (harnessType: SENSOR) -> SENSOR connector -> I2C connector -> R_dst pins 1,2
    const dstPort = SO.make("port", [0, 20], {text: "SENS", io: "bidirectional", harnessType: "SENSOR"});
    const dstSens = SH.make("harnessconnector", [30, 20], {
      harnessType: "SENSOR", side: "left",
      entries: [{name: "BUS", side: "right", offset: 2.54, harnessType: "I2C"}, {name: "INT", side: "right", offset: 5.08}]
    });
    const dstI2c = SH.make("harnessconnector", [60, 20], {harnessType: "I2C", side: "left", entries: ["SDA", "SCL"]});
    const dstSh1 = SH.make("signalharness", [0, 0], {points: [[dstPort.x, dstPort.y], SH.pinPoint(dstSens)]});
    const dstSh2 = SH.make("signalharness", [0, 0], {points: [SH.entryPoint(dstSens, dstSens.entries[0]), SH.pinPoint(dstI2c)]});
    const dstR = A.instantiate(px, rD, [100, 20]), dstRP = A.pins(dstR, rD, "schematic");
    sDst.items.push(
      dstPort, dstSens, dstI2c, dstSh1, dstSh2, dstR,
      {id: A.id(), kind: "wire", points: [dstRP[0].at, SH.entryPoint(dstI2c, dstI2c.entries[0])]},
      {id: A.id(), kind: "wire", points: [dstRP[1].at, SH.entryPoint(dstI2c, dstI2c.entries[1])]}
    );

    const xComp = H.compile(px, {defs: defsFor(px)});
    const iSrc = xComp.instances.find(i => i.doc.id === sSrc.id);
    const iDst = xComp.instances.find(i => i.doc.id === sDst.id);
    const srcSda = pinNet(xComp, iSrc, srcR, "1"), dstSda = pinNet(xComp, iDst, dstR, "1");
    const srcScl = pinNet(xComp, iSrc, srcR, "2"), dstScl = pinNet(xComp, iDst, dstR, "2");
    assert.ok(srcSda && srcScl, "cross-sheet nested harness resolves SDA and SCL");
    assert.equal(srcSda, dstSda, "cross-sheet nested harness propagates SDA end-to-end");
    assert.equal(srcScl, dstScl, "cross-sheet nested harness propagates SCL end-to-end");
    assert.notEqual(srcSda, srcScl, "cross-sheet nested harness keeps SDA and SCL distinct");
  }

  // 11c-2. Multichannel Repeat(...) harness sheet entry isolates channels instead of shorting (#52 #13)
  {
    const pr = A.project("HarnessRepeatEntry", [rD]);
    setNetScope(pr, "hierarchical");
    const rTop = A.sheet("schematic", "Top"), rCh = A.sheet("schematic", "Driver");
    pr.documents = [rTop, rCh];
    const rSym = SO.make("sheetsymbol", [60, 20], {
      name: "Repeat(DRV,1,2)", sheet: rCh.id,
      entries: [{id: "re1", name: "Repeat(SPI_PORT)", side: "left", offset: 5.08, io: "bidirectional", harnessType: "SPI"}]
    });
    const rTop1 = A.instantiate(pr, rD, [0, 0]), rTop1P = A.pins(rTop1, rD, "schematic");
    const rTop2 = A.instantiate(pr, rD, [0, 20]), rTop2P = A.pins(rTop2, rD, "schematic");
    rTop.items.push(
      rSym, rTop1, rTop2,
      {id: A.id(), kind: "wire", points: [rTop1P[0].at, [rTop1P[0].at[0] - 5, rTop1P[0].at[1]]]},
      {id: A.id(), kind: "netlabel", x: rTop1P[0].at[0] - 5, y: rTop1P[0].at[1], text: "SPI_PORT1.SCK"},
      {id: A.id(), kind: "wire", points: [rTop2P[0].at, [rTop2P[0].at[0] - 5, rTop2P[0].at[1]]]},
      {id: A.id(), kind: "netlabel", x: rTop2P[0].at[0] - 5, y: rTop2P[0].at[1], text: "SPI_PORT2.SCK"}
    );
    const rPort = SO.make("port", [10, 20], {text: "SPI_PORT", io: "bidirectional", harnessType: "SPI"});
    const rHc = SH.make("harnessconnector", [40, 20], {harnessType: "SPI", side: "left", entries: ["SCK", "MOSI"]});
    const rSh = SH.make("signalharness", [0, 0], {points: [[rPort.x, rPort.y], SH.pinPoint(rHc)]});
    const rChPart = A.instantiate(pr, rD, [90, 20]), rChP = A.pins(rChPart, rD, "schematic");
    rCh.items.push(
      rPort, rHc, rSh, rChPart,
      {id: A.id(), kind: "wire", points: [rChP[0].at, SH.entryPoint(rHc, rHc.entries[0])]},
      {id: A.id(), kind: "wire", points: [rChP[1].at, SH.entryPoint(rHc, rHc.entries[1])]}
    );
    const rc = H.compile(pr, {defs: defsFor(pr)});
    const rTopI = rc.instances.find(i => i.doc.id === rTop.id);
    const rDrvs = rc.instances.filter(i => i.doc.id === rCh.id);
    const c1Sck = pinNet(rc, rDrvs[0], rChPart, "1");
    const c2Sck = pinNet(rc, rDrvs[1], rChPart, "1");
    assert.notEqual(c1Sck, c2Sck, "Repeat(SPI_PORT) harness entry does not short channel 1 and channel 2");
    assert.equal(pinNet(rc, rTopI, rTop1, "1"), c1Sck, "SPI_PORT1.SCK connects to channel 1 SCK");
    assert.equal(pinNet(rc, rTopI, rTop2, "1"), c2Sck, "SPI_PORT2.SCK connects to channel 2 SCK");
  }

  // 11f. Negation overbars drawn on harness connector entries via WaffleSchObjects.text (#51 H5)
  {
    const overbars = [];
    const mockCtx = {
      save() {}, restore() {}, translate() {}, rotate() {}, beginPath() {}, rect() {}, fill() {}, stroke() {},
      moveTo() {}, lineTo() {}, closePath() {}, fillText() {},
      measureText: t => ({width: String(t).length * 1.2}),
      fillRect: (...args) => overbars.push(args),
    };
    const hcNeg = SH.make("harnessconnector", [0, 0], {harnessType: "SPI", side: "right", entries: ["C\\S\\", "SCK"]});
    SH.draw(mockCtx, hcNeg, {scale: 10});
    assert.ok(overbars.length >= 2, "negated harness entry C\\S\\ draws overbar via WaffleSchObjects.text");
  }

  // 11c. Multi-sheet & multichannel Repeat(...) signal harness + ERC harnessTypeMismatch
  const ph = A.project("HarnessHier", [rD]);
  setNetScope(ph, "hierarchical");
  const hTop = A.sheet("schematic", "Top");
  const hChild = A.sheet("schematic", "Driver");
  ph.documents = [hTop, hChild];

  const hSym = SO.make("sheetsymbol", [60, 20], {
    name: "Repeat(DRV,1,2)",
    sheet: hChild.id,
    entries: [{id: "he1", name: "SPI_PORT", side: "left", offset: 5.08, io: "bidirectional", harnessType: "SPI"}]
  });
  const topHC = SH.make("harnessconnector", [20, 20], {harnessType: "SPI", side: "right", entries: ["SCK", "MOSI"]});
  const topSh = SH.make("signalharness", [0, 0], {points: [SH.pinPoint(topHC), SO.entryPoint(hSym, hSym.entries[0])]});
  const topRes = A.instantiate(ph, rD, [0, 0]);
  const topResP = A.pins(topRes, rD, "schematic");
  hTop.items.push(
    hSym, topHC, topSh, topRes,
    {id: A.id(), kind: "wire", points: [topResP[0].at, SH.entryPoint(topHC, topHC.entries[0])]},
    {id: A.id(), kind: "wire", points: [topResP[1].at, SH.entryPoint(topHC, topHC.entries[1])]}
  );

  const chPortH = SO.make("port", [10, 20], {text: "SPI_PORT", io: "bidirectional", harnessType: "SPI"});
  const chHC = SH.make("harnessconnector", [40, 20], {harnessType: "SPI", side: "left", entries: ["SCK", "MOSI"]});
  const chSh = SH.make("signalharness", [0, 0], {points: [[chPortH.x, chPortH.y], SH.pinPoint(chHC)]});
  const chRes = A.instantiate(ph, rD, [90, 20]);
  const chResP = A.pins(chRes, rD, "schematic");
  hChild.items.push(
    chPortH, chHC, chSh, chRes,
    {id: A.id(), kind: "wire", points: [chResP[0].at, SH.entryPoint(chHC, chHC.entries[0])]},
    {id: A.id(), kind: "wire", points: [chResP[1].at, SH.entryPoint(chHC, chHC.entries[1])]}
  );

  const hComp = H.compile(ph, {defs: defsFor(ph)});
  const topI = hComp.instances.find(i => i.doc.id === hTop.id);
  const drvIs = hComp.instances.filter(i => i.doc.id === hChild.id);
  assert.equal(drvIs.length, 2);
  const topSck = pinNet(hComp, topI, topRes, "1");
  const d1Sck = pinNet(hComp, drvIs[0], chRes, "1");
  const d2Sck = pinNet(hComp, drvIs[1], chRes, "1");
  assert.ok(topSck && d1Sck && d2Sck);
  assert.equal(topSck, d1Sck, "parent harness SCK joins channel 1 SCK");
  assert.equal(topSck, d2Sck, "parent harness SCK joins channel 2 SCK");
  assert.notEqual(
    pinNet(hComp, drvIs[0], chRes, "1"),
    pinNet(hComp, drvIs[0], chRes, "2"),
    "SCK and MOSI stay distinct across hierarchy"
  );

  // Mismatched harnessType triggers ERC harnessTypeMismatch issue
  chPortH.harnessType = "UART";
  const badComp = H.compile(ph, {defs: defsFor(ph)});
  assert.ok(badComp.issues.some(i => i.kind === "harnessTypeMismatch"), "hierarchy flags harnessTypeMismatch");
  const badErc = E.run(ph);
  assert.ok(badErc.messages.some(m => m.text.includes("Harness") && m.text.includes("SPI") && m.text.includes("UART")), "ERC reports harness type mismatch");
  chPortH.harnessType = "SPI";

  // 11d. Format 2 native round-trip preserves harnessconnector, signalharness, harnessType, pin.connectTo
  const round = nativeRoundTrip(ph);
  A.validate(round);
  const rTop = round.documents.find(d => d.name === "Top");
  const rHc = rTop.items.find(i => i.kind === "harnessconnector");
  const rSh = rTop.items.find(i => i.kind === "signalharness");
  assert.ok(rHc && rSh, "Format 2 round-trip preserves harnessconnector and signalharness");
  assert.equal(rHc.harnessType, "SPI");
  assert.equal(rHc.entries.length, 2);
  assert.ok(A.same(SH.pinPoint(rHc), SH.pinPoint(topHC)), "Format 2 preserves connector pin geometry");

  // 11e. Altium ASCII SchDoc import of Records 215, 216, 217, 218 + Record 2 CONNECTTO
  const L = ["|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=1|MINORVERSION=2|UNIQUEID=HAR1"];
  const rec = f => L.push("|" + Object.entries(f).map(([k, v]) => k + "=" + v).join("|"));
  rec({RECORD: 31, SHEETSTYLE: 4});
  // Component with hidden power pin using CONNECTTO
  const cIdx = L.length - 1;
  rec({RECORD: 1, LIBREFERENCE: "IC1", "LOCATION.X": 100, "LOCATION.Y": 200, CURRENTPARTID: 1, DISPLAYMODE: 0});
  rec({RECORD: 2, OWNERINDEX: cIdx, OWNERPARTID: 1, DESIGNATOR: "1", NAME: "SIG", "LOCATION.X": 110, "LOCATION.Y": 200, PINLENGTH: 10, ELECTRICAL: 4, PINCONGLOMERATE: 0});
  rec({RECORD: 2, OWNERINDEX: cIdx, OWNERPARTID: 1, DESIGNATOR: "2", NAME: "PWR", "LOCATION.X": 100, "LOCATION.Y": 210, PINLENGTH: 10, ELECTRICAL: 7, PINCONGLOMERATE: 4, CONNECTTO: "VDD_3V3"});
  rec({RECORD: 34, OWNERINDEX: cIdx, NAME: "Designator", TEXT: "U1", "LOCATION.X": 100, "LOCATION.Y": 220});
  // Harness connector 1 (Record 215 + 216 + 217)
  const hcIdx1 = L.length - 1;
  rec({RECORD: 215, "LOCATION.X": 200, "LOCATION.Y": 200, XSIZE: 40, YSIZE: 40, HARNESSCONNECTORSIDE: 1, PRIMARYCONNECTIONPOSITION: 20});
  rec({RECORD: 216, OWNERINDEX: hcIdx1, NAME: "TX", SIDE: 0, DISTANCEFROMTOP: 1});
  rec({RECORD: 217, OWNERINDEX: hcIdx1, TEXT: "UART"});
  // Signal harness polyline (Record 218)
  rec({RECORD: 218, LOCATIONCOUNT: 2, X1: 240, Y1: 180, X2: 300, Y2: 180});
  // Harness port (Record 18 with HARNESSTYPE)
  rec({RECORD: 18, NAME: "UART_OUT", HARNESSTYPE: "UART", "LOCATION.X": 300, "LOCATION.Y": 180, WIDTH: 40, STYLE: 0, IOTYPE: 3});

  const imp = SCH.read("HarnessAltium.SchDoc", null, L.join("\r\n"));
  const impDoc = imp.documents[0];
  const impHC = impDoc.items.find(i => i.kind === "harnessconnector");
  const impSH = impDoc.items.find(i => i.kind === "signalharness");
  const impPort = impDoc.items.find(i => i.text === "UART_OUT");
  assert.ok(impHC, "Record 215 imported as harnessconnector");
  assert.equal(impHC.harnessType, "UART", "Record 217 sets harnessType");
  assert.equal(impHC.entries.length, 1, "Record 216 imported as harness entry");
  assert.equal(impHC.entries[0].name, "TX");
  assert.ok(impSH && impSH.points.length === 2, "Record 218 imported as signalharness");
  assert.equal(impPort?.harnessType, "UART", "Record 18 HARNESSTYPE preserved");
  const impDef = imp.library.find(d => d.name === "IC1");
  const hidPin = impDef.symbol.pins.find(x => x.number === "2");
  assert.equal(hidPin.hidden, true);
  assert.equal(hidPin.connectTo, "VDD_3V3", "Record 2 CONNECTTO preserved on hidden pin");
  assert.equal(A.implicitPowerNet(hidPin), "VDD_3V3");

  const impProj = A.project("ImpTest");
  impProj.documents = [impDoc];
  impProj.library = imp.library;
  A.validate(impProj);
  console.log("PASS Item 11: schematic signal harnesses (local, bus, nested, hierarchical, multichannel, ERC, Format 2, Altium import)");
}

console.log("hierarchy-subgroup-b: ALL CHECKS PASSED");
