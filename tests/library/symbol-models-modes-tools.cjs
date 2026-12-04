"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const m of [
  "model", "geometry", "sha256", "library-pairing", "library-store", "library-panel",
  "symbol-editor", "sch-curves", "altium-records", "sch-import", "io", "altium-library-export"
]) {
  require(appFile(m));
}
const Spice = require("../../extensions/spice/spice.js");
const SpiceExport = require("../../extensions/spice/export.js");
const Ibis = require("../../extensions/si/ibis.js");
const SiEngine = require("../../extensions/si/engine.js");
const SiChannel = require("../../extensions/si/channel.js");
globalThis.WaffleIBIS = Ibis;
globalThis.WaffleSIChannel = SiChannel;

const A = Waffle;
const S = WaffleLibraryStore;
const L = WaffleLibrary;
const SE = WaffleSymbolEditor;
const C = WaffleSchCurves;

function makeDef(pins, shapes) {
  return {
    id: "def-test-1",
    name: "TestPart",
    prefix: "U",
    value: "TestPart",
    symbol: {
      pins: pins || [
        {number: "1", name: "OUT", x: 10.16, y: 0, electrical: 2, orientation: "right", length: 5.08},
        {number: "2", name: "IN-", x: -10.16, y: 2.54, electrical: 0, orientation: "left", length: 5.08},
        {number: "3", name: "IN+", x: -10.16, y: -2.54, electrical: 0, orientation: "left", length: 5.08}
      ],
      shapes: shapes || [{kind: "path", style: "body", closed: true, fill: true, points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]]}]
    }
  };
}

// =========================================================================
// 1. Library-level SPICE model bindings + netlist/simulation resolution
// =========================================================================
{
  const subcktText = [
    "* Custom voltage follower / divider subcircuit",
    ".SUBCKT MY_BUF INP INN",
    "+ OUT PARAMS: GAIN=100",
    "Rin INP INN 10meg",
    "E1 OUT 0 INP INN 1000 ; high gain stage",
    ".ENDS MY_BUF",
    ".MODEL D_CUSTOM D(IS=1e-14 N=1.5 RS=0.5)"
  ].join("\n");

  const parsed = S.parseSpiceText(subcktText);
  assert.equal(parsed.subckts.length, 1);
  assert.equal(parsed.firstSubckt.name, "MY_BUF");
  assert.deepEqual(parsed.firstSubckt.ports, ["INP", "INN", "OUT"], "continuation + PARAMS stripped cleanly");
  assert.equal(parsed.models.length, 1);
  assert.equal(parsed.firstModel.name, "D_CUSTOM");
  assert.equal(parsed.firstModel.type, "D");

  const def = makeDef();
  const autoMap = S.autoMapSpicePins(def.symbol.pins, parsed.firstSubckt.ports);
  assert.deepEqual(autoMap, {"3": "INP", "2": "INN", "1": "OUT"}, "auto-maps IN+/IN-/OUT synonyms");

  S.setSpiceModel(def, {
    name: "MY_BUF",
    kind: "subckt",
    subckt: "MY_BUF",
    modelText: subcktText,
    file: "my_buf.ckt",
    pinMap: autoMap
  });
  assert.equal(def.spiceModel.kind, "subckt");
  assert.equal(def.spiceModel.subckt, "MY_BUF");
  assert.deepEqual(def.spiceModel.pinMap, {"3": "INP", "2": "INN", "1": "OUT"});
  // Synced with def.models SIM entry
  assert.equal(def.models.length, 1);
  assert.equal(def.models[0].type, "SIM");
  assert.equal(def.models[0].name, "MY_BUF");
  assert.deepEqual(def.models[0].pinMap, {"3": ["INP"], "2": ["INN"], "1": ["OUT"]});
  assert.deepEqual(def.models[0].dataFiles, [{entity: "my_buf.ckt", kind: "CKT"}]);

  // Validation completeness checks
  const valOk = S.validateModelPinMap(def, "spice");
  assert.equal(valOk.ok, true);
  assert.equal(valOk.mapped, 3);
  assert.equal(valOk.unmappedPorts.length, 0);

  // Incomplete / duplicate / unknown pin validation
  const badDef = A.clone(def);
  S.setSpiceModel(badDef, {...def.spiceModel, pinMap: {"1": "OUT", "2": "OUT", "99": "INP"}});
  const valBad = S.validateModelPinMap(badDef, "spice");
  assert.equal(valBad.ok, false);
  assert.ok(valBad.unknownPins.includes("99"));
  assert.ok(valBad.duplicatePorts.includes("OUT"));
  assert.ok(valBad.unmappedPorts.includes("INN"));

  // Hydrate from def.models SIM-only (e.g. Altium import)
  const importedDef = makeDef();
  importedDef.models = A.clone(def.models);
  const readBack = S.readSpiceModel(importedDef);
  assert.equal(readBack.name, "MY_BUF");
  assert.equal(readBack.kind, "subckt");
  assert.deepEqual(readBack.pinMap, {"3": "INP", "2": "INN", "1": "OUT"});
  S.syncDefModels(importedDef);
  assert.equal(importedDef.spiceModel.subckt, "MY_BUF");

  // Wire into SPICE netlister + run actual OP simulation!
  const netlist = {
    components: [
      {id: "v1", ref: "V1", value: "2V", pins: [{number: "1", name: "+", net: "VIN"}, {number: "2", name: "-", net: "GND"}]},
      {id: "u1", ref: "U1", value: "MY_BUF", pins: [{number: "1", name: "OUT", net: "VOUT"}, {number: "2", name: "IN-", net: "VOUT"}, {number: "3", name: "IN+", net: "VIN"}]},
      {id: "r1", ref: "R1", value: "10k", pins: [{number: "1", net: "VOUT"}, {number: "2", net: "GND"}]}
    ]
  };
  const exp = SpiceExport.exportNetlist({
    title: "Library SPICE Subckt Test",
    netlist,
    parts: [
      {id: "v1", ref: "V1", value: "2V", def: "def-v"},
      {id: "u1", ref: "U1", value: "MY_BUF", def: def.id},
      {id: "r1", ref: "R1", value: "10k", def: "def-r"}
    ],
    defs: [def],
    analysis: {type: "op"}
  });
  const uLine = exp.elements.find(e => e.ref === "U1");
  assert.ok(uLine, "U1 resolved automatically from def.spiceModel");
  assert.equal(uLine.line, "XU1 VIN VOUT VOUT MY_BUF", "pinMap mapped INP=VIN, INN=VOUT, OUT=VOUT in subckt port order");
  assert.equal(exp.coverage.rows.find(r => r.ref === "U1").source, "library");
  assert.equal(exp.coverage.rows.find(r => r.ref === "U1").rung, "Vendor");
  assert.ok(exp.text.includes(".SUBCKT MY_BUF"), "modelText appended to SPICE deck");

  const simRes = Spice.simulate(exp.text, {type: "op"});
  const vout = simRes.nodes["VOUT"] ?? simRes.nodes["vout"];
  assert.ok(Math.abs(vout - 2 * 1000 / 1001) < 1e-3, "Unity-gain follower simulated VOUT ~ 1.998V, got " + vout);

  // Also test .MODEL library binding (MOSFET with custom pinMap G=1, S=2, D=3)
  const mosDef = {
    id: "def-mos",
    name: "CUSTOM_NMOS",
    prefix: "Q",
    value: "CUSTOM_NMOS",
    symbol: {
      pins: [
        {number: "1", name: "P1", x: -5.08, y: 0, orientation: "left", length: 2.54},
        {number: "2", name: "P2", x: 5.08, y: 2.54, orientation: "right", length: 2.54},
        {number: "3", name: "P3", x: 5.08, y: -2.54, orientation: "right", length: 2.54}
      ],
      shapes: []
    }
  };
  S.setSpiceModel(mosDef, {
    name: "MY_NMOS",
    kind: "model",
    modelText: ".MODEL MY_NMOS NMOS(VTO=1.0 KP=0.5)",
    pinMap: {"1": "G", "2": "S", "3": "D"}
  });
  const mosExp = SpiceExport.exportNetlist({
    title: "Library SPICE Model Test",
    netlist: {
      components: [
        {id: "q1", ref: "Q1", value: "CUSTOM_NMOS", pins: [{number: "1", net: "GATE"}, {number: "2", net: "GND"}, {number: "3", net: "DRAIN"}]}
      ]
    },
    parts: [{id: "q1", ref: "Q1", value: "CUSTOM_NMOS", def: mosDef.id}],
    defs: [mosDef]
  });
  assert.equal(mosExp.elements.find(e => e.ref === "Q1").line, "MQ1 DRAIN GATE 0 0 MY_NMOS", "MOSFET pinMap reorders D G S B properly");

  // Clear SPICE model removes both spiceModel and SIM entry
  S.setSpiceModel(def, null);
  assert.equal(def.spiceModel, undefined);
  assert.equal(def.models, undefined);
  console.log("PASS 1: Library SPICE bindings, pin mapping, sync, netlist & OP simulation");
}

// =========================================================================
// 2. Library-level IBIS model bindings + SI engine resolution
// =========================================================================
{
  const IBIS_TEXT = [
    "[IBIS Ver] 5.0",
    "[File Name] demo_buf.ibs",
    "[File Rev] 1.0",
    "[Component] DEMO_IC",
    "[Manufacturer] Demo",
    "[Package]",
    "R_pkg  0.1  0.08  0.12",
    "L_pkg  1.0n 0.8n  1.2n",
    "C_pkg  0.5p 0.4p  0.6p",
    "[Pin]  signal_name  model_name  R_pin  L_pin  C_pin",
    "1      TX_OUT       DRV_FAST    0.1    1.0n   0.5p",
    "2      RX_IN        RCV_STD     0.1    1.0n   0.5p",
    "3      VDD          POWER",
    "[Model] DRV_FAST",
    "Model_type Output",
    "C_comp  1.5p  1.2p  1.8p",
    "[Voltage Range] 3.3V 3.0V 3.6V",
    "[Pulldown]",
    "-3.3  -100m  -90m  -110m",
    "0.0    0.0    0.0    0.0",
    "3.3    100m   90m   110m",
    "[Pullup]",
    "-3.3   100m   90m   110m",
    "0.0    0.0    0.0    0.0",
    "3.3   -100m  -90m  -110m",
    "[Ramp]",
    "dV/dt_r 1.98/0.30n 1.80/0.35n 2.16/0.25n",
    "dV/dt_f 1.98/0.30n 1.80/0.35n 2.16/0.25n",
    "[Model] RCV_STD",
    "Model_type Input",
    "Vinl = 0.8V",
    "Vinh = 2.0V",
    "C_comp  2.0p  1.6p  2.4p",
    "[Voltage Range] 3.3V 3.0V 3.6V",
    "[GND Clamp]",
    "-3.3  -100m  -90m  -110m",
    "-0.7  -1m    -1m   -1m",
    "0.0    0.0    0.0   0.0",
    "3.3    0.0    0.0   0.0",
    "[POWER Clamp]",
    "-3.3   0.0    0.0   0.0",
    "0.0    0.0    0.0   0.0",
    "0.7    1m     1m    1m",
    "3.3    100m   90m   110m",
    "[End]"
  ].join("\n");

  const summary = S.parseIbisText(IBIS_TEXT);
  assert.equal(summary.components.length, 1);
  assert.equal(summary.components[0].name, "DEMO_IC");
  assert.deepEqual(summary.models, ["DRV_FAST", "RCV_STD"]);

  const drvDef = {
    id: "def-drv",
    name: "DEMO_IC",
    prefix: "U",
    symbol: {
      pins: [
        {number: "10", name: "TX_OUT", x: 5.08, y: 0, electrical: 2, orientation: "right", length: 2.54},
        {number: "11", name: "RX_IN", x: -5.08, y: 0, electrical: 0, orientation: "left", length: 2.54}
      ],
      shapes: []
    }
  };
  const autoIbis = S.autoMapIbisPins(drvDef.symbol.pins, summary, "DEMO_IC");
  assert.deepEqual(autoIbis, {"10": "1", "11": "2"}, "maps by signal name TX_OUT->1, RX_IN->2");

  S.setIbisModel(drvDef, {
    file: "demo_buf.ibs",
    component: "DEMO_IC",
    model: "DRV_FAST",
    text: IBIS_TEXT,
    pinMap: autoIbis
  });
  assert.equal(drvDef.ibisModel.component, "DEMO_IC");
  assert.equal(drvDef.models.length, 1);
  assert.equal(drvDef.models[0].type, "SI");
  assert.deepEqual(drvDef.models[0].pinMap, {"10": ["1"], "11": ["2"]});
  assert.equal(S.validateModelPinMap(drvDef, "ibis").ok, true);

  // Wire into SI engine plan(): no manual input.assign needed!
  const channelRec = {
    net: "DATA0",
    stackup: {
      thickness: 1.6, er: 4.2,
      layers: [
        {key: "Top", name: "Top", type: "Signal", z: 0.0175, t: 0.035, geometry: {structure: "microstrip", w: 0.2, h: 0.2, t: 0.035, er: 4.2}},
        {key: "Inner 1", name: "GND", type: "Plane", z: 0.235, t: 0.035, geometry: null}
      ]
    },
    tracks: [{id: "t1", layer: "Top", width: 0.2, points: [[0, 0], [40, 0]]}],
    vias: [],
    pads: [
      {part: "p1", ref: "U1", pin: "10", name: "TX_OUT", x: 0, y: 0, w: 0.8, h: 0.8, layer: "Top"},
      {part: "p2", ref: "U2", pin: "11", name: "RX_IN", x: 40, y: 0, w: 0.8, h: 0.8, layer: "Top"}
    ],
    parts: [
      {id: "p1", ref: "U1", value: "DEMO_IC", def: drvDef.id, pins: [{pin: "10", name: "TX_OUT", net: "DATA0", x: 0, y: 0, layer: "Top"}]},
      {id: "p2", ref: "U2", value: "DEMO_IC", def: drvDef.id, pins: [{pin: "11", name: "RX_IN", net: "DATA0", x: 40, y: 0, layer: "Top"}]}
    ],
    neighbours: []
  };
  const plan = SiEngine.plan({nets: [channelRec], defs: [drvDef], assign: {}});
  assert.equal(plan.driver.ref, "U1");
  assert.equal(plan.driver.source, "ibis");
  assert.equal(plan.driver.modelSource, "library");
  assert.equal(plan.driver.model.name, "DRV_FAST");
  assert.equal(plan.receivers[0].ref, "U2");
  assert.equal(plan.receivers[0].source, "ibis");
  assert.equal(plan.receivers[0].model.name, "RCV_STD");

  // Also test Altium SchLib export -> import round-trip for SIM + SI models
  S.setSpiceModel(drvDef, {
    name: "DEMO_SUB",
    kind: "subckt",
    subckt: "DEMO_SUB",
    modelText: ".SUBCKT DEMO_SUB TX RX\nR1 TX RX 50\n.ENDS",
    file: "demo.ckt",
    pinMap: {"10": "TX", "11": "RX"}
  });
  const schLib = WaffleAltiumLibraryExport.exportSchLib({library: [drvDef]}, {name: "ModelsLib"});
  const reimp = WaffleIO.read(schLib.name, schLib.bytes);
  const rDef = reimp.library[0];
  assert.equal(S.readSpiceModel(rDef).name, "DEMO_SUB");
  assert.deepEqual(S.readSpiceModel(rDef).pinMap, {"10": "TX", "11": "RX"});
  assert.equal(S.readIbisModel(rDef).component, "DEMO_IC");
  assert.deepEqual(S.readIbisModel(rDef).pinMap, {"10": "1", "11": "2"});
  console.log("PASS 2: Library IBIS bindings, SI engine auto-resolution & Altium SIM/SI round-trip");
}

// =========================================================================
// 3. Symbol alternate display modes (multi-mode + De Morgan backwards compat)
// =========================================================================
{
  const model = {
    parts: 1,
    alternate: false,
    displayModes: ["Normal"],
    pins: [
      {number: "1", name: "A", x: -7.62, y: -2.54, electrical: 0, length: 2.54, orientation: "left"},
      {number: "2", name: "Y", x: 7.62, y: 0, electrical: 2, length: 2.54, orientation: "right"}
    ],
    shapes: [
      {kind: "path", style: "body", closed: true, fill: true, points: [[-5.08, -5.08], [5.08, -5.08], [5.08, 5.08], [-5.08, 5.08]]}
    ]
  };
  // Add mode 1 (De Morgan) and mode 2 (IEEE)
  const m1 = SE.addDisplayMode(model);
  assert.equal(m1, 1);
  assert.deepEqual(model.displayModes, ["Normal", "De Morgan"]);
  assert.equal(model.alternate, true);
  assert.equal(model.shapes[0].displayMode, 0);
  assert.equal(model.shapes[0].alt, false);

  const m2 = SE.addDisplayMode(model, "IEEE");
  assert.equal(m2, 2);
  assert.deepEqual(model.displayModes, ["Normal", "De Morgan", "IEEE"]);
  model.shapes.push(SE.setItemDisplayMode({kind: "circle", style: "body", x: 0, y: 0, r: 2.54}, 1));
  model.shapes.push(SE.setItemDisplayMode({kind: "path", style: "body", closed: true, points: [[-2.54, -2.54], [2.54, -2.54], [0, 2.54]]}, 2));
  // Mode-specific pin position for mode 2 (same pin #2, different displayMode)
  model.pins[1] = SE.setItemDisplayMode({...model.pins[1]}, 0);
  model.pins.push(SE.setItemDisplayMode({number: "2", name: "Y", x: 7.62, y: 0, electrical: 2, length: 2.54, orientation: "right", inverted: true}, 1));
  model.pins.push(SE.setItemDisplayMode({number: "2", name: "Y_IEEE", x: 10.16, y: 0, electrical: 2, length: 5.08, orientation: "right"}, 2));

  // Build symbol & validate
  const built = L.buildSymbol(model);
  assert.deepEqual(built.symbol.displayModes, ["Normal", "De Morgan", "IEEE"]);
  assert.equal(built.symbol.alternate, true);
  const def = {id: "def-modes", name: "Gate3Mode", prefix: "U", value: "7400", symbol: built.symbol};
  const val = L.validateDef(def);
  assert.equal(val.ok, true, "3-mode symbol validates cleanly: " + val.errors.join("; "));
  assert.equal(S.health([def]).counts.error, 0);

  // Waffle.gate & Waffle.pins & WaffleSymbolEditor.filterGate
  const g0 = A.gate(def.symbol, {displayMode: 0});
  const g1Legacy = A.gate(def.symbol, {alt: true});
  const g1Mode = A.gate(def.symbol, {displayMode: 1});
  const g2 = A.gate(def.symbol, {displayMode: 2});
  assert.equal(g0.pins.length, 2);
  assert.equal(g0.pins.find(p => p.number === "2").name, "Y");
  assert.equal(g1Legacy.pins.find(p => p.number === "2").inverted, true, "legacy {alt: true} resolves mode 1");
  assert.equal(g1Mode.shapes.some(s => s.kind === "circle" && s.r === 2.54), true);
  assert.equal(g2.pins.find(p => p.number === "2").name, "Y_IEEE", "mode 2 resolves IEEE pin");
  assert.equal(g2.shapes.some(s => s.kind === "path" && s.points?.length === 3), true, "mode 2 resolves IEEE triangle");
  assert.equal(SE.filterGate(def.symbol, 1, 2).pins.find(p => p.number === "2").name, "Y_IEEE");
  assert.equal(SE.filterGate(def.symbol, 1, true).pins.find(p => p.number === "2").inverted, true);

  // Validate full project with placed part in displayMode 2
  const proj = A.project("ModesProj", [def]);
  const placed = A.instantiate(proj, def, [0, 0]);
  placed.displayMode = 2;
  proj.documents[0].items.push(placed);
  assert.ok(A.validate(JSON.parse(JSON.stringify(proj))));
  assert.equal(A.pins(placed, def, "schematic").find(p => p.number === "2").name, "Y_IEEE");

  // Rename & remove mode
  assert.equal(SE.renameDisplayMode(model, 2, "IEC"), true);
  assert.deepEqual(model.displayModes, ["Normal", "De Morgan", "IEC"]);

  // Altium SchLib round-trip of 3 display modes
  const libExp = WaffleAltiumLibraryExport.exportSchLib({library: [def]}, {name: "ModesLib"});
  const libImp = WaffleIO.read(libExp.name, libExp.bytes);
  const rSym = libImp.library[0].symbol;
  assert.equal(rSym.displayModes.length, 3, "DISPLAYMODECOUNT=3 round-trips");
  assert.ok(rSym.pins.some(p => p.displayMode === 2 && p.name === "Y_IEEE"), "mode 2 pin survives Altium SchLib round-trip");

  assert.equal(SE.removeDisplayMode(model, 1), true);
  assert.deepEqual(model.displayModes, ["Normal", "IEC"]);
  assert.equal(model.pins.find(p => p.name === "Y_IEEE").displayMode, 1, "mode 2 shifted down to mode 1 after removing mode 1");
  assert.equal(model.pins.find(p => p.name === "Y_IEEE").alt, true, "shifted mode 1 syncs alt=true");
  console.log("PASS 3: Multi-display modes, De Morgan compatibility, filtering & Altium round-trip");
}

// =========================================================================
// 4. Pin swap + part/gate swap group controls
// =========================================================================
{
  const pins = [
    {number: "1", name: "IN1", x: -7.62, y: -2.54, electrical: 0, length: 2.54, orientation: "left", part: 1},
    {number: "2", name: "IN2", x: -7.62, y: 2.54, electrical: 0, length: 2.54, orientation: "left", part: 1},
    {number: "3", name: "OUT1", x: 7.62, y: 0, electrical: 2, length: 2.54, orientation: "right", part: 1},
    {number: "4", name: "IN3", x: -7.62, y: -2.54, electrical: 0, length: 2.54, orientation: "left", part: 2},
    {number: "5", name: "IN4", x: -7.62, y: 2.54, electrical: 0, length: 2.54, orientation: "left", part: 2},
    {number: "6", name: "OUT2", x: 7.62, y: 0, electrical: 2, length: 2.54, orientation: "right", part: 2}
  ];
  assert.equal(SE.nextSwapGroupId(pins, "swapGroup"), "1");
  SE.assignSwapGroup(pins, [0, 1], {pinSwapGroup: "1", partSwapGroup: "A", partSwapSeq: "1"});
  SE.assignSwapGroup(pins, [3, 4], {pinSwapGroup: SE.nextSwapGroupId(pins, "swapGroup"), partSwapGroup: "A", partSwapSeq: "2"});
  assert.equal(pins[0].swapGroup, "1");
  assert.equal(pins[1].swapGroup, "1");
  assert.equal(pins[3].swapGroup, "2");
  assert.equal(pins[0].partSwapGroup, "A");
  assert.equal(pins[0].partSwapSeq, "1");
  assert.equal(pins[3].partSwapGroup, "A");
  assert.equal(pins[3].partSwapSeq, "2");

  const summary = SE.swapGroupSummary(pins);
  assert.deepEqual(summary.pinGroups, {"1": ["1", "2"], "2": ["4", "5"]});
  assert.deepEqual(summary.partGroups, {"A": ["1", "2", "4", "5"]});

  // Round-trip through buildSymbol -> symbolModel
  const model = {pins, shapes: [], parts: 2, alternate: false};
  const built = L.buildSymbol(model);
  assert.equal(built.symbol.pins[0].swapGroup, "1");
  assert.equal(built.symbol.pins[0].partSwapGroup, "A");
  assert.equal(built.symbol.pins[0].partSwapSeq, "1");
  const model2 = L.symbolModel(built.symbol);
  assert.equal(model2.pins[0].swapGroup, "1");
  assert.equal(model2.pins[0].partSwapGroup, "A");
  assert.equal(model2.pins[0].partSwapSeq, "1");

  // TSV table round-trip
  const tsv = L.tableFromPins(model2.pins, 2);
  assert.ok(tsv.includes("Pin Swap\tPart Swap"));
  const parsedRows = L.pinsFromTable(tsv);
  assert.equal(parsedRows[0].swapGroup, "1");
  assert.equal(parsedRows[0].partSwapGroup, "A");

  // Altium SchLib round-trip preserves SWAPIDPIN and SWAPIDPART
  const swDef = {id: "def-swap", name: "SwapGate", prefix: "U", symbol: built.symbol};
  const swLib = WaffleAltiumLibraryExport.exportSchLib({library: [swDef]}, {name: "SwapLib"});
  const swImp = WaffleIO.read(swLib.name, swLib.bytes);
  const ip0 = swImp.library[0].symbol.pins.find(p => p.number === "1");
  assert.equal(ip0.swapGroup, "1");
  assert.equal(ip0.partSwapGroup, "A");
  assert.equal(ip0.partSwapSeq, "1");

  // Selective clear
  SE.clearSwapGroups(pins, [0, 1], {pin: true, part: false});
  assert.equal(pins[0].swapGroup, undefined);
  assert.equal(pins[0].partSwapGroup, "A");
  SE.clearSwapGroups(pins, [0, 1], {pin: true, part: true});
  assert.equal(pins[0].partSwapGroup, undefined);
  assert.equal(pins[0].partSwapSeq, undefined);
  console.log("PASS 4: Pin swap + part/gate swap controls, buildSymbol & Altium round-trip");
}

// =========================================================================
// 5. New symbol drawing tools (polygon, roundrect, ellipse/arc, bezier, pin array)
// =========================================================================
{
  // Polygon (closed filled) & Polyline (open)
  const poly = SE.buildPolygonShape([[0, 0], [5.08, 0], [2.54, 5.08]], true, true);
  assert.equal(poly.closed, true);
  assert.equal(poly.fill, true);
  assert.equal(poly.points.length, 3);
  const pline = SE.buildPolygonShape([[0, 0], [2.54, 2.54], [5.08, 0]], false, false);
  assert.equal(pline.closed, undefined);
  assert.equal(pline.fill, undefined);

  // Rounded rectangle (with radius clamping)
  const rr = SE.buildRoundRectShape(-5.08, -2.54, 5.08, 2.54, 1.27);
  assert.equal(rr.closed, true);
  assert.equal(rr.fill, true);
  assert.deepEqual(rr.roundRect, {x: -5.08, y: -2.54, w: 10.16, h: 5.08, r: 1.27});
  assert.ok(rr.points.length >= 24);
  const rrClamped = SE.buildRoundRectShape(0, 0, 4, 2, 10);
  assert.equal(rrClamped.roundRect.r, 1, "radius clamped to min(w/2, h/2)");

  // Full ellipse & elliptical arc (exact WaffleSchCurves compatibility!)
  const fullEll = SE.buildEllipseShape(0, 0, 5.08, 2.54, 0, 360);
  assert.equal(fullEll.closed, true);
  const exactFull = C.ellipse(fullEll);
  assert.ok(exactFull, "full ellipse passes WaffleSchCurves.ellipse exact check");
  assert.ok(Math.abs(exactFull.sweep - 360) < 1e-6);

  const ellArc = SE.buildEllipseShape(2.54, -2.54, 5.08, 2.54, 30, 210);
  assert.equal(ellArc.closed, undefined);
  const exactArc = C.ellipse(ellArc);
  assert.ok(exactArc, "elliptical arc passes WaffleSchCurves.ellipse exact check");
  assert.ok(Math.abs(exactArc.sweep - 180) < 1e-6);
  const ep = SE.ellipseParams(ellArc);
  assert.ok(Math.abs(ep.rx - 5.08) < 1e-4 && Math.abs(ep.ry - 2.54) < 1e-4);

  // Cubic Bezier (4 points & 7 points, exact WaffleSchCurves compatibility!)
  const bez4 = SE.buildBezierShape([[0, 0], [2.54, -5.08], [7.62, 5.08], [10.16, 0]], 16);
  assert.ok(C.bezier(bez4), "single-segment Bezier passes WaffleSchCurves.bezier exact check");
  // Moving points keeps exact Bezier curve intact (relative controlPoints)
  const movedBez = A.clone(bez4);
  movedBez.points = movedBez.points.map(([x, y]) => [x + 5.08, y - 2.54]);
  const movedCtrl = C.bezier(movedBez);
  assert.ok(movedCtrl, "moved Bezier stays exact in WaffleSchCurves");
  assert.ok(Math.abs(movedCtrl[3][0] - 15.24) < 1e-5 && Math.abs(movedCtrl[3][1] - -2.54) < 1e-5);

  const bez7 = SE.buildBezierShape([[0, 0], [1, -2], [3, -2], [4, 0], [5, 2], [7, 2], [8, 0]], 12);
  assert.equal(C.bezier(bez7).length, 7, "two-segment Bezier passes WaffleSchCurves.bezier");

  // Pin array / Bus pins
  const busPins = SE.generatePinArray({
    startNumber: "1", count: 4, namePrefix: "DATA", nameStart: 0, busStyle: "bracket",
    orientation: "left", length: 5.08, pitch: 2.54, electrical: 1, startPos: [-10.16, -5.08], swapGroup: "BUS0"
  });
  assert.equal(busPins.length, 4);
  assert.deepEqual(busPins.map(p => p.number), ["1", "2", "3", "4"]);
  assert.deepEqual(busPins.map(p => p.name), ["DATA[0]", "DATA[1]", "DATA[2]", "DATA[3]"]);
  assert.deepEqual(busPins.map(p => p.y), [-5.08, -2.54, 0, 2.54]);
  assert.ok(busPins.every(p => p.swapGroup === "BUS0" && p.x === -10.16 && p.orientation === "left"));

  const topPins = SE.generatePinArray({
    startNumber: "A1", count: 3, namePrefix: "CLK", nameStart: 1,
    orientation: "up", length: 2.54, pitch: 2.54, startPos: [-2.54, -7.62]
  });
  assert.deepEqual(topPins.map(p => p.number), ["A1", "A2", "A3"]);
  assert.deepEqual(topPins.map(p => p.name), ["CLK1", "CLK2", "CLK3"]);
  assert.deepEqual(topPins.map(p => p.x), [-2.54, 0, 2.54]);

  // Full validation + Altium SchLib export of all new shapes
  const richModel = {pins: [...busPins, ...topPins], shapes: [poly, pline, rr, fullEll, ellArc, bez4], parts: 1, alternate: false};
  const richBuilt = L.buildSymbol(richModel);
  const richDef = {id: "def-rich", name: "RichSymbol", prefix: "U", symbol: richBuilt.symbol};
  const richVal = L.validateDef(richDef);
  assert.equal(richVal.ok, true, "All new drawing shapes pass Waffle.validate: " + richVal.errors.join("; "));

  const richLib = WaffleAltiumLibraryExport.exportSchLib({library: [richDef]}, {name: "RichLib"});
  assert.ok(richLib.counts.shapes >= 6, "All new shapes exported to Altium SchLib");
  const richReimp = WaffleIO.read(richLib.name, richLib.bytes);
  assert.equal(richReimp.library[0].symbol.pins.length, 7);
  assert.ok(richReimp.library[0].symbol.shapes.some(s => s.bezier), "Bezier curve preserved in Altium SchLib round-trip");
  assert.ok(richReimp.library[0].symbol.shapes.some(s => s.ellipse), "Ellipse/elliptical arc preserved in Altium SchLib round-trip");
  console.log("PASS 5: Polygon, polyline, rounded rect, ellipse/arc, Bezier & pin array tools");
}
