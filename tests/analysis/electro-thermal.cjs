"use strict";
const assert = require("node:assert/strict");
for (const m of ["model", "stackup", "pcb-pours", "pdn", "variants", "thermal"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const TH = WaffleThermal, P = WafflePDN, S = WaffleStackup;
const rel = (a, b) => Math.abs(a - b) / Math.max(Math.abs(b), 1e-12);
const near = (a, b, tol, m) => assert.ok(rel(a, b) <= tol, `${m || ""}: got ${a} vs want ${b} (${(rel(a, b) * 100).toFixed(3)}%)`);

const rect = (n, x, y, w, h, extra = {}) => ({number: String(n), x, y, w, h, shape: "rect", ...extra});
const def = (id, pads, parameters) => ({id, name: id, footprint: {pads, shapes: []}, ...(parameters ? {parameters} : {})});
const part = (id, ref, d, x, y, pinNets, extra = {}) => ({id, kind: "part", ref, def: d, value: "", x, y, angle: 0, layer: "Top", pinNets, ...extra});
const twoLayer = () => ({version: 1, layers: S.build(["Signal", "Signal"]).layers});
const board = (items, extra = {}) => ({kind: "pcb", id: "b-et", name: "ET", grid: .25, outline: [[0, 0], [60, 0], [60, 40], [0, 40]], notes: [], stackup: twoLayer(), items, ...extra});

// ---- 1. One-resistor & two-resistor Tj, energy conservation, and deposited power agreement ----
{
  const defs = new Map([
    ["qfn", def("qfn", [rect(1, -2, 0, 1, 1), rect(2, 2, 0, 1, 1), rect(3, 0, 0, 3, 3)], {ThetaJB: "15", TjMax: "125"})],
    ["hs_ic", def("hs_ic", [rect(1, -2, 0, 1, 1), rect(2, 2, 0, 1, 1), rect(3, 0, 0, 3, 3)], {ThetaJB: "20", ThetaJC: "4", ThetaCA: "16", TjMax: "125"})]
  ]);
  const doc = board([
    part("u1", "U1", "qfn", 18, 20, {1: "5V", 2: "GND"}, {parameters: {"Power Dissipation": "2.0 W"}}),
    part("u2", "U2", "hs_ic", 42, 20, {1: "5V", 2: "GND"}, {parameters: {"Power Dissipation": "2.0 W"}})
  ]);
  const r = TH.analyze(doc, defs, TH.normalize({ambient: 25, includePDN: false, pitch: 1}));
  const u1 = r.report.parts.find(p => p.ref === "U1");
  const u2 = r.report.parts.find(p => p.ref === "U2");
  const srcU2 = r.job.meta.sources.parts.find(p => p.ref === "U2");
  assert.ok(u1 && u2 && srcU2, "both powered parts and sources reported");
  // U1: one-resistor (no ThetaJC) -> Tj = T_board + P * ThetaJB = T_board + 30 °C.
  near(u1.tj - u1.temperature, 2.0 * 15, 0.01, "U1 one-resistor Tj = T_board + P * θJB");
  near(u1.boardPower + u1.topPower, u1.power, 1e-3, "U1 energy conservation");
  assert.equal(u1.tjMax, 125);
  near(u1.margin, 125 - u1.tj, 0.01, "U1 margin = TjMax - Tj");
  // U2: two-resistor with R_JB = 20, R_top = 4 + 16 = 20 -> implicit Norton split in FVM solve.
  const wantU2Tj = 25 + (2.0 + (u2.temperature - 25) / 20) / (1 / 20 + 1 / 20);
  near(u2.tj, wantU2Tj, 0.01, "U2 two-resistor Tj with top heatsink path");
  assert.ok(u2.tj >= u2.temperature, `U2 junction (${u2.tj} °C) must be >= board (${u2.temperature} °C)`);
  near(u2.boardPower + u2.topPower, u2.power, 1e-3, "U2 two-resistor energy conservation (pBoard + pTop === power)");
  near(srcU2.boardPower, u2.boardPower, 1e-3, "deposited job.meta.sources.parts[].boardPower agrees with report.parts[].boardPower");
  assert.ok(u2.topPower > 0.5 && u2.boardPower < 2.0, `U2 splits power to top (${u2.topPower} W) and board (${u2.boardPower} W)`);
  assert.ok(u2.tj < u1.tj, "top heatsink path keeps U2 junction cooler than board-only U1 at same power");
  assert.ok(Math.abs(r.result.balance) < 1e-4, "FVM energy balance closes with Norton top conductance");
  assert.ok(r.report.assumptions.some(a => /θJC/.test(a)), "assumptions reflect two-resistor top cooling");
  assert.ok(r.report.assumptions.some(a => /One temperature/.test(a)), "uncoupled assumption kept when coupled is false");
}

// ---- 2. Tj > TjMax alert flagging & signed pBoard when board is hotter than Tj -----------------
{
  const defs = new Map([["hot", def("hot", [rect(1, 0, 0, 2, 2)], {ThetaJB: "40", TjMax: "100"})]]);
  const doc = board([part("u1", "U1", "hot", 30, 20, {}, {parameters: {"Power Dissipation": "3.0 W"}})]);
  const r = TH.analyze(doc, defs, TH.normalize({ambient: 25, includePDN: false, pitch: 1}));
  const u1 = r.report.parts[0];
  assert.ok(u1.tj > 145, "high power + θJB=40 exceeds 100 °C TjMax");
  assert.equal(u1.status, "fail");
  assert.equal(r.report.summary.overJunctionLimit, 1);

  // Direct solveJunction energy conservation when boardRise > power * rTop (pBoard < 0).
  const jHot = TH.solveJunction(0.5, 80, 25, {thetaJB: 20, rTop: 20, tjMax: 125});
  assert.ok(jHot.pBoard < 0 && jHot.pTop > 0.5, "heat flows from hot board through package to cooler top");
  near(jHot.pBoard + jHot.pTop, 0.5, 1e-12, "solveJunction preserves signed energy conservation");

  // Full board solve where a hot neighbor heats the board under a low-power two-resistor IC.
  const defs2 = new Map([
    ["heater", def("heater", [rect(1, 0, 0, 2, 2)], {ThetaJB: "10"})],
    ["ic", def("ic", [rect(1, 0, 0, 3, 3)], {ThetaJB: "20", ThetaJC: "4", ThetaCA: "16", TjMax: "125"})]
  ]);
  const doc2 = board([
    part("u1", "U1", "heater", 28, 20, {}, {parameters: {"Power Dissipation": "10 W"}}),
    part("u2", "U2", "ic", 32, 20, {}, {parameters: {"Power Dissipation": "0.1 W"}})
  ]);
  const r2b = TH.analyze(doc2, defs2, TH.normalize({ambient: 25, includePDN: false, pitch: 1}));
  const lowIc = r2b.report.parts.find(p => p.ref === "U2");
  assert.ok(lowIc.boardPower < 0 && lowIc.topPower > lowIc.power, "adjacent hotspot drives heat out through IC top path");
  near(lowIc.boardPower + lowIc.topPower, lowIc.power, 1e-3, "signed boardPower + topPower === power on heated board");
}

// ---- 3. Local via-barrel I²R deposit in depositPDN ----------------------------------------------
{
  const defs = new Map([["pad", def("pad", [rect(1, 0, 0, 2, 2)])]]);
  const doc = board([
    part("j1", "J1", "pad", 10, 20, {1: "5V"}),
    part("u1", "U1", "pad", 10, 20, {1: "5V"}, {layer: "Bottom"}),
    {id: "v1", kind: "via", net: "5V", x: 10, y: 20, diameter: 0.6, drill: 0.3, layer: "Multi"}
  ], {
    pdn: {nets: [{id: "p1", net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 5}], returnNet: ""}]}
  });
  const r = TH.analyze(doc, defs, TH.normalize({ambient: 25, includeParts: false, includePDN: true, pitch: 1}));
  assert.ok(r.report.summary.pdnPower > 0.01, "via barrel I²R power deposited into thermal map");
  assert.ok(r.report.summary.maxRise > 0, "via barrel heats board locally");
  assert.ok(Math.hypot(r.report.summary.at[0] - 10, r.report.summary.at[1] - 20) < 3, "peak temperature sits right at the via");
}

// ---- 4. Coupled electro-thermal iteration: ρ(T) feedback raises drop & power and converges ------
{
  // Narrow high-current copper trace carrying 4 A across 40 mm on a 60x40 mm board.
  const defs = new Map([["pad", def("pad", [rect(1, 0, 0, 2, 2)])]]);
  const doc = board([
    part("j1", "J1", "pad", 10, 20, {1: "5V"}),
    part("u1", "U1", "pad", 50, 20, {1: "5V"}),
    {id: "tr1", kind: "track", net: "5V", layer: "Top", width: 0.5, points: [[10, 20], [50, 20]]}
  ], {
    pdn: {temperature: 25, nets: [{id: "p1", net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 4.0}], returnNet: ""}]}
  });
  const uncoupled = TH.analyze(doc, defs, TH.normalize({ambient: 25, includeParts: false, includePDN: true, coupled: false, pitch: 1}));
  const coupled = TH.analyzeCoupled(doc, defs, TH.normalize({ambient: 25, includeParts: false, includePDN: true, pitch: 1}), {maxIter: 8, tolC: 0.2});
  assert.equal(coupled.coupled.converged, true, "coupled iteration should converge");
  assert.equal(coupled.coupled.runaway, false, "moderate load should not run away");
  assert.ok(coupled.coupled.iterations >= 2, "took at least 2 iterations to verify convergence");
  const p0 = uncoupled.report.summary.pdnPower;
  const p1 = coupled.report.summary.pdnPower;
  const d0 = coupled.coupled.history[0].worstDropV;
  const d1 = coupled.coupled.history.at(-1).worstDropV;
  assert.ok(p1 > p0 * 1.05, `coupled ρ(T) feedback should raise I²R power (${p1} W vs cold ${p0} W)`);
  assert.ok(d1 > d0 * 1.05, `coupled ρ(T) feedback should raise voltage drop (${d1} V vs cold ${d0} V)`);
  assert.ok(coupled.report.summary.maxRise > uncoupled.report.summary.maxRise * 1.05, "coupled temperature rise exceeds uncoupled cold-ρ estimate");
  assert.ok(coupled.report.assumptions.some(a => /Coupled electro-thermal/.test(a)), "coupled assumption reported");
}

// ---- 5. Coupled two-resistor convergence (no Picard oscillation) + PDN together ------------------
{
  const defs = new Map([
    ["pad", def("pad", [rect(1, 0, 0, 2, 2)])],
    ["hs_ic", def("hs_ic", [rect(1, -2, 0, 1, 1), rect(2, 2, 0, 1, 1), rect(3, 0, 0, 3, 3)], {ThetaJB: "20", ThetaJC: "4", ThetaCA: "16", TjMax: "125"})]
  ]);
  const docOnlyIC = board([part("u1", "U1", "hs_ic", 30, 20, {1: "5V"}, {parameters: {"Power Dissipation": "0.5 W"}})]);
  const c0 = TH.analyzeCoupled(docOnlyIC, defs, TH.normalize({ambient: 25, includePDN: false, pitch: 1}), {maxIter: 8});
  assert.equal(c0.coupled.converged, true, "0.5W two-resistor IC converges without Picard oscillation");
  assert.equal(c0.coupled.runaway, false);
  const ic0 = c0.report.parts[0];
  assert.ok(ic0.tj >= ic0.temperature);
  near(ic0.boardPower + ic0.topPower, ic0.power, 1e-3, "coupled 0.5W IC energy conservation");

  const docBoth = board([
    part("j1", "J1", "pad", 10, 20, {1: "5V"}),
    part("u1", "U1", "hs_ic", 48, 20, {1: "5V"}, {parameters: {"Power Dissipation": "1.5 W"}}),
    {id: "tr1", kind: "track", net: "5V", layer: "Top", width: 0.5, points: [[10, 20], [46, 20]]}
  ], {
    pdn: {temperature: 25, nets: [{id: "p1", net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 3.5}], returnNet: ""}]}
  });
  const cBoth = TH.analyzeCoupled(docBoth, defs, TH.normalize({ambient: 25, includeParts: true, includePDN: true, pitch: 1}), {maxIter: 10, tolC: 0.3});
  assert.equal(cBoth.coupled.converged, true, "coupled PDN + two-resistor IC converges");
  assert.equal(cBoth.coupled.runaway, false);
  const ic1 = cBoth.report.parts.find(p => p.ref === "U1");
  const src1 = cBoth.job.meta.sources.parts.find(p => p.ref === "U1");
  assert.ok(ic1.tj >= ic1.temperature, "coupled two-resistor Tj >= board temperature");
  near(ic1.boardPower + ic1.topPower, ic1.power, 1e-3, "coupled PDN+IC energy conservation");
  near(src1.boardPower, ic1.boardPower, 1e-3, "coupled deposited boardPower agrees with report");
  assert.ok(cBoth.coupled.history.at(-1).pdnPowerW > cBoth.coupled.history[0].pdnPowerW, "PDN power increases under coupled IC+trace heating");
}

// ---- 6. normalizePackages filtering, omitted setup guard, and variant override precedence -------
{
  const norm = TH.normalize({packages: {
    U1: {thetaJB: "bad", thetaJC: 5, tjMax: NaN, thetaCA: ""},
    U2: {thetaJB: "nope", thetaJA: undefined},
    U3: {thetaJB: -3, tjMax: 500}
  }});
  assert.deepEqual(norm.packages.U1, {thetaJC: 5}, "invalid/empty package fields omitted without storing nulls");
  assert.equal(norm.packages.U2, undefined, "all-invalid package entry omitted");
  assert.deepEqual(norm.packages.U3, {thetaJB: .05, tjMax: 300}, "finite numeric fields clamped to bounds");

  const dLib = def("d1", [rect(1, 0, 0, 4, 4)], {ThetaJB: "40", ThetaJC: "8", TjMax: "125", "Power Dissipation": "1.0 W"});
  const defs = new Map([["d1", dLib]]);
  // Omitting setup does not throw and uses DEFAULTS.hTop/hBottom.
  const noSetup = TH.packageModel(part("u1", "U1", "d1", 10, 10, {}, {}), dLib);
  assert.equal(noSetup.thetaJB, 40);
  assert.ok(noSetup.rTop > 8, "rTop falls back to default convection when setup omitted");

  // Variant precedence: board part beats schematic & library when no variant overrides the part.
  const pcbPart = part("u1", "U1", "d1", 20, 20, {}, {link: "L1", parameters: {ThetaJB: "18", "Power Dissipation": "2.0 W"}});
  const schDoc = {kind: "schematic", id: "sch1", name: "Sch", items: [
    {id: "s1", kind: "part", ref: "U1", def: "d1", link: "L1", parameters: {ThetaJB: "30", "Power Dissipation": "0.8 W"}}
  ]};
  const pcbDoc = board([pcbPart]);
  const projBase = {name: "VarTest", library: [dLib], documents: [schDoc, pcbDoc]};
  const rBase = TH.analyze(pcbDoc, defs, TH.normalize({includePDN: false, pitch: 2}), {project: projBase});
  assert.equal(rBase.report.parts[0].thetaJB, 18, "board-level ThetaJB not shadowed by non-overriding WaffleVariants resolve()");
  assert.equal(rBase.report.parts[0].power, 2, "board-level power not shadowed when variant does not override part");

  // Active variant override DOES beat board part; panel override beats active variant.
  const projVar = {...projBase, activeVariant: "v1", variants: [{id: "v1", name: "HiTemp", parts: {L1: {params: {ThetaJB: "9", "Power Dissipation": "2.5 W"}}}}]};
  const rVar = TH.analyze(pcbDoc, defs, TH.normalize({includePDN: false, pitch: 2}), {project: projVar});
  assert.equal(rVar.report.parts[0].thetaJB, 9, "active variant override beats board parameter");
  assert.equal(rVar.report.parts[0].power, 2.5, "active variant power override beats board parameter");

  const rPanel = TH.analyze(pcbDoc, defs, TH.normalize({includePDN: false, pitch: 2, power: {U1: 3.0}, packages: {U1: {thetaJB: 6}}}), {project: projVar});
  assert.equal(rPanel.report.parts[0].thetaJB, 6, "panel package override beats variant");
  assert.equal(rPanel.report.parts[0].power, 3, "panel power override beats variant");
}

// ---- 7. ThetaJC without ThetaCA (areaMM2 convection) and Bottom-side parts ----------------------
{
  const defs = new Map([["ic", def("ic", [rect(1, 0, 0, 4, 4)], {ThetaJB: "15", ThetaJC: "5", TjMax: "125"})]]);
  const topPart = part("u1", "U1", "ic", 15, 20, {}, {layer: "Top", parameters: {"Power Dissipation": "1.5 W"}});
  const botPart = part("u2", "U2", "ic", 45, 20, {}, {layer: "Bottom", parameters: {"Power Dissipation": "1.5 W"}});
  const doc = board([topPart, botPart]);
  const setup = TH.normalize({ambient: 25, air: "custom", hTop: 80, hBottom: 10, includePDN: false, pitch: 1});
  const r = TH.analyze(doc, defs, setup);
  const u1 = r.report.parts.find(p => p.ref === "U1"), u2 = r.report.parts.find(p => p.ref === "U2");
  const pkg1 = r.job.meta.sources.parts.find(p => p.ref === "U1").pkg;
  const pkg2 = r.job.meta.sources.parts.find(p => p.ref === "U2").pkg;
  assert.ok(pkg1.rTop < pkg2.rTop, `higher hTop gives lower rTop for Top (${pkg1.rTop}) vs Bottom (${pkg2.rTop})`);
  assert.ok(u1.tj < u2.tj, `Top part with higher hTop runs cooler (${u1.tj} °C) than Bottom part (${u2.tj} °C)`);
  near(u2.boardPower + u2.topPower, u2.power, 1e-3, "Bottom-side two-resistor energy conservation");
  // Verify samplePartBoard sampled bottom layer (layers[1]) for Bottom part.
  assert.ok(r.report.layers[1].maxRise > 1, "Bottom-side part heats bottom copper layer");
}

// ---- 8. Coupled planar copper pour + series passive I²R + multi-rail analyzeSystem --------------
{
  const defs = new Map([
    ["pad", def("pad", [rect(1, 0, 0, 3, 3)])],
    ["two", def("two", [rect(1, -1.5, 0, 1, 1), rect(2, 1.5, 0, 1, 1)])]
  ]);
  const doc = board([
    part("j1", "J1", "pad", 8, 20, {1: "12V", 2: "GND"}),
    part("vr1", "VR1", "two", 22, 20, {1: "12V", 2: "5V"}),
    // Narrow 12V feed + wide 5V planar pour polygon + series bead FB1 -> 5V_FILT -> U1.
    {id: "t12", kind: "track", net: "12V", layer: "Top", width: 0.4, points: [[8, 20], [20.5, 20]]},
    {id: "poly5", kind: "polygon", net: "5V", layer: "Top", points: [[23, 16], [36, 16], [36, 24], [23, 24]]},
    part("fb1", "FB1", "two", 37.5, 20, {1: "5V", 2: "5V_FILT"}, {value: "0.2", parameters: {DCR: "0.25"}}),
    {id: "t5f", kind: "track", net: "5V_FILT", layer: "Top", width: 0.4, points: [[39, 20], [52, 20]]},
    part("u1", "U1", "pad", 52, 20, {1: "5V_FILT", 2: "GND"})
  ], {
    pdn: {
      temperature: 25,
      nets: [
        {id: "n12", net: "12V", voltage: 12, source: {ref: "J1"}, loads: [], returnNet: ""},
        {id: "n5", net: "5V", voltage: 5, source: {ref: "VR1"}, loads: [{ref: "U1", current: 2.0}], returnNet: "",
          upstream: {net: "12V", ref: "VR1", topology: "buck", efficiency: 0.9}}
      ]
    }
  });
  const uncoupled = TH.analyze(doc, defs, TH.normalize({ambient: 25, includeParts: false, includePDN: true, pitch: 1}));
  const coupled = TH.analyzeCoupled(doc, defs, TH.normalize({ambient: 25, includeParts: false, includePDN: true, pitch: 1}), {maxIter: 8, tolC: 0.25});
  assert.equal(coupled.coupled.converged, true, "multi-rail + planar pour + series coupled converges");
  assert.ok(coupled.report.summary.pdnPower > uncoupled.report.summary.pdnPower, "coupled raises planar/track PDN power");
  assert.ok(coupled.report.summary.pdnSeriesPower > 0.5, "series bead I²R deposited");
  assert.ok(coupled.coupled.history.at(-1).worstDropV > coupled.coupled.history[0].worstDropV, "coupled ρ(T) raises multi-rail drop");
}

// ---- 9. Thermal runaway gating (iter >= 1), negative sink rise, out-of-board sort, pdnResults ---
{
  // High ambient + heavy PDN load exceeding 350 °C: must NOT abort on iter === 0 before feedback runs.
  const defs = new Map([["pad", def("pad", [rect(1, 0, 0, 2, 2)])]]);
  const docRunaway = board([
    part("j1", "J1", "pad", 10, 20, {1: "5V"}),
    part("u1", "U1", "pad", 50, 20, {1: "5V"}),
    {id: "tr1", kind: "track", net: "5V", layer: "Top", width: 0.3, points: [[10, 20], [50, 20]]}
  ], {
    pdn: {temperature: 25, nets: [{id: "p1", net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 6.0}], returnNet: ""}]}
  });
  const runOut = TH.analyzeCoupled(docRunaway, defs, TH.normalize({ambient: 200, includeParts: false, includePDN: true, pitch: 1}), {maxIter: 6});
  assert.equal(runOut.coupled.runaway, true, "extreme over-temperature triggers thermal runaway");
  assert.ok(runOut.coupled.iterations >= 2, `runaway must not trigger on iter 0 before feedback (ran ${runOut.coupled.iterations} iter)`);

  // Negative fixed-sink rise must not be clamped to 0 in analyzeCoupled relaxation.
  const docCold = board([]);
  const cold = TH.analyzeCoupled(docCold, new Map(), TH.normalize({
    ambient: 25, includeParts: false, includePDN: false, pitch: 2,
    sinks: [{side: "top", box: [0, 0, 20, 40], mode: "fixed", rise: -15}]
  }), {maxIter: 4});
  assert.ok(cold.result.tMax < 0 && cold.result.layers[0].max < 0 && cold.result.layers[0].mean < 0, "negative rises preserved without clamping to 0");
  assert.ok(cold.result.layers[0].maxAt && cold.result.tMaxAt && cold.result.tMaxLayer >= 0, "peak coords and layer preserved");

  // Powered part outside board outline produces null rise/tj and sorts cleanly without NaN.
  const defsOut = new Map([["qfn", def("qfn", [rect(1, 0, 0, 2, 2)], {ThetaJB: "20"})]]);
  const docOut = board([
    part("u1", "U1", "qfn", 200, 200, {}, {parameters: {"Power Dissipation": "1.0 W"}}),
    part("u2", "U2", "qfn", 30, 20, {}, {parameters: {"Power Dissipation": "1.0 W"}}),
    part("u3", "U3", "qfn", 210, 210, {}, {parameters: {"Power Dissipation": "0.5 W"}})
  ]);
  const rOut = TH.analyze(docOut, defsOut, TH.normalize({includePDN: false, pitch: 2}));
  assert.equal(rOut.report.parts[0].ref, "U2", "on-board part sorts ahead of out-of-board parts");
  const off = rOut.report.parts.find(p => p.ref === "U1");
  assert.equal(off.rise, null); assert.equal(off.temperature, null); assert.equal(off.tj, null);

  // pdnResults returns consistent {out, notes, reports: []} when WafflePDN is missing.
  const savedPDN = globalThis.WafflePDN;
  globalThis.WafflePDN = undefined;
  try {
    const missing = TH.pdnResults(docCold, new Map());
    assert.deepEqual(missing.reports, []);
    assert.ok(Array.isArray(missing.out) && missing.notes.length > 0);
  } finally { globalThis.WafflePDN = savedPDN; }
}

// ---- 10. Headless coupled + packages + async runCoupled & cancellation ---------------------------
async function runAsyncTests() {
  const defs = new Map([
    ["pad", def("pad", [rect(1, 0, 0, 2, 2)])],
    ["hs", def("hs", [rect(1, -1, 0, 1, 1), rect(2, 1, 0, 1, 1)], {ThetaJB: "20"})]
  ]);
  const doc = board([
    part("j1", "J1", "pad", 10, 20, {1: "5V"}),
    part("u1", "U1", "hs", 50, 20, {1: "5V"}, {parameters: {"Power Dissipation": "1.0 W"}}),
    {id: "tr1", kind: "track", net: "5V", layer: "Top", width: 0.5, points: [[10, 20], [49, 20]]}
  ], {
    pdn: {temperature: 25, nets: [{id: "p1", net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 3.0}], returnNet: ""}]}
  });
  const host = {project: () => ({documents: [doc], library: [...defs.values()]}), board: () => doc, defsOf: () => defs};
  const hOut = TH.headless({coupled: true, max_iter: 6, pitch: 1, packages: {U1: {thetaJB: 12, thetaJC: 3, thetaCA: 7, tjMax: 115}}}, host);
  assert.equal(hOut.coupled.converged, true, "headless coupled converges");
  assert.equal(hOut.parts[0].tjMax, 115, "headless packages override applied");
  assert.ok(hOut.assumptions.some(a => /Coupled electro-thermal/.test(a)), "headless coupled assumption");

  const phases = [];
  const handle = TH.runCoupled(doc, defs, TH.normalize({ambient: 25, includeParts: true, includePDN: true, coupled: true, pitch: 1}), {
    onProgress: v => phases.push(v.phase)
  });
  const asyncRes = await handle.promise;
  assert.equal(asyncRes.coupled.converged, true, "runCoupled resolves and converges");
  assert.ok(phases.includes("iter"), "runCoupled reports iteration progress");
  const syncRes = TH.analyzeCoupled(doc, defs, TH.normalize({ambient: 25, includeParts: true, includePDN: true, coupled: true, pitch: 1}));
  near(asyncRes.report.summary.maxTemperature, syncRes.report.summary.maxTemperature, 1e-4, "runCoupled matches analyzeCoupled");

  const cancelHandle = TH.runCoupled(doc, defs, TH.normalize({ambient: 25, includeParts: true, includePDN: true, coupled: true, pitch: 1}));
  const rej = assert.rejects(cancelHandle.promise, /Cancelled\./);
  cancelHandle.cancel();
  await rej;

  // ---- 11. Low-margin warn status, pad-less fallback, invalid tempField guard, variants, & multi-rail runCoupled ----
  // 11a. Low-margin ("warn") boundary in solveJunction & report (0 <= margin < 15 °C).
  assert.equal(TH.solveJunction(1, 10, 25, {thetaJB: 65, rTop: null, tjMax: 100}).status, "warn", "margin === 0 -> warn");
  assert.equal(TH.solveJunction(1, 10, 25, {thetaJB: 50.1, rTop: null, tjMax: 100}).status, "warn", "margin === 14.9 -> warn");
  assert.equal(TH.solveJunction(1, 10, 25, {thetaJB: 50, rTop: null, tjMax: 100}).status, "ok", "margin === 15 -> ok");
  assert.equal(TH.solveJunction(1, 10, 25, {thetaJB: 65.1, rTop: null, tjMax: 100}).status, "fail", "margin < 0 -> fail");

  const defsWarn = new Map([["qfn", def("qfn", [rect(1, 0, 0, 4, 4)], {ThetaJB: "20", TjMax: "110"})]]);
  const docWarn = board([part("u1", "U1", "qfn", 30, 20, {}, {parameters: {"Power Dissipation": "0.3 W"}})]);
  const rWarn = TH.analyze(docWarn, defsWarn, TH.normalize({ambient: 25, includePDN: false, pitch: 1}));
  const pWarn = rWarn.report.parts[0];
  assert.ok(pWarn.margin >= 0 && pWarn.margin < 15, `expected 0 <= margin < 15, got ${pWarn.margin}`);
  assert.equal(pWarn.status, "warn", "0 <= margin < 15 reports status === 'warn'");
  assert.equal(rWarn.report.summary.overJunctionLimit, 0);

  // 11b. Pad-less part deposits into 2x2 mm fallback box and samplePartBoard reads matching finite rise.
  const defsNoPad = new Map([["nopad", def("nopad", [], {ThetaJB: "15"})]]);
  const docNoPad = board([part("u1", "U1", "nopad", 30, 20, {}, {parameters: {"Power Dissipation": "1.5 W"}})]);
  const rNoPad = TH.analyze(docNoPad, defsNoPad, TH.normalize({ambient: 25, includePDN: false, pitch: 1}));
  assert.ok(rNoPad.report.parts[0].rise > 5, "pad-less part heats board via 2x2 mm box");
  assert.ok(Math.abs(rNoPad.result.balance) < 1e-4, "pad-less energy balance closes");

  // 11c. depositPDN with malformed tempField (nx=0, h=0) uses WaffleCopperSolver.sampleTempField guard safely.
  const qBad = [new Float64Array(60 * 40), new Float64Array(60 * 40)];
  const gBad = {x0: 0, y0: 0, nx: 60, ny: 40, h: 1};
  const pdnSingle = P.analyze(doc, defs, doc.pdn.nets[0], doc.pdn);
  const depValid = TH.depositPDN(pdnSingle.supply, [new Float64Array(60 * 40), new Float64Array(60 * 40)], gBad, new Map([["Top", 0], ["Bottom", 1]]), doc, defs, null);
  const depGuard = TH.depositPDN(pdnSingle.supply, qBad, gBad, new Map([["Top", 0], ["Bottom", 1]]), doc, defs, {x0: 0, y0: 0, nx: 0, ny: 0, h: 0, T: [new Float32Array(1)]});
  near(depGuard.copper, depValid.copper, 1e-12, "invalid tempField dimensions guard falls back cleanly to baseRho");

  // 11d. Variant overrides forwarded to PDN in analyze(), analyzeCoupled(), runCoupled(), and opts.pdnSetup in analyze().
  const defsVar = new Map([
    ["pad", def("pad", [rect(1, 0, 0, 2, 2)])],
    ["two", def("two", [rect(1, -1.5, 0, 1, 1), rect(2, 1.5, 0, 1, 1)])]
  ]);
  const docVar = board([
    part("j1", "J1", "pad", 10, 20, {1: "5V"}),
    part("fb1", "FB1", "two", 25, 20, {1: "5V", 2: "5V_FILT"}, {link: "L_FB1", parameters: {DCR: "0.01"}}),
    part("u1", "U1", "pad", 45, 20, {1: "5V_FILT"}),
    {id: "t1", kind: "track", net: "5V", layer: "Top", width: 1.0, points: [[10, 20], [23.5, 20]]},
    {id: "t2", kind: "track", net: "5V_FILT", layer: "Top", width: 1.0, points: [[26.5, 20], [45, 20]]}
  ]);
  const pdnSetupVar = {temperature: 25, nets: [{id: "p1", net: "5V", voltage: 5, source: {ref: "J1"}, loads: [{ref: "U1", current: 2.0}], returnNet: ""}]};
  const docVarWithPdn = {...docVar, pdn: pdnSetupVar};
  const projVar = {
    name: "PdnVar", library: [...defsVar.values()], documents: [docVarWithPdn], activeVariant: "hi",
    variants: [{id: "hi", name: "HiDCR", parts: {L_FB1: {params: {DCR: "1.0"}}}}]
  };
  const pdnRef = P.analyze(docVarWithPdn, defsVar, pdnSetupVar.nets[0], pdnSetupVar, {project: projVar});
  const thBase = TH.analyze(docVarWithPdn, defsVar, TH.normalize({includeParts: false, includePDN: true, pitch: 1}));
  const thVar = TH.analyze(docVarWithPdn, defsVar, TH.normalize({includeParts: false, includePDN: true, pitch: 1}), {project: projVar});
  const thVarCoupled = TH.analyzeCoupled(docVarWithPdn, defsVar, TH.normalize({includeParts: false, includePDN: true, pitch: 1}), {project: projVar, maxIter: 4});
  const thVarAsync = await TH.runCoupled(docVarWithPdn, defsVar, TH.normalize({includeParts: false, includePDN: true, pitch: 1}), {project: projVar, maxIter: 4}).promise;
  near(thVar.report.summary.pdnSeriesPower, pdnRef.report.power.series, 1e-4, "analyze({project}) applies active variant DCR override");
  assert.ok(thVar.report.summary.pdnSeriesPower > thBase.report.summary.pdnSeriesPower * 20, "variant DCR override 1.0 vs 0.01 Ohm yields ~4W vs ~0.04W");
  near(thVarCoupled.report.summary.pdnSeriesPower, pdnRef.report.power.series, 1e-4, "analyzeCoupled({project}) applies active variant override");
  near(thVarAsync.report.summary.pdnSeriesPower, pdnRef.report.power.series, 1e-4, "runCoupled({project}) applies active variant override");

  // opts.pdnSetup forwarded in uncoupled analyze() even when doc.pdn is absent.
  const thPdnSetup = TH.analyze(docVar, defsVar, TH.normalize({includeParts: false, includePDN: true, pitch: 1}), {project: projVar, pdnSetup: pdnSetupVar});
  near(thPdnSetup.report.summary.pdnSeriesPower, pdnRef.report.power.series, 1e-4, "analyze() forwards opts.pdnSetup to pdnResults()");

  // Regression: active variant deleting board DCR via {params: {DCR: null}} falls back to value '0.08' (0.32 W), not 1.0 Ohm (4.0 W),
  // across analyze(), analyzeCoupled(), runCoupled(), and pdnResults({project, resolved}).
  const docDel = board(docVar.items.map(i => i.id === "fb1" ? {...i, value: "0.08", parameters: {DCR: "1.0"}} : i), {pdn: pdnSetupVar});
  const projDel = {
    name: "PdnVarDel", library: [...defsVar.values()], documents: [docDel], activeVariant: "del",
    variants: [{id: "del", name: "ClearDCR", parts: {L_FB1: {params: {DCR: null}}}}]
  };
  const pdnDelRef = P.analyze(docDel, defsVar, pdnSetupVar.nets[0], pdnSetupVar, {project: projDel});
  near(pdnDelRef.report.power.series, 0.32, 1e-4, "PDN clears DCR to value '0.08' (0.32 W)");
  const setupDel = TH.normalize({includeParts: false, includePDN: true, pitch: 1});
  const thDel = TH.analyze(docDel, defsVar, setupDel, {project: projDel});
  const thDelCoupled = TH.analyzeCoupled(docDel, defsVar, setupDel, {project: projDel, maxIter: 4});
  const thDelAsync = await TH.runCoupled(docDel, defsVar, setupDel, {project: projDel, maxIter: 4}).promise;
  near(thDel.report.summary.pdnSeriesPower, pdnDelRef.report.power.series, 1e-4, "analyze({project}) honors {params: {DCR: null}} deletion");
  near(thDelCoupled.report.summary.pdnSeriesPower, pdnDelRef.report.power.series, 1e-4, "analyzeCoupled({project}) honors {params: {DCR: null}} deletion");
  near(thDelAsync.report.summary.pdnSeriesPower, pdnDelRef.report.power.series, 1e-4, "runCoupled({project}) honors {params: {DCR: null}} deletion");
  const thDelRes = TH.pdnResults(docDel, defsVar, {project: projDel, resolved: WaffleVariants.resolve(projDel)});
  near(thDelRes.reports[0].power.series, pdnDelRef.report.power.series, 1e-4, "pdnResults({project, resolved}) does not drop variant entry");

  // Regression: prepare() fixedLinks energy balance with both horizontal and vertical fixed-sink neighbors (zero & non-zero rise).
  const docFix = board([part("u1", "U1", "pad", 40, 20, {}, {parameters: {"Power Dissipation": "2.0 W"}})]);
  const defsFix = new Map([["pad", def("pad", [rect(1, 0, 0, 4, 4)], {ThetaJB: "15"})]]);
  const rFix0 = TH.analyze(docFix, defsFix, TH.normalize({
    ambient: 25, includePDN: false, pitch: 1,
    sinks: [{side: "top", box: [0, 0, 20, 40], mode: "fixed", rise: 0}, {side: "bottom", box: [25, 0, 60, 40], mode: "fixed", rise: 0}]
  }));
  assert.ok(Math.abs(rFix0.result.balance) < 1e-4, `energy balance closes with 0-rise fixedLinks (${rFix0.result.balance})`);
  const jFix = TH.job(docFix, defsFix, TH.normalize({
    ambient: 25, includePDN: false, pitch: 1,
    sinks: [{side: "top", box: [0, 0, 20, 40], mode: "fixed", rise: 5}, {side: "bottom", box: [25, 0, 60, 40], mode: "fixed", rise: -3}]
  }));
  jFix.hTop = 0; jFix.hBottom = 0;
  const rFixNz = TH.solve(jFix);
  assert.ok(Math.abs(rFixNz.balance) < 1e-5, `energy balance closes with non-zero lateral and vertical fixedLinks (${rFixNz.balance})`);

  // 11e. Multi-rail runCoupled uses worker-backed prepareSystem + P.run + finalizeSystem (no sync analyzeSystem) and cancels mid-solve.
  const defsMR = new Map([
    ["pad2", def("pad2", [rect(1, 0, -2, 1.5, 1.5), rect(2, 0, 2, 1.5, 1.5)])],
    ["two", def("two", [rect(1, -1.5, 0, 1, 1), rect(2, 1.5, 0, 1, 1)])],
    ["reg3", def("reg3", [rect(1, -1.5, 0, 1, 1), rect(2, 1.5, 0, 1, 1), rect(3, 0, 2, 1, 1)])]
  ]);
  const docMR = board([
    part("j1", "J1", "pad2", 8, 20, {1: "12V", 2: "GND"}),
    part("vr1", "VR1", "reg3", 22, 20, {1: "12V", 2: "5V", 3: "GND"}),
    {id: "t12", kind: "track", net: "12V", layer: "Top", width: 0.4, points: [[8, 18], [20.5, 20]]},
    {id: "poly5", kind: "polygon", net: "5V", layer: "Top", points: [[23, 18], [36.5, 18], [36.5, 22], [23, 22]]},
    part("fb1", "FB1", "two", 37.5, 20, {1: "5V", 2: "5V_FILT"}, {value: "0.2", parameters: {DCR: "0.25"}}),
    {id: "t5f", kind: "track", net: "5V_FILT", layer: "Top", width: 0.4, points: [[39, 20], [52, 18]]},
    part("u1", "U1", "pad2", 52, 20, {1: "5V_FILT", 2: "GND"}),
    {id: "tgnd", kind: "track", net: "GND", layer: "Top", width: 0.8, points: [[8, 22], [22, 22], [52, 22]]}
  ], {
    pdn: {
      temperature: 25,
      nets: [
        {id: "n12", net: "12V", voltage: 12, source: {ref: "J1"}, loads: [], returnNet: "GND"},
        {id: "n5", net: "5V", voltage: 5, source: {ref: "VR1"}, loads: [{ref: "U1", current: 2.0}], returnNet: "GND",
          upstream: {net: "12V", ref: "VR1", topology: "buck", efficiency: 0.9}}
      ]
    }
  });
  const mrSetup = TH.normalize({ambient: 25, includeParts: false, includePDN: true, coupled: true, pitch: 1});
  const mrSync = TH.analyzeCoupled(docMR, defsMR, mrSetup, {maxIter: 8, tolC: 0.25});

  const realPDN = globalThis.WafflePDN;
  let syncSysCalls = 0, prepSysCalls = 0, pdnRunCalls = 0, finSysCalls = 0;
  globalThis.WafflePDN = Object.freeze({
    ...realPDN,
    analyzeSystem(...a) { syncSysCalls++; return realPDN.analyzeSystem(...a); },
    prepareSystem(...a) { prepSysCalls++; return realPDN.prepareSystem(...a); },
    run(...a) { pdnRunCalls++; return realPDN.run(...a); },
    finalizeSystem(...a) { finSysCalls++; return realPDN.finalizeSystem(...a); }
  });
  try {
    const mrPhases = [];
    const mrAsync = await TH.runCoupled(docMR, defsMR, mrSetup, {
      maxIter: 8, tolC: 0.25, onProgress: v => mrPhases.push(v)
    }).promise;
    assert.equal(syncSysCalls, 0, "multi-rail runCoupled must not call synchronous P.analyzeSystem");
    assert.ok(prepSysCalls >= 2 && finSysCalls >= 2, "multi-rail runCoupled uses prepareSystem + finalizeSystem");
    assert.ok(pdnRunCalls >= 6, "multi-rail runCoupled dispatches each supply and return job via P.run");
    assert.equal(mrAsync.coupled.converged, true, "multi-rail runCoupled converges");
    near(mrAsync.report.summary.maxTemperature, mrSync.report.summary.maxTemperature, 1e-4, "multi-rail runCoupled matches analyzeCoupled");
    assert.ok(mrPhases.some(v => v.phase === "pdn" && v.net === "5V") && mrPhases.some(v => v.phase === "pdn" && v.net === "GND"),
      "multi-rail runCoupled reports per-rail supply and shared-return progress");

    // Mid-solve cancellation during multi-rail PDN (cancel when 2nd supply rail starts).
    const finBefore = finSysCalls, runsBefore = pdnRunCalls;
    let mrCancel;
    let cancelFired = false;
    mrCancel = TH.runCoupled(docMR, defsMR, mrSetup, {
      maxIter: 8,
      onProgress: v => {
        if (!cancelFired && v.phase === "pdn" && v.net === "5V") {
          cancelFired = true;
          mrCancel.cancel();
        }
      }
    });
    await assert.rejects(mrCancel.promise, /Cancelled\./);
    assert.equal(cancelFired, true, "mid-solve cancel triggered on second rail");
    assert.equal(finSysCalls, finBefore, "cancelled multi-rail iteration does not call finalizeSystem");
    assert.equal(pdnRunCalls, runsBefore + 1, "cancelled multi-rail iteration stops before spawning second rail P.run");
  } finally { globalThis.WafflePDN = realPDN; }

  // Regression: switchable footprintName deposits part heat onto the selected footprint's pads in thermal.job(),
  // while assembly variant alternates keep the board's own etched copper pads (variants never change copper).
  {
    const fpA = {name: "FP_A", pads: [rect(1, 0, 0, 2, 2)], shapes: []};
    const fpB = {name: "FP_B", pads: [rect(1, 12, 0, 3, 3)], shapes: []};
    const multiDef = {id: "multi-pkg", name: "multi-pkg", footprint: fpA, footprints: [fpA, fpB]};
    const altDef = def("alt-pkg", [rect(1, 20, 0, 3, 3)], {ThetaJB: "8"});
    const varDefs = new Map([["multi-pkg", multiDef], ["alt-pkg", altDef]]);
    const varDoc = board([part("u1", "U1", "multi-pkg", 10, 20, {1: "5V"}, {footprintName: "FP_B", parameters: {Power: "0.5"}})]);
    const varProj = {
      name: "ThermalSwitchFP",
      library: [multiDef, altDef],
      documents: [varDoc],
      activeVariant: "v-alt",
      variants: [{id: "v-alt", name: "AltPkg", parts: {u1: {alternate: {def: "alt-pkg"}}}}]
    };
    const jVar = TH.job(varDoc, varDefs, TH.normalize({ambient: 25, includeParts: true, includePDN: false, pitch: 1}), {project: varProj});
    const qAt = (x, y) => {
      const ix = Math.floor((x - jVar.x0) / jVar.h), iy = Math.floor((y - jVar.y0) / jVar.h);
      return jVar.q[0][iy * jVar.nx + ix];
    };
    assert.ok(qAt(22, 20) > 0, "switchable footprintName FP_B pad at (22, 20) must receive part heat deposition");
    assert.equal(qAt(10, 20), 0, "default footprint FP_A pad at (10, 20) must not receive heat deposition");
    assert.equal(qAt(30, 20), 0, "variant alternate def pad at (30, 20) must not alter etched board copper");
  }

  // Regression: thermal-view onClose() bumps stamp to discard in-flight solveMap() completion after close.
  {
    const fs = require("node:fs");
    const tvSrc = fs.readFileSync(require("../support/app-source-paths.cjs").appFile("thermal-view.js"), "utf8");
    const onCloseMatch = /onClose\s*\(\)\s*\{([\s\S]*?)\}/.exec(tvSrc);
    assert.ok(onCloseMatch && /\bstamp\+\+/.test(onCloseMatch[1]), "thermal-view onClose() must increment stamp before cancelling job");
  }

  console.log("electro-thermal tests passed");
}

globalThis.__testDone = runAsyncTests();
globalThis.__testDone.catch(error => { console.error(error); if (globalThis.process) process.exitCode = 1; });
