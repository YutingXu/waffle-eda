"use strict";
// Issue #239 Section 6 Subgroup B (items 7–11):
//  7. Two-way sheet entry and port synchronisation (WaffleSheetSync).
//  8. Multi-part placement gate advance & properties; hidden power pins implicit connect.
//  9. Positional PCB re-annotation, back-annotation & board-level channel designator overrides.
// 10. Strict hierarchical scope for power ports, compiled channel views, zone cross-references.
// 11. Altium-style schematic signal harnesses (local, bus, nested, hierarchical, multichannel, ERC, Format 2, Altium import).
const assert = require("node:assert/strict");
const {load, defsOf: defsFor, wire, nl, altiumRec} = require("./support/helpers.cjs");
const {nativeRoundTrip} = require("../support/native-cad.cjs");

load([
  "model", "parts", "sch-objects", "sch-harness", "sch-appearance", "edit-selection", "sch-place",
  "multichannel", "hierarchy", "sheet-connections", "sheet-sync", "channel-tabs",
  "erc", "eco", "annotate", "pcb-annotate", "import-link", "altium-records", "sch-import",
  "rules", "project-rules"
]);

const A = Waffle, SO = WaffleSchObjects, SH = WaffleSchHarness, SA = WaffleSchAppearance;
const SP = WaffleSchPlace, MC = WaffleMultichannel, H = WaffleHierarchy, SC = WaffleSheetConnections;
const SS = WaffleSheetSync, CT = WaffleChannelTabs, E = WaffleERC, ECO = WaffleECO;
const PA = WafflePCBAnnotate, IL = WaffleImportLink, SCH = WaffleSCH;

const pcbPart = (def, ref, x, y, extra = {}) => ({id: A.id(), kind: "part", def: def.id, ref, value: def.value || "10k", x, y, angle: 0, layer: "Top", pinNets: {}, ...extra});
const setNetScope = (p, scope) => { p.rules = {format: "atrium-rules", version: 3, units: "mm", list: [{id: "ns", type: "ercNetScope", enabled: true, netScope: scope, scope: {languageVersion: 1, source: "object"}}]}; };
const pinNet = (comp, inst, part, pin) => comp.byInstance.get(inst.id)?.byPin.get(part.id + "/" + pin);
const resDef = () => A.clone(WaffleParts.catalogue.find(d => d.prefix === "R"));
const hierProj = (name, sheets, scope, lib = []) => { const p = A.project(name, lib); p.documents = sheets; if (scope) setNetScope(p, scope); return p; };
function dualGateDef(id = "dual-opamp", extraPins = []) {
  const box = (part, displayMode = 0) => ({kind: "path", points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]], closed: true, style: "body", part, displayMode});
  const ys = [-1.9, -0.635, 0.635, 1.9];
  const gatePins = (part, nums, suf) => [[nums[0], "OUT" + suf, 7.62, 0, 2], [nums[1], "IN" + suf + "-", -7.62, 2.54, 0], [nums[2], "IN" + suf + "+", -7.62, -2.54, 0]]
    .map(([number, name, x, y, electrical]) => ({number, name, x, y, part, electrical}));
  return {
    id, name: "Dual Op-Amp", prefix: "U", value: "LM358", description: "Dual op-amp", category: "IC",
    symbol: {parts: 2, displayModes: ["Normal", "De Morgan"], shapes: [box(1, 0), box(2, 0), box(1, 1)], pins: [...gatePins(1, ["1", "2", "3"], "A"), ...gatePins(2, ["7", "6", "5"], "B"), ...extraPins]},
    footprint: {name: "SOIC-8", courtyard: [-3.5, -2.5, 3.5, 2.5], shapes: [],
      pads: [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({number: String(n), x: n <= 4 ? -2.5 : 2.5, y: n <= 4 ? ys[n - 1] : ys[8 - n], w: 1.5, h: 0.6, drill: 0, shape: "rect", angle: 0}))}
  };
}

// =========================================================================
// ITEM 7: Two-way sheet entry and port synchronisation
// =========================================================================
{
  const top = A.sheet("schematic", "Top"), child = A.sheet("schematic", "Child");
  const p = hierProj("SheetSync", [top, child]);
  const sym = SO.make("sheetsymbol", [20, 20], {
    name: "CH_SUB", sheet: child.id,
    entries: [
      {id: "e_in", name: "IN", side: "left", offset: 2.54, io: "input"},
      {id: "e_io", name: "SIG", side: "right", offset: 2.54, io: "input"},
      {id: "e_extra", name: "EXTRA_ENTRY", side: "left", offset: 5.08, io: "output"},
      {id: "e_har", name: "BUS_H", side: "right", offset: 5.08, io: "bidirectional", harnessType: "SPI"}
    ]
  });
  const ep = SO.entryPoint(sym, sym.entries[0]);
  const wireToIn = wire([0, ep[1]], ep.slice());
  top.items.push(sym, wireToIn);
  child.items.push(
    SO.make("port", [10, 10], {text: "IN", io: "input"}),
    SO.make("port", [10, 20], {text: "SIG", io: "output"}),
    SO.make("port", [10, 30], {text: "MISSING_ON_SYM", io: "output"}),
    SO.make("port", [10, 40], {text: "BUS_H", io: "bidirectional", harnessType: "I2C"})
  );

  const pairs = SS.pairs(p);
  assert.deepEqual([pairs.length, pairs[0].symbol.id, pairs[0].child.id], [1, sym.id, child.id]);
  const diff1 = SS.diff(p, {symbol: sym, doc: top, includeMatched: true});
  const byName = Object.fromEntries(diff1.rows.map(r => [r.name, r]));
  assert.deepEqual(["IN", "SIG", "EXTRA_ENTRY", "MISSING_ON_SYM", "BUS_H"].map(k => byName[k].kind),
    ["matched", "io-mismatch", "missing-port", "missing-entry", "harness-mismatch"]);

  byName.MISSING_ON_SYM.action = "add-entry";
  byName.EXTRA_ENTRY.action = "add-port";
  byName.SIG.action = "entry-from-port";
  byName.BUS_H.action = "entry-from-port";
  const touched = [];
  const res = SS.apply(p, diff1.rows, {defs: defsFor(p), touched});
  assert.deepEqual([res.addedEntries, res.addedPorts, res.updatedEntries], [1, 1, 2]);
  assert.ok(touched.length >= 2);
  assert.ok(SS.diff(p, {symbol: sym, doc: top, includeMatched: true}).rows.every(r => r.kind === "matched"));
  assert.deepEqual([sym.entries.find(e => e.name === "SIG").io, sym.entries.find(e => e.name === "BUS_H").harnessType], ["output", "I2C"]);
  assert.ok(A.same(wireToIn.points.at(-1), SO.entryPoint(sym, sym.entries.find(e => e.name === "IN"))), "attached wire followed reflow");

  // Remove extra port / entry, skip action, native port-from-entry & clearing harnessType
  child.items.push(SO.make("port", [10, 80], {text: "DROP_ME", io: "input"}));
  sym.entries.push({id: "e_drop", name: "DROP_ENTRY", side: "left", offset: 15.24, io: "input"});
  const diff2 = SS.diff(p, {symbol: sym, doc: top});
  diff2.rows.find(r => r.name === "DROP_ME").action = "skip";
  diff2.rows.find(r => r.name === "DROP_ENTRY").action = "remove-entry";
  assert.deepEqual([SS.apply(p, diff2.rows, {defs: defsFor(p)}).removedEntries, child.items.some(i => i.text === "DROP_ME")], [1, true]);
  const diff2b = SS.diff(p, {symbol: sym, doc: top});
  diff2b.rows[0].action = "remove-port";
  assert.equal(SS.apply(p, diff2b.rows, {defs: defsFor(p)}).removedPorts, 1);

  // Simultaneous harnessType + io mismatch & clearing harnessType via port-from-entry on native port
  const nativePort = SO.make("port", [10, 90], {text: "BOTH", io: "output", harnessType: "I2C"});
  sym.entries.push({id: "e_both", name: "BOTH", side: "left", offset: 20.32, io: "input", harnessType: "SPI"});
  child.items.push(nativePort);
  const diffBoth = SS.diff(p, {symbol: sym, doc: top});
  assert.deepEqual([diffBoth.rows.length, diffBoth.rows[0].kind, diffBoth.rows[0].action], [1, "harness-mismatch", "entry-from-port"]);
  SS.apply(p, diffBoth.rows, {defs: defsFor(p)});
  assert.deepEqual([SS.diff(p, {symbol: sym, doc: top}).rows.length, sym.entries.find(e => e.name === "BOTH").io, sym.entries.find(e => e.name === "BOTH").harnessType], [0, "output", "I2C"]);
  delete sym.entries.find(e => e.name === "BOTH").harnessType;
  const diffClr = SS.diff(p, {symbol: sym, doc: top});
  diffClr.rows[0].action = "port-from-entry";
  SS.apply(p, diffClr.rows, {defs: defsFor(p)});
  assert.equal(nativePort.harnessType, undefined, "port-from-entry clears harnessType on native port");

  // Altium-painted netlabel port preserves kind:"netlabel" & schPaint metadata across port-from-entry
  const altPort = {id: A.id(), kind: "netlabel", x: 10.16, y: 110, text: "ALT_SIG", schPaint: {type: "port", style: 0, width: 10, height: 2.54, offset: [-10, 0], align: "center"}};
  sym.entries.push({id: A.id(), name: "ALT_SIG", side: "left", offset: 22.86, io: "input", harnessType: "SPI"});
  child.items.push(altPort);
  const dAlt = SS.diff(p, {symbol: sym, doc: top});
  dAlt.rows[0].action = "port-from-entry";
  assert.equal(SS.apply(p, dAlt.rows, {defs: defsFor(p)}).updatedPorts, 1);
  assert.deepEqual([altPort.kind, altPort.schPaint.type, altPort.schPaint.offset, altPort.io, altPort.harnessType], ["netlabel", "port", [-10, 0], "input", "SPI"]);
  assert.equal(SS.diff(p, {symbol: sym, doc: top}).rows.length, 0);
  // Adding multiple child ports in one sync steps linearly by GRID*2 (not quadratically).
  const mTop = A.sheet("schematic", "MTop"), mChild = A.sheet("schematic", "MChild"), mp = hierProj("MultiPort", [mTop, mChild]);
  mTop.items.push(SO.make("sheetsymbol", [20, 20], {name: "M", sheet: mChild.id, entries: ["P1", "P2", "P3", "P4"].map((name, i) => ({id: "e" + i, name, side: "left", offset: 2.54 * (i + 1), io: "input"}))}));
  assert.equal(SS.apply(mp, SS.diff(mp).rows, {defs: defsFor(mp)}).addedPorts, 4);
  const py = mChild.items.map(i => i.y).sort((a, b) => a - b);
  assert.deepEqual(py.slice(1).map((y, i) => +(y - py[i]).toFixed(2)), [5.08, 5.08, 5.08]);
  A.validate(p); A.validate(mp);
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

  assert.deepEqual(["8", "4", "9", "10"].map(n => A.implicitPowerNet(def.symbol.pins.find(p => p.number === n))), ["VCC", "GND", "VREF", ""]);
  assert.equal(A.implicitPowerNet({number: "1", name: "VCC", electrical: 7, hidden: false}), "");

  const sch = A.sheet("schematic", "Main"), pcb = A.sheet("pcb", "Board");
  const p = hierProj("MultiPart", [sch, pcb], null, [def, resDef()]);
  const defs = defsFor(p);

  const u1a = Object.assign(A.instantiate(p, def, [20, 20]), {unit: 1, displayMode: 1});
  sch.items.push(u1a);
  const u1b = Object.assign(A.instantiate(p, def, [50, 20]), {unit: 2});
  const shareOk = A.canShareDesignator(sch, u1b, "U1", defs);
  assert.ok(shareOk.ok && shareOk.link === u1a.link && A.canShareDesignator(sch, u1b, "u1", defs).ok);
  u1b.ref = "U1"; u1b.link = shareOk.link; sch.items.push(u1b);
  const u2a = Object.assign(A.instantiate(p, def, [80, 20]), {unit: 1});
  assert.ok(!A.canShareDesignator(sch, u2a, "U1", defs).ok && !A.canShareDesignator(sch, u2a, "u1", defs).ok);

  SP.beginPart(def);
  assert.deepEqual([SP.ghostPart(def, p, sch).ref, SP.ghostPart(def, p, sch).unit], ["U2", 1]);
  SP.setTemplate({unit: 2, displayMode: 1});
  assert.deepEqual([SP.ghostPart(def, p, sch).unit, SP.ghostPart(def, p, sch).displayMode], [2, 1]);
  SP.beginPart(def);
  const placedA = SP.decorate(A.instantiate(p, def, [100, 20]), def, p, sch); sch.items.push(placedA);
  const placedB = SP.decorate(A.instantiate(p, def, [130, 20]), def, p, sch);
  assert.deepEqual([placedA.ref, placedA.unit, placedB.ref, placedB.unit, placedB.link], ["U2", 1, "U2", 2, placedA.link]);
  sch.items.pop();

  // Hidden power pins connect implicitly across connectivity, hierarchy, ERC & ECO; explicit wire overrides
  const r1 = A.instantiate(p, p.library[1], [0, 20]), rPins = A.pins(r1, p.library[1], "schematic");
  sch.items.push(SO.make("power", [0, 0], {text: "VCC"}), SO.make("power", [0, 10], {text: "GND"}), r1,
    wire([0, 0], rPins[0].at), wire([0, 10], rPins[1].at), nl(100, 0, "VREF"));
  const conn = A.connectivity(sch, defs);
  assert.deepEqual(["8", "4", "9", "10"].map(n => conn.byPin.get(u1a.id + "/" + n)), ["VCC", "GND", "VREF", undefined]);

  const pin8At = A.pins(u1a, def, "schematic").find(x => x.number === "8").at;
  sch.items.push({...wire(pin8At, [pin8At[0], pin8At[1] - 5]), net: "VCC_LOCAL"});
  assert.equal(A.connectivity(sch, defs).byPin.get(u1a.id + "/8"), "VCC_LOCAL");
  sch.items.pop();

  // Hidden power pin directly touching sheet entry does NOT take implicit power net across model/ERC/hierarchy
  const sEnt = A.sheet("schematic", "Main"), sSub = A.sheet("schematic", "Sub");
  const pEnt = hierProj("HiddenPowerEntry", [sEnt, sSub], null, [def]), dEnt = defsFor(pEnt);
  const uEnt = A.instantiate(pEnt, def, [20, 20]), p8 = A.pins(uEnt, def, "schematic").find(x => x.number === "8").at;
  sSub.items.push(SO.make("port", [0, 0], {text: "PWR_IN", io: "input"}));
  sEnt.items.push(uEnt, SO.make("sheetsymbol", [p8[0], p8[1] - 2.54], {w: 15.24, h: 10.16, name: "Sub", sheet: sSub.id, entries: [{id: "se-pwr", name: "PWR_IN", side: "left", offset: 2.54, io: "input"}]}));
  assert.notEqual(A.connectivity(sEnt, dEnt).byPin.get(uEnt.id + "/8"), "VCC");
  assert.notEqual(E.graph(sEnt, dEnt).byPin.get(uEnt.id + "/8"), "VCC");
  const hcEnt = H.compile(pEnt, {defs: dEnt});
  assert.notEqual(pinNet(hcEnt, hcEnt.instances.find(x => x.doc.id === sEnt.id), uEnt, "8"), "VCC");

  const comp = H.compile(p, {defs});
  assert.deepEqual(["8", "4", "9"].map(n => pinNet(comp, comp.instances[0], u1a, n)), ["VCC", "GND", "VREF"]);
  assert.equal(ECO.execute(p, ECO.plan(p, {board: pcb.id, direction: "pcb"})).failed, 0);
  const pcbU1 = pcb.items.find(i => i.kind === "part" && i.ref === "U1");
  assert.deepEqual([pcbU1?.pinNets["8"], pcbU1?.pinNets["4"]], ["VCC", "GND"]);
  assert.ok(!E.run(p).messages.some(m => m.text.includes("U1-8") || m.text.includes("U1-4")));
  A.validate(p);
  console.log("PASS Item 8: multi-part gate/mode controls & implicit hidden power pins");
}

// =========================================================================
// ITEM 9: Positional PCB re-annotation, back-annotation & channel overrides
// =========================================================================
{
  const rD = resDef(), uD = dualGateDef("u-ann");
  const sch = A.sheet("schematic", "Sheet1"), pcb = A.sheet("pcb", "Board1");
  const p = hierProj("PCBAnnotate", [sch, pcb], null, [rD, uD]);

  const sr1 = Object.assign(A.instantiate(p, rD, [10, 10]), {ref: "R3"});
  const sr2 = Object.assign(A.instantiate(p, rD, [20, 10]), {ref: "R1"});
  const sr3 = Object.assign(A.instantiate(p, rD, [30, 10]), {ref: "R2"});
  const suA = Object.assign(A.instantiate(p, uD, [40, 10]), {ref: "U5", unit: 1});
  const suB = Object.assign(A.instantiate(p, uD, [50, 10]), {ref: "U5", unit: 2, link: suA.link});
  const note = {id: A.id(), kind: "textframe", x: 0, y: 0, w: 30, h: 10, text: "Check @R3 and @U5", richText: {blocks: [{runs: []}]}};
  const todo = {id: A.id(), kind: "textframe", x: 0, y: 20, w: 20, h: 10, widget: {type: "todo", state: {rows: [{text: "Check @R3 value"}]}}};
  sch.items.push(sr1, sr2, sr3, suA, suB, note, todo);
  p.review = {records: {rec1: {id: "rec1", type: "thread", doc: pcb.id, text: "Inspect @R3 pad"}}};

  const pr1 = pcbPart(rD, "R3", 5, 5, {link: sr1.link});
  const pr2 = pcbPart(rD, "R1", 25, 5, {link: sr2.link});
  const pr3 = pcbPart(rD, "R2", 15, 20, {layer: "Bottom", link: sr3.link});
  const pu = pcbPart(uD, "U5", 10, 10, {value: "LM358", link: suA.link});
  pcb.items.push(pr1, pr2, pr3, pu);
  pcb.sync = {base: {[pr1.id]: ["R3", "10k"], [pr2.id]: ["R1", "10k"], [pr3.id]: ["R2", "10k"]}};

  const plan1 = PA.planPCB(p, pcb.id, {order: "across-down", sides: "top-then-bottom", bottomStartIndex: 101});
  const byId = Object.fromEntries(plan1.changes.map(c => [c.id, c.proposed]));
  assert.deepEqual([byId[pr1.id], byId[pr2.id], byId[pr3.id], byId[pu.id]], ["R1", "R2", "R101", "U1"]);

  const touched = [];
  const applied = PA.preparePCB(p, plan1, {backAnnotate: true}).execute(touched);
  assert.deepEqual([applied.board, applied.schematic, sr1.ref, sr2.ref, sr3.ref, suA.ref, suB.ref], [4, 5, "R1", "R2", "R101", "U1", "U1"]);
  assert.equal(pcb.sync.base[pr1.id][0], "R1", "synced footprint updates board.sync.base");
  assert.ok(note.text.includes("@R1") && note.text.includes("@U1") && todo.widget.state.rows[0].text === "Check @R1 value" && p.review.records.rec1.text === "Inspect @R1 pad");
  assert.ok(touched.some(t => t.doc === pcb && t.fields?.includes("sync")) && touched.some(t => t.fields?.includes("review")) && touched.some(t => t.doc === sch && t.items?.includes(todo)));

  // Band tolerance, locked/unlinked board.sync.base preservation, sides:"top-only", scope:"only-selected", action:"update", duplicate designator issue
  pr1.x = 30; pr1.y = 5.4; pr2.x = 10; pr2.y = 5.0; pr3.layer = "Top"; pr3.x = 20; pr3.y = 5.8; pr3.designatorLocked = true;
  const bandMap = Object.fromEntries(PA.planPCB(p, pcb.id, {order: "across-down", band: 2}).changes.map(c => [c.id, c.proposed]));
  assert.deepEqual([bandMap[pr2.id], bandMap[pr1.id], bandMap[pr3.id]], ["R1", "R2", undefined]);

  sr2.designatorLocked = true;
  const prUnlinked = pcbPart(rD, "R30", 40, 5);
  const prPend = pcbPart(rD, "R?", 50, 5);
  pcb.items.push(prUnlinked, prPend);
  pcb.sync.base[prUnlinked.id] = ["R30", "10k"];
  // action:"update" annotates only pending R?; scope:"only-selected" filters to selected IDs; sides:"bottom-only" skips Top
  assert.deepEqual(PA.planPCB(p, pcb.id, {action: "update"}).changes.map(c => c.id), [prPend.id]);
  assert.deepEqual(PA.planPCB(p, pcb.id, {scope: "only-selected", selected: [prPend.id]}).changes.map(c => c.id), [prPend.id]);
  assert.equal(PA.planPCB(p, pcb.id, {sides: "bottom-only"}).changes.length, 0);
  // Locked schematic / unlinked footprints do NOT corrupt board.sync.base
  const baseR2Before = pcb.sync.base[pr2.id][0];
  PA.preparePCB(p, PA.planPCB(p, pcb.id, {order: "across-down"}), {backAnnotate: true}).execute([]);
  assert.deepEqual([pcb.sync.base[pr2.id][0], pcb.sync.base[prUnlinked.id][0]], [baseR2Before, "R30"]);

  // Duplicate board designator issue + chained rename mention rewrite (R1->R2, R2->R3, R3->R1)
  const cSch = A.sheet("schematic", "S1"), cPcb = A.sheet("pcb", "B1");
  const cp = hierProj("ChainedMentions", [cSch, cPcb], null, [rD]);
  const [s1, s2, s0] = [["R1", 10], ["R2", 20], ["R3", 30]].map(([ref, x]) => Object.assign(A.instantiate(cp, rD, [x, 10]), {ref}));
  const cNote = {id: A.id(), kind: "textframe", x: 0, y: 0, w: 30, h: 10, text: "Swap @R1 and @R2 and @R3", richText: {blocks: [{runs: []}]}};
  cSch.items.push(s1, s2, s0, cNote);
  cPcb.items.push(pcbPart(rD, "R3", 5, 5, {link: s0.link}), pcbPart(rD, "R1", 15, 5, {link: s1.link}), pcbPart(rD, "R2", 25, 5, {link: s2.link}));
  PA.applyPCB(cp, PA.planPCB(cp, cPcb.id, {order: "across-down"}), {backAnnotate: true});
  assert.equal(cNote.text, "Swap @R2 and @R3 and @R1");
  cPcb.items[1].ref = "R1";
  assert.ok(PA.planPCB(cp, cPcb.id, {action: "update"}).issues.some(i => /duplicate/i.test(i)), "duplicate board designator reported in issues");

  // 9b. Multichannel board-level channel designator overrides + PCB back-annotation + ECO SCH
  const mTop = A.sheet("schematic", "Top"), mCh = A.sheet("schematic", "Amp"), mPcb = A.sheet("pcb", "Board");
  const mp = hierProj("MultiChannelOverrides", [mTop, mCh, mPcb], null, [rD]);
  mTop.items.push(SO.make("sheetsymbol", [10, 10], {name: "Repeat(AMP,1,2)", sheet: mCh.id, entries: []}));
  const chR = Object.assign(A.instantiate(mp, rD, [20, 20]), {ref: "R1"}); mCh.items.push(chR);
  assert.equal(ECO.execute(mp, ECO.plan(mp, {board: mPcb.id, direction: "pcb"})).failed, 0);
  const bParts = mPcb.items.filter(i => i.kind === "part");
  assert.deepEqual(bParts.map(b => b.ref).sort(), ["R1_AMP1", "R1_AMP2"]);

  const pAmp1 = bParts.find(b => b.ref === "R1_AMP1"), pAmp2 = bParts.find(b => b.ref === "R1_AMP2");
  pAmp2.x = 5; pAmp2.y = 5; pAmp1.x = 30; pAmp1.y = 5;
  const mcRes = PA.applyPCB(mp, PA.planPCB(mp, mPcb.id, {order: "across-down"}), {backAnnotate: true});
  assert.deepEqual([mcRes.board, mcRes.overrides, chR.ref, pAmp2.ref, pAmp1.ref], [2, 2, "R1", "R1", "R2"]);
  assert.equal(MC.overrideRows(mp).filter(r => r.override).length, 2);
  assert.equal(ECO.plan(mp, {board: mPcb.id, direction: "pcb"}).changes.filter(c => c.selected).length, 0);

  pAmp1.ref = "R99";
  const ecoRev = ECO.plan(mp, {board: mPcb.id, direction: "sch"});
  assert.ok(ecoRev.changes.some(c => c.action === "channelOverride" && c.after === "R99"));
  assert.equal(ECO.execute(mp, ecoRev).failed, 0);
  const amp1Inst = H.instances(mp).instances.find(x => x.suffix === "_AMP1");
  assert.equal(MC.overrideOf(mp, amp1Inst.id, chR), "R99");
  assert.equal(ECO.plan(mp, {board: mPcb.id, direction: "sch"}).changes.length, 0);
  MC.clearOverrides(mp);
  assert.deepEqual([MC.overrideOf(mp, amp1Inst.id, chR), MC.overrideRows(mp).filter(r => r.override).length], ["", 0]);
  A.validate(mp);
  console.log("PASS Item 9: positional PCB re-annotation, back-annotation & channel overrides");
}

// =========================================================================
// ITEM 10: Strict hierarchical scope, compiled channel views & zone cross-refs
// =========================================================================
{
  const rD = resDef(), top = A.sheet("schematic", "Top"), child = A.sheet("schematic", "Sub");
  const p = hierProj("StrictHier", [top, child], "strict-hierarchical", [rD]);
  const sym = SO.make("sheetsymbol", [30, 20], {name: "Repeat(CH,1,2)", sheet: child.id, entries: [{id: "e1", name: "VIN", side: "left", offset: 2.54, io: "input"}]});
  const topR = A.instantiate(p, rD, [10, 10]), topRPins = A.pins(topR, rD, "schematic");
  top.items.push(sym, topR, SO.make("power", topRPins[0].at, {text: "VCC"}));
  const chR = A.instantiate(p, rD, [40, 20]), chRPins = A.pins(chR, rD, "schematic");
  const chPort = SO.make("port", chRPins[1].at, {text: "VIN", io: "input"}), chOff = SO.make("offsheet", [100, 60], {text: "OS1"});
  child.items.push(chR, SO.make("power", chRPins[0].at, {text: "VCC"}), chPort, chOff);

  const defs = defsFor(p), comp = H.compile(p, {defs});
  const topInst = comp.instances.find(i => i.doc.id === top.id), chInsts = comp.instances.filter(i => i.doc.id === child.id);
  assert.deepEqual([comp.scope, chInsts.length], ["strict-hierarchical", 2]);
  const [topVcc, ch1Vcc, ch2Vcc] = [pinNet(comp, topInst, topR, "1"), pinNet(comp, chInsts[0], chR, "1"), pinNet(comp, chInsts[1], chR, "1")];
  assert.ok(topVcc && topVcc !== ch1Vcc && ch1Vcc === "VCC_CH1" && ch2Vcc === "VCC_CH2");

  setNetScope(p, "hierarchical");
  const compG = H.compile(p, {defs});
  assert.equal(pinNet(compG, topInst, topR, "1"), pinNet(compG, chInsts[0], chR, "1"));
  setNetScope(p, "strict-hierarchical");

  const impParsed = {manifest: {}}, impRec = [];
  IL.manifestScope(impParsed, new TextEncoder().encode("[Design]\nHierarchyMode=4\n"), (...a) => impRec.push(a));
  assert.deepEqual([impParsed.manifest.netScope, impRec[0]?.[0]], ["strict-hierarchical", "kept"]);
  const erc = E.run(p);
  assert.equal(erc.messages.filter(m => m.check === "duplicateNets" || m.check === "multipleNames").length, 0);

  // 10b. Compiled channel tab view + canvasOptions cache & live displayPart prototype view
  MC.setOverride(p, chInsts[1].id, chR, "R200");
  assert.equal(CT.compiledView(p, child, chInsts[0].id, defs).displayPart(chR).ref, chR.ref + "_CH1");
  assert.equal(CT.compiledView(p, child, chInsts[1].id, defs).displayPart(chR).ref, "R200");
  let rev = 1; const cache = new Map();
  const host = {project: () => p, defs: () => defs, revision: () => rev, doc: () => child, projectCache: (k, init) => (cache.has(k) || cache.set(k, init()), cache.get(k)), instanceChanged() {}};
  CT.setActiveInstance(host, child.id, chInsts[0].id);
  const o1 = CT.canvasOptions(host, child), o2 = CT.canvasOptions(host, child);
  assert.ok(o1.compiledView && o1.compiledView === o2.compiledView);
  const v1 = o1.compiledView.displayPart(chR);
  assert.equal(v1, o1.compiledView.displayPart(chR));
  chR.x = 45; assert.equal(v1.x, 45, "cached displayPart reflects live coordinates"); chR.x = 40;
  rev = 2; assert.notEqual(CT.canvasOptions(host, child).compiledView, o1.compiledView);

  // 10c. Zone coordinates (ISO & ANSI) and port/off-sheet zone cross-references
  const isoDoc = Object.assign(A.sheet("schematic", "ISO"), {sheet: {size: "A4", orientation: "landscape", standard: "ISO", zones: true}});
  const ansiDoc = Object.assign(A.sheet("schematic", "ANSI"), {sheet: {size: "ANSI A", orientation: "landscape", zones: true}});
  assert.equal(SA.zoneOf(isoDoc, [5, 5]), "A1"); assert.match(SA.zoneOf(isoDoc, [270, 185]), /^[D-F][4-8]$/);
  assert.match(SA.zoneOf(ansiDoc, [5, 5]), /^[A-D][1-8]$/); assert.equal(SA.zoneOf(ansiDoc, [250, 190]), "A1");

  const epVin = SO.entryPoint(sym, sym.entries[0]);
  top.items.push(wire([10, epVin[1]], epVin));
  const peer = A.sheet("schematic", "Peer"); peer.items.push(SO.make("offsheet", [150, 100], {text: "OS1"}));
  p.documents.push(peer);
  setNetScope(p, "flat");
  const offRef = SC.zoneCrossReferences(p, H.compile(p, {defs}), child, null).get(chOff.id);
  assert.ok(offRef?.refs?.some(r => r.sheetName === "Peer" && /^[A-Z]\d+$/.test(r.zone)) && /^3-[A-Z]\d+$/.test(offRef.text));

  setNetScope(p, "strict-hierarchical");
  assert.ok(CT.updateCrossReferences(p, defs).updated >= 1);
  assert.ok(chPort.schPaint?.crossReferences?.some(c => c.generated && /^\[?1-[A-Z]\d+\]?$/.test(c.text)));
  chPort.schPaint.crossReferences.push({text: "MANUAL", at: [0, 0]});
  assert.ok(CT.clearCrossReferences(p) >= 1);
  assert.deepEqual(chPort.schPaint.crossReferences.map(c => c.text), ["MANUAL"]);
  A.validate(p);
  console.log("PASS Item 10: strict-hierarchical power scope, compiled channel views & zone cross-references");
}

// =========================================================================
// ITEM 11: Altium-style schematic signal harnesses
// =========================================================================
{
  const rD = resDef(), sigH = (...points) => SH.make("signalharness", [0, 0], {points});
  const wireToHC = (part, hc, count = 2) => {
    const ps = A.pins(part, rD, "schematic");
    return Array.from({length: count}, (_, i) => wire(ps[i].at, SH.entryPoint(hc, hc.entries[i])));
  };
  const stub = (pt, dx, text) => [wire(pt, [pt[0] + dx, pt[1]]), nl(pt[0] + dx, pt[1], text)];

  // 11a. Single-sheet connector-to-connector harness + bus member expansion + legacy off-sheet + negation overbars
  const s = A.sheet("schematic", "Single"), p = hierProj("HarnessSingle", [s], null, [rD]);
  const hc1 = SH.make("harnessconnector", [20, 20], {harnessType: "SPI", side: "right", entries: ["MOSI", "MISO", "D[0..1]"]});
  const hc2 = SH.make("harnessconnector", [80, 20], {harnessType: "SPI", side: "left", entries: ["MOSI", "MISO", "D[0..1]"]});
  const p1 = SH.pinPoint(hc1), p2 = SH.pinPoint(hc2), r1 = A.instantiate(p, rD, [0, 0]), r2 = A.instantiate(p, rD, [120, 0]);
  s.items.push(hc1, hc2, sigH(p1, [p1[0] + 10, p1[1]], [p1[0] + 10, p2[1]], p2), r1, r2, ...wireToHC(r1, hc1), ...wireToHC(r2, hc2));
  A.validate(p);
  const conn = A.connectivity(s, defsFor(p));
  assert.deepEqual([conn.byPin.get(r1.id + "/1"), conn.byPin.get(r1.id + "/2")], [conn.byPin.get(r2.id + "/1"), conn.byPin.get(r2.id + "/2")]);
  assert.notEqual(conn.byPin.get(r1.id + "/1"), conn.byPin.get(r1.id + "/2"));
  const hn = SH.harnessNetworks(s);
  assert.ok(hn.length === 1 && hn[0].members.includes("D0") && hn[0].members.includes("D1"));
  assert.ok(hn[0].bindings.filter(b => b.member === "D0" || b.member === "D1").every(b => b.bus === true));

  // Legacy off-sheet netlabel with harnessType + negation overbar drawing
  const osDoc = A.sheet("schematic", "OffHarness");
  osDoc.items.push(nl(10, 10, "LINK", {harnessType: "SPI", schPaint: {offSheet: true}}));
  assert.equal(SH.harnessNetworks(osDoc)[0]?.ports[0]?.type, "offsheet");
  const overbars = [];
  SH.draw(new Proxy({measureText: t => ({width: String(t).length * 1.2}), fillRect: (...a) => overbars.push(a)}, {get: (o, k) => o[k] ?? (() => {})}),
    SH.make("harnessconnector", [0, 0], {harnessType: "SPI", side: "right", entries: ["C\\S\\", "SCK"]}), {scale: 10});
  assert.ok(overbars.length >= 2);

  // 11b. Nested harness (single-sheet + cross-sheet through port/sheet entry)
  const sensorEntries = side => [{name: "BUS", side, offset: 2.54, harnessType: "I2C"}, {name: "INT", side, offset: 5.08}];
  const sn = A.sheet("schematic", "Nested"), pn = hierProj("HarnessNested", [sn], null, [rD]);
  const subA = SH.make("harnessconnector", [0, 0], {harnessType: "I2C", side: "right", entries: ["SDA", "SCL"]});
  const topA = SH.make("harnessconnector", [30, 0], {harnessType: "SENSOR", side: "right", entries: sensorEntries("left")});
  const topB = SH.make("harnessconnector", [90, 0], {harnessType: "SENSOR", side: "left", entries: sensorEntries("right")});
  const subB = SH.make("harnessconnector", [120, 0], {harnessType: "I2C", side: "left", entries: ["SDA", "SCL"]});
  const nr1 = A.instantiate(pn, rD, [-20, 0]), nr2 = A.instantiate(pn, rD, [150, 0]);
  sn.items.push(subA, topA, topB, subB, nr1, nr2,
    sigH(SH.pinPoint(subA), SH.entryPoint(topA, topA.entries[0])), sigH(SH.pinPoint(topA), SH.pinPoint(topB)),
    sigH(SH.entryPoint(topB, topB.entries[0]), SH.pinPoint(subB)), ...wireToHC(nr1, subA, 1), ...wireToHC(nr2, subB, 1));
  assert.equal(A.connectivity(sn, defsFor(pn)).byPin.get(nr1.id + "/1"), A.connectivity(sn, defsFor(pn)).byPin.get(nr2.id + "/1"));

  const sMid = A.sheet("schematic", "Top"), sSrc = A.sheet("schematic", "SubI2C"), sDst = A.sheet("schematic", "Dest");
  const px = hierProj("HarnessNestedCross", [sMid, sSrc, sDst], "hierarchical", [rD]);
  const srcHC = SH.make("harnessconnector", [30, 20], {harnessType: "I2C", side: "right", entries: ["SDA", "SCL"]});
  const srcPort = SO.make("port", [60, 20], {text: "I2C_OUT", io: "bidirectional", harnessType: "I2C"}), srcR = A.instantiate(px, rD, [0, 20]);
  sSrc.items.push(srcHC, srcPort, sigH(SH.pinPoint(srcHC), [srcPort.x, srcPort.y]), srcR, ...wireToHC(srcR, srcHC));
  const symSrc = SO.make("sheetsymbol", [0, 20], {name: "U_I2C", sheet: sSrc.id, entries: [{id: "e_i2c", name: "I2C_OUT", side: "right", offset: 5.08, io: "bidirectional", harnessType: "I2C"}]});
  const midHC = SH.make("harnessconnector", [40, 20], {harnessType: "SENSOR", side: "right", entries: sensorEntries("left")});
  const symDst = SO.make("sheetsymbol", [80, 20], {name: "U_Dst", sheet: sDst.id, entries: [{id: "e_sens", name: "SENS", side: "left", offset: 5.08, io: "bidirectional", harnessType: "SENSOR"}]});
  sMid.items.push(symSrc, midHC, symDst, sigH(SO.entryPoint(symSrc, symSrc.entries[0]), SH.entryPoint(midHC, midHC.entries[0])), sigH(SH.pinPoint(midHC), SO.entryPoint(symDst, symDst.entries[0])));
  const dstPort = SO.make("port", [0, 20], {text: "SENS", io: "bidirectional", harnessType: "SENSOR"});
  const dstSens = SH.make("harnessconnector", [30, 20], {harnessType: "SENSOR", side: "left", entries: sensorEntries("right")});
  const dstI2c = SH.make("harnessconnector", [60, 20], {harnessType: "I2C", side: "left", entries: ["SDA", "SCL"]}), dstR = A.instantiate(px, rD, [100, 20]);
  sDst.items.push(dstPort, dstSens, dstI2c, dstR, sigH([dstPort.x, dstPort.y], SH.pinPoint(dstSens)), sigH(SH.entryPoint(dstSens, dstSens.entries[0]), SH.pinPoint(dstI2c)), ...wireToHC(dstR, dstI2c));
  const xComp = H.compile(px, {defs: defsFor(px)}), iSrc = xComp.instances.find(i => i.doc.id === sSrc.id), iDst = xComp.instances.find(i => i.doc.id === sDst.id);
  const [srcSda, dstSda, srcScl, dstScl] = [pinNet(xComp, iSrc, srcR, "1"), pinNet(xComp, iDst, dstR, "1"), pinNet(xComp, iSrc, srcR, "2"), pinNet(xComp, iDst, dstR, "2")];
  assert.ok(srcSda && srcScl && srcSda === dstSda && srcScl === dstScl && srcSda !== srcScl);
  // Ports, sheet entries and connector entries without a harness type of their own take that of the harness
  // they are on (Altium writes a type only on some of them); a wire on the port keeps it an ordinary one.
  const typed = JSON.stringify(xComp.issues), ends = [srcPort, dstPort, ...[symSrc, symDst, midHC, dstSens].flatMap(i => i.entries)];
  for (const e of ends) delete e.harnessType;
  const uComp = H.compile(px, {defs: defsFor(px)}), uNet = (s, r, p) => pinNet(uComp, uComp.instances.find(i => i.doc.id === s.id), r, p);
  assert.deepEqual([uNet(sSrc, srcR, "1") === uNet(sDst, dstR, "1"), uNet(sSrc, srcR, "2") === uNet(sDst, dstR, "2"), uNet(sSrc, srcR, "1") === uNet(sSrc, srcR, "2")], [true, true, false]);
  assert.equal(JSON.stringify(uComp.issues), typed);
  const plainPort = SO.make("port", [60, 60], {text: "PLAIN", io: "bidirectional"});
  assert.ok(!SH.harnessNetworks({...sSrc, items: [...sSrc.items, plainPort, wire([[60, 60], [70, 60]])]}).some(hn => hn.ports.some(p => p.item === plainPort)));

  // 11c. Hierarchical + multichannel + bus-bit + Repeat(...) harness + ERC harnessTypeMismatch + Format 2
  const hTop = A.sheet("schematic", "Top"), hChild = A.sheet("schematic", "Driver");
  const ph = hierProj("HarnessHier", [hTop, hChild], "hierarchical", [rD]);
  const hSym = SO.make("sheetsymbol", [60, 20], {name: "Repeat(DRV,1,2)", sheet: hChild.id, entries: [{id: "he1", name: "SPI_PORT", side: "left", offset: 5.08, io: "bidirectional", harnessType: "SPI"}]});
  const topHC = SH.make("harnessconnector", [20, 20], {harnessType: "SPI", side: "right", entries: ["SCK", "MOSI", "D[0..1]"]});
  const topRes = A.instantiate(ph, rD, [0, 0]), topBusR = A.instantiate(ph, rD, [0, 40]), topBusP = A.pins(topBusR, rD, "schematic");
  hTop.items.push(hSym, topHC, sigH(SH.pinPoint(topHC), SO.entryPoint(hSym, hSym.entries[0])), topRes, topBusR, ...wireToHC(topRes, topHC), ...stub(topBusP[0].at, -5, "D0"), ...stub(topBusP[1].at, 5, "D1"));

  const chPortH = SO.make("port", [10, 20], {text: "SPI_PORT", io: "bidirectional", harnessType: "SPI"});
  const chHC = SH.make("harnessconnector", [40, 20], {harnessType: "SPI", side: "left", entries: ["SCK", "MOSI", "D[0..1]"]});
  const chRes = A.instantiate(ph, rD, [90, 20]), chBusR = A.instantiate(ph, rD, [90, 50]), chBusP = A.pins(chBusR, rD, "schematic");
  hChild.items.push(chPortH, chHC, sigH([chPortH.x, chPortH.y], SH.pinPoint(chHC)), chRes, chBusR, ...wireToHC(chRes, chHC), ...stub(chBusP[0].at, -5, "D0"), ...stub(chBusP[1].at, 5, "D1"));

  const hDefs = defsFor(ph);
  assert.notEqual(A.connectivity(hTop, hDefs).byPin.get(topBusR.id + "/1"), A.connectivity(hTop, hDefs).byPin.get(topBusR.id + "/2"));
  assert.notEqual(E.graph(hTop, hDefs).byPin.get(topBusR.id + "/1"), E.graph(hTop, hDefs).byPin.get(topBusR.id + "/2"));

  const hComp = H.compile(ph, {defs: hDefs}), topI = hComp.instances.find(i => i.doc.id === hTop.id), drvIs = hComp.instances.filter(i => i.doc.id === hChild.id);
  assert.equal(drvIs.length, 2);
  const topSck = pinNet(hComp, topI, topRes, "1"), d1Sck = pinNet(hComp, drvIs[0], chRes, "1"), d2Sck = pinNet(hComp, drvIs[1], chRes, "1");
  assert.ok(topSck && topSck === d1Sck && topSck === d2Sck && d1Sck !== pinNet(hComp, drvIs[0], chRes, "2"));
  const topD0 = pinNet(hComp, topI, topBusR, "1"), topD1 = pinNet(hComp, topI, topBusR, "2");
  assert.ok(topD0 === pinNet(hComp, drvIs[0], chBusR, "1") && topD1 === pinNet(hComp, drvIs[0], chBusR, "2") && topD0 !== topD1, "bus bits D0/D1 propagate distinctly");

  // Repeat(SPI_PORT) isolates channels instead of shorting
  hSym.entries[0].name = "Repeat(SPI_PORT)";
  const rTop1 = A.instantiate(ph, rD, [0, 80]), rTop2 = A.instantiate(ph, rD, [0, 100]);
  const repExtras = [rTop1, rTop2, ...stub(A.pins(rTop1, rD, "schematic")[0].at, -5, "SPI_PORT1.SCK"), ...stub(A.pins(rTop2, rD, "schematic")[0].at, -5, "SPI_PORT2.SCK")];
  hTop.items.push(...repExtras);
  const repC = H.compile(ph, {defs: hDefs}), repTopI = repC.instances.find(i => i.doc.id === hTop.id), repDrvs = repC.instances.filter(i => i.doc.id === hChild.id);
  const [c1Sck, c2Sck] = [pinNet(repC, repDrvs[0], chRes, "1"), pinNet(repC, repDrvs[1], chRes, "1")];
  assert.ok(c1Sck !== c2Sck && pinNet(repC, repTopI, rTop1, "1") === c1Sck && pinNet(repC, repTopI, rTop2, "1") === c2Sck);
  hTop.items.splice(hTop.items.length - repExtras.length);
  hSym.entries[0].name = "SPI_PORT";

  // harnessTypeMismatch ERC + Format 2 round-trip
  chPortH.harnessType = "UART";
  assert.ok(H.compile(ph, {defs: hDefs}).issues.some(i => i.kind === "harnessTypeMismatch"));
  assert.ok(E.run(ph).messages.some(m => m.text.includes("Harness") && m.text.includes("SPI") && m.text.includes("UART")));
  chPortH.harnessType = "SPI";

  const rTop = A.validate(nativeRoundTrip(ph)).documents.find(d => d.name === "Top"), rHc = rTop.items.find(i => i.kind === "harnessconnector");
  assert.ok(rHc && rTop.items.some(i => i.kind === "signalharness") && rHc.harnessType === "SPI" && rHc.entries.length === 3 && A.same(SH.pinPoint(rHc), SH.pinPoint(topHC)));

  // 11d. Altium ASCII SchDoc import of Records 215–218 + Record 2 CONNECTTO
  const src = altiumRec([
    "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=1|MINORVERSION=2|UNIQUEID=HAR1",
    {RECORD: 31, SHEETSTYLE: 4},
    {RECORD: 1, LIBREFERENCE: "IC1", "LOCATION.X": 100, "LOCATION.Y": 200, CURRENTPARTID: 1, DISPLAYMODE: 0},
    {RECORD: 2, OWNERINDEX: 1, OWNERPARTID: 1, DESIGNATOR: "1", NAME: "SIG", "LOCATION.X": 110, "LOCATION.Y": 200, PINLENGTH: 10, ELECTRICAL: 4, PINCONGLOMERATE: 0},
    {RECORD: 2, OWNERINDEX: 1, OWNERPARTID: 1, DESIGNATOR: "2", NAME: "PWR", "LOCATION.X": 100, "LOCATION.Y": 210, PINLENGTH: 10, ELECTRICAL: 7, PINCONGLOMERATE: 4, CONNECTTO: "VDD_3V3"},
    {RECORD: 34, OWNERINDEX: 1, NAME: "Designator", TEXT: "U1", "LOCATION.X": 100, "LOCATION.Y": 220},
    {RECORD: 215, "LOCATION.X": 200, "LOCATION.Y": 200, XSIZE: 40, YSIZE: 40, HARNESSCONNECTORSIDE: 1, PRIMARYCONNECTIONPOSITION: 20},
    {RECORD: 216, OWNERINDEX: 5, NAME: "TX", SIDE: 0, DISTANCEFROMTOP: 1},
    {RECORD: 217, OWNERINDEX: 5, TEXT: "UART"},
    {RECORD: 218, LOCATIONCOUNT: 2, X1: 240, Y1: 180, X2: 300, Y2: 180},
    {RECORD: 18, NAME: "UART_OUT", HARNESSTYPE: "UART", "LOCATION.X": 300, "LOCATION.Y": 180, WIDTH: 40, STYLE: 0, IOTYPE: 3}
  ], "\r\n");
  const imp = SCH.read("HarnessAltium.SchDoc", null, src), impDoc = imp.documents[0], impHC = impDoc.items.find(i => i.kind === "harnessconnector");
  assert.ok(impHC && impHC.harnessType === "UART" && impHC.entries.length === 1 && impHC.entries[0].name === "TX");
  assert.ok(impDoc.items.some(i => i.kind === "signalharness" && i.points.length === 2));
  assert.equal(impDoc.items.find(i => i.text === "UART_OUT")?.harnessType, "UART");
  const hidPin = imp.library.find(d => d.name === "IC1").symbol.pins.find(x => x.number === "2");
  assert.deepEqual([hidPin.hidden, hidPin.connectTo, A.implicitPowerNet(hidPin)], [true, "VDD_3V3", "VDD_3V3"]);
  A.validate(hierProj("ImpTest", [impDoc], null, imp.library));
  console.log("PASS Item 11: schematic signal harnesses (local, bus, nested, hierarchical, multichannel, ERC, Format 2, Altium import)");

  // P0-15: Repeat() harness sheet entries do not drop connections when parent has no matching harnessType or uses per-channel connector entries.
  {
    // Case A: untyped Repeat(BUS) entry on signal harness, no parent connector, only parent netlabels BUS1.SCK / BUS2.SCK.
    const topA = A.sheet("schematic", "TopRepA"), childA = A.sheet("schematic", "ChildRepA");
    const pA = hierProj("RepHarnessA", [topA, childA], "hierarchical", [rD]);
    const symA = SO.make("sheetsymbol", [60, 20], {name: "Repeat(CH,1,2)", sheet: childA.id,
      entries: [{id: "ea1", name: "Repeat(BUS)", side: "left", offset: 5.08, io: "bidirectional"}]});
    const epA = SO.entryPoint(symA, symA.entries[0]);
    const rA1 = A.instantiate(pA, rD, [0, 60]), rA2 = A.instantiate(pA, rD, [0, 80]);
    topA.items.push(symA, sigH([epA[0] - 10, epA[1]], epA), rA1, rA2,
      ...stub(A.pins(rA1, rD, "schematic")[0].at, -5, "BUS1.SCK"),
      ...stub(A.pins(rA2, rD, "schematic")[0].at, -5, "BUS2.SCK"));
    const cPortA = SO.make("port", [10, 20], {text: "BUS", io: "bidirectional"});
    const cHcA = SH.make("harnessconnector", [40, 20], {harnessType: "SPI", side: "left", entries: ["SCK", "MOSI"]});
    const cResA = A.instantiate(pA, rD, [90, 20]);
    childA.items.push(cPortA, cHcA, sigH([cPortA.x, cPortA.y], SH.pinPoint(cHcA)), cResA, ...wireToHC(cResA, cHcA));
    const compA = H.compile(pA, {defs: defsFor(pA)});
    const topIA = compA.instances.find(i => i.doc.id === topA.id), chIsA = compA.instances.filter(i => i.doc.id === childA.id);
    assert.equal(chIsA.length, 2);
    const [a1, a2] = [pinNet(compA, chIsA[0], cResA, "1"), pinNet(compA, chIsA[1], cResA, "1")];
    assert.ok(a1 && a2 && a1 !== a2, "channels stay isolated");
    assert.equal(pinNet(compA, topIA, rA1, "1"), a1, "CH1 SCK connects to BUS1.SCK");
    assert.equal(pinNet(compA, topIA, rA2, "1"), a2, "CH2 SCK connects to BUS2.SCK");

    // Case B: parent connector with per-channel entries SCK1/SCK2/MOSI1/MOSI2 and outer harnessType "SPI_ARRAY" != child "SPI".
    const topB = A.sheet("schematic", "TopRepB"), childB = A.sheet("schematic", "ChildRepB");
    const pB = hierProj("RepHarnessB", [topB, childB], "hierarchical", [rD]);
    const symB = SO.make("sheetsymbol", [80, 20], {name: "Repeat(CH,1,2)", sheet: childB.id,
      entries: [{id: "eb1", name: "Repeat(BUS)", side: "left", offset: 5.08, io: "bidirectional"}]});
    const pHcB = SH.make("harnessconnector", [20, 20], {harnessType: "SPI_ARRAY", side: "right", entries: ["SCK1", "SCK2", "MOSI1", "MOSI2"]});
    const rB = A.instantiate(pB, rD, [0, 0]);
    topB.items.push(symB, pHcB, sigH(SH.pinPoint(pHcB), SO.entryPoint(symB, symB.entries[0])), rB,
      wire(A.pins(rB, rD, "schematic")[0].at, SH.entryPoint(pHcB, pHcB.entries[0])),
      wire(A.pins(rB, rD, "schematic")[1].at, SH.entryPoint(pHcB, pHcB.entries[1])));
    const cPortB = SO.make("port", [10, 20], {text: "BUS", io: "bidirectional", harnessType: "SPI"});
    const cHcB = SH.make("harnessconnector", [40, 20], {harnessType: "SPI", side: "left", entries: ["SCK", "MOSI"]});
    const cResB = A.instantiate(pB, rD, [90, 20]);
    childB.items.push(cPortB, cHcB, sigH([cPortB.x, cPortB.y], SH.pinPoint(cHcB)), cResB, ...wireToHC(cResB, cHcB));
    const compB = H.compile(pB, {defs: defsFor(pB)});
    const topIB = compB.instances.find(i => i.doc.id === topB.id), chIsB = compB.instances.filter(i => i.doc.id === childB.id);
    assert.equal(pinNet(compB, topIB, rB, "1"), pinNet(compB, chIsB[0], cResB, "1"), "parent SCK1 connects to CH1 SCK");
    assert.equal(pinNet(compB, topIB, rB, "2"), pinNet(compB, chIsB[1], cResB, "1"), "parent SCK2 connects to CH2 SCK");
    assert.notEqual(pinNet(compB, chIsB[0], cResB, "1"), pinNet(compB, chIsB[1], cResB, "1"));
    console.log("PASS P0-15: Repeat() harness sheet entries preserve channel connections");
  }

  // Review 4 #5: nested Repeat() harness blocks propagate child port members upward through ports and nestedSources.
  {
    const topN = A.sheet("schematic", "TopNestedRep"), midN = A.sheet("schematic", "MidNestedRep"), leafN = A.sheet("schematic", "LeafNestedRep");
    const pN = hierProj("NestedRepHarness", [topN, midN, leafN], "hierarchical", [rD]);
    // Leaf sheet: port SIG connected to harness connector (SCK, MOSI) wired to leaf resistor.
    const lPort = SO.make("port", [10, 20], {text: "SIG", io: "bidirectional"});
    const lHc = SH.make("harnessconnector", [40, 20], {harnessType: "SPI", side: "left", entries: ["SCK", "MOSI"]});
    const lRes = A.instantiate(pN, rD, [90, 20]);
    leafN.items.push(lPort, lHc, sigH([lPort.x, lPort.y], SH.pinPoint(lHc)), lRes, ...wireToHC(lRes, lHc));
    // Mid sheet: Repeat(LEAF,1,2) with Repeat(SIG) connected via signal harness directly to upward port OUT.
    const mSym = SO.make("sheetsymbol", [60, 20], {name: "Repeat(LEAF,1,2)", sheet: leafN.id,
      entries: [{id: "em1", name: "Repeat(SIG)", side: "left", offset: 5.08, io: "bidirectional"}]});
    const mPort = SO.make("port", [10, 20], {text: "OUT", io: "bidirectional"});
    midN.items.push(mSym, mPort, sigH([mPort.x, mPort.y], SO.entryPoint(mSym, mSym.entries[0])));
    // Top sheet: Repeat(MID,1,2) with Repeat(OUT) connected via signal harness, and netlabels OUT1.SIG1.SCK .. OUT2.SIG2.SCK.
    const tSym = SO.make("sheetsymbol", [60, 20], {name: "Repeat(MID,1,2)", sheet: midN.id,
      entries: [{id: "et1", name: "Repeat(OUT)", side: "left", offset: 5.08, io: "bidirectional"}]});
    const epT = SO.entryPoint(tSym, tSym.entries[0]);
    const tRes = [];
    for (let i = 0; i < 4; i++) tRes.push(A.instantiate(pN, rD, [0, 60 + i * 20]));
    topN.items.push(tSym, sigH([epT[0] - 10, epT[1]], epT), ...tRes,
      ...stub(A.pins(tRes[0], rD, "schematic")[0].at, -5, "OUT1.SIG1.SCK"),
      ...stub(A.pins(tRes[1], rD, "schematic")[0].at, -5, "OUT1.SIG2.SCK"),
      ...stub(A.pins(tRes[2], rD, "schematic")[0].at, -5, "OUT2.SIG1.SCK"),
      ...stub(A.pins(tRes[3], rD, "schematic")[0].at, -5, "OUT2.SIG2.SCK"));
    const compN = H.compile(pN, {defs: defsFor(pN)});
    const topIN = compN.instances.find(i => i.doc.id === topN.id);
    const leafIs = compN.instances.filter(i => i.doc.id === leafN.id);
    assert.equal(leafIs.length, 4, "2x2 nested Repeat creates 4 leaf instances");
    const leafNets = leafIs.map(inst => pinNet(compN, inst, lRes, "1"));
    assert.equal(new Set(leafNets).size, 4, "all 4 leaf channels stay isolated");
    const topNets = tRes.map(r => pinNet(compN, topIN, r, "1"));
    assert.deepEqual(topNets, leafNets, "Top OUT{1,2}.SIG{1,2}.SCK connects to all 4 nested leaf channels");
    console.log("PASS Review 4 #5: nested Repeat() harness blocks propagate members upward");
  }

  // S3 #1: Repeat() harness upward-consumer sibling non-Repeat sheet entry, sibling Repeat(TX)<->Repeat(RX), and mixed nested subNet.
  {
    // 1a. Repeat(A,1,2) with Repeat(BUS) wired directly to a non-repeated sibling sheet symbol Collector (entry IN).
    const top1a = A.sheet("schematic", "TopRep1a"), ch1a = A.sheet("schematic", "ChRep1a"), col1a = A.sheet("schematic", "ColRep1a");
    const p1a = hierProj("RepToSibling", [top1a, ch1a, col1a], "hierarchical", [rD]);
    const chPort = SO.make("port", [10, 20], {text: "BUS", io: "bidirectional"});
    const chHc = SH.make("harnessconnector", [40, 20], {harnessType: "SPI", side: "left", entries: ["SCK", "MOSI"]});
    const chR = A.instantiate(p1a, rD, [90, 20]);
    ch1a.items.push(chPort, chHc, sigH([chPort.x, chPort.y], SH.pinPoint(chHc)), chR, ...wireToHC(chR, chHc));
    const colPort = SO.make("port", [10, 20], {text: "IN", io: "bidirectional"});
    const colHc = SH.make("harnessconnector", [40, 20], {harnessType: "SPI_COL", side: "left", entries: ["BUS1.SCK", "BUS2.SCK"]});
    const colR = A.instantiate(p1a, rD, [90, 20]);
    // Collector only exposes BUS1.SCK/BUS2.SCK via a second child sheet so Collector's own connector does not pre-seed Top's memberSet!
    const colLeaf = A.sheet("schematic", "ColLeaf1a");
    p1a.documents.push(colLeaf);
    col1a.items.push(colPort, SO.make("sheetsymbol", [60, 20], {name: "U_Leaf", sheet: colLeaf.id, entries: [{id: "ecl", name: "IN2", side: "left", offset: 5.08, io: "bidirectional"}]}));
    col1a.items.push(sigH([colPort.x, colPort.y], SO.entryPoint(col1a.items[1], col1a.items[1].entries[0])));
    const leafPort = SO.make("port", [10, 20], {text: "IN2", io: "bidirectional"});
    colLeaf.items.push(leafPort, colHc, sigH([leafPort.x, leafPort.y], SH.pinPoint(colHc)), colR, ...wireToHC(colR, colHc));
    const symA = SO.make("sheetsymbol", [20, 20], {name: "Repeat(A,1,2)", sheet: ch1a.id, entries: [{id: "e1a", name: "Repeat(BUS)", side: "right", offset: 5.08, io: "bidirectional"}]});
    const symCol = SO.make("sheetsymbol", [80, 20], {name: "U_Col", sheet: col1a.id, entries: [{id: "ec1a", name: "IN", side: "left", offset: 5.08, io: "bidirectional"}]});
    // Also test direct collector with NO entries pre-seeding BUS1.SCK: put netlabels BUS1.SCK / BUS2.SCK on Collector via connector on ColLeaf.
    top1a.items.push(symA, symCol, sigH(SO.entryPoint(symA, symA.entries[0]), SO.entryPoint(symCol, symCol.entries[0])));
    // Even simpler: ColPort -> nested connector entry or subsheet; check linkedMembers propagates Repeat(BUS) when only sibling non-Repeat sheet entry exists.
    const top1a2 = A.sheet("schematic", "TopRep1a2"), ch1a2 = A.sheet("schematic", "ChRep1a2"), col1a2 = A.sheet("schematic", "ColRep1a2");
    const p1a2 = hierProj("RepToSiblingDirect", [top1a2, ch1a2, col1a2], "hierarchical", [rD]);
    const chP2 = SO.make("port", [10, 20], {text: "BUS", io: "bidirectional"});
    const chH2 = SH.make("harnessconnector", [40, 20], {harnessType: "SPI", side: "left", entries: ["SCK", "MOSI"]});
    const chR2 = A.instantiate(p1a2, rD, [90, 20]);
    ch1a2.items.push(chP2, chH2, sigH([chP2.x, chP2.y], SH.pinPoint(chH2)), chR2, ...wireToHC(chR2, chH2));
    // Collector sheet has port IN wired to an outer harness connector with nested entry SUB (no local connector on IN itself!).
    const colP2 = SO.make("port", [10, 20], {text: "IN", io: "bidirectional"});
    const colOuter = SH.make("harnessconnector", [40, 20], {harnessType: "OUTER", side: "right", entries: [{name: "SUB", side: "left", offset: 2.54}]});
    const colUnpack = SH.make("harnessconnector", [90, 20], {harnessType: "OUTER", side: "left", entries: ["SUB.BUS1.SCK", "SUB.BUS2.SCK"]});
    const colR2 = A.instantiate(p1a2, rD, [140, 20]);
    col1a2.items.push(colP2, colOuter, colUnpack, colR2,
      sigH([colP2.x, colP2.y], SH.entryPoint(colOuter, colOuter.entries[0])),
      sigH(SH.pinPoint(colOuter), SH.pinPoint(colUnpack)), ...wireToHC(colR2, colUnpack));
    const symA2 = SO.make("sheetsymbol", [20, 20], {name: "Repeat(A,1,2)", sheet: ch1a2.id, entries: [{id: "e1a2", name: "Repeat(BUS)", side: "right", offset: 5.08, io: "bidirectional"}]});
    const symC2 = SO.make("sheetsymbol", [80, 20], {name: "U_Col", sheet: col1a2.id, entries: [{id: "ec1a2", name: "IN", side: "left", offset: 5.08, io: "bidirectional"}]});
    top1a2.items.push(symA2, symC2, sigH(SO.entryPoint(symA2, symA2.entries[0]), SO.entryPoint(symC2, symC2.entries[0])));
    const c1a2 = H.compile(p1a2, {defs: defsFor(p1a2)});
    const aIs = c1a2.instances.filter(i => i.doc.id === ch1a2.id), colI = c1a2.instances.find(i => i.doc.id === col1a2.id);
    assert.equal(pinNet(c1a2, aIs[0], chR2, "1"), pinNet(c1a2, colI, colR2, "1"), "Repeat(BUS) ch1 propagates into non-repeated sibling sheet entry IN");
    assert.equal(pinNet(c1a2, aIs[1], chR2, "1"), pinNet(c1a2, colI, colR2, "2"), "Repeat(BUS) ch2 propagates into non-repeated sibling sheet entry IN");
    assert.notEqual(pinNet(c1a2, aIs[0], chR2, "1"), pinNet(c1a2, aIs[1], chR2, "1"));

    // 1b. Sibling Repeat() sheet symbols wired directly on Top with different entry names: Repeat(TX) <-> Repeat(RX).
    const top1b = A.sheet("schematic", "TopRep1b"), src1b = A.sheet("schematic", "Src1b"), dst1b = A.sheet("schematic", "Dst1b");
    const p1b = hierProj("RepSiblingDiffNames", [top1b, src1b, dst1b], "hierarchical", [rD]);
    const sPort = SO.make("port", [10, 20], {text: "TX", io: "bidirectional"});
    const sHc = SH.make("harnessconnector", [40, 20], {harnessType: "SPI", side: "left", entries: ["SCK", "MOSI"]});
    const sR = A.instantiate(p1b, rD, [90, 20]);
    src1b.items.push(sPort, sHc, sigH([sPort.x, sPort.y], SH.pinPoint(sHc)), sR, ...wireToHC(sR, sHc));
    const dPort = SO.make("port", [10, 20], {text: "RX", io: "bidirectional"});
    const dHc = SH.make("harnessconnector", [40, 20], {harnessType: "SPI", side: "left", entries: ["SCK", "MOSI"]});
    const dR = A.instantiate(p1b, rD, [90, 20]);
    dst1b.items.push(dPort, dHc, sigH([dPort.x, dPort.y], SH.pinPoint(dHc)), dR, ...wireToHC(dR, dHc));
    const symTx1 = SO.make("sheetsymbol", [20, 20], {name: "Repeat(SRC,1,2)", sheet: src1b.id, entries: [{id: "etx1", name: "Repeat(TX)", side: "right", offset: 5.08, io: "bidirectional"}]});
    const symRx1 = SO.make("sheetsymbol", [80, 20], {name: "Repeat(DST,1,2)", sheet: dst1b.id, entries: [{id: "erx1", name: "Repeat(RX)", side: "left", offset: 5.08, io: "bidirectional"}]});
    // Second independent pair on the same Top sheet with the same Repeat(TX)/Repeat(RX) names must NOT short with pair 1.
    const symTx2 = SO.make("sheetsymbol", [20, 80], {name: "Repeat(SRC_B,1,2)", sheet: src1b.id, entries: [{id: "etx2", name: "Repeat(TX)", side: "right", offset: 5.08, io: "bidirectional"}]});
    const symRx2 = SO.make("sheetsymbol", [80, 80], {name: "Repeat(DST_B,1,2)", sheet: dst1b.id, entries: [{id: "erx2", name: "Repeat(RX)", side: "left", offset: 5.08, io: "bidirectional"}]});
    top1b.items.push(symTx1, symRx1, sigH(SO.entryPoint(symTx1, symTx1.entries[0]), SO.entryPoint(symRx1, symRx1.entries[0])),
      symTx2, symRx2, sigH(SO.entryPoint(symTx2, symTx2.entries[0]), SO.entryPoint(symRx2, symRx2.entries[0])));
    const c1b = H.compile(p1b, {defs: defsFor(p1b)});
    const srcA = c1b.instances.filter(i => i.symbol?.id === symTx1.id), dstA = c1b.instances.filter(i => i.symbol?.id === symRx1.id);
    const srcB = c1b.instances.filter(i => i.symbol?.id === symTx2.id), dstB = c1b.instances.filter(i => i.symbol?.id === symRx2.id);
    assert.equal(pinNet(c1b, srcA[0], sR, "1"), pinNet(c1b, dstA[0], dR, "1"), "Repeat(TX) ch0 connects to Repeat(RX) ch0 SCK");
    assert.equal(pinNet(c1b, srcA[1], sR, "1"), pinNet(c1b, dstA[1], dR, "1"), "Repeat(TX) ch1 connects to Repeat(RX) ch1 SCK");
    assert.equal(pinNet(c1b, srcA[0], sR, "2"), pinNet(c1b, dstA[0], dR, "2"), "Repeat(TX) ch0 connects to Repeat(RX) ch0 MOSI");
    assert.notEqual(pinNet(c1b, srcA[0], sR, "1"), pinNet(c1b, srcA[1], sR, "1"), "channel 0 and channel 1 stay isolated");
    assert.equal(pinNet(c1b, srcB[0], sR, "1"), pinNet(c1b, dstB[0], dR, "1"), "second pair ch0 connects");
    assert.notEqual(pinNet(c1b, srcA[0], sR, "1"), pinNet(c1b, srcB[0], sR, "1"), "independent signal harnesses stay isolated");

    // 1c. Mixed nested subNet: subNet has BOTH a local connector (LOCAL) AND a Repeat() sheet entry, fed into outer connector entry SUB.
    const top1c = A.sheet("schematic", "TopMix1c"), ch1c = A.sheet("schematic", "ChMix1c"), dst1c = A.sheet("schematic", "DstMix1c");
    const p1c = hierProj("MixedNestedSubNet", [top1c, ch1c, dst1c], "hierarchical", [rD]);
    const chP1c = SO.make("port", [10, 20], {text: "BUS", io: "bidirectional"});
    const chH1c = SH.make("harnessconnector", [40, 20], {harnessType: "SPI", side: "left", entries: ["SCK", "MOSI"]});
    const chR1c = A.instantiate(p1c, rD, [90, 20]);
    ch1c.items.push(chP1c, chH1c, sigH([chP1c.x, chP1c.y], SH.pinPoint(chH1c)), chR1c, ...wireToHC(chR1c, chH1c));
    // On Top: subNet joins local connector (LOCAL_A) + Repeat(CH,1,2) entry Repeat(BUS) -> outer connector nested entry SUB -> Dst sheet.
    const localSubHc = SH.make("harnessconnector", [0, 0], {harnessType: "SUB", side: "right", entries: ["LOCAL_A", "LOCAL_B"]});
    const localR = A.instantiate(p1c, rD, [-30, 0]);
    const repSym1c = SO.make("sheetsymbol", [0, 40], {name: "Repeat(CH,1,2)", sheet: ch1c.id, entries: [{id: "emix", name: "Repeat(BUS)", side: "right", offset: 5.08, io: "bidirectional"}]});
    const outerHc = SH.make("harnessconnector", [50, 20], {harnessType: "OUTER", side: "right", entries: [{name: "SUB", side: "left", offset: 2.54}]});
    const dstSym1c = SO.make("sheetsymbol", [100, 20], {name: "U_Dst", sheet: dst1c.id, entries: [{id: "edmix", name: "ALL", side: "left", offset: 5.08, io: "bidirectional"}]});
    const subEntryPt = SH.entryPoint(outerHc, outerHc.entries[0]);
    top1c.items.push(localSubHc, localR, ...wireToHC(localR, localSubHc), repSym1c, outerHc, dstSym1c,
      sigH(SH.pinPoint(localSubHc), subEntryPt),
      sigH(SO.entryPoint(repSym1c, repSym1c.entries[0]), subEntryPt),
      sigH(SH.pinPoint(outerHc), SO.entryPoint(dstSym1c, dstSym1c.entries[0])));
    const dstP1c = SO.make("port", [10, 20], {text: "ALL", io: "bidirectional"});
    const dstHc1c = SH.make("harnessconnector", [40, 20], {harnessType: "OUTER", side: "left", entries: ["SUB.LOCAL_A", "SUB.BUS1.SCK", "SUB.BUS2.SCK"]});
    const dstR1 = A.instantiate(p1c, rD, [100, 10]), dstR2 = A.instantiate(p1c, rD, [100, 40]);
    dst1c.items.push(dstP1c, dstHc1c, dstR1, dstR2, sigH([dstP1c.x, dstP1c.y], SH.pinPoint(dstHc1c)),
      wire(A.pins(dstR1, rD, "schematic")[0].at, SH.entryPoint(dstHc1c, dstHc1c.entries[0])),
      wire(A.pins(dstR1, rD, "schematic")[1].at, SH.entryPoint(dstHc1c, dstHc1c.entries[1])),
      wire(A.pins(dstR2, rD, "schematic")[0].at, SH.entryPoint(dstHc1c, dstHc1c.entries[2])));
    const c1c = H.compile(p1c, {defs: defsFor(p1c)});
    const topI1c = c1c.instances.find(i => i.doc.id === top1c.id), dstI1c = c1c.instances.find(i => i.doc.id === dst1c.id);
    const chIs1c = c1c.instances.filter(i => i.doc.id === ch1c.id);
    assert.equal(pinNet(c1c, topI1c, localR, "1"), pinNet(c1c, dstI1c, dstR1, "1"), "mixed nested subNet propagates local connector member");
    assert.equal(pinNet(c1c, chIs1c[0], chR1c, "1"), pinNet(c1c, dstI1c, dstR1, "2"), "mixed nested subNet propagates Repeat() ch1 member");
    assert.equal(pinNet(c1c, chIs1c[1], chR1c, "1"), pinNet(c1c, dstI1c, dstR2, "1"), "mixed nested subNet propagates Repeat() ch2 member");
    console.log("PASS S3 #1: sibling non-Repeat upward guard, sibling Repeat(TX)<->Repeat(RX), mixed nested subNet");
  }
}

console.log("hierarchy-subgroup-b: ALL CHECKS PASSED");
