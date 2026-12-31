"use strict";
const {assert, eq, deq, ok, load, near} = require("../support/format2-test.cjs");
load("calculation-intent", "calculation-core");
const core = WaffleCalculationCore, intent = WaffleCalculationIntent, zero = [0, 0, 0, 0, 0, 0, 0], ohm = [2, 1, -3, -2, 0, 0, 0];
const valid = (s, o) => { const r = core.evaluate(s, o); ok(r.ok, s + " " + JSON.stringify(r.diagnostic)); return r; };
const fails = (s, code, o) => { const r = core.evaluate(s, o); deq([r.ok, r.diagnostic.code], [false, code], s); ok(r.diagnostic.span[0] >= 0 && r.diagnostic.span[1] <= s.length, s); };
for (const [s, d] of [["10k || 4.7k", "3.197 k"], ["10kΩ ∥ 4.7kΩ", "3.197 kΩ"], ["1/(2π·10k·10n)", "1.592 k"], ["1/(2*pi*10k*10n)", "1.592 k"],
  ["3.3V/10mA", "330 Ω"], ["50 mil in mm", "1.27 mm"], ["20·log10(2)", "6.021 dB"], ["2**3**2", "512"], ["-2^2", "-4"], ["(-2)^2", "4"], ["2^-3", "125 m"],
  ["(2*pi)**2", "39.48"], ["sin(90deg)", "1"], ["sqrt(4 mm²)", "2 mm"], ["-20 °C in K", "253.1 K"], ["(-8)^(1/3)", "-2"], ["5 kΩ - 10k ohm", "-5 kΩ"],
  ["0 °C + 5 Δ°C", "5 °C"], ["1 kg*metre/s² in N", "1 N"], ["1 kg*metre/s^2 in N", "1 N"], ["1 kg * metre / s² in N", "1 N"], ["1 V/A/s in Ω/s", "1 Ω/s"],
  ["(2 s) ^ 2 in s^2", "4 s^2"], ["2 s^2 in s²", "2 s²"], ["200000000 m/s / 100 MHz", "2 m"], ["max(0 °C, 100 °C)", "100 °C"], ["min(0 °C, 100 °C)", "0 °C"],
  ["max(20 °C)", "20 °C"], ["max(300 K, 0 °C)", "26.85 °C"], ["5 Δ°C + 20 °C", "25 °C"], ["5 K + 20 °C", "25 °C"], ["sum(5 Δ°C, 20 °C)", "25 °C"],
  ["average(20 °C, 30 °C)", "25 °C"], ["average(5 Δ°C, 10 Δ°C)", "7.5 Δ°C"], ["5 Δ°C + 5 Δ°C", "10 Δ°C"], ["abs(-5 Δ°C)", "5 Δ°C"], ["5 % + 10 %", "15 %"],
  ["max(5 %, 10 %)", "10 %"], ["average(5 %, 10 %)", "7.5 %"], ["abs(-5 %)", "5 %"], ["abs(-30 deg)", "30 °"], ["average(5 Δ°C, 10 K)", "7.5 Δ°C"],
  ["average(30 deg, 60 deg)", "45 °"], ["average(30 deg, 1 rad)", "0.7618 rad"]]) eq(valid(s).display, d, s);
for (const [s, v] of [["10k || 4.7k", 470000 / 147], ["10m", .01], ["10M", 1e7], ["10meg", 1e7], ["10µ", 1e-5], ["10μ", 1e-5], ["10u", 1e-5],
  ["2 in", .0508], ["3.3E24", 3.3e24], ["10m/2", .005], ["5 Δ°C + 20 °C", 298.15]]) near(valid(s).value, v);
near(core.as(core.quantity(179, "ppm/K"), "ppm/K"), 179); near(valid("average(20 °C ± 1 Δ°C, 30 °C)").worst.max, 298.65, 1e-9);
deq([valid("10k||4.7k").dimensions, valid("10kΩ∥4.7kΩ").dimensions, valid("1 V/A/s").dimensions, valid("5 m^2").dimensions,
  valid("1.00000000000000011102230246251565404236316680908203125").value, valid("1.00000000000000011102230246251565404236316680908203126").value,
  valid("1e-320").value, valid("0.1 V + 0.2 V", {displayUnit: "mV"}).display, core.format(valid("1.27 mm"), "mil"),
  valid("0 °C - -5 °C").value, core.as(core.quantity(5, "%"), "%"), valid("5 Δ°C + 20 °C").tag, valid("300 K - 20 °C").tag],
[zero, ohm, valid("1 Ω/s").dimensions, valid("5 mm²").dimensions, 1, 1.0000000000000002, Number("1e-320"), "300 mV", "50 mil", 5, 5, "celsius", "delta"]);
for (const [code, list] of [["syntax", ["3.3k E24", "((((1", 'nearest(3.3k,"E24")']],
  ["dimension", ["10kΩ ∥ 4.7k", "1V + 1A", "1V in A", "log10(1V)", "1 V ^ pi", "10 V ± 1 A", "sum(3 ea, 2)"]],
  ["domain", ["1/0", "1/(1 ± 2)", "ln(0)", "sqrt(-1)"]], ["tolerance", ["10V ± -1V"]], ["assertion", ["assert 3"]],
  ["function", ["noSuchFunc(1)", "constructor(1)"]], ["reference", ["globalThis.process"]], ["numeric", ["1e400"]],
  ["unit", ["0 °C * 2", "5 Δ°C - 20 °C", "(5 Δ°C + 20 °C) * 2", "(20 °C + 5 Δ°C) * 2", "20 °C + 30 °C", "max(0 °C, 5 Δ°C)", "min(5 Δ°C, 300 K, 0 °C)",
    "average(20 °C, 5 Δ°C)", "20 °C > 5 Δ°C", "5 Δ°C <= 20 °C", "(30 °C - 20 °C) in °C", "(30 °C - 20 °C) in degC", "25 °C in Δ°C", "25 °C in deltaC", "(5 Δ°C + 20 °C) in Δ°C"]]])
  for (const s of list) fails(s, code);
const r5 = {raw: "10k", unit: "Ω", sourceId: "part/5", label: "R5", tolerance: {relative: .01}}, c3 = {raw: "1n", unit: "F", sourceId: "part/3", label: "C3", tolerance: {relative: .05}};
const bindings = {R5: r5, "R5.Value": r5, C3: c3}, rc = valid("f_c = 1/(2π·R5·C3)", {bindings});
const r2 = {...r5, raw: "4k7", sourceId: "part/2", label: "R2"}, plus = valid("R5 + R2", {bindings: {R5: r5, R2: r2}});
near(rc.value, 1 / (2 * Math.PI * 1e4 * 1e-9)); near(plus.rss, Math.hypot(100, 47));
ok(rc.worst.min < 1 / (2 * Math.PI * 10100 * 1.05e-9) && rc.worst.max > 1 / (2 * Math.PI * 9900 * .95e-9) && plus.value === 14700 && plus.worst.min <= 14553 && plus.worst.max >= 14847);
const missing = {R5: {...r5, tolerance: undefined}, C3: {...c3, tolerance: undefined}}, plain = valid("1/(2π*R5*C3)", {bindings: missing});
const def = valid("R5 * C3", {bindings: {R5: {...r5, toleranceSource: "default"}, C3: missing.C3}}), obs = [];
deq([rc.name, rc.display, valid("assert f_c > 10 kHz", {bindings: {f_c: rc}}).assertion.status, valid("R5 - R5.Value", {bindings}).rss,
  valid("R5 - (R5.Value)", {bindings}).worst, valid("R5 / R5", {bindings}).worst, valid("R5 * R5", {bindings}).warnings.some(x => x.includes("conservative")),
  valid("nominal(R5)", {bindings}).rss, valid("Balance - Balance", {bindings: {Balance: plus}}).worst, valid("R5-R5", {bindings}).display,
  valid("T - T", {bindings: {T: {raw: "25 °C"}}}).display, plain.rss, plain.warnings, valid("assert R5 > 0Ω", {bindings: missing}).warnings,
  def.warnings.some(w => w.includes("R5 (±1%)")), def.warnings.includes("tolerance unknown: C3"), valid("R5", {bindings: {R5: {...r5, tolerance: {relative: 0}}}}).warnings,
  core.parseBoundValue("10k ± 25 Ω", {unit: "Ω", sourceId: "r"}).rss, core.parseBoundValue("10kΩ ± 1%", {unit: "Ω", sourceId: "r", tolerance: {relative: .3}}).rss,
  core.parseBoundValue("10mV", {unit: "V", sourceId: "v", tolerance: {absolute: 1}}).rss, core.parseBoundValue("R5 + 2V", {unit: "V"}).ok,
  core.evaluate("π + 3Ω").diagnostic.span, core.parse("(".repeat(70) + "1" + ")".repeat(70)).ok,
  valid("net VDD.voltage + Board::R5.Value", {resolve: r => (obs.push(r), {value: 1, unit: "V", sourceId: r.name, tolerance: {absolute: 0}})}).value, obs],
["f_c", "15.92 kHz", "pass", 0, {min: 0, max: 0}, {min: 1, max: 1}, true, 0, {min: 0, max: 0}, "0 Ω", "0 Δ°C", 0, ["tolerance unknown: R5, C3"], ["tolerance unknown: R5"],
  true, true, [], 25, 100, .001, false, [2, 3], false, 2, [{name: "net VDD.voltage", span: [0, 15]}, {name: "Board::R5.Value", span: [18, 33]}]]);
fails("1+2", "aborted", {signal: {aborted: true}});
for (const [s, st] of [["assert 3.366V = 3.3V ± 2%", "pass"], ["assert 3.4V = 3.3V ± 2%", "fail"], ["assert (3.365V ± .015V) = 3.3V ± 2%", "may-violate"],
  ["assert 1.0000000000005 = 1", "pass"], ["assert 1.000000000002 = 1", "fail"], ["assert 1e-300 = 0", "fail"],
  ["assert 1.0000000000005 > 1", "fail"], ["assert 1.0000000000005 >= 1", "pass"]]) eq(valid(s).assertion.status, st, s);
for (const [raw, unit, val] of [["4k7", "Ω", 4700], ["R47", "Ω", .47], ["10k", "Ω", 1e4], ["10mV", "V", .01], ["10mV", "Ω", .01], ["2n2", "F", 2.2e-9], ["-20°C", "K", 253.15]]) {
  const r = core.parseBoundValue(raw, {unit, sourceId: "placed", label: "X"}); ok(r.ok, raw); near(r.value, val);
}
for (const [exp, list] of [[false, ["artwork", "@R5", ":12,3", ">Draw", "/res", "search the library", "net", "net VDD", "net 48V", "net settings", "network VDD.voltage"]],
  [true, ['bands("yellow', "1/(", "R5.Value*2", "Vout=3", "nearest E96 3k", "3.3k in E24", "2**3", "period(10Hz)", "net VDD.", "net 48V.", "net VDD.vol", "net 'audio +",
    'net "rail /', "count(LED)"]]]) for (const s of list) eq(intent.acceptsPaletteText(s), exp, s);
const divider = {id: "example.divider", version: "1.0.0", arguments: [{name: "vin", dimension: "voltage"}, {name: "rtop", dimension: "resistance"},
  {name: "rbottom", dimension: "resistance"}], returns: "voltage", domain: "rtop >= 0 && rbottom > 0", expression: "vin·rbottom/(rtop+rbottom)", dependencies: []};
const args = [{value: 5, dimension: "voltage"}, {value: 1000, dimension: "resistance"}, {value: 2000, dimension: "resistance"}];
const wrap = {id: "example.parent", version: "1", arguments: divider.arguments, returns: "voltage",
  expression: "example.divider(vin,rtop,rbottom)", dependencies: [{id: divider.id, version: divider.version}]};
const recurse = {...wrap, expression: "example.parent(vin,rtop,rbottom)", dependencies: [{id: wrap.id, version: wrap.version}]};
const domainList = {...divider, domain: ["rtop >= 0 ohm", "rbottom > 0 ohm"]}, hyphenFn = {...divider, id: "vendor-tools.regulator.divider-out"};
const fMap = {[divider.id]: divider}, hMap = {[hyphenFn.id]: hyphenFn};
deq([core.evaluateFunction(divider, args).display, core.evaluateFunction(divider, [...args.slice(0, 2), {value: 0, dimension: "resistance"}]).diagnostic.code,
  core.evaluateFunction(divider, [{value: 5, dimension: "power"}, ...args.slice(1)]).diagnostic.code, valid("example.divider(5V,1kΩ,2kΩ)", {functions: fMap}).display,
  core.evaluateFunction(wrap, args, {functions: fMap}).ok, core.evaluateFunction({...wrap, dependencies: []}, args, {functions: fMap}).diagnostic.code,
  core.evaluateFunction({...wrap, dependencies: [{id: divider.id, version: "0"}]}, args, {functions: fMap}).diagnostic.code,
  core.evaluateFunction(recurse, args, {functions: {[recurse.id]: recurse}}).diagnostic.code, core.evaluateFunction({...divider, expression: "design.secret"}, args).diagnostic.code,
  core.validateFunctions([domainList]).ok, core.evaluateFunction(domainList, args).display, core.validateFunctions([wrap], {functions: fMap}).ok,
  core.validateFunctions([{...divider, domain: "(rtop >= 0 ohm)"}]).ok, core.validateFunctions([hyphenFn]).ok, core.validateFunctions([{...divider, expression: "count(LED) * 1 V"}]).ok,
  valid("vendor-tools.regulator.divider-out(5V,1kΩ,2kΩ)", {functions: hMap}).display, valid("5 V - vendor-tools.regulator.divider-out(5V,1kΩ,2kΩ)", {functions: hMap}).display],
["3.333 V", "domain", "dimension", "3.333 V", true, "function", "function", "cycle", "reference", true, "3.333 V", true, true, true, false, "3.333 V", "1.667 V"]);
for (const [fns, code, opts] of [[[wrap], "function"], [[recurse], "cycle"], [[{...divider, expression: "globalThis.fetch(vin)"}], "function"],
  [[{...divider, domain: "vin + 2V"}], "domain"], [[{...divider, returns: "fake-unit"}], "function"], [[{...divider, expression: "1+("}], "syntax"],
  [[{...divider, expression: "abs(vin,rtop)"}], "arity"], [[divider, divider], "function"], [[divider], "aborted", {signal: {aborted: true}}]])
  eq(core.validateFunctions(fns, opts).diagnostic.code, code);
for (const name of ["net VDD.voltage", "net 48V.voltage", 'net "Battery +/A::sense.1".voltage', "net 'test.name (+)'.voltage", 'net "A\\"B\\\\C".voltage']) {
  const expr = name + " + 1 V", tok = {name, span: [0, name.length]}, rsv = ref => (deq(ref, tok), {raw: "5 V", sourceId: "signal-48", tolerance: {absolute: 0}});
  deq([intent.acceptsPaletteText(expr), core.parse(expr).references, valid(expr, {resolve: rsv}).value], [true, [tok], 6]); fails(expr, "reference");
}
for (const [s, unit, exp] of [["250m", "W", "250 mW"], ["1k", "Ω", "1 kΩ"], ["5", "%", "5 %"], ["80", "ppm/K", "80 ppm/K"],
  ["1.25", "mm", "1.25 mm"], ["3", "ea", "3 ea"], ["250 mW", "W", "250 mW"]]) {
  const f = {unit}, v = core.evaluateField(s, f), q = core.compileScalar(core.parse(s), f).read();
  deq([v.ok, v.display, q.ok, core.compareNominal(v, q), q.worst, q.rss], [true, exp, true, 0, v.worst, v.rss]);
}
for (const [s, u] of [["3%", "%"], ["5 ppm", "ppm"], ["1 scalar", "scalar"], ["250m", undefined], ["2 V / 2 V in dimensionless", "dimensionless"]]) eq(core.evaluateField(s, null).inputUnit, u, s);
const pwr = {raw: "150m", unit: "W", fieldUnit: "W", tolerance: {relative: .1}}, wrong = "assert R1.Power < 250mA", count = {countQuery: () => ({complete: true, count: 3})};
const exactCount = valid("count(LED)", {countQuery: () => ({complete: true, count: 12345})});
const nested = 'count(part where (designator like "💡*()") and power < 250m)', sel = nested.slice(6, -1), mk = sel.indexOf("250m");
deq([valid("2 V + net 48V.voltage", {bindings: {"net 48V.voltage": {raw: "5 V"}}}).display, core.parse('net "a+b".voltage * 2').references,
  core.evaluateField("250m", null).value, core.evaluateField("2*3", {unit: "W"}).diagnostic.code, core.evaluateField("  250 mA ", {unit: "W"}).diagnostic.span,
  core.parseBoundValue("  4k7 mA ± 1%", {unit: "Ω", fieldUnit: "Ω"}).diagnostic.span, core.parseBoundValue("10mV", {unit: "Ω"}).display,
  valid("assert R1.Power < 250m", {bindings: {"R1.Power": pwr}}).assertion.status, valid("assert 250m > (R1.Power)", {bindings: {"R1.Power": pwr}}).assertion.status,
  core.evaluate(wrong, {bindings: {"R1.Power": pwr}}).diagnostic.span, exactCount.display, exactCount.copyText, core.format(exactCount, "pcs"),
  core.format({kind: "quantity", tag: "count", dimensions: zero, value: 12345}), core.compareNominal(exactCount, core.quantity(12345, "ea")),
  valid("12345.5 ea").display, valid("12345 ea ± 1 ea").display, valid("assert count(LED) = 3", count).assertion.status, valid("assert count(LED) = 3 pcs", count).assertion.status,
  core.parse(nested).queries, core.parse(nested).references.length,
  core.evaluate(nested, {countQuery: () => ({diagnostic: {code: "unit", message: "incompatible", span: [mk, mk + 4]}})}).diagnostic.span,
  core.compileScalar("1*2").bareLiteral, core.compileScalar("(-250m)").bareLiteral, core.compareNominal(core.quantity(1.0000000000005, "V"), core.quantity(1, "V")),
  valid("1e12").display, valid("1e12").copyText, valid("2 metre").display, valid("2 metre").copyText, valid("2 metre", {displayUnit: "m"}).copyText],
["7 V", [{name: 'net "a+b".voltage', span: [0, 17]}], .25, "dimension", [2, 8], [2, 8], "10 mV", "pass", "pass", [wrong.indexOf("250"), wrong.length],
  "12345 ea", "12345 ea", "12345 pcs", "12345 ea", 0, "12350 ea", "12350 ea", "pass", "pass", [{source: sel, span: [6, nested.length - 1]}], 0,
  [nested.indexOf("250m"), nested.indexOf("250m") + 4], false, true, 0, "1 T", "1T", "2 m", "2 metre", "2 metre"]);
for (const [s, o] of [["assert imported < 250m", {bindings: {imported: {raw: "10mV", unit: "Ω"}}}],
  ["assert (R1.Power + 0 W) < 250m", {bindings: {"R1.Power": pwr}}], ["assert count(LED) = 3 %", count], ["assert count(LED) = 3 V / 1 V", count]]) fails(s, "dimension", o);
for (const [s, d] of [["3 pcs + 2 ea", "5 ea"], ["3 ea - 1 ea", "2 ea"], ["2 * 3 ea", "6 ea"], ["6 ea / 2", "3 ea"], ["6 / 3 ea", "2"], ["6 ea / 3 pcs", "2"],
  ["count(LED)", "3 ea"], ["count(LED) * 20 mA", "60 mA"], ["20 mA * count(LED)", "60 mA"], ["-count(LED)", "-3 ea"], ["abs(-3 ea)", "3 ea"]]) eq(valid(s, count).display, d, s);
for (const bad of ["2", "2 %", "4 A", "2 V / 2 V"]) deq(core.evaluate("3 ea + " + bad).diagnostic.span, [7, 7 + bad.length]);
for (const rcpt of [null, {count: 0, complete: false}, {count: 0, complete: true, status: "partial"}, {count: -1, complete: true}, {count: 1.5, complete: true}])
  fails("assert count(LED) = 0 ea", "query-incomplete", {countQuery: () => rcpt});
const expr = "abs(width + 2 mm) / 2", ast = core.parse(expr), plan = core.compileScalar(ast, null);
const poison = n => { for (const k of ["arg", "child", "left", "right", "object"]) if (n[k]) poison(n[k]);
  for (const a of n.args || []) poison(a); Object.defineProperty(n, "type", {get() { throw Error("AST revisited"); }}); };
poison(ast.ast);
for (const v of [.1, 2, 35]) { const o = {bindings: {width: {raw: v, unit: "mm", fieldUnit: "mm", sourceId: "pad", tolerance: {relative: .02}}}}, row = plan.read(o), sh = valid(expr, o);
  deq([core.compareNominal(row, sh), row.worst, row.rss], [0, sh.worst, sh.rss]); }
assert.throws(() => core.compareNominal(core.quantity(1, "ea"), core.quantity(1, "%")));
for (const [s, u] of [["1e12"], ["1e15"], ["1.5e18"], ["2.5e-15"], ["1e-3"], ["-4.7e3"], ["0"], ["3.3e24"], ["1e40"], ["1e-40"], ["1/3"], ["2 metre"], ["-2 metre"], ["2 mm"],
  ["1.5 km"], ["1 ft"], ["50 mil"], ["2 m²"], ["1e6 metre²"], ["3 metre/s"], ["9.8 metre/s/s"], ["1 kg"], ["2 mg"], ["1 T"], ["1 mT"], ["10 kΩ"], ["3.3 V"], ["1 nF"], ["1 µH"],
  ["5 GHz"], ["24 Wb"], ["1 V*1 A*1 s/1 K"], ["25 °C"], ["-40 °C"], ["max(0 °C, 100 °C)"], ["5 Δ°C"], ["100 °C - 20 °C"], ["300 K"], ["5 %"], ["179 ppm/K"], ["30 deg"], ["1 rad"],
  ["12 ea"], ["20*log10(2)"], ["2 metre", "m"], ["2 metre", "mm"], ["2 mm", "mil"], ["2 inch", "in"], ["300 K", "°C"], ["1e12", "%"], ["1 T", "T"]]) {
  const sh = valid(s, {displayUnit: u}), ag = valid(sh.copyText, {displayUnit: u});
  deq([ag.dimensions, ag.tag === "celsius", ag.display], [sh.dimensions, sh.tag === "celsius" || u === "°C", sh.display], s); ok(Math.abs(ag.value - sh.value) <= 5e-4 * Math.abs(sh.value), s); }
for (const [s, d, u] of [["30 °C - 20 °C", "10 Δ°C"], ["30 °C - 20 °C", "10 Δ°C", "°C"], ["30 °C - 20 °C", "10 Δ°C", "degC"], ["25 °C", "25 °C", "Δ°C"], ["25 °C", "298.1 K", "K"],
  ["30 °C - 20 °C", "10 K", "K"], ["(30 °C - 20 °C) in Δ°C", "10 Δ°C"], ["(30 °C - 20 °C) in K", "10 K"], ["25 °C in K", "298.1 K"], ["300 K in °C", "26.85 °C"], ["10 K in Δ°C", "10 Δ°C"],
  ["max(10 K, 5 Δ°C)", "10 Δ°C"], ["-(30 °C - 20 °C)", "-10 Δ°C"], ["300 K - 20 °C", "6.85 Δ°C"], ["20 °C - 300 K", "-280 °C"], ["300 K", "26.85 °C", "°C"], ["300 K", "300 Δ°C", "Δ°C"]]) {
  const sh = valid(s, {displayUnit: u}); deq([sh.display, sh.copyText], [d, d], s); }
const wrappers = ["max(X, 0 °C)", "min(X, 5 Δ°C)", "max(X, 300 K)", "average(X, 20 °C)", "average(X, 5 Δ°C)", "sum(X, 5 Δ°C)", "abs(X)",
  "X + 5 Δ°C", "X - 20 °C", "X - 5 Δ°C", "X > 0 °C", "X < 5 Δ°C", "X >= 300 K", "X in K", "X in °C", "X in Δ°C", "X*2"], outcome = r => r.ok ? r.display : r.diagnostic.code;
for (const s of ["25 °C", "-40 °C", "0 °C", "max(0 °C, 100 °C)", "min(20 °C, 300 K)", "average(20 °C, 30 °C)", "20 °C + 5 Δ°C", "5 Δ°C", "-5 Δ°C", "30 °C - 20 °C",
  "100 °C - 20 °C", "abs(20 °C - 30 °C)", "max(5 Δ°C, 10 Δ°C)", "average(5 Δ°C, 10 Δ°C)", "sum(5 Δ°C, 10 K)", "(30 °C - 20 °C) in Δ°C", "25 °C in °C", "300 K",
  "300 K - 20 °C", "10 K in Δ°C", "300 K in °C"])
  for (const unit of [undefined, "°C", "Δ°C", "K", "degC", "deltaC"]) {
    const sh = valid(s, {displayUnit: unit}), ag = valid(sh.copyText, {displayUnit: unit});
    deq([ag.display, ag.copyText], [sh.display, sh.copyText]); ok(Math.abs(ag.value - sh.value) <= 5e-4 * Math.abs(sh.value));
    if (unit !== "K" && sh.tag) eq(ag.tag, sh.tag);
    if (ag.tag === sh.tag) for (const w of wrappers) eq(outcome(core.evaluate(w.replace("X", "(" + sh.copyText + ")"))), outcome(core.evaluate(w.replace("X", "(" + s + ")"))));
  }
console.log("calculation-core: arithmetic, dimensions, references, interval/RSS, assertions, extension expressions and limits");
