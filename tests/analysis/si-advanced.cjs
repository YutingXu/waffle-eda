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
[Diff Pin] inv_pin vdiff tdelay_typ tdelay_min tdelay_max
1 2 0.15V 15pS 10pS 25pS
3 4 0.10V NA NA NA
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
  assert.ok(!parsed.skipped.some(s => s.keyword === "diff pin"), "diff pin no longer skipped");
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
}

// ---- 5. Pre-layout SI topologies (unrouted ratsnest, fly-by, t-branch) + Eye --------------------
{
  for (const topo of ["point-to-point", "daisy-chain", "fly-by", "t-branch", "starburst"]) {
    const p = EN.planPreLayout({stackup: STACKUP, topology: topo, lengthMM: 60, receivers: 3, stubMM: 6, width: 0.15});
    const jobs = EN.solveList(p, {corners: ["typ"]});
    const solved = new Map(jobs.map(j => [j.key, mkSolved(50, 6.0, 0.002, 0.001)]));
    const res = EN.simulate(p, solved, {corners: ["typ"], stimulus: {type: "rise"}});
    assert.ok(res.metrics.filter(m => m.role === "receiver").length >= (topo === "point-to-point" ? 1 : 2), `${topo} pre-layout simulated`);
  }
  // Unrouted board ratsnest (tracks: [])
  const unrouted = {
    net: "CLK_PRE", stackup: STACKUP, tracks: [], vias: [], neighbours: [],
    pads: [
      {part: "U1", ref: "U1", pin: "1", name: "OUT", x: 0, y: 0, w: 0.6, h: 0.6, layer: "Top"},
      {part: "U2", ref: "U2", pin: "1", name: "IN", x: 40, y: 20, w: 0.6, h: 0.6, layer: "Top"}
    ],
    parts: [
      {id: "U1", ref: "U1", value: "", def: "", pins: [{pin: "1", name: "OUT", net: "CLK_PRE", x: 0, y: 0, layer: "Top", w: 0.6, h: 0.6}]},
      {id: "U2", ref: "U2", value: "", def: "", pins: [{pin: "1", name: "IN", net: "CLK_PRE", x: 40, y: 20, layer: "Top", w: 0.6, h: 0.6}]}
    ]
  };
  const pRat = EN.planPreLayout(unrouted);
  const jobs = EN.solveList(pRat, {corners: ["typ"]});
  const solved = new Map(jobs.map(j => [j.key, mkSolved(50, 6.0, 0.002, 0.001)]));
  const resEye = EN.simulate(pRat, solved, {corners: ["typ"], stimulus: {type: "prbs7", bitRate: 400e6, bitCount: 31}});
  const rxWave = resEye.waves.find(w => w.role === "receiver");
  const eye = EN.analyzeEye(resEye.t, rxWave.v, {ui: 1 / 400e6});
  assert.equal(eye.ok, true, "SE PRBS7 eye open");
  assert.ok(eye.eyeHeight > 1.0 && eye.eyeWidthUI > 0.5, `SE eye: height=${eye.eyeHeight.toFixed(2)}V, width=${(eye.eyeWidthUI * 100).toFixed(1)}% UI`);
}

// ---- 6. Multi-corner Termination Advisor (low-Ron fast driver on 50 Ω line -> recommends term) --
{
  const pFast = EN.planPreLayout({stackup: STACKUP, topology: "point-to-point", lengthMM: 120, width: 0.15, generic: {vcc: 3.3, ron: 10, rise: 0.25e-9, ccomp: 2e-12}});
  const jobs = EN.solveList(pFast, {corners: ["typ", "min", "max"]});
  const solved = new Map(jobs.map(j => [j.key, mkSolved(55, 6.0, 0.001, 0.0005)]));
  const adv = EN.adviseTermination(pFast, solved, {corners: ["typ", "min", "max"]});
  const none = adv.candidates.find(c => c.kind === "none");
  assert.ok(none.overshootPct > 15, `unterminated fast driver should exceed 15% overshoot limit, got ${none.overshootPct}%`);
  assert.notEqual(adv.best.kind, "none", "advisor recommends termination instead of none");
  assert.ok(adv.best.overshootPct < 10, `recommended ${adv.best.label} cuts overshoot to ${adv.best.overshootPct}%`);
  assert.ok(adv.candidates.some(c => c.kind === "series") && adv.candidates.some(c => c.kind === "thevenin") && adv.candidates.some(c => c.kind === "ac"), "evaluates series, thevenin, AC-RC");
}

console.log("si-advanced tests passed");
