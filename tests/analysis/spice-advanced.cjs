"use strict";
// Item 16: Advanced SPICE analyses (.temp, .step, .noise, .four, .meas, Monte Carlo, S/W/K/.func)
// and sandboxed MEMFS-only ngspice-wasm adapter.  node tests/analysis/spice-advanced.cjs
const assert = require("node:assert/strict");
const {near, divDeck} = require("./support/spice-helpers.cjs");
const S = require("../../extensions/spice/spice.js"), X = require("../../extensions/spice/export.js");
const Wasm = require("../../extensions/spice/ngspice-wasm.js"), Raw = require("../../extensions/spice/raw.js"), Ext = require("../../extensions/spice/external.js");
const KB = 1.380649e-23, QE = 1.602176634e-19;
const assertSerializable = (res, label) => {
  assert.doesNotThrow(() => JSON.stringify(res), label + " JSON");
  assert.doesNotThrow(() => structuredClone(res), label + " clone");
  if (res.steps) assert.notEqual(res.steps[0].result, res, label + " steps no self-cycle");
  if (res.monteCarlo) assert.notEqual(res.monteCarlo.samples[0].result, res, label + " MC no self-cycle");
};

// ------------------------------------------------------------------ 1. .temp
{
  const r = S.simulate(divDeck("1k tc1=1m", "1k", ".temp 127\n.meas op t_read FIND temp"));
  assert.equal(r.temp, 127); near("temp R1 tc1 +10%", r.nodes.out, 10 * 1000 / 2100, 1e-9);
  const tm = r.measures.find(m => m.name === "t_read"); assert.ok(tm?.ok); near(".meas op sees .temp 127", tm.value, 127, 1e-9);
  const dSw = S.simulate("diode temp\n.temp -40 85\nI1 0 a 1m\nD1 a 0 dm\n.model dm D(IS=1e-14 N=1 EG=1.11 XTI=3)\n.op");
  assert.ok(dSw.steps[0].result.nodes.a > dSw.steps[1].result.nodes.a + 0.15);
  const sw = S.simulate("temp sweep\n.temp -40 27 85\nB1 out 0 V=temp*10m\nR1 out 0 1k\n.op");
  assert.equal(sw.stepped, true); assert.deepEqual(sw.steps.map(s => s.temp), [-40, 27, 85]);
  for (const [i, v] of [[-40, -0.4], [27, 0.27], [85, 0.85]].entries()) near("temp step " + v[0], sw.steps[i].result.nodes.out, v[1], 1e-9);
}

// ------------------------------------------------------------------ 2. .step + .param + .func + subckt PARAMS
{
  const r = S.simulate(divDeck("{scale(Rtop, 1)}", "1k", ".func scale(x, k) = x * k\n.param Rtop=1k\n.step param Rtop list 1k 3k 9k\n.meas op vout find v(out)"));
  assert.equal(r.steps.length, 3);
  for (const [i, want] of [5.0, 2.5, 1.0].entries()) near("step " + i, r.steps[i].result.nodes.out, want, 1e-8);
  near("step .meas", r.steps[1].measures[0].value, 2.5, 1e-8);
  assertSerializable(r, ".step");
  const n2 = S.simulate("* nested\n.param R1v=1k\n.step param R1v list 1k 3k\n.step V1 4 8 2\nV1 in 0 5\nR1 in out {R1v}\nR2 out 0 1k\n.op");
  assert.equal(n2.steps.length, 6); near("nested (3k, 8V)", n2.steps[5].result.nodes.out, 2.0, 1e-8);
  const sub = S.simulate("* sub\n.subckt DIV a b PARAMS: ratio=2\nR1 a b {ratio*1k}\nR2 b 0 1k\n.ends\nV1 in 0 10\nX1 in out1 DIV\nX2 in out2 DIV ratio=4\n.op");
  near("subckt default ratio=2", sub.nodes.out1, 10 / 3, 1e-8); near("subckt override ratio=4", sub.nodes.out2, 2.0, 1e-8);
  const lf = S.simulate("* late func\nV1 in 0 3\nB1 out 0 V={double_plus(V(in), 1.5)}\nX1 in subout GAIN2\nR1 out 0 1k\nR2 subout 0 1k\n.subckt GAIN2 a b\nBsub b 0 V={double_plus(V(a), 0)}\n.ends GAIN2\n.func double_plus(x, y) = 2*x + y\n.op");
  near("late .func top-level B", lf.nodes.out, 7.5, 1e-9); near("late .func inside .subckt B", lf.nodes.subout, 6.0, 1e-9);
  const wr = S.simulate(divDeck("{mc(1k, 0.2)}", "{wc(1k, 0.2)}", ".step param run 1 6 1"));
  assert.ok(new Set(wr.steps.map(s => s.result.nodes.out.toFixed(6))).size >= 3);
  const fStoch = S.simulate(divDeck("{jitter(1k)}", "1k", ".func jitter(v) = mc(v, 0.2)\n.step param run 1 6 1"));
  assert.ok(new Set(fStoch.steps.map(s => s.result.nodes.out.toFixed(6))).size >= 3);
  const deep = S.simulate("* deep param chain\n.param a={b+1} b={c+1} c={d+1} d={e+1} e={f+1} f=1\nV1 in 0 {a}\nR1 in 0 1k\n.op");
  near("6-deep .param chain", deep.nodes.in, 6, 1e-9);
}

// ------------------------------------------------------------------ 3. .noise & 4. .four
{
  const TK = 300.15, expectedDensity = Math.sqrt(4 * KB * TK * 10e3);
  const rn = S.simulate("resistor noise\nV1 in 0 AC 1\nR1 in out 10k\n.noise v(out) V1 dec 10 1 100k\n.end");
  assert.equal(rn.type, "noise"); assert.equal(rn.contributors[0].name, "R1");
  near("10k thermal density", rn.onoise_spectrum[Math.floor(rn.x.length / 2)], expectedDensity, 1e-6);
  near("10k integrated noise", rn.onoise_total, expectedDensity * Math.sqrt(100e3 - 1), 1e-3);
  near("R1 share = 100%", rn.contributors[0].share, 1.0, 1e-6);
  near("noiseless resistor output noise = 0", S.simulate("noiseless R\nV1 in 0 AC 1\nR1 in out 10k noiseless\n.noise v(out) V1 lin 3 1k 10k\n.end").onoise_total, 0, 0, 1e-18);
  near("RC integrated noise = sqrt(kT/C)", S.simulate("RC kT/C\nV1 in 0 AC 1\nR1 in out 1k\nC1 out 0 100n\n.noise v(out) V1 dec 40 1 10meg\n.end").onoise_total, Math.sqrt(KB * TK / 100e-9), 2e-2);
  near("diode shot noise density", S.simulate("diode shot\nI1 0 a DC 1m AC 1\nD1 a 0 dm\n.model dm D(IS=1e-14 N=1)\n.noise v(a) I1 lin 5 1k 10k\n.end").onoise_spectrum[0], Math.sqrt(2 * QE * 1e-3) * (S.VT / 1e-3), 2e-3);

  const f = S.simulate("* four\nV1 a 0 SIN(0.5 1.0 1k)\nV2 out a SIN(0 0.1 3k)\nR1 out 0 1k\n.tran 5u 2m\n.four 1k v(out)\n.end");
  assert.equal(f.fourier.length, 1); const f0 = f.fourier[0];
  near(".four DC", f0.dc, 0.5, 1e-3); near(".four fundamental", f0.harmonics[0].mag, 1.0, 2e-3);
  near(".four 2nd ~ 0", f0.harmonics[1].mag, 0, 0, 5e-3); near(".four 3rd", f0.harmonics[2].mag, 0.1, 3e-3); near(".four THD = 10%", f0.thd, 10.0, 2e-2);
  assert.match(S.fourier(f, {freq: 0, signals: ["v(out)"]})[0].error, /positive/);
}

// ------------------------------------------------------------------ 5. .meas (tran, ac compound db, rms/avg/integ, failure, large array)
{
  const m = S.simulate("* meas RC\nV1 in 0 PULSE(0 1 0 1n 1n 4m 10m)\nR1 in out 1k\nC1 out 0 1u\n.tran 10u 8m\n.meas tran vmax max v(out)\n.meas tran vmin min v(out)\n.meas tran vpp pp v(out)\n.meas tran v_tau find v(out) at=1m\n.meas tran t_half when v(out)=0.5 rise=1\n.meas tran t_fall when v(out)=0.5 fall=1\n.meas tran t_rise trig v(out) val=0.1 rise=1 targ v(out) val=0.9 rise=1\n.meas tran ratio param='t_rise / t_half'\n.meas tran area integ v(out) from=0 to=1m\n.meas tran never when v(out)=99 rise=1\n.end");
  const by = Object.fromEntries(m.measures.map(x => [x.name, x])), vPeak = 1 - Math.exp(-4);
  assert.equal(by.never.ok, false); assert.ok(m.measures.filter(x => x.name !== "never").every(x => x.ok));
  for (const [k, want, tol, abs] of [["vmax", vPeak, 2e-3], ["vmin", 0, 0, 1e-3], ["vpp", vPeak, 2e-3], ["v_tau", 1 - Math.exp(-1), 2e-3], ["t_half", 1e-3 * Math.LN2, 3e-3], ["t_rise", 1e-3 * Math.log(9), 3e-3], ["ratio", Math.log(9) / Math.LN2, 5e-3], ["area", 1e-3 * Math.exp(-1), 2e-2]])
    near(".meas " + k, by[k].value, want, tol, abs || 0);
  assert.ok(by.t_fall.value > 4e-3 && by.t_fall.value < 5e-3);

  const acBy = Object.fromEntries(S.simulate("* ac meas\nV1 in 0 AC 2\nR1 in out 1k\nC1 out 0 1u\n.ac dec 50 1 100k\n.meas ac f3db when db(v(out))=3.0103\n.meas ac gain_dc FIND db(v(out)) - db(v(in)) AT=1\n.end").measures.map(x => [x.name, x]));
  near("AC -3dB frequency", acBy.f3db.value, 1 / (2 * Math.PI * 1e-3), 5e-3);
  assert.ok(acBy.gain_dc.ok); near("compound db(v(out)) - db(v(in)) at DC", acBy.gain_dc.value, 0, 0, 1e-2);
  const rmsm = S.simulate("* rms\nV1 out 0 SIN(0 2 1k)\nR1 out 0 1k\n.tran 5u 2m\n.meas tran vrms rms v(out) from=1m to=2m\n.meas tran vavg avg v(out) from=1m to=2m\n.end");
  near("sine RMS", rmsm.measures[0].value, Math.SQRT2, 5e-3); near("sine AVG", rmsm.measures[1].value, 0, 0, 5e-3);
  const xs = Array.from({length: 160000}, (_, i) => i * 1e-6), ys = Array.from({length: 160000}, (_, i) => Math.sin(i * 0.01) * 5);
  const bigM = S.evaluateMeasures({type: "tran", x: xs, signals: [{name: "v(out)", kind: "v", re: ys}]}, {measures: ["MAX", "MIN", "PP"].map(op => ({analysis: "tran", name: op, spec: op + " v(out)"})), funcs: {}}, {});
  assert.ok(bigM.every(x => x.ok)); near("large-array vpp", bigM[2].value, 10, 1e-3);
  // Descending DC sweep AVG/RMS/INTEG & flat-target CROSS edge case
  const descM = S.simulate("* desc\nV1 in 0 5\nR1 in 0 1k\n.dc V1 5 1 1\n.meas dc vavg avg v(in)\n.meas dc vint integ v(in)\n.end").measures;
  near("desc dc avg", descM[0].value, 3, 1e-9); near("desc dc integ", descM[1].value, 12, 1e-9);
  const flatM = S.evaluateMeasures({type: "tran", x: [0, 1, 2, 3], signals: [{name: "v(a)", kind: "v", re: [1, 1, 1, 1]}]}, {measures: [{analysis: "tran", name: "c", spec: "when v(a)=1 cross=1"}], funcs: {}}, {});
  assert.equal(flatM[0].ok, false);
}

// ------------------------------------------------------------------ 6. Monte Carlo & 7. S/W/K
{
  const deck = divDeck("{r1}", "{r2}", ".param r1={mc(10k, 0.05)}\n.param r2={mc(10k, 0.05)}\n.meas op vout find v(out)");
  const opts = {monteCarlo: {runs: 40, seed: 42, distribution: "gaussian"}}, mc1 = S.simulate(deck, {type: "op"}, opts), mc2 = S.simulate(deck, {type: "op"}, opts);
  assert.equal(mc1.monteCarlo.runs, 40); assert.deepEqual(mc1.monteCarlo.measures.vout.values, mc2.monteCarlo.measures.vout.values);
  const st = mc1.monteCarlo.measures.vout;
  assert.ok(st.std > 0.02 && st.std < 0.25 && st.min >= 4.5 && st.max <= 5.5 && st.histogram.length >= 4);
  near("MC mean ~ 5V", st.mean, 5.0, 0.03); assertSerializable(mc1, "MC");
  assert.equal(X.toleranceOf({Tolerance: "1%"}, "10k"), 0.01); assert.equal(X.toleranceOf({}, "10k ±5%"), 0.05);
  assert.ok(S.simulate(divDeck("10k", "10k", ".meas op vout find v(out)"), {type: "op"}, {monteCarlo: {runs: 25, seed: 7, distribution: "uniform"}, partTolerances: {r1: 0.1, r2: 0.1}}).monteCarlo.measures.vout.std > 0.05);
  for (const [label, wcDeck, wcOpts] of [[".param mc", divDeck("{R1v}", "{R2v}", ".param R1v={mc(10k, 0.1)} R2v={mc(10k, 0.1)}"), {}], ["partTolerances", divDeck("10k", "10k"), {partTolerances: {R1: 0.1, R2: 0.1}}]]) {
    const outs = S.simulate(wcDeck, {type: "op"}, {...wcOpts, monteCarlo: {distribution: "worstcase", runs: 4, seed: 1}}).monteCarlo.samples.map(s => s.result.nodes.out);
    near("worst-case " + label + " min", Math.min(...outs), 4.5, 1e-6); near("worst-case " + label + " max", Math.max(...outs), 5.5, 1e-6);
  }
  for (const [vc, want, tol, abs] of [[5, 10 * 100 / 101, 1e-4, 0], [0, 0, 0, 1e-4]])
    near("S-switch Vc=" + vc, S.simulate(`* sw\nV1 in 0 10\nVc ctrl 0 ${vc}\nS1 in out ctrl 0 SWMOD\nR1 out 0 100\n.model SWMOD SW(RON=1 ROFF=1G VT=2.5 VH=0.1)\n.op`).nodes.out, want, tol, abs);
  for (const [ic, want, tol, abs] of [["5m", 10 * 100 / 101, 1e-4, 0], ["0", 0, 0, 1e-4]])
    near("W-switch Ic=" + ic, S.simulate(`* csw\nV1 in 0 10\nI1 0 cs ${ic}\nVsense cs 0 0\nW1 in out Vsense CSWMOD\nR1 out 0 100\n.model CSWMOD CSW(RON=1 ROFF=1G IT=2m IH=0.2m)\n.op`).nodes.out, want, tol, abs);
  near("1:2 transformer AC gain", S.mag(S.signal(S.simulate("* xf\nV1 in 0 AC 1\nR1 in p 0.1\nL1 p 0 1m\nL2 s 0 4m\nK1 L1 L2 0.9999\nR2 s 0 100k\n.ac lin 1 10k 10k"), "s"))[0], 2.0, 2e-3);
}

// ------------------------------------------------------------------ 8. ngspice-wasm MEMFS adapter & 9. Extension commands
require("../support/async-suite.cjs")(async () => {
  const dirty = "* untrusted\n.include /etc/passwd\n.lib /tmp/evil.lib\n.control\nshell rm -rf /\n.endc\ncodemodel foo.cm\nV1 in 0 5\nR1 in out 1k\nR2 out 0 1k\n.end";
  const built = Wasm.buildBatchDeck(dirty, {type: "op"}, {temp: 85, compat: "lt"});
  assert.ok(!/passwd|evil|shell|codemodel|\.control/i.test(built.deck) && built.stripped.length >= 4 && built.deck.includes(".temp 85") && built.deck.includes("* ngbehavior=lt"));
  assert.throws(() => Wasm.sanitizeDeck("t\nV1 a 0 1\u0007\n"), /control character/i);
  assert.throws(() => Wasm.buildBatchDeck("t\nV1 a 0 1\n.op", {type: "op"}, {temp: "25\n.control"}), /temperature/i);
  assert.throws(() => Wasm.buildBatchDeck("t\nV1 a 0 1\n", {type: "tran", tstep: "1u\n.control", tstop: "1m"}), /analysis card/i);
  const cont = Wasm.sanitizeDeck("t\n.control\n+ shell id\n.endc\n.include\n+ /etc/passwd\nV1 a 0 1\n.op");
  assert.ok(!/shell|passwd/i.test(cont.lines.join("\n")) && cont.stripped.length >= 2);
  const nr = Raw.parse(new TextEncoder().encode("Title: n\nPlotname: Noise Spectral Density Curves\nFlags: real\nNo. Variables: 3\nNo. Points: 2\nVariables:\n\t0\tfrequency\tfrequency\n\t1\tonoisespectrum\tvoltage\n\t2\tinoisespectrum\tvoltage\nValues:\n 0\t1000\n\t1e-8\n\t2e-8\n1\t2000\n\t1e-8\n\t2e-8\n"), "ngspice", {type: "noise", outPos: "out", source: "V1"});
  assert.deepEqual([nr.type, nr.xName, nr.signals.map(s => s.name)], ["noise", "frequency", ["onoisespectrum", "inoisespectrum"]]);
  near("raw.js noise onoise_total", nr.onoise_total, 1e-8 * Math.sqrt(1000), 1e-9);
  assert.deepEqual([nr.out, nr.source, nr.inputUnit], ["v(out)", "V1", "V"]);
  // external.js deckFor allows .param expressions with spaces/parens, B+.func, noiseless R, 3-inductor K, and rejects bad B cleanly
  const extDecks = [], extApi = {external: {run: async (_e, {files}) => { extDecks.push(files["deck.cir"]); return {exitCode: 0, files: [{name: "deck.raw", bytes: new TextEncoder().encode("Title: t\nPlotname: Operating Point\nFlags: real\nNo. Variables: 1\nNo. Points: 1\nVariables:\n\t0\tv(a)\tvoltage\nValues:\n 0\t1\n")}], stdout: "", stderr: "", durationMs: 1}; }}};
  await Ext.run(extApi, "ngspice", "* ext\n.func dbl(x) = 2*x\n.param r = {1k + 2k} f = sin(0)\nV1 a 0 1\nR1 a 0 {r} noiseless\nB1 b 0 V=dbl(V(a))\nR2 b 0 1k\nL1 c 0 1m\nL2 d 0 1m\nL3 e 0 1m\nK1 L1 L2 L3 0.9\n.op", {type: "op"}, {});
  assert.ok(extDecks.length === 1 && extDecks[0].includes("K1 L1 L2 L3 0.9"));
  await assert.rejects(() => Ext.run(extApi, "ngspice", "* badB\nB1 a 0 V=1+\n.op", {type: "op"}, {}), /Unsupported card: B1/);

  const ms = Wasm.parseMeasures("Doing analysis\nvmax = 3.2981e+00\nt_rise = 2.19e-03\n");
  assert.equal(ms.length, 2); near("parsed ngspice .meas", ms[0].value, 3.2981, 1e-6);
  const fs = Wasm.parseFourier("Fourier analysis for v(out):\n  DC component: 0.500\n  Total Harmonic Distortion: 10.02 %\n  1 1000 1.00 0.0 1.00 0.0\n  3 3000 0.10 0.0 0.10 0.0\n");
  assert.equal(fs.length, 1); assert.equal(fs[0].harmonics.length, 2); near("parsed ngspice .four THD", fs[0].thd, 10.02, 1e-6);

  Wasm.resetCache();
  assert.equal(await Wasm.available({assets: {read: async () => null}}), false);
  await assert.rejects(() => Wasm.run({assets: {read: async () => null}}, "t\nV1 a 0 1\nR1 a 0 1k\n.op", {type: "op"}, {}), e => e.code === "NGSPICE_WASM_UNAVAILABLE" && /build-ngspice-wasm\.sh/.test(e.message));

  const asciiRaw = "Title: test\nPlotname: Operating Point\nFlags: real\nNo. Variables: 2\nNo. Points: 1\nVariables:\n\t0\tv(out)\tvoltage\n\t1\ti(v1)\tcurrent\nValues:\n 0\t2.5\n\t-0.0025\n";
  const mockRes = await Wasm.run({}, dirty, {type: "op"}, {}, {runtimeFactory: async () => ({async runBatch(deckText) { assert.ok(!/passwd|shell/i.test(deckText)); return {exitCode: 0, stdout: "vout = 2.5\n", stderr: "", rawBytes: new TextEncoder().encode(asciiRaw)}; }})});
  assert.equal(mockRes.engine, "ngspice-wasm"); near("mock WASM V(out)", mockRes.nodes.out, 2.5, 1e-9); near("mock WASM .meas", mockRes.measures[0].value, 2.5, 1e-9);
  assert.ok(mockRes.warnings.some(w => /Stripped/.test(w)));
  await assert.rejects(() => Wasm.run({}, "t\nV1 a 0 1\n.op", {type: "op"}, {}, {runtimeFactory: async () => ({runBatch: async () => ({exitCode: 1, stdout: "", stderr: "singular matrix", rawBytes: null})})}), /singular matrix/);

  const extMain = require("../../extensions/spice/main.js"), noopAsync = async () => {};
  const noopProxy = new Proxy({}, {get: (_, k) => k === "decorations" ? {set: noopAsync, clear: noopAsync} : noopAsync});
  let storedBenches = []; const exports = [];
  const boot = () => {
    const cmds = new Map();
    extMain.activate({
      commands: {register: (id, fn) => cmds.set(id, fn)}, ui: noopProxy, events: {on: () => {}},
      project: {get: async () => ({name: "Bench6D", documents: [], library: []}), info: async () => ({name: "Bench6D", documents: [{id: "doc1", kind: "schematic"}]}),
        netlist: async () => ({components: [
          {id: "v1", ref: "V1", value: "DC 1 AC 1", sheet: "doc1", pins: [{number: "1", name: "+", net: "IN"}, {number: "2", name: "-", net: "GND"}]},
          {id: "r1", ref: "R1", value: "1k", sheet: "doc1", pins: [{number: "1", name: "1", net: "IN"}, {number: "2", name: "2", net: "OUT"}]},
          {id: "r2", ref: "R2", value: "1k", sheet: "doc1", pins: [{number: "1", name: "1", net: "OUT"}, {number: "2", name: "2", net: "GND"}]}
        ]})},
      items: {list: async () => [{id: "v1", ref: "V1", value: "DC 1 AC 1", def: "d-v"}, {id: "r1", ref: "R1", value: "1k", def: "d-r"}, {id: "r2", ref: "R2", value: "1k", def: "d-r"}]},
      bom: async () => ({rows: [["V1", false], ["R1", false], ["R2", false]], variant: null}),
      defs: {list: async () => [{id: "d-v", name: "V"}, {id: "d-r", name: "R"}]},
      documents: {active: async () => ({id: "doc1"}), activate: noopAsync}, selection: {get: async () => []},
      simulation: {get: async () => ({version: 2, benches: storedBenches, models: []}), model: async () => null},
      proposals: {propose: async edits => { const e = edits.find(x => x.path?.join(".") === "simulation.benches"); if (e) storedBenches = e.value; return {applied: true}; }},
      files: {export: async (name, data) => { exports.push({name, data}); return name; }}, assets: {read: async () => null}, external: {status: async () => ({})}
    }, {subscriptions: []});
    return cmds;
  };
  const cmds1 = boot(), out = await cmds1.get("spice.simulate")({analysis: "op", netlist: divDeck("{Rtop}", "10k"), directives: [".param Rtop=30k", ".meas op v_out FIND V(out) AT=0"]});
  near("spice.simulate injects args.directives", out.nodes.out, 2.5, 1e-6); assert.ok(out.netlist.includes(".param Rtop=30k"));
  assert.equal(out.measures[0].ok, true); near(".meas op FIND AT=0", out.measures[0].value, 2.5, 1e-6);
  const fields6D = {temp: "85", stepCard: ".step param k list 1 2", measCards: ".meas op v1 FIND v(out)", mcMode: "uniform", mcRuns: 12, mcSeed: 42};
  await cmds1.get("spice.analysis")("noise");
  await cmds1.get("spice.saveBench")({name: "Noise6D", outPos: "OUT", outNeg: "0", source: "V1", sweep: "dec", points: 5, fstart: "100", fstop: "10k", ...fields6D});
  assert.equal(storedBenches.length, 1);
  assert.deepEqual(Object.fromEntries(Object.keys(fields6D).map(k => [k, storedBenches[0][k]])), fields6D);
  const cmds2 = boot(); storedBenches[0] = {...storedBenches[0], stepCard: "", mcMode: "off"};
  await cmds2.get("spice.run")(); await cmds2.get("spice.exportCsv")();
  const csvExp = exports.find(x => x.name === "simulation-noise.csv"); assert.ok(csvExp);
  const csvLines = csvExp.data.trim().split("\n");
  assert.ok(csvLines[0].includes("onoise_spectrum") && csvLines[0].includes("inoise_spectrum") && csvLines[0].includes("gain") && csvLines.length > 5 && csvLines[1].split(",").length === 4);
  console.log("spice-advanced tests passed");
});
