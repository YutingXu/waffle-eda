"use strict";
const assert = require("node:assert/strict");
const path = require("path");
const SI_DIR = path.resolve(__dirname, "../../extensions/si");
const IB = require(path.join(SI_DIR, "ibis.js"));
const CH = require(path.join(SI_DIR, "channel.js"));
const SV = require(path.join(SI_DIR, "solver.js"));
const EN = require(path.join(SI_DIR, "engine.js"));

const rel = (a, b) => Math.abs(a - b) / Math.max(Math.abs(b), 1e-12);

// ---- 1. Differential IBIS parsing ([Diff Pin], [Receiver Thresholds], ODT, [R Series]) ----------
{
  const ibisText = `
[IBIS Ver] 5.1
[File Name] diff_test.ibs
[File Rev] 1.0
[Component] PHY_DIFF
[Manufacturer] TestCorp
[Package]
R_pkg 0.1 0.08 0.12
L_pkg 1.0nH 0.8nH 1.2nH
C_pkg 0.5pF 0.4pF 0.6pF
[Pin] signal_name model_name R_pin L_pin C_pin
1 TXP LVDS_OUT 0.05 0.5nH 0.2pF
2 TXN LVDS_OUT 0.05 0.5nH 0.2pF
3 RXP LVDS_IN  0.05 0.5nH 0.2pF
4 RXN LVDS_IN  0.05 0.5nH 0.2pF
5 SERP SER_R   0.0  0.0   0.0
6 SERN SER_R   0.0  0.0   0.0
[Diff Pin] inv_pin vdiff tdelay_typ tdelay_min tdelay_max
1 2 0.15V 15pS 10pS 25pS
3 4 0.10V NA NA NA
[Series Pin Mapping] pin_2 model_name
5 6 SER_R
[Model] SER_R
Model_type Series
C_comp 0.1pF 0.1pF 0.1pF
[R Series] 22 20 24
[Model] LVDS_OUT
Model_type Output_diff
C_comp 1.0pF 0.8pF 1.2pF
[Voltage Range] 1.8V 1.7V 1.9V
[Pullup Reference] 1.4V 1.35V 1.45V
[Pulldown Reference] 1.0V 0.95V 1.05V
[Pullup]
-1.8 0.036 0.030 0.042
0.0  0.0   0.0   0.0
1.8 -0.036 -0.030 -0.042
[Pulldown]
-1.8 -0.036 -0.030 -0.042
0.0  0.0    0.0    0.0
1.8  0.036  0.030  0.042
[Ramp]
dV/dt_r 0.24/0.12n 0.22/0.16n 0.26/0.09n
dV/dt_f 0.24/0.12n 0.22/0.16n 0.26/0.09n
[Model] LVDS_IN
Model_type Input_diff
C_comp 0.8pF 0.6pF 1.0pF
[Voltage Range] 1.8V 1.7V 1.9V
[Receiver Thresholds]
Vth = 1.2V
Vinh_ac = 0.12V
Vinl_ac = -0.12V
Vinh_dc = 0.08V
Vinl_dc = -0.08V
[Rgnd]
100 90 110
[Rpower]
200 180 220
[Rac]
50 45 55
[Cac]
10pF 8pF 12pF
[GND Clamp]
-1.8 -0.1 -0.1 -0.1
0.0  0.0  0.0  0.0
1.8  0.0  0.0  0.0
[POWER Clamp]
-1.8 0.1  0.1  0.1
0.0  0.0  0.0  0.0
1.8  0.0  0.0  0.0
[End]
`;
  const parsed = IB.parse(ibisText, {name: "diff_test.ibs"});
  assert.equal(parsed.components.length, 1);
  assert.equal(parsed.components[0].diffPairs.length, 2, "[Diff Pin] parsed both pairs");
  assert.equal(parsed.components[0].seriesPins.length, 1, "[Series Pin Mapping] parsed");
  assert.ok(!parsed.skipped.some(s => s.keyword === "diff pin"), "diff pin no longer skipped");
  assert.ok(!parsed.skipped.some(s => s.keyword === "series pin mapping"), "series pin mapping not skipped");
  const serM = parsed.models.get("ser_r");
  assert.equal(serM.type, "series");
  assert.equal(serM.series.r.typ, 22, "[R Series] parsed");
  assert.equal(serM.series.r.min, 20);
  const dp = IB.diffPin(parsed, "PHY_DIFF", "1", "typ");
  assert.equal(dp.invPin, "2");
  assert.ok(Math.abs(dp.vdiff - 0.15) < 1e-9);
  assert.ok(Math.abs(dp.tdelay - 15e-12) < 1e-15);
  assert.equal(IB.diffPin(parsed, "PHY_DIFF", "2", "max").inverting, true);
  const rxBuf = IB.buffer(parsed.models.get("lvds_in"), "typ");
  assert.equal(rxBuf.diff, true);
  assert.ok(Math.abs(rxBuf.thresholds.vth - 1.2) < 1e-9);
  assert.ok(Math.abs(rxBuf.thresholds.vinhAc - 1.32) < 1e-9);
  assert.ok(Math.abs(rxBuf.odt.rgnd - 100) < 1e-9, "ODT Rgnd parsed");
  assert.ok(Math.abs(rxBuf.odt.rpower - 200) < 1e-9, "ODT Rpower parsed");
  assert.ok(Math.abs(rxBuf.odt.rac - 50) < 1e-9, "ODT Rac parsed");
  assert.ok(Math.abs(rxBuf.odt.cac - 10e-12) < 1e-20, "ODT Cac parsed");
  assert.equal(parsed.components[0].diffPins, undefined, "unused comp.diffPins flag removed");
  assert.equal(IB.diffPin(parsed, "PHY_DIFF", "3", "min").tdelay, 0, "[Diff Pin] NA tdelay falls back to 0");
  const dpPartial = IB.parse(`[IBIS Ver] 5.1\n[Component] DP_PARTIAL\n[Pin]\n1 A M\n2 B M\n3 C M\n4 D M\n` +
    `[Diff Pin] inv_pin vdiff tdelay_typ tdelay_min tdelay_max\n1 2 NA\n3 4 -0.2V 20pS NA\n[Model] M\nModel_type Input\n[End]`);
  const d1 = IB.diffPin(dpPartial, "DP_PARTIAL", "1", "max");
  assert.equal(d1.vdiff, null);
  assert.equal(d1.tdelay, 0, "[Diff Pin] omitted tdelay falls back to 0");
  const d4 = IB.diffPin(dpPartial, "DP_PARTIAL", "4", "min");
  assert.ok(Math.abs(d4.vdiff - 0.2) < 1e-9);
  assert.ok(Math.abs(d4.tdelay + 20e-12) < 1e-15, "[Diff Pin] NA min inherits typ negated on inverting pin");
  globalThis.__diffTestIbis = parsed;
  globalThis.__diffTestIbisText = ibisText;
}

// Shared stackup & solved cross-section helpers
const STACKUP = {
  thickness: 1.6, er: 4.2,
  layers: [
    {key: "Top", z: 0, geometry: {structure: "microstrip", h: 0.2, t: 0.035, er: 4.2, tanD: 0.02}},
    {key: "Bottom", z: 1.6, geometry: {structure: "microstrip", h: 0.2, t: 0.035, er: 4.2, tanD: 0.02}}
  ]
};
function mkSolved(z0 = 50, delayPs = 6.0, alphaC = 0.002, alphaD = 0.001, extra = {}) {
  return {ok: true, z0, z: z0, delay: delayPs, eeff: 3.24, alpha_c: alphaC, alpha_d: alphaD, ...extra};
}

// ---- 2. Differential pair co-simulation + skew + eye --------------------------------------------
{
  const mkLeg = (net, y, len, pin) => ({
    net, stackup: STACKUP, clearance: 0.25,
    tracks: [{id: "t-" + net, layer: "Top", width: 0.15, points: [[0, y], [len, y]]}],
    vias: [], neighbours: [],
    pads: [
      {part: "U1", ref: "U1", pin: String(pin), name: net, x: 0, y, w: 0.5, h: 0.5, layer: "Top"},
      {part: "U2", ref: "U2", pin: String(pin), name: net, x: len, y, w: 0.5, h: 0.5, layer: "Top"}
    ],
    parts: [
      {id: "U1", ref: "U1", value: "", def: "", pins: [{pin: String(pin), name: net, net, x: 0, y, layer: "Top", w: 0.5, h: 0.5}]},
      {id: "U2", ref: "U2", value: "", def: "", pins: [{pin: String(pin), name: net, net, x: len, y, layer: "Top", w: 0.5, h: 0.5}]}
    ]
  });
  const recP = mkLeg("USB_DP", 0, 60, 1);
  const recN = mkLeg("USB_DN", 0.35, 65, 2); // gap = 0.35 - 0.15 = 0.20 mm, 5 mm skew
  const pd = EN.planDiff({pos: recP, neg: recN, name: "USB"});
  assert.ok(pd.diff.coupledLength > 55, "coupled run detected: " + pd.diff.coupledLength);
  assert.ok(Math.abs(pd.diff.meanGap - 0.2) < 0.01, "mean gap ~0.2 mm");
  const jobs = EN.solveListDiff(pd, {corners: ["typ"]});
  const solved = new Map();
  for (const j of jobs) {
    if (j.coupled) solved.set(j.key, mkSolved(50, 6.0, 0.002, 0.001, {zeven: 60, zodd: 45, zdiff: 90, eeffEven: 3.4, eeffOdd: 3.1}));
    else solved.set(j.key, mkSolved(52, 6.0, 0.002, 0.001));
  }
  const dr = EN.simulateDiff(pd, solved, {corners: ["typ"], stimulus: {type: "prbs7", bitRate: 500e6, bitCount: 31}, eye: true});
  assert.equal(dr.kind, "diff");
  assert.equal(dr.zdiff, 90);
  assert.ok(dr.metrics[0].skewPs != null && Math.abs(dr.metrics[0].skewPs) > 15, `5 mm physical skew should yield ~30 ps skew, got ${dr.metrics[0].skewPs}`);
  assert.ok(dr.eyes.length === 1 && dr.eyes[0].ok, "differential eye diagram computed");
  assert.ok(dr.eyes[0].eyeHeight > 0.2, "differential eye is open: " + dr.eyes[0].eyeHeight);
  assert.ok(dr.eyes[0].eyeWidthUI > 0.5, "differential eye width > 50% UI: " + dr.eyes[0].eyeWidthUI);

  // Mixed-mode S-parameters & Touchstone .s4p export
  const sp4 = EN.sparameters(pd, solved, {fMin: 100e6, fMax: 5e9, points: 51});
  assert.equal(sp4.ports, 4);
  assert.ok(sp4.sdd21Db[0] > -2, "low-freq SDD21 near 0 dB");
  assert.ok(sp4.scd21Db[sp4.scd21Db.length - 1] > sp4.scd21Db[0], "5 mm skew produces rising mode conversion SCD21 at high freq");
  const s4p = EN.exportTouchstone(sp4, "USB_PAIR");
  assert.ok(s4p.includes("# GHZ S RI R 50"), "valid Touchstone 4-port header");
  assert.ok(s4p.trim().split("\n").length > 200, "4 rows per frequency point in .s4p");

  // 2b. planDiff driver selection: output_diff non-first component + signal-name pin match + inferred driverN
  {
    const mkSigLeg = (net, y, pPin, nPin) => ({
      net, stackup: STACKUP, clearance: 0.25,
      tracks: [{id: "t-" + net, layer: "Top", width: 0.15, points: [[0, y], [40, y]]}],
      vias: [], neighbours: [],
      pads: [
        {part: "U1", ref: "U1", pin: pPin, name: net === "DP" ? "RXP" : "RXN", x: 0, y, w: 0.5, h: 0.5, layer: "Top"},
        {part: "U2", ref: "U2", pin: nPin, name: net === "DP" ? "TXP" : "TXN", x: 40, y, w: 0.5, h: 0.5, layer: "Top"}
      ],
      parts: [
        {id: "U1", ref: "U1", value: "", def: "", pins: [{pin: pPin, name: net === "DP" ? "RXP" : "RXN", net, x: 0, y, layer: "Top", w: 0.5, h: 0.5}]},
        {id: "U2", ref: "U2", value: "", def: "", pins: [{pin: nPin, name: net === "DP" ? "TXP" : "TXN", net, x: 40, y, layer: "Top", w: 0.5, h: 0.5}]}
      ]
    });
    const assign = {U1: {model: "k", component: "PHY_DIFF"}, U2: {model: "k", component: "PHY_DIFF"}};
    const pdSig = EN.planDiff({pos: mkSigLeg("DP", 0, "A3", "A1"), neg: mkSigLeg("DN", 0.35, "A4", "A2"), library: () => globalThis.__diffTestIbis, assign});
    assert.equal(pdSig.pos.driver.ref, "U2", "Output_diff U2 prioritized over Input_diff U1");
    assert.equal(pdSig.neg.driver.ref, "U2", "driverN inferred on same component U2");
    assert.equal(pdSig.neg.driver.pin, "A2", "driverN inferred via [Diff Pin] signal name");
    assert.ok(pdSig.drvDiff && pdSig.drvDiff.invPin === "2", "[Diff Pin] found via pinModel.pin.pin");
    // Explicit driverP on U1 without driverN infers driverN on U1 (not U2):
    const pdExplicit = EN.planDiff({pos: mkLeg("EP", 0, 40, 1), neg: mkLeg("EN", 0.35, 40, 2), driverP: "U2.1"});
    assert.equal(pdExplicit.pos.driver.ref, "U2");
    assert.equal(pdExplicit.neg.driver.ref, "U2", "explicit driverP infers mate driverN on U2");
  }

  // 2c. diffPairsRouting impedance profile preserved through diffGraph, solveListDiff, simulateDiff & sparameters
  {
    const profStackup = {
      thickness: 1.6, er: 3.8,
      layers: [{key: "Top", z: 0, geometry: {structure: "microstrip", h: 0.2, t: 0.035, er: 4.2, tanD: 0.02}}],
      profiles: {dp90: {Top: {structure: "stripline", h1: 0.15, h2: 0.15, t: 0.035, er: 3.8, tanD: 0.015, etch: 1, g: 0.2}}}
    };
    const mkProfLeg = (net, y, pin) => ({
      ...mkLeg(net, y, 40, pin), stackup: profStackup,
      tracks: [{id: "tp-" + net, layer: "Top", width: 0.15, profile: "dp90", points: [[0, y], [40, y]]}]
    });
    const pdProf = EN.planDiff({pos: mkProfLeg("PP", 0, 1), neg: mkProfLeg("PN", 0.35, 2)});
    assert.equal(pdProf.diff.profile, "dp90", "diffGraph preserves track profile");
    const jobsP = EN.solveListDiff(pdProf, {corners: ["typ"]});
    const cJob = jobsP.find(j => j.coupled);
    assert.ok(cJob && cJob.key.includes("|p:dp90") && cJob.geometry.structure === "coupled-stripline" && cJob.geometry.etch === 1, "solveListDiff uses profile geometry");
    const solvedP = new Map(jobsP.map(j => [j.key, j.coupled ? mkSolved(50, 6.2, 0.002, 0.001, {zeven: 58, zodd: 44, eeffEven: 3.8, eeffOdd: 3.6}) : mkSolved(51, 6.2, 0.002, 0.001)]));
    const drP = EN.simulateDiff(pdProf, solvedP, {corners: ["typ"], loss: false});
    assert.equal(drP.zdiff, 88, "simulateDiff uses profile cross-section");
    const spProf = EN.sparameters(pdProf, solvedP, {fMin: 100e6, fMax: 2e9, points: 21});
    assert.ok(spProf.sdd11Db[10] < -10, "sparameters resolves profile key");
  }

  // 2d. simulateDiff: fine dt on fast edges, overshoot via settled DC, loss, ODT, ideal, vias/series, and >100k samples
  {
    const pdFast = EN.planDiff({pos: mkLeg("FP", 0, 50, 1), neg: mkLeg("FN", 0.35, 50, 2), ideal: {rs: 10, v0: 0, v1: 1, rise: 30e-12}, rDiff: 1000});
    const jobsF = EN.solveListDiff(pdFast, {corners: ["typ"]});
    const solvedF = new Map(jobsF.map(j => [j.key, j.coupled ? mkSolved(45, 6.0, 0.05, 0.02, {zeven: 60, zodd: 45, eeffEven: 3.4, eeffOdd: 3.1}) : mkSolved(50, 6.0, 0.05, 0.02)]));
    const drFast = EN.simulateDiff(pdFast, solvedF, {corners: ["typ"], loss: false});
    assert.ok(drFast.dt <= 2e-12, `fast 30ps edge on 50mm line keeps fine dt (${drFast.dt}), not 10ps`);
    assert.ok(drFast.metrics[0].overshoot > 0.1 && drFast.metrics[0].overshootPct > 5, `under-terminated diff pair reports positive overshoot (${drFast.metrics[0].overshootPct.toFixed(1)}%)`);
    const drLoss = EN.simulateDiff(pdFast, solvedF, {corners: ["typ"], loss: true, rDiff: 90});
    const drNoLoss = EN.simulateDiff(pdFast, solvedF, {corners: ["typ"], loss: false, rDiff: 90});
    assert.ok(drLoss.metrics[0].vhigh < drNoLoss.metrics[0].vhigh, "simulateDiff loss=true attenuates vs loss=false");

    // IBIS ODT Rgnd + package R/L/C + clock/pulse tstop
    const mkOdtLeg = (net, y, pPin, nPin) => ({
      net, stackup: STACKUP, clearance: 0.25,
      tracks: [{id: "to-" + net, layer: "Top", width: 0.15, points: [[0, y], [30, y]]}],
      vias: [], neighbours: [],
      pads: [{part: "U1", ref: "U1", pin: pPin, x: 0, y, w: 0.5, h: 0.5, layer: "Top"}, {part: "U2", ref: "U2", pin: nPin, x: 30, y, w: 0.5, h: 0.5, layer: "Top"}],
      parts: [{id: "U1", ref: "U1", value: "", def: "", pins: [{pin: pPin, net, x: 0, y, layer: "Top"}]}, {id: "U2", ref: "U2", value: "", def: "", pins: [{pin: nPin, net, x: 30, y, layer: "Top"}]}]
    });
    const assignOdt = {U1: {model: "k", component: "PHY_DIFF"}, U2: {model: "k", component: "PHY_DIFF"}};
    const pdOdt = EN.planDiff({pos: mkOdtLeg("OP", 0, "1", "3"), neg: mkOdtLeg("ON", 0.35, "2", "4"), library: () => globalThis.__diffTestIbis, assign: assignOdt, rDiff: 0});
    const solvedOdt = new Map(EN.solveListDiff(pdOdt, {corners: ["typ"]}).map(j => [j.key, mkSolved(50, 6.0, 0, 0, {zeven: 60, zodd: 45, eeffEven: 3.4, eeffOdd: 3.1})]));
    const drOdt = EN.simulateDiff(pdOdt, solvedOdt, {corners: ["typ"], stimulus: {type: "clock", freq: 1e9}});
    assert.ok(drOdt.tstop < 5e-9, `clock tstop adjusts to 3 periods (${drOdt.tstop})`);
    assert.ok(Math.abs(drOdt.metrics[0].vhigh) < 0.38, "receiver ODT loads differential swing");

    // Vias/stubs, series passive (10 Ω), secondary receiver, and package R/L/C in simulateDiff
    const viaStack = {thickness: 3.2, er: 4.2, layers: [
      {key: "Top", z: 0, geometry: {structure: "microstrip", h: 0.2, t: 0.035, er: 4.2, tanD: 0.02}},
      {key: "Inner 1", z: 0.6, geometry: {structure: "stripline", h1: 0.2, h2: 0.2, t: 0.035, er: 4.2, tanD: 0.02}},
      {key: "Bottom", z: 3.2, geometry: {structure: "microstrip", h: 0.2, t: 0.035, er: 4.2, tanD: 0.02}}
    ]};
    const mkComplexLeg = (net, y, pPin, nPin) => ({
      net, stackup: viaStack, clearance: 0.25,
      tracks: [
        {id: "c1-" + net, layer: "Top", width: 0.15, points: [[0, y], [10, y]]},
        {id: "c2-" + net, layer: "Inner 1", width: 0.15, points: [[10, y], [25, y]]},
        {id: "c3-" + net, layer: "Inner 1", width: 0.15, points: [[27, y], [40, y]]}
      ],
      vias: [{id: "vc-" + net, x: 10, y, drill: 0.3, diameter: 0.6, from: "Top", to: "Bottom"}],
      neighbours: [],
      pads: [
        {part: "U1", ref: "U1", pin: pPin, x: 0, y, w: 0.5, h: 0.5, layer: "Top"},
        {part: "R1", ref: "R1", pin: "1", x: 25, y, w: 0.5, h: 0.5, layer: "Inner 1"},
        {part: "R1", ref: "R1", pin: "2", x: 27, y, w: 0.5, h: 0.5, layer: "Inner 1"},
        {part: "U2", ref: "U2", pin: nPin, x: 40, y, w: 0.5, h: 0.5, layer: "Inner 1"},
        {part: "U3", ref: "U3", pin: nPin, x: 40, y, w: 0.5, h: 0.5, layer: "Inner 1"}
      ],
      parts: [
        {id: "U1", ref: "U1", value: "", def: "", pins: [{pin: pPin, net, x: 0, y, layer: "Top"}]},
        {id: "R1", ref: "R1", value: "25", def: "", pins: [{pin: "1", net, x: 25, y, layer: "Inner 1"}, {pin: "2", net, x: 27, y, layer: "Inner 1"}]},
        {id: "U2", ref: "U2", value: "", def: "", pins: [{pin: nPin, net, x: 40, y, layer: "Inner 1"}]},
        {id: "U3", ref: "U3", value: "", def: "", pins: [{pin: nPin, net, x: 40, y, layer: "Inner 1"}]}
      ]
    });
    const pdCplx = EN.planDiff({pos: mkComplexLeg("CP", 0, "1", "3"), neg: mkComplexLeg("CN", 0.35, "2", "4"), library: () => globalThis.__diffTestIbis, assign: assignOdt, rDiff: 100});
    assert.equal(pdCplx.pos.receivers.length, 2, "multi-drop secondary receiver planned");
    assert.equal(pdCplx.pos.series.length, 1, "series resistor planned on diff leg");
    const solvedCplx = new Map(EN.solveListDiff(pdCplx, {corners: ["typ"]}).map(j => [j.key, mkSolved(50, 6.0, 0.002, 0.001, {zeven: 60, zodd: 45, eeffEven: 3.4, eeffOdd: 3.1})]));
    const drCplx = EN.simulateDiff(pdCplx, solvedCplx, {corners: ["typ"], stimulus: {type: "rise"}});
    assert.ok(drCplx.metrics[0].vhigh > 0.05 && drCplx.metrics[0].vhigh < drOdt.metrics[0].vhigh, "series R + via/stub + 2nd receiver simulate and attenuate swing");

    // Long PRBS waveform (> 130k samples) must not throw RangeError
    const drLong = EN.simulateDiff(pd, solved, {corners: ["typ"], dt: 2e-12, tstop: 265e-9, stimulus: {type: "prbs7", bitRate: 500e6, bitCount: 127}});
    assert.ok(drLong.t.length > 130000, "long PRBS (>130k samples) completes without stack overflow");

    // simulateDiffRun yields progress chunks and hoists IB.buffer once per corner/endpoint
    const origBuf = IB.buffer;
    let bufCalls = 0;
    IB.buffer = (...a) => { bufCalls++; return origBuf(...a); };
    try {
      const gen = EN.simulateDiffRun(pdCplx, solvedCplx, {corners: ["typ", "max"], stimulus: {type: "prbs7", bitRate: 500e6, bitCount: 31}});
      const yields = [];
      let drYielded;
      for (;;) {
        const x = gen.next();
        if (x.done) { drYielded = x.value; break; }
        yields.push(x.value);
      }
      assert.ok(yields.length >= 2, `simulateDiffRun yields progress chunks (got ${yields.length})`);
      assert.ok(yields.every(y => y.stage.startsWith("simulate diff ") && y.progress > 0 && y.progress <= 1));
      assert.equal(drYielded.corners.length, 2);
      const expectedCalls = 2 * (pdCplx.pos.endpoints.length + pdCplx.neg.endpoints.length);
      assert.equal(bufCalls, expectedCalls, `IB.buffer hoisted once per endpoint/corner (${bufCalls} vs ${expectedCalls})`);
    } finally {
      IB.buffer = origBuf;
    }

    // diffGraph does not mix coupled segment layer/width with an earlier uncoupled segment's profile
    const recMixedP = {
      net: "MP", stackup: STACKUP, clearance: 0.25,
      tracks: [
        {id: "mp1", layer: "Top", width: 0.2, profile: "profA", points: [[0, 0], [10, 0]]},
        {id: "mp2", layer: "Top", width: 0.15, points: [[10, 0], [50, 0]]}
      ],
      vias: [], neighbours: [], pads: [], parts: []
    };
    const recMixedN = {
      net: "MN", stackup: STACKUP, clearance: 0.25,
      tracks: [{id: "mn1", layer: "Top", width: 0.15, points: [[10, 0.35], [50, 0.35]]}],
      vias: [], neighbours: [], pads: [], parts: []
    };
    const dgMixed = CH.diffGraph(recMixedP, recMixedN);
    assert.equal(dgMixed.width, 0.15);
    assert.equal(dgMixed.profile, null, "diffGraph takes profile from coupled hit rather than unrelated uncoupled track");
  }
}

// ---- 3. S-parameters (SE 2-port, mismatch & stub resonance) + Touchstone .s2p -------------------
{
  // Matched 50 Ω lossless line: |S21| ≈ 0 dB, |S11| < -40 dB
  const pMatch = EN.planPreLayout({stackup: STACKUP, topology: "point-to-point", lengthMM: 50, width: 0.15});
  const jobs = EN.solveList(pMatch, {corners: ["typ"], loss: false});
  const solved50 = new Map(jobs.map(j => [j.key, mkSolved(50, 6.0, 0, 0)]));
  const sp50 = EN.sparameters(pMatch, solved50, {zRef: 50, fMin: 100e6, fMax: 5e9, points: 51});
  assert.ok(Math.abs(sp50.s21Db[25]) < 0.01, "matched lossless S21 = 0 dB");
  assert.ok(sp50.s11Db[25] < -60, "matched lossless S11 < -60 dB");
  const s2p = EN.exportTouchstone(sp50, "MATCHED50");
  assert.ok(s2p.includes("# GHZ S RI R 50"));

  // Mismatched 75 Ω lossless line: quarter-wave return loss peak at f_q = 1 / (4 * 50mm * 6ps/mm) = 833.3 MHz
  // Analytic |S11| at λ/4 = |(75^2 - 50^2) / (75^2 + 50^2)| = 3125/8125 = 0.3846 -> -8.30 dB!
  const solved75 = new Map(jobs.map(j => [j.key, mkSolved(75, 6.0, 0, 0)]));
  const sp75 = EN.sparameters(pMatch, solved75, {zRef: 50, fMin: 100e6, fMax: 2e9, points: 201, scale: "linear"});
  let bestIdx = 0;
  for (let i = 0; i < sp75.freqs.length; i++) if (Math.abs(sp75.freqs[i] - 833.3e6) < Math.abs(sp75.freqs[bestIdx] - 833.3e6)) bestIdx = i;
  const wantS11Db = 20 * Math.log10((75 * 75 - 50 * 50) / (75 * 75 + 50 * 50));
  assert.ok(Math.abs(sp75.s11Db[bestIdx] - wantS11Db) < 0.25, `75Ω λ/4 S11: got ${sp75.s11Db[bestIdx].toFixed(2)} dB vs analytic ${wantS11Db.toFixed(2)} dB`);

  // Series passives (R, C, L) in sparameters
  const mkSeriesPlan = (ref, val) => {
    const rec = {
      net: "S1", stackup: STACKUP, clearance: 0.25,
      tracks: [
        {id: "t1", layer: "Top", width: 0.15, points: [[0, 0], [20, 0]]},
        {id: "t2", layer: "Top", width: 0.15, points: [[22, 0], [42, 0]]}
      ],
      vias: [], neighbours: [],
      pads: [
        {part: "U1", ref: "U1", pin: "1", x: 0, y: 0, w: 0.5, h: 0.5, layer: "Top"},
        {part: ref, ref, pin: "1", x: 20, y: 0, w: 0.5, h: 0.5, layer: "Top"},
        {part: ref, ref, pin: "2", x: 22, y: 0, w: 0.5, h: 0.5, layer: "Top"},
        {part: "U2", ref: "U2", pin: "1", x: 42, y: 0, w: 0.5, h: 0.5, layer: "Top"}
      ],
      parts: [
        {id: "U1", ref: "U1", value: "", pins: [{pin: "1", net: "S1", x: 0, y: 0, layer: "Top"}]},
        {id: ref, ref, value: val, pins: [{pin: "1", net: "S1", x: 20, y: 0, layer: "Top"}, {pin: "2", net: "S1", x: 22, y: 0, layer: "Top"}]},
        {id: "U2", ref: "U2", value: "", pins: [{pin: "1", net: "S1", x: 42, y: 0, layer: "Top"}]}
      ]
    };
    const p = EN.plan({nets: [rec]});
    const j = EN.solveList(p, {corners: ["typ"], loss: false});
    return {p, s: new Map(j.map(x => [x.key, mkSolved(50, 6.0, 0, 0)]))};
  };
  const {p: pR50, s: sR50} = mkSeriesPlan("R1", "50");
  const spR50 = EN.sparameters(pR50, sR50, {zRef: 50, fMin: 100e6, fMax: 2e9, points: 11});
  const wantR50S21 = 20 * Math.log10(100 / 150), wantR50S11 = 20 * Math.log10(50 / 150);
  assert.ok(Math.abs(spR50.s21Db[5] - wantR50S21) < 0.05, `series 50Ω S21 = ${spR50.s21Db[5].toFixed(2)} vs ${wantR50S21.toFixed(2)}`);
  assert.ok(Math.abs(spR50.s11Db[5] - wantR50S11) < 0.05, `series 50Ω S11 = ${spR50.s11Db[5].toFixed(2)} vs ${wantR50S11.toFixed(2)}`);
  const {p: pC1, s: sC1} = mkSeriesPlan("C1", "1pF");
  const spC1 = EN.sparameters(pC1, sC1, {zRef: 50, fMin: 100e6, fMax: 5e9, points: 21});
  assert.ok(spC1.s21Db[0] < spC1.s21Db[20] - 5, "series capacitor acts as high-pass in sparameters");
  const {p: pL1, s: sL1} = mkSeriesPlan("L1", "10nH");
  const spL1 = EN.sparameters(pL1, sL1, {zRef: 50, fMin: 100e6, fMax: 5e9, points: 21});
  assert.ok(spL1.s21Db[0] > spL1.s21Db[20] + 5, "series inductor acts as low-pass in sparameters");

  // Via stub resonance notch in sparameters
  const stubRec = {
    net: "STUB",
    stackup: {thickness: 12, er: 4.2, layers: [
      {key: "Top", z: 0, geometry: {structure: "microstrip", h: 0.2, t: 0.035, er: 4.2, tanD: 0.02}},
      {key: "Inner 1", z: 1.0, geometry: {structure: "stripline", h1: 0.2, h2: 0.2, t: 0.035, er: 4.2, tanD: 0.02}},
      {key: "Bottom", z: 11.0, geometry: {structure: "microstrip", h: 0.2, t: 0.035, er: 4.2, tanD: 0.02}}
    ]},
    clearance: 0.25,
    tracks: [
      {id: "ts1", layer: "Top", width: 0.15, points: [[0, 0], [20, 0]]},
      {id: "ts2", layer: "Inner 1", width: 0.15, points: [[20, 0], [40, 0]]}
    ],
    vias: [{id: "vs1", x: 20, y: 0, drill: 0.3, diameter: 0.6, from: "Top", to: "Bottom"}],
    neighbours: [],
    pads: [
      {part: "U1", ref: "U1", pin: "1", x: 0, y: 0, w: 0.5, h: 0.5, layer: "Top"},
      {part: "U2", ref: "U2", pin: "1", x: 40, y: 0, w: 0.5, h: 0.5, layer: "Inner 1"}
    ],
    parts: [
      {id: "U1", ref: "U1", value: "", pins: [{pin: "1", net: "STUB", x: 0, y: 0, layer: "Top"}]},
      {id: "U2", ref: "U2", value: "", pins: [{pin: "1", net: "STUB", x: 40, y: 0, layer: "Inner 1"}]}
    ]
  };
  const pStub = EN.plan({nets: [stubRec]});
  const sStub = new Map(EN.solveList(pStub, {corners: ["typ"], loss: false}).map(x => [x.key, mkSolved(50, 6.0, 0, 0)]));
  const Lstub = CH.viaL(10, 0.3), Cstub = CH.viaC(10, 0.6, 1.1, 4.2);
  const fNotch = 1 / (4 * Math.sqrt(Lstub * Cstub));
  const spStub = EN.sparameters(pStub, sStub, {zRef: 50, fMin: fNotch * 0.5, fMax: fNotch * 1.5, points: 101, scale: "linear"});
  assert.ok(Math.min(...spStub.s21Db) < -20, `via stub λ/4 notch reaches < -20 dB (${Math.min(...spStub.s21Db).toFixed(1)} dB)`);

  // 4-port skewed ideal uncoupled pair: strict passivity & zero bogus crosstalk in .s4p
  const mkSkewLeg = (net, y, len, pin) => ({
    net, stackup: STACKUP, clearance: 0.25,
    tracks: [{id: "tk-" + net, layer: "Top", width: 0.15, points: [[0, y], [len, y]]}],
    vias: [], neighbours: [],
    pads: [{part: "U1", ref: "U1", pin: String(pin), x: 0, y, w: 0.5, h: 0.5, layer: "Top"}, {part: "U2", ref: "U2", pin: String(pin), x: len, y, w: 0.5, h: 0.5, layer: "Top"}],
    parts: [{id: "U1", ref: "U1", value: "", pins: [{pin: String(pin), net, x: 0, y, layer: "Top"}]}, {id: "U2", ref: "U2", value: "", pins: [{pin: String(pin), net, x: len, y, layer: "Top"}]}]
  });
  const checkS4pPassivity = (sp, checkZeroCrosstalk, checkDistinctS44 = false) => {
    const rows = EN.exportTouchstone(sp, "SKEW_TEST").split("\n").filter(l => l.trim() && !l.startsWith("!") && !l.startsWith("#"));
    assert.equal(rows.length, sp.freqs.length * 4);
    const mag2 = (r, im) => r * r + im * im;
    let maxS44Delta = 0;
    for (let i = 0; i < sp.freqs.length; i++) {
      const vals = rows.slice(i * 4, i * 4 + 4).join(" ").trim().split(/\s+/).map(Number).slice(1);
      const S = Array.from({length: 4}, (_, r) => Array.from({length: 4}, (_, c) => [vals[(r * 4 + c) * 2], vals[(r * 4 + c) * 2 + 1]]));
      if (checkZeroCrosstalk) {
        const S41 = mag2(...S[3][0]), S23 = mag2(...S[1][2]), S14 = mag2(...S[0][3]), S32 = mag2(...S[2][1]);
        assert.ok(S41 < 1e-12 && S23 < 1e-12 && S14 < 1e-12 && S32 < 1e-12, `skewed uncoupled .s4p must have zero crosstalk (got S41=${S41}, S23=${S23})`);
      }
      // Reciprocity: S_rc === S_cr
      for (let r = 0; r < 4; r++) for (let c = r + 1; c < 4; c++) {
        const diff = Math.hypot(S[r][c][0] - S[c][r][0], S[r][c][1] - S[c][r][1]);
        assert.ok(diff <= 1e-5, `4-port S-matrix must be reciprocal at point ${i} (${r},${c}): ${diff}`);
      }
      maxS44Delta = Math.max(maxS44Delta, Math.hypot(S[1][1][0] - S[3][3][0], S[1][1][1] - S[3][3][1]));
      // Full 4x4 passivity: all eigenvalues of Hermitian S^H S <= 1 (via 8x8 real symmetric Jacobi).
      const M = Array.from({length: 8}, () => new Float64Array(8));
      for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
        let re = 0, im = 0;
        for (let k = 0; k < 4; k++) {
          re += S[k][r][0] * S[k][c][0] + S[k][r][1] * S[k][c][1];
          im += S[k][r][0] * S[k][c][1] - S[k][r][1] * S[k][c][0];
        }
        M[r][c] = re; M[r + 4][c + 4] = re;
        M[r][c + 4] = -im; M[r + 4][c] = im;
      }
      for (let sw = 0; sw < 50; sw++) {
        for (let p = 0; p < 7; p++) for (let q = p + 1; q < 8; q++) {
          const apq = M[p][q];
          if (Math.abs(apq) < 1e-13) continue;
          const tau = (M[q][q] - M[p][p]) / (2 * apq);
          const t = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
          const c = 1 / Math.sqrt(1 + t * t), s = t * c;
          M[p][p] -= t * apq; M[q][q] += t * apq; M[p][q] = M[q][p] = 0;
          for (let r = 0; r < 8; r++) if (r !== p && r !== q) {
            const mrp = M[r][p], mrq = M[r][q];
            M[r][p] = M[p][r] = c * mrp - s * mrq;
            M[r][q] = M[q][r] = s * mrp + c * mrq;
          }
        }
      }
      let maxEig = 0;
      for (let d = 0; d < 8; d++) if (M[d][d] > maxEig) maxEig = M[d][d];
      assert.ok(maxEig <= 1 + 1e-5, `skewed .s4p full 4x4 passivity ||S||_2^2 <= 1 violated at point ${i}: ${maxEig}`);
    }
    if (checkDistinctS44) assert.ok(maxS44Delta > 1e-3, `skewed coupled pair must compute distinct S22/S44 phases (${maxS44Delta})`);
  };
  const pdSkewUnc = EN.planDiff({pos: mkSkewLeg("SKP", 0, 60, 1), neg: mkSkewLeg("SKN", 5.0, 35, 2), maxGap: 0.5});
  const solvedSkUnc = new Map(EN.solveListDiff(pdSkewUnc, {corners: ["typ"], loss: false}).map(j => [j.key, mkSolved(50, 6.0, 0, 0)]));
  checkS4pPassivity(EN.sparameters(pdSkewUnc, solvedSkUnc, {zRef: 50, fMin: 100e6, fMax: 5e9, points: 21}), true);
  // Coupled skewed pairs with distinct Ze/Zo also stay strictly passive across all 4 ports and frequencies:
  for (const [ze, zo] of [[60, 42], [70, 35]]) {
    const pdSkewCpl = EN.planDiff({pos: mkSkewLeg("SKCP", 0, 60, 1), neg: mkSkewLeg("SKCN", 0.35, 35, 2)});
    const solvedSkCpl = new Map(EN.solveListDiff(pdSkewCpl, {corners: ["typ"], loss: false}).map(j => [j.key, j.coupled ? mkSolved(50, 6.0, 0, 0, {zeven: ze, zodd: zo, eeffEven: 3.4, eeffOdd: 3.1}) : mkSolved(50, 6.0, 0, 0)]));
    checkS4pPassivity(EN.sparameters(pdSkewCpl, solvedSkCpl, {zRef: 50, fMin: 100e6, fMax: 10e9, points: 51}), false, true);
  }
}

// ---- 4. TDR impedance profile: 50 Ω launcher into 75 Ω trace reads Z_TDR ≈ 75 Ω -----------------
{
  const p75 = EN.planPreLayout({stackup: STACKUP, topology: "point-to-point", lengthMM: 100, width: 0.1});
  const jobs = EN.solveList(p75, {corners: ["typ"], loss: false});
  const solved75 = new Map(jobs.map(j => [j.key, mkSolved(75, 6.0, 0, 0)]));
  const td = EN.tdr(p75, solved75, {zRef: 50, rise: 40e-12, loss: false, termination: 75});
  // Sample mid-trace at distance ~40 mm (well past launch edge, well before far end at 100 mm).
  let midIdx = 0;
  for (let i = 0; i < td.distMM.length; i++) if (Math.abs(td.distMM[i] - 40) < Math.abs(td.distMM[midIdx] - 40)) midIdx = i;
  assert.ok(rel(td.z[midIdx], 75) < 0.03, `TDR plateau on 75 Ω line: got ${td.z[midIdx].toFixed(2)} Ω vs 75 Ω`);
  for (let i = 0; i < td.t.length; i++) if (td.t[i] < 0.1e-9 + 40e-12) assert.equal(td.z[i], 50, "TDR launch ramp stays at Zref (no Zref/3 dip)");
  // TDR strips driver package parasitics so launch C_pkg/L_pkg don't corrupt launch pad.
  const pPkg = {...p75, driver: {...p75.driver, pinModel: {pkg: {R: 2, L: 10e-9, C: 20e-12}}}};
  pPkg.endpoints = p75.endpoints.map(e => (e === p75.driver ? pPkg.driver : e));
  const tdPkg = EN.tdr(pPkg, solved75, {zRef: 50, rise: 40e-12, loss: false, termination: 75});
  assert.ok(rel(tdPkg.z[midIdx], 75) < 0.03, "TDR strips driver package parasitics");
}

// ---- 5. Pre-layout SI topologies (unrouted ratsnest, fly-by, t-branch) + Eye --------------------
{
  for (const topo of ["point-to-point", "daisy-chain", "fly-by", "t-branch", "starburst"]) {
    const p = EN.planPreLayout({stackup: STACKUP, topology: topo, lengthMM: 60, receivers: 3, stubMM: 6, width: 0.15});
    const jobs = EN.solveList(p, {corners: ["typ"]});
    const solved = new Map(jobs.map(j => [j.key, mkSolved(50, 6.0, 0.002, 0.001)]));
    const res = EN.simulate(p, solved, {corners: ["typ"], stimulus: {type: "rise"}});
    assert.equal(res.metrics.filter(m => m.role === "receiver").length, topo === "point-to-point" ? 1 : 3, `${topo} pre-layout receiver count`);
  }
  const tRec = CH.syntheticChannel({stackup: STACKUP, topology: "t-branch", receivers: 3, lengthMM: 60});
  const starRec = CH.syntheticChannel({stackup: STACKUP, topology: "starburst", receivers: 3, lengthMM: 60});
  assert.equal(tRec.tracks.length, 4, "t-branch has 1 trunk + 3 arms");
  assert.equal(starRec.tracks.length, 3, "starburst has 3 direct hub arms");
  assert.equal(CH.syntheticChannel({stackup: STACKUP, topology: "flyBy", receivers: 2}).topology, "fly-by");
  assert.throws(() => CH.syntheticChannel({stackup: STACKUP, topology: "bogus-topo"}), /Unknown pre-layout topology/);

  // Unrouted board ratsnest (tracks: []), including SMD pad on Bottom layer + detour scaling
  const unrouted = {
    net: "CLK_PRE", stackup: STACKUP, tracks: [], vias: [], neighbours: [],
    pads: [
      {part: "U1", ref: "U1", pin: "1", name: "OUT", x: 0, y: 0, w: 0.6, h: 0.6, layer: "Top"},
      {part: "U2", ref: "U2", pin: "1", name: "IN", x: 40, y: 20, w: 0.6, h: 0.6, layer: "Bottom"}
    ],
    parts: [
      {id: "U1", ref: "U1", value: "", def: "", pins: [{pin: "1", name: "OUT", net: "CLK_PRE", x: 0, y: 0, layer: "Top", w: 0.6, h: 0.6}]},
      {id: "U2", ref: "U2", value: "", def: "", pins: [{pin: "1", name: "IN", net: "CLK_PRE", x: 40, y: 20, layer: "Bottom", w: 0.6, h: 0.6}]}
    ]
  };
  const rat1 = CH.syntheticChannel({...unrouted, detour: 1.0});
  const rat15 = CH.syntheticChannel(unrouted);
  const trackLen = r => r.tracks.reduce((s, t) => s + t.points.slice(1).reduce((a, p, i) => a + Math.hypot(p[0] - t.points[i][0], p[1] - t.points[i][1]), 0), 0);
  assert.ok(rel(trackLen(rat1), 60) < 1e-6, "detour 1.0 preserves exact Manhattan length");
  assert.ok(rel(trackLen(rat15), 60 * 1.15) < 1e-3, "default detour 1.15 scales length by 15%");
  const pRat = EN.planPreLayout(unrouted);
  assert.equal(pRat.graph.unrouted.length, 0, "Bottom SMD pad receives synthetic via and stays connected");
  assert.ok(pRat.graph.edges.some(e => e.kind === "via"), "synthetic via stamped for Bottom SMD pad");
  const jobs = EN.solveList(pRat, {corners: ["typ"]});
  const solved = new Map(jobs.map(j => [j.key, mkSolved(50, 6.0, 0.002, 0.001)]));
  const resEye = EN.simulate(pRat, solved, {corners: ["typ"], stimulus: {type: "prbs7", bitRate: 400e6, bitCount: 31}});
  const rxWave = resEye.waves.find(w => w.role === "receiver");
  const eye = EN.analyzeEye(resEye.t, rxWave.v, {ui: 1 / 400e6, maxPoints: 200});
  assert.equal(eye.ok, true, "SE PRBS7 eye open");
  assert.ok(eye.traces.count <= 200, `analyzeEye maxPoints caps trace points (${eye.traces.count})`);
  assert.ok(eye.samples > 0 && Number.isFinite(eye.minHigh) && Number.isFinite(eye.maxLow) && eye.meanHigh >= eye.minHigh && eye.meanLow <= eye.maxLow, "analyzeEye scalar accumulators report rail bounds and sample count");
  assert.ok(eye.eyeHeight > 1.0 && eye.eyeWidthUI > 0.5, `SE eye: height=${eye.eyeHeight.toFixed(2)}V, width=${(eye.eyeWidthUI * 100).toFixed(1)}% UI`);

  // Deterministic eye metrics: minHigh/maxLow/samples/jitterPP without array buffering
  {
    const ui = 1e-9, dt = 5e-12, cross = [1.0e-9, 2.1e-9, 3.0e-9, 4.1e-9, 5.0e-9];
    const rail = idx => idx % 2 === 0 ? (idx === 2 ? 0.2 : 0.1) : (idx === 3 ? 0.8 : 0.9);
    const tSyn = Float64Array.from({length: 1201}, (_, i) => i * dt);
    const vSyn = Float64Array.from(tSyn, ti => {
      for (let k = 0; k < cross.length; k++) {
        if (Math.abs(ti - cross[k]) <= 20e-12) return rail(k) + (rail(k + 1) - rail(k)) * ((ti - (cross[k] - 20e-12)) / 40e-12);
      }
      let idx = 0;
      for (let k = 0; k < cross.length; k++) if (ti > cross[k]) idx = k + 1;
      return rail(idx);
    });
    const synEye = EN.analyzeEye(tSyn, vSyn, {ui, tStart: 0});
    assert.equal(synEye.ok, true);
    assert.equal(synEye.samples, 6);
    assert.ok(Math.abs(synEye.minHigh - 0.8) < 1e-9 && Math.abs(synEye.maxLow - 0.2) < 1e-9, "minHigh/maxLow track inner eye rails");
    assert.ok(Math.abs(synEye.eyeHeight - 0.6) < 1e-9);
    assert.ok(Math.abs(synEye.meanHigh - (0.9 + 0.8 + 0.9) / 3) < 1e-9);
    assert.ok(Math.abs(synEye.meanLow - (0.1 + 0.2 + 0.1) / 3) < 1e-9);
    assert.ok(synEye.jitterPP > 0.09e-9 && synEye.jitterPP < 0.11e-9, `expected ~100ps jitterPP, got ${synEye.jitterPP}`);
  }

  // Stuck single-rail / zero-crossing / single-crossing signal must report ok: false
  const tDead = Float64Array.from({length: 500}, (_, i) => i * 10e-12);
  const vDead = Float64Array.from({length: 500}, (_, i) => 1.5 + 0.01 * Math.sin(i * 0.2));
  const deadEye = EN.analyzeEye(tDead, vDead, {ui: 1e-9, vRef: 0});
  assert.equal(deadEye.ok, false, "single-rail stuck signal reports ok: false");
  assert.equal(deadEye.eyeHeight, 0);
  assert.equal(deadEye.eyeWidth, 0);
  assert.equal(deadEye.maskPass, false);
  const vSingleEdge = Float64Array.from({length: 500}, (_, i) => (i < 250 ? 0 : 1.0));
  const singleEye = EN.analyzeEye(tDead, vSingleEdge, {ui: 1e-9});
  assert.equal(singleEye.ok, false, "single-crossing signal reports ok: false");
  assert.equal(singleEye.jitterPP, 0, "single-crossing signal reports 0 jitterPP");
}

// ---- 6. Multi-corner Termination Advisor (low-Ron fast driver on 50 Ω line -> recommends term) --
{
  const {appFile} = require("../support/app-source-paths.cjs");
  const pFast = EN.planPreLayout({stackup: STACKUP, topology: "point-to-point", lengthMM: 120, width: 0.15, generic: {vcc: 3.3, ron: 10, rise: 0.25e-9, ccomp: 2e-12}});
  const jobs = EN.solveList(pFast, {corners: ["typ", "min", "max"]});
  // Verify snapE24 sandbox fallback (without WafflePreferredValues) matches WafflePreferredValues log-distance near midpoints.
  const midCases = [[95.45, 100, 200], [52.45, 51, 110], [78.45, 82, 160]];
  const savedPV = globalThis.WafflePreferredValues;
  globalThis.WafflePreferredValues = undefined;
  try {
    for (const [z0, wantP, wantTh] of midCases) {
      const sMid = new Map(jobs.map(j => [j.key, mkSolved(z0, 6.0, 0.001, 0.0005)]));
      const advFb = EN.adviseTermination(pFast, sMid, {corners: ["typ"]});
      assert.equal(advFb.candidates.find(c => c.kind === "parallel").r, wantP, `snapE24 fallback z0=${z0} -> ${wantP}`);
      assert.equal(advFb.candidates.find(c => c.kind === "thevenin").rHigh, wantTh, `snapE24 fallback 2*z0=${2 * z0} -> ${wantTh}`);
    }
  } finally {
    globalThis.WafflePreferredValues = savedPV;
  }
  require(appFile("preferred-values.js"));
  const solved = new Map(jobs.map(j => [j.key, mkSolved(55, 6.0, 0.001, 0.0005)]));
  const adv = EN.adviseTermination(pFast, solved, {corners: ["typ", "min", "max"]});
  const none = adv.candidates.find(c => c.kind === "none");
  assert.ok(none.overshootPct > 15, `unterminated fast driver should exceed 15% overshoot limit, got ${none.overshootPct}%`);
  assert.notEqual(adv.best.kind, "none", "advisor recommends termination instead of none");
  assert.ok(adv.best.overshootPct < 10, `recommended ${adv.best.label} cuts overshoot to ${adv.best.overshootPct}%`);
  assert.ok(adv.candidates.some(c => c.kind === "series") && adv.candidates.some(c => c.kind === "thevenin") && adv.candidates.some(c => c.kind === "ac"), "evaluates series, thevenin, AC-RC");
  const th = adv.candidates.find(c => c.kind === "thevenin");
  assert.equal(th.rHigh, WafflePreferredValues.nearest(110, "E24").value, "snapE24 uses WafflePreferredValues.nearest");
  for (const [z0, wantP, wantTh] of midCases) {
    assert.equal(WafflePreferredValues.nearest(z0, "E24").value, wantP);
    assert.equal(WafflePreferredValues.nearest(2 * z0, "E24").value, wantTh);
  }
  assert.equal(th.dcPowerMW, Number((3.3 * 3.3 / th.rHigh * 1000).toFixed(1)), "Thevenin DC power includes active driven dissipation");
}

// ---- 7. extension main.js, atrium-api roughness guard & MCP headless si_simulate ----------------
require("../support/async-suite.cjs")(async () => {
  const {appFile} = require("../support/app-source-paths.cjs");
  for (const f of ["model", "parts", "spatial", "altium-rules", "stackup", "viastack", "query", "polygon-pour", "rules", "connectivity", "keymap", "proposal", "variants", "bom",
    "impedance", "field-solver", "via-stubs", "commit", "headless-keeper", "atrium-api"]) require(appFile(f + ".js"));
  require("../support/api-calls.cjs");
  const BOARD = require("../fixtures/si/board.cjs");

  // 7a. simulation.fieldSolve rejects cyclic/non-JSON/oversized roughness
  {
    const project = BOARD.project();
    const h = WaffleAPI.headless(project, {extension: {id: "t", permissions: {"read:project": true}}});
    const geom = {structure: "microstrip", w: 0.3, h: 0.2, er: 4.2};
    const cyc = {}; cyc.self = cyc;
    assert.throws(() => h.call("simulation.fieldSolve", [geom, {roughness: cyc}], false), /Values nest too deeply/);
    assert.throws(() => h.call("simulation.fieldSolve", [geom, {roughness: {big: "x".repeat(5000)}}], false), /roughness/);
  }

  // 7b. extensions/si/main.js panel, PRBS bit rate, diff/eye/preLayout programmatic output, TDR/S-param large plot
  {
    const mainExt = require(path.join(SI_DIR, "main.js"));
    const cmds = new Map(), panels = new Map();
    const project = BOARD.project();
    const pcb = project.documents.find(d => d.kind === "pcb");
    // Add a diff pair + an unrouted net + an asymmetric N-only IBIS diff pair onto a copy of the board.
    pcb.items.push(
      {id: "t-dp", kind: "track", net: "DP", layer: "Top", width: 0.15, points: [[10, 20], [50, 20]]},
      {id: "t-dn", kind: "track", net: "DN", layer: "Top", width: 0.15, points: [[10, 21.27], [12, 20.35], [48, 20.35], [50, 21.27]]},
      {id: "u1-dp", kind: "part", def: "si-ic8", ref: "U4", value: "", x: 10, y: 20, angle: 0, pinNets: {"1": "DP", "2": "DN", "3": "UNR"}},
      {id: "u2-dp", kind: "part", def: "si-ic8", ref: "U5", value: "", x: 50, y: 20, angle: 0, pinNets: {"1": "DP", "2": "DN", "3": "UNR"}},
      {id: "t-np", kind: "track", net: "NP", layer: "Top", width: 0.15, points: [[10, 25], [40, 25]]},
      {id: "t-nn", kind: "track", net: "NN", layer: "Top", width: 0.15, points: [[10, 25.35], [40, 25.35]]},
      {id: "u-np1", kind: "part", def: "si-ic8", ref: "U7", value: "", x: 10, y: 25, angle: 0, pinNets: {"1": "NP"}},
      {id: "u-np2", kind: "part", def: "si-ic8", ref: "U8", value: "", x: 40, y: 25, angle: 0, pinNets: {"1": "NP"}},
      {id: "u-nn1", kind: "part", def: "si-ic8", ref: "U9", value: "", x: 10, y: 25.35, angle: 0, pinNets: {"1": "NN"}},
      {id: "u-nn2", kind: "part", def: "si-ic8", ref: "U10", value: "", x: 40, y: 25.35, angle: 0, pinNets: {"3": "NN"}}
    );
    pcb.diffPairs = [{name: "PAIR_D", positive: "DP", negative: "DN"}];
    project.simulation = {
      models: {"ibis-n-only": {name: "diff_test.ibs", kind: "ibis", text: globalThis.__diffTestIbisText}},
      assign: {
        "u-nn1": {model: "ibis-n-only", name: "diff_test.ibs", component: "PHY_DIFF"},
        "u-nn2": {model: "ibis-n-only", name: "diff_test.ibs", component: "PHY_DIFF"}
      }
    };
    Waffle.validate(project);
    const api = WaffleAPI.headless(project, {extension: {id: "waffle.si", permissions: {"read:project": true, "propose:edits": true, "outputs:write": true, "ui:panel": true, "ui:command": true}}});
    const mockApi = {
      ...api.api,
      storage: {get: async () => null, set: async () => {}},
      commands: {register: (id, fn) => { cmds.set(id, fn); return {dispose() {}}; }},
      ui: {
        registerPanel: async () => {}, showPanel: async () => {}, showMessage: async () => {},
        setPanel: async (id, view) => panels.set(id, view)
      },
      files: {export: async () => {}}
    };
    mainExt.activate(mockApi, {subscriptions: []});
    const simPrbs = await cmds.get("si.simulate")({net: "CLK", stimulus: "prbs7", freq: "500M", bitCount: 31, corners: ["typ"], crosstalk: false});
    assert.ok(simPrbs.eyeMetrics && Math.abs(simPrbs.eyeMetrics.bitRate - 500e6) < 1e3, `PRBS freq 500M runs at 500 Mbps (got ${simPrbs.eyeMetrics?.bitRate})`);
    assert.equal(simPrbs.eyeMetrics.traces, undefined, "si.simulate strips eye traces when waves is falsy");
    const simUnr = await cmds.get("si.simulate")({net: "UNR", corners: ["typ"], crosstalk: false});
    assert.equal(simUnr.preLayout, true, "si.simulate reports preLayout for unrouted net");
    const simDiff = await cmds.get("si.simulate")({net: "DP", mateNet: "DN", corners: ["typ"], crosstalk: false});
    assert.ok(simDiff.diffResult && simDiff.diffResult.kind === "diff", "si.simulate returns diffResult");

    // N-only IBIS model on mateNet is preloaded by prepare() without falling back to generic
    const simNOnly = await cmds.get("si.simulate")({net: "NP", mateNet: "NN", corners: ["typ"], crosstalk: false});
    assert.ok(simNOnly.diffResult && !simNOnly.diffResult.warnings.some(w => w.includes("not in the project")), "prepare() preloads N-only IBIS model on mateNet");

    await cmds.get("si.run")({net: "DP", mateNet: "DN", stimulus: "rise", typ: true, min: false, max: false, crosstalk: false});
    await cmds.get("si.tdr")();
    await cmds.get("si.sparam")();
    const viewPlots = [];
    const walk = v => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === "object") { if (v.type === "plot") viewPlots.push(v); walk(v.children); } };
    walk(panels.get("waffle.si"));
    const tdrPlot = viewPlots.find(p => /^TDR/.test(p.title));
    const spPlot = viewPlots.find(p => /^S-parameters/.test(p.title));
    assert.equal(tdrPlot?.size, "large", "TDR plot uses size large so hlines labels are not clipped");
    assert.equal(spPlot?.size, "large", "S-parameter plot uses size large");
    assert.ok(spPlot?.title.includes("DP/DN") || spPlot?.title.includes("PAIR"), `diff S-param title includes pair name: ${spPlot?.title}`);

    // Switching net via full form payload (carrying stale mateNet and driver) clears them cleanly
    const readForm = () => {
      const forms = [];
      const walkF = v => { if (Array.isArray(v)) v.forEach(walkF); else if (v && typeof v === "object") { if (v.type === "form") forms.push(v); walkF(v.children); } };
      walkF(panels.get("waffle.si"));
      return Object.fromEntries((forms[0]?.fields || []).map(f => [f.key, f.value]));
    };
    const staleDP = readForm();
    assert.equal(staleDP.mateNet, "DN");
    assert.ok(staleDP.driver.startsWith("U4.1"), "form carries DP driver U4.1");
    const clkRes = await cmds.get("si.run")({...staleDP, net: "CLK"});
    assert.equal(clkRes.error, undefined, "full form payload net switch must not fail with stale DP driver");
    assert.equal(clkRes.net, "CLK");
    let afterSwitch = readForm();
    assert.equal(afterSwitch.mateNet, "", "switching net via full form clears stale mateNet");
    assert.ok(!afterSwitch.driver.startsWith("U4.1"), "switching net via full form clears stale driver");

    // Same check when driver was explicitly "auto" alongside stale mateNet: CLK runs single-ended without pairing DN
    await cmds.get("si.run")({net: "DP", mateNet: "DN", stimulus: "rise", typ: true, min: false, max: false, crosstalk: false});
    const clkAuto = await cmds.get("si.run")({...readForm(), net: "CLK", driver: "auto"});
    assert.equal(clkAuto.error, undefined);
    afterSwitch = readForm();
    assert.equal(afterSwitch.mateNet, "", "switching net with driver=auto clears stale mateNet");
    assert.ok(!panels.get("waffle.si").some(v => v.type === "heading" && /^Differential pair/.test(v.text)), "CLK did not falsely pair with stale DN");
  }

  // 7c. mcp/headless.js OPS.si_simulate modes (prelayout, unrouted diff, pattern eye, tdr, sparam)
  {
    require("../../mcp/headless.js");
    const project = BOARD.project();
    const pcb = project.documents.find(d => d.kind === "pcb");
    pcb.items.push(
      {id: "u4", kind: "part", def: "si-ic8", ref: "U4", value: "", x: 10, y: 20, angle: 0, pinNets: {"1": "UDP", "2": "UDN", "3": "UNR_P"}},
      {id: "u5", kind: "part", def: "si-ic8", ref: "U5", value: "", x: 50, y: 20, angle: 0, pinNets: {"1": "UDP", "2": "UDN", "3": "UNR_P"}}
    );
    const mcp = (op, args, payload) => JSON.parse(WaffleHeadless(JSON.stringify({op, args}), payload));
    mcp("load", {digest: "si-adv"}, JSON.stringify(project));

    const preParam = mcp("si_simulate", {mode: "prelayout", topology: "fly-by", length_mm: 50, corners: ["typ"], advise_termination: true});
    assert.equal(preParam.pre_layout, true);
    assert.ok(preParam.termination_advice?.best, "prelayout returns termination_advice");

    const preUnr = mcp("si_simulate", {mode: "prelayout", net: "UNR_P", corners: ["typ"]});
    assert.equal(preUnr.pre_layout, true);
    assert.ok(preUnr.channel.lines[0].length >= 40, "prelayout with unrouted net preserves pad distance instead of forcing 60mm point-to-point");

    const diffUnr = mcp("si_simulate", {mode: "diff", net: "UDP", mate_net: "UDN", corners: ["typ"], sparam: true, touchstone: true});
    assert.equal(diffUnr.kind, "diff");
    assert.ok(diffUnr.sparam?.touchstone?.includes("# GHZ S RI R"), "unrouted diff pair simulates and exports Touchstone");

    const eyePat = mcp("si_simulate", {net: "CLK", mode: "eye", stimulus: "pattern", bits: "1011001010", bit_rate_gbps: 0.5, corners: ["typ"], crosstalk: false, waves: false});
    assert.equal(eyePat.eye.ok, true, "pattern eye succeeds");
    assert.equal(eyePat.eye.traces, undefined, "eye strips traces when waves is false");

    const tdrRes = mcp("si_simulate", {net: "DQ0", mode: "tdr", rise_ps: 40});
    assert.equal(tdrRes.mode, "tdr");
    const spRes = mcp("si_simulate", {net: "DQ0", mode: "sparam", f_points: 21, touchstone: true});
    assert.equal(spRes.mode, "sparam");
    assert.ok(spRes.touchstone.includes("# GHZ S RI R"));
  }
  console.log("si-advanced tests passed");
});
