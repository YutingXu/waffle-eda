"use strict";
const {eq, deq, ok, match, load, near} = require("../support/format2-test.cjs");
load("calculation-intent", "calculation-core", "calculators", "calculation-helpers");
const E = WaffleCalculationCore, H = WaffleCalculationHelpers; let checks = 0;
const ev = (t, o) => { const r = E.evaluate(t, o); eq(r.ok, true, t + ": " + JSON.stringify(r.diagnostic)); checks++; return r; };
const close = (a, b, l) => { near(a, b, 2e-12, l); checks++; };
const fails = (t, pat) => { const r = E.evaluate(t); eq(r.ok, false, t); match(r.diagnostic.message, pat, t);
  ok(r.diagnostic.span[1] > r.diagnostic.span[0] && r.diagnostic.span[1] <= t.length); checks++; };
for (const [expr, disp] of [["3.3k in E24", "3.3 k"], ["nearest E96 3.31k", "3.32 k"], ["nearest E96 3.31kΩ", "3.32 kΩ"], ["3.31 nF in E96", "3.32 nF"],
  ["(50 mil in mil) in E24", "51 mil"], ['bands("gold red violet yellow","auto").resistance', "4.7 kΩ"], ['bands("brown brown black violet yellow","reverse").resistance', "4.7 kΩ"],
  ["awg(24).diameter", "0.5106 mm"], ["awg(24).area", "0.2047 mm²"], ["dbVoltage(2)", "6.021 dB"], ["dbm(1 V, 50 Ω)", "13.01 dBm"], ["0 dBm in mW", "1 mW"], ["1 mW in dBm", "0 dBm"],
  ["0 dBV in V", "1 V"], ["2 V in dBV", "6.021 dBV"], ["period(100 MHz)", "10 ns"], ["frequency(10 ns)", "100 MHz"], ["wavelength(100 MHz,c)", "2.998 m"],
  ["corner(10 kΩ, 1 nF)", "15.92 kHz"], ["divider(5 V, 1 kΩ, 2 kΩ)", "3.333 V"]]) eq(ev(expr).display, disp, expr);
for (const [pat, list] of [[/above zero/i, ["nearest E24 0", "nearestAWG(0 mm)", "dbPower(-1)", "vrms(0 dBm, -50 Ω)", "frequency(-10 ns)"]],
  [/impedance/i, ["0 dBm in V", "1 V in dBm", "0 dBV in W", "0 dBm in dBV", "vrms(0 dBm)", "dbm(1 V)"]], [/reference/i, ["6 dB in V", "vrms(6 dB)"]],
  [/dB/i, ["watts(1 dBV)", "voltageRatio(20 dBm)"]], [/whole gauge/i, ["awg(57)", "awg(2.5)"]],
  [/temperature coefficient/i, ["resistorBands(4.7kΩ, 1%, 6)", "resistorBands(4.7kΩ, 1%, 6, 77 ppm/K)"]],
  [/unexpected|keyword|operator/i, ["3.3k E24"]], [/use nearest/i, ['nearest(3.3k,"E24")']], [/linear/i, ["nearest E24 (3 dBm)"]],
  [/both band orders/i, ['bands("yellow violet black brown brown","auto")']], [/cannot represent/i, ['bands("black violet red gold")']], [/unknown band/i, ['bands("purple black black")']],
  [/without rounding/i, ["resistorBands(4.71kΩ, 5%, 4)"]], [/resistance.*Ω/i, ["resistorBands(4.7k, 5%, 4)"]], [/20%/, ["resistorBands(4.7kΩ, 5%, 3)"]],
  [/tolerance/i, ["resistorBands(4.7kΩ, 3%, 4)"]], [/diameter|area/i, ["nearestAWG(2 Ω)"]], [/requires V/i, ["dbVoltage(2 W, 1 W)"]], [/waveform|crest/i, ["vpp(1 V)"]],
  [/at least one/i, ["vpeak(1 V, 0.5)"]], [/propagation speed/i, ["wavelength(100 MHz)"]], [/metre\/s/i, ["wavelength(100 MHz, 2)"]],
  [/requires Hz/i, ["period(100M)"]], [/requires Ω/i, ["corner(10k, 1n)"]], [/dimensionless/i, ["awg(0 V)"]]]) for (const expr of list) fails(expr, pat);
close(E.as(ev("50 mil in E24"), "mil"), 51, "mil E24"); close(ev("nearest E96 3.31k").metadata.signedRelativeError, 0.0030211480362537764, "E96 err");
close(ev("nearestAWG(0.5 mm)").metadata.signedRelativeError, 0.0211184541251447, "awg d"); close(ev("nearestAWG(0.2 mm²)").metadata.signedRelativeError, 0.023651540735610495, "awg a");
for (const [series, req, nom, last] of [["E3", 2.3, 2.2, 4.7], ["E6", 4.9, 4.7, 6.8], ["E12", 3.92, 3.9, 8.2], ["E24", 7.46, 7.5, 9.1],
  ["E48", 4.88, 4.87, 9.53], ["E96", 3.31, 3.32, 9.76], ["E192", 9.19, 9.20, 9.88]]) {
  const at = x => ev("nearest " + series + " " + x).value, tie = Math.sqrt(last * 10);
  deq([at(req), at(tie), at(tie * (1 - 1e-10)), at(tie * (1 + 1e-10)), at(9.999e-15)], [nom, last, last, 10, 1e-14], series);
}
for (const [text, res, tol, dig, mult, tcr] of [["green blue red", 5600, 20, 2, 100], ["yellow violet red gold", 4700, 5, 2, 100],
  ["yellow violet black brown brown", 4700, 1, 3, 10], ["red violet black orange silver", 270000, 10, 3, 1000], ["blue grey black green gold black", 68e6, 5, 3, 1e5, 250],
  ["red white pink orange", 0.029, 0.05, 2, 0.001], ["brown black silver yellow", 0.1, 0.02, 2, 0.01], ["brown black black pink grey grey", 0.1, 0.01, 3, 0.001, 1]]) {
  const q = ev('bands("' + text + '")'), f = q.fields, terms = text.split(" ");
  close(f.resistance.value, res, text); close(E.as(f.tolerance, "%"), tol, text); if (tcr != null) close(E.as(f.tcr, "ppm/K"), tcr, text);
  deq([f.digitCount.value, f.multiplier.value, q.metadata.bands.map(b => b.name), q.metadata.bands.every(b => /^#[0-9a-f]{6}$/.test(b.swatch)),
    ev("resistorBands(" + res + " Ω," + tol + "%," + terms.length + (tcr == null ? "" : "," + tcr + " ppm/K") + ")").metadata.bands.map(b => b.name)], [dig, mult, terms, true, terms]);
}
for (const [g, mm, mm2] of [['"0000"', 11.684, 107.21930257703052], ['"000"', 10.404902483053985, 85.028772574277663],
  ['"00"', 9.265833249046815, 67.43088223591081], ['"0"', 8.251462802171463, 53.47512073211764], ["24", 0.51055922706257235, 0.20473030814712210],
  ["36", 0.127, 0.012667686977437444], ["56", 0.012494907352710485, 0.00012261848950449657]]) {
  const f = ev("awg(" + g + ")").fields; close(E.as(f.diameter, "mm"), mm, g); close(E.as(f.area, "mm²"), mm2, g);
  deq([ev("nearestAWG(" + mm + " mm)").fields.gauge.value, ev("nearestAWG(" + mm2 + " mm²)").fields.gauge.value], [f.gauge.value, f.gauge.value]);
}
for (const [text, exp] of [["dbPower(2)", 3.010299956639812], ["dbVoltage(2 V, 1 V)", 6.020599913279624], ["powerRatio(20 dB)", 100], ["voltageRatio(20 dB)", 10],
  ["dbm(1 mW)", 0], ["watts(0 dBm)", 0.001], ["watts(-30 dBm)", 0.000001], ["dbm(1 V, 50 Ω)", 13.010299956639812], ["vrms(0 dBm, 50 Ω)", 0.22360679774997897],
  ["dbv(1 V)", 0], ["vrms(-20 dBV)", 0.1], ["vrms(6 dB, 2 V)", 3.990524629937759], ["watts(10 dB, 2 W)", 20], ['vpeak(1 V, "triangle")', 1.7320508075688773],
  ['vpp(1 V, "sine")', 2.8284271247461901], ["vpeak(1 V, 2.5)", 2.5], ["wavelength(100 MHz, c)", 2.99792458], ["corner(1e308 Ω, 1e-308 F)", 0.15915494309189534]]) close(ev(text).value, exp, text);
const stable = ev("nearest E24 (3.3kΩ ± 1%)"), cross = ev("nearest E6 (8.25 ± 0.2)"), gauges = ev("nearestAWG(0.51 mm ± 15%)").fields.gauge, rc = ev("corner((10 kΩ ± 1%), (1 nF ± 5%))");
close(rc.worst.min, 15007.538245346095, "rc min"); close(rc.worst.max, 16922.375661020238, "rc max"); close(rc.rss, 811.5341605103235, "rc rss");
const bindings = {R5: {raw: "4k7", unit: "Ω", label: "R5", sourceId: "part/r5", tolerance: null},
  R6: {raw: "1k", unit: "Ω", label: "R6", sourceId: "part/r6", tolerance: {relative: .01}}, Vin: {raw: "2", unit: "V", label: "Vin", sourceId: "net/in", tolerance: {relative: .01}}};
const shared = ev("dbVoltage(Vin, Vin)", {bindings}), div = ev("divider(5 V, R6, R6)", {bindings});
ok(cross.worst.min <= 6.8 && cross.worst.max >= 10 && gauges.worst.min <= 23 && gauges.worst.max >= 25); match(cross.rssReason, /step/);
deq([ev("nearest E96 3.31k").dimensions, ev("3.3E24").value, stable.worst, stable.rss, cross.rss, gauges.rss, ev("vrms(0 dBm, 50 Ω)").metadata.impedanceOhms,
  ev("vrms(0 dBm, 50 Ω)").metadata.voltage, ev("wavelength(100 MHz, c)").metadata.medium, ev("wavelength(100 MHz, 200000000 metre/s)").value,
  ev("wavelength(100 MHz, 200000000 metre/s)").metadata.speedMetresPerSecond, ev("resistorBands(R5, 5%, 4)", {bindings}).warnings.includes("tolerance unknown: R5"),
  ev("resistorBands(R5, 5%, 4).resistance", {bindings}).warnings.includes("tolerance unknown: R5"), ev("resistorBands(R6, 1%, 5).resistance", {bindings}).value,
  shared.worst, shared.rss, div.rss, div.warnings.some(w => w.includes("conservative")),
  H.catalogue.every(s => s.name && s.args.length && s.domain && s.result && s.tolerance && s.minArgs > 0 && s.minArgs <= s.maxArgs),
  H.catalogue.filter(s => s.minArgs < s.maxArgs).map(s => s.name), H.names.includes("nearest") && H.names.includes("resistorBands")],
[[0, 0, 0, 0, 0, 0, 0], 3.3e24, {min: 3300, max: 3300}, 0, null, null, 50, "RMS", "vacuum", 2, 200000000, true, true, 1000, {min: 0, max: 0}, 0, 0, true, true,
  ["bands", "resistorBands", "dbPower", "dbVoltage", "dbm", "watts", "vrms"], true]);
console.log("engineering helper catalogue: " + checks + " numerical, domain and display checks");
