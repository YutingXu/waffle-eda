"use strict";
// Item 17: Vendor SPICE model import, dialect normaliser (PSpice / LTspice / HSPICE),
// encrypted-model refusal, sandbox stripping, comment-hint pin mapper, KiCad Sim.Pins pairs, and E2E round-trip.
const assert = require("node:assert/strict");
const {pin, comp, vsrc} = require("./support/spice-helpers.cjs");
require("../../app/kernel/model/model.js");
require("../../app/packages/library/library-store.js");
const V = require("../../extensions/spice/vendor.js"), X = require("../../extensions/spice/export.js");
const S = require("../../extensions/spice/spice.js"), Wasm = require("../../extensions/spice/ngspice-wasm.js");
globalThis.WaffleNavCommon = {elWithAttributes: () => ({}), ready: () => {}};
require("../../app/packages/spice/spice-import-ui.js");

// ------------------------------------------------------------------ 1. PSpice dialect, comment hints, applyImport & E2E simulate
{
  const rep = V.importText("* Synthetic CC0 PSpice amp model\n* connections: non-inverting input\n*              | inverting input\n*              | | positive power supply\n*              | | | negative power supply\n*              | | | | output\n.SUBCKT MY_AMP 10 20 30 40 50 PARAMS: gain=2\nE1 50 0 VALUE={limit(gain*(V(10)-V(20)), V(40), V(30))}\nR1 10 20 10meg\n.ENDS MY_AMP", {file: "my_amp.lib"});
  assert.deepEqual([rep.ok, rep.dialect, rep.engine], [true, "pspice", "builtin"]);
  assert.deepEqual(rep.subckts[0].ports, ["10", "20", "30", "40", "50"]);
  assert.deepEqual([rep.subckts[0].commentHints["10"], rep.subckts[0].commentHints["50"]], ["non-inverting input", "output"]);
  assert.ok(rep.rewrites.some(r => /VALUE=\{\}/.test(r.note)) && /BE1 50 0 V=/.test(rep.text));

  const symPins = [[3, "IN+"], [2, "IN-"], [7, "VCC"], [4, "VEE"], [6, "OUT"]].map(([n, nm]) => pin(n, nm));
  const mapped = V.suggestPinMap(symPins, rep.subckts[0].ports, rep.subckts[0].commentHints);
  assert.deepEqual(mapped.pinMap, {"3": "10", "2": "20", "7": "30", "4": "40", "6": "50"});
  assert.equal(mapped.reasons["3"], "comment");

  const project = {format: "atrium", version: 1, name: "Vendor Test", library: [], documents: []}, def = {id: "def-amp", name: "MY_AMP", symbol: {pins: symPins}};
  const baseImp = {parsed: rep, kind: "subckt", name: "MY_AMP", subckt: "MY_AMP", file: "my_amp.lib", pinMap: mapped.pinMap, embedInProject: true};
  assert.throws(() => WaffleSpiceImportUI.applyImport(project, def, {...baseImp, shareAck: false}), /share/);
  const touched = [], saved = WaffleSpiceImportUI.applyImport(project, def, {...baseImp, shareAck: true}, touched);
  assert.ok(saved.modelRef && project.simulation.models[saved.modelRef]?.kind === "spice" && touched.some(t => t.library === true));

  const nl = X.exportNetlist({
    title: "Vendor Amp Test",
    netlist: {components: [vsrc("v1", "V1", "1", "IN"), vsrc("v2", "V2", "5", "VCC"), vsrc("v3", "V3", "-5", "VEE"),
      comp("u1", "U1", "MY_AMP", [[3, "IN+", "IN"], [2, "IN-", "GND"], [7, "VCC", "VCC"], [4, "VEE", "VEE"], [6, "OUT", "OUT"]].map(a => pin(...a))),
      comp("r1", "R1", "1k", [pin(1, null, "OUT"), pin(2, null, "GND")])]},
    parts: [{id: "u1", ref: "U1", def: "def-amp", value: "MY_AMP"}], defs: [def],
    simModels: {[saved.modelRef]: project.simulation.models[saved.modelRef].text}, analysis: {type: "op"}
  });
  assert.ok(Math.abs(S.simulate(nl.text, {type: "op"}).nodes.OUT - 2.0) < 1e-6);
}

// ------------------------------------------------------------------ 2. Dialects: PSpice TABLE/VSWITCH, LTspice parasitics/A1/VDMOS/.machine, HSPICE .protect/$
{
  const r = V.importText("* table\n.subckt CLAMP a b\nE1 b 0 TABLE {V(a)} = (0, 0) (1, 2) (5, 2)\nE2 b 0 VALUE={V(a)}+{V(b)}\nS1 a b a 0 SMOD\n.model SMOD VSWITCH(RON=1 ROFF=1G VON=2 VOFF=1)\n.ends");
  assert.ok(r.ok && /table\(V\(a\),0,0,1,2,5,2\)/.test(r.text) && /BE2 b 0 V=\{\{V\(a\)\}\+\{V\(b\)\}\}/.test(r.text) && /\.model SMOD SW/.test(r.text));
  const rLt = V.importText("* LTspice\n.subckt CAP_ESL 1 2\nC1 1 2 10u Rser=50m Lser=2n Cpar=1p\nA1 1 0 0 0 0 0 2 0 AND\n.ends\n");
  assert.deepEqual([rLt.ok, rLt.dialect, rLt.unsupported.length], [true, "ltspice", 1]);
  assert.match(rLt.text, /RC1_ser\s+1\s+(\S+)\s+50m[\s\S]*LC1_ser\s+\1\s+(\S+)\s+2n[\s\S]*C1\s+\2\s+2\s+10u/);
  assert.match(rLt.text, /CC1_par\s+1\s+2\s+1p/);
  const g = V.importText("* HSPICE + PSpice globals\n.protect\n.subckt DIG in out $ inline comment\nR1 $G_DPWR out 10k $ pull-up comment\nR2 out $G_DGND 10k\nR3 $D_HI $N_001 1k\n.ends\n.unprotect\n");
  assert.deepEqual([g.ok, g.dialect], [true, "hspice"]);
  assert.ok(["$G_DPWR", "$G_DGND", "$D_HI", "$N_001"].every(s => g.text.includes(s)) && !g.text.includes("pull-up comment") && !/\.protect/i.test(g.text));
  assert.equal(V.importText("* vdmos\n.model M1 VDMOS(Rg=3 Vto=1.6 Rd=10m)\n").engine, "ngspice-wasm");
  assert.equal(V.importText("* lap\nE1 out 0 LAPLACE {V(in)}={1/(1+s)}\n").engine, "ngspice-wasm");
  assert.ok(V.importText("* m\n.machine\n.endmachine\n").unsupported.length >= 1);
  assert.equal(V.importText("   ").ok, false); assert.equal(V.importText("a".repeat(V.LIMITS.bytes + 1)).ok, false);
}

// ------------------------------------------------------------------ 3. Encrypted refusal & unified security denylist
{
  for (const sample of ["* vendor\n$CDNENCSTART\nAABBCCDD\n", "* LTspice Encrypted File\n* Begin:\n0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF\n", "* hs\n.prot freelist\nmetaencrypt\n", "abc\u0000def", " ".repeat(5000) + "\u0000"]) {
    const r = V.importText(sample);
    assert.deepEqual([r.ok, r.encrypted, r.suggestGeneric], [false, true, true]);
  }
  assert.equal(V.importText("* t\n.model D1 D(IS=1e-14)\u0007\n").ok, false);
  const nasty = "* malicious\n.inc /etc/passwd\n.include /etc/hosts\n.lib /tmp/evil.lib\n.control\nshell id\n.endc\ncodemodel bad.cm\n.csdf\nwrdata /tmp/out.txt v(out)\nwrite /tmp/raw.raw all\nprint v(out)\nplot v(out)\nV1 in 0 1\nR1 in out 1k\nR2 out 0 1k\n.end";
  const forbidRe = /\.inc\b|\.include\b|\.lib\b|\.control\b|\bcodemodel\b|\.csdf\b|\bwrdata\b|\bwrite\b|\bprint\b|\bplot\b|\bshell\b/i;
  const vRes = V.importText(nasty), wRes = Wasm.sanitizeDeck(nasty);
  assert.ok(vRes.ok && vRes.stripped.length >= 9 && !forbidRe.test(vRes.text));
  assert.ok(wRes.stripped.length >= 9 && !forbidRe.test(wRes.lines.join("\n")));
  const encNl = X.exportNetlist({title: "EncLib", netlist: {components: [comp("u1", "U1", "ENC", [pin(1, "1", "IN"), pin(2, "2", "GND")])]},
    parts: [{id: "u1", ref: "U1", value: "ENC", parameters: {"Spice.Lib": "* enc\n$CDNENCSTART\nAABB"}}], defs: [], analysis: {type: "op"}});
  assert.ok(encNl.warnings.some(w => /Skipped SPICE model library/i.test(w)) && !encNl.text.includes("CDNENCSTART"));
}

// ------------------------------------------------------------------ 4. KiCad 7+ Sim.Pins pair syntax
{
  assert.deepEqual(V.parseKicadSimPins("1=+ 2=- 3=OUT"), {"1": "+", "2": "-", "3": "OUT"});
  assert.deepEqual(V.parseKicadSimPins("1:in 2:out"), {"1": "in", "2": "out"});
  assert.equal(V.parseKicadSimPins("1 2 3"), null);
  const nl = X.exportNetlist({title: "KiCad Sim.Pins Test",
    netlist: {components: [vsrc("v1", "V1", "5", "IN"), comp("d1", "D1", "1N4148", [pin(1, "K", "GND"), pin(2, "A", "IN")])]},
    parts: [{id: "d1", ref: "D1", value: "1N4148", parameters: {"Sim.Pins": "1=2 2=1"}}], defs: [], analysis: {type: "op"}});
  assert.match(nl.elements.find(e => e.ref === "D1").line, /^D1 IN 0 1N4148$/);
}

// ------------------------------------------------------------------ 5. E2E applyImport (subckt + pinTies + model) & 6. SHA-256 / autoMap / allowEmbed
{
  const parsed = V.importText(".subckt ENABLED_BUF IN OUT EN GND\nE1 OUT GND VALUE={if(V(EN,GND)>1, V(IN,GND), 0)}\nR1 IN GND 1Meg\nR2 EN GND 1Meg\n.ends ENABLED_BUF");
  const def = {id: "d-enbuf", name: "ENBUF_3PIN", symbol: {pins: [pin(1, "IN"), pin(2, "OUT"), pin(3, "GND")], shapes: []}}, touched = [];
  WaffleSpiceImportUI.applyImport({library: [def], documents: []}, def, {parsed, kind: "subckt", name: "ENABLED_BUF", subckt: "ENABLED_BUF", pinMap: {"1": "IN", "2": "OUT", "3": "GND"}, pinTies: {EN: "1"}}, touched);
  const val = WaffleLibraryStore.validateModelPinMap(def, "spice");
  assert.ok(touched.some(t => t.library === true) && val.ok && !val.unmappedPorts.length);
  const nl = X.exportNetlist({title: "pinTies E2E", netlist: {components: [vsrc("v1", "V1", "3.3", "VIN"),
    comp("u1", "U1", "ENBUF_3PIN", [pin(1, "IN", "VIN"), pin(2, "OUT", "VOUT"), pin(3, "GND", "GND")], {def: def.id}),
    comp("r1", "R1", "10k", [pin(1, "1", "VOUT"), pin(2, "2", "GND")])]}, parts: [{id: "u1", ref: "U1", def: def.id}], defs: [def], analysis: {type: "op"}});
  assert.equal(nl.elements.find(e => e.ref === "U1")?.line, "XU1 VIN VOUT VIN 0 ENABLED_BUF");
  assert.ok(Math.abs(S.simulate(nl.text, {type: "op"}).nodes.VOUT - 3.3) < 1e-6);

  const dDef = {id: "d-diode", name: "1N4148", symbol: {pins: [pin(1, "A"), pin(2, "K")]}};
  const mSpec = WaffleSpiceImportUI.applyImport({library: [dDef]}, dDef, {parsed: V.importText("* diode\n.model D1N4148 D(IS=2.5n RS=0.5 N=1.75)\n"), kind: "model", name: "D1N4148", pinMap: {"1": "1", "2": "2"}});
  assert.deepEqual([mSpec.kind, mSpec.name, mSpec.subckt], ["model", "D1N4148", ""]); assert.ok(mSpec.modelText.includes(".model D1N4148"));

  const prevSha = globalThis.WaffleSHA256; globalThis.WaffleSHA256 = undefined;
  try {
    assert.equal(V.sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    let called = 0; globalThis.WaffleSHA256 = {text: () => { called++; return "a".repeat(64); }};
    assert.equal(V.sha256Hex("hello"), "a".repeat(64)); assert.equal(called, 1);
    assert.equal(V.importText("* t\n.model D1 D(IS=1e-14)\n", {hash: false}).sha256, ""); assert.equal(called, 1);
  } finally { globalThis.WaffleSHA256 = prevSha; }

  assert.deepEqual(WaffleLibraryStore.autoMapSpicePins([[1, "~EN"], [2, "AVDD"], [3, "AGND"], [4, "FB"]].map(([n, nm]) => pin(n, nm)), ["SHDN", "VCC", "GND", "FEEDBACK"]), {"1": "SHDN", "2": "VCC", "3": "GND", "4": "FEEDBACK"});
  assert.deepEqual(V.suggestPinMap([pin(1, "VIN"), pin(2, "IN-"), pin(3, "OUT")], ["VCC", "INN", "OUT"]).pinMap, {"1": "VCC", "2": "INN", "3": "OUT"});

  const bDef = {id: "d-sym", name: "BUF", symbol: {pins: [pin(1, "in"), pin(2, "out")]}}, tmpProj = {library: [bDef]};
  const spec = WaffleSpiceImportUI.applyImport(tmpProj, bDef, {parsed: V.importText("* t\n.subckt BUF in out\nE1 out 0 in 0 1\n.ends\n"), kind: "subckt", name: "BUF", subckt: "BUF", pinMap: {"1": "in", "2": "out"}, embedInProject: true, allowEmbed: false, shareAck: true});
  assert.ok(spec.modelText.includes(".subckt BUF") && spec.modelRef === undefined && tmpProj.simulation === undefined);

  // VDMOS library model on Q1 exports as M MOSFET; pinTies does not bleed onto numeric port names
  const vdDef = {id: "d-vd", name: "FET", spiceModel: {name: "MYFET", kind: "model", modelText: ".model MYFET VDMOS(Vto=1.5 Kp=1)"}};
  const vdNl = X.exportNetlist({netlist: {components: [comp("q1", "Q1", "FET", [pin(1, "D", "D"), pin(2, "G", "G"), pin(3, "S", "GND")])]}, parts: [{id: "q1", ref: "Q1", def: vdDef.id}], defs: [vdDef]});
  assert.equal(vdNl.elements.find(e => e.ref === "Q1")?.line, "MQ1 D G 0 0 MYFET");
  const npDef = {id: "d-np", name: "NP", spiceModel: {name: "NP", kind: "subckt", subckt: "NP", modelText: ".subckt NP 3 1 2\nR1 3 1 1k\nR2 1 2 1k\n.ends", pinMap: {"2": "2"}, pinTies: {"1": "0"}}};
  const npNl = X.exportNetlist({netlist: {components: [comp("u1", "U1", "NP", [pin(1, "A", "IN"), pin(2, "B", "OUT")])]}, parts: [{id: "u1", ref: "U1", def: npDef.id}], defs: [npDef]});
  assert.ok(npNl.omitted.some(o => o.ref === "U1" && /missing subcircuit port\(s\): 3/.test(o.reason)));
}
console.log("spice-vendor-import tests passed");
