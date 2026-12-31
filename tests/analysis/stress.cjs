"use strict";
// Component stress and derating (app/packages/stress/stress.js): net-name voltages, capacitor voltage derating,
// resistor V²/R with tolerance and temperature derating, LED current through a series resistor,
// diode reverse voltage, missing ratings, variants, SPICE node voltages and the MCP op.
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "sch-objects", "hierarchy", "variants", "calculators", "stress"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const T = WaffleStress, A = Waffle;
const close = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= tol, (m || "") + " " + a + " differs from " + b);

// ---- net names -------------------------------------------------------------------------------
const V = n => T.netVoltage(n)?.v ?? null;
for (const [n, v] of [["+3V3", 3.3], ["3V3", 3.3], ["3.3V", 3.3], ["+3.3V", 3.3], ["P5V0", 5], ["VCC_1V8", 1.8], ["VDD_3V3", 3.3], ["12V_IN", 12], ["VIN_24V", 24],
  ["-12V", -12], ["N5V", -5], ["1800mV", 1.8], ["+5", 5], ["5V_USB", 5], ["3V3_A", 3.3], ["GND", 0], ["AGND", 0], ["PGND", 0], ["VSS", 0], ["0V", 0], ["VBUS", 5], ["USB_VBUS", 5], ["VBAT", 4.2]])
  assert.equal(V(n), v, n);
for (const n of ["Net-R1-2", "SDA", "VDD", "VCC", "LED_A", "CLK100", "V5"]) assert.equal(V(n), null, n);
// ---- values ----------------------------------------------------------------------------------
for (const [t, k, v] of [["10 kΩ", "R", 1e4], ["4k7", "R", 4700], ["2R2", "R", 2.2], ["1M", "R", 1e6], ["100", "R", 100], ["100nF", "C", 1e-7], ["4u7", "C", 4.7e-6],
  ["0.25W", "W", .25], ["1/4W", "W", .25], ["250mW", "W", .25], ["16V", "V", 16], ["20mA", "A", .02]]) close(T.parseValue(t, k), v, v * 1e-9, t);
close(T.derate(.25, 25), .25, 0); close(T.derate(.25, 112.5), .125, 1e-12, "half way 70..155 °C"); assert.equal(T.derate(.25, 160), 0);
// Both public callers, below, at and above the knee. 32*(128-80)/64 = 24; 8*(96-64)/64 = 4.
{
  const calc = (rated, ambient, knee, tmax) => WaffleCalc.calculate("derating", {rated, knee, tmax, ambient, power: 0, margin: 100}).values.allowed;
  for (const [rated, ambient, knee, tmax, want] of [
    [32, 63, 64, 128, 32], [32, 64, 64, 128, 32], [32, 80, 64, 128, 24], [32, 96, 64, 128, 16], [32, 112, 64, 128, 8], [32, 128, 64, 128, 0], [32, 129, 64, 128, 0],
    [8, 31, 32, 96, 8], [8, 32, 32, 96, 8], [8, 64, 32, 96, 4], [8, 96, 32, 96, 0], [8, 97, 32, 96, 0],
    [0, 63, 64, 128, 0], [0, 64, 64, 128, 0], [0, 96, 64, 128, 0], [0, 128, 64, 128, 0], [0, 129, 64, 128, 0]]) {
    assert.equal(T.derate(rated, ambient, knee, tmax), want, "stress " + ambient + " knee " + knee);
    assert.equal(calc(rated, ambient, knee, tmax), want, "calculator " + ambient + " knee " + knee);
  }
  assert.equal(T.derate(32, 65, 64, 64), 32, "stress keeps rated power when tmax is not above the knee");
  assert.equal(T.derate(8, 97, 96, 32), 8, "stress keeps rated power on an inverted range");
  assert.throws(() => calc(32, 65, 64, 64), /zero-power temperature must be above the knee/);
  console.log("power derating: knee 64/128 and sibling 32/96, zero power, unordered ranges");
}

// ---- a board-only design (nets from pad nets) ---------------------------------------------------
const fp = name => ({name, pads: [{number: "1", x: -.8, y: 0, w: .8, h: .9}, {number: "2", x: .8, y: 0, w: .8, h: .9}]});
const lib = [
  {id: "c16", name: "Cap", value: "100nF", parameters: {Voltage: "16V", Dielectric: "X7R"}, footprint: fp("C_0603")},
  {id: "c25", name: "Cap", value: "10uF 25V X5R", footprint: fp("C_0805")},
  {id: "cx", name: "Cap", value: "1uF", footprint: fp("C_0603")},
  {id: "r0603", name: "Res", value: "100", parameters: {Tolerance: "5%"}, footprint: fp("R_0603")},
  {id: "r1k", name: "Res", value: "1k", parameters: {Power: "0.25W", Tolerance: "1%"}, footprint: fp("R_1206")},
  {id: "r330", name: "Res", value: "330", footprint: fp("R_0603")},
  {id: "led", name: "LED red", value: "LED red", parameters: {If: "20mA"}, footprint: fp("LED_0603")},
  {id: "led5", name: "LED", value: "LED blue", parameters: {If: "5mA", Vf: "3.0V"}, footprint: fp("LED_0603")},
  {id: "d", name: "1N4148", value: "1N4148", parameters: {VR: "75V", Current: "150mA"}, footprint: fp("SOD-123")}];
const part = (id, ref, def, n1, n2, extra = {}) => ({id, kind: "part", ref, def, value: lib.find(d => d.id === def).value, x: 10, y: 10, angle: 0, layer: "Top", link: "L-" + ref, pinNets: {1: n1, 2: n2}, ...extra});
const board = {id: "b", kind: "pcb", name: "Board", outline: [[0, 0], [50, 0], [50, 50], [0, 50]], items: [
  part("p1", "C1", "c16", "+12V", "GND"), part("p2", "C2", "c25", "+3V3", "GND"), part("p3", "C3", "cx", "+3V3", "GND"),
  part("p4", "R1", "r0603", "+3V3", "GND"), part("p5", "R2", "r1k", "+12V", "GND"),
  part("p6", "R3", "r330", "+5V", "LEDA"), part("p7", "D1", "led", "GND", "LEDA"),
  part("p8", "R4", "r330", "+5V", "LEDB"), part("p9", "D2", "led5", "GND", "LEDB"),
  part("p10", "D3", "d", "+12V", "GND"), part("p11", "R5", "r1k", "SIG", "GND")]};
const project = {name: "Stress", library: lib, documents: [board], variants: [{id: "v1", name: "Lite", parts: {"L-C1": {fitted: false}, "L-C2": {params: {Voltage: "6.3V"}}}}]};
const rep = T.check(project, {});
const row = (ref, check) => rep.rows.find(r => r.ref === ref && r.check === check);
// Capacitors: 12 V on a 16 V X7R (50 % → 8 V) is over the derated limit; 3.3 V on 25 V is fine.
assert.equal(row("C1", "voltage").applied, 12); assert.equal(row("C1", "voltage").limit, 8); assert.equal(row("C1", "voltage").status, "warn");
assert.equal(row("C2", "voltage").rating, 25); assert.equal(row("C2", "voltage").status, "ok"); assert.equal(row("C2", "voltage").class, "class2");
assert.equal(row("C3", "voltage").status, "missing", "no voltage rating");
// Resistors: R1 100 Ω −5 % across 3.3 V in an 0603 (0.1 W assumed): P = 3.3²/95 = 0.1146 W > 0.1 W.
close(row("R1", "power").applied, 3.3 ** 2 / 95, 1e-4, "V²/R at the low tolerance limit");
assert.equal(row("R1", "power").ratingBasis, "assumed from 0603 package"); assert.equal(row("R1", "power").status, "fail");
// R2 1 kΩ −1 % at 12 V: 0.1455 W against 0.25 W (50 % margin → 0.125 W): warn.
close(row("R2", "power").applied, 144 / 990, 1e-4); assert.equal(row("R2", "power").limit, .125); assert.equal(row("R2", "power").status, "warn");
// Unknown net SIG: worst case between 0 V and the highest rail (12 V), marked so.
assert.equal(row("R5", "power").basis, "worst case"); close(row("R5", "power").applied, 144 / 990, 1e-4);
assert.equal(T.check(project, {worstCase: false}).rows.find(r => r.ref === "R5").status, "unknown");
// LEDs: (5 − 0 − 2.0)/330 = 9.09 mA vs 20 mA; the blue one (5 − 3)/330 = 6.06 mA vs 5 mA fails.
close(row("D1", "current").applied, 3 / 330, 1e-6); assert.equal(row("D1", "current").status, "ok");
close(row("D2", "current").applied, 2 / 330, 1e-6); assert.equal(row("D2", "current").status, "fail");
// Diode D3: pin 1 (K) on +12 V, pin 2 (A) on GND: 12 V reverse against 75 V (80 % → 60 V).
assert.equal(row("D3", "reverse").applied, 12); assert.equal(row("D3", "reverse").status, "ok");
assert.equal(row("D3", "current").status, "unknown", "directly across rails: not computable");
// Temperature derating: at 130 °C R2's allowed power is 0.25·25/85 = 0.0735 W: over the rating.
const hot = T.check(project, {ambient: 130}).rows.find(r => r.ref === "R2");
close(hot.rating, .25 * 25 / 85, 1e-4); assert.equal(hot.status, "fail");
// Overrides and supply margin.
assert.equal(T.check(project, {voltages: {"+12V": 15}}).rows.find(r => r.ref === "C1").applied, 15);
close(T.check(project, {supplyMargin: 10}).rows.find(r => r.ref === "C1").applied, 13.2, 1e-9);
// SPICE operating point (as the SPICE extension's spice.simulate returns it): node voltages and device current.
const sp = T.check(project, {spice: {nodes: {"+12V": 11.5, SIG: 2}, devices: {D1: {type: "D", id: .0123}}}});
assert.equal(sp.rows.find(r => r.ref === "C1").applied, 11.5); assert.match(sp.rows.find(r => r.ref === "C1").basis, /^SPICE \.op/);
close(sp.rows.find(r => r.ref === "R5").applied, 4 / 990, 1e-6); assert.equal(sp.rows.find(r => r.ref === "D1").applied, .0123);
// Variant: C1 not fitted, C2's rating overridden to 6.3 V (3.3 V > 3.15 V).
const lite = T.check(project, {variant: "Lite"});
assert.ok(!lite.rows.some(r => r.ref === "C1")); assert.equal(lite.rows.find(r => r.ref === "C2").status, "warn"); assert.equal(lite.variant.name, "Lite");
assert.ok(lite.notes.some(n => /not fitted/.test(n)));

// ---- the ratings are those of the part that is fitted, and an unknown voltage is never fine ----------------------
{
  const alu = {MPN: "EEH-50", Description: "CAP ALUM POLY HYB 120UF 50V SMD", Link: "https://example.com/www-data/x7r.pdf"};
  const cap = {id: "cp", name: "EEE-25", value: "470uF", description: "CAP ALUM 470UF 25V", parameters: {MPN: "EEE-25", "Voltage - Rated": "25V"}, footprint: fp("CAP")};
  const at = (id, net, extra) => ({...part(id, "C" + id, "c16", net, "GND"), def: "cp", value: "470uF", ...extra});
  const p = {name: "Fitted", library: [...lib, cap], documents: [{...board, items: [at("1", "+12V"), at("2", "+12V", {parameters: {MPN: "OTHER"}}), at("3", "DCBUS")]}], variants: [{id: "v", name: "48V", parts: {"L-C1": {alternate: {value: "120uF", params: alu}}}}]};
  const of = (ref, options) => { const r = T.check(p, options).rows.find(x => x.ref === ref); return [r.rating, r.class, r.status, r.mpn]; };
  assert.deepEqual(of("C1", {}), [25, "electrolytic", "ok", "EEE-25"]);
  assert.deepEqual(of("C1", {variant: "48V"}), [50, "electrolytic", "ok", "EEH-50"], "the part of the variant, and not what its address or the base part says");
  assert.deepEqual(of("C2", {}), [null, "other", "missing", "OTHER"], "a placed part with another number has not the rating of the library part");
  const open = T.check(p, {}).rows.find(r => r.ref === "C3");
  assert.deepEqual([open.status, open.applied, T.check(p, {voltages: {DCBUS: 48}}).rows.find(r => r.ref === "C3").status], ["unknown", null, "fail"]);
  assert.match(open.detail, /No voltage is known for DCBUS\. The part is within its limit up to 20 V/);
}

// ---- schematic design (project-wide nets, power ports) -------------------------------------------
{
  const ex = WaffleParts.example(), sch = ex.documents.find(d => d.kind === "schematic");
  const r = T.check(ex, {voltages: {VDD: 5}});
  const c2 = r.rows.find(x => x.ref === "C2");
  assert.ok(c2 && c2.nets.includes("VDD") && c2.nets.includes("GND"), "nets from the schematic");
  assert.equal(c2.applied, 5); assert.equal(c2.status, "missing");
  assert.equal(c2.docId, sch.id, "rows cross-probe to the schematic part");
  assert.equal(r.nets.GND.v, 0);
}

// ---- MCP op ----------------------------------------------------------------------------------------
{
  const out = T.headless({failing_only: true}, {project: () => project, page: items => ({total: items.length, items})});
  assert.ok(out.items.every(i => ["fail", "warn", "missing"].includes(i.status)));
  assert.ok(out.items.some(i => i.ref === "R1" && i.status === "fail"));
  assert.equal(out.net_voltages["+12V"].v, 12);
  const ask = a => T.headless({refs: ["c1"], voltages: {"+12V": 5}, ...a}, {project: () => project}), one = ask();
  assert.equal(one.items.length, 1); assert.equal(one.items[0].status, "ok");
  assert.deepEqual(one.counts, {fail: 0, warn: 0, missing: 0, unknown: 0, ok: 1}, "the counts are of what was asked for");
  const failing = ask({failing_only: true});
  assert.deepEqual([failing.items.length, failing.counts], [0, one.counts], "failing_only leaves out rows, not counts");
  assert.ok(!out.items.some(i => /rating .* W rating/.test(i.detail)));
  JSON.stringify(out);
}

// ---- indexed lookup parity: shared-GND schematic pin names, SPICE case-folding, headless refs ---
{
  const schLib = [
    {id: "led_sym", name: "LED red", value: "LED red", parameters: {If: "20mA"}, symbol: {pins: [{number: "1", name: "A", x: -5, y: 0}, {number: "2", name: "K", x: 5, y: 0}]}},
    {id: "cap_sym", name: "Cap", value: "100nF", parameters: {Voltage: "16V", Dielectric: "X7R"}, symbol: {pins: [{number: "1", name: "1", x: -5, y: 0}, {number: "2", name: "2", x: 5, y: 0}]}}
  ];
  const schItems = [];
  const spiceNodes = {gnd: 0, GND: 99, v_rail: 10, V_RAIL: 99}; // first-key-wins case collision parity
  for (let i = 0; i < 60; i++) {
    const x = (i % 10) * 30, y = Math.floor(i / 10) * 30;
    const isLed = i < 5;
    schItems.push({id: "sp_" + i, kind: "part", ref: (isLed ? "D" : "C") + (i + 1), def: isLed ? "led_sym" : "cap_sym", value: isLed ? "LED red" : "100nF", x, y, angle: 0});
    // Pin 1 on GND (anode for LED -> reverse biased by V_RAIL on pin 2 cathode!)
    schItems.push({id: "sg_" + i, kind: "power", text: "GND", x: x - 5, y});
    schItems.push({id: "sn_" + i, kind: "netlabel", text: "V_RAIL", x: x + 5, y});
  }
  const schProj = {name: "StressIdx", library: schLib, documents: [{id: "sch1", kind: "schematic", name: "Sheet1", items: schItems}]};
  const rIdx = T.check(schProj, {spice: {nodes: spiceNodes}});
  assert.equal(rIdx.nets.GND.v, 0, "first-key-wins case-insensitive SPICE lookup must pick gnd=0 over GND=99");
  assert.equal(rIdx.nets.V_RAIL.v, 10, "first-key-wins case-insensitive SPICE lookup must pick v_rail=10 over V_RAIL=99");
  // LEDs have symbol pin 1=A (GND=0V), pin 2=K (V_RAIL=10V) -> reverse bias = 10V (fails 5V LED reverse limit).
  const d1Rev = rIdx.rows.find(r => r.ref === "D1" && r.check === "reverse");
  assert.ok(d1Rev && d1Rev.applied === 10 && d1Rev.status === "fail", "per-part pinEntries index must resolve symbol pin names A/K accurately");
  // Headless refs by mixed ID and case-insensitive designator, plus unknown ref refusal.
  const hMix = T.headless({refs: ["sp_0", "c6", "D2"], node_voltages: spiceNodes}, {project: () => schProj});
  assert.ok(hMix.items.some(i => i.ref === "D1") && hMix.items.some(i => i.ref === "C6") && hMix.items.some(i => i.ref === "D2"));
  assert.throws(() => T.headless({refs: ["C6", "NO_SUCH_REF"]}, {project: () => schProj}), /NO_SUCH_REF/);
}

// ---- diode series() O(1) early-exit parity on shared large unknown bus net -------------------
{
  const items = [];
  // 1 diode with a single series resistor (computable current), plus 150 diodes & 300 resistors sharing an unknown bus (not computable).
  items.push(part("p_r_solo", "R1", "r330", "+5V", "SOLO_N"), part("p_d_solo", "D1", "led", "GND", "SOLO_N"));
  for (let i = 0; i < 150; i++) items.push(part("p_db_" + i, "D" + (i + 2), "led", "GND", "SHARED_UNK"));
  for (let i = 0; i < 300; i++) items.push(part("p_rb_" + i, "R" + (i + 2), "r330", "+5V", "SHARED_UNK"));
  const busProj = {name: "StressBus", library: lib, documents: [{id: "b_bus", kind: "pcb", name: "Bus", outline: [[0, 0], [50, 0], [50, 50], [0, 50]], items}]};
  const rBus = T.check(busProj, {});
  const solo = rBus.rows.find(r => r.ref === "D1" && r.check === "current");
  close(solo.applied, 3 / 330, 1e-6, "single series resistor diode current remains exact");
  assert.equal(solo.status, "ok");
  const busD = rBus.rows.find(r => r.ref === "D2" && r.check === "current");
  assert.equal(busD.applied, null, "diode on multi-part shared unknown bus has non-computable current");
  assert.equal(busD.status, "unknown");
}

// ---- S3 #3: stress.js never silently swallows WaffleHierarchy.compile errors -----------------
{
  const schProj = WaffleParts.example();
  const prevCompile = WaffleHierarchy.compile;
  WaffleHierarchy.compile = () => { throw Error("boom-stress-hierarchy"); };
  try {
    assert.throws(() => T.check(schProj, {}), /boom-stress-hierarchy/, "stress check propagates hierarchy compile error");
  } finally {
    WaffleHierarchy.compile = prevCompile;
  }
}
console.log("stress ok");
