"use strict";
const assert = require("node:assert/strict");
for (const m of ["model", "stackup", "pcb-pours", "pdn", "thermal"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const TH = WaffleThermal, P = WafflePDN, S = WaffleStackup;
const rel = (a, b) => Math.abs(a - b) / Math.max(Math.abs(b), 1e-12);
const near = (a, b, tol, m) => assert.ok(rel(a, b) <= tol, `${m || ""}: got ${a} vs want ${b} (${(rel(a, b) * 100).toFixed(3)}%)`);

const rect = (n, x, y, w, h, extra = {}) => ({number: String(n), x, y, w, h, shape: "rect", ...extra});
const def = (id, pads, parameters) => ({id, name: id, footprint: {pads, shapes: []}, ...(parameters ? {parameters} : {})});
const part = (id, ref, d, x, y, pinNets, extra = {}) => ({id, kind: "part", ref, def: d, value: "", x, y, angle: 0, layer: "Top", pinNets, ...extra});
const twoLayer = () => ({version: 1, layers: S.build(["Signal", "Signal"]).layers});
const board = (items, extra = {}) => ({kind: "pcb", id: "b-et", name: "ET", grid: .25, outline: [[0, 0], [60, 0], [60, 40], [0, 40]], notes: [], stackup: twoLayer(), items, ...extra});

// ---- 1. One-resistor & two-resistor component junction temperature (Tj, margin, top heat split) --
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
  assert.ok(u1 && u2, "both powered parts reported");
  // U1: one-resistor (no ThetaJC) -> Tj = T_board + P * ThetaJB = T_board + 30 °C.
  near(u1.tj - u1.temperature, 2.0 * 15, 0.01, "U1 one-resistor Tj = T_board + P * θJB");
  assert.equal(u1.tjMax, 125);
  near(u1.margin, 125 - u1.tj, 0.01, "U1 margin = TjMax - Tj");
  // U2: two-resistor with R_JB = 20, R_top = 4 + 16 = 20 -> equal parallel paths to board & heatsink!
  //   Tj_rise = (P + T_board_rise / 20) / (1/20 + 1/20) = 10*P + 0.5*T_board_rise
  const wantU2Tj = 25 + (2.0 + (u2.temperature - 25) / 20) / (1 / 20 + 1 / 20);
  near(u2.tj, wantU2Tj, 0.01, "U2 two-resistor Tj with top heatsink path");
  assert.ok(u2.topPower > 0.5 && u2.boardPower < 2.0, `U2 splits power to top (${u2.topPower} W) and board (${u2.boardPower} W)`);
  assert.ok(u2.tj < u1.tj, "top heatsink path keeps U2 junction cooler than board-only U1 at same power");
}

// ---- 2. Tj > TjMax alert flagging ---------------------------------------------------------------
{
  const defs = new Map([["hot", def("hot", [rect(1, 0, 0, 2, 2)], {ThetaJB: "40", TjMax: "100"})]]);
  const doc = board([part("u1", "U1", "hot", 30, 20, {}, {parameters: {"Power Dissipation": "3.0 W"}})]);
  const r = TH.analyze(doc, defs, TH.normalize({ambient: 25, includePDN: false, pitch: 1}));
  const u1 = r.report.parts[0];
  assert.ok(u1.tj > 145, "high power + θJB=40 exceeds 100 °C TjMax");
  assert.equal(u1.status, "fail");
  assert.equal(r.report.summary.overJunctionLimit, 1);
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
  // Self-heating raises copper temperature ΔT, which increases ρ(T) = ρ20*(1 + 0.00393*(T-20)),
  // increasing both voltage drop and I²R power until fixed-point convergence.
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
}

console.log("electro-thermal tests passed");
