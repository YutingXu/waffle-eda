"use strict";
// Tests for #239 Items 14 & 15:
// - 16x16 ERC Connection Matrix with Ports and Sheet Entries (hierarchical + flat + custom overrides)
// - 6 new ERC checks: offGrid, unplacedGate, mismatchedPartParams, duplicatePinNumbers,
//   unconnectedSheetEntry, busSlice (incl. descending D[7..0] & No Report overrides)
// - Cross-subgroup hooks: per-violation No-ERC, hidden power pins, live ERC cache parity.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "design-query-record", "sch-objects", "sch-harness", "hierarchy", "rules", "project-rules", "erc"])
  require(appFile(m + ".js"));

const A = Waffle, S = WaffleSchObjects, SH = WaffleSchHarness, E = WaffleERC, PR = WaffleProjectRules;
const wire = (id, ...points) => ({id, kind: "wire", points});
const nl = (id, x, y, text) => ({id, kind: "netlabel", x, y, text});
const part = (id, def, ref, x, y, extra) => ({id, kind: "part", def, ref, value: ref, x, y, angle: 0, ...extra});
const sheet = (id, name, items, extra = {}) => ({id, kind: "schematic", name, grid: 2.54, outline: [], notes: [], items, ...extra});
const makeProject = (documents, library = []) => ({format: "atrium", version: 1, name: "ERC Test", library, documents});
const makePinDef = (id, name, pins, opts = {}) => ({
  id, name, prefix: opts.prefix || "U",
  symbol: {
    pins: pins.map(p => ({number: String(p.number), name: p.name || ("P" + p.number), x: p.x || 0, y: p.y || 0, len: p.len ?? 2.54, dir: p.dir ?? 0, electrical: p.electrical ?? 4, ...p})),
    shapes: []
  },
  ...(opts.units ? {unitCount: opts.units} : {})
});
const byCheck = (res, chk) => res.messages.filter(f => f.check === chk);

// ======================================================================
// 1. Item 14: 16x16 Connection Matrix (Pins, Sheet Entries, Ports)
// ======================================================================
{
  assert.deepEqual([E.PIN_TYPES.length, E.MATRIX_TYPES.length], [8, 16]);
  const drvDef = makePinDef("d-drv", "DRV", [{number: "1", name: "OUT", electrical: 2}]);
  const rcvDef = makePinDef("d-rcv", "RCV", [{number: "1", name: "IN", electrical: 0}]);
  const child = sheet("s-child", "Child", [
    S.make("port", [0, 0], {text: "SIG", io: "input"}),
    wire("w-c1", [0, 0], [10.16, 0]),
    part("p-rcv", "d-rcv", "U2", 10.16, 0, {value: "RCV"})
  ]);
  const top = sheet("s-top", "Top", [
    part("p-drv", "d-drv", "U1", 0, 0, {value: "DRV"}),
    wire("w-t1", [0, 0], [10.16, 0]),
    S.make("sheetsymbol", [10.16, -5.08], {w: 15.24, h: 10.16, name: "U_Child", sheet: "s-child", entries: [{id: "e1", name: "SIG", side: "left", offset: 5.08, io: "input"}]})
  ]);
  const proj = makeProject([top, child], [drvDef, rcvDef]);
  const hierOpts = {settings: {...E.defaults(), scope: "hierarchical"}};

  // 1a. Valid Output Pin -> Input Sheet Entry -> Input Port -> Input Pin
  assert.equal(byCheck(E.run(proj, hierOpts), "matrix").length, 0);

  // 1b. Parent conflict: Output Pin -> Output Sheet Entry
  top.items[2].entries[0].io = "output";
  assert.ok(byCheck(E.run(proj, hierOpts), "matrix").some(f => /Output Sheet Entry/.test(f.text) && /Output/.test(f.text)));
  top.items[2].entries[0].io = "input";

  // 1c. Child conflict: Output Pin -> Input Port (mutate child part def in place)
  child.items[2].def = "d-drv";
  assert.ok(byCheck(E.run(proj, hierOpts), "matrix").some(f => /Input Port/.test(f.text)));
  child.items[2].def = "d-rcv";

  // 1d. Flat cross-sheet Port <-> Port conflict: two Output Ports
  const resFlat = E.run(makeProject([
    sheet("s-f1", "S1", [S.make("port", [0, 0], {text: "CLK", io: "output"})]),
    sheet("s-f2", "S2", [S.make("port", [0, 0], {text: "CLK", io: "output"})])
  ]), {settings: {...E.defaults(), scope: "flat"}});
  assert.ok(byCheck(resFlat, "matrix").some(f => /Output Port/.test(f.text)));

  // 1e. Custom matrix override persists via E.save + project.rules & fires
  const custom = E.defaults();
  custom.scope = "hierarchical";
  custom.matrix["0,12"] = "Warning"; // Input Pin vs Input Port -> Warning
  E.save(proj, custom);
  A.validate(proj);
  assert.equal(PR.erc(proj).matrix["0,12"], "Warning");
  assert.ok(byCheck(E.run(proj), "matrix").some(f => f.class === "Warning" && /Input Port/.test(f.text)));
}

// ======================================================================
// 2. Item 15: 6 New ERC Checks + No Report overrides
// ======================================================================

// 2a. offGrid (snap grid doc.grid ?? 1.27, NOT capture radius doc.electricalGrid)
{
  const rDef = makePinDef("d-r", "R", [{number: "1"}, {number: "2", x: 5.08}], {prefix: "R"});
  const s = sheet("s-grid", "GridSheet", [
    part("p1", "d-r", "R1", 1.0, 0), wire("w1", [2.54, 0], [5.08, 0.5]), nl("nl1", 2.54, 0, "A")
  ]);
  const p = makeProject([s], [rDef]);
  assert.ok(byCheck(E.run(p), "offGrid").length >= 2);
  assert.equal(byCheck(E.run(p, {settings: {...E.defaults(), checks: {...E.defaults().checks, offGrid: "No Report"}}}), "offGrid").length, 0);

  const sStd = sheet("s-grid2", "StdGrid", [
    part("p2", "d-r", "R2", 1.27, 2.54), wire("w2", [1.27, 2.54], [6.35, 2.54]), nl("nl2", 2.54, 2.54, "OK")
  ], {grid: 1.27, electricalGrid: 1.016});
  assert.equal(byCheck(E.run(makeProject([sStd], [rDef])), "offGrid").length, 0);
  sStd.items.push(nl("nl-cap", 1.016, 0, "OFF_CAP"));
  assert.equal(byCheck(E.run(makeProject([sStd], [rDef])), "offGrid").length, 1);

  // Missing doc.grid defaults to 1.27mm (passes 1.27, flags 1.0)
  const sNoGrid = {id: "s-ng", kind: "schematic", name: "NoGrid", outline: [], notes: [], items: [nl("nl-on", 1.27, 0, "ON"), nl("nl-off", 1.0, 0, "OFF")]};
  const og = byCheck(E.run(makeProject([sNoGrid])), "offGrid");
  assert.deepEqual(og.map(f => f.objectId), ["nl-off"]);

  // Cycling G to 100 mil (2.54 mm) does not falsely flag standard 50 mil (1.27 mm) objects as off-grid.
  const sCoarse = sheet("s-coarse", "CoarseGrid", [
    part("p3", "d-r", "R3", 1.27, 2.54), nl("nl-50", 1.27, 0, "OK50"), nl("nl-bad", 1.0, 0, "BAD")
  ], {grid: 2.54});
  assert.deepEqual(byCheck(E.run(makeProject([sCoarse], [rDef])), "offGrid").map(f => f.objectId), ["nl-bad"]);

  // Custom metric grids (> 1.27 mm, e.g. 2.0 mm / 2.5 mm) keep their own pitch and do not falsely flag on-grid objects.
  const sMetric = sheet("s-metric", "MetricGrid", [
    nl("nl-2mm", 2.0, 4.0, "OK2"), nl("nl-off2", 1.27, 0, "OFF2")
  ], {grid: 2.0});
  assert.deepEqual(byCheck(E.run(makeProject([sMetric])), "offGrid").map(f => f.objectId), ["nl-off2"]);
}

// 2b. unplacedGate vs missingPowerGate & 2c. mismatchedPartParams
{
  const opDef = makePinDef("d-op", "DualOpAmp", [
    {number: "1", name: "OUTA", electrical: 2, part: 1}, {number: "2", name: "INA-", y: 2.54, electrical: 0, part: 1},
    {number: "5", name: "OUTB", electrical: 2, part: 2}, {number: "6", name: "INB-", y: 2.54, electrical: 0, part: 2},
    {number: "8", name: "VCC", electrical: 7, part: 3}, {number: "4", name: "GND", y: 2.54, electrical: 7, part: 3}
  ], {units: 3});
  const s = sheet("s-gate", "Gates", [part("u1a", "d-op", "U1", 0, 0, {unit: 1, value: "LM358", footprintName: "SOIC-8", parameters: {MPN: "LM358DR"}})]);
  const p = makeProject([s], [opDef]);
  const r1 = E.run(p);
  assert.equal(byCheck(r1, "unplacedGate").length, 1);
  assert.match(byCheck(r1, "unplacedGate")[0].text, /Gate B of U1/);
  assert.equal(byCheck(r1, "missingPowerGate").length, 1);
  assert.equal(byCheck(E.run(p, {settings: {...E.defaults(), checks: {...E.defaults().checks, unplacedGate: "No Report"}}}), "unplacedGate").length, 0);

  // Place mismatched gate B and power gate C -> unplacedGate/missingPowerGate clear, mismatchedPartParams fires (Comment, Footprint, MPN)
  const gB = part("u1b", "d-op", "U1", 25.4, 0, {unit: 2, value: "TL072", footprintName: "DIP-8", parameters: {MPN: "TL072IP"}});
  s.items.push(gB, part("u1c", "d-op", "U1", 50.8, 0, {unit: 3, value: "LM358", footprintName: "SOIC-8", parameters: {MPN: "LM358DR"}}));
  const r2 = E.run(p);
  assert.deepEqual([byCheck(r2, "unplacedGate").length, byCheck(r2, "missingPowerGate").length], [0, 0]);
  const mm = byCheck(r2, "mismatchedPartParams");
  assert.equal(mm.length, 3);
  assert.ok([/Comment/i, /Footprint/i, /MPN/].every(re => mm.some(f => re.test(f.text))));
  assert.equal(byCheck(E.run(p, {settings: {...E.defaults(), checks: {...E.defaults().checks, mismatchedPartParams: "No Report"}}}), "mismatchedPartParams").length, 0);

  Object.assign(gB, {value: "LM358", footprintName: "SOIC-8", parameters: {MPN: "LM358DR"}});
  assert.equal(byCheck(E.run(p), "mismatchedPartParams").length, 0);
}

// 2d. duplicatePinNumbers (alternate displayMode must NOT false-positive)
{
  const badDef = makePinDef("d-dup", "BadIC", [{number: "1", name: "A"}, {number: "1", name: "B", y: 2.54}]);
  const altDef = makePinDef("d-alt", "AltIC", [{number: "1", name: "A", displayMode: 0}, {number: "1", name: "A_ALT", displayMode: 1}]);
  const p = makeProject([sheet("s-dup", "DupPins", [part("p-bad", "d-dup", "U1", 0, 0), part("p-alt", "d-alt", "U2", 25.4, 0)])], [badDef, altDef]);
  const dups = byCheck(E.run(p), "duplicatePinNumbers");
  assert.equal(dups.length, 1);
  assert.equal(dups[0].class, "Error");
  assert.match(dups[0].text, /U1.*pin number.*1/i);
  assert.equal(byCheck(E.run(p, {settings: {...E.defaults(), checks: {...E.defaults().checks, duplicatePinNumbers: "No Report"}}}), "duplicatePinNumbers").length, 0);
}

// 2e. unconnectedSheetEntry (plain wire & signal harness)
{
  const child = sheet("s-ch", "Child", [S.make("port", [0, 0], {text: "SIG", io: "input"})]);
  const parent = sheet("s-par", "Parent", [S.make("sheetsymbol", [10.16, 10.16], {w: 15.24, h: 10.16, name: "U_Ch", sheet: "s-ch", entries: [{id: "e1", name: "SIG", side: "left", offset: 5.08, io: "input"}]})]);
  const p = makeProject([parent, child]);
  assert.equal(byCheck(E.run(p), "unconnectedSheetEntry").length, 1);
  assert.equal(byCheck(E.run(p, {settings: {...E.defaults(), checks: {...E.defaults().checks, unconnectedSheetEntry: "No Report"}}}), "unconnectedSheetEntry").length, 0);
  parent.items.push(wire("w-e", [0, 15.24], [10.16, 15.24]));
  assert.equal(byCheck(E.run(p), "unconnectedSheetEntry").length, 0);

  const hChild = sheet("s-hch", "HChild", [S.make("port", [0, 0], {text: "SPI_BUS", io: "bidirectional", harnessType: "SPI"})]);
  const hSym = S.make("sheetsymbol", [50.8, 10.16], {w: 15.24, h: 10.16, name: "U_HCh", sheet: "s-hch", entries: [{id: "he1", name: "SPI_BUS", side: "left", offset: 5.08, io: "bidirectional", harnessType: "SPI"}]});
  const hParent = sheet("s-hpar", "HParent", [hSym]);
  assert.equal(byCheck(E.run(makeProject([hParent, hChild])), "unconnectedSheetEntry").length, 1);
  const hc = SH.make("harnessconnector", [10.16, 10.16], {harnessType: "SPI", side: "right", entries: ["SCK", "MOSI"]});
  hParent.items.push(hc, SH.make("signalharness", [0, 0], {points: [SH.pinPoint(hc), S.entryPoint(hSym, hSym.entries[0])]}));
  assert.equal(byCheck(E.run(makeProject([hParent, hChild])), "unconnectedSheetEntry").length, 0);
}

// 2f. busSlice (ascending & descending D[7..0], taps, sub-slices, malformed syntax, sheet-entry mismatch)
{
  const busChild = sheet("s-bch", "BusChild", [S.make("port", [0, 0], {text: "D[0..3]", io: "input"})]);
  const busTop = sheet("s-btop", "BusTop", [
    S.make("bus", [0, 0], {points: [[0, 0], [25.4, 0]]}), nl("bl1", 2.54, 0, "D[7..0]"),
    S.make("busentry", [5.08, 2.54], {angle: 0}), wire("w-ok", [5.08, 2.54], [5.08, 7.62]), nl("nl-ok", 5.08, 7.62, "D3"),
    S.make("busentry", [12.7, 2.54], {angle: 0}), wire("w-bad", [12.7, 2.54], [12.7, 7.62]), nl("nl-bad", 12.7, 7.62, "D12"),
    nl("bl-sub-ok", 17.78, 0, "D[3..0]"), nl("bl-sub-bad", 20.32, 0, "D[9..4]"), nl("nl-mal", 0, 12.7, "ADDR[0.."),
    S.make("sheetsymbol", [25.4, -5.08], {w: 15.24, h: 10.16, name: "U_Bus", sheet: "s-bch", entries: [{id: "be1", name: "D[7..0]", side: "left", offset: 5.08, io: "input"}]})
  ]);
  const p = makeProject([busTop, busChild]);
  const res = E.run(p);
  const bs = byCheck(res, "busSlice");
  assert.ok(bs.some(f => /D12/.test(f.text)) && !bs.some(f => /\bD3\b/.test(f.text)));
  assert.ok(bs.some(f => /D\[9\.\.4\]/.test(f.text)) && !bs.some(f => f.objectId === "bl-sub-ok"));
  assert.ok(bs.some(f => /ADDR\[0\.\./.test(f.text)));
  assert.ok(byCheck(res, "busWidth").some(f => /D\[7\.\.0\]/.test(f.text) && /D\[0\.\.3\]/.test(f.text)));
  assert.equal(byCheck(E.run(p, {settings: {...E.defaults(), checks: {...E.defaults().checks, busSlice: "No Report"}}}), "busSlice").length, 0);
}

// ======================================================================
// 3. Per-violation No-ERC (noDriver, offGrid, floatingInputs, generic) + Live Cache Parity
// ======================================================================
{
  const inDef = makePinDef("d-in", "IN", [{number: "1", name: "IN1", electrical: 0}, {number: "2", name: "IN2", y: 2.54, electrical: 0}]);
  const ne1 = S.make("noerc", [0, 0], {checks: ["noDriver"]});
  const neOff = S.make("noerc", [10.5, 0], {checks: ["offGrid"]});
  const neGen = S.make("noerc", [10.5, 2.54]);
  const s = sheet("s-noerc", "NoErc", [
    part("p1", "d-in", "U1", 0, 0), wire("w1", [0, 0], [5.08, 0]), nl("nl1", 5.08, 0, "FLOAT_NET"), ne1,
    part("p2", "d-in", "U2", 10.5, 0), neOff, neGen // U2 off-grid: pin1 suppresses offGrid only; pin2 generic suppresses all
  ]);
  const proj = makeProject([s], [inDef]);
  const res = E.run(proj);
  assert.equal(byCheck(res, "noDriver").length, 0, "checks:['noDriver'] suppresses noDriver");
  assert.ok(byCheck(res, "singlePinNets").length >= 1, "checks:['noDriver'] does not suppress singlePinNets");
  assert.ok(!byCheck(res, "offGrid").some(m => m.objectId === "p2"), "checks:['offGrid'] suppresses offGrid on U2");
  assert.ok(byCheck(res, "floatingInputs").some(m => m.objectId === "p2" && A.same(m.point, [10.5, 0])), "floatingInputs stays active on U2 pin 1");
  assert.ok(!res.messages.some(m => m.point && A.same(m.point, [10.5, 2.54])), "generic No-ERC suppresses all checks on U2 pin 2");

  // Mutating checks to include floatingInputs suppresses it too
  neOff.checks = ["offGrid", "floatingInputs"];
  assert.ok(!byCheck(E.run(proj), "floatingInputs").some(m => m.objectId === "p2"));

  // Live cache parity (E.steps with cache === E.run without cache)
  const expected = E.run(proj);
  const cache = new Map();
  let it = E.steps(proj, {cache}), step;
  while (!(step = it.next()).done) {}
  assert.deepEqual(
    step.value.messages.map(f => [f.check, f.class, f.text]).sort(),
    expected.messages.map(f => [f.check, f.class, f.text]).sort()
  );
}

// ======================================================================
// 4. Hidden power pin: explicit wire overrides implicit net without multipleNames
// ======================================================================
{
  const icDef = makePinDef("d-hp", "IC", [
    {number: "1", name: "GND", electrical: 7, hidden: true},
    {number: "2", name: "VCC", x: 5.08, electrical: 7, hidden: true}
  ]);
  const s = sheet("s-hp", "HiddenPwr", [
    part("p1", "d-hp", "U1", 0, 0), wire("w-agnd", [0, 0], [-5.08, 0]), nl("nl-agnd", -5.08, 0, "AGND")
  ]);
  const g = E.graph(s, new Map([[icDef.id, icDef]]));
  assert.deepEqual([g.byPin.get("p1/1"), g.byPin.get("p1/2")], ["AGND", "VCC"]);
  assert.equal(byCheck(E.run(makeProject([s], [icDef])), "multipleNames").length, 0);
}

// ======================================================================
// 5. Regression (#9): mismatchedPartParams handles Format-2 array, {value, unit} & CI overrides
// ======================================================================
{
  const dualDef = makePinDef("d-dual-p", "DUAL", [
    {number: "1", name: "A", part: 1}, {number: "2", name: "B", x: 5.08, part: 2}
  ], {units: 2});
  dualDef.parameters = {MPN: "BASE-1", Resistance: {value: "10k", unit: "Ω"}};
  const g1 = part("u1a", "d-dual-p", "U1", 0, 0, {unit: 1, parameters: [{name: "MPN", value: "OVER-1"}, {name: "Resistance", value: "10k"}]});
  const g2 = part("u1b", "d-dual-p", "U1", 20.32, 0, {unit: 2, parameters: {mpn: "OVER-1", resistance: {value: "10k", unit: "Ω"}}});
  const proj = makeProject([sheet("s-mp", "MultiParam", [g1, g2])], [dualDef]);
  assert.equal(byCheck(E.run(proj), "mismatchedPartParams").length, 0, "matching Format-2 array, object values & CI overrides produce no false mismatch");
  g2.parameters = [{name: "MPN", value: "DIFF-2"}];
  const mm = byCheck(E.run(proj), "mismatchedPartParams");
  assert.equal(mm.length, 1);
  assert.ok(/MPN/.test(mm[0].text) && /OVER-1/.test(mm[0].text) && /DIFF-2/.test(mm[0].text) && !/\[object Object\]/.test(mm[0].text));
}

console.log("PASS erc-matrix-and-checks: 16x16 matrix (ports & sheet entries), 6 new checks, per-violation No-ERC, cache parity");
