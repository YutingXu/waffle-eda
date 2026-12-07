"use strict";
// Item 16: Advanced SPICE analyses (.temp, .step, .noise, .four, .meas, Monte Carlo, S/W/K/.func)
// and sandboxed MEMFS-only ngspice-wasm adapter.
// node tests/analysis/spice-advanced.cjs
const assert = require("node:assert/strict");
const S = require("../../extensions/spice/spice.js");
const X = require("../../extensions/spice/export.js");
const Wasm = require("../../extensions/spice/ngspice-wasm.js");

const KB = 1.380649e-23, QE = 1.602176634e-19;
function near(name, got, want, tol = 1e-4, abs = 0) {
  const err = want === 0 ? Math.abs(got) : Math.abs(got - want) / Math.abs(want);
  assert.ok(Number.isFinite(got) && err <= (want === 0 ? abs : tol),
    name + ": got " + got + ", want " + want + " (err " + (Number.isFinite(err) ? err.toExponential(2) : err) + ")");
}

// ------------------------------------------------------------------ 1. .temp
{
  // Resistor with TC1 = 1000 ppm/°C at T = 127 °C (ΔT = 100 °C -> +10% R).
  const r = S.simulate("temp R\n.temp 127\nV1 in 0 10\nR1 in out 1k tc1=1m\nR2 out 0 1k\n.op");
  assert.equal(r.temp, 127);
  near("temp R1 tc1 +10%", r.nodes.out, 10 * 1000 / (1100 + 1000), 1e-9);

  // B-source reads env.temp accurately.
  const b = S.simulate("temp B\n.temp 85\nB1 out 0 V=temp*10m\nR1 out 0 1k\n.op");
  near("B-source env.temp", b.nodes.out, 0.85, 1e-9);

  // Diode forward voltage decreases with temperature (~ -2 mV/°C for Si).
  const dCold = S.simulate("diode cold\n.temp -40\nI1 0 a 1m\nD1 a 0 dm\n.model dm D(IS=1e-14 N=1 EG=1.11 XTI=3)\n.op");
  const dHot = S.simulate("diode hot\n.temp 85\nI1 0 a 1m\nD1 a 0 dm\n.model dm D(IS=1e-14 N=1 EG=1.11 XTI=3)\n.op");
  assert.ok(dCold.nodes.a > dHot.nodes.a + 0.15, "diode Vf drops significantly from -40°C to 85°C");

  // Multi-value .temp sweep.
  const sw = S.simulate("temp sweep\n.temp -40 27 85\nB1 out 0 V=temp\nR1 out 0 1k\n.op");
  assert.equal(sw.stepped, true);
  assert.equal(sw.steps.length, 3);
  assert.deepEqual(sw.steps.map(s => s.temp), [-40, 27, 85]);
  near("step 0 temp", sw.steps[0].result.nodes.out, -40, 1e-9);
  near("step 2 temp", sw.steps[2].result.nodes.out, 85, 1e-9);
}

// ------------------------------------------------------------------ 2. .step + .param + .func + subckt PARAMS
{
  const r = S.simulate([
    "* .step param + .func",
    ".func scale(x, k) = x * k",
    ".param Rtop=1k",
    ".step param Rtop list 1k 3k 9k",
    "V1 in 0 10",
    "R1 in out {scale(Rtop, 1)}",
    "R2 out 0 1k",
    ".op",
    ".meas op vout find v(out)",
    ".end"
  ].join("\n"));
  assert.equal(r.steps.length, 3);
  near("step 1k", r.steps[0].result.nodes.out, 5.0, 1e-8);
  near("step 3k", r.steps[1].result.nodes.out, 2.5, 1e-8);
  near("step 9k", r.steps[2].result.nodes.out, 1.0, 1e-8);
  near("step .meas", r.steps[1].measures[0].value, 2.5, 1e-8);

  // Nested 2D .step sweep (2 × 3 = 6 runs).
  const n2 = S.simulate([
    "* nested step",
    ".param R1v=1k",
    ".step param R1v list 1k 3k",
    ".step V1 4 8 2",
    "V1 in 0 5",
    "R1 in out {R1v}",
    "R2 out 0 1k",
    ".op"
  ].join("\n"));
  assert.equal(n2.steps.length, 6);
  near("nested (3k, 8V)", n2.steps[5].result.nodes.out, 2.0, 1e-8);

  // Subcircuit PARAMS default & override.
  const sub = S.simulate([
    "* subckt params",
    ".subckt DIV a b PARAMS: ratio=2",
    "R1 a b {ratio*1k}",
    "R2 b 0 1k",
    ".ends",
    "V1 in 0 10",
    "X1 in out1 DIV",
    "X2 in out2 DIV ratio=4",
    ".op"
  ].join("\n"));
  near("subckt default ratio=2", sub.nodes.out1, 10 / 3, 1e-8);
  near("subckt override ratio=4", sub.nodes.out2, 2.0, 1e-8);
}

// ------------------------------------------------------------------ 3. .noise
{
  // Pure resistor Johnson-Nyquist thermal noise: sqrt(4*k*T*R) at 27°C (300.15 K).
  const R = 10e3, TK = 300.15;
  const expectedDensity = Math.sqrt(4 * KB * TK * R);
  const rn = S.simulate("resistor noise\nV1 in 0 AC 1\nR1 in out 10k\n.noise v(out) V1 dec 10 1 100k\n.end");
  assert.equal(rn.type, "noise");
  near("10k thermal density at 1kHz", rn.onoise_spectrum[Math.floor(rn.x.length / 2)], expectedDensity, 1e-6);
  near("10k integrated noise 1Hz..100kHz", rn.onoise_total, expectedDensity * Math.sqrt(100e3 - 1), 1e-3);
  assert.equal(rn.contributors[0].name, "R1");
  near("R1 share = 100%", rn.contributors[0].share, 1.0, 1e-6);

  // RC low-pass filter integrated noise = sqrt(k*T/C) over wide bandwidth!
  const C = 100e-9;
  const rcn = S.simulate("RC kT/C noise\nV1 in 0 AC 1\nR1 in out 1k\nC1 out 0 100n\n.noise v(out) V1 dec 40 1 10meg\n.end");
  near("RC integrated noise = sqrt(kT/C)", rcn.onoise_total, Math.sqrt(KB * TK / C), 2e-2);

  // Diode shot noise: I_d = 1 mA through noiseless bias resistor -> S_i = 2*q*I_d.
  // Output across small signal dynamic r_d = VT/Id in parallel with Rload=100k -> Vn ≈ sqrt(2*q*Id) * r_d.
  const dn = S.simulate("diode shot\nI1 0 a DC 1m AC 1\nD1 a 0 dm\n.model dm D(IS=1e-14 N=1)\n.noise v(a) I1 lin 5 1k 10k\n.end");
  const rd = S.VT / 1e-3;
  near("diode shot noise density", dn.onoise_spectrum[0], Math.sqrt(2 * QE * 1e-3) * rd, 2e-3);
}

// ------------------------------------------------------------------ 4. .four
{
  // Fundamental 1 kHz (1 V) + 3rd harmonic 3 kHz (0.1 V) + DC 0.5 V -> THD = 10.0%.
  const f = S.simulate([
    "* fourier test",
    "V1 a 0 SIN(0.5 1.0 1k)",
    "V2 out a SIN(0 0.1 3k)",
    "R1 out 0 1k",
    ".tran 5u 2m",
    ".four 1k v(out)",
    ".end"
  ].join("\n"));
  assert.equal(f.fourier.length, 1);
  const f0 = f.fourier[0];
  near(".four DC", f0.dc, 0.5, 1e-3);
  near(".four fundamental mag", f0.harmonics[0].mag, 1.0, 2e-3);
  near(".four 2nd harmonic ~ 0", f0.harmonics[1].mag, 0, 0, 5e-3);
  near(".four 3rd harmonic mag", f0.harmonics[2].mag, 0.1, 3e-3);
  near(".four THD = 10%", f0.thd, 10.0, 2e-2);
}

// ------------------------------------------------------------------ 5. .meas
{
  // RC step (R=1k, C=1u -> tau=1ms): 10%-90% rise time = tau * ln(9) = 2.19722 ms.
  const m = S.simulate([
    "* meas RC step",
    "V1 in 0 PULSE(0 1 0 1n 1n 10m 20m)",
    "R1 in out 1k",
    "C1 out 0 1u",
    ".tran 10u 8m",
    ".meas tran vmax max v(out)",
    ".meas tran vmin min v(out)",
    ".meas tran vpp pp v(out)",
    ".meas tran v_tau find v(out) at=1m",
    ".meas tran t_half when v(out)=0.5 rise=1",
    ".meas tran t_rise trig v(out) val=0.1 rise=1 targ v(out) val=0.9 rise=1",
    ".meas tran ratio param='t_rise / t_half'",
    ".end"
  ].join("\n"));
  const by = Object.fromEntries(m.measures.map(x => [x.name, x]));
  assert.ok(m.measures.every(x => x.ok), "all .meas succeeded: " + JSON.stringify(m.measures));
  near(".meas max", by.vmax.value, 1 - Math.exp(-8), 1e-3);
  near(".meas min", by.vmin.value, 0, 0, 1e-3);
  near(".meas pp", by.vpp.value, 1 - Math.exp(-8), 1e-3);
  near(".meas find at=1ms", by.v_tau.value, 1 - Math.exp(-1), 2e-3);
  near(".meas when v=0.5", by.t_half.value, 1e-3 * Math.LN2, 3e-3);
  near(".meas trig/targ 10%-90% rise time", by.t_rise.value, 1e-3 * Math.log(9), 3e-3);
  near(".meas param ratio", by.ratio.value, Math.log(9) / Math.LN2, 5e-3);

  // AC -3 dB corner measurement + RMS on sine wave.
  const acm = S.simulate([
    "* ac meas",
    "V1 in 0 AC 1",
    "R1 in out 1k",
    "C1 out 0 1u",
    ".ac dec 50 1 100k",
    ".meas ac f3db when db(v(out))=-3.0103",
    ".end"
  ].join("\n"));
  near("AC -3dB frequency", acm.measures[0].value, 1 / (2 * Math.PI * 1e-3), 5e-3);

  const rmsm = S.simulate([
    "* sine rms",
    "V1 out 0 SIN(0 2 1k)",
    "R1 out 0 1k",
    ".tran 5u 2m",
    ".meas tran vrms rms v(out) from=1m to=2m",
    ".meas tran vavg avg v(out) from=1m to=2m",
    ".end"
  ].join("\n"));
  near("sine RMS = 2/sqrt(2)", rmsm.measures[0].value, Math.SQRT2, 5e-3);
  near("sine AVG = 0", rmsm.measures[1].value, 0, 0, 5e-3);
}

// ------------------------------------------------------------------ 6. Monte Carlo (deterministic + BOM tolerance)
{
  const deck = [
    "* MC divider",
    ".param r1={mc(10k, 0.05)}",
    ".param r2={mc(10k, 0.05)}",
    "V1 in 0 10",
    "R1 in out {r1}",
    "R2 out 0 {r2}",
    ".op",
    ".meas op vout find v(out)",
    ".end"
  ].join("\n");
  const mc1 = S.simulate(deck, {type: "op"}, {monteCarlo: {runs: 40, seed: 42, distribution: "gaussian"}});
  const mc2 = S.simulate(deck, {type: "op"}, {monteCarlo: {runs: 40, seed: 42, distribution: "gaussian"}});
  assert.equal(mc1.monteCarlo.runs, 40);
  assert.deepEqual(mc1.monteCarlo.measures.vout.values, mc2.monteCarlo.measures.vout.values, "same seed reproduces exact MC samples");
  const st = mc1.monteCarlo.measures.vout;
  assert.ok(st.std > 0.02 && st.std < 0.25, "Gaussian spread around 5 V: std=" + st.std);
  near("MC mean ~ 5V", st.mean, 5.0, 0.03);
  assert.ok(st.min >= 4.5 && st.max <= 5.5, "truncated 3σ stays within ±5% divider bounds");
  assert.ok(st.histogram.length >= 4);

  // BOM Tolerance extraction + partTolerances perturbation.
  assert.equal(X.toleranceOf({Tolerance: "1%"}, "10k"), 0.01);
  assert.equal(X.toleranceOf({}, "10k ±5%"), 0.05);
  const bomMc = S.simulate("bom tol\nV1 in 0 10\nR1 in out 10k\nR2 out 0 10k\n.op\n.meas op vout find v(out)\n.end",
    {type: "op"}, {monteCarlo: {runs: 25, seed: 7, distribution: "uniform"}, partTolerances: {r1: 0.1, r2: 0.1}});
  assert.ok(bomMc.monteCarlo.measures.vout.std > 0.05, "partTolerances perturbs R1/R2");
}

// ------------------------------------------------------------------ 7. S/W switches & K coupled inductors
{
  const sw = S.simulate([
    "* voltage switch",
    "V1 in 0 10",
    "Vc ctrl 0 5",
    "S1 in out ctrl 0 SWMOD",
    "R1 out 0 100",
    ".model SWMOD SW(RON=1 ROFF=1G VT=2.5 VH=0.1)",
    ".op"
  ].join("\n"));
  near("switch closed V(out)", sw.nodes.out, 10 * 100 / 101, 1e-4);

  const swOff = S.simulate([
    "* voltage switch off",
    "V1 in 0 10",
    "Vc ctrl 0 0",
    "S1 in out ctrl 0 SWMOD",
    "R1 out 0 100",
    ".model SWMOD SW(RON=1 ROFF=1G VT=2.5 VH=0.1)",
    ".op"
  ].join("\n"));
  near("switch open V(out) ~ 0", swOff.nodes.out, 0, 0, 1e-4);

  // Coupled inductors 1:2 step-up transformer (L1=1mH, L2=4mH, k=0.9999 -> V2/V1 ≈ 2).
  const xf = S.simulate([
    "* coupled inductors",
    "V1 in 0 AC 1",
    "R1 in p 0.1",
    "L1 p 0 1m",
    "L2 s 0 4m",
    "K1 L1 L2 0.9999",
    "R2 s 0 100k",
    ".ac lin 1 10k 10k"
  ].join("\n"));
  near("1:2 transformer AC gain", S.mag(S.signal(xf, "s"))[0], 2.0, 2e-3);
}

// ------------------------------------------------------------------ 8. ngspice-wasm MEMFS adapter
(async () => {
  // Sanitizer strips .control, .include, .lib, shell, codemodel, osdi.
  const dirty = [
    "* untrusted",
    ".include /etc/passwd",
    ".lib /tmp/evil.lib",
    ".control",
    "shell rm -rf /",
    ".endc",
    "codemodel foo.cm",
    "V1 in 0 5",
    "R1 in out 1k",
    "R2 out 0 1k",
    ".end"
  ].join("\n");
  const {deck, stripped} = Wasm.buildBatchDeck(dirty, {type: "op"});
  assert.ok(!/passwd|evil|shell|codemodel|\.control/i.test(deck), "sanitized deck has no forbidden cards");
  assert.ok(stripped.length >= 4, "reported stripped cards");

  // Stdout .meas & .four parsers.
  const ms = Wasm.parseMeasures("Doing analysis\nvmax = 3.2981e+00\nt_rise = 2.19e-03\n");
  assert.equal(ms.length, 2);
  near("parsed ngspice .meas", ms[0].value, 3.2981, 1e-6);
  const fs = Wasm.parseFourier("Fourier analysis for v(out):\n  DC component: 0.500\n  Total Harmonic Distortion: 10.02 %\n  1 1000 1.00 0.0 1.00 0.0\n  3 3000 0.10 0.0 0.10 0.0\n");
  assert.equal(fs.length, 1);
  near("parsed ngspice .four THD", fs[0].thd, 10.02, 1e-6);
  assert.equal(fs[0].harmonics.length, 2);

  // Without ngspice.wasm asset, available() is false and run() gives actionable NGSPICE_WASM_UNAVAILABLE error.
  Wasm.resetCache();
  assert.equal(await Wasm.available({assets: {read: async () => null}}), false);
  await assert.rejects(() => Wasm.run({assets: {read: async () => null}}, "t\nV1 a 0 1\nR1 a 0 1k\n.op", {type: "op"}, {}),
    e => e.code === "NGSPICE_WASM_UNAVAILABLE" && /build-ngspice-wasm\.sh/.test(e.message));

  // With injected MEMFS mock runtime, executes end-to-end and parses binary/ascii raw + stdout measures.
  const asciiRaw = [
    "Title: test", "Plotname: Operating Point", "Flags: real", "No. Variables: 2", "No. Points: 1",
    "Variables:", "\t0\tv(out)\tvoltage", "\t1\ti(v1)\tcurrent",
    "Values:", " 0\t2.5", "\t-0.0025", ""
  ].join("\n");
  const mockRes = await Wasm.run({}, dirty, {type: "op"}, {}, {
    runtimeFactory: async () => ({
      async runBatch(deckText) {
        assert.ok(!/passwd|shell/i.test(deckText));
        return {exitCode: 0, stdout: "vout = 2.5\n", stderr: "", rawBytes: new TextEncoder().encode(asciiRaw)};
      }
    })
  });
  assert.equal(mockRes.engine, "ngspice-wasm");
  near("mock WASM V(out)", mockRes.nodes.out, 2.5, 1e-9);
  near("mock WASM .meas", mockRes.measures[0].value, 2.5, 1e-9);

  // ------------------------------------------------------------------ 9. Worst-case Monte Carlo on ratio voltage divider
  {
    const wcDeck = [
      "* worst-case voltage divider",
      ".param R1v={mc(10k, 0.1)} R2v={mc(10k, 0.1)}",
      "V1 in 0 10",
      "R1 in out {R1v}",
      "R2 out 0 {R2v}",
      ".op"
    ].join("\n");
    const wcRes = S.simulate(wcDeck, {type: "op"}, {monteCarlo: {distribution: "worstcase", runs: 4, seed: 1}});
    const outs = wcRes.monteCarlo.samples.map(s => s.result.nodes.out);
    const minOut = Math.min(...outs), maxOut = Math.max(...outs);
    assert.ok(minOut < 4.6 && maxOut > 5.4, "worst-case divider (.param mc) hits both asymmetric corners (got min=" + minOut + ", max=" + maxOut + ")");
    near("worst-case divider min corner 10*9/20", minOut, 4.5, 1e-6);
    near("worst-case divider max corner 10*11/20", maxOut, 5.5, 1e-6);

    // Also verify component-level partTolerances worst-case on ratio divider!
    const wcTolDeck = "* worst-case partTolerances divider\nV1 in 0 10\nR1 in out 10k\nR2 out 0 10k\n.op";
    const wcTol = S.simulate(wcTolDeck, {type: "op"}, {
      partTolerances: {R1: 0.1, R2: 0.1},
      monteCarlo: {distribution: "worstcase", runs: 4, seed: 1}
    });
    const tolOuts = wcTol.monteCarlo.samples.map(s => s.result.nodes.out);
    near("worst-case partTolerances min corner", Math.min(...tolOuts), 4.5, 1e-6);
    near("worst-case partTolerances max corner", Math.max(...tolOuts), 5.5, 1e-6);
  }

  // ------------------------------------------------------------------ 10. spice.simulate honors args.directives
  {
    const extMain = require("../../extensions/spice/main.js");
    const cmds = new Map();
    const fakeApi = {
      commands: {register: (id, fn) => cmds.set(id, fn)},
      ui: {registerPanel: () => {}, showPanel: async () => {}, updatePanel: async () => {}, setOverlay: async () => {}, locate: async () => {}},
      events: {on: () => {}},
      project: {get: async () => ({name: "Directives Test", documents: [], library: []})},
      documents: {active: async () => null, activate: async () => {}},
      selection: {get: async () => []},
      simulation: {get: async () => ({version: 2, benches: [], models: {}}), model: async () => null},
      assets: {read: async () => null},
      external: {status: async () => ({})}
    };
    extMain.activate(fakeApi, {subscriptions: []});
    const simCmd = cmds.get("spice.simulate");
    assert.ok(simCmd, "spice.simulate command registered");
    const out = await simCmd({
      analysis: "op",
      netlist: "* dir test\nV1 in 0 10\nR1 in out {Rtop}\nR2 out 0 10k\n.op\n.end",
      directives: [".param Rtop=30k", ".meas op v_out FIND V(out) AT=0"]
    });
    near("spice.simulate injects args.directives .param", out.nodes.out, 2.5, 1e-6);
    assert.ok(out.netlist.includes(".param Rtop=30k"), "injected directive appears in netlist");
  }
  assert.ok(mockRes.warnings.some(w => /Stripped/.test(w)));

  // ------------------------------------------------------------------ 11. .func defined AFTER B source (top-level & .subckt)
  {
    const lateFuncDeck = [
      "* .func defined after B card",
      "V1 in 0 3",
      "B1 out 0 V={double_plus(V(in), 1.5)}",
      "X1 in subout GAIN2",
      "R1 out 0 1k",
      "R2 subout 0 1k",
      ".subckt GAIN2 a b",
      "Bsub b 0 V={double_plus(V(a), 0)}",
      ".ends GAIN2",
      ".func double_plus(x, y) = 2*x + y",
      ".op"
    ].join("\n");
    const r = S.simulate(lateFuncDeck, {type: "op"});
    near("late .func top-level B", r.nodes.out, 7.5, 1e-9);
    near("late .func inside .subckt B", r.nodes.subout, 6.0, 1e-9);
  }

  // ------------------------------------------------------------------ 12. No circular references in .step and Monte Carlo results
  {
    const stepDeck = "* step json\n.param Rval=1k\nV1 in 0 10\nR1 in out {Rval}\nR2 out 0 1k\n.step param Rval list 1k 3k\n.op";
    const sr = S.simulate(stepDeck, {type: "op"});
    assert.doesNotThrow(() => JSON.stringify(sr), ".step result must serialize cleanly to JSON (no self-cycle)");
    assert.doesNotThrow(() => structuredClone(sr), ".step result must structuredClone cleanly");
    assert.notEqual(sr.steps[0].result, sr, "steps[0].result must not self-reference primary");

    const mcDeck = "* mc json\n.param Rval={mc(1k, 0.05)}\nV1 in 0 10\nR1 in out {Rval}\nR2 out 0 1k\n.op";
    const mr = S.simulate(mcDeck, {type: "op"}, {monteCarlo: {distribution: "gaussian", runs: 5, seed: 7}});
    assert.doesNotThrow(() => JSON.stringify(mr), "MC result must serialize cleanly to JSON (no self-cycle)");
    assert.doesNotThrow(() => structuredClone(mr), "MC result must structuredClone cleanly");
    assert.notEqual(mr.monteCarlo.samples[0].result, mr, "samples[0].result must not self-reference primary");
    assert.notEqual(mr.steps[0].result, mr, "MC steps[0].result must not self-reference primary");
  }

  // ------------------------------------------------------------------ 13. .meas compound db() diff, .meas op temp, and large-array max/min/pp
  {
    const acMeasDeck = [
      "* compound db() diff in .meas ac",
      "V1 in 0 AC 2",
      "R1 in out 1k",
      "R2 out 0 1k",
      ".ac dec 5 100 1k",
      ".meas ac gain_db FIND db(v(out)) - db(v(in)) AT=100"
    ].join("\n");
    const ar = S.simulate(acMeasDeck);
    const gm = ar.measures.find(m => m.name === "gain_db");
    assert.ok(gm && gm.ok, "compound db(v(out)) - db(v(in)) .meas succeeds: " + (gm?.error || ""));
    near("compound db diff -6.02 dB", gm.value, 20 * Math.log10(0.5), 1e-4);

    const opTempDeck = "* .meas op temp\nV1 in 0 1\nR1 in 0 1k\n.temp 85\n.op\n.meas op t_read FIND temp";
    const or = S.simulate(opTempDeck);
    const tm = or.measures.find(m => m.name === "t_read");
    assert.ok(tm && tm.ok, ".meas op temp succeeds");
    near(".meas op sees .temp 85", tm.value, 85, 1e-9);

    // Large array (> 150k samples) must not throw RangeError in max/min/pp.
    const bigN = 160000;
    const xs = new Array(bigN), ys = new Array(bigN);
    for (let i = 0; i < bigN; i++) { xs[i] = i * 1e-6; ys[i] = Math.sin(i * 0.01) * 5; }
    const bigRes = {type: "tran", x: xs, signals: [{name: "v(out)", kind: "v", re: ys}]};
    const bigDeck = {measures: [
      {analysis: "tran", name: "vmax", spec: "MAX v(out)"},
      {analysis: "tran", name: "vmin", spec: "MIN v(out)"},
      {analysis: "tran", name: "vpp", spec: "PP v(out)"}
    ], funcs: {}};
    const bigMeas = S.evaluateMeasures(bigRes, bigDeck, {});
    assert.ok(bigMeas.every(m => m.ok), "large-array .meas max/min/pp must not overflow call stack");
    near("large-array vpp ~ 10", bigMeas.find(m => m.name === "vpp").value, 10, 1e-3);
  }

  // ------------------------------------------------------------------ 14. .step PRNG detection for wc() and inline element {mc(...)}
  {
    const wcStepDeck = [
      "* .step with inline element {mc(...)} and wc()",
      "V1 in 0 10",
      "R1 in out {mc(1k, 0.2)}",
      "R2 out 0 {wc(1k, 0.2)}",
      ".step param run 1 6 1",
      ".op"
    ].join("\n");
    const wr = S.simulate(wcStepDeck, {type: "op"});
    const outs = wr.steps.map(s => s.result.nodes.out);
    const uniq = new Set(outs.map(v => v.toFixed(6)));
    assert.ok(uniq.size >= 3, ".step with inline {mc()} and {wc()} must activate PRNG across runs (got " + uniq.size + " distinct values)");
  }

  // ------------------------------------------------------------------ 15. Bench save/load preserves 6D fields + .noise CSV export
  {
    const extMain = require("../../extensions/spice/main.js");
    const cmds = new Map();
    let storedBenches = [];
    const exports = [];
    const fakeApi = {
      commands: {register: (id, fn) => cmds.set(id, fn)},
      ui: {
        registerPanel: () => {},
        setPanel: async () => {},
        showPanel: async () => {},
        updatePanel: async () => {},
        setOverlay: async () => {},
        locate: async () => {},
        decorations: {set: async () => {}, clear: async () => {}}
      },
      events: {on: () => {}},
      project: {
        info: async () => ({name: "Bench6D", documents: [{id: "doc1", kind: "schematic"}]}),
        netlist: async () => ({
          components: [
            {id: "v1", ref: "V1", value: "DC 1 AC 1", sheet: "doc1", pins: [{number: "1", name: "+", net: "IN"}, {number: "2", name: "-", net: "GND"}]},
            {id: "r1", ref: "R1", value: "1k", sheet: "doc1", pins: [{number: "1", name: "1", net: "IN"}, {number: "2", name: "2", net: "OUT"}]},
            {id: "r2", ref: "R2", value: "1k", sheet: "doc1", pins: [{number: "1", name: "1", net: "OUT"}, {number: "2", name: "2", net: "GND"}]}
          ]
        })
      },
      items: {list: async () => [
        {id: "v1", ref: "V1", value: "DC 1 AC 1", def: "d-v"},
        {id: "r1", ref: "R1", value: "1k", def: "d-r"},
        {id: "r2", ref: "R2", value: "1k", def: "d-r"}
      ]},
      defs: {list: async () => [{id: "d-v", name: "V"}, {id: "d-r", name: "R"}]},
      documents: {active: async () => ({id: "doc1"}), activate: async () => {}},
      selection: {get: async () => []},
      simulation: {get: async () => ({version: 2, benches: storedBenches, models: []}), model: async () => null},
      proposals: {propose: async (edits) => { storedBenches = edits[0].value; return {applied: true}; }},
      files: {export: async (name, data) => { exports.push({name, data}); return name; }},
      assets: {read: async () => null},
      external: {status: async () => ({})}
    };
    extMain.activate(fakeApi, {subscriptions: []});
    await cmds.get("spice.analysis")("noise");
    await cmds.get("spice.saveBench")({
      name: "Noise6D", outPos: "OUT", outNeg: "0", source: "V1", sweep: "dec", points: 5, fstart: "100", fstop: "10k",
      temp: "85", stepCard: ".step param k list 1 2", measCards: ".meas op v1 FIND v(out)",
      mcMode: "uniform", mcRuns: 12, mcSeed: 42
    });
    assert.equal(storedBenches.length, 1);
    const saved = storedBenches[0];
    assert.equal(saved.temp, "85");
    assert.equal(saved.stepCard, ".step param k list 1 2");
    assert.equal(saved.measCards, ".meas op v1 FIND v(out)");
    assert.equal(saved.mcMode, "uniform");
    assert.equal(saved.mcRuns, 12);
    assert.equal(saved.mcSeed, 42);

    // Reload in a fresh activation and verify all 6D fields survive + .noise CSV export has columns!
    const cmds2 = new Map();
    const fakeApi2 = {...fakeApi, commands: {register: (id, fn) => cmds2.set(id, fn)}};
    extMain.activate(fakeApi2, {subscriptions: []});
    // Clear step/mc for a single clean noise run, then export CSV.
    storedBenches[0] = {...saved, stepCard: "", mcMode: "off"};
    await cmds2.get("spice.run")();
    await cmds2.get("spice.exportCsv")();
    const csvExp = exports.find(x => x.name === "simulation-noise.csv");
    assert.ok(csvExp, "noise CSV exported as simulation-noise.csv");
    const csvLines = csvExp.data.trim().split("\n");
    assert.ok(csvLines[0].includes("onoise_spectrum") && csvLines[0].includes("inoise_spectrum") && csvLines[0].includes("gain"),
      "noise CSV header includes noise spectrum and gain columns: " + csvLines[0]);
    assert.ok(csvLines.length > 5 && csvLines[1].split(",").length === 4, "noise CSV has 4 data columns per row");
  }

  console.log("spice-advanced tests passed");
})().catch(e => { console.error(e); process.exit(1); });
