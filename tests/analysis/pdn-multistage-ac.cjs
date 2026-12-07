"use strict";
const assert = require("node:assert/strict");
for (const m of ["model", "stackup", "pcb-pours", "pdn"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const P = WafflePDN, S = WaffleStackup;
const rel = (a, b) => Math.abs(a - b) / Math.max(Math.abs(b), 1e-12);
const near = (a, b, tol, m) => assert.ok(rel(a, b) <= tol, `${m || ""}: got ${a} vs want ${b} (${(rel(a, b) * 100).toFixed(3)}%)`);

const rect = (n, x, y, w, h, extra = {}) => ({number: String(n), x, y, w, h, shape: "rect", ...extra});
const def = (id, pads) => ({id, name: id, footprint: {pads, shapes: []}});
const part = (id, ref, d, x, y, pinNets, extra = {}) => ({id, kind: "part", ref, def: d, value: "", x, y, angle: 0, layer: "Top", pinNets, ...extra});
const twoLayer = () => ({version: 1, layers: S.build(["Signal", "Signal"]).layers});
const fourLayer = () => ({version: 1, layers: S.build(["Signal", "Plane", "Plane", "Signal"], [, "GND", "3V3"]).layers});
const board = (items, stackup = twoLayer(), outline = [[0, 0], [100, 0], [100, 60], [0, 60]]) => ({kind: "pcb", id: "b-ms", name: "PDN-MS", grid: .25, outline, notes: [], stackup, items});
const T = 25, RHO = P.rhoAt(T), tTop = S.get(board([])).layers.find(l => l.key === "Top").thickness;

// ---- 1. Current vectors (jx, jy) on supply (+x) and return (-x) strips ---------------------------
{
  const defs = new Map([["p2", def("p2", [rect(1, 0, 0, 2, 2), rect(2, 0, 10, 2, 2)])]]);
  const supStrip = {id: "s1", kind: "track", net: "5V", layer: "Top", fill: true, closed: true, width: 0, points: [[-1, -1], [51, -1], [51, 1], [-1, 1]]};
  const retStrip = {id: "s2", kind: "track", net: "GND", layer: "Top", fill: true, closed: true, width: 0, points: [[-1, 9], [51, 9], [51, 11], [-1, 11]]};
  const doc = board([supStrip, retStrip, part("j1", "J1", "p2", 0, 0, {1: "5V", 2: "GND"}), part("u1", "U1", "p2", 50, 0, {1: "5V", 2: "GND"})]);
  const res = P.analyze(doc, defs, {net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 1}], returnNet: "GND"}, P.normalize({temperature: T, minPitch: .1}));
  const Jwant = 1 / (2 * tTop);
  const supVecs = P.sampleVectors(res.supply, "Top", {maxArrows: 40});
  assert.ok(supVecs.length >= 5, "supply vectors sampled");
  const midSup = supVecs.find(v => v.x > 15 && v.x < 35);
  assert.ok(midSup, "interior supply vector found");
  near(midSup.jx, Jwant, 0.05, "supply Jx magnitude & +x sign");
  assert.ok(Math.abs(midSup.jy) < Jwant * 0.05, "supply Jy near zero");

  const retVecs = P.sampleVectors(res.ret, "Top", {maxArrows: 40});
  const midRet = retVecs.find(v => v.x > 15 && v.x < 35);
  assert.ok(midRet, "interior return vector found");
  near(midRet.jx, -Jwant, 0.05, "return Jx points -x back to source");
}

// ---- 2. Series part bridging 5V -> FB1 (0.12 Ω) -> 5V_FILT -> U1 --------------------------------
{
  const defs = new Map([
    ["p1", def("p1", [rect(1, 0, 0, 1, 1)])],
    ["p2", def("p2", [rect(1, -1, 0, 1, 1), rect(2, 1, 0, 1, 1)])]
  ]);
  const rBead = 0.12;
  const doc = board([
    part("j1", "J1", "p1", 0, 0, {1: "5V"}),
    part("fb1", "FB1", "p2", 20, 0, {1: "5V", 2: "5V_FILT"}, {value: "600R", params: {DCR: "120mOhm"}}),
    part("u1", "U1", "p1", 40, 0, {1: "5V_FILT"}),
    {id: "t1", kind: "track", net: "5V", layer: "Top", width: 0.5, points: [[0, 0], [19, 0]]},
    {id: "t2", kind: "track", net: "5V_FILT", layer: "Top", width: 0.5, points: [[21, 0], [40, 0]]}
  ]);
  const res = P.analyze(doc, defs, {net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 1.5}]}, P.normalize({temperature: T}));
  const rCopper1 = RHO * (19 - 1) / (0.5 * tTop); // pad edges 0.5 to 18.5 = 18 mm
  const rCopper2 = RHO * (19 - 1) / (0.5 * tTop); // pad edges 21.5 to 39.5 = 18 mm
  const wantDrop = 1.5 * (rCopper1 + rBead + rCopper2);
  near(res.report.loads[0].drop, wantDrop, 1e-4, "total drop through copper + series ferrite bead");
  assert.equal(res.report.series.length, 1, "one series part reported");
  assert.equal(res.report.series[0].ref, "FB1");
  near(res.report.series[0].current, 1.5, 1e-4, "series bead current");
  near(res.report.series[0].drop, 1.5 * rBead, 1e-4, "series bead drop");
  near(res.report.series[0].power, 1.5 * 1.5 * rBead, 1e-4, "series bead I²R");
  near(res.report.power.series, 1.5 * 1.5 * rBead, 1e-4, "report series power");
}

// ---- 3. Multi-stage power tree (5V -> Buck U2 (80%) -> 3V3) + Shared Ground superposition --------
{
  // Topology along y=0 (5V), y=10 (3V3), y=20 (shared GND trunk):
  //   J1 (x=0): 5V + GND
  //   U2 (x=20): Buck regulator, pin1=5V, pin2=3V3, pin3=GND
  //   U5 (x=20): Direct 5V load (1.0 A), pin1=5V, pin2=GND
  //   U3 (x=40): 3V3 load (2.0 A), pin1=3V3, pin2=GND
  const defs = new Map([
    ["src", def("src", [rect(1, 0, 0, 1, 1), rect(2, 0, 20, 1, 1)])],
    ["reg", def("reg", [rect(1, 0, 0, 1, 1), rect(2, 0, 10, 1, 1), rect(3, 0, 20, 1, 1)])],
    ["ld5", def("ld5", [rect(1, 0, 0, 1, 1), rect(2, 0, 20, 1, 1)])],
    ["ld3", def("ld3", [rect(1, 0, 10, 1, 1), rect(2, 0, 20, 1, 1)])]
  ]);
  const doc = board([
    part("j1", "J1", "src", 0, 0, {1: "5V", 2: "GND"}),
    part("u2", "U2", "reg", 20, 0, {1: "5V", 2: "3V3", 3: "GND"}),
    part("u5", "U5", "ld5", 30, 0, {1: "5V", 2: "GND"}),
    part("u3", "U3", "ld3", 40, 0, {1: "3V3", 2: "GND"}),
    {id: "t5a", kind: "track", net: "5V", layer: "Top", width: 0.4, points: [[0, 0], [20, 0], [30, 0]]},
    {id: "t3a", kind: "track", net: "3V3", layer: "Top", width: 0.4, points: [[20, 10], [40, 10]]},
    {id: "tg", kind: "track", net: "GND", layer: "Top", width: 0.4, points: [[0, 20], [20, 20], [30, 20], [40, 20]]}
  ]);
  const sysSetup = P.normalize({
    temperature: T,
    nets: [
      {id: "r5", net: "5V", voltage: 5.0, source: {ref: "J1"}, loads: [{ref: "U5", current: 1.0}], returnNet: "GND"},
      {id: "r3", net: "3V3", voltage: 3.3, source: {ref: "U2"}, loads: [{ref: "U3", current: 2.0}], returnNet: "GND",
        upstream: {net: "5V", ref: "U2", topology: "buck", efficiency: 0.80}}
    ]
  });
  const sys = P.analyzeSystem(doc, defs, sysSetup);
  assert.equal(sys.rails.length, 2);
  assert.equal(sys.sharedGrounds.length, 1);
  assert.equal(sys.sharedGrounds[0].shared, true);

  // Buck input current I_in = (3.3 * 2.0) / (0.80 * 5.0) = 1.65 A. Total 5V current = 1.0 + 1.65 = 2.65 A.
  const r5 = sys.rails.find(r => r.report.net === "5V").report;
  const r3 = sys.rails.find(r => r.report.net === "3V3").report;
  near(r5.current, 2.65, 1e-4, "upstream 5V total current includes propagated buck input current");
  const u2Load = r5.loads.find(l => l.ref === "U2");
  assert.ok(u2Load && u2Load.derivedFrom === "3V3", "U2 appears as derived load on 5V");
  near(u2Load.current, 1.65, 1e-4, "U2 derived input current = 1.65 A");

  // Analytic shared-ground check along GND trunk (w=0.4, pad width 1 mm -> each 10 mm gap is 9 mm copper, 20 mm gap is 19 mm copper):
  //   Segment [0..20] (J1 -> U2): carries I_root = 2.65 A (since U2 draws 2.0-1.65=0.35 A from GND, U5 injects 1.0 A, U3 injects 2.0 A -> net 2.65 A to J1!)
  //   Segment [20..30] (U2 -> U5): carries U5 (1.0 A) + U3 (2.0 A) = 3.0 A
  //   Segment [30..40] (U5 -> U3): carries U3 (2.0 A)
  const rSeg = len => RHO * len / (0.4 * tTop);
  const vGndU2 = 2.65 * rSeg(19);
  const vGndU5 = vGndU2 + 3.0 * rSeg(9);
  const vGndU3 = vGndU5 + 2.0 * rSeg(9);
  const ldU5 = r5.loads.find(l => l.ref === "U5");
  const ldU3 = r3.loads.find(l => l.ref === "U3");
  near(ldU5.ret, vGndU5, 1e-3, "U5 ground bounce includes both 5V and 3V3 return currents");
  near(ldU3.ret, vGndU3, 1e-3, "U3 ground bounce includes shared GND trunk coupling");
}

// ---- 4. AC target impedance Z(f): decaps, plane C, anti-resonance & target compliance ------------
{
  const defs = new Map([
    ["c0402", def("c0402", [rect(1, -0.5, 0, 0.5, 0.5), rect(2, 0.5, 0, 0.5, 0.5)])],
    ["c0805", def("c0805", [rect(1, -1, 0, 1, 1), rect(2, 1, 0, 1, 1)])],
    ["ic", def("ic", [rect(1, 0, 0, 1, 1), rect(2, 2, 0, 1, 1)])]
  ]);
  const st4 = fourLayer();
  // 50x40 mm overlapping 3V3 & GND planes on Inner 1 & Inner 2 + VRM + 10uF + 100nF decaps.
  const baseItems = [
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [50, 0], [50, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "3V3", points: [[0, 0], [50, 0], [50, 40], [0, 40]]},
    part("u1", "U1", "ic", 10, 10, {1: "3V3", 2: "GND"}),
    part("u2", "U2", "ic", 30, 10, {1: "3V3", 2: "GND"})
  ];
  const netSpec = {net: "3V3", voltage: 3.3, source: {ref: "U1"}, loads: [{ref: "U2", current: 2.0}], returnNet: "GND", ac: {ripplePct: 5, maxTransientA: 1.0, fMaxCheck: 5e7}};
  const acNoCap = P.analyzeAC(board(baseItems, st4), defs, netSpec, P.normalize({}));
  assert.equal(acNoCap.decaps.length, 0);
  assert.ok(acNoCap.plane.cF > 0, "inter-plane capacitance computed");
  // Analytic plane C = eps0 * er * (50*40 mm^2) / d_core
  const layers4 = S.get(board(baseItems, st4)).layers;
  const i1 = layers4.findIndex(l => l.key === "Inner 1"), i2 = layers4.findIndex(l => l.key === "Inner 2");
  const core = layers4[i1 + 1];
  const wantC = 8.8541878128e-12 * (core.dk ?? core.er) * (2000 * 1e-6) / (core.thickness * 1e-3);
  near(acNoCap.plane.cF, wantC, 0.01, "inter-plane capacitance matches parallel-plate formula");
  assert.equal(acNoCap.pass, false, "without decoupling caps, VRM inductance exceeds target Z at MHz");

  // Add bulk + ceramic decoupling bank -> |Z| drops dramatically in mid-band!
  const withCaps = board([
    ...baseItems,
    part("c1", "C1", "c0805", 15, 10, {1: "3V3", 2: "GND"}, {value: "22uF", params: {ESR: "10m", ESL: "0.7n"}}),
    part("c2", "C2", "c0805", 17, 10, {1: "3V3", 2: "GND"}, {value: "22uF", params: {ESR: "10m", ESL: "0.7n"}}),
    part("c3", "C3", "c0402", 25, 10, {1: "3V3", 2: "GND"}, {value: "1uF", params: {ESR: "12m", ESL: "0.35n"}}),
    part("c4", "C4", "c0402", 27, 10, {1: "3V3", 2: "GND"}, {value: "100nF", params: {ESR: "15m", ESL: "0.35n"}}),
    part("c5", "C5", "c0402", 29, 10, {1: "3V3", 2: "GND"}, {value: "100nF", params: {ESR: "15m", ESL: "0.35n"}})
  ], st4);
  const acCaps = P.analyzeAC(withCaps, defs, netSpec, P.normalize({}));
  assert.equal(acCaps.decaps.length, 5, "all 5 decoupling caps discovered");
  // Check |Z| at 1 MHz is much lower with decaps than without.
  const idx1M = acCaps.freqs.findIndex(f => f >= 1e6);
  assert.ok(acCaps.zMag[idx1M] < acNoCap.zMag[idx1M] * 0.1, `decaps should slash 1 MHz |Z|: ${acCaps.zMag[idx1M]} vs ${acNoCap.zMag[idx1M]}`);
  assert.ok(acCaps.worst.zOhm < acNoCap.worst.zOhm * 0.1, "worst in-band impedance reduced by >10x");
}

console.log("pdn-multistage-ac tests passed");
