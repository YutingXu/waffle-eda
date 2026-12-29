"use strict";
// Signals (app/kernel/model/signals.js): series parts, spanning, stages, paths, tags,
// class keys & xSignals (applyClasses), adoption, renames and multi-board reconcile.
const {assert, eq, load, eqTable, part, ic} = require("../support/kernel-test.cjs");
load("model", "rules", "signals");
const S = WaffleSignals; let uid = 0;
const board = (items, extra = {}) => ({id: "b" + (++uid), kind: "pcb", name: "Board", items, ...extra}), project = (...docs) => ({format: "atrium", documents: docs, library: []});
const sorted = s => [...s].sort(), replace = p => { p.signals = JSON.parse(JSON.stringify(p.signals)); }, leg = (p, b) => S.model(p, b).legacy();
const fp = (n, ...ex) => ({footprint: {pads: [...Array.from({length: n}, (_, i) => ({number: String(i + 1)})), ...ex]}}), sig = (signals, ex) => ({version: 1, signals, ...ex});
const sgl = (id, name, nets, ex = {}) => ({id, name, kind: "single", legs: [{nets}], ...ex});
const diff = (ex = {}) => ({id: "s-1", name: "PCIE_TX0", kind: "diff", legs: [{polarity: 1, nets: ["TX_P"]}, {polarity: -1, nets: ["TX_N"]}], ...ex});
{ // 1. series() & channelPairs()
  const rn8 = fp(8), rn2 = fp(2), jp3 = fp(3), cmc4 = fp(4), cmc = part("L3", {1: "A", 2: "B", 3: "C", 4: "D"}, {parameters: {"Series Pins": "1-4, 2-3"}});
  const rn8M = fp(8, {number: ""}, {number: "MP1"}, {number: "EP"}, {number: "9", holeOnly: true}, {number: "10", drill: 1, plated: false});
  const rn8T = fp(8, {number: "9", thermal: true}), rn8E = fp(8, {number: "9", role: "exposed"}), r2M = fp(2, {number: "MP1"}, {number: ""});
  const rn2S = {id: "rn2s", ...fp(2, {number: "MP1"}, {number: "3", kind: "via"}, {number: "E-PAD"})};
  const sym8 = {id: "symrn8", symbol: {pins: Array.from({length: 8}, (_, i) => ({number: String(i + 1), name: String(i + 1)}))}}, ab = {1: "A", 2: "B"}, abcd = {1: "A", 2: "B", 3: "C", 4: "D"};
  eqTable((p, d, st) => S.series(p, d, st), [
    [[part("R1", ab)], [["1", "2"]]], [[part("C7", ab)], [["1", "2"]]], [[part("U1", ab)], []], [[part("R2", {1: "A", 2: "B", 3: "C"})], []],
    [[part("RN1", {1: "A", 2: "B", 3: "C", 4: "D", 5: "E", 6: "F", 7: "G", 8: "H"})], [["1", "8"], ["2", "7"], ["3", "6"], ["4", "5"]]],
    [[cmc], [["1", "4"], ["2", "3"]]], [[cmc, null, {series: {"p-L3": false}}], []], [[part("FL1", abcd), {parameters: {SeriesPins: "1:2 3:4"}}], [["1", "2"], ["3", "4"]]],
    [[part("RN2", ab)], [["1", "2"]]], [[part("RP1", ab), rn2], [["1", "2"]]], [[part("RN2", ab), rn8], []], [[part("RN3", abcd), rn8], []],
    [[part("RN4", {2: "A", 3: "B", 6: "C", 7: "D"}), rn8M], [["2", "7"], ["3", "6"]]], [[part("RN5", {1: "A", 2: "B", 7: "C", 8: "D"}), rn8T], [["1", "8"], ["2", "7"]]],
    [[part("RN6", {1: "A", 2: "B", 7: "C", 8: "D"}), rn8E], [["1", "8"], ["2", "7"]]], [[part("R10", ab), r2M], [["1", "2"]]],
    [[part("JP1", ab), jp3], [["1", "2"]]], [[part("R11", ab), jp3], [["1", "2"]]], [[part("L4", abcd), cmc4], []],
    [[part("L4", abcd, {parameters: {SeriesPins: "1-2,3-4"}}), cmc4], [["1", "2"], ["3", "4"]]], [[part("L4", abcd), cmc4, {series: {"p-L4": [["1", "2"]]}}], [["1", "2"]]],
    [[{id: "p1", ref: "RN1", pinNets: {1: "A", 2: "B", MP1: "GND"}}, rn2S], [["1", "2"]]], [[{id: "p2", ref: "RN1", pinNets: {1: "A", MP1: "B"}}, rn2S], []],
    [[{id: "p3", ref: "L1", pinNets: {1: "A", 2: "B", "E-PAD": "GND"}}, rn2S], [["1", "2"]]], [[{id: "p4", ref: "RN2", pinNets: {1: "A", 2: "B", 3: ""}}], []],
    [[{id: "p5", ref: "RN3", pinNets: {2: "A2", 7: "B2"}}, sym8], [["2", "7"]]]]);
  const term = {id: "t", ref: "RN7", pinNets: {1: "A", 2: "B", 3: "C", 4: "D", 5: "VTT", 6: "VTT", 7: "VTT", 8: "VTT"}};
  eq([S.seriesPairs({id: "p6", ref: "RN4", pinNets: ab}, jp3, null, {through: true}), S.series(term, rn8)], [[], []]);
  eqTable((p, d) => S.channelPairs(p, d), [
    [[term, rn8], {series: [], rails: [["1", "8"], ["2", "7"], ["3", "6"], ["4", "5"]]}],
    [[{...term, pinNets: {1: "+3V3", 2: "+3V3", 3: "", 4: "+3V3", 5: "D", 7: "B", 8: "A"}}, rn8], {series: [], rails: [["8", "1"], ["7", "2"], ["5", "4"]]}],
    [[{...term, pinNets: {1: "+3V3", 2: "A", 3: "B", 4: "C", 5: "D", 6: "E", 7: "F", 8: "G"}}, rn8], {series: [], rails: []}],
    [[{...term, pinNets: {1: "A", 2: "B", 3: "C", 4: "D", 5: "D2", 6: "C2", 7: "B2", 8: "A2"}}, rn8], {series: [["1", "8"], ["2", "7"], ["3", "6"], ["4", "5"]], rails: []}],
    [[{...term, ref: "U7"}, rn8], {series: [], rails: []}], [[{...term, pinNets: {1: "A", 2: "B", 3: "C", 4: "D", 5: "D2", 6: "C2", 7: "+3V3", 8: "A2"}}, rn8],
      {series: [["1", "8"], ["3", "6"], ["4", "5"]], rails: [["2", "7"]]}], [[{id: "r", ref: "R9", pinNets: {1: "+3V3", 2: "A"}}, null], {series: [], rails: [["2", "1"]]}]]);
}
const lane = () => board([ic("U1", ["TX_P", "TX_N", "GND", "3V3", "X5", "X6", "X7", "X8"]), part("C1", {1: "TX_P", 2: "TX_P_C"}),
  part("C2", {1: "TX_N", 2: "TX_N_C"}), part("R9", {1: "TX_P", 2: "3V3"}), part("C9", {1: "TX_N_C", 2: "GND"}), ic("J1", ["TX_P_C", "TX_N_C", "GND"])]);
{ // 2. Spanning, stages, paths, conflicts, depth, choke, through & buses
  const b = lane(), p = project(b); p.signals = sig([diff({tags: ["PCIe"]})], {tags: [], nets: {}});
  const M = S.model(p, b), L = M.legacy();
  eq([M.signals[0].legs[0].nets, M.signals[0].legs[1].nets, M.stages().map(x => [x.name, x.positive, x.negative, x.stage]),
    M.pairOf("TX_N_C").name, M.signalOf("TX_P_C"), M.signalOf("3V3"), sorted(M.netsOfSignal("pcie_tx0")), sorted(M.netsOfTag("pcie")),
    M.paths().map(x => [x.name, x.from.part, x.to.part, x.through.join(), x.auto]), L.diffPairs.map(x => x.name), L.netClasses.PCIe, L.diffPairClasses.PCIe, L.xSignals],
  [["TX_P", "TX_P_C"], ["TX_N", "TX_N_C"], [["PCIE_TX0", "TX_P", "TX_N", 0], ["PCIE_TX0.1", "TX_P_C", "TX_N_C", 1]], "PCIE_TX0.1",
    {id: "s-1", name: "PCIE_TX0", kind: "diff", polarity: 1, leg: 0, stage: 1}, null, ["TX_N", "TX_N_C", "TX_P", "TX_P_C"], ["TX_N", "TX_N_C", "TX_P", "TX_P_C"],
    [["TX_P", "p-U1", "p-J1", "C1", true], ["TX_N", "p-U1", "p-J1", "C2", true]], ["PCIE_TX0", "PCIE_TX0.1"], ["TX_N", "TX_N_C", "TX_P", "TX_P_C"], ["PCIE_TX0", "PCIE_TX0.1"], []]);
  p.signals.signals[0].stages = ["PCIE_TX0", "PCIE_TX0_C"]; replace(p); eq(S.model(p, b).stages().map(x => x.name), ["PCIE_TX0", "PCIE_TX0_C"]);
  p.signals.signals[0].exclude = ["p-C1"]; replace(p); const M2 = S.model(p, b);
  eq([M2.signals[0].legs[0].nets, M2.stages().map(x => x.name), M2.issues.some(i => i.kind === "stage" && i.stage === 1)], [["TX_P"], ["PCIE_TX0"], true]);
  delete p.signals.signals[0].exclude; p.signals.signals[0].span = false; replace(p); eq(S.model(p, b).stages().map(x => x.name), ["PCIE_TX0"]);
  p.signals.signals[0] = diff({legs: [{polarity: -1, nets: ["TX_P"]}, {polarity: 1, nets: ["TX_N"]}]}); replace(p);
  eq([S.model(p, b).stages()[0].positive, S.model(p, b).signalOf("TX_P").polarity], ["TX_N", -1]);
  const bc = board([ic("U1", ["X", "Q1", "Q2", "Q3"]), part("R1", {1: "X", 2: "Y"}), part("R2", {1: "Y", 2: "Z"}), ic("U2", ["Z", "Q4", "Q5", "Q6"])]), pc = project(bc);
  pc.signals = sig([sgl("a", "A", ["X"]), sgl("b", "B", ["Z"])]);
  const Mc = S.model(pc, bc); eq([Mc.signals[0].legs[0].nets, Mc.signals[1].legs[0].nets, Mc.issues.some(i => i.kind === "conflict" && i.ref === "R2")], [["X", "Y"], ["Z"], true]);
  pc.signals.signals[1].legs[0].nets = ["Y"]; replace(pc); eq(S.model(pc, bc).signals[0].legs[0].nets, ["X"]);
  const pd = project(board([ic("U1", ["N0", "a", "b", "c"]), ...Array.from({length: 5}, (_, i) => part("R" + (i + 1), {1: "N" + i, 2: "N" + (i + 1)}))]));
  pd.signals = sig([sgl("c", "CH", ["N0"])]); eq(S.model(pd, pd.documents[0]).signals[0].legs[0].nets, ["N0", "N1", "N2", "N3"]);
  const cmc = part("L1", {1: "USB_DP", 2: "USB_C_DP", 3: "USB_DN", 4: "USB_C_DN"});
  const bu = board([ic("U1", ["USB_DP", "USB_DN", "a", "b"]), cmc, ic("J1", ["USB_C_DP", "USB_C_DN", "VBUS", "GND"])]), pu = project(bu);
  pu.signals = sig([{id: "u", name: "USB", kind: "diff", legs: [{polarity: 1, nets: ["USB_DP"]}, {polarity: -1, nets: ["USB_DN"]}]}]);
  assert.equal(S.model(pu, bu).stages().length, 1); cmc.parameters = {SeriesPins: "1-2,3-4"};
  eq(S.model(pu, bu, {revision: 2}).stages().map(x => [x.positive, x.negative]), [["USB_DP", "USB_DN"], ["USB_C_DP", "USB_C_DN"]]);
  pu.signals.series = {"p-L1": false}; replace(pu); assert.equal(S.model(pu, bu, {revision: 3}).stages().length, 1);
  pu.signals.series = {"p-L1": [["1", "2"]]}; pu.signals.signals[0].through = []; replace(pu);
  const Mu = S.model(pu, bu, {revision: 4}); eq([Mu.signals[0].legs[0].nets, Mu.signals[0].legs[1].nets], [["USB_DP", "USB_C_DP"], ["USB_DN"]]);
  const defs = new Map([["rn8", {id: "rn8", ...fp(8)}], ["cmc4", {id: "cmc4", ...fp(4)}], ["k3", {id: "k3", ...fp(3)}]]);
  const bt = board([ic("U1", ["S_RN", "S_SP", "S_OV", "S_4P", "S_JP", "x1", "x2", "x3"]), part("RN1", {1: "S_RN", 2: "T_RN"}, {def: "rn8"}),
    part("L1", {1: "S_SP", 2: "T_SP"}, {def: "cmc4", parameters: {SeriesPins: "3-4"}}), part("L2", {1: "S_OV", 2: "T_OV"}, {def: "cmc4"}),
    part("L3", {1: "S_4P", 2: "T_4P", 3: "X3", 4: "X4"}, {def: "cmc4"}), part("K1", {1: "S_JP", 2: "T_JP"}, {def: "k3"}),
    ic("U2", ["T_RN", "T_SP", "T_OV", "T_4P", "T_JP", "y1", "y2", "y3"])]), pt = project(bt);
  pt.signals = sig([["s1", "S1", "S_RN", "p-RN1"], ["s2", "S2", "S_SP", "p-L1"], ["s3", "S3", "S_OV", "p-L2"], ["s4", "S4", "S_4P", "p-L3"], ["s5", "S5", "S_JP", "p-K1"]]
    .map(([id, n, net, th]) => sgl(id, n, [net], {through: [th]})), {series: {"p-L2": [["3", "4"]]}});
  eq(S.model(pt, bt, {defs}).signals.map(s => s.legs[0].nets), [["S_RN"], ["S_SP"], ["S_OV"], ["S_4P"], ["S_JP", "T_JP"]]);
  const bb = board([ic("U1", ["D0", "D1", "D2", "x"])]), pb = project(bb);
  pb.signals = sig([sgl("d0", "D0", ["D0"]), sgl("d1", "D1", ["D1"], {tags: ["Fast"]}), {id: "bus", name: "DATA", kind: "bus", members: ["d0", "d1"], tags: ["DDR"]}], {nets: {D2: {tags: ["DDR"]}}});
  const Mb = S.model(pb, bb), env = S.scopeEnv(bb, pb);
  eq([sorted(Mb.netsOfSignal("DATA")), sorted(Mb.netsOfTag("DDR")), sorted(Mb.tagsOf("D1")), sorted(env.classes.get("DDR")), env.hasTag("D0", "ddr"),
    env.inSignal("D1", "DATA"), env.inSignal("D2", "DATA"), S.scopeEnv(bb, project(bb))], [["D0", "D1"], ["D0", "D1", "D2"], ["ddr", "fast"], ["D0", "D1", "D2"], true, true, false, null]);
}
{ // 3. Validation, class keys, xSignals, adoption, renames & multi-board
  const ok = sig([diff()], {tags: [{name: "PCIe", color: "#4cc9f0"}], nets: {A: {tags: ["X"]}}, series: {"p-L1": [["1", "2"]], "p-R9": false}});
  assert.equal(S.validate(ok), ok);
  for (const bad of [{...ok, extra: 1}, {...ok, version: 2}, {...ok, signals: [diff(), diff({id: "s-2"})]}, {...ok, signals: [diff({legs: [{polarity: 1, nets: ["A"]}, {polarity: 1, nets: ["B"]}]})]},
    {...ok, signals: [{id: "x", name: "X", kind: "single", legs: [{polarity: 1, nets: ["A"]}]}]}, {...ok, signals: [{id: "x", name: "X", kind: "bus", members: ["nope"]}]},
    {...ok, tags: [{name: "T"}, {name: "t"}]}, {...ok, series: {"p-R1": [["1"]]}},
    {...ok, signals: [diff({paths: [{name: "P", from: {pin: "1"}, to: {part: "p", pin: "2"}}]})]}]) assert.throws(() => S.validate(JSON.parse(JSON.stringify(bad))));
  let called = 0; assert.throws(() => S.validate({...ok, extra: 1}, () => called++)); assert.equal(called, 1);
  assert.doesNotThrow(() => S.validate({...ok, extra: 1, signals: [{...diff(), future: true}]}, null, true));
  const classBoard = () => board([ic("U1", ["USB_P", "USB_N", "DQ0", "DQ1", "CLK_P", "CLK_N", "PWR", "GND"]), part("R1", {1: "DQ0", 2: "DQ0_R"}),
    ic("U2", ["DQ0_R", "DQ1", "CLK_P", "CLK_N", "a", "b", "c", "d"])]);
  const KEYS = {netClasses: {HS: ["USB_P", "USB_N", "CLK_P", "CLK_N"], Power: ["PWR"], Empty: [], Mixed: ["DQ0"]},
    diffPairs: [{name: "USB", positive: "USB_P", negative: "USB_N"}, {name: "CLK", positive: "CLK_P", negative: "CLK_N"}, {name: "Lone", positive: "L_P", negative: "L_N"}],
    diffPairClasses: {HS: ["USB", "CLK"], Mixed: ["Lone"], Ghost: ["NoSuchPair"]}};
  const XS = {xSignals: [{name: "DQ0_U2", from: {ref: "U1", pin: "3"}, to: {ref: "U2", pin: "1"}, through: ["R1"], nets: ["DQ0", "DQ0_R"], class: "BYTE0"},
    {name: "DQ1_U2", from: {ref: "U1", pin: "4"}, to: {ref: "U2", pin: "2"}}, {name: "CLK_U2", from: {ref: "U1", pin: "5"}, to: {ref: "U2", pin: "3"}, nets: ["CLK_P"]}],
  xSignalClasses: {BYTE0: ["DQ1_U2", "Missing_X"], HS: ["CLK_U2"]}};
  const cv = L => ({netClasses: L.netClasses, diffPairs: L.diffPairs, diffPairClasses: L.diffPairClasses});
  const b = classBoard(), p = project(b); assert.equal(S.applyClasses(p, b, KEYS), true); const st = p.signals; S.validate(st);
  eq([cv(leg(p, b)), S.applyClasses(p, b, KEYS), p.signals === st, st.signals.find(s => s.name === "USB").span, st.nets.PWR.tags[0], b.rules,
    st.tags.find(t => t.name === "HS").as, st.tags.find(t => t.name === "Mixed (pairs)").as],
  [cv(S.canonicalLegacy(KEYS)), false, true, false, "Power", undefined, {net: "HS", pair: "HS", xsignal: null}, {net: null, pair: "Mixed", xsignal: null}]);
  const bx = board(classBoard().items), px = project(bx); eq([S.xsView(bx, px).xSignals, S.applyClasses(px, bx, XS)], [[], true]); S.validate(px.signals);
  const Lx = leg(px, bx), wx = S.canonicalLegacy({...XS});
  eq([{xSignals: Lx.xSignals, xSignalClasses: Lx.xSignalClasses}, px.signals.signals.find(s => s.name === "DQ0").paths[0].from.part, S.applyClasses(px, bx, XS), bx.lengthTuning],
    [{xSignals: wx.xSignals, xSignalClasses: wx.xSignalClasses}, "p-U1", false, undefined]);
  const ba = classBoard(), pa = project(ba); S.applyClasses(pa, ba, KEYS); assert.ok(pa.signals && pa.signals.mirror === undefined && S.effective(pa) === pa.signals);
  S.edit(pa, s => { s.signals.find(x => x.name === "USB").exclude = ["p-C1"]; s.tags.push({name: "Debug"}); (s.nets.DQ1 ||= {tags: []}).tags.push("Debug"); });
  const cur = WaffleRules.effective(ba, pa), usbId = pa.signals.signals.find(s => s.name === "USB").id; eq(cur.netClasses.Debug, ["DQ1"]); WaffleRules.validate(cur);
  S.applyClasses(pa, ba, {netClasses: {...cur.netClasses, HS: [...cur.netClasses.HS, "DQ1"]},
    diffPairs: cur.diffPairs.filter(x => x.name !== "CLK"), diffPairClasses: {...cur.diffPairClasses, HS: ["USB"]}});
  const La = leg(pa, ba), usb = pa.signals.signals.find(s => s.name === "USB");
  eq([La.netClasses.HS, La.diffPairs.map(x => x.name), La.diffPairClasses.HS, usb.exclude, usb.id], [["CLK_N", "CLK_P", "DQ1", "USB_N", "USB_P"], ["Lone", "USB"], ["USB"], ["p-C1"], usbId]);
  assert.ok(S.applyClasses(pa, ba, {xSignals: [...S.xsView(ba, pa).xSignals, {name: "NEW_X", from: {ref: "U1", pin: "8"}, to: {ref: "U2", pin: "5"}}]}));
  assert.ok(pa.signals.signals.some(s => (s.paths || []).some(x => x.name === "NEW_X")) && ba.lengthTuning === undefined);
  eq([leg(pa, ba).netClasses.HS, pa.signals.signals.find(s => s.name === "USB").exclude], [["CLK_N", "CLK_P", "DQ1", "USB_N", "USB_P"], ["p-C1"]]);
  const bl = lane(), pl = project(bl); S.edit(pl, s => { s.signals.push(diff({tags: ["PCIe"]})); });
  eq(WaffleRules.effective(bl, pl).netClasses.PCIe, ["TX_N", "TX_N_C", "TX_P", "TX_P_C"]);
  bl.items = [...bl.items, part("R5", {1: "TX_P_C", 2: "TX_P_J"}), part("R6", {1: "TX_N_C", 2: "TX_N_J"})];
  eq([WaffleRules.effective(bl, pl).netClasses.PCIe, WaffleRules.effective(bl, pl).diffPairs.map(x => x.name)],
    [["TX_N", "TX_N_C", "TX_N_J", "TX_P", "TX_P_C", "TX_P_J"], ["PCIE_TX0", "PCIE_TX0.1", "PCIE_TX0.2"]]);
  const rn = sig([diff({paths: [{name: "P", from: {part: "a", pin: "1"}, to: {part: "b", pin: "2"}, nets: ["TX_P"]}]})], {nets: {TX_P: {tags: ["X"]}}});
  const dup = sig([sgl("s", "S", ["A", "A", "B"], {paths: [{name: "P", from: {part: "a", pin: "1"}, to: {part: "b", pin: "2"}, nets: ["A", "A"]}]})], {tags: [], nets: {}}); S.validate(dup);
  eq([S.renameNet(rn, "TX_P", "TX0_P"), rn.signals[0].legs[0].nets, rn.signals[0].paths[0].nets, Object.keys(rn.nets),
    S.renameNet(dup, "A", "C"), dup.signals[0].legs[0].nets, dup.signals[0].paths[0].nets], [3, ["TX0_P"], ["TX0_P"], ["TX0_P"], 2, ["C", "B"], ["C", "C"]]);
  const mk4 = () => board([ic("U1", ["A", "B", "C", "D"])]), b1 = mk4(), b2 = mk4(), p2 = project(b1, b2), pair = [{name: "P", positive: "A", negative: "B"}];
  S.applyClasses(p2, b1, {netClasses: {X: ["A"]}, diffPairs: pair}); S.applyClasses(p2, b2, {netClasses: {X: ["C"]}, diffPairs: pair});
  eq([p2.signals.signals.map(s => s.name), p2.signals.nets.A, leg(p2, b1).netClasses, leg(p2, b2).netClasses, b1.rules, b2.rules],
    [["P"], {tags: ["X"], boards: [b1.id]}, {X: ["A"]}, {X: ["C"]}, undefined, undefined]);
  const mkDp = () => board([ic("U1", ["VCC", "DP_P", "DP_N"]), ic("U2", ["DP_P", "DP_N"])]), m1 = mkDp(), m2 = mkDp(), mp = project(m1, m2);
  mp.signals = sig([{id: "s-shared", kind: "diff", name: "DP0", legs: [{polarity: 1, nets: ["DP_P"]}, {polarity: -1, nets: ["DP_N"]}], tags: ["HS_P"],
    paths: [{name: "X0", from: {part: "U1", pin: "2"}, to: {part: "U2", pin: "1"}, nets: ["DP_P"], tags: ["XS_C"]}]}, {id: "bus-shared", kind: "bus", name: "BUS0", members: ["s-shared"]}],
  {tags: [{name: "PWR", as: {net: "PWR", pair: null, xsignal: null}}, {name: "HS_P", as: {net: null, pair: "HS_P", xsignal: null}}, {name: "XS_C", as: {net: null, pair: null, xsignal: "XS_C"}}],
    nets: {VCC: {tags: ["PWR"]}}});
  const clear = {netClasses: {}, diffPairs: [{name: "DP0", positive: "DP_P", negative: "DP_N"}], diffPairClasses: {}, xSignals: [], xSignalClasses: {}};
  eq([S.applyClasses(mp, m1, clear), S.applyClasses(mp, m1, clear)], [true, false]);
  const L1 = leg(mp, m1), L2 = leg(mp, m2);
  eq([L1.netClasses, L2.netClasses, L1.diffPairClasses, L2.diffPairClasses, L1.xSignalClasses, L2.xSignalClasses, sorted(S.model(mp, m1).netsOfSignal("BUS0")),
    sorted(S.model(mp, m2).netsOfSignal("BUS0"))], [{}, {PWR: ["VCC"]}, {}, {HS_P: ["DP0"]}, {}, {XS_C: ["X0"]}, ["DP_N", "DP_P"], ["DP_N", "DP_P"]]);
  const mr = () => sig([{id: "s1", kind: "diff", name: "DP0", legs: [{polarity: 1, nets: ["DP_P"]}, {polarity: -1, nets: ["DP_N"]}], tags: ["HS"]}],
    {tags: [{name: "HS", as: {net: "HS", pair: "HS", xsignal: null}}], nets: {VCC: {tags: ["HS"]}}});
  const sb = mkDp(), sp = project(sb), mb1 = mkDp(), mb2 = mkDp(), mbp = project(mb1, mb2); sp.signals = mr(); mbp.signals = mr();
  S.applyClasses(sp, sb, {diffPairClasses: {}}); S.applyClasses(mbp, mb1, {netClasses: {}});
  eq([leg(sp, sb).netClasses, leg(mbp, mb1).netClasses, leg(mbp, mb1).diffPairClasses, leg(mbp, mb2).netClasses, leg(mbp, mb2).diffPairClasses],
    [{HS: ["DP_N", "DP_P", "VCC"]}, {}, {HS: ["DP0"]}, {HS: ["DP_N", "DP_P", "VCC"]}, {HS: ["DP0"]}]);
}
console.log("signals ok");
