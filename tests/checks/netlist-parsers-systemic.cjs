"use strict";
// Systemic regression tests for netlist extraction/formats, canonical netlist text,
// and shared XML parsing:
//   1. Duplicate-designator board parts preserved with deterministic disambiguation.
//   2. WaffleXML IPC & IDX numeric character reference validation (bounds, NUL, surrogates, trailing chars).
//   3. WaffleXML non-IPC null-prototype namespace map & __proto__ attribute safety.
//   4. WaffleNetlistText.validate() support for power_out mapped to ERC Power (7).
//   5. WaffleNetlistText.compile() hierarchical PCB-to-schematic net reconciliation for tags & signals.
//   6. Unnumbered PCB pads (pad.number === "") round-trip across Protel, CSV, KiCad & netlist-text.
//   7. WaffleNetlist.protel() newline & block-delimiter sanitization with diagnostics.
//   8. WaffleNetlist.kicad() libparts keyed by pin-set signature to retain unconnected pins.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const f of [
  "model", "parts", "design-query-record", "sch-objects", "hierarchy", "multichannel", "signals",
  "altium-rules", "rules", "erc", "netlist", "netlist-text", "mcad-xml", "fab-outputs", "ipc2581"
]) require(appFile(f + ".js"));

const A = Waffle, N = WaffleNetlist, T = WaffleNetlistText, X = WaffleXML, IPC = WaffleIPC2581;
const netSet = n => Object.fromEntries(n.nets.map(x => [x.name, x.nodes.map(y => y.ref + "-" + y.pin).sort()]));

// =========================================================================
// 1. Duplicate-designator board parts (arrayed/repeated-node PCB strips)
// =========================================================================
{
  const uDef = {
    id: "ic-dup", name: "IC", prefix: "U", value: "CTRL",
    footprint: {name: "QFN-2", pads: [
      {number: "1", x: -1, y: 0, w: 0.5, h: 0.5, shape: "rect", layer: "Top"},
      {number: "2", x: 1, y: 0, w: 0.5, h: 0.5, shape: "rect", layer: "Top"}
    ], shapes: []}
  };
  const rDef = {
    id: "r-dup", name: "RES", prefix: "R", value: "10k",
    footprint: {name: "0603", pads: [
      {number: "1", x: -0.8, y: 0, w: 0.6, h: 0.6, shape: "rect", layer: "Top"},
      {number: "2", x: 0.8, y: 0, w: 0.6, h: 0.6, shape: "rect", layer: "Top"}
    ], shapes: []}
  };
  const board = {
    id: "b-dup", kind: "pcb", items: [
      // First U1 has empty pinNets; second U1 holds the routed connections.
      {id: "u1-a", kind: "part", def: "ic-dup", ref: "U1", x: 10, y: 10, angle: 0, pinNets: {}},
      {id: "u1-b", kind: "part", def: "ic-dup", ref: "U1", x: 20, y: 10, angle: 0, pinNets: {"1": "VCC", "2": "GND"}},
      // Existing U1_2 forces the duplicate U1 to skip U1_2 and pick U1_3.
      {id: "u1-existing", kind: "part", def: "ic-dup", ref: "U1_2", x: 30, y: 10, angle: 0, pinNets: {"1": "VCC", "2": "SIG_X"}},
      // Two R1 instances on VCC/GND plus distinct per-node nets.
      {id: "r1-a", kind: "part", def: "r-dup", ref: "R1", x: 10, y: 20, angle: 0, pinNets: {"1": "VCC", "2": "NODE_A"}},
      {id: "r1-b", kind: "part", def: "r-dup", ref: "R1", x: 20, y: 20, angle: 0, pinNets: {"1": "GND", "2": "NODE_B"}}
    ]
  };
  const proj = {name: "DupStrip", documents: [board], library: [uDef, rDef]};
  const seenParts = [];
  const ex = N.extract(proj, {source: "pcb", board: "b-dup", onPart: (ref, doc, item) => seenParts.push([ref, item.id])});
  assert.equal(ex.components.length, 5, "all 5 board parts preserved");
  assert.equal(seenParts.length, 5, "onPart called for every physical board part");
  assert.deepEqual(ex.components.map(c => c.ref), ["R1", "R1_2", "U1", "U1_2", "U1_3"]);
  assert.deepEqual(netSet(ex), {
    GND: ["R1_2-1", "U1_3-2"],
    NODE_A: ["R1-2"],
    NODE_B: ["R1_2-2"],
    SIG_X: ["U1_2-2"],
    VCC: ["R1-1", "U1_2-1", "U1_3-1"]
  }, "all multi-pin and per-node nets retain every connected pin");
  assert.ok(ex.issues.some(s => /Duplicate board designator U1; listed as U1_3/.test(s)));
  assert.ok(ex.issues.some(s => /Duplicate board designator R1; listed as R1_2/.test(s)));

  // Round-trip through Protel, KiCad, CSV, and canonical netlist-text.
  assert.deepEqual(netSet(N.parse(N.protel(ex), {format: "protel"})), netSet(ex));
  assert.deepEqual(netSet(N.parse(N.kicad(ex), {format: "kicad"})), netSet(ex));
  assert.deepEqual(netSet(N.parse(N.csv(ex), {format: "csv"})), netSet(ex));
  const compiled = T.compile(proj);
  assert.deepEqual(T.validate(compiled.text).diagnostics, [], "canonical netlist validates cleanly");

  // Reversing board.items produces identical canonical netlist text.
  const rev = JSON.parse(JSON.stringify(proj));
  rev.documents[0].items.reverse();
  assert.equal(T.compile(rev).text, compiled.text, "duplicate disambiguation is independent of board item order");
}

// =========================================================================
// 2 & 3. WaffleXML character-reference validation & namespace/__proto__ hardening
// =========================================================================
{
  // IPC profile: out-of-range, NUL, and lone surrogates throw XMLError (never uncaught RangeError).
  for (const bad of [
    '<a x="&#99999999;"/>',
    '<a x="&#x110000;"/>',
    '<a x="&#0;"/>',
    '<a x="&#xd800;"/>',
    '<a x="&#xdfff;"/>',
    '<a>&#99999999;</a>',
    '<a>&#x110000;</a>',
    '<a>&#0;</a>',
    '<a>&#xd800;</a>'
  ]) {
    assert.throws(() => X.parse(bad, {profile: "ipc"}), e => e instanceof X.XMLError, "IPC rejects " + bad);
    assert.throws(() => X.parse(bad), e => e instanceof X.XMLError, "IDX rejects " + bad);
  }
  // IPC-2581 parse wraps XMLError as Error (not RangeError) and check() reports an error diagnostic.
  const badIpc = '<?xml version="1.0"?><IPC-2581 revision="B"><Content roleRef="&#99999999;"/></IPC-2581>';
  assert.throws(() => IPC.parse(badIpc), e => e instanceof Error && !(e instanceof RangeError) && /bad character reference/i.test(e.message));
  const chk = IPC.check(badIpc);
  assert.equal(chk.ok, false);
  assert.ok(chk.errors.some(m => /bad character reference/i.test(m)));

  // IDX & IPC profiles reject trailing garbage and malformed char refs.
  for (const bad of ["<a>&#65xyz;</a>", '<a x="&#x41zz;"/>', "<a>&#X41;</a>", "<a>&#-5;</a>", "<a>&#+65;</a>"]) {
    assert.throws(() => X.parse(bad), e => e instanceof X.XMLError, "IDX rejects malformed char ref " + bad);
    assert.throws(() => X.parse(bad, {profile: "ipc"}), e => e instanceof X.XMLError, "IPC rejects malformed char ref " + bad);
  }
  // Valid BMP and astral scalar values still decode properly in both profiles.
  assert.equal(X.parse('<a x="&#65;&#x42;&#x1f600;"/>').attrs.x, "AB\u{1f600}");
  assert.equal(X.parse('<a x="&#65;&#x42;&#x1f600;"/>', {profile: "ipc"}).attrs.x, "AB\u{1f600}");

  // Non-IPC mode: Object.prototype keys must NOT satisfy undeclared namespace prefix lookup.
  for (const bad of [
    "<constructor:foo/>",
    "<toString:foo/>",
    "<__proto__:foo/>",
    '<a constructor:x="1"/>',
    '<a valueOf:x="1"/>'
  ]) {
    assert.throws(() => X.parse(bad), e => e instanceof X.XMLError && /Undeclared namespace prefix/.test(e.message), "rejects " + bad);
  }
  // Non-IPC & IPC modes preserve __proto__ and toString as own attributes without prototype pollution.
  for (const opts of [{}, {profile: "ipc"}]) {
    const node = X.parse('<a __proto__="polluted" toString="bar"/>', opts);
    assert.equal(Object.hasOwn(node.attrs, "__proto__"), true);
    assert.equal(node.attrs["__proto__"], "polluted");
    assert.equal(Object.hasOwn(node.attrs, "toString"), true);
    assert.equal(node.attrs.toString, "bar");
    assert.equal(Object.getPrototypeOf(node.attrs), Object.prototype);
    assert.equal(({}).polluted, undefined);
    assert.throws(() => X.parse('<a __proto__="1" __proto__="2"/>', opts), e => e instanceof X.XMLError);
  }
  // Explicit xmlns:__proto__ binds safely in null-prototype nsMap.
  const nsProto = X.parse('<a xmlns:__proto__="urn:test" __proto__:k="v"/>', {prefixes: {p: "urn:test"}});
  assert.equal(nsProto.attrs["p:k"], "v");
  assert.equal(({}).k, undefined);
  // typeOf must not read Object.prototype via nsMap.
  const noProtoType = X.parse('<a xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="constructor:Thing"/>', {prefixes: {xsi: "http://www.w3.org/2001/XMLSchema-instance"}});
  assert.equal(X.typeOf(noProtoType, {xsi: "http://www.w3.org/2001/XMLSchema-instance"}), "constructor:Thing");
}

// =========================================================================
// 4. WaffleNetlistText.validate() accepts power_out & maps ERC Power (7)
// =========================================================================
{
  assert.ok(N.pinTypes.includes("power_out"), "WaffleNetlist.pinTypes includes power_out");
  assert.equal(N.electricalOf.power_out, 7, "power_out maps to Waffle ERC Power (7)");

  const p = A.project("RegCheck"), s = p.documents[0];
  p.library.push(
    {
      id: "reg", name: "REG", prefix: "U", value: "LDO", footprintName: "SOT-223",
      symbol: {shapes: [], pins: [
        {number: "1", name: "IN", x: -5.08, y: 0, electrical: 7},
        {number: "2", name: "OUT", x: 5.08, y: 0, electrical: 7, kicadElectrical: "power_out"}
      ]}
    },
    {
      id: "load", name: "LOAD", prefix: "U", value: "MCU", footprintName: "QFN",
      symbol: {shapes: [], pins: [
        {number: "1", name: "VDD", x: -5.08, y: 0, electrical: 7},
        {number: "2", name: "DRV", x: 5.08, y: 0, electrical: 2}
      ]}
    }
  );
  s.items.push(
    {id: "u1", kind: "part", def: "reg", ref: "U1", value: "LDO", x: 20, y: 20, angle: 0},
    {id: "u2", kind: "part", def: "load", ref: "U2", value: "MCU", x: 40, y: 20, angle: 0},
    {id: "w1", kind: "wire", net: "V3V3", points: [[25.08, 20], [34.92, 20]]}
  );
  const compiled = T.compile(p);
  assert.match(compiled.text, /2:power_out/);
  const val = T.validate(compiled.text);
  assert.equal(val.valid, true, "compiled power_out netlist validates cleanly: " + JSON.stringify(val.diagnostics));
  assert.deepEqual(val.diagnostics, []);

  // power_out + output clashes in ERC matrix (Power=7 vs Output=2 -> Error).
  const clash = T.validate("netlist 1\npart U1 value LDO footprint SOT pins [2:power_out]\npart U2 value MCU footprint QFN pins [2:output]\nnet V3V3 = [U1.2, U2.2]\n");
  assert.equal(clash.valid, false);
  assert.ok(clash.diagnostics.some(d => d.code === "pin-matrix" && /power_out and output/.test(d.message)), JSON.stringify(clash.diagnostics));

  // Prototype keys are never accepted as electrical pin types.
  for (const badType of ["toString", "__proto__", "constructor"]) {
    const r = T.validate(`netlist 1\npart U1 value X footprint Y pins [1:${badType}]\n`);
    assert.ok(r.diagnostics.some(d => d.code === "pin-type"), "rejects pin type " + badType);
  }
}

// =========================================================================
// 5. WaffleNetlistText.compile() reconciles hierarchical PCB net names & scoped boards
// =========================================================================
{
  const p = A.project("HierTags", []);
  const root = A.sheet("schematic", "Root");
  const childA = A.sheet("schematic", "SubSheet");
  const childB = A.sheet("schematic", "SubPhy");
  const board = A.sheet("pcb", "MainBoard");
  root.netNaming = childA.netNaming = childB.netNaming = "kicad";
  p.documents = [root, childA, childB, board];
  p.rules = {list: [{id: "scope1", type: "ercNetScope", netScope: "hierarchical", scope: WaffleDesignQueryRecord.selector("all"), enabled: true}]};

  const rDef = {
    id: "r1", name: "R", prefix: "R", value: "100",
    symbol: {shapes: [], pins: [
      {number: "1", name: "1", x: -2.54, y: 0, electrical: 4},
      {number: "2", name: "2", x: 2.54, y: 0, electrical: 4}
    ]},
    footprint: {name: "0402", pads: [
      {number: "1", x: -0.5, y: 0, w: 0.5, h: 0.5, layer: "Top"},
      {number: "2", x: 0.5, y: 0, w: 0.5, h: 0.5, layer: "Top"}
    ], shapes: []}
  };
  p.library.push(rDef);

  // Root has sheet symbols SubSheet (with port SIG_A) and two nested SubPhy sheets.
  const symA = WaffleSchObjects.make("sheetsymbol", [20, 20], {name: "SubSheet", sheet: childA.id, entries: [{id: "e1", name: "SIG_A", side: "right", offset: 5.08}]});
  const symB = WaffleSchObjects.make("sheetsymbol", [60, 20], {name: "TargetPhy", sheet: childB.id});
  root.items.push(
    symA, symB,
    {id: "rRoot", kind: "part", def: "r1", ref: "R1", x: 10, y: 50, angle: 0},
    {id: "lRoot", kind: "netlabel", x: 7.46, y: 50, text: "ROOT_SIG"},
    {id: "wAuto", kind: "wire", points: [[12.54, 50], [17.62, 50]]}
  );
  // Child SubSheet has port SIG_A, plus differential pair DIFF_P / DIFF_N.
  childA.items.push(
    {id: "rSub", kind: "part", def: "r1", ref: "R2", x: 20, y: 20, angle: 0},
    {id: "pSig", kind: "port", x: 17.46, y: 20, text: "SIG_A"},
    {id: "lDp", kind: "netlabel", x: 22.54, y: 20, text: "DIFF_P"},
    {id: "rSub2", kind: "part", def: "r1", ref: "R3", x: 20, y: 40, angle: 0},
    {id: "lDn", kind: "netlabel", x: 17.46, y: 40, text: "DIFF_N"},
    {id: "lDupA", kind: "netlabel", x: 22.54, y: 40, text: "PHY_D+"}
  );
  // Child SubPhy also has local label PHY_D+ (colliding with SubSheet's PHY_D+, disambiguated to PHY_D+_TargetPhy).
  childB.items.push(
    {id: "rPhy", kind: "part", def: "r1", ref: "R4", x: 20, y: 20, angle: 0},
    {id: "lDupB", kind: "netlabel", x: 17.46, y: 20, text: "PHY_D+"}
  );
  // Board holds KiCad-style slash-prefixed net names and auto net name on R1 pin 2.
  board.items.push(
    {id: "br1", kind: "part", def: "r1", ref: "R1", x: 10, y: 10, angle: 0, pinNets: {"1": "/ROOT_SIG", "2": "Net-(R1-Pad2)"}},
    {id: "br2", kind: "part", def: "r1", ref: "R2", x: 20, y: 10, angle: 0, pinNets: {"1": "/SubSheet/SIG_A", "2": "/SubSheet/DIFF_P"}}
  );
  // Signals/tags store uses KiCad hierarchical PCB net names + an unmapped stale net.
  p.signals = {
    version: 1,
    tags: [{name: "Diff"}, {name: "RootClass"}],
    nets: {
      "/SubSheet/SIG_A": {tags: ["Diff"]},
      "/TargetPhy/PHY_D+": {tags: ["Diff"]},
      "/ROOT_SIG": {tags: ["RootClass"]},
      "Net-(R1-Pad2)": {tags: ["RootClass"]},
      "/GhostSheet/STALE_NET": {tags: ["Diff"]}
    },
    signals: [
      {id: "dp1", name: "USB_DP", kind: "diff", legs: [{polarity: 1, nets: ["/SubSheet/DIFF_P"]}, {polarity: -1, nets: ["/SubSheet/DIFF_N"]}], tags: ["Diff"]},
      {id: "stale", name: "GoneSig", kind: "single", legs: [{nets: ["/GhostSheet/STALE_NET"]}]},
      {id: "b1", name: "AllSigs", kind: "bus", members: ["dp1", "stale"]}
    ]
  };
  const compiled = T.compile(p);
  const val = T.validate(compiled.text);
  assert.equal(val.valid, true, "compiled hierarchical netlist validates cleanly: " + JSON.stringify(val.diagnostics));
  assert.deepEqual(val.diagnostics, []);
  assert.match(compiled.text, /tag Diff nets \[.*SIG_A.*\] signals \[USB_DP\]/);
  assert.match(compiled.text, /tag Diff nets \[.*PHY_D\+_TargetPhy.*\]/);
  assert.match(compiled.text, /tag RootClass nets \[Net-R1-2, ROOT_SIG\]/);
  assert.match(compiled.text, /signal USB_DP diff = \[DIFF_P, SIG_A\] \| \[DIFF_N\]/);
  assert.match(compiled.text, /signal AllSigs bus = \[USB_DP\]/);
  assert.ok(!compiled.text.includes("STALE_NET"), "unmapped stale net omitted");
  assert.equal(compiled.counts.signals, 2, "counts.signals matches emitted signals");

  // Multi-board scoped project: board2 only implements Cartridge sheet, so unscoped tags/signals on Main sheet
  // are excluded and validate() passes cleanly.
  const q = JSON.parse(JSON.stringify(WaffleParts.example()));
  q.signals = {version: 1, signals: [{id: "src", name: "VinSig", kind: "single", legs: [{nets: ["VIN"]}]}], tags: [{name: "Power"}], nets: {GND: {tags: ["Power"]}}};
  const cart = A.sheet("schematic", "Cartridge"), board2 = A.sheet("pcb", "CartBoard");
  board2.sync = {scope: [cart.id]};
  const stdR = q.library.find(d => d.id === "std-r"), part = {...A.instantiate(q, stdR, [0, 0]), ref: "R9"};
  cart.items.push(part);
  for (const pin of A.pins(part, stdR, "schematic")) cart.items.push({id: A.id(), kind: "netlabel", x: pin.at[0], y: pin.at[1], text: "CART_" + pin.number});
  q.documents.push(cart, board2);
  const scoped = T.compile(q, {board: board2.id});
  assert.deepEqual(T.validate(scoped.text).diagnostics, [], "scoped board netlist validates without unknown-net");

  // Custom footprint pinMap: getPinAlias() maps board pad number through Waffle.pinForPad() to schematic pin.
  {
    const pm = A.project("PinMapAlias", []);
    const s = A.sheet("schematic", "Sheet1"), b = A.sheet("pcb", "Board1");
    pm.documents = [s, b];
    const mappedDef = {
      id: "d-map", name: "DIODE", prefix: "D", value: "1N4148",
      pinMap: {"A": "1", "K": "2"},
      symbol: {shapes: [], pins: [
        {number: "A", name: "A", x: -2.54, y: 0, electrical: 4},
        {number: "K", name: "K", x: 2.54, y: 0, electrical: 4}
      ]},
      footprint: {name: "SOD-123", pads: [
        {number: "1", x: -1, y: 0, w: 0.8, h: 0.8, layer: "Top"},
        {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, layer: "Top"}
      ], shapes: []}
    };
    pm.library.push(mappedDef);
    s.items.push(
      {id: "sd1", kind: "part", def: "d-map", ref: "D1", x: 10, y: 10, angle: 0},
      {id: "la", kind: "netlabel", x: 7.46, y: 10, text: "SCH_ANODE"},
      {id: "lk", kind: "netlabel", x: 12.54, y: 10, text: "SCH_CATHODE"}
    );
    b.items.push({id: "bd1", kind: "part", def: "d-map", ref: "D1", x: 10, y: 10, angle: 0, pinNets: {"1": "PCB_ANODE_ALIAS", "2": "PCB_CATHODE_ALIAS"}});
    pm.signals = {version: 1, tags: [{name: "DiodeNet"}], nets: {"PCB_ANODE_ALIAS": {tags: ["DiodeNet"]}}, signals: []};
    const comp = T.compile(pm);
    assert.deepEqual(T.validate(comp.text).diagnostics, [], "pinMap-aliased net validates cleanly");
    assert.match(comp.text, /tag DiodeNet nets \[SCH_ANODE\] signals \[\]/);
  }
}

// =========================================================================
// 6. Unnumbered PCB pads (pad.number === "") across Protel, CSV, KiCad & netlist-text
// =========================================================================
{
  const qfn = {
    id: "qfn-ep", name: "QFN", prefix: "U", value: "IC",
    footprint: {name: "QFN-16", pads: [
      {number: "1", x: -2, y: 0, w: 0.4, h: 0.8, layer: "Top"},
      {number: "", x: 0, y: 0, w: 2, h: 2, layer: "Top", net: "GND"}
    ], shapes: []}
  };
  const hdr = {
    id: "hdr-ep", name: "HDR", prefix: "J", value: "SHIELD",
    footprint: {name: "SHIELD", pads: [
      {number: "1", x: -1, y: 0, w: 0.5, h: 0.5, layer: "Top"},
      {number: "", x: 1, y: 0, w: 1, h: 1, layer: "Top"}
    ], shapes: []}
  };
  const board = {
    id: "b-ep", kind: "pcb", items: [
      {id: "u1", kind: "part", def: "qfn-ep", ref: "U1", x: 10, y: 10, angle: 0, pinNets: {"1": "SIG"}},
      {id: "u2", kind: "part", def: "qfn-ep", ref: "U2", x: 20, y: 10, angle: 0, pinNets: {"1": "SIG", "": "GND"}},
      {id: "j1", kind: "part", def: "hdr-ep", ref: "J-1", x: 30, y: 10, angle: 0, pinNets: {"1": "SIG", "": "GND"}}
    ]
  };
  const proj = {name: "ExposedPads", documents: [board], library: [qfn, hdr]};
  const ex = N.extract(proj, {source: "pcb", board: "b-ep"});
  const wantGnd = ["J-1-", "U1-", "U2-"];
  assert.deepEqual(netSet(ex).GND, wantGnd);

  // Protel round-trip keeps all unnumbered pads (including hyphenated ref J-1-).
  const protelText = N.protel(ex);
  const protelParsed = N.parse(protelText, {format: "protel"});
  assert.deepEqual(protelParsed.issues, []);
  assert.deepEqual(netSet(protelParsed).GND, wantGnd);

  // CSV round-trip keeps all unnumbered pads, while still dropping rows missing the Pin column.
  const csvText = N.csv(ex);
  const csvParsed = N.parse(csvText, {format: "csv"});
  assert.deepEqual(netSet(csvParsed).GND, wantGnd);
  const dropped = [];
  N.parse("Net,Designator,Pin\r\nGND,U1,\r\nGND,U2\r\n,U3,1\r\n", {format: "csv", decision: (k, s, o, r) => dropped.push([s, o])});
  assert.equal(dropped.length, 2, "row missing Pin column and row missing Net are dropped");

  // KiCad round-trip keeps all unnumbered pads.
  assert.deepEqual(netSet(N.parse(N.kicad(ex), {format: "kicad"})).GND, wantGnd);

  // importInto() -> extract({source: "schematic"}) retains unnumbered pads across Protel, CSV, and KiCad.
  for (const [fmt, text] of [["protel", protelText], ["csv", csvText], ["kicad", N.kicad(ex)]]) {
    const impProj = A.project("ImpUnnumbered-" + fmt, []);
    impProj.documents = [];
    const parsedFmt = N.parse(text, {format: fmt});
    const impRes = N.importInto(impProj, parsedFmt, {});
    const genSheet = impProj.documents.find(d => d.id === impRes.sheet_id);
    const reExtracted = N.extract({...impProj, documents: [genSheet]}, {source: "schematic"});
    assert.deepEqual(netSet(reExtracted).GND, wantGnd, fmt + " importInto -> schematic extract keeps unnumbered pads");
  }

  // Canonical netlist-text compiles and validates unnumbered pads cleanly.
  const compiled = T.compile(proj);
  assert.match(compiled.text, /"":passive/);
  assert.match(compiled.text, /U1\.""/);
  assert.deepEqual(T.validate(compiled.text).diagnostics, [], "netlist-text validates unnumbered pads");
  // Missing pin token (without quoted empty string) is still a syntax error.
  assert.ok(T.validate('netlist 1\npart U1 value "" footprint "" pins ["":passive]\nnet GND = [U1.]\n').diagnostics.some(d => d.code === "syntax"));
}

// =========================================================================
// 7. WaffleNetlist.protel() sanitizes newlines & standalone delimiters
// =========================================================================
{
  const nl = {
    components: [
      {ref: "R1", footprint: "0603\n]", value: "10k\n(\nGND\nR1-1\n)", pins: [{number: "1", name: "", type: "passive", net: "SIG"}]},
      {ref: "R2", footprint: "]", value: ")", pins: [{number: "1", name: "", type: "passive", net: "SIG"}]},
      {ref: "R3", footprint: "\n]\n", value: " [ ", pins: [{number: "1", name: "", type: "passive", net: ")"}]}
    ],
    nets: [
      {code: 1, name: "SIG", nodes: [{ref: "R1", pin: "1"}, {ref: "R2", pin: "1"}]},
      {code: 2, name: ")", nodes: [{ref: "R3", pin: "1"}]}
    ],
    issues: []
  };
  const pt = N.protel(nl);
  assert.ok(nl.issues.length >= 4, "sanitization emitted diagnostic notes: " + JSON.stringify(nl.issues));
  const parsed = N.parse(pt, {format: "protel"});
  assert.deepEqual(parsed.issues, [], "sanitized Protel parses cleanly with zero errors");
  assert.equal(parsed.components.length, 3);
  assert.equal(parsed.nets.length, 2, "no injected GND net block");
  assert.deepEqual(netSet(parsed).SIG, ["R1-1", "R2-1"]);
  assert.equal(parsed.components.find(c => c.ref === "R1").footprint, "0603 ]");
  assert.equal(parsed.components.find(c => c.ref === "R1").value, "10k ( GND R1-1 )");
  assert.equal(parsed.components.find(c => c.ref === "R2").footprint, '"]"');
  assert.equal(parsed.components.find(c => c.ref === "R2").value, '")"');

  // Delimiter pin names inside REF-PIN lines stay unquoted with zero spurious notes,
  // and whitespace/newline-only net names never shift the first node into the net name.
  const delimPinNl = {
    components: [
      {ref: "U1", footprint: "SOIC", value: "IC", pins: [{number: "]", name: "", type: "passive", net: "SIG"}]},
      {ref: "U2", footprint: "SOIC", value: "IC", pins: [{number: ")", name: "", type: "passive", net: "SIG"}]}
    ],
    nets: [{code: 1, name: "SIG", nodes: [{ref: "U1", pin: "]"}, {ref: "U2", pin: ")"}]}],
    issues: []
  };
  const delimPt = N.protel(delimPinNl);
  assert.deepEqual(delimPinNl.issues, [], "delimiter pin names in REF-PIN need no sanitization note");
  assert.match(delimPt, /\r\nU1-]\r\n/);
  assert.match(delimPt, /\r\nU2-\)\r\n/);
  assert.deepEqual(netSet(N.parse(delimPt, {format: "protel"})), {SIG: ["U1-]", "U2-)"]});

  const blankNetNl = {
    components: [
      {ref: "R1", footprint: "0603", value: "1k", pins: [{number: "1", name: "", type: "passive", net: "\n"}]},
      {ref: "R2", footprint: "0603", value: "1k", pins: [{number: "1", name: "", type: "passive", net: "\n"}]}
    ],
    nets: [{code: 1, name: "\n", nodes: [{ref: "R1", pin: "1"}, {ref: "R2", pin: "1"}]}],
    issues: []
  };
  const blankPt = N.protel(blankNetNl);
  assert.ok(blankNetNl.issues.length >= 1, "whitespace-only net name emits a sanitization note");
  const blankParsed = N.parse(blankPt, {format: "protel"});
  assert.deepEqual(blankParsed.issues, []);
  assert.equal(blankParsed.nets.length, 1);
  assert.notEqual(blankParsed.nets[0].name, "R1-1", "first node must not be consumed as the net name");
  assert.deepEqual(blankParsed.nets[0].nodes.map(x => x.ref + "-" + x.pin).sort(), ["R1-1", "R2-1"]);
}

// =========================================================================
// 8. WaffleNetlist.kicad() keys libparts by pin-set signature
// =========================================================================
{
  const nl = {
    name: "SharedPartNames",
    components: [
      {ref: "J1", value: "Conn2", footprint: "HDR2", part: "Header", pins: [
        {number: "1", name: "A", type: "passive", net: "N1"},
        {number: "2", name: "B", type: "passive", net: "N2"}
      ]},
      {ref: "J2", value: "Conn4", footprint: "HDR4", part: "Header", pins: [
        {number: "1", name: "A", type: "passive", net: "N1"},
        {number: "2", name: "B", type: "passive", net: "N2"},
        {number: "3", name: "C", type: "passive", net: ""},
        {number: "4", name: "D", type: "passive", net: ""}
      ]},
      {ref: "J3", value: "Conn4B", footprint: "HDR4", part: "Header", pins: [
        {number: "1", name: "A", type: "passive", net: "N1"},
        {number: "2", name: "B", type: "passive", net: "N2"},
        {number: "3", name: "C", type: "passive", net: ""},
        {number: "4", name: "D", type: "passive", net: ""}
      ]},
      // Existing Header_2 collides with first suffix, forcing J2/J3 to Header_3.
      {ref: "J4", value: "Conn3", footprint: "HDR3", part: "Header_2", pins: [
        {number: "1", name: "P1", type: "passive", net: "N1"},
        {number: "2", name: "P2", type: "passive", net: ""},
        {number: "3", name: "P3", type: "passive", net: ""}
      ]}
    ],
    nets: [
      {code: 1, name: "N1", nodes: [{ref: "J1", pin: "1"}, {ref: "J2", pin: "1"}, {ref: "J3", pin: "1"}, {ref: "J4", pin: "1"}]},
      {code: 2, name: "N2", nodes: [{ref: "J1", pin: "2"}, {ref: "J2", pin: "2"}, {ref: "J3", pin: "2"}]}
    ],
    issues: []
  };
  const kt = N.kicad(nl);
  const parsed = N.parse(kt, {format: "kicad"});
  assert.deepEqual(parsed.issues, []);
  const pinsOf = ref => parsed.components.find(c => c.ref === ref).pins.map(p => p.number);
  assert.deepEqual(pinsOf("J1"), ["1", "2"]);
  assert.deepEqual(pinsOf("J2"), ["1", "2", "3", "4"], "J2 retains unconnected pins 3 and 4");
  assert.deepEqual(pinsOf("J3"), ["1", "2", "3", "4"], "J3 shares disambiguated libpart and retains pins 3 and 4");
  assert.deepEqual(pinsOf("J4"), ["1", "2", "3"], "existing Header_2 is not collided with");
  // J2 and J3 share a single libpart (no bloat for matching pin sets).
  const libpartMatches = kt.match(/\(libpart /g) || [];
  assert.equal(libpartMatches.length, 3, "three distinct libparts emitted (Header, Header_2, Header_3)");
}

console.log("PASS netlist-parsers-systemic");
