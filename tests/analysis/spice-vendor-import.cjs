"use strict";
// Item 17: Vendor SPICE model import, dialect normaliser (PSpice / LTspice / HSPICE),
// encrypted-model refusal, sandbox stripping, comment-hint pin mapper, KiCad Sim.Pins pairs,
// and end-to-end schematic -> netlist -> simulate round-trip.
// node tests/analysis/spice-vendor-import.cjs
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/packages/library/library-store.js");
const V = require("../../extensions/spice/vendor.js");
const X = require("../../extensions/spice/export.js");
const S = require("../../extensions/spice/spice.js");
globalThis.WaffleNavCommon = {elWithAttributes: () => ({}), ready: () => {}};
require("../../app/packages/spice/spice-import-ui.js");

// ------------------------------------------------------------------ 1. PSpice dialect + pin-order comment hints
{
  const pspiceText = [
    "* Synthetic CC0 PSpice amp model",
    "* connections: non-inverting input",
    "*              | inverting input",
    "*              | | positive power supply",
    "*              | | | negative power supply",
    "*              | | | | output",
    ".SUBCKT MY_AMP 10 20 30 40 50 PARAMS: gain=2",
    "E1 50 0 VALUE={limit(gain*(V(10)-V(20)), V(40), V(30))}",
    "R1 10 20 10meg",
    ".ENDS MY_AMP"
  ].join("\n");
  const rep = V.importText(pspiceText, {file: "my_amp.lib"});
  assert.equal(rep.ok, true);
  assert.equal(rep.dialect, "pspice");
  assert.equal(rep.engine, "builtin");
  assert.equal(rep.subckts.length, 1);
  assert.deepEqual(rep.subckts[0].ports, ["10", "20", "30", "40", "50"]);
  assert.equal(rep.subckts[0].commentHints["10"], "non-inverting input");
  assert.equal(rep.subckts[0].commentHints["50"], "output");
  assert.ok(rep.rewrites.some(r => /VALUE=\{\}/.test(r.note)), "rewrote E1 VALUE={} to B-source");
  assert.ok(/BE1 50 0 V=/.test(rep.text));

  // Symbol pins have arbitrary pin numbers (3=IN+, 2=IN-, 7=VCC, 4=VEE, 6=OUT): comment hints map all 5!
  const symPins = [
    {number: "3", name: "IN+"},
    {number: "2", name: "IN-"},
    {number: "7", name: "VCC"},
    {number: "4", name: "VEE"},
    {number: "6", name: "OUT"}
  ];
  const mapped = V.suggestPinMap(symPins, rep.subckts[0].ports, rep.subckts[0].commentHints);
  assert.deepEqual(mapped.pinMap, {"3": "10", "2": "20", "7": "30", "4": "40", "6": "50"});
  assert.equal(mapped.reasons["3"], "comment");

  // Apply import to a library def (with project.simulation.models embedding + share ack), export netlist & simulate!
  const project = {format: "atrium", version: 1, name: "Vendor Test", library: [], documents: []};
  const def = {id: "def-amp", name: "MY_AMP", symbol: {pins: symPins}};
  // Refuses embedding without shareAck
  assert.throws(() => WaffleSpiceImportUI.applyImport(project, def, {
    parsed: rep, kind: "subckt", name: "MY_AMP", subckt: "MY_AMP", file: "my_amp.lib",
    pinMap: mapped.pinMap, embedInProject: true, shareAck: false
  }), /share/);
  const touched = [];
  const saved = WaffleSpiceImportUI.applyImport(project, def, {
    parsed: rep, kind: "subckt", name: "MY_AMP", subckt: "MY_AMP", file: "my_amp.lib",
    pinMap: mapped.pinMap, embedInProject: true, shareAck: true
  }, touched);
  assert.ok(saved.modelRef && project.simulation.models[saved.modelRef]?.kind === "spice");
  assert.ok(touched.some(t => t.library === true));

  const simModels = {[saved.modelRef]: project.simulation.models[saved.modelRef].text};
  const nl = X.exportNetlist({
    title: "Vendor Amp Test",
    netlist: {
      components: [
        {id: "v1", ref: "V1", value: "1", pins: [{number: "1", name: "+", net: "IN"}, {number: "2", name: "-", net: "GND"}]},
        {id: "v2", ref: "V2", value: "5", pins: [{number: "1", name: "+", net: "VCC"}, {number: "2", name: "-", net: "GND"}]},
        {id: "v3", ref: "V3", value: "-5", pins: [{number: "1", name: "+", net: "VEE"}, {number: "2", name: "-", net: "GND"}]},
        {id: "u1", ref: "U1", value: "MY_AMP", pins: [
          {number: "3", name: "IN+", net: "IN"},
          {number: "2", name: "IN-", net: "GND"},
          {number: "7", name: "VCC", net: "VCC"},
          {number: "4", name: "VEE", net: "VEE"},
          {number: "6", name: "OUT", net: "OUT"}
        ]},
        {id: "r1", ref: "R1", value: "1k", pins: [{number: "1", net: "OUT"}, {number: "2", net: "GND"}]}
      ]
    },
    parts: [{id: "u1", ref: "U1", def: "def-amp", value: "MY_AMP"}],
    defs: [def],
    simModels,
    analysis: {type: "op"}
  });
  const res = S.simulate(nl.text, {type: "op"});
  assert.ok(Math.abs(res.nodes.OUT - 2.0) < 1e-6, "PSpice VALUE={} subckt simulated gain=2 -> 2.0 V, got " + res.nodes.OUT);
}

// ------------------------------------------------------------------ 2. PSpice TABLE + VSWITCH + LTspice Rser/Cpar + HSPICE $
{
  const pspiceTab = [
    "* table & vswitch",
    ".subckt CLAMP a b",
    "E1 b 0 TABLE {V(a)} = (0, 0) (1, 2) (5, 2)",
    "S1 a b a 0 SMOD",
    ".model SMOD VSWITCH(RON=1 ROFF=1G VON=2 VOFF=1)",
    ".ends"
  ].join("\n");
  const r = V.importText(pspiceTab);
  assert.equal(r.ok, true);
  assert.ok(/table\(V\(a\),0,0,1,2,5,2\)/.test(r.text));
  assert.ok(/\.model SMOD SW/.test(r.text));

  const lt = [
    "* LTspice cap with Rser and Cpar",
    ".subckt MYCAP 1 2",
    "C1 1 2 10u Rser=0.5 Cpar=10p",
    "A1 1 0 0 0 0 0 2 0 AND",
    ".ends"
  ].join("\n");
  const rLt = V.importText(lt);
  assert.equal(rLt.ok, true);
  assert.equal(rLt.dialect, "ltspice");
  assert.ok(/RC1_ser/.test(rLt.text) && /CC1_par/.test(rLt.text));
  assert.equal(rLt.unsupported.length, 1);

  const hs = [
    "* HSPICE",
    ".protect",
    ".subckt BUF in out $ inline hspice comment",
    "R1 in out 100 $ resistor",
    ".ends",
    ".unprotect"
  ].join("\n");
  const rHs = V.importText(hs);
  assert.equal(rHs.ok, true);
  assert.equal(rHs.dialect, "hspice");
  assert.ok(!/\$/.test(rHs.text) && !/\.protect/i.test(rHs.text));
}

// ------------------------------------------------------------------ 3. Encrypted refusal & security stripping
{
  for (const [label, sample] of [
    ["PSpice", "* vendor\n$CDNENCSTART\nAABBCCDD\n"],
    ["LTspice", "* LTspice Encrypted File\n* Begin:\n0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF\n"],
    ["HSPICE", "* hs\n.prot freelist\nmetaencrypt\n"],
    ["Binary", "abc\u0000def"]
  ]) {
    const r = V.importText(sample);
    assert.equal(r.ok, false, label + " refused");
    assert.equal(r.encrypted, true, label + " flagged encrypted");
    assert.equal(r.suggestGeneric, true, label + " suggests generic");
  }

  const unsafe = [
    "* unsafe",
    ".include /etc/shadow",
    ".lib /secret/model.lib",
    ".control",
    "shell id",
    ".endc",
    "codemodel bad.cm",
    ".model D1 D(IS=1e-14)"
  ].join("\n");
  const rSafe = V.importText(unsafe);
  assert.equal(rSafe.ok, true);
  assert.ok(!/shadow|secret|shell|codemodel|\.control/i.test(rSafe.text));
  assert.ok(rSafe.stripped.length >= 4);
}

// ------------------------------------------------------------------ 4. KiCad 7+ Sim.Pins pair syntax & pinTies
{
  assert.deepEqual(V.parseKicadSimPins("1=+ 2=- 3=OUT"), {"1": "+", "2": "-", "3": "OUT"});
  const nl = X.exportNetlist({
    title: "KiCad Sim.Pins Test",
    netlist: {
      components: [
        {id: "v1", ref: "V1", value: "5", pins: [{number: "1", name: "+", net: "IN"}, {number: "2", name: "-", net: "GND"}]},
        {id: "d1", ref: "D1", value: "1N4148", pins: [{number: "1", name: "K", net: "GND"}, {number: "2", name: "A", net: "IN"}]}
      ]
    },
    parts: [{id: "d1", ref: "D1", value: "1N4148", parameters: {"Sim.Pins": "1=2 2=1"}}],
    defs: [],
    analysis: {type: "op"}
  });
  // Pin 2 (IN) mapped to SPICE node 1 (anode), pin 1 (GND) mapped to SPICE node 2 (cathode)
  const dLine = nl.elements.find(e => e.ref === "D1").line;
  assert.match(dLine, /^D1 IN 0 1N4148$/);
}

// ------------------------------------------------------------------ 6. End-to-end applyImport + pinTies + validateModelPinMap + exportNetlist
{
  require("../../app/packages/library/library-store.js");
  require("../../app/packages/spice/spice-import-ui.js");

  // 4-port subckt (IN, OUT, EN, GND) mapped onto a 3-pin symbol (1=IN, 2=OUT, 3=GND)
  // with unmapped SPICE port EN tied to pin 1 (IN) via pinTies!
  const subText = [
    ".subckt ENABLED_BUF IN OUT EN GND",
    "E1 OUT GND VALUE={if(V(EN,GND)>1, V(IN,GND), 0)}",
    "R1 IN GND 1Meg",
    "R2 EN GND 1Meg",
    ".ends ENABLED_BUF"
  ].join("\n");
  const parsed = V.importText(subText);
  const def = {
    id: "d-enbuf",
    name: "ENBUF_3PIN",
    symbol: {
      pins: [
        {number: "1", name: "IN", x: -10, y: 0},
        {number: "2", name: "OUT", x: 10, y: 0},
        {number: "3", name: "GND", x: 0, y: 10}
      ],
      shapes: []
    }
  };
  const project = {library: [def], documents: []};
  const touched = [];
  WaffleSpiceImportUI.applyImport(project, def, {
    parsed,
    kind: "subckt",
    name: "ENABLED_BUF",
    subckt: "ENABLED_BUF",
    pinMap: {"1": "IN", "2": "OUT", "3": "GND"},
    pinTies: {EN: "1"}
  }, touched);
  assert.ok(touched.some(t => t.library === true), "applyImport reports {library:true}");

  // validateModelPinMap accepts EN satisfied by pinTies
  const val = WaffleLibraryStore.validateModelPinMap(def, "spice");
  assert.equal(val.ok, true, "tied SPICE port passes validateModelPinMap: " + val.errors.join("; "));
  assert.deepEqual(val.unmappedPorts, []);

  // exportNetlist emits X card with EN tied to IN's net, and simulation evaluates to 3.3 V!
  const nl = X.exportNetlist({
    title: "pinTies E2E",
    netlist: {
      components: [
        {id: "v1", ref: "V1", value: "3.3", pins: [{number: "1", name: "+", net: "VIN"}, {number: "2", name: "-", net: "GND"}]},
        {id: "u1", ref: "U1", value: "ENBUF_3PIN", def: def.id, pins: [
          {number: "1", name: "IN", net: "VIN"},
          {number: "2", name: "OUT", net: "VOUT"},
          {number: "3", name: "GND", net: "GND"}
        ]},
        {id: "r1", ref: "R1", value: "10k", pins: [{number: "1", name: "1", net: "VOUT"}, {number: "2", name: "2", net: "GND"}]}
      ]
    },
    parts: [{id: "u1", ref: "U1", def: def.id}],
    defs: [def],
    analysis: {type: "op"}
  });
  const xLine = nl.elements.find(e => e.ref === "U1")?.line || "";
  assert.equal(xLine, "XU1 VIN VOUT VIN 0 ENABLED_BUF", "tied EN port resolves to pin 1's net (VIN)");
  const res = S.simulate(nl.text, {type: "op"});
  assert.ok(Math.abs(res.nodes.VOUT - 3.3) < 1e-6, "simulated tied-EN buffer outputs 3.3 V (got " + res.nodes.VOUT + ")");
}

// ------------------------------------------------------------------ 9. Unified security denylist (.inc + .csdf/wrdata/write/print/plot)
{
  const Wasm = require("../../extensions/spice/ngspice-wasm.js");
  const nasty = [
    "* malicious deck",
    ".inc /etc/passwd",
    ".include /etc/hosts",
    ".lib /tmp/evil.lib",
    ".csdf",
    "wrdata /tmp/out.txt v(out)",
    "write /tmp/raw.raw all",
    "print v(out)",
    "plot v(out)",
    "shell id",
    "V1 in 0 1",
    "R1 in out 1k",
    "R2 out 0 1k",
    ".end"
  ].join("\n");
  const vRes = V.importText(nasty);
  assert.equal(vRes.ok, true);
  assert.ok(!/\.inc\b|\.include\b|\.lib\b|\.csdf\b|\bwrdata\b|\bwrite\b|\bprint\b|\bplot\b|\bshell\b/i.test(vRes.text),
    "vendor.importText strips all forbidden cards: " + vRes.text);
  const wRes = Wasm.sanitizeDeck(nasty);
  const wText = wRes.lines.join("\n");
  assert.ok(!/\.inc\b|\.include\b|\.lib\b|\.csdf\b|\bwrdata\b|\bwrite\b|\bprint\b|\bplot\b|\bshell\b/i.test(wText),
    "ngspice-wasm.sanitizeDeck strips .inc and all forbidden cards: " + wText);
  assert.equal(V.FORBIDDEN_CARD, Wasm.sanitizeDeck ? V.FORBIDDEN_CARD : null);
}

// ------------------------------------------------------------------ 10. LTspice Lser expansion & PSpice $G_ global node preservation
{
  const ltLser = "* LTspice cap with ESR+ESL+Cpar\n.subckt CAP_ESL 1 2\nC1 1 2 10u Rser=50m Lser=2n Cpar=1p\n.ends\n";
  const r = V.importText(ltLser);
  assert.equal(r.ok, true);
  assert.ok(/RC1_ser\s+1\s+C1#rs\d+\s+50m/.test(r.text), "Rser expanded");
  assert.ok(/LC1_ser\s+C1#rs\d+\s+C1#ls\d+\s+2n/.test(r.text), "Lser expanded to explicit series inductor: " + r.text);
  assert.ok(/C1\s+C1#ls\d+\s+2\s+10u/.test(r.text), "main capacitor connects after Lser: " + r.text);
  assert.ok(/CC1_par\s+1\s+2\s+1p/.test(r.text), "Cpar expanded");

  const pspiceGlobal = "* PSpice global nodes + HSPICE comment\n.subckt DIG in out\nR1 $G_DPWR out 10k $ pull-up comment\nR2 out $G_DGND 10k\nR3 $D_HI $N_001 1k\n.ends\n";
  const g = V.importText(pspiceGlobal);
  assert.equal(g.ok, true);
  assert.ok(g.text.includes("$G_DPWR"), "preserves $G_DPWR: " + g.text);
  assert.ok(g.text.includes("$G_DGND"), "preserves $G_DGND: " + g.text);
  assert.ok(g.text.includes("$D_HI") && g.text.includes("$N_001"), "preserves $D_HI and $N_001: " + g.text);
  assert.ok(!g.text.includes("pull-up comment"), "still strips trailing HSPICE $ comment: " + g.text);
}

// ------------------------------------------------------------------ 11. WaffleSHA256.text reuse + {hash: false} + library-store delegation + allowEmbed: false
{
  let calledText = 0;
  const prevSha = globalThis.WaffleSHA256;
  globalThis.WaffleSHA256 = {text: s => { calledText++; return "a".repeat(64); }};
  try {
    assert.equal(V.sha256Hex("hello"), "a".repeat(64), "sha256Hex calls WaffleSHA256.text");
    assert.equal(calledText, 1);
    const noHash = V.importText("* test\n.model D1 D(IS=1e-14)\n", {hash: false});
    assert.equal(noHash.sha256, "", "{hash: false} skips sha256 computation");
    assert.equal(calledText, 1, "{hash: false} did not invoke WaffleSHA256.text");
  } finally {
    globalThis.WaffleSHA256 = prevSha;
  }

  // library-store.autoMapSpicePins delegates to WaffleSpiceVendor even with 2 args (negated pin names & fn)
  const pins = [
    {number: "1", name: "~EN"},
    {number: "2", name: "AVDD"},
    {number: "3", name: "AGND"},
    {number: "4", name: "FB"}
  ];
  const mapped = WaffleLibraryStore.autoMapSpicePins(pins, ["SHDN", "VCC", "GND", "FEEDBACK"]);
  assert.deepEqual(mapped, {"1": "SHDN", "2": "VCC", "3": "GND", "4": "FEEDBACK"}, "2-arg autoMapSpicePins uses unified synonym/negation matcher");

  // allowEmbed: false protects against silent model loss (Symbol Editor)
  const parsed = V.importText("* test\n.subckt BUF in out\nE1 out 0 in 0 1\n.ends\n");
  const def = {id: "d-sym", name: "BUF", symbol: {pins: [{number: "1", name: "in"}, {number: "2", name: "out"}]}};
  const tmpProj = {library: [def]};
  const spec = WaffleSpiceImportUI.applyImport(tmpProj, def, {
    parsed, kind: "subckt", name: "BUF", subckt: "BUF",
    pinMap: {"1": "in", "2": "out"},
    embedInProject: true, allowEmbed: false, shareAck: true
  });
  assert.ok(spec.modelText.includes(".subckt BUF"), "allowEmbed: false keeps modelText inline and never loses it");
  assert.equal(spec.modelRef, undefined);
  assert.equal(tmpProj.simulation, undefined);
}

console.log("spice-vendor-import tests passed");
