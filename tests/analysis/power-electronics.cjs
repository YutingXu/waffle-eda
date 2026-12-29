"use strict";
// Power Electronics Suite:
//  1. SPICE-to-Thermal switching-loss power integration accuracy (< 0.1% vs D*V^2/R, diodes, MOSFETs, subcircuits, ngspice rawfile)
//  2. SPICE -> WaffleThermal.powers / analyze / headless handoff without mutating design files
//  3. Sampled digital control-loop primitives (ZOH, PI/PID anti-windup, sawtooth & triangle PWM with dead-time)
//  4. Closed-loop 48V -> 12V 100 kHz synchronous Buck converter regulating to 12.0 V +- 0.1 V under 5A -> 10A load step
//     with switching losses fed directly into WaffleThermal.analyze()
//  5. Hard-switched flyback converter with coupled transformer + clamp diode + switching loss extraction
// node tests/analysis/power-electronics.cjs, or scripts/test-jsc.sh power-electronics
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "stackup", "pcb-pours", "pdn", "variants", "thermal"]) require(appFile(m + ".js"));
const S = require("../../extensions/spice/spice.js");
const Raw = require("../../extensions/spice/raw.js");

const TH = WaffleThermal, ST = WaffleStackup;
const rel = (a, b) => Math.abs(a - b) / Math.max(1e-30, Math.abs(b));
const near = (a, b, tol, label) => assert.ok(rel(a, b) <= tol, (label || "") + ": got " + a + " vs want " + b + " (rel err " + (rel(a, b) * 100).toFixed(4) + " %)");
const log = s => globalThis.print ? print(s) : console.log(s);

// ---- 1. Exact analytical V*I average power integration on PWM square wave (matches D * V^2 / R to < 0.1%)
{
  const V = 24, R = 10, T = 10e-6;
  for (const D of [0.25, 0.5, 0.75]) {
    const deck = [
      "* PWM square wave resistive power test D=" + D,
      "V1 in 0 PULSE(0 " + V + " 0 1n 1n " + (D * T - 1e-9) + " " + T + ")",
      "R1 in 0 " + R,
      ".tran 0.2u 100u",
      ".end"
    ].join("\n");
    const res = S.simulate(deck);
    const pl = S.integratePower(res, deck); // auto-detects integer cycles in tail 20%
    const r1 = pl.losses.find(l => l.ref === "R1");
    const wantW = D * V * V / R;
    const wantIrms = Math.sqrt(D) * V / R;
    assert.ok(r1, "R1 loss present");
    near(r1.powerW, wantW, 1e-3, "PWM average power D=" + D);
    near(r1.rmsCurrentA, wantIrms, 1e-3, "PWM RMS current D=" + D);
    assert.equal(pl.window.mode, "cycles");
  }
  log("SPICE power integration: D=0.25/0.50/0.75 square-wave power matches D*V^2/R within < 0.1%");
}

// ---- 2. Subcircuit ESR, diode with RS, MOSFET, and ngspice ASCII rawfile compatibility
{
  const deck = [
    "* Subcircuit inductor ESR + diode + MOSFET loss test",
    ".subckt IND_ESR a b",
    "Lcore a m 10u",
    "Resr m b 0.5",
    ".ends IND_ESR",
    ".model dmod D(IS=1e-9 N=1.2 RS=0.2)",
    ".model nfet NMOS(VTO=2 KP=2.0)",
    "V1 in 0 DC 12",
    "X1 in n1 IND_ESR",
    "D1 n1 n2 dmod",
    "M1 n2 g 0 0 nfet W=1e-3 L=1e-4",
    "Vg g 0 DC 10",
    "Rload n2 0 100",
    ".tran 1u 50u",
    ".end"
  ].join("\n");
  const res = S.simulate(deck);
  const pl = S.integratePower(res, deck, {startS: 30e-6, endS: 50e-6});
  const x1 = pl.losses.find(l => l.ref === "X1");
  const d1 = pl.losses.find(l => l.ref === "D1");
  const m1 = pl.losses.find(l => l.ref === "M1");
  assert.ok(x1 && x1.powerW > 0, "subcircuit X1 ESR power > 0");
  assert.ok(d1 && d1.powerW > 0, "diode D1 conduction power > 0");
  assert.ok(m1 && m1.powerW > 0, "MOSFET M1 channel power > 0");
  // Energy conservation: total source power supplied equals total dissipated power in steady state!
  const iV1 = S.signal(res, "i(V1)").re;
  const pSupplied = -12 * iV1[iV1.length - 1];
  near(pl.totalW, pSupplied, 0.02, "steady-state power conservation across X1+D1+M1+Rload");

  // Verify ngspice rawfile (raw.js parse) feeds into the exact same integratePower pipeline!
  const asciiRaw = [
    "Title: * ngspice raw power test",
    "Date: Mon Dec 28 2026",
    "Plotname: Transient Analysis",
    "Flags: real",
    "No. Variables: 3",
    "No. Points: 5",
    "Variables:",
    "\t0\ttime\ttime",
    "\t1\tv(in)\tvoltage",
    "\t2\ti(v1)\tcurrent",
    "Values:",
    " 0\t0.0",
    "\t10.0",
    "\t-1.0",
    " 1\t2.5e-6",
    "\t10.0",
    "\t-1.0",
    " 2\t5.0e-6",
    "\t10.0",
    "\t-1.0",
    " 3\t7.5e-6",
    "\t10.0",
    "\t-1.0",
    " 4\t10.0e-6",
    "\t10.0",
    "\t-1.0"
  ].join("\n") + "\n";
  const ngRes = Raw.parse(Buffer.from(asciiRaw, "utf8"), "ngspice", {type: "tran"}, {});
  const ngPl = S.integratePower(ngRes, "* ng\nV1 in 0 10\nR1 in 0 10\n.tran 2.5u 10u\n.end");
  near(ngPl.byRef.R1, 10.0, 1e-9, "ngspice rawfile power integration");
  log("SPICE power conservation & ngspice rawfile integration: total=" + pl.totalW.toFixed(3) + " W vs supplied " + pSupplied.toFixed(3) + " W; ngspice R1=" + ngPl.byRef.R1.toFixed(4) + " W");
}

// ---- 3. Sampled Digital Control-Loop Primitives: ZOH, .control_loop PI, Triangle PWM dead-time
{
  const zohDeck = [
    "* ZOH staircase test",
    "V1 in 0 PWL(0 0 1m 10)",
    "A1 in out ZOH fs=10k",
    "R1 out 0 10k",
    ".tran 5u 0.5m",
    ".end"
  ].join("\n");
  const zRes = S.simulate(zohDeck);
  const vOut = S.signal(zRes, "out").re;
  // Between t=0 and t=100us (1/10k), output holds 0V; between 100us and 200us holds 1.0V; between 200us and 300us holds 2.0V!
  near(S.at(zRes.x, vOut, 50e-6), 0, 1e-6, "ZOH hold cycle 0");
  near(S.at(zRes.x, vOut, 150e-6), 1.0, 1e-3, "ZOH hold cycle 1");
  near(S.at(zRes.x, vOut, 250e-6), 2.0, 1e-3, "ZOH hold cycle 2");

  // Triangle PWM with dead-time: verify ZERO shoot-through (gh and gl never simultaneously > 5V).
  const pwmDeck = [
    "* Complementary triangle PWM dead-time test",
    "Vd duty 0 DC 0.4",
    ".control_loop pwm1 duty gh gl PWM fsw=100k mode=tri deadtime=200n vlow=0 vhigh=10 tr=10n tf=10n",
    "R1 gh 0 1k",
    "R2 gl 0 1k",
    ".tran 0.2u 40u",
    ".end"
  ].join("\n");
  const pRes = S.simulate(pwmDeck);
  const gh = S.signal(pRes, "gh").re, gl = S.signal(pRes, "gl").re;
  for (let i = 0; i < pRes.x.length; i++) {
    assert.ok(!(gh[i] > 5 && gl[i] > 5), "zero shoot-through violated at t=" + pRes.x[i] + ": gh=" + gh[i] + ", gl=" + gl[i]);
  }
  assert.ok(Math.max(...gh) > 9.9 && Math.max(...gl) > 9.9, "both complementary PWM gates reach 10 V");
  log("Digital primitives: ZOH staircase exact, triangle PWM dead-time zero shoot-through verified");
}

// ---- 4. Closed-loop 48V -> 12V 100 kHz Buck converter under 5A -> 10A load step + SPICE -> Thermal handoff
{
  const buckDeck = [
    "* 48V -> 12V 100kHz Synchronous Buck with Discrete PID + PWM + Body Diodes",
    "Vin vin 0 48",
    "Vref ref 0 12",
    "Api ref out duty PID Kp=0.025 Ki=250 Kd=2e-6 fs=100k umin=0.05 umax=0.85 u0=0.25",
    "Apwm duty gh gl PWM fsw=100k deadtime=80n vlow=0 vhigh=10 tr=20n tf=20n",
    ".model swmod SW(Ron=25m Roff=10meg Vt=5 Vh=0.5)",
    ".model dbody D(IS=1e-9 N=1.2 RS=30m)",
    "Shi vin sw gh 0 swmod",
    "Slo sw 0 gl 0 swmod",
    "Dhi sw vin dbody",
    "Dlo 0 sw dbody",
    "L1 sw lmid 47u ic=5",
    "Rlesr lmid out 30m",
    "C1 out cesr 100u ic=12",
    "Rcesr cesr 0 10m",
    "Rload1 out 0 2.4",
    "Vstep step_ctrl 0 PULSE(0 10 1.5m 1u 1u 10m 20m)",
    "Sload out load2 step_ctrl 0 swmod",
    "Rload2 load2 0 2.4",
    ".tran 2u 3.5m uic",
    ".end"
  ].join("\n");

  const t0 = Date.now();
  const res = S.simulate(buckDeck);
  const simMs = Date.now() - t0;
  const vout = S.signal(res, "out").re;
  const vPre = S.at(res.x, vout, 1.4e-3);
  const vDip = S.at(res.x, vout, 1.6e-3);
  const vPost = S.at(res.x, vout, 3.4e-3);
  assert.ok(Math.abs(vPre - 12.0) <= 0.1, "pre-step Vout within 12.0 +- 0.1 V: got " + vPre);
  assert.ok(vDip < 11.95 && vDip > 10.5, "load step produces realistic transient dip: " + vDip);
  assert.ok(Math.abs(vPost - 12.0) <= 0.1, "post-step Vout recovers to 12.0 +- 0.1 V: got " + vPost);

  // Extract steady-state switching & conduction losses over final 0.5 ms (50 switching cycles).
  const pl = S.integratePower(res, buckDeck, {startS: 3.0e-3, endS: 3.5e-3});
  assert.ok(pl.byRef.Shi > 0.5 && pl.byRef.Shi < 1.2, "high-side switch loss physical: " + pl.byRef.Shi);
  assert.ok(pl.byRef.Slo > 1.2 && pl.byRef.Slo < 2.5, "low-side switch loss physical: " + pl.byRef.Slo);
  assert.ok(pl.byRef.Dlo > 0.05 && pl.byRef.Dlo < 0.5, "low-side body diode dead-time loss physical: " + pl.byRef.Dlo);
  assert.ok(pl.byRef.Rlesr > 2.5 && pl.byRef.Rlesr < 3.5, "inductor ESR loss ~3 W at 10A: " + pl.byRef.Rlesr);

  // Feed extracted SPICE switching losses directly into WaffleThermal.analyze() without mutating board doc!
  const defs = new Map([
    ["fet", {id: "fet", name: "PowerMOSFET", parameters: {"Power Dissipation": "0.1 W", thetaJB: "15", tjMax: "150"},
      footprint: {pads: [{number: "D", x: 0, y: 0, w: 4, h: 4, shape: "rect"}]}}],
    ["ind", {id: "ind", name: "PowerInd", parameters: {"Power Dissipation": "0.2 W", thetaJB: "20", tjMax: "125"},
      footprint: {pads: [{number: "1", x: -2, y: 0, w: 3, h: 3, shape: "rect"}, {number: "2", x: 2, y: 0, w: 3, h: 3, shape: "rect"}]}}]
  ]);
  const twoLayer = {version: 1, layers: ST.build(["Signal", "Signal"]).layers};
  const doc = {
    kind: "pcb", id: "buck-pcb", name: "Buck48V12V", grid: 0.25,
    outline: [[0, 0], [50, 0], [50, 40], [0, 40]], stackup: twoLayer,
    items: [
      {id: "q_hi", kind: "part", ref: "Q1", def: "fet", x: 15, y: 20, angle: 0, layer: "Top", parameters: {"Power Dissipation": "0.1 W"}},
      {id: "q_lo", kind: "part", ref: "Q2", def: "fet", x: 25, y: 20, angle: 0, layer: "Top", parameters: {"Power Dissipation": "0.1 W"}},
      {id: "l_out", kind: "part", ref: "L1", def: "ind", x: 36, y: 20, angle: 0, layer: "Top", parameters: {"Power Dissipation": "0.2 W"}},
      {id: "gnd", kind: "polygon", net: "GND", layer: "Bottom", points: [[2, 2], [48, 2], [48, 38], [2, 38]]}
    ]
  };
  const docSnapshot = JSON.stringify(doc);
  const mappedLosses = {
    window: pl.window,
    losses: [
      {ref: "Q1", powerW: pl.byRef.Shi, peakW: pl.losses.find(x => x.ref === "Shi").peakW, rmsCurrentA: pl.losses.find(x => x.ref === "Shi").rmsCurrentA, method: "switch-model"},
      {ref: "Q2", powerW: pl.byRef.Slo + pl.byRef.Dlo, peakW: pl.losses.find(x => x.ref === "Slo").peakW, rmsCurrentA: pl.losses.find(x => x.ref === "Slo").rmsCurrentA, method: "switch+diode"},
      {ref: "L1", powerW: pl.byRef.Rlesr, peakW: pl.losses.find(x => x.ref === "Rlesr").peakW, rmsCurrentA: pl.losses.find(x => x.ref === "Rlesr").rmsCurrentA, method: "esr"}
    ]
  };
  const setup = TH.normalize({pitch: 0.5, minPitch: 0.25, includePDN: false, air: "forced-1"});
  const pw = TH.powers(doc, defs, null, setup, null, {spiceLosses: mappedLosses});
  assert.equal(pw.length, 3);
  assert.ok(pw.every(p => p.source === "spice"), "all 3 parts sourced from SPICE");
  near(pw.find(p => p.ref === "L1").power, pl.byRef.Rlesr, 1e-9, "L1 SPICE power overrides 0.2 W part param");

  const baseThermal = TH.analyze(doc, defs, setup);
  const spiceThermal = TH.analyze(doc, defs, setup, {spiceLosses: mappedLosses});
  assert.equal(JSON.stringify(doc), docSnapshot, "SPICE handoff must NEVER mutate native board document");
  assert.ok(spiceThermal.report.summary.maxRise > baseThermal.report.summary.maxRise * 5,
    "SPICE switching losses drive realistic board heating: " + baseThermal.report.summary.maxRise + " C -> " + spiceThermal.report.summary.maxRise + " C");
  assert.ok(spiceThermal.report.summary.spiceLosses.count === 3, "report summary includes SPICE loss provenance");
  assert.equal(spiceThermal.report.parts.find(p => p.ref === "Q2").source, "spice");

  // Also test MCP WaffleThermal.headless with spice_losses parameter.
  const host = {project: () => ({documents: [doc], library: [...defs.values()]}), board: p => p.documents[0], defsOf: () => defs};
  const hRes = TH.headless({include_pdn: false, pitch: 0.5, air: "forced-1", spice_losses: mappedLosses}, host);
  near(hRes.summary.maxRise, spiceThermal.report.summary.maxRise, 1e-6, "MCP thermal_map with spice_losses");
  log("Closed-loop 48V->12V Buck (" + simMs + " ms): Vout=" + vPre.toFixed(3) + "V -> dip " + vDip.toFixed(3) + "V -> " + vPost.toFixed(3) +
    "V; losses Q1=" + pl.byRef.Shi.toFixed(3) + "W Q2=" + (pl.byRef.Slo + pl.byRef.Dlo).toFixed(3) + "W L1=" + pl.byRef.Rlesr.toFixed(3) +
    "W -> Thermal peak +" + spiceThermal.report.summary.maxRise + " C (Tj max " + spiceThermal.report.summary.maxJunction + " C)");
}

// ---- 5. Hard-switched flyback converter with coupled transformer + RCD clamp + switching loss integration
{
  const flybackDeck = [
    "* Hard-switched Flyback Converter (48V -> 12V, 50kHz, Np:Ns = 2:1, coupled transformer)",
    "Vin vin 0 48",
    "Vdrv gate 0 PULSE(0 10 0 30n 30n 6.5u 20u)",
    ".model swf SW(Ron=0.1 Roff=10meg Vt=5 Vh=0.5)",
    ".model df D(IS=1e-9 N=1.3 RS=0.08)",
    "Lp vin pri 200u",
    "Ls sec 0 50u",
    "Kxfmr Lp Ls 0.98",
    "Smain pri 0 gate 0 swf",
    "* RCD snubber clamp across primary",
    "Dclamp pri clamp df",
    "Rclamp vin clamp 1k",
    "Cclamp vin clamp 100n ic=24",
    "* Secondary rectifier + output filter",
    "Dsec sec out df",
    "Cout out 0 220u ic=12",
    "Rload out 0 12",
    ".tran 0.5u 400u uic",
    ".end"
  ].join("\n");
  const fRes = S.simulate(flybackDeck);
  const vOut = S.signal(fRes, "out").re;
  const vEnd = S.at(fRes.x, vOut, 395e-6);
  assert.ok(Number.isFinite(vEnd) && vEnd > 5 && vEnd < 30, "flyback converges cleanly to finite output voltage: " + vEnd);
  const fLoss = S.integratePower(fRes, flybackDeck, {startS: 300e-6, endS: 400e-6});
  assert.ok(fLoss.byRef.Smain > 0 && fLoss.byRef.Dsec > 0 && fLoss.byRef.Rload > 1,
    "flyback switching & rectifier losses extracted: " + JSON.stringify(fLoss.byRef));
  log("Hard-switched Flyback: Vout=" + vEnd.toFixed(2) + " V, Smain=" + fLoss.byRef.Smain.toFixed(3) + " W, Dsec=" + fLoss.byRef.Dsec.toFixed(3) + " W, Rclamp=" + fLoss.byRef.Rclamp.toFixed(3) + " W");
}

// ---- 6. Adversarial regressions: missing voltages & NaN in power.js, A-device node collision / t0 / validation, thermal SPICE strictness
{
  // 6a. Missing v(in) in integratePower must NOT silently treat missing node as 0 V!
  const fakeMissing = {type: "tran", x: [0, 1e-6, 2e-6], signals: [{name: "v(out)", kind: "V", re: [5, 5, 5], im: null}]};
  const plMiss = S.integratePower(fakeMissing, "* miss\nR1 in out 10\n.tran 1u 2u\n.end", {startS: 0, endS: 2e-6});
  assert.equal(plMiss.losses.length, 0, "R1 with missing v(in) must be skipped");
  assert.equal(plMiss.totalW, 0, "totalW must not fabricate bogus power for missing node");
  assert.ok(plMiss.warnings.some(w => /R1/.test(w) && /in/.test(w)), "must warn naming R1 and missing node: " + JSON.stringify(plMiss.warnings));

  // 6b. NaN / Infinity voltage sample must be explicitly rejected/warned without turning totalW into NaN!
  const fakeNan = {type: "tran", x: [0, 1e-6, 2e-6], signals: [{name: "v(in)", kind: "V", re: [10, NaN, 10], im: null}]};
  const plNan = S.integratePower(fakeNan, "* nan\nR1 in 0 10\n.tran 1u 2u\n.end", {startS: 0, endS: 2e-6});
  assert.ok(Number.isFinite(plNan.totalW) && plNan.totalW === 0, "NaN sample must not poison totalW");
  assert.ok(plNan.warnings.some(w => /R1/.test(w) && /non-finite/i.test(w)), "must warn about non-finite sample: " + JSON.stringify(plNan.warnings));

  // 6c. Non-finite time vector throws explicitly.
  assert.throws(() => S.integratePower({type: "tran", x: [0, Infinity], signals: []}, "* t\nR1 a 0 10\n.end"), /non-finite/i);

  // 6d. A-device node named "pwm" (node-name collision), delayed PWM t0 > 0, active-low PWM (vlow > vhigh), and invalid param refusal!
  const nodeNameDeck = [
    "* Node named pwm must not collide with primitive keyword PWM",
    "Vd d 0 DC 0.5",
    "A1 d pwm gl PWM fsw=100k vlow=0 vhigh=10",
    "R1 pwm 0 1k",
    "R2 gl 0 1k",
    ".tran 0.2u 20u",
    ".end"
  ].join("\n");
  const nnRes = S.simulate(nodeNameDeck);
  assert.ok(Math.max(...S.signal(nnRes, "pwm").re) > 9.5, "output node named 'pwm' must switch to 10 V");

  const delayedDeck = [
    "* Delayed PWM t0=20u: duty is 0 at t=0, ramps to 0.5 by t=20u -> must hold vlow until t=20u then latch 0.5 at t=20u!",
    "Vd d 0 PWL(0 0 20u 0.5 100u 0.5)",
    "A1 d gh gl PWM fsw=100k t0=20u vlow=0 vhigh=10 tr=10n tf=10n",
    "R1 gh 0 1k",
    "R2 gl 0 1k",
    ".tran 0.2u 40u",
    ".end"
  ].join("\n");
  const dRes = S.simulate(delayedDeck);
  const ghD = S.signal(dRes, "gh").re;
  assert.ok(S.at(dRes.x, ghD, 10e-6) < 0.1, "before t0=20u, gh must remain at vlow=0: " + S.at(dRes.x, ghD, 10e-6));
  assert.ok(S.at(dRes.x, ghD, 22e-6) > 9.5, "at t=22u (inside latched 50% pulse after t0=20u), gh must be high: " + S.at(dRes.x, ghD, 22e-6));

  const invPwmDeck = [
    "* Active-low PWM (vlow=10 vhigh=0)",
    "Vd d 0 DC 0.5",
    "A1 d gh gl PWM fsw=100k vlow=10 vhigh=0 tr=10n tf=10n",
    "R1 gh 0 1k",
    "R2 gl 0 1k",
    ".tran 0.2u 20u",
    ".end"
  ].join("\n");
  const invRes = S.simulate(invPwmDeck);
  assert.ok(S.at(invRes.x, S.signal(invRes, "gh").re, 2e-6) < 0.5, "active-low PWM pulse goes to vhigh=0 V");
  assert.ok(S.at(invRes.x, S.signal(invRes, "gh").re, 7e-6) > 9.5, "active-low PWM off state sits at vlow=10 V");

  assert.throws(() => S.simulate("* bad\nVd d 0 0.5\nA1 d gh PWM fsw=100k deadtime=6u\nR1 gh 0 1k\n.tran 1u 10u\n.end"), /deadtime/i);
  assert.throws(() => S.simulate("* bad\nV1 a 0 1\nA1 a b ZOH fs=0\nR1 b 0 1k\n.tran 1u 10u\n.end"), /fs/i);
  assert.throws(() => S.simulate("* bad\nV1 a 0 1\nV2 b 0 0\nA1 a b c PI fs=10k umin=2 umax=1\nR1 c 0 1k\n.tran 1u 10u\n.end"), /umin/i);
  assert.throws(() => S.simulate("* bad\nVd d 0 0.5\nA1 d gh PWM fsw=100k vlow=5 vhigh=5\nR1 gh 0 1k\n.tran 1u 10u\n.end"), /vlow/i);
  assert.throws(() => S.simulate("* bad\nVd d 0 0.5\nA1 d gh PWM fsw=100k vlo=1 vhi=1\nR1 gh 0 1k\n.tran 1u 10u\n.end"), /vlo/i);

  // 6e. WaffleThermal SPICE handoff: reject inverted windows & malformed inputs, exclude DNP/unmatched from spice.totalW, preserve manual overrides!
  const defsT = new Map([["fet", {id: "fet", name: "FET", footprint: {pads: [{number: "1", x: 0, y: 0, w: 2, h: 2}]}}]]);
  const docT = {
    kind: "pcb", id: "t-adv", name: "TAdv", grid: 0.25, outline: [[0, 0], [30, 0], [30, 20], [0, 20]],
    stackup: {version: 1, layers: ST.build(["Signal", "Signal"]).layers},
    items: [
      {id: "p1", kind: "part", ref: "Q1", def: "fet", x: 10, y: 10, angle: 0, layer: "Top"},
      {id: "p2", kind: "part", ref: "Q2", def: "fet", x: 20, y: 10, angle: 0, layer: "Top", dnp: true}
    ]
  };
  assert.throws(() => TH.normalizeSpiceLosses({window: {startS: 5e-3, endS: 1e-3}, losses: [{ref: "Q1", powerW: 1}]}), /startS < endS/i);
  const hostT = {project: () => ({documents: [docT], library: [...defsT.values()]}), board: p => p.documents[0], defsOf: () => defsT};
  assert.throws(() => TH.headless({include_pdn: false, spice_losses: {losses: "bad"}}, hostT), /array/i);
  assert.throws(() => TH.headless({include_pdn: false, spice_losses: [{ref: "Q1", powerW: -2}]}, hostT), /invalid power/i);

  const setupT = TH.normalize({power: {Q1: 0.75}, includePDN: false});
  const mixedLosses = {
    window: {startS: 1e-3, endS: 2e-3},
    losses: [{ref: "q1", powerW: 2.5}, {ref: "Q2", powerW: 9.0}, {ref: "OTHER_BOARD_U9", powerW: 50.0}]
  };
  const pwSp = TH.powers(docT, defsT, null, setupT, null, {spiceLosses: mixedLosses, spiceOverrides: true});
  assert.equal(pwSp.length, 1);
  assert.equal(pwSp[0].power, 2.5, "non-destructive spiceOverrides overrides setup.power case-insensitively");
  assert.equal(pwSp.spice.count, 1, "only fitted matched Q1 counts");
  assert.equal(pwSp.spice.totalW, 2.5, "spice.totalW excludes DNP Q2 and unmatched OTHER_BOARD_U9");
  assert.deepEqual(pwSp.spice.unmatchedRefs, ["OTHER_BOARD_U9"]);
  assert.deepEqual(pwSp.spice.skippedDnpRefs, ["Q2"]);
  // Clearing SPICE restores untouched setup.power!
  const pwRestored = TH.powers(docT, defsT, null, setupT, null, {});
  assert.equal(pwRestored[0].power, 0.75, "manual setup.power preserved after clearing SPICE");
  log("Power-electronics adversarial: missing-V/NaN, A-device node collision/t0/active-low/validation, Thermal SPICE strictness & non-destructive restore verified");
}

log("power-electronics: ok");
