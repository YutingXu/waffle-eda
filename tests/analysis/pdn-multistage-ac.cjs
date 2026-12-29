"use strict";
const assert = require("node:assert/strict");
for (const m of ["model", "stackup", "pcb-pours", "board-shape-core", "net-intent", "signals", "variants", "stress", "pdn"]) {
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
}
const P = WafflePDN, S = WaffleStackup, BS = WaffleBoardShape;
const rel = (a, b) => Math.abs(a - b) / Math.max(Math.abs(b), 1e-12);
const near = (a, b, tol, m) => assert.ok(rel(a, b) <= tol, `${m || ""}: got ${a} vs want ${b} (${(rel(a, b) * 100).toFixed(3)}%)`);

const rect = (n, x, y, w, h, extra = {}) => ({number: String(n), x, y, w, h, shape: "rect", ...extra});
const def = (id, pads, extra = {}) => ({id, name: id, footprint: {pads, shapes: []}, ...extra});
const part = (id, ref, d, x, y, pinNets, extra = {}) => ({id, kind: "part", ref, def: d, value: "", x, y, angle: 0, layer: "Top", pinNets, ...extra});
const twoLayer = () => ({version: 1, layers: S.build(["Signal", "Signal"]).layers});
const fourLayer = () => ({version: 1, layers: S.build(["Signal", "Plane", "Plane", "Signal"], [, "GND", "3V3"]).layers});
const board = (items, stackup = twoLayer(), outline = [[0, 0], [100, 0], [100, 60], [0, 60]], extra = {}) => ({kind: "pcb", id: "b-ms", name: "PDN-MS", grid: .25, outline, notes: [], stackup, items, ...extra});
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

  const r5 = sys.rails.find(r => r.report.net === "5V").report;
  const r3 = sys.rails.find(r => r.report.net === "3V3").report;
  near(r5.current, 2.65, 1e-4, "upstream 5V total current includes propagated buck input current");
  const u2Load = r5.loads.find(l => l.ref === "U2");
  assert.ok(u2Load && u2Load.derivedFrom === "3V3", "U2 appears as derived load on 5V");
  near(u2Load.current, 1.65, 1e-4, "U2 derived input current = 1.65 A");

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
  const layers4 = S.get(board(baseItems, st4)).layers;
  const i1 = layers4.findIndex(l => l.key === "Inner 1");
  const core = layers4[i1 + 1];
  const wantC = 8.8541878128e-12 * (core.dk ?? core.er) * (2000 * 1e-6) / (core.thickness * 1e-3);
  near(acNoCap.plane.cF, wantC, 0.01, "inter-plane capacitance matches parallel-plate formula");
  assert.equal(acNoCap.pass, false, "without decoupling caps, VRM inductance exceeds target Z at MHz");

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
  const idx1M = acCaps.freqs.findIndex(f => f >= 1e6);
  assert.ok(acCaps.zMag[idx1M] < acNoCap.zMag[idx1M] * 0.1, `decaps should slash 1 MHz |Z|: ${acCaps.zMag[idx1M]} vs ${acNoCap.zMag[idx1M]}`);
  assert.ok(acCaps.worst.zOhm < acNoCap.worst.zOhm * 0.1, "worst in-band impedance reduced by >10x");
}

// ---- 5. SI/RKM value parsing, part.parameters normalization, and bogus cap exclusion -----------
{
  // Verify WaffleStress is loaded (which previously broke parseSI("0R05") -> 0 and "4R7" -> 4).
  assert.ok(globalThis.WaffleStress?.parseValue, "WaffleStress loaded alongside PDN");
  const defs = new Map([
    ["p2", def("p2", [rect(1, -1, 0, 1, 1), rect(2, 1, 0, 1, 1)])],
    ["ic", def("ic", [rect(1, 0, 0, 1, 1), rect(2, 0, 2, 1, 1)])]
  ]);
  const doc = board([
    part("j1", "J1", "p2", 0, 0, {1: "5V", 2: "GND"}),
    part("r1", "R1", "p2", 10, 0, {1: "5V", 2: "5V_A"}, {value: "0R05"}),
    part("r2", "R2", "p2", 20, 0, {1: "5V_A", 2: "5V_B"}, {value: "4R7"}),
    part("r3", "R3", "p2", 30, 0, {1: "5V_B", 2: "5V_C"}, {value: "4m7"}),
    part("r4", "R4", "p2", 40, 0, {1: "5V_C", 2: "5V_D"}, {value: "0R", parameters: {"R_DC": "120mOhm", ESL: "1n2"}}),
    part("r5", "R5", "p2", 50, 0, {1: "5V", 2: "5V_PU"}, {value: "100R"}), // pull-up > 10 Ω must be excluded
    // Capacitors: valid RKM / leading dot / comma / polarized CP1 vs bogus ratings/packages
    part("c1", "C1", "p2", 12, 10, {1: "5V", 2: "GND"}, {value: "4u7"}),
    part("c2", "C2", "p2", 16, 10, {1: "5V", 2: "GND"}, {value: ".1uF"}),
    part("c3", "C3", "p2", 20, 10, {1: "5V", 2: "GND"}, {value: "2n2", parameters: {R_ESR: ".05Ω", ESL: "0n4"}}),
    part("c4", "C4", "p2", 24, 10, {1: "5V", 2: "GND"}, {value: "4,7uF"}),
    part("cp1", "CP1", "p2", 28, 10, {1: "5V", 2: "GND"}, {value: "100uF 16V"}),
    part("c5", "C5", "p2", 32, 10, {1: "5V", 2: "GND"}, {value: "50V"}),
    part("c6", "C6", "p2", 36, 10, {1: "5V", 2: "GND"}, {value: "0402"}),
    part("c7", "C7", "p2", 40, 10, {1: "5V", 2: "GND"}, {value: "16MHz"}),
    part("c8", "C8", "p2", 44, 10, {1: "5V", 2: "GND"}, {value: "100MF"})
  ]);
  const disc = P.discoverSeries(doc, defs, {net: "5V", autoSeries: true});
  const byRef = new Map(disc.parts.map(s => [s.ref, s]));
  near(byRef.get("R1").r, 0.05, 1e-6, "0R05 parsed as 0.05 Ω even with WaffleStress loaded");
  near(byRef.get("R2").r, 4.7, 1e-6, "4R7 parsed as 4.7 Ω");
  near(byRef.get("R3").r, 0.0047, 1e-6, "4m7 parsed as 4.7 mΩ");
  near(byRef.get("R4").r, 0.12, 1e-6, "parameters.R_DC normalized and parsed");
  near(byRef.get("R4").l, 1.2e-9, 1e-6, "parameters.ESL 1n2 parsed as 1.2 nH");
  assert.ok(!byRef.has("R5"), "100R (> 10 Ω) pull-up excluded from auto series discovery");

  const ac = P.analyzeAC(doc, defs, {net: "5V", voltage: 5, source: {ref: "J1"}, loads: [], returnNet: "GND"});
  const caps = new Map(ac.decaps.map(c => [c.ref, c]));
  assert.equal(ac.decaps.length, 5, "only the 5 valid decoupling capacitors included");
  near(caps.get("C1").c, 4.7e-6, 1e-6, "4u7 parsed as 4.7 µF");
  near(caps.get("C2").c, 0.1e-6, 1e-6, ".1uF leading decimal parsed as 100 nF");
  near(caps.get("C3").c, 2.2e-9, 1e-6, "2n2 parsed as 2.2 nF");
  near(caps.get("C3").esr, 0.05, 1e-6, "parameters.R_ESR .05Ω parsed");
  near(caps.get("C3").esl, 0.4e-9, 1e-6, "0n4 parsed as 0.4 nH");
  near(caps.get("C4").c, 4.7e-6, 1e-6, "4,7uF decimal comma parsed as 4.7 µF");
  near(caps.get("CP1").c, 100e-6, 1e-6, "polarized CP1 capacitor included");
  for (const bad of ["C5", "C6", "C7", "C8"]) assert.ok(!caps.has(bad), bad + " must not be misparsed as Farads");
}

// ---- 6. Variants & DNP filtering across discoverSeries and analyzeAC ----------------------------
{
  const dCap = def("c0402", [rect(1, -0.5, 0, 0.5, 0.5), rect(2, 0.5, 0, 0.5, 0.5)]);
  const dSrc = def("p2", [rect(1, 0, 0, 1, 1), rect(2, 0, 10, 1, 1)]);
  const defs = new Map([["c0402", dCap], ["p2", dSrc]]);
  const items = [
    part("j1", "J1", "p2", 0, 0, {1: "3V3", 2: "GND"}),
    part("u1", "U1", "p2", 40, 0, {1: "3V3_FILT", 2: "GND"}),
    part("fb1", "FB1", "c0402", 20, 0, {1: "3V3", 2: "3V3_FILT"}, {link: "L_FB1", value: "600R", parameters: {DCR: "0.1"}}),
    part("c1", "C1", "c0402", 10, 5, {1: "3V3", 2: "GND"}, {link: "L_C1", value: "10uF"}),
    part("c2", "C2", "c0402", 12, 5, {1: "3V3", 2: "GND"}, {link: "L_C2", value: "100nF", dnp: true}),
    part("c3", "C3", "c0402", 14, 5, {1: "3V3", 2: "GND"}, {link: "L_C3", value: "1uF", doNotPopulate: true}),
    part("c4", "C4", "c0402", 16, 5, {1: "3V3", 2: "GND"}, {link: "L_C4", value: "1uF", fitted: false}),
    part("c5", "C5", "c0402", 18, 5, {1: "3V3", 2: "GND"}, {link: "L_C5", value: "1uF", parameters: {DNP: "yes"}}),
    part("c6", "C6", "c0402", 22, 5, {1: "3V3", 2: "GND"}, {link: "L_C6", value: "DNP"})
  ];
  const doc = board(items);
  const project = {
    version: 1,
    library: [dCap, dSrc],
    documents: [doc],
    variants: [
      {id: "v-alt", name: "HighBulk", parts: {L_C1: {fitted: false}, L_C2: {fitted: true, alternate: {value: "22uF"}}}},
      {id: "v-nobead", name: "NoBead", parts: {L_FB1: {fitted: false}}}
    ],
    activeVariant: null
  };
  const spec = {net: "3V3", voltage: 3.3, source: {ref: "J1"}, loads: [{ref: "U1", current: 1}], returnNet: "GND"};
  const acBase = P.analyzeAC(doc, defs, spec, P.normalize({}), {project, variant: ""});
  assert.deepEqual(acBase.decaps.map(c => c.ref), ["C1"], "base build includes only C1 and excludes all DNP flags");
  assert.deepEqual(P.discoverSeries(doc, defs, spec, new Set(), {project, variant: ""}).parts.map(s => s.ref), ["FB1"]);

  const acAlt = P.analyzeAC(doc, defs, spec, P.normalize({}), {project, variant: "v-alt"});
  assert.deepEqual(acAlt.decaps.map(c => c.ref), ["C2"], "HighBulk variant unfits C1 and fits C2");
  near(acAlt.decaps[0].c, 22e-6, 1e-6, "HighBulk variant applies alternate capacitance 22uF to C2");

  const discNoBead = P.discoverSeries(doc, defs, spec, new Set(), {project, variant: "NoBead"});
  assert.equal(discNoBead.parts.length, 0, "NoBead variant excludes DNP series ferrite bead FB1");
}

// ---- 7. analyzeAC derived upstream loads, per-pin multiplier & dcResistance --------------------
{
  const defs = new Map([
    ["src", def("src", [rect(1, 0, 0, 1, 1), rect(2, 0, 20, 1, 1)])],
    ["p2s", def("p2s", [rect(1, -0.5, 0, 0.5, 0.5), rect(2, 0.5, 0, 0.5, 0.5)])],
    ["reg", def("reg", [rect(1, 0, 0, 1, 1), rect(2, 0, 10, 1, 1), rect(3, 0, 20, 1, 1)])],
    ["ld4", def("ld4", [rect(1, 0, 10, 0.8, 0.8), rect(2, 2, 10, 0.8, 0.8), rect(3, 4, 10, 0.8, 0.8), rect(4, 6, 10, 0.8, 0.8), rect(5, 0, 20, 1, 1)])]
  ]);
  const doc = board([
    part("j1", "J1", "src", 0, 0, {1: "5V", 2: "GND"}),
    part("fb_in", "FB1", "p2s", 10, 0, {1: "5V", 2: "5V_REG"}, {value: "100R", params: {DCR: "0.2"}}),
    part("u2", "U2", "reg", 20, 0, {1: "5V_REG", 2: "3V3", 3: "GND"}),
    part("u3", "U3", "ld4", 40, 0, {1: "3V3", 2: "3V3", 3: "3V3", 4: "3V3", 5: "GND"}),
    {id: "t5a", kind: "track", net: "5V", layer: "Top", width: 0.2, points: [[0, 0], [9.5, 0]]},
    {id: "t5b", kind: "track", net: "5V_REG", layer: "Top", width: 0.2, points: [[10.5, 0], [20, 0]]},
    {id: "t3a", kind: "track", net: "3V3", layer: "Top", width: 0.5, points: [[20, 10], [40, 10], [46, 10]]},
    {id: "tg", kind: "track", net: "GND", layer: "Top", width: 0.5, points: [[0, 20], [20, 20], [40, 20]]}
  ]);
  // Standalone per-pin AC check: 4 pins * 0.5 A = 2.0 A -> iTrans = 1.0 A.
  const acPerPin = P.analyzeAC(doc, defs, {net: "3V3", voltage: 3.3, source: {ref: "U2"}, loads: [{ref: "U3", pins: [], current: 0.5, mode: "per-pin"}], returnNet: "GND"}, P.normalize({}));
  near(acPerPin.iTransient, 1.0, 1e-4, "analyzeAC multiplies per-pin load across 4 pins");

  // analyze(..., {includeAC: true}) passes DC copper resistance into low-frequency Z(f).
  const res3 = P.analyze(doc, defs, {net: "3V3", voltage: 3.3, source: {ref: "U2"}, loads: [{ref: "U3", pins: [], current: 0.5, mode: "per-pin"}], returnNet: "GND"}, P.normalize({temperature: T}), {includeAC: true});
  const acNoDc = P.analyzeAC(doc, defs, {net: "3V3", voltage: 3.3, source: {ref: "U2"}, loads: [{ref: "U3", pins: [], current: 0.5, mode: "per-pin"}], returnNet: "GND"}, P.normalize({temperature: T}));
  assert.ok(res3.ac.zMag[0] > acNoDc.zMag[0] + 0.01, "analyze({includeAC:true}) includes solved DC copper path resistance at low f");

  // analyzeSystem({includeAC:true}) propagates derived loads to upstream 5V AC & probes behind FB1.
  const sysSetup = P.normalize({
    temperature: T,
    nets: [
      {id: "r5", net: "5V", voltage: 5.0, source: {ref: "J1"}, loads: [], returnNet: "GND"},
      {id: "r3", net: "3V3", voltage: 3.3, source: {ref: "U2"}, loads: [{ref: "U3", pins: [], current: 0.5, mode: "per-pin"}], returnNet: "GND",
        upstream: {net: "5V", ref: "U2", topology: "buck", efficiency: 0.80}}
    ]
  });
  const sys = P.analyzeSystem(doc, defs, sysSetup, {includeAC: true});
  const r5 = sys.rails.find(r => r.setup.net === "5V");
  // Derived iIn = (3.3 * 2.0) / (0.8 * 5.0) = 1.65 A -> iTransient = 0.825 A (never default 0.1 A).
  near(r5.ac.iTransient, 0.825, 1e-4, "upstream 5V analyzeAC uses propagated derived regulator load");
  assert.equal(r5.ac.probeNet, "5V_REG", "upstream 5V AC probes at downstream series sub-net 5V_REG");
}

// ---- 8. Multi-stage KCL (per-pin behind series, manual+derived on regRef, LDO+Iq, dedup) ----
{
  // 8a. detectTree() LDO auto-discovery + LDO Iq + per-pin load behind FB1 with shared GND
  const defs = new Map([
    ["src", def("src", [rect(1, 0, 0, 1, 1), rect(2, 0, 20, 1, 1)])],
    ["reg", def("reg", [rect(1, 0, 0, 1, 1), rect(2, 0, 10, 1, 1), rect(3, 0, 20, 1, 1)])],
    ["fb", def("fb", [rect(1, -0.5, 0, 0.5, 0.5), rect(2, 0.5, 0, 0.5, 0.5)])],
    ["ld3", def("ld3", [rect(1, 0, 10, 0.8, 0.8), rect(2, 2, 10, 0.8, 0.8), rect(3, 4, 10, 0.8, 0.8), rect(4, 0, 20, 1, 1)])]
  ]);
  const doc = board([
    part("j1", "J1", "src", 0, 0, {1: "5V", 2: "GND"}),
    part("u2", "U2", "reg", 20, 0, {1: "5V", 2: "3V3", 3: "GND"}, {value: "AMS1117-3.3"}),
    part("fb1", "FB1", "fb", 30, 0, {1: "3V3", 2: "3V3_FILT"}, {params: {DCR: "0.05"}}),
    part("u3", "U3", "ld3", 40, 0, {1: "3V3_FILT", 2: "3V3_FILT", 3: "3V3_FILT", 4: "GND"}),
    {id: "t5", kind: "track", net: "5V", layer: "Top", width: 0.5, points: [[0, 0], [20, 0]]},
    {id: "t3a", kind: "track", net: "3V3", layer: "Top", width: 0.5, points: [[20, 10], [29.5, 10]]},
    {id: "t3b", kind: "track", net: "3V3_FILT", layer: "Top", width: 0.5, points: [[30.5, 10], [40, 10], [44, 10]]},
    // Narrow neck on shared GND forcing current-density warning + unpoured polygon note test
    {id: "pg", kind: "polygon", net: "GND", layer: "Bottom", points: [[0, 18], [5, 18], [5, 22], [0, 22]]},
    {id: "tg1", kind: "track", net: "GND", layer: "Top", width: 0.12, points: [[0, 20], [10, 20]]},
    {id: "tg2", kind: "track", net: "GND", layer: "Top", width: 0.5, points: [[10, 20], [20, 20], [40, 20]]}
  ]);
  const autoSetup = P.normalize({
    temperature: T,
    nets: [
      {id: "r5", net: "5V", voltage: 5.0, source: {ref: "J1"}, loads: [], returnNet: "GND", maxDensity: 20},
      {id: "r3", net: "3V3", voltage: 3.3, source: {ref: "U2"}, loads: [{ref: "U3", pins: ["1", "2", "99"], current: 0.5, mode: "per-pin"}], returnNet: "GND", maxDensity: 20}
    ]
  });
  const detected = P.detectTree(doc, defs, autoSetup);
  const det3 = detected.find(n => n.net === "3V3");
  assert.ok(det3.upstream && det3.upstream.net === "5V" && det3.upstream.topology === "ldo", "detectTree detects AMS1117 as LDO from 5V");

  // Solve with explicit LDO Iq = 20 mA and per-pin load behind FB1 (2 matched pins out of ["1","2","99"]).
  const sysLdo = P.analyzeSystem(doc, defs, {
    temperature: T,
    nets: [
      {id: "r5", net: "5V", voltage: 5.0, source: {ref: "J1"}, loads: [], returnNet: "GND", maxDensity: 20},
      {id: "r3", net: "3V3", voltage: 3.3, source: {ref: "U2"}, loads: [{ref: "U3", pins: ["1", "2", "99"], current: 0.5, mode: "per-pin"}], returnNet: "GND", maxDensity: 20,
        upstream: {net: "5V", ref: "U2", topology: "ldo", iq: 0.02}}
    ]
  });
  const r5L = sysLdo.rails.find(r => r.setup.net === "5V");
  const r3L = sysLdo.rails.find(r => r.setup.net === "3V3");
  near(r3L.report.current, 1.0, 1e-4, "per-pin load behind series FB1 sums valid pins [1,2] -> 1.0 A");
  near(r5L.report.current, 1.02, 1e-4, "LDO input current = I_out (1.0 A) + Iq (0.02 A)");
  const gndSrcTerm = r5L.ret.meta.terms.findIndex(t => t.kind === "source");
  near(r5L.ret.terms[gndSrcTerm].i, -1.02, 1e-3, "shared GND source collects exact KCL return current (1.0 + 0.02 A)");
  assert.ok(r5L.report.notes.some(n => /unpoured polygon/i.test(n)), "jobSharedReturn emits unpoured polygon diagnostic note");
  const gndDenViols = sysLdo.violations.filter(v => v.net === "GND" && v.kind === "pdn-density");
  assert.equal(gndDenViols.length, 1, "shared-ground density violation deduplicated across rails in sys.violations");
}
{
  // 8b. A regulator listed as a (per-pin) load of its input rail too is one part: the larger current, not the sum, with exact KCL in the shared return
  const defs = new Map([
    ["src", def("src", [rect(1, 0, 0, 1, 1), rect(2, 0, 20, 1, 1)])],
    ["reg2p", def("reg2p", [rect(1, -0.5, 0, 0.8, 0.8), rect(4, 0.5, 0, 0.8, 0.8), rect(2, 0, 10, 1, 1), rect(3, 0, 20, 1, 1)])],
    ["ld3", def("ld3", [rect(1, 0, 10, 1, 1), rect(2, 0, 20, 1, 1)])]
  ]);
  const doc = board([
    part("j1", "J1", "src", 0, 0, {1: "5V", 2: "GND"}),
    part("u2", "U2", "reg2p", 20, 0, {1: "5V", 4: "5V", 2: "3V3", 3: "GND"}),
    part("u3", "U3", "ld3", 40, 0, {1: "3V3", 2: "GND"}),
    {id: "t5", kind: "track", net: "5V", layer: "Top", width: 0.5, points: [[0, 0], [19.5, 0], [20.5, 0]]},
    {id: "t3", kind: "track", net: "3V3", layer: "Top", width: 0.5, points: [[20, 10], [40, 10]]},
    {id: "tg", kind: "track", net: "GND", layer: "Top", width: 0.5, points: [[0, 20], [20, 20], [40, 20]]}
  ]);
  for (const [perPin, rows] of [[0.1, [["3V3", 1.65]]], [0.9, [[undefined, 0.15], ["3V3", 1.65]]]]) {
  const sys = P.analyzeSystem(doc, defs, {
    temperature: T,
    nets: [
      {id: "r5", net: "5V", voltage: 5.0, source: {ref: "J1"}, loads: [{ref: "U2", pins: ["1", "4"], current: perPin, mode: "per-pin"}], returnNet: "GND"},
      {id: "r3", net: "3V3", voltage: 3.3, source: {ref: "U2"}, loads: [{ref: "U3", current: 2.0}], returnNet: "GND",
        upstream: {net: "5V", ref: "U2", topology: "buck", efficiency: 0.80}}
    ]
  });
  const r5 = sys.rails.find(r => r.setup.net === "5V");
  const total = Math.max(2 * perPin, 1.65);
  assert.deepEqual(r5.report.loads.map(l => [l.derivedFrom, +l.current.toFixed(4)]), rows, "what the list has above the 1.65 A worked out is the listed load's own (neither multiplied by the pin count)");
  assert.deepEqual(r5.report.loads[0].pins, ["1", "4"]);
  near(r5.report.current, total, 1e-4, "total 5V current at " + perPin + " A a pin");
  const gndSrcIdx = r5.ret.meta.terms.findIndex(t => t.kind === "source");
  near(r5.ret.terms[gndSrcIdx].i, -total, 1e-3, "and it all returns to the source");
  assert.ok(r5.report.notes.some(n => /U2 is listed as a load of 5V and feeds 3V3/.test(n)), "the rail says so");
  }
}
{
  // 8c. A regulator whose output returns on another net than its input: its input current returns on the input's net, beside another rail there
  const defs = new Map([["p2", def("p2", [rect(1, 0, 0, 1, 1), rect(2, 0, 10, 1, 1)])], ["iso", def("iso", [rect(1, 0, 0, 1, 1), rect(2, 0, 10, 1, 1), rect(3, 5, 0, 1, 1), rect(4, 5, 10, 1, 1)])], ["j3", def("j3", [rect(1, 0, 0, 1, 1), rect(2, 0, 10, 1, 1), rect(3, 0, -10, 1, 1)])]]);
  const line = (net, ...points) => ({id: "t" + net, kind: "track", net, layer: "Top", width: 0.5, points});
  const doc = board([part("j1", "J1", "j3", 0, 10, {1: "5V", 2: "GND", 3: "12V"}), part("u1", "U1", "p2", 20, 0, {1: "12V"}), part("u2", "U2", "iso", 20, 10, {1: "5V", 2: "GND", 3: "3V3", 4: "AGND"}), part("u3", "U3", "p2", 40, 10, {1: "3V3", 2: "AGND"}), part("u4", "U4", "p2", 30, 25, {2: "GND", 1: "12V"}),
    line("5V", [0, 10], [20, 10]), line("3V3", [25, 10], [40, 10]), line("12V", [0, 0], [20, 0], [30, 25]), line("GND", [0, 20], [20, 20], [30, 35]), line("AGND", [25, 20], [40, 20])]);
  const sys = P.analyzeSystem(doc, defs, {temperature: T, nets: [
    {net: "5V", voltage: 5, source: {ref: "J1"}, loads: [], returnNet: "GND"}, {net: "12V", voltage: 12, source: {ref: "J1"}, loads: [{ref: "U4", current: 0.1}], returnNet: "GND"},
    {net: "3V3", voltage: 3.3, source: {ref: "U2"}, loads: [{ref: "U3", current: 2}], returnNet: "AGND", upstream: {net: "5V", ref: "U2", topology: "buck", efficiency: 0.8}}]});
  const ret = sys.returns.get("GND").res;
  near(ret.terms[ret.meta.terms.findIndex(t => t.kind === "source")].i, -1.75, 1e-3, "1.65 A into the regulator and 0.1 A of 12V return on GND");
}

// ---- 9. WaffleSignals integration in discoverSeries: multi-hop, thermal pads, F/JP, disables ---
{
  const defs = new Map([
    ["p2", def("p2", [rect(1, -0.5, 0, 0.5, 0.5), rect(2, 0.5, 0, 0.5, 0.5)])],
    ["ind3", def("ind3", [rect(1, -0.5, 0, 0.5, 0.5), rect(2, 0.5, 0, 0.5, 0.5), rect("EP", 0, 1, 1, 1, {thermal: true})])]
  ]);
  const rOff = part("r_off", "R10", "p2", 35, 0, {1: "5V", 2: "5V_DISABLED"}, {value: "1R"});
  const items = [
    part("j1", "J1", "p2", 0, 0, {1: "5V", 2: "GND"}),
    part("fb1", "FB1", "p2", 10, 0, {1: "5V", 2: "5V_1"}, {params: {DCR: "0.05"}}),
    part("l1", "L1", "ind3", 20, 0, {1: "5V_1", 2: "5V_2", EP: "GND"}, {value: "1uH", params: {DCR: "0.02"}}),
    part("f1", "F1", "p2", 30, 0, {1: "5V_2", 2: "5V_3"}),
    part("jp1", "JP1", "p2", 40, 0, {1: "5V_3", 2: "5V_4"}),
    part("r1", "R1", "p2", 25, 0, {1: "5V", 2: "5V_PU"}, {value: "100R"}),
    rOff
  ];
  const doc = board(items);
  const signals = {version: 1, signals: [], tags: [], nets: {}, series: {[rOff.id]: false}};
  const disc = P.discoverSeries(doc, defs, {net: "5V", autoSeries: true}, new Set(), {signals});
  assert.deepEqual(disc.nets, ["5V", "5V_1", "5V_2", "5V_3", "5V_4"], "4-hop chain discovered across FB, 3-pad L (ignoring EP), F fuse fallback, JP");
  assert.ok(!disc.nets.includes("5V_PU"), "100R pull-up excluded");
  assert.ok(!disc.nets.includes("5V_DISABLED"), "signals.series disable respected");
  assert.ok(!disc.nets.includes("GND"), "never steps into ground net via thermal pad");
}

// ---- 10. 1D chain sampleVectors stride, cutouts in planeC, Bottom-only headless, prepareSystem -
{
  const defs = new Map([
    ["p1", def("p1", [rect(1, 0, 0, 0.8, 0.8)])],
    ["p2", def("p2", [rect(1, 0, 0, 1, 1), rect(2, 0, 10, 1, 1)])]
  ]);
  const doc = board([
    part("j1", "J1", "p1", 0, 0, {1: "5V"}),
    part("u1", "U1", "p1", 80, 0, {1: "5V"}),
    {id: "tr_long", kind: "track", net: "5V", layer: "Top", width: 0.2, points: [[0, 0], [80, 0]]}
  ], twoLayer());
  const res = P.analyze(doc, defs, {net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 0.5}]}, P.normalize({temperature: T, pitch: 0.1}));
  assert.ok(res.supply.chain.n > 100, "narrow long trace split into >100 1D chain segments");
  const vecs = P.sampleVectors(res.supply, "Top", {maxArrows: 15});
  assert.ok(vecs.length > 0 && vecs.length <= 15, "1D chain sampleVectors respects maxArrows: got " + vecs.length);
  assert.ok(vecs.every(v => v.track === true && v.jx > 0 && Math.abs(v.jy) < 1e-6), "1D vectors flow +x along narrow track");

  // Headless pdn_analyze with Bottom-only copper & snake_case options
  const docBot = board([
    part("j1", "J1", "p2", 0, 0, {1: "3V3", 2: "GND"}, {layer: "Bottom"}),
    part("u1", "U1", "p2", 30, 0, {1: "3V3", 2: "GND"}, {layer: "Bottom"}),
    {id: "tb1", kind: "track", net: "3V3", layer: "Bottom", width: 2, points: [[0, 0], [30, 0]]},
    {id: "tbg", kind: "track", net: "GND", layer: "Bottom", width: 2, points: [[0, 10], [30, 10]]}
  ], fourLayer());
  const hl = P.headless({
    document_id: docBot.id,
    include_vectors: true,
    include_ac: true,
    setups: [{net: "3V3", voltage: 3.3, source: {ref: "J1"}, loads: [{ref: "U1", current: 1.0}], return_net: "GND", auto_series: false, ac: {ripple_pct: 2, max_transient_a: 0.5}}]
  }, {project: () => ({documents: [docBot]}), board: () => docBot, defsOf: () => defs});
  assert.equal(hl.results.length, 1);
  assert.ok(hl.results[0].vectors.length >= 2, "headless include_vectors samples Bottom copper when Top has none");
  assert.ok(hl.results[0].vectors.every(v => v.layer === "Bottom"), "vectors tagged with active Bottom layer");
  near(hl.results[0].ac.i_transient_a, 0.5, 1e-6, "headless snake_case ac.max_transient_a honored");
  near(hl.results[0].ac.z_target_ohm, 3.3 * 0.02 / 0.5, 1e-4, "headless snake_case ac.ripple_pct honored");

  // planeCapacitance subtracts cutouts on positive polygon and negative boardShape Plane layers
  const stCut = fourLayer();
  const outlinePoly = [[0, 0], [50, 0], [50, 40], [0, 40]];
  const holePts = [[10, 10], [30, 10], [30, 20], [10, 20]]; // 20x10 = 200 mm^2 cutout
  // Build clean polygon cutout test for both positive polygon and negative Plane
  const docCutNeg = board(
    [part("j1", "J1", "p2", 5, 5, {1: "3V3", 2: "GND"})],
    stCut,
    outlinePoly,
    {boardShape: {version: 1, contour: BS.orient([0, 1, 2, 3].map(i => ({kind: "line", a: outlinePoly[i], b: outlinePoly[(i + 1) % 4]})), false), cutouts: [[0, 1, 2, 3].map(i => ({kind: "line", a: holePts[i], b: holePts[(i + 1) % 4]}))]}}
  );
  assert.ok(BS.fresh(docCutNeg), "boardShape fixture valid for WaffleBoardShape.fresh");
  const docPosCut = board([
    {id: "pg", kind: "polygon", layer: "Inner 1", net: "GND", points: outlinePoly},
    {id: "ps", kind: "polygon", layer: "Inner 2", net: "3V3", points: outlinePoly},
    {id: "pc", kind: "polygon", layer: "Multi", cutout: true, points: holePts}
  ], stCut, outlinePoly);
  const acNoCut = P.analyzeAC(board(docPosCut.items.slice(0, 2), stCut, outlinePoly), defs, {net: "3V3", voltage: 3.3, source: {ref: "J1"}, loads: [], returnNet: "GND"});
  const acPosCut = P.analyzeAC(docPosCut, defs, {net: "3V3", voltage: 3.3, source: {ref: "J1"}, loads: [], returnNet: "GND"});
  const acNegCut = P.analyzeAC(docCutNeg, defs, {net: "3V3", voltage: 3.3, source: {ref: "J1"}, loads: [], returnNet: "GND"});
  near(acPosCut.plane.areaMM2, acNoCut.plane.areaMM2 - 200, 1e-4, "cutout polygon subtracted from planeCapacitance area");
  near(acNegCut.plane.areaMM2, 1800, 1e-4, "negative Plane subtracts boardShape cutout area");

}

// ---- 11. Linked schematic+PCB variant precedence, null parameter delete, bare DNP & bare numbers -
{
  const dCap = def("c0402", [rect(1, -0.5, 0, 0.5, 0.5), rect(2, 0.5, 0, 0.5, 0.5)], {parameters: {ESR: "95m"}});
  const dCapAlt = def("c0805", [rect(1, -1, 0, 1, 1), rect(2, 1, 0, 1, 1)], {value: "47uF", parameters: {ESR: "4m"}});
  const dBead = def("fb", [rect(1, -0.5, 0, 0.5, 0.5), rect(2, 0.5, 0, 0.5, 0.5)], {parameters: {DCR: "95m"}});
  const dSrc = def("p2", [rect(1, 0, 0, 1, 1), rect(2, 0, 10, 1, 1)]);
  const defs = new Map([["c0402", dCap], ["c0805", dCapAlt], ["fb", dBead], ["p2", dSrc]]);
  const pcbDoc = board([
    part("j1", "J1", "p2", 0, 0, {1: "3V3", 2: "GND"}),
    part("u1", "U1", "p2", 40, 0, {1: "3V3_FILT", 2: "GND"}),
    part("fb1", "FB1", "fb", 20, 0, {1: "3V3", 2: "3V3_FILT"}, {link: "L_FB1", value: "600R", parameters: {DCR: "50m", ESL: "100n"}}),
    part("c1", "C1", "c0402", 10, 5, {1: "3V3", 2: "GND"}, {link: "L_C1", value: "22uF", parameters: {ESR: "8m", ESL: "0.7n"}}),
    part("c2", "C2", "c0402", 12, 5, {1: "3V3", 2: "GND"}, {link: "L_C2", value: "22uF", parameters: {ESR: "8m"}}),
    part("c3", "C3", "c0402", 14, 5, {1: "3V3", 2: "GND"}, {link: "L_C3", value: "100nF", parameters: {ESR: "50m"}}),
    part("c4", "C4", "c0402", 16, 5, {1: "3V3", 2: "GND"}, {link: "L_C4", value: "100nF", parameters: {DNP: ""}}),
    part("c5", "C5", "c0402", 18, 5, {1: "3V3", 2: "GND"}, {value: "bad", parameters: {C: "1"}})
  ]);
  // Linked schematic carries different values/parameters that must NOT shadow PCB when unoverridden.
  const schDoc = {
    kind: "schematic", id: "sch-var", name: "Sch", items: [
      {id: "s-fb1", kind: "part", ref: "FB1", def: "fb", link: "L_FB1", value: "10R", parameters: {DCR: "0.4", ESL: "500n"}},
      {id: "s-c1", kind: "part", ref: "C1", def: "c0402", link: "L_C1", value: "100nF", parameters: {ESR: "50m", ESL: "2n"}},
      {id: "s-c2", kind: "part", ref: "C2", def: "c0402", link: "L_C2", value: "100nF", dnp: true, parameters: {ESR: "50m"}},
      {id: "s-c3", kind: "part", ref: "C3", def: "c0402", link: "L_C3", value: "100nF", parameters: {ESR: "50m"}},
      {id: "s-c4", kind: "part", ref: "C4", def: "c0402", link: "L_C4", value: "100nF", parameters: {DNP: ""}}
    ]
  };
  const project = {
    version: 1,
    library: [dCap, dCapAlt, dBead, dSrc],
    documents: [schDoc, pcbDoc],
    variants: [
      {id: "v-params", name: "ParamsOnly", parts: {L_C1: {params: {ESR: "3m"}}, L_C2: {fitted: true}, L_C3: {params: {ESR: null}}, L_FB1: {params: {L: "1"}}}},
      {id: "v-nodcr", name: "NoDcr", parts: {L_FB1: {params: {DCR: null}}}},
      {id: "v-alt", name: "AltDef", parts: {L_C1: {alternate: {def: "c0805"}}}}
    ]
  };
  const spec = {net: "3V3", voltage: 3.3, source: {ref: "J1"}, loads: [{ref: "U1", current: 1}], returnNet: "GND"};
  // Base build: PCB C1 (22uF, 8mΩ, 0.7nH) and PCB FB1 (50mΩ, 100nH) win over schematic; C2 excluded (sch dnp); C4 excluded (bare DNP "").
  const discBase = P.discoverSeries(pcbDoc, defs, spec, new Set(), {project});
  assert.equal(discBase.parts.length, 1);
  near(discBase.parts[0].r, 0.05, 1e-6, "unoverridden PCB DCR wins over schematic DCR");
  near(discBase.parts[0].l, 1e-7, 1e-6, "unoverridden PCB ESL wins over schematic ESL");

  const acBase = P.analyzeAC(pcbDoc, defs, spec, P.normalize({}), {project});
  assert.deepEqual(acBase.decaps.map(c => c.ref), ["C5", "C1", "C3"], "base excludes C2 (schematic dnp) and C4 (bare DNP flag '')");
  const c1Base = acBase.decaps.find(c => c.ref === "C1");
  near(c1Base.c, 22e-6, 1e-6, "unoverridden PCB capacitance 22uF wins over schematic 100nF");
  near(c1Base.esr, 0.008, 1e-6, "unoverridden PCB ESR 8m wins over schematic 50m");
  near(c1Base.esl, 0.7e-9, 1e-6, "unoverridden PCB ESL 0.7n wins over schematic 2n");
  near(acBase.decaps.find(c => c.ref === "C5").c, 1, 1e-6, "bare positive integer string C:'1' parsed consistently");

  // ParamsOnly variant: {params:{ESR:"3m"}} keeps PCB 22uF & 0.7nH; {fitted:true} fits C2 with PCB 22uF/8m; {params:{ESR:null}} deletes ESR without falling through.
  const discParams = P.discoverSeries(pcbDoc, defs, spec, new Set(), {project, variant: "v-params"});
  near(discParams.parts[0].l, 1, 1e-6, "bare positive integer string L:'1' parsed consistently");
  const acParams = P.analyzeAC(pcbDoc, defs, spec, P.normalize({}), {project, variant: "ParamsOnly"});
  const c1P = acParams.decaps.find(c => c.ref === "C1"), c2P = acParams.decaps.find(c => c.ref === "C2"), c3P = acParams.decaps.find(c => c.ref === "C3");
  near(c1P.c, 22e-6, 1e-6, "params-only variant keeps PCB capacitance 22uF instead of schematic 100nF");
  near(c1P.esr, 0.003, 1e-6, "variant params.ESR overrides PCB ESR");
  near(c1P.esl, 0.7e-9, 1e-6, "params-only variant keeps unoverridden PCB ESL 0.7n");
  near(c2P.c, 22e-6, 1e-6, "fitted:true-only variant keeps PCB capacitance 22uF");
  near(c2P.esr, 0.008, 1e-6, "fitted:true-only variant keeps PCB ESR 8m");
  near(c3P.esr, 0.02, 1e-6, "params:{ESR:null} deletes ESR and uses 100nF default (0.02 Ω) without falling through to part/def");

  // AltDef variant: alternate def c0805 replaces C1 value and def parameters (47uF, 4mΩ).
  const acAlt = P.analyzeAC(pcbDoc, defs, spec, P.normalize({}), {project, variant: "AltDef"});
  const c1Alt = acAlt.decaps.find(c => c.ref === "C1");
  near(c1Alt.c, 47e-6, 1e-6, "alternate.def updates capacitance to 47uF");
  near(c1Alt.esr, 0.004, 1e-6, "alternate.def uses alternate def ESR 4m");

  // {params: {DCR: null}} deletes FB1 DCR and falls back to FB default (0.08 Ω) instead of PCB (0.05), schematic (0.4), or def (0.095).
  const discNoDcr = P.discoverSeries(pcbDoc, defs, spec, new Set(), {project, variant: "NoDcr"});
  near(discNoDcr.parts[0].r, 0.08, 1e-6, "variant params:{DCR:null} deletes DCR and uses FB default 0.08 Ω");

  // Forwarding pre-resolved {project, resolved} (e.g. from WaffleThermal) preserves activeVariant & PCB precedence.
  const projParams = {...project, activeVariant: "v-params"};
  const resParams = WaffleVariants.resolve(projParams);
  const discPre = P.discoverSeries(pcbDoc, defs, spec, new Set(), {project: projParams, resolved: resParams});
  near(discPre.parts[0].r, 0.05, 1e-6, "{project, resolved} keeps unoverridden PCB DCR 0.05 Ω over schematic 0.4 Ω");
  near(discPre.parts[0].l, 1, 1e-6, "{project, resolved} preserves variant L:1 override");
  const acPre = P.analyzeAC(pcbDoc, defs, spec, P.normalize({}), {project: projParams, resolved: resParams});
  const c1Pre = acPre.decaps.find(c => c.ref === "C1"), c2Pre = acPre.decaps.find(c => c.ref === "C2"), c3Pre = acPre.decaps.find(c => c.ref === "C3");
  near(c1Pre.c, 22e-6, 1e-6, "{project, resolved} keeps PCB capacitance 22uF on C1");
  near(c1Pre.esr, 0.003, 1e-6, "{project, resolved} applies variant ESR 3m on C1");
  near(c1Pre.esl, 0.7e-9, 1e-6, "{project, resolved} keeps PCB ESL 0.7n on C1");
  near(c2Pre.c, 22e-6, 1e-6, "{project, resolved} keeps PCB capacitance 22uF on {fitted:true} C2");
  near(c2Pre.esr, 0.008, 1e-6, "{project, resolved} keeps PCB ESR 8m on C2 instead of schematic 50m");
  near(c3Pre.esr, 0.02, 1e-6, "{project, resolved} honors {params:{ESR:null}} deletion -> 0.02 Ω");

  // {project, resolved} + explicit variant name or activeVariant for {params:{DCR:null}}, plus invalid variant rejection.
  const projNoDcr = {...project, activeVariant: "v-nodcr"};
  const discPreNoDcr = P.discoverSeries(pcbDoc, defs, spec, new Set(), {project: projNoDcr, resolved: WaffleVariants.resolve(projNoDcr)});
  near(discPreNoDcr.parts[0].r, 0.08, 1e-6, "{project, resolved} honors {params:{DCR:null}} deletion -> 0.08 Ω");
  const discExplicit = P.discoverSeries(pcbDoc, defs, spec, new Set(), {project, resolved: WaffleVariants.resolve(project, "NoDcr"), variant: "NoDcr"});
  near(discExplicit.parts[0].r, 0.08, 1e-6, "{project, resolved, variant} honors {params:{DCR:null}} deletion -> 0.08 Ω");
  assert.throws(() => P.analyzeAC(pcbDoc, defs, spec, P.normalize({}), {project, resolved: resParams, variant: "MissingVariant"}), /no assembly variant/i);

  // Unified lookupParam prefers exact normalized key over whitespace-compact match (both allowNull=false and allowNull=true).
  const docExact = board([
    part("j1", "J1", "p2", 0, 0, {1: "3V3", 2: "GND"}),
    part("c1", "C1", "c0402", 10, 5, {1: "3V3", 2: "GND"}, {link: "L_C", value: "100nF", parameters: {RESR: "0.25", "R_ESR": "0.11"}})
  ]);
  const projExact = {version: 1, library: [dCap, dSrc], documents: [docExact], variants: [{id: "v1", name: "Exact", parts: {L_C: {params: {RESR: "0.33", "R_ESR": "0.14"}}}}]};
  near(P.analyzeAC(docExact, defs, spec, P.normalize({}), {project: projExact}).decaps[0].esr, 0.11, 1e-6, "lookupParam prefers exact R_ESR over compact RESR (allowNull=false)");
  near(P.analyzeAC(docExact, defs, spec, P.normalize({}), {project: projExact, variant: "Exact"}).decaps[0].esr, 0.14, 1e-6, "lookupParam prefers exact R_ESR over compact RESR (allowNull=true)");
}

// ---- 12. Poured-copper planeCapacitance (Signal & Plane layers with voids, plus corrupt pour fallback)
{
  const defs = new Map([["ic", def("ic", [rect(1, 0, 0, 1, 1), rect(2, 2, 0, 1, 1)])]]);
  const outlinePoly = [[0, 0], [50, 0], [50, 40], [0, 40]]; // 2000 mm^2
  const voidPoly = [[10, 10], [20, 10], [20, 20], [10, 20]]; // 100 mm^2 void
  const pourGndVoid = WafflePCBPours.region([outlinePoly, voidPoly], "Inner 1", "GND", {polygon: "pg"});
  const pourSupFull = WafflePCBPours.region([outlinePoly], "Inner 2", "3V3", {polygon: "ps"});
  const stSig4 = {version: 1, layers: S.build(["Signal", "Signal", "Signal", "Signal"]).layers};
  const stPlane4 = fourLayer();

  // 4-layer Signal stackup with poured Inner 1 (1900 mm^2) and Inner 2 (2000 mm^2).
  const docPouredSig = board([
    {id: "pg", kind: "polygon", layer: "Inner 1", net: "GND", points: outlinePoly},
    {id: "ps", kind: "polygon", layer: "Inner 2", net: "3V3", points: outlinePoly},
    part("u1", "U1", "ic", 10, 10, {1: "3V3", 2: "GND"})
  ], stSig4, outlinePoly, {pcbDrawing: {pours: [pourGndVoid, pourSupFull]}});
  const layersSig = S.get(docPouredSig).layers;
  const i1Sig = layersSig.findIndex(l => l.key === "Inner 1");
  const coreSig = layersSig[i1Sig + 1];
  const wantCSig = 8.8541878128e-12 * (coreSig.dk ?? coreSig.er) * (1900 * 1e-6) / (coreSig.thickness * 1e-3);
  const acPouredSig = P.analyzeAC(docPouredSig, defs, {net: "3V3", voltage: 3.3, source: {ref: "U1"}, loads: [], returnNet: "GND"});
  near(acPouredSig.plane.areaMM2, 1900, 1e-4, "poured Signal planeCapacitance honors poured void area (1900 mm²)");
  near(acPouredSig.plane.cF, wantCSig, 1e-4, "poured Signal planeCapacitance matches parallel-plate formula");

  // 4-layer Plane stackup with poured Inner 1 (void) and Inner 2 must NOT fall through to solid 2000 mm² outline.
  const docPouredPlane = board(docPouredSig.items, stPlane4, outlinePoly, {pcbDrawing: {pours: [pourGndVoid, pourSupFull]}});
  const acPouredPlane = P.analyzeAC(docPouredPlane, defs, {net: "3V3", voltage: 3.3, source: {ref: "U1"}, loads: [], returnNet: "GND"});
  near(acPouredPlane.plane.areaMM2, 1900, 1e-4, "poured Plane layer honors poured voids instead of solid outline");

  // Corrupt pour region falls back to underlying unpoured polygon (2000 mm^2).
  const docBadPour = board(docPouredSig.items, stSig4, outlinePoly, {
    pcbDrawing: {pours: [{layer: "Inner 1", net: "GND", polygon: "pg", count: 1, data: "!!!"}, pourSupFull]}
  });
  const acBadPour = P.analyzeAC(docBadPour, defs, {net: "3V3", voltage: 3.3, source: {ref: "U1"}, loads: [], returnNet: "GND"});
  near(acBadPour.plane.areaMM2, 2000, 1e-4, "corrupt pour region falls back to polygon outline instead of zeroing area");

  // netCurrent helper for per-pin loads (including behind series parts).
  const defsNC = new Map([
    ["fb", def("fb", [rect(1, -0.5, 0, 0.5, 0.5), rect(2, 0.5, 0, 0.5, 0.5)])],
    ["ld4", def("ld4", [rect(1, 0, 0, 0.5, 0.5), rect(2, 2, 0, 0.5, 0.5), rect(3, 4, 0, 0.5, 0.5), rect(4, 6, 0, 0.5, 0.5)])]
  ]);
  const docNC = board([
    part("fb1", "FB1", "fb", 10, 0, {1: "3V3", 2: "3V3_F"}, {params: {DCR: "0.05"}}),
    part("u3", "U3", "ld4", 30, 0, {1: "3V3", 2: "3V3", 3: "3V3_F", 4: "3V3_F"})
  ]);
  near(P.netCurrent(docNC, defsNC, {net: "3V3", loads: [{ref: "U3", current: 0.5, mode: "per-pin"}, {ref: "U3", current: 0.25, mode: "total"}]}), 2.25, 1e-6, "netCurrent sums per-pin across series sub-nets and total loads");

  // Multi-layer planeCapacitance (Top=3V3, Inner1=GND, Inner2=3V3, Bottom=GND): inner layers evaluated once per net group and summed across 3 gaps.
  const docStack4 = board([
    {id: "pt", kind: "polygon", layer: "Top", net: "3V3", points: outlinePoly},
    {id: "pi1", kind: "polygon", layer: "Inner 1", net: "GND", points: outlinePoly},
    {id: "pi2", kind: "polygon", layer: "Inner 2", net: "3V3", points: outlinePoly},
    {id: "pb", kind: "polygon", layer: "Bottom", net: "GND", points: outlinePoly},
    part("u1", "U1", "ic", 10, 10, {1: "3V3", 2: "GND"})
  ], stSig4, outlinePoly);
  const acStack4 = P.analyzeAC(docStack4, defs, {net: "3V3", voltage: 3.3, source: {ref: "U1"}, loads: [], returnNet: "GND"});
  near(acStack4.plane.areaMM2, 6000, 1e-4, "4-layer alternating planes sum overlap across all 3 dielectric gaps");

  // Shared-ground violation deduplication helper used by both finalizeSystem and pdn-view.js.
  const seen = new Set(), repSG = {sharedGround: true, returnNet: "GND"};
  const vVia = {kind: "pdn-via", net: "GND", id: "v1", at: [1, 2], title: "via"};
  const vDen = {kind: "pdn-density", net: "GND", at: [3, 4], title: "density"};
  const vSup = {kind: "pdn-via", net: "3V3", id: "v2", at: [5, 6], title: "via"};
  assert.equal(P.trackSharedViolation(seen, repSG, vVia), false);
  assert.equal(P.trackSharedViolation(seen, repSG, vVia), true, "duplicate shared-GND via violation suppressed");
  assert.equal(P.trackSharedViolation(seen, repSG, vDen), false);
  assert.equal(P.trackSharedViolation(seen, repSG, vDen), true, "duplicate shared-GND density violation suppressed");
  assert.equal(P.trackSharedViolation(seen, repSG, vSup), false);
  assert.equal(P.trackSharedViolation(seen, repSG, vSup), false, "supply-net violation is never suppressed");
}

// ---- 13. #858: MCP pdn_analyze solves all enabled rails (>8) in single-rail and multi-stage modes
{
  const defs10 = new Map([
    ["p2", def("p2", [rect(1, 0, 0, 1, 1), rect(2, 0, 4, 1, 1)])],
    ["reg", def("reg", [rect(1, 0, 0, 1, 1), rect(2, 0, 4, 1, 1), rect(3, 2, 0, 1, 1)])]
  ]);
  const items = [];
  const netList = ["5V", "V2", "V3", "V4", "V5", "V6", "V7", "V8", "1V8", "1V2"];
  const volts = [5, 3.3, 3.3, 3.3, 3.3, 3.3, 3.3, 3.3, 1.8, 1.2];
  for (let i = 0; i < netList.length; i++) {
    const net = netList[i], y = 4 + i * 8, isBuck = net === "1V8";
    items.push(part("j" + i, isBuck ? "REG9" : "J" + (i + 1), isBuck ? "reg" : "p2", 10, y, isBuck ? {1: net, 2: "GND", 3: "5V"} : {1: net, 2: "GND"}));
    items.push(part("u" + i, "U" + (i + 1), "p2", 40, y, {1: net, 2: "GND"}));
    items.push({id: "ts" + i, kind: "track", net, layer: "Top", width: 1, points: [[10, y], [40, y]]});
    items.push({id: "tg" + i, kind: "track", net: "GND", layer: "Top", width: 1, points: [[10, y + 4], [40, y + 4]]});
    if (i > 0) items.push({id: "tgb" + i, kind: "track", net: "GND", layer: "Top", width: 1, points: [[10, 4 + (i - 1) * 8 + 4], [10, y + 4]]});
  }
  items.push({id: "tin9", kind: "track", net: "5V", layer: "Top", width: 1, points: [[12, 4], [12, 4 + 8 * 8]]});
  const doc10 = board(items, twoLayer(), [[0, 0], [50, 0], [50, 90], [0, 90]]);
  doc10.pdn = P.normalize({
    temperature: T, minPitch: .25,
    nets: netList.map((net, i) => ({
      net, voltage: volts[i], source: {ref: net === "1V8" ? "REG9" : "J" + (i + 1)},
      loads: [{ref: "U" + (i + 1), current: net === "1V8" ? 2.0 : 1.0}], returnNet: "GND",
      ...(net === "1V8" ? {upstream: {net: "5V", ref: "REG9", topology: "buck", efficiency: 0.90}} : {})
    }))
  });
  const host10 = {project: () => ({documents: [doc10], library: [...defs10.values()]}), board: () => doc10, defsOf: () => defs10};
  const single10 = P.headless({}, host10);
  assert.equal(single10.saved_setups, 10);
  assert.deepEqual(single10.results.map(r => r.net), netList, "single-rail headless analyses all 10 saved rails without silent truncation");
  const inline10 = P.headless({setups: doc10.pdn.nets.map(n => ({net: n.net, voltage: n.voltage, source: n.source, loads: n.loads, return_net: n.returnNet}))}, host10);
  assert.equal(inline10.results.length, 10, "inline setups >8 are all solved");
  const ms10 = P.headless({multi_stage: true}, host10);
  const sys10 = P.analyzeSystem(doc10, defs10, doc10.pdn, {autoUpstream: true});
  assert.equal(ms10.results.length, 10, "multi_stage headless solves all 10 rails");
  assert.equal(ms10.shared_grounds[0].rails.length, 10, "shared GND covers all 10 rails");
  const r5Ms = ms10.results.find(r => r.net === "5V"), r5Sys = sys10.rails.find(r => r.setup.net === "5V").report;
  // REG9 input current = (1.8 * 2.0) / (0.9 * 5.0) = 0.8 A -> 5V total current = 1.0 + 0.8 = 1.8 A.
  near(r5Ms.current, 1.8, 1e-4, "rail #9 (1V8) propagates 0.8 A upstream into rail #1 (5V)");
  near(r5Ms.loads.find(l => l.ref === "U1").drop_v, r5Sys.loads.find(l => l.ref === "U1").drop, 1e-6, "multi_stage headless matches analyzeSystem exactly");
}

// ---- 14. #853: Multi-supply shared return uses per-supply superposition for drops, vias, density, and coupled thermal
{
  for (const m of ["thermal", "rules", "ipc2152"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const pads3 = [rect(1, 0, 0, 2, 2), rect(2, 0, 6, 2, 2)];
  const defs3 = new Map([["c", def("c", pads3)]]);
  const pl = (ref, x, y, pinNets) => part(ref, ref, "c", x, y, pinNets);
  const tr = (id, net, width, points, layer = "Top") => ({id, kind: "track", net, layer, width, points});
  // Exact #853 3-supply board: 5V (1 A, J1), 3V3 (1.5 A, J2), 1V8 (1.5 A, J3) sharing GND with a 1 mm branch gl + a 0.3 mm via on gl.
  const mkThree = (withVia = false) => {
    const items = [
      pl("J1", 10, 10, {1: "5V", 2: "GND"}), pl("U1", 60, 10, {1: "5V", 2: "GND"}),
      pl("J2", 10, 22, {1: "3V3", 2: "GND"}), pl("U2", 60, 22, {1: "3V3", 2: "GND"}),
      pl("J3", 10, 34, {1: "1V8", 2: "GND"}), pl("U3", 60, 34, {1: "1V8", 2: "GND"}),
      tr("s5", "5V", 3, [[10, 10], [60, 10]]), tr("s3", "3V3", 3, [[10, 22], [60, 22]]), tr("s18", "1V8", 3, [[10, 34], [60, 34]]),
      tr("g", "GND", 4, [[10, 16], [60, 16]]),
      ...(withVia
        ? [tr("gl_a", "GND", 1, [[10, 16], [5, 16], [5, 22]]), {id: "v_gl1", kind: "via", net: "GND", x: 5, y: 22, diameter: .6, drill: .3}, tr("gl_b", "GND", 1, [[5, 22], [5, 28], [10, 28]], "Bottom"), {id: "v_gl2", kind: "via", net: "GND", x: 10, y: 28, diameter: 1.6, drill: 1.2}]
        : [tr("gl", "GND", 1, [[10, 16], [5, 16], [5, 28], [10, 28]])]),
      tr("gb", "GND", 4, [[10, 28], [10, 40]]),
      tr("gr", "GND", 4, [[60, 16], [65, 16], [65, 28], [60, 28]]), tr("gu", "GND", 4, [[60, 28], [60, 40]])
    ];
    const d = board(items, twoLayer(), [[0, 0], [70, 0], [70, 50], [0, 50]]);
    d.pdn = P.normalize({
      temperature: T, minPitch: .25,
      nets: [
        {id: "r5", net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 1}], returnNet: "GND", maxDropPct: 3, maxDensity: 60},
        {id: "r3", net: "3V3", voltage: 3.3, source: {ref: "J2"}, loads: [{ref: "U2", current: 1.5}], returnNet: "GND", maxDropPct: 3, maxDensity: 60},
        {id: "r18", net: "1V8", voltage: 1.8, source: {ref: "J3"}, loads: [{ref: "U3", current: 1.5}], returnNet: "GND", maxDropPct: 3, maxDensity: 60}
      ]
    });
    return d;
  };
  const d3 = mkThree(false);
  const sys = P.analyzeSystem(d3, defs3, d3.pdn);
  const byNet = Object.fromEntries(sys.rails.map(r => [r.setup.net, r]));
  // Drops reflect each supply's own return path (1V8 > 70 mV fails 3% limit, 3V3 ~70 mV, 5V ~32 mV).
  assert.ok(byNet["1V8"].report.loads[0].drop > 0.070, "1V8 drop reflects shared 1 mm branch return (" + (byNet["1V8"].report.loads[0].drop * 1000).toFixed(1) + " mV)");
  assert.equal(byNet["1V8"].report.loads[0].status, "fail", "1V8 fails 3% drop limit once returns are not shorted at 0 V");
  assert.ok(byNet["3V3"].report.loads[0].drop > 0.065, "3V3 drop reflects shared 1 mm branch return (" + (byNet["3V3"].report.loads[0].drop * 1000).toFixed(1) + " mV)");
  near(byNet["5V"].report.loads[0].drop, 0.0323, 0.05, "5V drop unchanged (~32.3 mV)");
  // Each supply carries only its own return current (not shorted to J1).
  for (const [net, ref, wantI] of [["5V", "J1", -1], ["3V3", "J2", -1.5], ["1V8", "J3", -1.5]]) {
    const r = byNet[net].ret, srcIdx = r.meta.terms.findIndex(t => t.kind === "source" && t.ref === ref);
    assert.ok(srcIdx >= 0, net + " return has its own source " + ref);
    near(r.terms[srcIdx].i, wantI, 1e-3, ref + " carries its own return current " + wantI + " A");
    // Per-rail voltage reference anchors own supply return pin at 0 V and matches load ret voltage.
    const pkSrc = r.meta.padOfTerm[srcIdx];
    assert.ok(Math.abs(r.meta.voltage - r.pads[pkSrc].u[0]) < 1e-6, net + " overlay voltage is 0 V at its own supply " + ref);
    const ldIdx = r.meta.terms.findIndex(t => t.kind === "sink");
    const pkLd = r.meta.padOfTerm[ldIdx];
    near(r.meta.voltage - r.pads[pkLd].u[0], byNet[net].report.loads[0].ret, 1e-5, net + " overlay voltage at load matches report ret");
  }
  // Peak density on shared GND exceeds 60 A/mm² limit and agrees with currentsOf.
  const gndDen = byNet["1V8"].report.density.find(d => d.net === "GND");
  assert.ok(gndDen.jMax > 80 && gndDen.status === "fail", "GND peak density reflects 3 A in 1 mm branch (" + gndDen.jMax + " A/mm²)");
  assert.ok(sys.violations.some(v => v.kind === "pdn-density" && v.net === "GND"), "shared GND density violation emitted");
  // Via on shared branch gl carries 3.0 A in BOTH analyzeSystem and IPC-2152 (no longer 0 A).
  const d3Via = mkThree(true);
  const sysVia = P.analyzeSystem(d3Via, defs3, d3Via.pdn);
  const pdnVia = sysVia.rails[0].report.vias.find(v => v.id === "v_gl1");
  const ipcVia = WaffleIPC2152.check(d3Via, defs3, {source: "pdn", max_rise: 10}).rows.find(r => r.id === "v_gl1");
  assert.ok(pdnVia && ipcVia, "v_gl1 present in both PDN and IPC-2152");
  near(pdnVia.current, 3.0, 0.02, "PDN shared-branch via carries 3.0 A");
  near(pdnVia.current, ipcVia.current, 1e-3, "PDN via current matches IPC-2152");
  assert.equal(pdnVia.status, "fail", "PDN flags overloaded shared-branch via");
  assert.equal(ipcVia.ok, false, "IPC-2152 flags overloaded shared-branch via");
  // Headless multi_stage and coupled thermal history[0].worstDropV agree with analyzeSystem.
  const hl3 = P.headless({multi_stage: true}, {project: () => ({documents: [d3], library: [...defs3.values()]}), board: () => d3, defsOf: () => defs3});
  near(hl3.results.find(r => r.net === "1V8").loads[0].drop_v, byNet["1V8"].report.loads[0].drop, 1e-6, "headless multi_stage matches analyzeSystem");
  const cpl = WaffleThermal.analyze(d3, defs3, {pitch: 1, includeParts: false, coupled: true, maxCoupledIter: 2}, {});
  const unc = WaffleThermal.analyze(d3, defs3, {pitch: 1, includeParts: false, coupled: false}, {});
  near(cpl.coupled.history[0].worstDropV, byNet["1V8"].report.loads[0].drop, 1e-3, "coupled thermal history[0].worstDropV matches per-supply superposition drop");
  near(cpl.coupled.history[0].pdnPowerW, unc.report.summary.pdnPower, 1e-3, "coupled thermal history[0].pdnPowerW matches uncoupled pdnPower");
  // Split GND: cutting gl disconnects J2 & J3 from their loads -> 3V3 and 1V8 fail retOpen while 5V still passes.
  const dSplit = mkThree(false);
  dSplit.items = dSplit.items.filter(i => i.id !== "gl");
  const sysSplit = P.analyzeSystem(dSplit, defs3, dSplit.pdn);
  const spBy = Object.fromEntries(sysSplit.rails.map(r => [r.setup.net, r.report]));
  assert.equal(spBy["5V"].loads[0].status, "ok", "5V passes when its own GND path is intact");
  assert.equal(spBy["3V3"].loads[0].retOpen, true, "3V3 detects open return to its own supply J2");
  assert.equal(spBy["1V8"].loads[0].retOpen, true, "1V8 detects open return to its own supply J3");
  assert.ok(sysSplit.violations.some(v => v.kind === "pdn-open" && v.ref === "U2"), "3V3 open-return violation emitted");

  // Negative-rail return-drop signs: single-root all-negative cascade, two setups on -5V, single-root mixed-sign cascade & bipolar, and multi-supply all-negative.
  const defsNeg = new Map([
    ["c2", def("c2", [rect(1, 0, 0, 1, 1), rect(2, 0, 10, 1, 1)])],
    ["reg3", def("reg3", [rect(1, 0, 0, 1, 1), rect(2, 0, 5, 1, 1), rect(3, 0, 10, 1, 1)])]
  ]);
  const rSeg1 = len => RHO * len / (0.4 * tTop);
  // 14a. Single-root all-negative cascade (-5V -> LDO U2 -> -3.3V on GND): return drop adds to supply drop (positive).
  {
    const doc = board([
      part("j1", "J1", "c2", 0, 0, {1: "N5V", 2: "GND"}),
      part("u2", "U2", "reg3", 20, 0, {1: "N5V", 2: "N3V3", 3: "GND"}),
      part("u3", "U3", "c2", 40, 5, {1: "N3V3", 2: "GND"}),
      tr("t5", "N5V", 0.4, [[0, 0], [20, 0]]),
      tr("t3", "N3V3", 0.4, [[20, 5], [40, 5]]),
      tr("tg", "GND", 0.4, [[0, 10], [20, 10], [40, 15]])
    ]);
    const sysNeg = P.analyzeSystem(doc, defsNeg, P.normalize({
      temperature: T,
      nets: [
        {id: "n5", net: "N5V", voltage: -5, source: {ref: "J1"}, loads: [], returnNet: "GND"},
        {id: "n3", net: "N3V3", voltage: -3.3, source: {ref: "U2"}, loads: [{ref: "U3", current: 1.0}], returnNet: "GND",
          upstream: {net: "N5V", ref: "U2", topology: "ldo", iq: 0}}
      ]
    }));
    const rN3 = sysNeg.rails.find(r => r.setup.net === "N3V3").report;
    const ld = rN3.loads[0], supDrop = -3.3 - ld.supply;
    assert.ok(ld.ret > 0.01, "single-root all-negative cascade return drop is positive (" + ld.ret + " V)");
    near(ld.drop, supDrop + ld.ret, 1e-5, "single-root all-negative cascade adds return drop to supply drop");
  }
  // 14b. Single-root two setups on -5V sharing root J1 on GND: both setups have positive return drop adding to supply drop.
  {
    const doc = board([
      part("j1", "J1", "c2", 0, 0, {1: "N5V", 2: "GND"}),
      part("u1", "U1", "c2", 20, 0, {1: "N5V", 2: "GND"}),
      part("u2", "U2", "c2", 40, 0, {1: "N5V", 2: "GND"}),
      tr("t5", "N5V", 0.4, [[0, 0], [20, 0], [40, 0]]),
      tr("tg", "GND", 0.4, [[0, 10], [20, 10], [40, 10]])
    ]);
    const sysTwoNeg = P.analyzeSystem(doc, defsNeg, P.normalize({
      temperature: T,
      nets: [
        {id: "a", net: "N5V", voltage: -5, source: {ref: "J1"}, loads: [{ref: "U1", current: 1.0}], returnNet: "GND"},
        {id: "b", net: "N5V", voltage: -5, source: {ref: "J1"}, loads: [{ref: "U2", current: 1.0}], returnNet: "GND"}
      ]
    }));
    for (const rr of sysTwoNeg.rails) {
      const ld = rr.report.loads[0], supDrop = -5 - ld.supply;
      assert.ok(ld.ret > 0.01, "two -5V setups on one root have positive return drop (" + ld.ref + ": " + ld.ret + " V)");
      near(ld.drop, supDrop + ld.ret, 1e-5, "two -5V setups add return drop to supply drop");
    }
    const ld1 = sysTwoNeg.rails.find(r => r.id === "a").report.loads[0], ld2 = sysTwoNeg.rails.find(r => r.id === "b").report.loads[0];
    near(ld1.ret, 2.0 * rSeg1(19), 1e-3, "U1 return drop carries both 1 A negative loads on shared segment");
    near(ld2.ret, 2.0 * rSeg1(19) + 1.0 * rSeg1(19), 1e-3, "U2 return drop carries shared + outer segment");
  }
  // 14c. Single-root mixed-sign cascade (+5V -> inverting buck U2 -> -3.3V on GND): return currents oppose on shared trunk.
  {
    const doc = board([
      part("j1", "J1", "c2", 0, 0, {1: "5V", 2: "GND"}),
      part("u2", "U2", "reg3", 20, 0, {1: "5V", 2: "N3V3", 3: "GND"}),
      part("u5", "U5", "c2", 30, 0, {1: "5V", 2: "GND"}),
      part("u3", "U3", "c2", 40, 5, {1: "N3V3", 2: "GND"}),
      tr("t5", "5V", 0.4, [[0, 0], [20, 0], [30, 0]]),
      tr("t3", "N3V3", 0.4, [[20, 5], [40, 5]]),
      tr("tg", "GND", 0.4, [[0, 10], [20, 10], [30, 10], [40, 15]])
    ]);
    const sysMix = P.analyzeSystem(doc, defsNeg, P.normalize({
      temperature: T,
      nets: [
        {id: "p5", net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U5", current: 1.0}], returnNet: "GND"},
        {id: "n3", net: "N3V3", voltage: -3.3, source: {ref: "U2"}, loads: [{ref: "U3", current: 1.0}], returnNet: "GND",
          upstream: {net: "5V", ref: "U2", topology: "buck", efficiency: 0.88}}
      ]
    }));
    const ld5 = sysMix.rails.find(r => r.setup.net === "5V").report.loads.find(l => l.ref === "U5");
    const ld3 = sysMix.rails.find(r => r.setup.net === "N3V3").report.loads[0];
    // On [0..20] of GND, J1 collects 1 A (U5) + I_in (U2), raising GND at U5; on [20..40], U3 draws 1 A out of GND.
    assert.ok(ld5.ret > 0, "mixed-sign cascade +5V load sees positive ground rise (" + ld5.ret + " V)");
    const sysNegOnly = P.analyzeSystem(doc, defsNeg, P.normalize({
      temperature: T,
      nets: [
        {id: "p5", net: "5V", voltage: 5, source: {ref: "J1"}, loads: [], returnNet: "GND"},
        {id: "n3", net: "N3V3", voltage: -3.3, source: {ref: "U2"}, loads: [{ref: "U3", current: 1.0}], returnNet: "GND",
          upstream: {net: "5V", ref: "U2", topology: "buck", efficiency: 0.88}}
      ]
    }));
    const ld3Only = sysNegOnly.rails.find(r => r.setup.net === "N3V3").report.loads[0];
    assert.ok(ld3Only.ret > 0, "inverting regulator with no +5V load has positive return drop (" + ld3Only.ret + " V)");
    assert.ok(ld3.ret < ld3Only.ret, "+5V load raises GND toward U3, reducing -3.3V return drop (" + ld3.ret + " vs " + ld3Only.ret + ")");
  }
  // 14d. Multi-supply all-negative (-5V on J1 and -3.3V on J2 sharing GND): both return drops are positive and add to supply drop.
  {
    const doc = board([
      part("j1", "J1", "c2", 0, 0, {1: "N5V", 2: "GND"}),
      part("j2", "J2", "c2", 0, 20, {1: "N3V3", 2: "GND"}),
      part("u1", "U1", "c2", 30, 0, {1: "N5V", 2: "GND"}),
      part("u2", "U2", "c2", 30, 20, {1: "N3V3", 2: "GND"}),
      tr("t5", "N5V", 0.4, [[0, 0], [30, 0]]),
      tr("t3", "N3V3", 0.4, [[0, 20], [30, 20]]),
      tr("tg", "GND", 0.4, [[0, 10], [30, 10]]),
      tr("tgl", "GND", 0.4, [[0, 10], [0, 30]]),
      tr("tgr", "GND", 0.4, [[30, 10], [30, 30]])
    ]);
    const sysMultiNeg = P.analyzeSystem(doc, defsNeg, P.normalize({
      temperature: T,
      nets: [
        {id: "n5", net: "N5V", voltage: -5, source: {ref: "J1"}, loads: [{ref: "U1", current: 1.0}], returnNet: "GND"},
        {id: "n3", net: "N3V3", voltage: -3.3, source: {ref: "J2"}, loads: [{ref: "U2", current: 1.0}], returnNet: "GND"}
      ]
    }));
    for (const rr of sysMultiNeg.rails) {
      const ld = rr.report.loads[0], supDrop = rr.setup.voltage - ld.supply;
      assert.ok(ld.ret > 0.01, "multi-supply all-negative rail " + rr.setup.net + " has positive return drop (" + ld.ret + " V)");
      near(ld.drop, supDrop + ld.ret, 1e-5, "multi-supply all-negative rail " + rr.setup.net + " adds return drop to supply drop");
    }
  }
}

console.log("pdn-multistage-ac tests passed");
