"use strict";
// SPICE Simulation (extensions/spice): solver accuracy against analytic answers, netlist parser,
// schematic → netlist export (parameters, sources, pin roles, variants), and the full extension
// in the extension host in a separate JS realm (panel, probes, cursors, zoom, budgets).
// node tests/analysis/spice.cjs, or scripts/test-jsc.sh spice
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
const {near: nearCheck, solve, pin, comp: mkComp, twoPin, walkPanel} = require("./support/spice-helpers.cjs");
const S = require("../../extensions/spice/spice.js"), X = require("../../extensions/spice/export.js"), EX = require("../../extensions/spice/expr.js"), VT = S.VT;
const rows = [];
const near = (name, got, want, tol, abs = 0) => nearCheck(name, got, want, tol, abs, rows);
const sim = (text, an, o) => S.simulate(text, an, o);
const v = (r, n) => S.signal(r, n).re;
const at = (r, n, t) => S.at(r.x, v(r, n), t);

// ------------------------------------------------------------------ numbers and parsing
for (const [s, want, msg] of [["4.7k", 4700], ["10meg", 1e7], ["2.2uF", 2.2e-6], ["4k7", 4700], ["1r5", 1.5], ["1e-3", 1e-3], ["100p", 1e-10], ["5V", 5], ["1M", 1e-3, "SPICE M is milli"]])
  assert.equal(S.num(s), want, msg);
assert.ok(Number.isNaN(S.num("abc")));
{
  const d = S.parse("title line\nR1 a b\n+ 1k ; trailing comment\n* comment\n.model dm D(IS=1e-15 N=2 mfg=OnSemi)\n.ic v(a)=1, v(b)=2\n.tran 1u 1m\n.end\nR9 junk");
  assert.equal(d.title, "title line"); assert.equal(d.elements.length, 1); assert.deepEqual(d.elements[0].tokens, ["R1", "a", "b", "1k"]);
  assert.equal(d.models.dm.params.is, 1e-15); assert.equal(d.models.dm.params.mfg, undefined); assert.deepEqual(d.ic, {a: 1, b: 2}); assert.equal(d.analyses[0].tstop, 1e-3);
  for (const [fn, re] of [
    [() => S.parse("t\nZ1 a b 1"), /unsupported element Z1/], [() => sim("t\nV1 a 0 1\nV2 a 0 2\n.op"), /singular/],
    [() => sim("t\nV1 a 0 1\nD1 a 0 nomodel\n.op"), /no \.model nomodel/], [() => sim("t\nV1 a 0 1\nR1 a 0 1k\nX1 a 0 MISSING\n.op"), /no \.subckt MISSING/]
  ]) assert.throws(fn, re);
  assert.match(sim("t\nV1 a 0 1\nR1 a 0 1k\nX1 a 0 MISSING\n.op", null, {missing: "skip"}).warnings.join(), /MISSING/);
  assert.match(S.parse("t\n.include x.lib\n").warnings[0], /ignored/);
}

// ------------------------------------------------------------------ .op: linear and controlled sources
{
  const r = sim("divider\nV1 in 0 10\nR1 in out 3k\nR2 out 0 1k\n.op");
  near("divider V(out)", r.nodes.out, 2.5, 1e-8); near("divider I(V1)", r.currents.V1, -2.5e-3, 1e-8);
  const c = sim("controlled\nV1 a 0 1\nR1 a 0 1k\nF1 0 b V1 2\nR2 b 0 1k\nH1 c 0 V1 1k\nR3 c 0 1\nG1 0 d a 0 1m\nR4 d 0 2k\nE1 e 0 a 0 -3\nR5 e 0 1k\n.op");
  near("CCCS F", c.nodes.b, -2, 1e-8); near("CCVS H", c.nodes.c, -1, 1e-8); near("VCCS G", c.nodes.d, 2, 1e-8); near("VCVS E", c.nodes.e, -3, 1e-8);
  near("current source into R", sim("isrc\nI1 0 a 2m\nR1 a 0 1k\n.op").nodes.a, 2, 1e-8);
}

// ------------------------------------------------------------------ B sources (safe expressions, automatic derivatives)
{
  near("B V = V(a)^2 + 1", sim("square\nV1 a 0 2\nB1 b 0 V={V(a)*V(a)+1}\nR1 b 0 1k\n.op").nodes.b, 5, 1e-9);
  near("B I = 1m·tanh(V(a)) into 1k", sim("tanh\nV1 a 0 3\nB1 0 b I=1m*tanh(V(a))\nR1 b 0 1k\n.op").nodes.b, Math.tanh(3), 1e-6);
  near("B V = I(Vs)·1k", sim("sense\nV1 a 0 1\nVs a b 0\nR1 b 0 1k\nB1 c 0 V=I(Vs)*1k\nR2 c 0 1\n.op").nodes.c, 1, 1e-6);
  near("B in a subcircuit with a .param", sim("param\n.param gain=3\n.subckt amp i o\nB1 o 0 V={gain}*V(i)\n.ends\nV1 a 0 1\nX1 a b amp\nR1 b 0 1k\n.op").nodes.b, 3, 1e-9);
  near("B multi-brace {a}*V(i)+{b}", sim("* mb\n.param a=2 b=3\nV1 in 0 1\nB1 out 0 V={a}*V(in)+{b}\nR1 out 0 1k\n.op").nodes.out, 5, 1e-9);
  near("evalParam multi-brace {a}+{b}", EX.evalParam("{a} + {b}", {a: 2, b: 3}), 5, 1e-9);
  near("B raw node names V(3V3)/V(01)/V(IN+)", sim("* raw\nV1 3V3 0 3.3\nV2 01 0 5\nV3 IN+ 0 2.5\nB1 out 0 V=V(3V3)+V(01)+V(IN+)\nR1 out 0 1k\n.op").nodes.out, 10.8, 1e-9);
  for (const [f, want] of [["limit(V(x)+1, 0, 0.5)", 0.5], ["table(V(x), 0, 0, 1, 2)", 0], ["-pwr(V(x)-1, 3)", solve(x => x + Math.pow(x - 1, 3), -2, 2)], ["max(0.3, 0.5*V(x))", 0.3], ["if(V(x) > 10, 1, 0.25)", 0.25], ["sqrt(abs(V(x)))*0 + exp(0)/4", 0.25]])
    near("B " + f, sim("fixed point\nB1 x 0 V={" + f + "}\nR1 x 0 1k\n.op").nodes.x, want, 1e-6, 1e-9);
  const vd = solve(x => 1e-14 * (Math.exp(x / VT) - 1) - (1 - x) / 1e3, 0, 1);
  near("B exponential junction", sim("bdiode\nV1 a 0 1\nR1 a k 1k\nB1 k 0 I=1e-14*(exp(V(k)/" + VT + ")-1)\n.op").nodes.k, vd, 1e-6);
  const q = sim("charge\nV1 a 0 PULSE(0 1 0 1n 1n 1 2)\nR1 a b 1k\nB1 b 0 Q=1u*V(b)\n.tran 10u 3m");
  near("B Q = C·V step at τ", at(q, "b", 1e-3), 1 - Math.exp(-1), 2e-3);
  const qa = sim("charge ac\nV1 a 0 AC 1\nR1 a b 1k\nB1 b 0 Q=1u*V(b)\n.ac lin 1 " + 1 / (2 * Math.PI * 1e-3) + " " + 1 / (2 * Math.PI * 1e-3));
  near("B Q = C·V at fc", S.db(S.signal(qa, "b"))[0], -10 * Math.log10(2), 1e-4);
  const c0 = 1e-6, vk = 2, ic = 1e-3, tt = 2e-3;
  const nl = sim("cv\nI1 0 b " + ic + "\nB1 b 0 Q={" + c0 + "*(V(b)+V(b)*V(b)/(2*" + vk + "))}\n.tran 5u 3m uic");
  near("B nonlinear charge C(V) under constant current", at(nl, "b", tt), vk * (Math.sqrt(1 + 2 * ic * tt / (c0 * vk)) - 1), 2e-3);
  for (const [deck, re] of [
    ["t\nB1 a 0 V=foo(1)\nR1 a 0 1\n.op", /Unknown function foo/], ["t\nB1 a 0 V=1+\nR1 a 0 1\n.op", /ends too early/],
    ["t\nB1 a 0 V=nope*2\nR1 a 0 1\n.op", /Unknown name nope/], ["t\nB1 a 0 V=" + "(".repeat(80) + "1" + ")".repeat(80) + "\nR1 a 0 1\n.op", /nests more than 64/],
    ["t\nB1 a 0 V=I(R1)\nR1 a 0 1\n.op", /must name a voltage source/], ["t\nB1 a 0 X=1\n.op", /B source reads/],
    ["t\nB1 a 0 V=globalThis.x=1\nR1 a 0 1\n.op", /Unexpected|Cannot read|Unknown name/]
  ]) assert.throws(() => sim(deck), re);
}

// ------------------------------------------------------------------ VCVS op-amp & diode
{
  const A = 1e5;
  near("VCVS op-amp non-inverting", sim("noninv\nV1 in 0 1\nE1 out 0 in fb 100k\nRf out fb 9k\nRg fb 0 1k\n.op").nodes.out, 10 / (1 + 10 / A), 1e-6);
  near("VCVS op-amp inverting", sim("inv\nV1 in 0 1\nR1 in m 10k\nR2 m out 47k\nE1 out 0 0 m 100k\n.op").nodes.out, -4.7 / (1 + 5.7 / A), 1e-6);
  near("subcircuit cascade", sim("sub\n.subckt AMP p n o\nE1 o 0 p n 100k\n.ends\nV1 in 0 0.5\nX1 in fb out AMP\nR1 out fb 1k\nR2 fb 0 1k\nX2 out fb2 out2 AMP\nR3 out2 fb2 3k\nR4 fb2 0 1k\n.op").nodes.out2, 0.5 * (2 / (1 + 2 / A)) * (4 / (1 + 4 / A)), 1e-6);

  const IS = 1e-14, R = 1e3, Vs = 5;
  const vd = solve(x => IS * (Math.exp(x / VT) - 1) - (Vs - x) / R, 0, Vs);
  near("diode .op Vd (Shockley)", sim("diode\nV1 in 0 5\nR1 in a 1k\nD1 a 0 dm\n.model dm D(IS=1e-14 N=1)\n.op").nodes.a, vd, 1e-6);
  const vd2 = solve(x => { const i = (Vs - x) / R; return x - (1.8 * VT * Math.log(i / 2.7e-9 + 1) + i * 10); }, 0, Vs);
  near("diode with RS, N", sim("d2\nV1 in 0 5\nR1 in a 1k\nD1 a 0 dm\n.model dm D(IS=2.7n N=1.8 RS=10)\n.op").nodes.a, vd2, 1e-6);
  const vz = solve(x => 5e-3 * Math.exp((x - 5.1) / VT) - 1e-14 * (Math.exp(-x / VT) - 1) - (12 - x) / 1e3, 0, 12);
  near("zener breakdown", sim("zener\nV1 in 0 12\nR1 in k 1k\nD1 0 k dz\n.model dz D(IS=1e-14 BV=5.1 IBV=5m)\n.op").nodes.k, vz, 1e-6);
  const d = sim("iv\nV1 a 0 0\nD1 a 0 dm\n.model dm D(IS=1e-14)\n.dc V1 0 0.8 0.05");
  near("diode .dc at 0.7 V", -S.at(d.x, v(d, "i(V1)"), 0.7), 1e-14 * (Math.exp(0.7 / VT) - 1), 1e-6);
  assert.equal(d.x.length, 17);
  const h = sim("rect\nV1 in 0 SIN(0 5 1k)\nD1 in out dm\nR1 out 0 1k\nC1 out 0 1p\n.model dm D(IS=1e-14)\n.tran 2u 2m");
  near("rectifier peak", Math.max(...v(h, "out")), Vs - vd, 2e-3);
  near("rectifier reverse half", Math.min(...v(h, "out")), 0, 0, 1e-5);
  near("rectifier at 0.25 ms", at(h, "out", 0.25e-3), Vs - vd, 2e-3);
}

// ------------------------------------------------------------------ RC, RL, RLC transients & AC
{
  const rcDeck = "rc\nV1 in 0 PULSE(0 1 0 1n 1n 1 2)\nR1 in out 1k\nC1 out 0 1u\n.tran 10u 5m";
  const r = sim(rcDeck);
  for (const t of [0.1e-3, 1e-3, 2e-3, 5e-3]) near("RC step at " + t * 1e3 + " ms", at(r, "out", t), 1 - Math.exp(-(t - 0.5e-9) / 1e-3), 1e-3);
  near("RC step backward Euler 1 ms", at(sim(rcDeck, {type: "tran", tstep: 10e-6, tstop: 5e-3, method: "be"}), "out", 1e-3), 1 - Math.exp(-1), 5e-3);
  near("RL step current at τ", at(sim("rl\nV1 in 0 PULSE(0 1 0 1n 1n 1 2)\nR1 in a 100\nL1 a 0 10m\n.tran 1u 500u"), "i(L1)", 1e-4), 0.01 * (1 - Math.exp(-1)), 1e-3);
  const a = 20 / (2 * 1e-3), w0 = 1 / Math.sqrt(1e-9), wd = Math.sqrt(w0 * w0 - a * a);
  const vc = t => 1 - Math.exp(-a * t) * (Math.cos(wd * t) + a / wd * Math.sin(wd * t));
  const q = sim("rlc\nV1 in 0 PULSE(0 1 0 1n 1n 1 2)\nR1 in a 20\nL1 a b 1m\nC1 b 0 1u\n.tran 1u 1m");
  for (const t of [0.1e-3, 0.3e-3, 0.6e-3]) near("RLC step at " + t * 1e3 + " ms", at(q, "b", t), vc(t), 3e-3);
  near("LC (UIC) at T/2", at(sim("lc\nL1 a 0 1m\nC1 a 0 1u IC=1\n.tran 0.5u 0.2m uic"), "a", Math.PI * Math.sqrt(1e-9)), -1, 2e-3);
  near("PWL ramp through RC", at(sim("pwl\nV1 in 0 PWL(0 0 1m 1)\nR1 in out 1k\nC1 out 0 0.1u\n.tran 5u 1m"), "out", 1e-3), 1e3 * (1e-3 - 1e-4 * (1 - Math.exp(-10))), 1e-3);
  const s = sim("sin\nV1 in 0 SIN(0 1 1k)\nR1 in out 1k\nC1 out 0 159.155n\n.tran 2u 10m");
  near("RC sine steady-state amplitude", Math.max(...v(s, "out").filter((_, i) => s.x[i] > 8e-3)), 1 / Math.SQRT2, 2e-3);

  const f0 = 1 / (2 * Math.PI * Math.sqrt(1e-9)), rlcAc = "rlc\nV1 in 0 AC 1\nR1 in a 10\nL1 a b 1m\nC1 b 0 1u\n";
  const rAc = sim(rlcAc + ".ac lin 1 " + f0 + " " + f0);
  near("RLC resonance |Vc| = Q", S.mag(S.signal(rAc, "b"))[0], Math.sqrt(1e-3 / 1e-6) / 10, 1e-6);
  near("RLC resonance phase", S.phase(S.signal(rAc, "b"))[0], -90, 1e-6);
  const sweep = sim(rlcAc + ".ac dec 200 1k 30k"), vr = S.mag(S.signal(sweep, "v(in,a)"));
  near("RLC series peak frequency", sweep.x[vr.indexOf(Math.max(...vr))], f0, 6e-3);
  assert.equal(sweep.x[0], 1e3); assert.ok(Math.abs(sweep.x.at(-1) - 30e3) < 1e-6);
  const rc = sim("rc\nV1 in 0 AC 1\nR1 in out 1k\nC1 out 0 1u\n.ac lin 1 159.1549 159.1549");
  near("RC −3 dB point", S.db(S.signal(rc, "out"))[0], -10 * Math.log10(2), 1e-4);
  near("RC phase at fc", S.phase(S.signal(rc, "out"))[0], -45, 1e-4);
  near("VCVS inverting gain in AC", S.mag(S.signal(sim("inv\nV1 in 0 AC 1\nR1 in m 10k\nR2 m out 47k\nE1 out 0 0 m 100k\n.ac dec 5 10 100k"), "out"))[3], 4.7 / (1 + 5.7 / 1e5), 1e-6);
}

// ------------------------------------------------------------------ BJT & MOSFET level 1
{
  const IS = 1e-14, BF = 100, RC = 4.7e3, VBE = 0.65, eb = Math.exp(VBE / VT), ec = Math.exp((VBE - 12) / VT);
  const deck = "ce\nVCC vcc 0 12\nVB b 0 DC 0.65 AC 1\nRC vcc c 4.7k\nQ1 c b 0 qn\n.model qn NPN(IS=1e-14 BF=100 BR=1)\n";
  const op = sim(deck + ".op");
  near("BJT collector current", op.devices.Q1.ic, IS * (eb - ec) - IS * (ec - 1), 1e-6);
  near("BJT base current", op.devices.Q1.ib, IS / BF * (eb - 1) + IS * (ec - 1), 1e-6);
  near("common-emitter gain −gm·RC", S.signal(sim(deck + ".ac lin 1 1k 1k"), "c").re[0], -(IS * eb / VT) * RC, 1e-5);
  const d2 = "ce2\nVCC vcc 0 12\nVS s 0 DC 0 AC 1\nCS s b 100\nR1 vcc b 47k\nR2 b 0 10k\nRC vcc c 2.2k\nRE e 0 470\nQ1 c b e qn\n.model qn NPN(IS=1e-14 BF=100 BR=1)\n";
  const o2 = sim(d2 + ".op"), rpi = BF / (o2.devices.Q1.ic / VT);
  near("degenerated CE gain (hybrid-π)", S.signal(sim(d2 + ".ac lin 1 1k 1k"), "c").re[0], -BF * 2.2e3 / (rpi + (BF + 1) * 470), 2e-3);
  assert.ok(o2.devices.Q1.vce > 1, "biased in the active region");
  near("PNP collector current", -sim("pnp\nVEE e 0 5\nVB b 0 4.35\nRC c 0 1k\nQ1 c b e qp\n.model qp PNP(IS=1e-14 BF=100 BR=1)\n.op").devices.Q1.ic, IS * eb + IS, 1e-6);
  const e5 = Math.exp(-4.35 / VT);
  near("BJT Early effect", sim("early\nVC c 0 5\nVB b 0 0.65\nQ1 c b 0 qn\n.model qn NPN(IS=1e-14 BF=100 VAF=50)\n.op").devices.Q1.ic, IS * (eb - e5) * (1 + 4.35 / 50) - IS * (e5 - 1), 1e-6);

  const r = sim("cs\nVDD vdd 0 10\nVG g 0 3\nRD vdd d 1k\nM1 d g 0 0 nm W=10u L=1u\n.model nm NMOS(VTO=1 KP=100u LAMBDA=0.01)\n.op");
  near("NMOS saturation Vds", r.nodes.d, solve(x => x - (10 - 1e3 * 0.5e-3 * 4 * (1 + 0.01 * x)), 0, 10), 1e-6); assert.equal(r.devices.M1.region, "saturation");
  const t = sim("triode\nVDD vdd 0 5\nVG g 0 5\nRD vdd d 10k\nM1 d g 0 0 nm W=10u L=1u\n.model nm NMOS(VTO=1 KP=100u)\n.op");
  near("NMOS triode Vds", t.nodes.d, solve(x => 1e-3 * (4 * x - x * x / 2) - (5 - x) / 1e4, 0, 4), 1e-6); assert.equal(t.devices.M1.region, "triode");
  near("PMOS saturation drain", sim("pmos\nVDD vdd 0 10\nVG g 0 7\nRD d 0 1k\nM1 d g vdd vdd pm W=10u L=1u\n.model pm PMOS(VTO=-1 KP=100u)\n.op").nodes.d, 2, 1e-6);
  near("common-source gain −gm·RD", S.signal(sim("csac\nVDD vdd 0 10\nVG g 0 DC 3 AC 1\nRD vdd d 1k\nM1 d g 0 0 nm W=10u L=1u\n.model nm NMOS(VTO=1 KP=100u)\n.ac lin 1 1k 1k"), "d").re[0], -2, 1e-6);
  const inv = sim("inv\nVDD vdd 0 5\nVIN in 0 0\nMP out in vdd vdd pm W=10u L=1u\nMN out in 0 0 nm W=10u L=1u\n.model nm NMOS(VTO=1 KP=100u LAMBDA=0.02)\n.model pm PMOS(VTO=-1 KP=100u LAMBDA=0.02)\n.dc VIN 0 5 0.1");
  near("CMOS inverter at Vin=0", at(inv, "out", 0), 5, 1e-6); near("CMOS inverter at Vin=5", at(inv, "out", 5), 0, 0, 1e-6); near("CMOS inverter midpoint", at(inv, "out", 2.5), 2.5, 1e-3);
}

// ------------------------------------------------------------------ schematic → netlist
{
  const comp = (id, ref, value, pins) => mkComp(id, ref, value, pins, {definition: ""});
  const p2 = (id, ref, value, a, b) => twoPin(id, ref, value, a, b, {definition: ""});
  const netlist = {components: [
    comp("v", "V1", "", [pin(1, "+", "IN"), pin(2, "−", "GND")]), p2("r", "R1", "4k7", "IN", "MID"),
    p2("c", "C1", "100nF", "MID", "GND"), p2("rm", "R2", "1M", "MID", "GND"),
    comp("d", "D1", "1N4148", [pin(1, "K", "OUT"), pin(2, "A", "MID")]), comp("q", "Q1", "2N3906", [pin(1, "E", "IN"), pin(2, "B", "MID"), pin(3, "C", "OUT")]),
    comp("m", "M1", "BSS138", [pin(1, "G", "MID"), pin(2, "S", "GND"), pin(3, "D", "OUT")]),
    comp("u", "U1", "LM358", [pin(1, "OUT", "OUT"), pin(2, "−IN", "OUT"), pin(3, "+IN", "MID"), pin(4, "V−", "GND"), pin(8, "V+", "IN")]),
    p2("j", "J1", "Header", "IN", "GND"), p2("dnp", "R9", "10k", "IN", "OUT"),
    p2("x", "X1", "", "OUT", "My Net(1)"), comp("led", "LED1", "LED", [pin(1, "A", "OUT"), pin(2, "K", "GND")]),
    p2("tpl", "R5", "1k", "OUT", "GND")
  ]};
  const parts = [
    {id: "v", ref: "V1", parameters: {DC: "5", AC: "1", "AC Phase": "0", PULSE: "0 5 0 1u 1u 1m 2m"}},
    {id: "u", ref: "U1", parameters: {Spice: "OPAMP"}}, {id: "x", ref: "X1", parameters: {"Spice.Lib": ".subckt LOAD a b|R1 a b 1k|.ends", Spice: "LOAD"}},
    {id: "tpl", ref: "R5", parameters: {Spice: "%ref %2 %1 2k"}}, {id: "dnp", ref: "R9", parameters: {}}
  ];
  const out = X.exportNetlist({title: "T", netlist, parts, defs: [], fitted: {R9: false}, variant: "Lite", analysis: {type: "tran", tstep: 1e-6, tstop: 1e-3}, probes: ["OUT"]});
  const line = ref => out.elements.find(e => e.ref === ref)?.line;
  for (const [ref, want, msg] of [
    ["V1", "V1 IN 0 DC 5 AC 1 0 PULSE(0 5 0 1u 1u 1m 2m)"], ["R1", "R1 IN MID 4.7k"], ["C1", "C1 MID 0 100n"],
    ["R2", "R2 MID 0 1meg", "1M resistor is 1 megohm"], ["D1", "D1 MID OUT 1N4148"], ["Q1", "Q1 OUT MID IN 2N3906"],
    ["M1", "M1 OUT MID 0 0 BSS138"], ["U1", "XU1 MID OUT OUT OPAMP"], ["X1", "X1 OUT My_Net_1_ LOAD"],
    ["LED1", "DLED1 OUT 0 LED"], ["R5", "R5 0 OUT 2k"]
  ]) assert.equal(line(ref), want, msg);
  assert.ok(!line("R9") && out.omitted.some(o => o.ref === "R9" && /not fitted in Lite/.test(o.reason)));
  assert.ok(out.omitted.some(o => o.ref === "J1" && o.rung === "Excluded" && /connector/.test(o.reason)));
  const rung = ref => out.coverage.rows.find(r => r.ref === ref);
  assert.deepEqual(["V1", "R1", "D1", "Q1", "M1", "U1", "X1", "R9", "J1", "R5"].map(r => rung(r).rung), ["Primitive", "Primitive", "Generic", "Generic", "Generic", "Generic", "Vendor", "Excluded", "Excluded", "Vendor"]);
  assert.match(rung("D1").model, /^1N4148 \(Generic \(Waffle approximation\)\)$/);
  for (const re of [/^\* Generic \(Waffle approximation\): rounded typical values, not the vendor's model/m,
    /^\* Coverage: 11 of 13 parts simulate · Vendor 2 · Generic 5 · Primitive 4 · Excluded 2$/m,
    /^\* J1 omitted \(Excluded\): connector: nothing to simulate$/m, /^\.model 2N3906 PNP\(/m,
    /^\.subckt OPAMP inp inn out$/m, /^\.subckt LOAD a b$/m, /^\.tran 0\.000001 0\.001$/m, /^\.probe v\(OUT\)$/m, /\n\.end\n$/, /Assembly variant: Lite/])
    assert.match(out.text, re);
  for (const [k, i] of Object.entries(X.MODEL_INFO)) assert.ok(i.rung === "Generic" && i.src === "default" && /Waffle approximation/.test(i.label), k);
  assert.equal(out.nodeMap.My_Net_1_, "My Net(1)");
  assert.ok(Number.isFinite(S.simulate(out.text, {type: "op"}).nodes.OUT));
  for (const [a, b, l] of [["10 kΩ", "10k", "R"], ["2u2", "2.2u", "C"], ["4.7µF", "4.7u", "C"], ["1R5", "1.5", "R"], ["10mH", "10m", "L"], ["1.5M", "1.5meg", "R"], ["100", "100", "R"], ["abc", null, "R"]])
    assert.equal(X.cleanValue(a, l), b, a);
  const bad = X.exportNetlist({netlist: {components: [comp("q", "Q2", "", [pin(1, "1", "A"), pin(2, "2", "B")]), comp("s", "V2", "", [pin(1, "1", "A"), pin(2, "2", "GND")]),
    comp("p", "Q3", "NPN", [pin(1, "C", "A"), pin(2, "B", "B"), pin(3, "E", "GND")])]}, parts: [{id: "p", ref: "Q3", parameters: {"Spice.Pins": "C B X"}}]});
  assert.ok(bad.omitted.some(o => o.ref === "Q2" && /which pin/.test(o.reason)) && bad.omitted.some(o => o.ref === "V2" && /no source value/.test(o.reason)) && bad.warnings.some(w => /Spice\.Pins/.test(w)));
  assert.match(bad.elements.find(e => e.ref === "Q3").line, /^Q3 A B 0 NPN$/);
  // A transistor is what its pins and its own words say; what they leave open is said, never guessed. A net tie joins its nets.
  const dgs = [pin("S", "S", "GND"), pin("G", "G", "GATE"), pin("D", "D", "SW")], cbe = [pin(1, "B", "A"), pin(2, "E", "GND"), pin(3, "C", "B")];
  const kinds = X.exportNetlist({netlist: {components: [comp("a", "Q1", "NTMFS4935NT1G", dgs), comp("b", "Q2", "AO3401 P-Channel", dgs), comp("c", "Q4", "XYZ123", dgs), comp("d", "Q5", "PNP", cbe), comp("e", "Q6", "XYZ124", cbe),
    comp("f", "Q7", "", [pin(1, "1", "A"), pin(2, "2", "B"), pin(3, "3", "GND")]), comp("g", "NT1", "", [pin(1, "1", "GND"), pin(2, "2", "SENSE")]),
    {...comp("h", "T9", "", [pin(1, "1", "HI"), pin(2, "2", "KHI"), pin(3, "3", "LO"), pin(4, "4", "KLO")]), tied: [["1", "2"], ["3", "4"]]}]},
    parts: [{id: "a", ref: "Q1", def: "m"}], defs: [{id: "m", name: "NTMFS4935NT1G", description: "", parameters: {"FET Type": "N-Channel", Note: "drives a PNP"}}]});
  assert.deepEqual(kinds.elements.map(e => e.line), ["MQ1 SW GATE 0 0 NMOS", "MQ2 SW GATE 0 0 PMOS", "Q5 B A 0 PNP", "RNT1 0 SENSE 1u", "RT9_1 HI KHI 1u", "RT9_2 LO KLO 1u"]);
  assert.deepEqual(kinds.omitted.map(o => [o.ref, o.rung, /N-channel or P-channel|NPN or PNP|which pin/.exec(o.reason)?.[0]]),
    [["Q4", "Missing", "N-channel or P-channel"], ["Q6", "Missing", "NPN or PNP"], ["Q7", "Missing", "which pin"]]);
  const roles = [{number: "1", name: "1", fn: "K", net: "GND"}, {number: "2", name: "2", fn: "A", net: "BIAS"}];
  const mapped = X.exportNetlist({netlist: {components: [comp("d", "D4", "", roles), comp("x", "U3", "", roles)]}, parts: [{id: "d", ref: "D4"}, {id: "x", ref: "U3", parameters: {Spice: "DUT", "Spice.Lib": ".subckt DUT A K\nB1 A K I=if(V(A)>1 || V(K)>1, 1m, 0)\nRpass A K 1k\n.ends DUT"}}]});
  assert.match(mapped.text, /^D4 BIAS 0 D$/m); assert.match(mapped.text, /^XU3 BIAS 0 DUT$/m); assert.ok(mapped.text.includes("V(A)>1 || V(K)>1"));
}

// ------------------------------------------------------------------ the extension in the host
const done = (async () => {
  for (const m of ["model", "project-session", "parts", "spatial", "altium-rules", "rules", "connectivity", "keymap", "proposal", "variants", "bom", "commit", "headless-keeper", "atrium-api", "extension-host-worker", "extensions", "extensions/manifests"]) require(appFile(m + ".js"));
  require("../support/api-calls.cjs");
  const E = WaffleExtensions, {realmWorker} = require("../extensions/extension-realm.js");
  let project = WaffleParts.example(), current = project.documents.find(d => d.kind === "pcb").id, selection = new Set(), revision = 0, accept = true;
  const sheet = project.documents.find(d => d.kind === "schematic"), part = r => sheet.items.find(i => i.ref === r);
  part("J1").parameters = {"Spice.Prefix": "V", "Spice.Pins": "2 3", DC: "0", AC: "1", PULSE: "0 1 0 1n 1n 1 2"};
  part("U1").parameters = {Spice: "OPAMP"};
  const exported = [], renderers = new Set(), reviews = [];
  globalThis.WaffleNavHost = {addRenderer(f) { renderers.add(f); return () => renderers.delete(f); }, invalidate() {}};
  const host = {project: () => project, documentId: () => current, revision: () => revision, selection: () => selection,
    select(ids) { selection = new Set(ids); E.notify("selectionChanged"); }, edit(fn) { fn(); revision++; E.notify("documentChanged"); },
    info() {}, activate(id) { current = id; }, locate() {}, exportFile: (name, text) => { exported.push({name, text}); return true; }};
  E.attach(host, {createWorker: realmWorker, consent: r => { if (r.kind === "review") { reviews.push(r); return accept && r.rows.map(x => x.index); } return false; }});
  const ID = "waffle.spice", PANEL = "waffle.spice";
  const info = E.list().find(e => e.id === ID);
  assert.ok(info?.origin === "builtin" && info.enabled && info.status === "inactive");
  assert.deepEqual(E.permissions(ID).live, {"read:project": true, "outputs:write": true, "ui:panel": true, "ui:command": true, "ui:decorations": true, "propose:edits": true, "run:external": true});
  assert.deepEqual(E.permissions(ID).network, []);

  const tau = 10e3 * 10e-9, fc = 1 / (2 * Math.PI * tau);
  const op = await E.execute("spice.simulate", {analysis: "op"});
  assert.ok(Math.abs(op.nodes.VIN) < 1e-9 && Math.abs(op.nodes.VOUT) < 1e-6);
  assert.match(op.netlist, /^VJ1 VIN 0 DC 0 AC 1 PULSE\(0 1 0 1n 1n 1 2\)$/m);
  assert.match(op.netlist, /^XU1 FILTER BUF BUF OPAMP$/m);
  assert.match(op.netlist, /^\* J2 omitted \(Excluded\): connector: nothing to simulate$/m);
  const tr = await E.execute("spice.simulate", {analysis: "tran", tstep: "2u", tstop: "500u", probes: ["FILTER", "VOUT"]});
  assert.deepEqual(Object.keys(tr.signals).sort(), ["FILTER", "VOUT"]);
  near("design RC (R1·C1) at τ", S.at(tr.x, tr.signals.FILTER, tau), 1 - Math.exp(-1), 2e-3);
  near("design follower output at τ", S.at(tr.x, tr.signals.VOUT, tau), 1 - Math.exp(-1), 3e-3);
  const ac = await E.execute("spice.simulate", {analysis: {type: "ac", sweep: "lin", points: 1, fstart: fc, fstop: fc}, probes: ["VOUT"]});
  near("design −3 dB at 1/(2πRC)", ac.signals.VOUT.db[0], -10 * Math.log10(2), 1e-3);
  const c1 = part("C1");
  project.variants = [{id: "v1", name: "No filter", parts: {[c1.link || c1.id]: {fitted: false}}}]; project.activeVariant = "v1";
  const flat = await E.execute("spice.simulate", {analysis: {type: "ac", sweep: "lin", points: 1, fstart: fc, fstop: fc}, probes: ["VOUT"]});
  assert.match(flat.netlist, /^\* C1 omitted \(Excluded\): not fitted in No filter$/m);
  assert.ok(Math.abs(flat.signals.VOUT.db[0]) < 1e-3);
  delete project.variants; delete project.activeVariant;

  await E.execute("spice.show");
  assert.equal(E.list().find(e => e.id === ID).status, "active");
  const find = type => { const out = []; walkPanel(E._panel(ID, PANEL), v => { if (v.type === type) out.push(v); }); return out; };
  const texts = () => { const out = []; walkPanel(E._panel(ID, PANEL), v => { if (v.text) out.push(v.text); for (const i of v.items || []) if (i.label) out.push(i.label); }); return out.join("\n"); };
  const cursorRows = () => find("table").find(t => t.columns[0].title === "Cursor").rows;
  const r3 = a => a.map(x => Math.round(x * 1e3) / 1e3);
  assert.match(texts(), /Variant: base design · \d+ simulated parts/);
  current = sheet.id;
  const conn = WaffleAPI.headless(project, {extension: {id: "t", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api.query.connectivity({doc: sheet.id});
  host.select([Object.entries(conn.byWire).find(([, n]) => n === "FILTER")[0], part("R2").id]);
  assert.deepEqual((await E.execute("spice.probeSelection")).sort(), ["BUF", "FILTER", "VOUT"]);
  await E.execute("spice.removeProbe", "BUF");
  await E.execute("spice.analysis", "tran");
  await E.execute("spice.run", {tstop: "500u", tstep: "2u", method: "trap"});
  let plots = find("plot");
  assert.equal(plots.length, 1);
  assert.deepEqual([plots[0].size, plots[0].zoomCommand, plots[0].cursorCommand, plots[0].xLabel], ["large", "spice.zoom", "spice.cursor", "Time (µs)"]);
  assert.deepEqual(r3(plots[0].xRange), [0, 500]);
  assert.deepEqual(plots[0].series.map(s => s.name).sort(), ["FILTER", "VOUT"]);
  assert.deepEqual(plots[0].vlines.map(c => c.label), ["A", "B"]);
  assert.ok(plots[0].series.every(s => s.x.length <= 1200));
  assert.match(texts(), /Drag across the plot to zoom, Ctrl\/⌘\+wheel zooms, double-click fits\. Click places cursor A, Shift\+click cursor B\./);
  await E.execute("spice.cursors", {a: "100", b: "300", lo: "0", hi: "500"});
  const rowsC = cursorRows();
  assert.equal(rowsC[0].a, "100 µs"); assert.equal(rowsC[0].d, "200 µs");
  near("cursor A reads V(FILTER) at τ", S.num(rowsC.find(r => r.sig === "FILTER").a.replace(/\s|V$/g, "")), 1 - Math.exp(-1), 3e-3);
  await E.execute("spice.view", "in");
  const xs = find("plot")[0].series[0].x;
  assert.ok(xs[0] >= 120 && xs[0] <= 126 && xs.at(-1) >= 374 && xs.at(-1) <= 380);
  await E.execute("spice.view", "cursors"); assert.ok(find("plot")[0].series[0].x[0] >= 95);
  await E.execute("spice.view", "fit"); assert.ok(find("plot")[0].series[0].x[0] <= 0.001);
  const zTran = await E.execute("spice.zoom", {x0: 80, x1: 240});
  assert.ok(Math.abs(zTran.lo - 80e-6) < 1e-12 && Math.abs(zTran.hi - 240e-6) < 1e-12);
  assert.deepEqual(r3(find("plot")[0].xRange), [80, 240]);
  await E.execute("spice.cursor", {x: 100, cursor: "a"}); await E.execute("spice.cursor", {x: 200, cursor: "b"});
  assert.deepEqual(find("plot")[0].vlines.map(c => [c.label, Math.round(c.x)]), [["A", 100], ["B", 200]]);
  assert.deepEqual([cursorRows()[0].a, cursorRows()[0].b, cursorRows()[0].d, cursorRows().find(r => r.sig === "1/Δ").d], ["100 µs", "200 µs", "100 µs", "10 kHz"]);
  await E.execute("spice.cursor", {x: 100, cursor: "b"}); assert.equal(cursorRows().find(r => r.sig === "1/Δ").d, "—");
  await E.execute("spice.zoom", {x0: -50, x1: 600, wheel: true}); assert.deepEqual(r3(find("plot")[0].xRange), [0, 500]);
  await E.execute("spice.zoom", {x0: 100, x1: 100 + 1e-9}); assert.deepEqual(r3(find("plot")[0].xRange), [0, 500]);
  await E.execute("spice.run", {tstop: "5m", tstep: "20u", method: "trap"});
  assert.equal(find("plot")[0].xLabel, "Time (ms)"); assert.deepEqual(r3(find("plot")[0].xRange), [0, 5]);
  await E.execute("spice.zoom", {x0: 0, x1: 0.5});
  assert.equal(find("plot")[0].xLabel, "Time (µs)"); assert.deepEqual(r3(find("plot")[0].xRange), [0, 500]);
  await E.execute("spice.cursor", {x: 250, cursor: "a"}); assert.equal(cursorRows()[0].a, "250 µs");
  await E.execute("spice.run", {tstop: "5m", tstep: "20u", method: "trap"});
  assert.equal(find("plot")[0].xLabel, "Time (ms)"); assert.deepEqual(r3(find("plot")[0].xRange), [0, 5]);

  await E.execute("spice.analysis", "ac");
  assert.equal(await E.execute("spice.zoom", {fit: true}), null);
  await E.execute("spice.run", {sweep: "dec", points: 20, fstart: "10", fstop: "1meg"});
  plots = find("plot");
  assert.deepEqual(plots.map(p => p.title), ["Magnitude", "Phase"]);
  assert.ok(plots.every(p => p.xLog && p.size === "large" && p.zoomCommand === "spice.zoom" && p.cursorCommand === "spice.cursor" && p.series.length === 2 && p.vlines.length === 2));
  await E.execute("spice.zoom", {x0: 100, x1: 10000});
  assert.ok(find("plot").every(p => Math.abs(p.xRange[0] - 100) < 1e-6 && Math.abs(p.xRange[1] - 10000) < 1e-6));
  await E.execute("spice.cursor", {x: fc, cursor: "a"}); await E.execute("spice.cursor", {x: fc * 10, cursor: "b"});
  assert.ok(find("plot").every(p => Math.abs(p.vlines[0].x - fc) < 1e-3 && Math.abs(p.vlines[1].x - fc * 10) < 1e-2));
  near("AC cursor A Mag at fc", parseFloat(cursorRows().find(r => r.sig === "VOUT").a), -10 * Math.log10(2), 2e-2);
  near("AC cursor A Phase at fc", parseFloat(cursorRows().find(r => r.sig === "VOUT ∠").a), -45, 2e-2);
  await E.execute("spice.zoom", {fit: true});
  assert.ok(find("plot").every(p => Math.abs(p.xRange[0] - 10) < 1e-6 && Math.abs(p.xRange[1] - 1e6) < 1e-3));

  await E.execute("spice.analysis", "op"); await E.execute("spice.run");
  assert.ok(!find("table").some(t => t.columns[1]?.title === "Voltage"));
  const ink = [], ctx = new Proxy({}, {get: (_, k) => k === "fillText" ? (...a) => ink.push(a) : () => {}});
  for (const renderer of renderers) renderer(sheet)?.overlay(ctx, {scale: 4, dpr: 1, width: 3000, height: 3000, worldToScreen: p => [p[0] * 4 + 500, p[1] * 4 + 500]});
  assert.ok(ink.some(([t]) => /^VIN\s+0 V$/.test(t)));
  await E.execute("spice.analysis", "dc");
  await E.execute("spice.run", {source: "VJ1", start: "5", stop: "-5", step: "0.5"});
  assert.deepEqual(find("plot")[0].xRange, [-5, 5]);
  await E.execute("spice.zoom", {x0: -3.2, x1: -0.8});
  assert.deepEqual(find("plot")[0].xRange.map(x => Math.round(x * 10) / 10), [-3.2, -0.8]);
  const dxs = find("plot")[0].series[0].x; assert.ok(dxs[0] >= -0.8 && dxs.at(-1) <= -3.2);
  await E.execute("spice.cursor", {x: -2, cursor: "a"});
  near("negative DC sweep cursor A VOUT at -2 V", S.num(cursorRows().find(r => r.sig === "VOUT").a.replace(/\s|V$/g, "")), -2, 1e-3);
  await E.execute("spice.run", {source: "VJ1", start: "0", stop: "2", step: "0.5"});
  assert.equal(find("plot")[0].title, "DC sweep");
  near("DC sweep VOUT at 0.5 V", S.num(cursorRows().find(r => r.sig === "VOUT").a.replace(/\s|V$/g, "")), 0.5, 1e-3);
  await E.execute("spice.toggleNetlist"); assert.ok(find("code").some(c => /^VJ1 VIN 0/m.test(c.text)));
  await E.execute("spice.exportNetlist"); assert.equal(exported.at(-1).name, "Sensor interface.cir"); assert.match(exported.at(-1).text, /\.dc VJ1 0 2 0\.5/);
  await E.execute("spice.exportCsv"); assert.match(exported.at(-1).text, /^VJ1,(FILTER,VOUT|VOUT,FILTER)\n0,0,0\n/);
  await E.execute("spice.analysis", "tran"); await E.execute("spice.run", {tstop: "abc"});
  assert.match(texts(), /Stop time "abc" is not a number/);
  const countNodes = () => { let n = 0; walkPanel(E._panel(ID, PANEL), v => { n += 1 + (v.rows?.length || 0) * ((v.columns?.length || 0) + 1) + (v.items?.length || 0) + (v.fields?.length || 0) * 2; if (v.columns) assert.ok(v.columns.length <= 64); }); return n; };
  assert.ok(countNodes() < 2000);

  // Coverage report, one-click "Use generic", model wizard, exclude/include
  const cov0 = await E.execute("spice.coverage");
  assert.equal(cov0.total, 7); assert.equal(cov0.rows.find(r => r.ref === "J2").rung, "Excluded"); assert.equal(cov0.rows.find(r => r.ref === "U1").rung, "Generic");
  part("U1").parameters = {};
  let cov = await E.execute("spice.coverage"), u1 = () => cov.rows.find(r => r.ref === "U1");
  assert.equal(u1().rung, "Missing"); assert.equal(u1().suggest, "opamp");
  assert.ok(find("table").some(t => t.rowCommand === "spice.coverageRow" && t.rows.some(r => r.ref === "U1" && r.action === "Use generic opamp")));
  await E.execute("spice.coverageRow", {ref: "U1"});
  cov = await E.execute("spice.coverage");
  assert.equal(u1().rung, "Generic"); assert.equal(u1().template, "opamp@1"); assert.ok(u1().defaults >= 3);
  assert.equal((await E.execute("spice.simulate", {analysis: "op", netlist: "* t\nV1 a 0 1\nR1 a 0 1k\n.op"})).nodes.a, 1);
  // Raw netlist simulation must not be filtered by stale schematic UI probes.
  const rawTran = await E.execute("spice.simulate", {analysis: "tran", tstep: "10u", tstop: "100u", netlist: "* raw\nV1 in 0 5\nR1 in out 1k\nR2 out 0 1k\n.tran 10u 100u\n.end"});
  assert.ok(Array.isArray(rawTran.signals.out) && rawTran.signals.out.length > 0);
  await E.execute("spice.modelWizard", "U1");
  const pre = await E.execute("spice.wizardPreview", {f_GBW: "2 MHz", s_GBW: "datasheet", p_GBW: "5", f_Rails: "RRO", s_Rails: "user", f_Supply: "±5 V", s_Supply: "datasheet", p_Supply: "1", f_SR: "1.5 V/µs", s_SR: "datasheet", p_SR: "5"});
  assert.ok(pre.passed && pre.measures.some(m => m.key === "GBW" && m.ok) && pre.measures.some(m => m.key === "SR" && m.ok));
  assert.ok(find("table").some(t => t.rows.some(r => r.k === "Gain-bandwidth" && r.src === "[datasheet p.5]"))); assert.match(texts(), /Not modelled: THD/);
  assert.ok(find("plot").length >= 2 && find("plot").every(p => !p.zoomCommand && !p.cursorCommand));
  const saved = await E.execute("spice.wizardSave");
  assert.equal(saved.rung, "Fitted"); assert.equal(part("U1").sim.params.GBW.v, "2 MHz");
  assert.ok(reviews.length && reviews.every(r => r.kind === "review") && find("chips").some(g => g.items.some(c => c.text === "Fitted 1")));
  cov = await E.execute("spice.coverage"); assert.equal(u1().rung, "Fitted");
  await E.execute("spice.exportNetlist");
  assert.match(exported.at(-1).text, /^\*   GBW = 2 MHz \(datasheet p\.5\)$/m); assert.match(exported.at(-1).text, /^XU1 FILTER BUF BUF VDD 0 ATR_OPAMP_\w+$/m);
  await E.execute("spice.modelWizard", "C2"); await E.execute("spice.exclude", {reason: "decoupling only"});
  cov = await E.execute("spice.coverage"); assert.equal(cov.rows.find(r => r.ref === "C2").rung, "Excluded"); assert.equal(cov.rows.find(r => r.ref === "C2").reason, "decoupling only");
  await E.execute("spice.coverageRow", {ref: "C2"}); cov = await E.execute("spice.coverage"); assert.equal(cov.rows.find(r => r.ref === "C2").rung, "Primitive");
  await E.execute("spice.clearModel", "U1"); cov = await E.execute("spice.coverage"); assert.equal(u1().rung, "Missing");
  assert.deepEqual(await E.execute("spice.useGenericAll"), ["U1"]);
  assert.ok(countNodes() < 2000);

  // Real placeholder through generic-parts.js
  for (const m of ["component-families", "library-store", "library-panel", "footprint-wizard", "symbol-wizard", "generic-parts", "placeholder-parts"]) require(appFile(m + ".js"));
  {
    const {def, part: ph} = WaffleGenericParts.place(project, sheet, [203.2, 152.4], {family: "opamp", params: {units: 1}, package: "SOT-23-5", designator: "U9"});
    assert.equal(def.generic.role, "placeholder");
    const atFn = fn => Waffle.pins(ph, def, "schematic").find(q => String(q.number) === String(def.symbol.pins.find(x => x.fn === fn).number)).at;
    for (const [fn, text] of [["IN+", "PH_IN"], ["IN-", "PH_OUT"], ["OUT", "PH_OUT"], ["V+", "PH_VCC"], ["V-", "GND"]]) {
      const p = atFn(fn); sheet.items.push({id: Waffle.id(), kind: "wire", points: [p, [p[0] - 5.08, p[1]]]}, {id: Waffle.id(), kind: "netlabel", text, x: p[0] - 5.08, y: p[1]});
    }
    exported.length = 0; await E.execute("spice.exportNetlist");
    assert.match(exported.at(-1).text, /^XU9 PH_IN PH_OUT PH_OUT PH_VCC 0 ATR_OPAMP_\w+$/m);
    assert.match(exported.at(-1).text, /^\* U9: \w+ opamp\b.*from placeholder$/m);
    assert.equal((await E.execute("spice.coverage")).rows.find(r => r.ref === "U9").placeholder, "opamp");
    sheet.items = sheet.items.filter(i => i !== ph && !(i.kind === "netlabel" && /^PH_/.test(i.text)));
  }

  // Benches & decline handling
  await E.execute("spice.analysis", "op"); accept = false;
  assert.equal((await E.execute("spice.saveBench", {name: "Declined trace", engine: "LTspice"})).declined, true);
  assert.equal(project.simulation?.benches, undefined); accept = true;
  assert.equal((await E.execute("spice.saveBench", {name: "Input bias", engine: "ngspice"})).applied, 1);
  const b1 = project.simulation.benches[0];
  assert.deepEqual([b1.engine, b1.analyses[0].type], ["ngspice", "op"]);
  await E.execute("spice.selectBench"); await E.execute("spice.analysis", "tran");
  await E.execute("spice.saveBench", {name: "Output step", engine: "Built-in", tstep: "1u", tstop: "200u"});
  assert.equal(project.simulation.benches.length, 2);
  await E.execute("spice.selectBench", b1.id);
  const fields = find("form").find(f => f.secondarySubmit?.command === "spice.saveBench").fields;
  assert.deepEqual([fields.find(f => f.key === "engine").value, fields.find(f => f.key === "name").value], ["ngspice", "Input bias"]);
  assert.deepEqual(project.simulation.benches[0], b1);

  // Explicit vendor maps identify terminals even when names/nets repeat; duplicate physical pins fail cleanly
  try {
    const u = part("U1"), def = project.library.find(d => d.id === u.def);
    host.edit(() => {
      delete u.sim; part("J1").parameters.DC = "5"; def.symbol.pins.find(p => p.number === "4").name = "OUT";
      u.parameters = {Spice: "BUFFER", "Spice.Lib": ".subckt BUFFER OUT PLUS MINUS|Ebuf OUT 0 PLUS MINUS 2|.ends BUFFER", "Spice.Pins": "1 3 4"};
    });
    const pins = () => WaffleAPI.headless(project, {extension: {id: "test", permissions: WaffleAPI.SCRIPT_PERMISSIONS}}).api.project.netlist({format: "json"}).components.find(c => c.ref === "U1").pins;
    assert.deepEqual(pins().filter(p => p.name === "OUT").map(p => [p.number, p.net]), [["1", "BUF"], ["4", "BUF"]]);
    await E.execute("spice.analysis", "op");
    const coverage = async () => (await E.execute("spice.coverage")).rows.find(r => r.ref === "U1");
    assert.deepEqual([await coverage().then(r => r.rung), await coverage().then(r => r.pins)], ["Vendor", "3/5"]);
    const tied = await E.execute("spice.simulate", {analysis: "op"});
    assert.match(tied.netlist, /^XU1 BUF FILTER BUF BUFFER$/m);
    near("vendor buffer with two tied pins", tied.nodes.BUF, 10 / 3, 1e-6);

    host.edit(() => { def.symbol.pins.push({...def.symbol.pins.find(p => p.number === "1"), name: "OUT_ALIAS"}); });
    assert.deepEqual(pins().filter(p => p.number === "1").map(p => [p.name, p.net]), [["OUT", "BUF"], ["OUT_ALIAS", "BUF"]]);
    for (const pinOrder of ["1 1 4", "1 OUT 4", "1 OUT_ALIAS 4"]) {
      host.edit(() => { u.parameters["Spice.Pins"] = pinOrder; });
      const missing = await coverage();
      assert.deepEqual([missing.rung, missing.pins], ["Missing", "0/6"]);
      assert.match(missing.reason, /^Spice\.Pins repeats pin 1\./);
      const panelRow = find("table").find(t => t.rowCommand === "spice.coverageRow").rows.find(r => r.ref === "U1");
      assert.deepEqual([panelRow.model, panelRow.rung.tone], [missing.reason, "warning"]);
      assert.equal((await E.execute("spice.run", {engine: "builtin"})).analysis, "op");
      const solved = await E.execute("spice.simulate", {analysis: "op"});
      assert.ok(!/^XU1 /m.test(solved.netlist));
      assert.match(solved.netlist, /^\* U1 omitted \(Missing\): Spice\.Pins repeats pin 1\./m);
      near("independent filter input after omission " + pinOrder, solved.nodes.FILTER, 5, 1e-6);
      await E.execute("spice.exportNetlist"); assert.equal(exported.at(-1).text, solved.netlist);
    }
  } finally { E.shutdown(); }

  console.log("\nSolver accuracy (" + rows.length + " checks)");
  for (const r of rows) console.log("  " + r.name.padEnd(36) + " got " + String(Number(r.got.toPrecision(7))).padStart(14) + "  want " + String(Number(r.want.toPrecision(7))).padStart(14) + "  err " + r.err.toExponential(1));
})();
require("../support/async-suite.cjs")(() => done);
module.exports = done;
