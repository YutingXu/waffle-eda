"use strict";
// SPICE model ladder and generic templates (extensions/spice/models.js):
// engineering notation, provenance/rungs, template benches, goldens, pin mapping, assignments & coverage budget.
// node tests/analysis/spice-models.cjs, or scripts/test-jsc.sh spice-models
const assert = require("node:assert/strict");
const {near, pin, comp} = require("./support/spice-helpers.cjs");
const S = require("../../extensions/spice/spice.js"), M = require("../../extensions/spice/models.js"), X = require("../../extensions/spice/export.js"), T = M.TEMPLATES;

// ------------------------------------------------------------------ numbers & provenance/rungs
for (const [t, v] of [["1 MHz", 1e6], ["350 kHz", 350e3], ["10 mA", 0.01], ["50 mΩ", 0.05], ["4k7", 4700], ["2.2µ", 2.2e-6], ["1meg", 1e6], ["100 dB", 100], ["±15 V", 15], ["0.5 V/µs", 0.5], ["3.3", 3.3], ["1M", 1e6], ["1m", 1e-3], ["250 µA", 250e-6]])
  near(t, M.hnum(t), v, 1e-12);
assert.ok(Number.isNaN(M.hnum("abc")));
assert.deepEqual([M.supply("±15 V"), M.supply("2.7–5.5 V"), M.supply("5 V")], [{lo: -15, hi: 15}, {lo: 0, hi: 5.5}, {lo: 0, hi: 5}]);
{
  const v = M.values(T.opamp, {GBW: {v: "350 kHz", src: "datasheet", page: 5, quote: "Gain-bandwidth product 350 kHz"}, Vos: "2u"});
  assert.deepEqual([v.vals.GBW, v.recs.GBW.src, v.recs.GBW.page, v.recs.Vos.src, v.recs.SR.src], [350e3, "datasheet", "5", "user", "derived"]);
  near("SR derived from GBW", v.vals.SR, 0.175, 1e-9);
  assert.ok(v.defaults.includes("Rails") && v.defaults.includes("Rout") && !v.defaults.includes("GBW"));
  assert.equal(M.rungOf(T.opamp, v.recs, {check: {passed: true}}), "Generic");
  const all = {GBW: {v: "350k", src: "datasheet"}, Rails: {v: "RRIO", src: "user"}, Supply: {v: "1.8 to 5.5 V", src: "datasheet"}};
  const r = M.values(T.opamp, all).recs;
  assert.equal(M.rungOf(T.opamp, r, {check: {passed: true}}), "Fitted");
  assert.equal(M.rungOf(T.opamp, r, {}), "Generic");
  assert.equal(M.rungOf(T.opamp, M.values(T.opamp, {...all, GBW: {v: "350k", src: "ai", quote: "350 kHz"}}).recs, {check: {passed: true}}), "Generic");
  assert.equal(M.rungOf(T.opamp, M.values(T.opamp, {...all, GBW: {v: "350k", src: "placeholder"}}).recs, {check: {passed: true}}), "Generic");
  assert.equal(M.rungOf(T.opamp, M.values(T.opamp, {GBW: "1 MHz", Rails: "RRO", Supply: "5 V"}).recs, {placeholder: true}), "Fitted");
  assert.equal(M.rec({v: "1", src: "made-up"}).src, "ai");
  assert.deepEqual([M.rungOf(T.load, {}), M.rungOf(T["opamp-ideal"], {})], ["Load-only", "Ideal"]);
  assert.match(M.instantiate(T.opamp, {}).error || "", /^$/);
  assert.match(M.instantiate(T.opamp, {GBW: "fast"}).error, /bad value for GBW/);
  assert.match(M.instantiate(T.opamp, {Rails: "sometimes"}).error, /bad value for Rails/);
  assert.match(M.template("opamp@7").error, /not in this Waffle/); assert.match(M.template("vacuum-tube").error, /unknown template/);
}

// ------------------------------------------------------------------ every template's bench, fitters & goldens
{
  for (const [id, t] of Object.entries(T)) {
    const r = M.benchCheck(t, {});
    assert.ok(r.passed, id + " defaults: " + JSON.stringify(r.measures.filter(m => m.ok === false || m.error)));
  }
  for (const [id, params, keys] of [
    ["opamp", {GBW: "350 kHz", SR: "0.16 V/µs", Supply: "±2.5 V", Rails: "RRIO", Aol: "130 dB", Iq: "17 µA"}, ["GBW", "SR", "Aol"]],
    ["opamp", {GBW: "10 MHz", SR: "20 V/µs", Supply: "±15 V", Rails: "none", PM: "45"}, ["GBW", "SR"]],
    ["diode", {Vf: "0.62 V", If: "1 mA", Vf2: "0.72 V", If2: "10 mA"}, ["Vf", "Vf2"]],
    ["diode", {Vf: "0.62 V", If: "1 mA", Vf2: "0.72 V", If2: "10 mA", Vf3: "1.0 V", If3: "200 mA"}, ["Vf", "Vf2", "Vf3"]],
    ["diode", {Type: "Schottky", Vf: "0.3 V", If: "10 mA"}, ["Vf"]],
    ["zener", {Vz: "3.3 V", Izt: "5 mA", Zzt: "95 Ω"}, ["Vz"]],
    ["led", {Colour: "blue", Vf: "2.9 V", If: "5 mA", Vf2: "3.2 V", If2: "20 mA"}, ["Vf", "Vf2"]],
    ["mosfet", {Polarity: "N", Vth: "1.3 V", Rds: "3.5 Ω", VgsR: "4.5 V"}, ["Rds", "Vth"]],
    ["mosfet", {Polarity: "P", Vth: "-1.6 V", Rds: "50 mΩ", VgsR: "-4.5 V", Ith: "1 mA"}, ["Rds", "Vth"]],
    ["bjt", {Polarity: "PNP", hFE: "180", Ic: "10 mA", Vbe: "0.72"}, ["hFE"]],
    ["ldo", {Vout: "1.8 V", Vdo: "250 mV", Ido: "300 mA", PSRR: "70 dB", BW: "200 kHz"}, ["Vout", "Vdo", "PSRR"]],
    ["comparator", {Output: "open-drain", tpd: "200 ns", Hyst: "20 mV", Supply: "3.3 V"}, ["tpd", "Hyst"]],
    ["logic", {Function: "nand", Family: "ttl", Supply: "5 V", tpd: "8 ns"}, ["tpd"]],
    ["logic", {Function: "not", Schmitt: "yes", Supply: "3.3 V"}, ["tpd"]],
    ["crystal", {f: "32.768 kHz", CL: "12.5 pF", ESR: "70 kΩ", C0: "1.5 pF", C1: "3 fF"}, ["f", "ESR"]],
    ["ferrite", {Z100: "698.5 Ω", Points: "10:75.42, 1000:159.33"}, ["Z100"]],
    ["capacitor", {C: "10 µF", Case: "0805", ESR: "5 mΩ", Dielectric: "X5R", Vrated: "10 V"}, ["C"]],
    ["inductor", {L: "4.7 µH", DCR: "50 mΩ", SRF: "60 MHz"}, ["L"]]
  ]) {
    const r = M.benchCheck(T[id], params);
    assert.ok(r.passed, id + ": " + JSON.stringify(r.measures.map(m => [m.key, m.got, m.want, m.error])));
    for (const k of keys) assert.ok(r.measures.find(m => m.key === k && m.ok), id + " checks " + k);
  }

  const est = M.instantiate(T.capacitor, {C: "10u", Dielectric: "X5R", Vrated: "10 V", Case: "0603"});
  assert.match(est.model, /class-generic X5R curve, an estimate, not vendor data/);
  assert.match(est.model, /^Bc 1 n1 Q=\{/m); assert.match(est.model, /^Lesl n1 2 5e-10$/m);
  const b = T.capacitor.bias({Bias: "2.5:70, 5:45, 10:25"}), ratio = x => b.r + (1 - b.r) / (1 + (x / b.vk) ** 2);
  for (const [x, y] of [[2.5, 0.7], [5, 0.45], [10, 0.25]]) assert.ok(Math.abs(ratio(x) - y) < 0.06);
  const cb = M.benchCheck(T.capacitor, {C: "10u", Bias: "2.5:70, 5:45, 10:25", Vrated: "10 V", Dielectric: "X5R"}).measures.find(m => m.key === "Cbias");
  near("effective C at half Vrated", cb.got, 10e-6 * 0.45, 0.08);
  assert.equal(T.capacitor.bias({Dielectric: "C0G", Vrated: "50"}), null);

  const j = M.fitJunction([{v: 0.6, i: 1e-3}, {v: 0.7, i: 1e-2}], 1.8);
  near("N from two points", j.n, 0.1 / (S.VT * Math.log(10)), 1e-12);
  near("IS reproduces first point", j.n * S.VT * Math.log(1e-3 / j.is), 0.6, 1e-12);
  const {kp, vt} = T.mosfet.fit({Vth: 2, Ith: 250e-6, Rds: 0.1, VgsR: 10});
  near("Rds(on)", 1 / (kp * (10 - vt)), 0.1, 1e-9); near("Id at Vth", kp / 2 * (2 - vt) ** 2, 250e-6, 1e-6);

  const hash = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16); };
  const now = Object.fromEntries(Object.entries(T).map(([id, t]) => [id + "@" + t.v, hash(M.instantiate(t, {}).model)]));
  if (process.env.ATRIUM_UPDATE_GOLDEN) require("node:fs").writeFileSync(__dirname + "/spice-models-golden.json", JSON.stringify(now, null, 1) + "\n");
  else assert.deepEqual(now, require("./spice-models-golden.json"), "template netlists changed: bump the template version");
  for (const t of Object.values(T)) { assert.ok(t.notModelled.length); assert.match(M.instantiate(t, {}).model, /not a vendor model/); }
}

// ------------------------------------------------------------------ netlister: placeholders, assignments, coverage & 500-part budget
const phDef = (id, family, params, pins) => ({id, name: family + " (placeholder)", generic: {role: "placeholder", family, params}, pins: pins.map(([number, fn, unit]) => ({number, fn, ...(unit !== undefined ? {unit} : {})}))});
const defs = [
  phDef("ph-opamp2", "opamp", {units: 2}, [["1", "OUT", 1], ["2", "IN-", 1], ["3", "IN+", 1], ["4", "V-", 0], ["5", "IN+", 2], ["6", "IN-", 2], ["7", "OUT", 2], ["8", "V+", 0]]),
  phDef("ph-ldo", "ldo", {en: true}, [["1", "VIN"], ["2", "GND"], ["3", "EN"], ["5", "VOUT"]]),
  phDef("ph-nmos", "mosfet", {polarity: "n"}, [["1", "G"], ["2", "S"], ["3", "D"]]),
  phDef("ph-not", "logic", {function: "not", inputs: 1, units: 1}, [["2", "IN1", 1], ["3", "GND", 0], ["4", "OUT", 1], ["5", "V+", 0]]),
  phDef("ph-ram", "memory", {bus: "spi"}, [["1", "CS#"], ["4", "GND"], ["8", "V+"]]),
  phDef("ph-sw", "switch", {type: "spst"}, [["1", "A"], ["2", "B"]]),
  {id: "lm", name: "LM321", parameters: {}}
];
const netlist = {components: [
  comp("v1", "V1", "5V", [pin(1, "+", "VIN"), pin(2, "-", "GND")]), comp("vs", "V2", "", [pin(1, "+", "SIG"), pin(2, "-", "GND")]), comp("v5", "V5", "5V", [pin(1, "+", "V5"), pin(2, "-", "GND")]),
  comp("u1a", "U1", "Op-amp", [pin(1, "1", "MID"), pin(2, "2", "FB1"), pin(3, "3", "SIG"), pin(4, "4", "GND"), pin(5, "5", "NC_U1_5"), pin(6, "6", "NC_U1_6"), pin(7, "7", "NC_U1_7"), pin(8, "8", "V5")]),
  comp("u1b", "U1", "Op-amp", [pin(1, "1", "NC_U1_1"), pin(2, "2", "NC_U1_2"), pin(3, "3", "NC_U1_3"), pin(4, "4", "GND"), pin(5, "5", "MID"), pin(6, "6", "OUT"), pin(7, "7", "OUT"), pin(8, "8", "V5")]),
  comp("rf", "R1", "10k", [pin(1, "1", "MID"), pin(2, "2", "FB1")]), comp("rg", "R2", "10k", [pin(1, "1", "FB1"), pin(2, "2", "GND")]),
  comp("u2", "U2", "LDO", [pin(1, "1", "VIN"), pin(2, "2", "GND"), pin(3, "3", "NC_U2_3"), pin(5, "5", "V3")]),
  comp("rl", "R3", "33", [pin(1, "1", "V3"), pin(2, "2", "GND")]), comp("c3", "C3", "1u", [pin(1, "1", "V3"), pin(2, "2", "GND")]),
  comp("q1", "Q1", "N-channel", [pin(1, "1", "V3"), pin(2, "2", "GND"), pin(3, "3", "DRN")]), comp("rd", "R4", "1k", [pin(1, "1", "V5"), pin(2, "2", "DRN")]),
  comp("u3", "U3", "NOT", [pin(2, "2", "DRN"), pin(3, "3", "GND"), pin(4, "4", "INV"), pin(5, "5", "V3")]),
  comp("u4", "U4", "NOR", [pin(1, "1", "V3"), pin(4, "4", "GND"), pin(8, "8", "V3")]),
  comp("s1", "SW1", "SPST", [pin(1, "1", "V5"), pin(2, "2", "SWN")]), comp("rs", "R5", "1k", [pin(1, "1", "SWN"), pin(2, "2", "GND")]),
  comp("u5", "U5", "LM321", [pin(1, "+IN", "SIG"), pin(3, "-IN", "B5"), pin(4, "OUT", "B5"), pin(5, "V+", "V5"), pin(2, "V-", "GND")]),
  comp("j1", "J1", "Header", [pin(1, "1", "V5"), pin(2, "2", "GND")]), comp("y1", "Y1", "16 MHz", [pin(1, "1", "XI"), pin(2, "2", "XO")])
]};
const parts = [
  {id: "v1", ref: "V1"}, {id: "vs", ref: "V2", parameters: {DC: "1"}},
  {id: "u1a", ref: "U1", def: "ph-opamp2", parameters: {GBW: "1 MHz", "Rail-to-rail": "Input and output", Supply: "5 V"}}, {id: "u1b", ref: "U1", def: "ph-opamp2"},
  {id: "u2", ref: "U2", def: "ph-ldo", parameters: {Vout: "3.3 V", Iout: "300 mA"}}, {id: "q1", ref: "Q1", def: "ph-nmos", parameters: {"Rds(on)": "50 mΩ"}},
  {id: "u3", ref: "U3", def: "ph-not"}, {id: "u4", ref: "U4", def: "ph-ram"}, {id: "s1", ref: "SW1", def: "ph-sw"}, {id: "u5", ref: "U5", def: "lm"}
];
{
  const out = X.exportNetlist({title: "Placeholders", netlist, parts, defs});
  const row = ref => out.coverage.rows.find(r => r.ref === ref), line = ref => out.elements.filter(e => e.ref === ref).map(e => e.line);
  const u1 = line("U1"); assert.equal(u1.length, 2);
  assert.match(u1[0], /^XU1_A SIG FB1 MID V5 0 ATR_OPAMP_\w+$/); assert.match(u1[1], /^XU1_B MID OUT OUT V5 0 ATR_OPAMP_\w+$/);
  assert.deepEqual([row("U1").rung, row("U1").units, row("U1").placeholder], ["Fitted", 2, "opamp"]);
  assert.match(line("U2")[0], /^XU2 VIN V3 0 ATR_LDO_\w+$/);
  assert.equal(row("U2").rung, "Generic"); assert.ok(row("U2").defaultFields.includes("Vdo") && row("U2").notes.some(n => /EN not connected: tied to VIN/.test(n)));
  assert.match(line("Q1")[0], /^XQ1 DRN V3 0 ATR_MOSFET_\w+$/); assert.match(line("U3")[0], /^XU3 DRN INV V3 0 ATR_LOGIC_\w+$/);
  assert.equal(row("U4").rung, "Load-only"); assert.match(line("U4")[0], /^XU4 V3 0 ATR_LOAD_\w+$/); assert.match(line("SW1")[0], /^XSW1 V5 SWN ATR_SWITCH_\w+$/);
  assert.deepEqual([row("U5").rung, row("U5").suggest, row("Y1").rung, row("Y1").suggest, row("J1").rung], ["Missing", "opamp", "Missing", "crystal", "Excluded"]);
  assert.match(out.text, /^\* U1: Fitted opamp@1 .*from placeholder$/m);
  assert.match(out.text, /^\*   Rout = 50 Ω \(Waffle default\)$/m); assert.match(out.text, /^\* U5 omitted \(Missing\): /m);
  const r = S.simulate(out.text, {type: "op"});
  near("U1A follower", r.nodes.MID, 2, 1e-3); near("U1B follower", r.nodes.OUT, 2, 2e-3); near("LDO output", r.nodes.V3, 3.3, 0.01);
  assert.ok(r.nodes.DRN < 0.1 && Math.abs(r.nodes.SWN) < 1e-4 && -r.currents.V1 > 0.1 && -r.currents.V1 < 0.11);
  near("NOT of low", r.nodes.INV, 3.3, 0.01);
  assert.ok(["Missing", "Fitted", "Generic"].includes(X.exportNetlist({netlist, parts, defs: defs.map(d => ({...d, pins: undefined}))}).coverage.rows.find(x => x.ref === "U1").rung));

  const assign = {
    "part:u5": {template: "opamp@1", params: M.fromPart("opamp", netlist.components.at(-3), defs.at(-1), {})},
    "part:y1": {template: "crystal@1", params: M.fromPart("crystal", netlist.components.at(-1), {}, {})},
    "part:j1": {exclude: "board connector: a port in a bench later"}, "part:s1": {template: "switch@1", params: {State: "closed"}}
  };
  const out2 = X.exportNetlist({netlist, parts, defs, assign}), row2 = ref => out2.coverage.rows.find(r => r.ref === ref);
  assert.equal(row2("U5").rung, "Generic"); assert.match(out2.elements.find(e => e.ref === "U5").line, /^XU5 SIG B5 B5 V5 0 ATR_OPAMP_/);
  assert.equal(row2("Y1").rung, "Generic"); assert.equal(M.values(T.crystal, assign["part:y1"].params).vals.f, 16e6);
  assert.equal(row2("J1").rung, "Excluded"); assert.match(out2.text, /^\* J1 omitted \(Excluded\): board connector/m);
  const r2 = S.simulate(out2.text, {type: "op"});
  near("U5 follower", r2.nodes.B5, 1, 1e-3); near("closed switch", r2.nodes.SWN, 5 * 1000 / 1000.05, 1e-4);
  assert.equal(out2.coverage.counts.Missing || 0, 0);
  assert.equal(X.exportNetlist({netlist, parts: parts.map(p => (p.id === "u5" ? {...p, sim: {model: {kind: "template", id: "opamp-ideal@1"}}} : p)), defs}).coverage.rows.find(x => x.ref === "U5").rung, "Ideal");
  assert.match(X.exportNetlist({netlist, parts, defs, assign: {"part:u5": {template: "opamp@9"}}}).coverage.rows.find(x => x.ref === "U5").reason, /opamp@9 is not in this Waffle/);
  assert.equal(X.exportNetlist({netlist, parts: parts.map(p => (p.id === "u2" ? {...p, parameters: {"Spice.Exclude": "1"}} : p)), defs}).coverage.rows.find(x => x.ref === "U2").rung, "Excluded");
  console.log("PASS netlister: placeholders by pin.fn (2 units), Use generic, exclude, sim records, versions");
}
{
  const comps = [], ps = [];
  for (let i = 0; i < 500; i++) {
    const k = i % 4;
    comps.push(k === 0 ? comp("r" + i, "R" + i, "1k", [pin(1, "1", "N" + i), pin(2, "2", "N" + (i + 1))]) : k === 1 ? comp("c" + i, "C" + i, "1n", [pin(1, "1", "N" + i), pin(2, "2", "GND")])
      : k === 2 ? comp("u" + i, "U" + i, "Op-amp", [pin(1, "1", "N" + i), pin(2, "2", "N" + i), pin(3, "3", "N" + (i - 1)), pin(4, "4", "GND"), pin(8, "8", "V5")]) : comp("j" + i, "J" + i, "Header", [pin(1, "1", "N" + i)]));
    if (k === 2) ps.push({id: "u" + i, ref: "U" + i, def: "ph-opamp2"});
  }
  X.exportNetlist({netlist: {components: comps}, parts: ps, defs});
  const t0 = Date.now(), out = X.exportNetlist({netlist: {components: comps}, parts: ps, defs}), ms = Date.now() - t0;
  assert.equal(out.coverage.total, 500); assert.ok(ms < 250, "coverage of 500 parts took " + ms + " ms");
  console.log("PASS coverage of 500 parts in " + ms + " ms");
}
console.log("spice-models tests passed");
