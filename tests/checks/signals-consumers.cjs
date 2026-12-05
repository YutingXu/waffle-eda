"use strict";
// Consumers of the signal model: the router's pair list, length tuning's
// automatic xSignals and the xSignals wizard share one definition of a series part (signals.js series());
// declared stages reach the router and the length manager; legacy name pairs stay suggestions.
const assert = require("node:assert/strict");
for (const f of ["model", "net-intent", "query", "stackup", "rules", "signals", "timing-vision", "xsignals", "length-tuning", "router", "diffpair"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const S = WaffleSignals, DP = WaffleDiffPair, L = WaffleLength, X = WaffleXSignals;
const part = (ref, pinNets, extra = {}) => ({id: "p-" + ref, kind: "part", ref, def: "d", value: "", x: 0, y: 0, pinNets, ...extra});
const ic = (ref, nets) => part(ref, Object.fromEntries(nets.map((n, i) => [String(i + 1), n])));
function setup() {
  const b = {id: "b1", kind: "pcb", name: "Board", grid: 1, outline: [], notes: [], items: [
    ic("U1", ["TX_P", "TX_N", "DQ0", "GND", "a", "b", "c", "d"]), part("C1", {1: "TX_P", 2: "TX_P_C"}), part("C2", {1: "TX_N", 2: "TX_N_C"}),
    part("R1", {1: "DQ0", 2: "DQ0_R"}), ic("J1", ["TX_P_C", "TX_N_C", "GND"]), ic("U2", ["DQ0_R", "x", "y", "z"]),
    part("L1", {1: "USB_DP", 2: "USB_C_DP", 3: "USB_DN", 4: "USB_C_DN"}, {parameters: {SeriesPins: "1-2,3-4"}}), ic("U3", ["USB_DP", "USB_DN", "q", "r"]), ic("J2", ["USB_C_DP", "USB_C_DN", "s"])]};
  const p = {format: "atrium", version: 1, name: "P", library: [], documents: [b]};
  return {b, p};
}
{
  const {b, p} = setup();
  S.attach(p);
  // Legacy board: name pairs are suggestions (source "names"), as before.
  const names = DP.pairs(b);
  assert.ok(names.some(x => x.positive === "TX_P" && x.negative === "TX_N" && x.source === "names"));
  // Declared AC-coupled pair: both stages come from the model (source "rules"); no duplicate name pair.
  S.edit(p, st => st.signals.push({id: "s1", name: "PCIE_TX0", kind: "diff", legs: [{polarity: 1, nets: ["TX_P"]}, {polarity: -1, nets: ["TX_N"]}]}));
  const declared = DP.pairs(b).filter(x => x.source === "rules");
  assert.deepEqual(declared.map(x => [x.name, x.positive, x.negative]), [["PCIE_TX0", "TX_P", "TX_N"], ["PCIE_TX0.1", "TX_P_C", "TX_N_C"]]);
  assert.equal(DP.find(b, "TX_N_C").name, "PCIE_TX0.1");
  assert.ok(!DP.pairs(b).some(x => x.source === "names" && x.positive === "TX_P"));
}
{
  // One series definition: a SeriesPins choke is crossed by the wizard's discovery and by the length
  // engine's automatic xSignal; a store override (never series) turns both off.
  const {b, p} = setup();
  S.attach(p);
  const found = X.discover(b, null, "U3", ["J2"]);
  assert.deepEqual(found.map(x => [x.from.pin, x.to.pin, x.through.join()]).sort(), [["1", "1", "L1"], ["2", "2", "L1"]]);
  assert.deepEqual(L.matchLength(b, null, "DQ0", {revision: 1}).through, ["R1"], "series resistor: an automatic xSignal");
  S.edit(p, st => { st.series = {"p-R1": false, "p-L1": false}; });
  assert.equal(L.matchLength(b, null, "DQ0", {revision: 2}).xSignal, undefined, "the store override applies to length too");
  assert.deepEqual(X.discover(b, null, "U3", ["J2"]), []);
}
{
  // xsignals.js discover() uses WaffleSignals.seriesAcross: partial RN with thermal/exposed pad,
  // two-pad RN, 3-pad jumper wired 1-2, SeriesPins choke; rejects sparse 8-pad RN, bussed RN, and 4-connected-pin choke.
  const rn8Mech = {id: "rn8m", footprint: {pads: [
    ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => ({number: String(n)})),
    {number: ""}, {number: "MP1"}, {number: "EP"}, {number: "9", thermal: true},
  ]}};
  const rn2 = {id: "rn2", footprint: {pads: [{number: "1"}, {number: "2"}]}};
  const jp3 = {id: "jp3", footprint: {pads: [{number: "1"}, {number: "2"}, {number: "3"}]}};
  const cmc4 = {id: "cmc4", footprint: {pads: [1, 2, 3, 4].map(n => ({number: String(n)}))}};
  const defs = new Map([["rn8m", rn8Mech], ["rn2", rn2], ["jp3", jp3], ["cmc4", cmc4]]);
  const b = {id: "b2", kind: "pcb", name: "B2", grid: 1, outline: [], notes: [], items: [
    ic("U1", ["A2", "S1", "B_IN", "P1", "Q1", "R2A", "J1A"]),
    part("RN1", {"2": "A2", "3": "A3", "6": "B3", "7": "B2"}, {def: "rn8m"}),
    part("RN2", {"1": "S1", "2": "S2"}, {def: "rn8m"}),
    part("RN3", {"1": "GND", "2": "B_IN", "7": "B_OUT", "8": "C8"}, {def: "rn8m"}),
    part("RN4", {"1": "R2A", "2": "R2B"}, {def: "rn2"}),
    part("JP1", {"1": "J1A", "2": "J1B"}, {def: "jp3"}),
    part("L1", {"1": "P1", "2": "P2", "3": "P3", "4": "P4"}, {def: "cmc4", parameters: {SeriesPins: "1-2,3-4"}}),
    part("L2", {"1": "Q1", "2": "Q2", "3": "Q3", "4": "Q4"}, {def: "cmc4"}),
    ic("U2", ["B2", "S2", "B_OUT", "P2", "Q2", "R2B", "J1B"]),
  ]};
  const found = X.discover(b, defs, "U1", ["U2"]);
  assert.deepEqual(found.map(x => [x.from.pin, x.to.pin, x.through.join()]), [
    ["1", "1", "RN1"],
    ["7", "7", "JP1"],
    ["4", "4", "L1"],
    ["6", "6", "RN4"],
  ], "discover() shares WaffleSignals.seriesAcross rules across RN, 2-pad RN, 3-pad jumper, and 4-pin chokes");

  // Unattached project override reaches X.discover({project}), and L.seriesXSignal falls back to project.library for defs.
  const bUn = {id: "b-un", kind: "pcb", name: "Unattached", grid: 1, outline: [], notes: [], items: [
    ic("U1", ["P1", "S1", "A2"]),
    part("L1", {"1": "P1", "2": "P2", "3": "Q1", "4": "Q2"}, {def: "cmc4"}),
    part("RN1", {"1": "S1", "2": "S2"}, {def: "rn8m"}),
    part("RN2", {"2": "A2", "7": "B2"}, {def: "rn8m"}),
    ic("U2", ["P2", "S2", "B2"]),
  ]};
  const pUn = {format: "atrium", version: 1, name: "Unattached", library: [rn8Mech, cmc4], documents: [bUn], signals: {version: 1, signals: [], tags: [], nets: {}, series: {"p-L1": [["1", "2"], ["3", "4"]]}}};
  assert.deepEqual(X.discover(bUn, defs, "U1", ["U2"], {project: pUn}).map(x => [x.from.pin, x.to.pin, x.through.join()]), [
    ["3", "3", "RN2"],
    ["1", "1", "L1"],
  ], "discover() honors opts.project.signals.series on an unattached board");
  assert.equal(L.seriesXSignal(bUn, "S1", {project: pUn}), null, "seriesXSignal derives defs from project.library and rejects sparse 8-pad RN");
  assert.deepEqual(L.seriesXSignal(bUn, "A2", {project: pUn})?.through, ["RN2"], "seriesXSignal derives defs from project.library for partial 8-pad RN");

  assert.deepEqual(X.discover(bUn, null, "U1", ["U2"], {project: pUn}).map(x => [x.from.pin, x.to.pin, x.through.join()]), [
    ["3", "3", "RN2"],
    ["1", "1", "L1"],
  ], "discover() derives defs from opts.project.library when defs is null");

  // Unattached stored xSignals flow through X.list/classes/measure and L.matchLength/groups when {project} is passed.
  const bStored = {id: "b-st", kind: "pcb", name: "Stored", grid: 1, outline: [], notes: [], items: [
    ic("U1", ["A2"]),
    part("RN2", {"2": "A2", "7": "B2"}, {def: "rn8m"}),
    ic("U2", ["B2"]),
  ]};
  const pStored = {format: "atrium", version: 1, name: "Stored", library: [rn8Mech], documents: [bStored], signals: {
    version: 1,
    signals: [{id: "sig-a2", name: "A2", kind: "single", legs: [{nets: ["A2", "B2"]}], paths: [{id: "path-1", name: "XS_A2", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, through: ["RN2"], nets: ["A2", "B2"], tags: ["MEM_CLS"]}]}],
    tags: [{name: "MEM_CLS", as: {xsignal: "MEM_CLS"}}],
    nets: {},
  }};
  assert.deepEqual(X.list(bStored, null, pStored).map(x => [x.name, x.classes]), [["XS_A2", ["MEM_CLS"]]]);
  assert.deepEqual(X.classes(bStored, pStored), {MEM_CLS: ["XS_A2"]});
  assert.deepEqual(X.measure(bStored, null, {project: pStored}).map(x => x.name), ["XS_A2"]);
  assert.equal(L.matchLength(bStored, null, "A2", {project: pStored}).xSignal, "XS_A2");
  assert.ok(L.groups(bStored, null, {project: pStored}).some(g => g.members.some(m => m.name === "XS_A2")));

  // Mechanical symbol pin is ignored even with a numbered footprint pad; co-numbered thermal+signal pad keeps the signal pin.
  const rnMechSym = {id: "rn-ms", symbol: {pins: [
    ...[1, 2, 3, 4].map(n => ({number: String(n), name: String(n)})),
    {number: "5", name: "SHIELD_PIN", electrical: "mechanical"},
  ]}, footprint: {pads: [
    ...[1, 2, 3, 4, 5].map(n => ({number: String(n)})),
    {number: "1", thermal: true},
  ]}};
  assert.deepEqual(S.series(part("RN9", {"1": "N1", "4": "N4"}, {def: "rn-ms"}), rnMechSym), [["1", "4"]]);

  // Signal traversing two independent elements of the same RN package succeeds in discover() and seriesXSignal().
  const bMulti = {id: "b-multi", kind: "pcb", name: "MultiRN", grid: 1, outline: [], notes: [], items: [
    ic("U1", ["N1"]),
    part("RN1", {"1": "N1", "8": "MID", "2": "MID", "7": "N2"}, {def: "rn8m"}),
    ic("U2", ["N2"]),
  ]};
  const foundMulti = X.discover(bMulti, defs, "U1", ["U2"]);
  assert.equal(foundMulti.length, 1, "discover() crosses two independent elements of the same RN");
  assert.deepEqual(foundMulti[0].nets, ["N1", "MID", "N2"]);
  assert.deepEqual(foundMulti[0].through, ["RN1"]);
  assert.deepEqual(L.seriesXSignal(bMulti, "N1", {defs})?.nets, ["N1", "MID", "N2"]);
}
console.log("signals-consumers ok");
