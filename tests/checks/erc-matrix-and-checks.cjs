"use strict";
// Tests for #239 Items 14 & 15:
// - 16x16 ERC Connection Matrix with Ports and Sheet Entries (hierarchical + flat + custom overrides)
// - 6 new ERC checks: offGrid, unplacedGate, mismatchedPartParams, duplicatePinNumbers,
//   unconnectedSheetEntry, busSlice
// - Cross-subgroup hooks: per-violation No-ERC, compile-mask skip, live ERC cache parity.
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/records/design-query-record.js");
require("../../app/packages/schematic-authoring/sch-objects.js");
require("../../app/packages/schematic-authoring/sch-harness.js");
require("../../app/kernel/model/hierarchy.js");
require("../../app/packages/drc/rules.js");
require("../../app/kernel/records/project-rules.js");
require("../../app/packages/erc/erc.js");

const A = globalThis.Waffle;
const S = globalThis.WaffleSchObjects;
const E = globalThis.WaffleERC;
const PR = globalThis.WaffleProjectRules;

function makePinDef(id, name, pins, opts = {}) {
  return {
    id,
    name,
    prefix: opts.prefix || "U",
    symbol: {
      pins: pins.map(p => ({
        number: String(p.number),
        name: p.name || ("P" + p.number),
        x: p.x || 0,
        y: p.y || 0,
        len: p.len ?? 2.54,
        dir: p.dir ?? 0,
        electrical: p.electrical ?? 4,
        ...(p.part != null ? {part: p.part} : {}),
        ...(p.displayMode != null ? {displayMode: p.displayMode} : {}),
        ...(p.hidden ? {hidden: true} : {}),
      })),
      shapes: [],
    },
    ...(opts.units ? {unitCount: opts.units} : {}),
    ...(opts.footprint ? {footprint: opts.footprint} : {}),
  };
}

function makeProject(sheets, library) {
  const p = {
    format: "atrium",
    version: 1,
    name: "ERC Matrix & Checks Test",
    library,
    documents: sheets,
  };
  return p;
}

function sheet(id, name, items, extra = {}) {
  return {id, kind: "schematic", name, grid: 2.54, outline: [], notes: [], items, ...extra};
}

// ======================================================================
// 1. Item 14: 16x16 Connection Matrix (Pins, Sheet Entries, Ports)
// ======================================================================
{
  assert.equal(E.PIN_TYPES.length, 8, "PIN_TYPES keeps 8 pin types for backward compatibility");
  assert.equal(E.MATRIX_TYPES.length, 16, "MATRIX_TYPES has 16 entries (8 pins + 4 sheet entries + 4 ports)");
  const def = E.defaults().matrix;
  assert.equal(def["2,10"], "Error", "Output Pin vs Output Sheet Entry defaults to Error");
  assert.equal(def["2,12"], "Error", "Output Pin vs Input Port defaults to Error");
  assert.equal(def["14,14"], "Error", "Output Port vs Output Port defaults to Error");
  assert.equal(def["2,8"] || "No Report", "No Report", "Output Pin vs Input Sheet Entry defaults to No Report");
  assert.equal(def["0,12"] || "No Report", "No Report", "Input Port vs Input Pin defaults to No Report");
  assert.equal(def["0,10"] || "No Report", "No Report", "Output Sheet Entry vs Input Pin defaults to No Report");

  // 1a. Valid hierarchical design: Output Pin -> Input Sheet Entry -> (child) Input Port -> Input Pin
  // Must produce ZERO pinMatrix findings!
  const drvDef = makePinDef("d-drv", "DRV", [{number: "1", name: "OUT", x: 0, y: 0, electrical: 2}]); // Output
  const rcvDef = makePinDef("d-rcv", "RCV", [{number: "1", name: "IN", x: 0, y: 0, electrical: 0}]);  // Input
  const child = sheet("s-child", "Child", [
    S.make("port", [0, 0], {text: "SIG", io: "input"}),
    {id: "w-c1", kind: "wire", points: [[0, 0], [10.16, 0]]},
    {id: "p-rcv", kind: "part", def: "d-rcv", ref: "U2", value: "RCV", x: 10.16, y: 0, angle: 0},
  ]);
  const top = sheet("s-top", "Top", [
    {id: "p-drv", kind: "part", def: "d-drv", ref: "U1", value: "DRV", x: 0, y: 0, angle: 0},
    {id: "w-t1", kind: "wire", points: [[0, 0], [10.16, 0]]},
    S.make("sheetsymbol", [10.16, -5.08], {
      w: 15.24, h: 10.16, name: "U_Child", sheet: "s-child",
      entries: [{id: "e1", name: "SIG", side: "left", offset: 5.08, io: "input"}],
    }),
  ]);
  const proj = makeProject([top, child], [drvDef, rcvDef]);
  const res = E.run(proj, {settings: {...E.defaults(), scope: "hierarchical"}});
  assert.equal(res.messages.filter(f => f.check === "matrix").length, 0,
    "Valid Output Pin -> Input Sheet Entry -> Input Port -> Input Pin must have 0 pinMatrix errors: " + JSON.stringify(res.messages.filter(f => f.check === "matrix")));

  // 1b. Parent conflict: Output Pin driving an Output Sheet Entry -> pinMatrix Error
  top.items[2].entries[0].io = "output";
  const resBadEntry = E.run(proj, {settings: {...E.defaults(), scope: "hierarchical"}});
  const entryErrs = resBadEntry.messages.filter(f => f.check === "matrix");
  assert.ok(entryErrs.some(f => /Output Sheet Entry/.test(f.text) && /Output/.test(f.text)),
    "Output Pin connected to Output Sheet Entry must report pinMatrix error");
  top.items[2].entries[0].io = "input";

  // 1c. Child conflict: Output Pin driving an Input Port -> pinMatrix Error
  const childBad = sheet("s-child", "Child", [
    S.make("port", [0, 0], {text: "SIG", io: "input"}),
    {id: "w-c1", kind: "wire", points: [[0, 0], [10.16, 0]]},
    {id: "p-drv2", kind: "part", def: "d-drv", ref: "U3", value: "DRV", x: 10.16, y: 0, angle: 0},
  ]);
  const resBadPort = E.run(makeProject([top, childBad], [drvDef, rcvDef]), {settings: {...E.defaults(), scope: "hierarchical"}});
  assert.ok(resBadPort.messages.some(f => f.check === "matrix" && /Input Port/.test(f.text)),
    "Output Pin connected to Input Port must report pinMatrix error");

  // 1d. Flat cross-sheet Port <-> Port conflict: two Output Ports on the same net
  const f1 = sheet("s-f1", "S1", [S.make("port", [0, 0], {text: "CLK", io: "output"})]);
  const f2 = sheet("s-f2", "S2", [S.make("port", [0, 0], {text: "CLK", io: "output"})]);
  const resFlat = E.run(makeProject([f1, f2], []), {settings: {...E.defaults(), scope: "flat"}});
  assert.ok(resFlat.messages.some(f => f.check === "matrix" && /Output Port/.test(f.text)),
    "Two Output Ports on the same net in flat scope must report pinMatrix error");

  // 1e. Custom matrix override on Port/Sheet Entry cell persists via project.rules & validates
  PR.edit(proj, book => {
    book.list.push({
      id: A.id(),
      type: "ercPinMatrix",
      name: "Custom Matrix",
      enabled: true,
      priority: 1,
      where: "schematic",
      scope: WaffleDesignQueryRecord.selector("all"),
      matrix: {"0,12": "warning"}, // Input Pin vs Input Port -> Warning
    });
  });
  A.validate(proj);
  const cfgFromRules = PR.erc(proj);
  assert.equal(cfgFromRules.matrix["0,12"], "Warning", "Custom 16x16 matrix entry round-trips through project.rules");
  const resCustom = E.run(proj, {settings: {...E.defaults(), ...cfgFromRules, scope: "hierarchical"}});
  assert.ok(resCustom.messages.some(f => f.check === "matrix" && f.class === "Warning" && /Input Port/.test(f.text)),
    "Custom Input Pin vs Input Port Warning rule fires on child sheet");
}

// ======================================================================
// 2. Item 15: 6 New ERC Checks
// ======================================================================

// 2a. offGrid (checks snap grid doc.grid ?? 1.27, NOT capture radius doc.electricalGrid)
{
  const rDef = makePinDef("d-r", "R", [{number: "1", x: 0, y: 0}, {number: "2", x: 5.08, y: 0}], {prefix: "R"});
  const s = sheet("s-grid", "GridSheet", [
    {id: "p1", kind: "part", def: "d-r", ref: "R1", value: "10k", x: 1.0, y: 0, angle: 0}, // off 2.54 grid
    {id: "w1", kind: "wire", points: [[2.54, 0], [5.08, 0.5]]}, // second vertex off grid
    {id: "nl1", kind: "netlabel", x: 2.54, y: 0, text: "A"},
  ]);
  const res = E.run(makeProject([s], [rDef]));
  const og = res.messages.filter(f => f.check === "offGrid");
  assert.ok(og.length >= 2, "offGrid reports off-grid part and off-grid wire vertex");
  // Standard sheet (grid 1.27mm, electricalGrid capture radius 1.016mm): on-grid items pass, 1.016mm is off-grid!
  const sStd = sheet("s-grid2", "StdGrid", [
    {id: "p2", kind: "part", def: "d-r", ref: "R2", value: "10k", x: 1.27, y: 2.54, angle: 0},
    {id: "w2", kind: "wire", points: [[1.27, 2.54], [6.35, 2.54]]},
    {id: "nl2", kind: "netlabel", x: 2.54, y: 2.54, text: "OK"},
  ], {grid: 1.27, electricalGrid: 1.016});
  assert.equal(E.run(makeProject([sStd], [rDef])).messages.filter(f => f.check === "offGrid").length, 0,
    "offGrid passes standard 1.27/2.54mm items even when doc.electricalGrid is 1.016mm");
  sStd.items.push({id: "nl-cap", kind: "netlabel", x: 1.016, y: 0, text: "OFF_CAP"});
  assert.equal(E.run(makeProject([sStd], [rDef])).messages.filter(f => f.check === "offGrid").length, 1,
    "offGrid flags item at electricalGrid capture radius 1.016mm because it is off the 1.27mm snap grid");
}

// 2b. unplacedGate vs missingPowerGate
{
  const opDef = makePinDef("d-op", "DualOpAmp", [
    {number: "1", name: "OUTA", x: 0, y: 0, electrical: 2, part: 1},
    {number: "2", name: "INA-", x: 0, y: 2.54, electrical: 0, part: 1},
    {number: "5", name: "OUTB", x: 0, y: 0, electrical: 2, part: 2},
    {number: "6", name: "INB-", x: 0, y: 2.54, electrical: 0, part: 2},
    {number: "8", name: "VCC", x: 0, y: 0, electrical: 7, part: 3},
    {number: "4", name: "GND", x: 0, y: 2.54, electrical: 7, part: 3},
  ], {units: 3});
  const s = sheet("s-gate", "Gates", [
    {id: "u1a", kind: "part", def: "d-op", ref: "U1", unit: 1, value: "LM358", x: 0, y: 0, angle: 0},
  ]);
  const res = E.run(makeProject([s], [opDef]));
  const ug = res.messages.filter(f => f.check === "unplacedGate");
  const pg = res.messages.filter(f => f.check === "missingPowerGate");
  assert.equal(ug.length, 1, "unplacedGate reports missing signal gate B only (not power gate C)");
  assert.match(ug[0].text, /Gate B of U1/);
  assert.equal(pg.length, 1, "missingPowerGate still reports power gate C");

  // Place gate B and C -> both clear
  s.items.push(
    {id: "u1b", kind: "part", def: "d-op", ref: "U1", unit: 2, value: "LM358", x: 25.4, y: 0, angle: 0},
    {id: "u1c", kind: "part", def: "d-op", ref: "U1", unit: 3, value: "LM358", x: 50.8, y: 0, angle: 0}
  );
  const res2 = E.run(makeProject([s], [opDef]));
  assert.equal(res2.messages.filter(f => f.check === "unplacedGate").length, 0);
  assert.equal(res2.messages.filter(f => f.check === "missingPowerGate").length, 0);
}

// 2c. mismatchedPartParams
{
  const opDef = makePinDef("d-op2", "DualOpAmp", [
    {number: "1", x: 0, y: 0, part: 1},
    {number: "5", x: 0, y: 0, part: 2},
  ], {units: 2});
  const s = sheet("s-mp", "MultiParams", [
    {id: "g1", kind: "part", def: "d-op2", ref: "U1", unit: 1, value: "LM358", footprintName: "SOIC-8", parameters: {MPN: "LM358DR"}, x: 0, y: 0},
    {id: "g2", kind: "part", def: "d-op2", ref: "U1", unit: 2, value: "TL072", footprintName: "DIP-8", parameters: {MPN: "TL072IP"}, x: 25.4, y: 0},
  ]);
  const res = E.run(makeProject([s], [opDef]));
  const mm = res.messages.filter(f => f.check === "mismatchedPartParams");
  assert.equal(mm.length, 3, "mismatchedPartParams flags differing Comment, Footprint, and MPN across U1 gates");
  assert.ok(mm.some(f => /Comment/i.test(f.text)));
  assert.ok(mm.some(f => /Footprint/i.test(f.text)));
  assert.ok(mm.some(f => /MPN/.test(f.text)));

  // Align gate 2 -> clears
  s.items[1].value = "LM358";
  s.items[1].footprintName = "SOIC-8";
  s.items[1].parameters = {MPN: "LM358DR"};
  assert.equal(E.run(makeProject([s], [opDef])).messages.filter(f => f.check === "mismatchedPartParams").length, 0);
}

// 2d. duplicatePinNumbers (and alternate displayMode must NOT false-positive)
{
  const badDef = makePinDef("d-dup", "BadIC", [
    {number: "1", name: "A", x: 0, y: 0},
    {number: "1", name: "B", x: 0, y: 2.54},
  ]);
  const altDef = makePinDef("d-alt", "AltIC", [
    {number: "1", name: "A", x: 0, y: 0, displayMode: 0},
    {number: "1", name: "A_ALT", x: 0, y: 0, displayMode: 1},
  ]);
  const s = sheet("s-dup", "DupPins", [
    {id: "p-bad", kind: "part", def: "d-dup", ref: "U1", value: "BadIC", x: 0, y: 0},
    {id: "p-alt", kind: "part", def: "d-alt", ref: "U2", value: "AltIC", x: 25.4, y: 0},
  ]);
  const res = E.run(makeProject([s], [badDef, altDef]));
  const dups = res.messages.filter(f => f.check === "duplicatePinNumbers");
  assert.equal(dups.length, 1, "duplicatePinNumbers fires on U1 only, not alternate displayMode on U2");
  assert.equal(dups[0].class, "Error");
  assert.match(dups[0].text, /U1.*pin number.*1/i);
}

// 2e. unconnectedSheetEntry
{
  const child = sheet("s-ch", "Child", [S.make("port", [0, 0], {text: "SIG", io: "input"})]);
  const parent = sheet("s-par", "Parent", [
    S.make("sheetsymbol", [10.16, 10.16], {
      w: 15.24, h: 10.16, name: "U_Ch", sheet: "s-ch",
      entries: [{id: "e1", name: "SIG", side: "left", offset: 5.08, io: "input"}],
    }),
  ]);
  const res = E.run(makeProject([parent, child], []));
  assert.equal(res.messages.filter(f => f.check === "unconnectedSheetEntry").length, 1,
    "Unwired parent sheet entry triggers unconnectedSheetEntry");

  // Connecting a wire clears it
  parent.items.push({id: "w-e", kind: "wire", points: [[0, 15.24], [10.16, 15.24]]});
  assert.equal(E.run(makeProject([parent, child], [])).messages.filter(f => f.check === "unconnectedSheetEntry").length, 0);

  // Signal harness sheet entry: unconnected triggers unconnectedSheetEntry; attached to signalharness clears it!
  const SH = globalThis.WaffleSchHarness;
  const hChild = sheet("s-hch", "HChild", [S.make("port", [0, 0], {text: "SPI_BUS", io: "bidirectional", harnessType: "SPI"})]);
  const hSym = S.make("sheetsymbol", [50.8, 10.16], {
    w: 15.24, h: 10.16, name: "U_HCh", sheet: "s-hch",
    entries: [{id: "he1", name: "SPI_BUS", side: "left", offset: 5.08, io: "bidirectional", harnessType: "SPI"}],
  });
  const hParent = sheet("s-hpar", "HParent", [hSym]);
  assert.equal(E.run(makeProject([hParent, hChild], [])).messages.filter(f => f.check === "unconnectedSheetEntry").length, 1,
    "Unconnected harness sheet entry triggers unconnectedSheetEntry");
  const hc = SH.make("harnessconnector", [10.16, 10.16], {harnessType: "SPI", side: "right", entries: ["SCK", "MOSI"]});
  const sh = SH.make("signalharness", [0, 0], {points: [SH.pinPoint(hc), S.entryPoint(hSym, hSym.entries[0])]});
  hParent.items.push(hc, sh);
  assert.equal(E.run(makeProject([hParent, hChild], [])).messages.filter(f => f.check === "unconnectedSheetEntry").length, 0,
    "Harness sheet entry connected via signalharness does NOT trigger unconnectedSheetEntry");
}

// 2f. busSlice (malformed syntax, out-of-range tap, valid sub-slice vs invalid sub-slice, sheet-entry↔port slice mismatch)
{
  const busChild = sheet("s-bch", "BusChild", [
    S.make("port", [0, 0], {text: "D[0..3]", io: "input"}), // narrower than parent entry D[0..7]
  ]);
  const busTop = sheet("s-btop", "BusTop", [
    S.make("bus", [0, 0], {points: [[0, 0], [25.4, 0]]}),
    {id: "bl1", kind: "netlabel", x: 2.54, y: 0, text: "D[0..7]"},
    // Valid tap D3
    S.make("busentry", [5.08, 2.54], {angle: 0}), // (5.08,2.54) -> (7.62,0) on bus
    {id: "w-ok", kind: "wire", points: [[5.08, 2.54], [5.08, 7.62]]},
    {id: "nl-ok", kind: "netlabel", x: 5.08, y: 7.62, text: "D3"},
    // Out-of-range tap D12
    S.make("busentry", [12.7, 2.54], {angle: 0}), // (12.7,2.54) -> (15.24,0) on bus
    {id: "w-bad", kind: "wire", points: [[12.7, 2.54], [12.7, 7.62]]},
    {id: "nl-bad", kind: "netlabel", x: 12.7, y: 7.62, text: "D12"},
    // Valid same-base sub-slice D[0..3] on D[0..7] -> allowed
    {id: "bl-sub-ok", kind: "netlabel", x: 17.78, y: 0, text: "D[0..3]"},
    // Out-of-range same-base sub-slice D[4..9] on D[0..7] -> busSlice Warning
    {id: "bl-sub-bad", kind: "netlabel", x: 20.32, y: 0, text: "D[4..9]"},
    // Malformed bus syntax label
    {id: "nl-mal", kind: "netlabel", x: 0, y: 12.7, text: "ADDR[0.."},
    // Sheet symbol with D[0..7] entry wired to bus, child port has D[0..3]
    S.make("sheetsymbol", [25.4, -5.08], {
      w: 15.24, h: 10.16, name: "U_Bus", sheet: "s-bch",
      entries: [{id: "be1", name: "D[0..7]", side: "left", offset: 5.08, io: "input"}],
    }),
  ]);
  const res = E.run(makeProject([busTop, busChild], []));
  const bs = res.messages.filter(f => f.check === "busSlice");
  assert.ok(bs.some(f => /D12/.test(f.text)), "Out-of-range bus tap D12 flagged: " + JSON.stringify(bs));
  assert.ok(!bs.some(f => /\bD3\b/.test(f.text)), "Valid bus tap D3 must NOT be flagged");
  assert.ok(bs.some(f => /D\[4\.\.9\]/.test(f.text)), "Out-of-range sub-slice D[4..9] flagged: " + JSON.stringify(bs));
  assert.ok(!bs.some(f => f.objectId === "bl-sub-ok"), "Valid sub-slice D[0..3] on D[0..7] must NOT be flagged");
  assert.ok(bs.some(f => /ADDR\[0\.\./.test(f.text)), "Malformed bus syntax ADDR[0.. flagged");
  assert.ok(res.messages.some(f => f.check === "busWidth" && /D\[0\.\.7\]/.test(f.text) && /D\[0\.\.3\]/.test(f.text)),
    "Sheet entry D[0..7] vs child port D[0..3] width mismatch flagged by busWidth");
}

// ======================================================================
// 3. Per-violation No-ERC + Live Cache Parity
// ======================================================================
{
  const inDef = makePinDef("d-in", "IN", [{number: "1", name: "IN", x: 0, y: 0, electrical: 0}]);
  const s = sheet("s-noerc", "NoErc", [
    {id: "p1", kind: "part", def: "d-in", ref: "U1", value: "IN", x: 0, y: 0},
    {id: "w1", kind: "wire", points: [[0, 0], [5.08, 0]]},
    {id: "nl1", kind: "netlabel", x: 5.08, y: 0, text: "FLOAT_NET"},
    {id: "ne1", kind: "noerc", x: 0, y: 0, checks: ["noDriver"]},
  ]);
  const proj = makeProject([s], [inDef]);
  const res = E.run(proj);
  assert.equal(res.messages.filter(f => f.check === "noDriver").length, 0,
    "Per-violation No-ERC suppresses noDriver");
  assert.ok(res.messages.some(f => f.check === "singlePinNets"),
    "Per-violation No-ERC with checks:['noDriver'] does NOT suppress singlePinNets");

  // Live cache parity (E.steps with cache === E.check without cache)
  const cache = new Map();
  let it = E.steps(proj, {cache}), step;
  while (!(step = it.next()).done) {}
  assert.deepEqual(
    step.value.messages.map(f => [f.check, f.class, f.text]).sort(),
    res.messages.map(f => [f.check, f.class, f.text]).sort(),
    "Cached E.steps matches uncached E.check"
  );
}

// ======================================================================
// 4. Regressions: explicitly wired hidden power pin + default 2.54mm offGrid
// ======================================================================
{
  // 4a. Explicitly wired hidden power pin (wired to AGND) must NOT be shorted to implicit GND or fire multipleNames
  const prevImplicit = A.implicitPowerNet;
  A.implicitPowerNet = pin => (pin.hidden && pin.electrical === 7 ? pin.name : null);
  try {
    const icDef = makePinDef("d-hp", "IC", [
      {number: "1", name: "GND", x: 0, y: 0, electrical: 7, hidden: true},
      {number: "2", name: "VCC", x: 5.08, y: 0, electrical: 7, hidden: true},
    ]);
    const s = sheet("s-hp", "HiddenPwr", [
      {id: "p1", kind: "part", def: "d-hp", ref: "U1", value: "IC", x: 0, y: 0},
      {id: "w-agnd", kind: "wire", points: [[0, 0], [-5.08, 0]]},
      {id: "nl-agnd", kind: "netlabel", x: -5.08, y: 0, text: "AGND"},
    ]);
    const g = E.graph(s, new Map([[icDef.id, icDef]]));
    assert.equal(g.byPin.get("p1/1"), "AGND", "Explicitly wired hidden power pin keeps AGND");
    assert.equal(g.byPin.get("p1/2"), "VCC", "Unwired hidden power pin takes implicit VCC");
    const res = E.run(makeProject([s], [icDef]));
    assert.equal(res.messages.filter(m => m.check === "multipleNames").length, 0,
      "Explicitly wired hidden power pin must not fire multipleNames");
  } finally {
    if (prevImplicit === undefined) delete A.implicitPowerNet; else A.implicitPowerNet = prevImplicit;
  }

  // 4b. Schematic without doc.grid defaults to 1.27mm for offGrid (never silently skipped)
  const sNoGrid = {
    id: "s-nogrid", kind: "schematic", name: "NoGrid", outline: [], notes: [],
    items: [
      {id: "nl-on", kind: "netlabel", x: 1.27, y: 0, text: "ON"},
      {id: "nl-off", kind: "netlabel", x: 1.0, y: 0, text: "OFF"},
    ],
  };
  const resNoGrid = E.run(makeProject([sNoGrid], []));
  const ogNoGrid = resNoGrid.messages.filter(m => m.check === "offGrid");
  assert.equal(ogNoGrid.length, 1,
    "Schematic without doc.grid falls back to 1.27mm: passes 1.27 and flags 1.0");
  assert.equal(ogNoGrid[0].objectId, "nl-off");
}

console.log("PASS erc-matrix-and-checks: 16x16 matrix (ports & sheet entries), 6 new checks, per-violation No-ERC, cache parity");
